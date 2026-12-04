"""Page probe: how a screen really behaves on the environment, read from the live page and kept per screen.

The Test Assistant reads the code, and the code does not say which option the page picks on open (Country = India),
that a field is required but read-only (Customer Age), that E-Mail takes the focus back when left empty, or that a
popup opens on load. Each of those cost a failed run (TC-225, TC-228, TC-229), one per run. probe.js signs in the way a
run does and opens the page - nothing is clicked or saved - and the facts go to the AI before it writes the draft.
After the draft, check() compares its steps with the facts (code, not a request) and the auto-heal sends each
contradiction back, like a wrong element id.

Facts are kept per (project, environment, screen) - the screen is provensteps.page_of(url), e.g. 'customer/add' - for
FRESH_HOURS, so the next chat on the same screen reads them without opening a browser.

facts_for(con, project, env, urls, progress) -> {page: facts}; facts_text(facts, env_name) -> prompt text;
check(draft, facts) -> [{'n', 'text', 'problem'}]; note(problems, facts) -> the auto-heal message.
"""
import json
import os
import re
import subprocess
import threading
from datetime import datetime, timedelta

import db
from provensteps import page_of

FRESH_HOURS = 12        # a screen's facts are probed again after this
ERROR_MINUTES = 30      # a probe that failed is not retried for this long (each try costs up to a minute)
MAX_URLS = 2            # pages opened per probe (one browser, one sign-in)
TIMEOUT = 120
NAV = re.compile(r'^\s*(?:\d+\.\s*|[-*]\s*)?navigate to (\S+?)\.?\s*$', re.I | re.M)
STEP_ID = re.compile(r'\((#[\w-]+)\)')
NOT_FOUND = re.compile(r'\b(404|page not found|not found)\b', re.I)
LOGIN_PAGE = re.compile(r'(^|/)(admin/)?(login|signin|auth)\b', re.I)

SCHEMA = """CREATE TABLE IF NOT EXISTS screen_facts (
  id INT AUTO_INCREMENT PRIMARY KEY, project_id INT NOT NULL, env_id INT NOT NULL, page VARCHAR(191) NOT NULL,
  url VARCHAR(500) NOT NULL, facts MEDIUMTEXT NULL, error VARCHAR(500) NULL, probed_at VARCHAR(32) NOT NULL,
  UNIQUE KEY ux_screen_facts (project_id, env_id, page)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci"""
_READY, _LOCK = [False], threading.Lock()


def enabled():
    return os.environ.get('LTH_PAGE_PROBE', '1') != '0'


def _ensure(con):
    if _READY[0]:
        return
    with _LOCK:
        if not _READY[0]:
            with con:
                con.execute(SCHEMA)
            _READY[0] = True


def nav_urls(text):
    """Navigate URLs in a case / draft / chat text, in order, without repeats and without the login page."""
    out = []
    for u in NAV.findall(text or ''):
        u = u.rstrip('.,;\'"')
        if u not in out and not LOGIN_PAGE.search(page_of(_abs(u))):
            out.append(u)
    return out


def _abs(url):
    """'{{base_url}}index.php/customer/add' -> a URL page_of() can read (the variable is filled by the runner)."""
    return re.sub(r'^\{\{\s*base_url\s*\}\}', 'http://x/', str(url or ''))


def rebase(urls, base):
    """URLs moved onto the environment the test runs on: a CodeIgniter page as {{base_url}}index.php/..., another URL
    only when it is on that environment's host (a run on another environment must not be opened with these logins)."""
    from urllib.parse import urlparse
    base = str(base or '')
    host, out = urlparse(base).netloc.lower(), []
    in_base = '/index.php' in urlparse(base).path   # AMS: base_url ends with .../index.php/ - never add it twice
    for u in urls:
        u = str(u or '')
        if u.startswith('{{'):
            v = u
        elif base and u.startswith(base):
            v = '{{base_url}}' + u[len(base):]
        elif '/index.php/' in u:
            v = '{{base_url}}' + ('' if in_base else 'index.php/') + u.split('/index.php/', 1)[1]
        elif host and urlparse(u).netloc.lower() == host:
            v = u
        else:
            continue
        if v not in out and not LOGIN_PAGE.search(page_key(v)):
            out.append(v)
    return out


def page_key(url):
    return page_of(_abs(url))


def _now():
    return datetime.now().strftime('%Y-%m-%d %H:%M:%S')


def _fresh(row):
    try:
        at = datetime.strptime(row['probed_at'], '%Y-%m-%d %H:%M:%S')
    except (TypeError, ValueError):
        return False
    return datetime.now() - at < (timedelta(minutes=ERROR_MINUTES) if row['error'] else timedelta(hours=FRESH_HOURS))


def run_probe(con, project_id, env, urls):
    """Opens the pages on the environment (signed in, nothing saved). -> {'ok', 'error', 'pages': [...]}"""
    import envs
    vars_path = login_path = None
    try:
        vars_path = envs.vars_file(env)   # holds the password: deleted below
        login_path = db.login_helper_file(con, project_id, env)
        cmd = ['node', os.path.join(db.RUNNER_DIR, 'probe.js'), '--vars', vars_path] + \
              (['--login', login_path] if login_path else []) + list(urls)
        proc = subprocess.run(cmd, cwd=db.RUNNER_DIR, capture_output=True, text=True, encoding='utf-8',
                              errors='replace', timeout=TIMEOUT)
        m = re.search(r'^PROBE_JSON: (.+)$', proc.stdout or '', re.M)
        if not m:
            return {'ok': False, 'error': ((proc.stderr or proc.stdout or 'probe failed').strip().splitlines() or ['?'])[-1][:300],
                    'pages': []}
        return json.loads(m.group(1))
    except subprocess.TimeoutExpired:
        return {'ok': False, 'error': f'the page did not open in {TIMEOUT} seconds', 'pages': []}
    except (OSError, ValueError) as e:
        return {'ok': False, 'error': str(e)[:300], 'pages': []}
    finally:
        for f in (vars_path, login_path):
            if f and os.path.exists(f):
                os.remove(f)


def facts_for(con, project, env, urls, progress=None):
    """{page: facts} for these URLs on this environment: kept facts when fresh, else the pages are opened now.
    Never raises: a probe that fails is simply not used (the chat goes on without it)."""
    if not (enabled() and env and env.get('base_url') and urls):
        return {}
    try:
        _ensure(con)
        out, todo = {}, []
        for u in urls:
            pg = page_key(u)
            if not pg or pg in out or any(page_key(x) == pg for x in todo):
                continue
            row = con.execute('SELECT * FROM screen_facts WHERE project_id=? AND env_id=? AND page=?',
                              (project['id'], env['id'], pg)).fetchone()
            kept = json.loads(row['facts']) if row and row['facts'] else None
            if kept and NOT_FOUND.search(' '.join([kept.get('title') or ''] + (kept.get('heads') or []))):
                row = kept = None   # kept before Page Not Found was refused: open it again
            if row and _fresh(row):
                if kept:
                    out[pg] = kept
            elif len(todo) < MAX_URLS:
                todo.append(u)
        if todo:
            if progress:
                progress(f"Opening {', '.join(page_key(u) for u in todo)} on {env['name']} to read the screen "
                         '(signed in, nothing is saved)')
            res = run_probe(con, project['id'], env, todo)
            got = {page_key(p.get('url') or ''): p for p in res.get('pages') or []}
            base = str(env['base_url'])
            for u in todo:
                pg = page_key(u)
                p = got.get(page_key(u.replace('{{base_url}}', base))) or got.get(pg)
                err = res.get('error') or (p or {}).get('error') or ('' if p else 'not opened')
                if p and not err and p.get('final_url') and page_of(p['final_url']) != page_of(p.get('url')):
                    err = f"the page went to {page_of(p['final_url'])} instead (signed out, or no access)"
                if p and not err and NOT_FOUND.search(' '.join([p.get('title') or ''] + (p.get('heads') or []))):
                    # a wrong address must not reach the AI as facts: it took "Page Not Found" as the screen's
                    # state and switched to a back-door link that skips the form's script (run #6044)
                    err = 'the page says Page Not Found (wrong address)'
                facts = None if err else {k: p.get(k) for k in ('url', 'title', 'heads', 'popup', 'messages', 'fields',
                                                                 'buttons', 'traps')}
                if facts:
                    facts['probed_at'], facts['env'] = _now(), env['name']
                    out[pg] = facts
                with con:
                    con.execute('INSERT INTO screen_facts (project_id, env_id, page, url, facts, error, probed_at) '
                                'VALUES (?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE url=VALUES(url), facts=VALUES(facts), '
                                'error=VALUES(error), probed_at=VALUES(probed_at)',
                                (project['id'], env['id'], pg, u[:500], json.dumps(facts) if facts else None,
                                 (err or None) and str(err)[:500], _now()))
        return out
    except Exception as e:   # the probe must never break the chat
        print(f' * page probe: {e}')
        return {}


def _field_line(f):
    flags = []
    if f.get('required'):
        flags.append('REQUIRED (browser checks it)')
    elif f.get('star'):
        flags.append('marked * (the page\'s own script checks it, NOT the browser)')
    if f.get('readonly') or f.get('disabled'):
        flags.append('READ-ONLY' if f.get('readonly') else 'DISABLED')
    if f.get('in_popup'):
        flags.append('in the popup')
    for k in ('maxlength', 'pattern', 'min', 'max'):
        if f.get(k):
            flags.append(f'{k} {f[k]}')
    if f.get('class_hints'):
        flags.append('class ' + '/'.join(f['class_hints']))
    if f.get('key_filter'):
        flags.append('filters keys')
    v = f.get('value') or ''
    s = f"   {f.get('label') or '?'} ({f.get('id') or 'no id'}) {f.get('type')}"
    s += f" = '{v}'" + (f" (value {f['option_value']})" if f.get('option_value') else '') if v else ' = empty'
    if f.get('type') == 'select-one' or f.get('options') is not None:
        n = f.get('options_count') or 0
        s += (' Select2' if f.get('select2') else '') + f' [{n} options' + (
            ': ' + ', '.join(f.get('options')[:12]) + (' ...' if n > 12 else '') if n else ' - filled later by the page') + ']'
        a = f.get('after') or {}
        if a.get('options'):   # the list the page loads once another dropdown is picked: what a Select step really sees
            s += (f" [after {a.get('parent')} is picked: {a.get('options_count') or len(a['options'])} options: "
                  + ', '.join(a['options'][:15]) + (' ...' if (a.get('options_count') or 0) > 15 else '') + ']')
    return s + (' - ' + '; '.join(flags) if flags else '')


def facts_text(facts):
    """The facts as prompt text ('' when none)."""
    if not facts:
        return ''
    out = ['LIVE PAGE FACTS - read from the real screen just now (signed in, nothing saved). These are how the page '
           'behaves on this environment; they win over what the code seems to say. MUST follow:']
    for pg, f in facts.items():
        out.append(f"Screen {pg} ({f.get('env')}, {f.get('probed_at')}): {' / '.join(f.get('heads') or []) or f.get('title') or ''}")
        if f.get('popup'):
            out.append(f"  ON OPEN a popup is already open: '{f['popup']}' - close it (or work in it) before the form.")
        if f.get('messages'):
            out.append('  ON OPEN the page shows: ' + ' | '.join(f['messages']))
        for t in f.get('traps') or []:
            out.append(f'  FOCUS TRAP {t}: left empty, it takes the focus back - typing into the next field goes into {t}. '
                       f'Fill {t} with a valid value before any later field, and never move out of it empty.')
        defaults = [x for x in f.get('fields') or [] if x.get('value') and x.get('type') not in ('checkbox', 'radio')]
        if defaults:
            out.append('  ALREADY FILLED ON OPEN (a "required and empty" check fails on these unless the test empties them '
                       'first): ' + ', '.join(f"{x.get('label')} ({x.get('id')}) = '{x['value']}'" for x in defaults[:15]))
        ro_req = [x for x in f.get('fields') or [] if (x.get('readonly') or x.get('disabled')) and (x.get('star') or x.get('required'))]
        if ro_req:
            out.append('  REQUIRED BUT READ-ONLY (the browser never checks these, the page fills them itself - no '
                       '"required" check, no typing): ' + ', '.join(f"{x.get('label')} ({x.get('id')})" for x in ro_req))
        out.append('  Fields in screen order:')
        out += [_field_line(x) for x in (f.get('fields') or [])[:60]]
        btn = [f"{b['text']}{' (' + b['id'] + ')' if b.get('id') else ''}" for b in f.get('buttons') or []]
        if btn:
            out.append('  Buttons: ' + ', '.join(btn[:20]))
    return '\n'.join(out)[:9000]


def _full_options(f):
    """(the whole option list a Select step chooses from, where it was read) - ([], '') when only part of it is known.
    A list the page loads after another dropdown is picked wins (eTail payment/add Employee, empty until a Branch)."""
    a = f.get('after') or {}
    if a.get('options') and (a.get('options_count') or 0) == len(a['options']):
        return a['options'], f" (after {a.get('parent')} is picked)"
    opts, n = f.get('options') or [], f.get('options_count') or 0
    return (opts, '') if 1 < n == len(opts) else ([], '')


def check(draft, facts):
    """Draft steps the live page contradicts -> [{'n', 'text', 'problem'}]."""
    if not facts:
        return []
    out, cur, seen = [], None, []
    for n, s in enumerate((draft or {}).get('steps') or [], 1):
        text = str(s.get('text') or '').strip()
        m = NAV.match(text)
        if m:
            cur, seen = facts.get(page_key(m.group(1))), []
            continue
        if not cur:
            continue
        ids = STEP_ID.findall(text)
        fields = {f.get('id'): f for f in cur.get('fields') or [] if f.get('id')}
        f = fields.get(ids[0]) if len(ids) == 1 else None
        low = text.lower()
        if f:
            fid, label = f['id'], f.get('label') or f['id']
            if re.search(r' is required and empty\.?$', low):
                if f.get('readonly') or f.get('disabled'):
                    out.append({'n': n, 'text': text[:200], 'problem':
                                f'checks {fid} is required and empty, but {label} is read-only on the page (the page '
                                'fills it itself; the browser never checks such a field) - drop this check'})
                elif f.get('value') and fid not in seen:
                    out.append({'n': n, 'text': text[:200], 'problem':
                                f"checks {fid} is required and empty, but the page opens with '{f['value']}' already in "
                                f'{label} - empty it first (Select the blank option / Type \'\' into it) or check another field'})
                elif not f.get('required'):
                    out.append({'n': n, 'text': text[:200], 'problem':
                                f'checks {fid} is required, but {label} has no required attribute (the page checks it in '
                                'its own script) - after Save assert the message the page shows next to it, or that no '
                                'record was saved'})
            elif re.match(r'^(type|type the keys|clear)\b', low) and (f.get('readonly') or f.get('disabled')):
                out.append({'n': n, 'text': text[:200], 'problem':
                            f'types into {fid}, but {label} is read-only on the page - typing does nothing'})
            elif low.startswith('select ') and not f.get('readonly'):
                m2 = re.match(r"^select (['\"])(.+?)\1", text, re.I)
                opts, where = _full_options(f)
                if m2 and '{{' not in m2.group(2) and opts and \
                        not any(m2.group(2).lower() in o.lower() for o in opts):
                    out.append({'n': n, 'text': text[:200], 'problem':
                                f"selects '{m2.group(2)}' in {fid}, but its options on the page{where} are: "
                                f"{', '.join(opts[:15])} - use the option text exactly as listed"})
        if re.match(r'^(type|type the keys|select|clear|check|uncheck|pick)\b', low):
            seen += ids
    return out


def note(problems, facts):
    """The auto-heal message: each contradiction, then the facts of those screens."""
    return ('LIVE PAGE CHECK (the real screen was opened just now, nothing saved): ' +
            '; '.join(f'step {p["n"]} {p["problem"]}' for p in problems[:8]) +
            '. Fix these steps with the page facts below.\n' + facts_text(facts))
