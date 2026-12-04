"""Draft lint: step shapes that keep failing, caught in the draft before anyone runs it.

The Assistant is told not to assert a hidden field or a dropdown's value against an id it guessed with SQL - the page
picks its own option (TC-24: #scheme 192 vs 53, TC-25: #scheme_account 16364 vs 15647) - and still wrote such steps.
A rule in a prompt is a request; this check is code: the step goes back to the AI with the fix, like a wrong element
id does (assistant.py auto-heal), and if it survives, the tester sees a warning on the draft.

check(draft) -> [{'n', 'text', 'problem'}]
"""
import re

ASSERT_VALUE = re.compile(r"^assert (?:that )?(?:the )?(?P<label>.+?) \((?P<css>#[\w-]+)\) "
                          r"(?:shows|equals|has the value|has value) (?P<q>['\"])(?P<val>.*)(?P=q)\.?$", re.I)
REMEMBER = re.compile(r'^remember sql ".+" as (\w+)\.?$', re.I)
SELECT2 = re.compile(r'#select2-([\w-]+?)-container')
VAR = re.compile(r'^\{\{\s*(\w+)\s*\}\}$')
# report / list rows (TC-637's first draft): a value that is in many rows proved "visible" anywhere on the page, or a
# row / cell picked by position - both pass for the wrong row or break when the order / columns change
NAV = re.compile(r'^navigate to (\S+?)\.?$', re.I)
LISTY = re.compile(r'report|list|register|ledger|statement|history|summary', re.I)
TEXT_SEEN = re.compile(r"""^assert (?:the )?text (['"])(?P<val>.+?)\1 is visible""", re.I)
PICKED = re.compile(r"""^(?:select|click|type) (?:the )?(['"])(?P<val>.+?)\1""", re.I)
AMOUNT = re.compile(r'^[-+]?[\d,]+(\.\d+)?$')
BY_POSITION = re.compile(r'tr:(?:nth-child\(\d+\)|first-child|last-child)[^)]*td:nth-child\(\d+\)', re.I)
# a step that works with a table / grid on the page (a row, a cell, the table's search box, the row step)
TABLEISH = re.compile(r'\((?=[^)]*(?:\btbody\b|\btr\b|\btd\b|\btable\b|_list\b|datatable|_wrapper|_filter|_length|grid))'
                      r'|^assert (?:that )?the row (?:containing|with) |\bshow entries\b', re.I)
# a form that is saved on the page: then it is an entry screen (its line-item table is not a report)
SAVES = re.compile(r'^click (?:the |on )?(?:\S+ )?(?:save|submit|create|update|add|pay|proceed|confirm)\b', re.I)
ASSERT_CELL = re.compile(r'^assert (?:that )?(?:the )?.+ (?:shows|contains|equals|has the value|has value) ', re.I)


def check(draft):
    steps = [str(s.get('text') or '').strip() for s in (draft or {}).get('steps') or []]
    from_sql = {m.group(1) for m in map(REMEMBER.match, steps) if m}
    select2 = {x for t in steps for x in SELECT2.findall(t)}   # #select2-scheme-container => #scheme is a Select2 dropdown
    out = []
    for n, text in enumerate(steps, 1):
        m = ASSERT_VALUE.match(text)
        if not m:
            continue
        el_id, label, val = m.group('css')[1:], m.group('label').lower(), m.group('val').strip()
        v = VAR.match(val)
        guessed = (v and v.group(1) in from_sql) or val.isdigit()   # an id from Remember SQL, or a bare number
        hidden = el_id.startswith('id_') or 'hidden' in label
        dropdown = el_id in select2 or 'dropdown' in label
        if guessed and (hidden or dropdown):
            kind = 'hidden field' if hidden else 'dropdown'
            out.append({'n': n, 'text': text[:200], 'problem':
                        f'checks the {kind} #{el_id} equals {val}, an id guessed with SQL - the page picks its own value'})
    return out + rows(steps)


def _is_list_page(url, after):
    """The page a Navigate opens is a list / report: its address says so (any app's words), or - whatever the address
    (/payments/daterange, #/orders) - the steps on it work with a table / grid and never save a form there."""
    if LISTY.search(url):
        return True
    page = []
    for t in after:
        if NAV.match(t):
            break
        page.append(t)
    return any(TABLEISH.search(t) for t in page) and not any(SAVES.match(t) for t in page)


def rows(steps):
    """Checks on a report / list screen that do not tie the value to the record's row -> [{'n', 'text', 'problem'}]."""
    out, listy = [], False
    picked = {m.group('val').strip().lower() for m in map(PICKED.match, steps) if m}   # 'Cash', 'Credit card' ...
    for n, text in enumerate(steps, 1):
        m = NAV.match(text)
        if m:
            listy = _is_list_page(m.group(1), steps[n:])
            continue
        if not listy:
            continue
        t = TEXT_SEEN.match(text)
        if t:
            v = t.group('val').strip()
            if not VAR.match(v) and (AMOUNT.match(v) or v.lower() in picked):
                out.append({'n': n, 'text': text[:200], 'problem':
                            f"checks '{v}' is visible anywhere on the list / report - it is also in other rows, so it "
                            'passes for the wrong row: check it in the record\'s own row (row step)', 'kind': 'row'})
        elif ASSERT_CELL.match(text) and BY_POSITION.search(text):
            out.append({'n': n, 'text': text[:200], 'problem':
                        'picks the row / cell by position (tr:nth-child / td:nth-child) - the order and the columns '
                        'change: find the row by the record\'s key and the cell by its column header (row step)',
                        'kind': 'row'})
    return out


def note(problems):
    """The message that sends the draft back to the AI."""
    head = 'STEP CHECK (code, not a suggestion): ' + '; '.join(f'step {p["n"]} {p["problem"]}' for p in problems[:8])
    tips = []
    if any(p.get('kind') == 'row' for p in problems):
        tips.append('Replace each row / list check with: Assert the row containing \'{{<the record\'s key, e.g. its '
                    'receipt no>}}\' in the <name> table (#<table id>) shows \'<value>\' in the \'<Column header>\' column. - '
                    'one step per record and column (amount, mode, date ...), the table id and headers from the '
                    'screen\'s view / JS.')
    if any(p.get('kind') != 'row' for p in problems):
        tips.append('Replace each dropdown / hidden id check: after picking, assert the VISIBLE chosen text (e.g. Assert '
                    'the Scheme box (#select2-scheme-container) contains \'{{sch_name}}\'); for a hidden field, drop the '
                    'step. Prove ids AFTER Save with Assert SQL on the record this test saved. Do not write a dropdown / '
                    'hidden value check against an id from Remember SQL again.')
    return head + '. ' + ' '.join(tips)
