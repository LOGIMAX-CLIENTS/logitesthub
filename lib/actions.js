// Turns one plain-English test line into a browser action.
// Known patterns run deterministically (no AI cost). Unknown lines return { needsAI: true };
// the AI agent step plugs in there once API credits are available.

const norm = s => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
const unquote = s => String(s).trim().replace(/^['"]|['"]$/g, '');

const PATTERNS = [
  { re: /^navigate to (.+?)\.?$/i, kind: 'navigate', map: m => ({ url: unquote(m[1]) }) },
  { re: /^type (.+?) into the (.+?) (?:field|box|input)\.?$/i, kind: 'type', map: m => ({ value: unquote(m[1]), target: m[2] }) },
  { re: /^select (.+?) from the (.+?) dropdown\.?$/i, kind: 'select', map: m => ({ value: unquote(m[1]), target: m[2] }) },
  { re: /^click (?:the |on )?(.+?)(?: button| link| tab| menu)?\.?$/i, kind: 'click', map: m => ({ target: unquote(m[1]) }) },
  { re: /^assert the page title (is|contains) (.+?)\.?$/i, kind: 'assertTitle', map: m => ({ mode: m[1].toLowerCase(), value: unquote(m[2]) }) },
  { re: /^assert the current url contains (.+?)\.?$/i, kind: 'assertUrl', map: m => ({ value: unquote(m[1]) }) },
  { re: /^assert (?:the )?text (['"].+?['"]) is visible.*$/i, kind: 'assertText', map: m => ({ value: unquote(m[1]) }) },
  { re: /^assert (?:the page shows|the page contains) (.+?)\.?$/i, kind: 'assertText', map: m => ({ value: unquote(m[1]) }) },
  // Real key events (keydown/keyup): "Type" uses fill(), which fires no keyup, so keyup-driven autocompletes need this.
  { re: /^press (?:the )?(\w+)(?: key)? in the (.+?) (?:field|box|input)\.?$/i, kind: 'press', map: m => ({ key: m[1], target: m[2] }) },
  { re: /^wait (\d+) ?(?:s|sec|seconds?)\.?$/i, kind: 'wait', map: m => ({ ms: Number(m[1]) * 1000 }) },
];

// TestMU-Ai cases name the exact element: "Click the 'Save' button (#add_newcategory)." The "(#id)" is
// taken out of the sentence and used as the element to act on, so the words no longer have to match the page.
// Descendant selectors, .a.b, :first-child / :nth-child(2) and > are allowed: "(#billing_list tbody tr:first-child .btn-warning)".
const HINT_TOK = '[A-Za-z][\\w-]*(?:[.#][A-Za-z][\\w-]*|:[\\w-]+(?:\\(\\d+\\))?)*';
const ID_HINT = new RegExp(`\\s*\\(([#.]${HINT_TOK}(?:\\s+(?:>\\s+)?[#.]?${HINT_TOK})*)\\)`, 'g');
// A "(#...)" / "(....)" at the end of a step that ID_HINT does not read: the step must fail saying so, never fall back to
// matching its words or to AI (TC-75: an unread hint looked for "cancel (X) button..." as text; asserts passed via AI).
const TRAIL_HINT = /\(([#.][^()]*(?:\([^()]*\)[^()]*)*)\)\s*\.?\s*$/;
// "(a.side-item[title=...])" / "(input[name=x])": a CSS selector that does not start with # or . - ID_HINT and TRAIL_HINT
// both skip it, so the words were looked for as text ("not found"). Fail saying why instead. "(e.g. ...)" is not one.
const CSS_TRAIL = /\(([A-Za-z][\w-]*(?:[.#][A-Za-z][\w-]+|\[[^\]]*\])[^()]*)\)\s*\.?\s*$/;
const LITERAL = /^(['"]).*\1$|^\{\{\s*[\w.-]+\s*\}\}$|^\S+$/;   // 'text', {{var}} or one word; "a numeric HSN code" is a description

function parseStep(line) {
  // Date range pickers (bootstrap-daterangepicker, e.g. eTail list / report filters):
  // "Set the date range (#rpt_date_picker) from '15-01-2026' to '15-01-2026'."  Dates DD-MM-YYYY.
  let dr = line.match(/^set the (?:(.+?) )?date range \(([#.][^)]+)\) (?:from )?['"]([^'"]+)['"] (?:to|-) ['"]([^'"]+)['"]\.?$/i);
  if (dr) return { kind: 'dateRange', target: dr[1] || 'date range', css: dr[2].trim(), from: dr[3].trim(), to: dr[4].trim() };
  // Database checks (read-only, through LogiTestHub). The SQL sits in double quotes and may contain ' and (#...).
  let q = line.match(/^remember sql "(.+)" as ([A-Za-z_]\w*)\.?$/i);
  if (q) return { kind: 'sqlRemember', sql: q[1], name: q[2] };
  q = line.match(/^assert sql "(.+)" (returns|contains) (['"])(.*)\3\.?$/i);
  if (q) return { kind: 'sqlAssert', sql: q[1], value: q[4], contains: q[2].toLowerCase() === 'contains' };
  q = line.match(/^set ?up sql "(.+)"\.?$/i);   // test-data setup (INSERT / UPDATE / DELETE), where the environment allows it
  if (q) return { kind: 'sqlWrite', sql: q[1] };
  q = line.match(/^assert sql "(.+)" returns (no rows|a row|rows)\.?$/i);
  if (q) return { kind: 'sqlAssert', sql: q[1], rows: q[2].toLowerCase() === 'no rows' ? 'none' : 'some' };
  const ids = [...line.matchAll(ID_HINT)].map(m => m[1]);
  const trail = line.match(TRAIL_HINT);
  if (trail && !ids.includes(trail[1].trim())) return { kind: 'badHint', hint: trail[1].trim() };
  const cssTrail = !trail && !ids.length && line.match(CSS_TRAIL);
  if (cssTrail) return { kind: 'badHint', hint: cssTrail[1].trim() };
  if (ids.length > 1) return { kind: 'unknown', needsAI: true };   // "Metal (#a), Tax Group (#b) ..." = several actions
  const css = ids[0] || null;
  const text = css ? line.replace(ID_HINT, '').trim() : line;
  let m;
  if (css && (m = text.match(/^select the (first|last) (?:available )?option (?:in|from|of) the (.+?)\.?$/i))) {
    return { kind: 'selectFirst', target: m[2], css, last: m[1].toLowerCase() === 'last' };   // last = newest in an id-ordered list
  }
  if (css && (m = text.match(/^assert (?:that )?(?:the )?(.+?) is (?:visible|shown|displayed)\.?$/i))) return { kind: 'assertVisible', target: m[1], css };
  if (css && (m = text.match(/^assert (?:that )?(?:the )?(.+?) is not (?:visible|shown|displayed)\.?$/i))) return { kind: 'assertHidden', target: m[1], css };
  // Mandatory-field tests. The browser's own "Please fill out this field." bubble is not page text, so "Assert the text"
  // never sees it: read the field's validity instead. "...shows the message '<text>'" reads the browser message, else the
  // placeholder a page script put there (eTail E-Mail: 'Enter valid email id'), else an error text next to the field.
  if (css && (m = text.match(/^assert (?:that )?(?:the )?(.+?) is required and empty\.?$/i))) return { kind: 'assertRequired', target: m[1], css };
  if (css && (m = text.match(/^assert (?:that )?(?:the )?(.+?) shows the (?:message|error) (['"])(.*)\2\.?$/i))) {
    return { kind: 'assertMessage', target: m[1], css, value: m[3] };
  }
  // A report / list row found by the record's own key, its cell found by the column's header text - never by position:
  // "Assert the row containing '{{rcpt_2}}' in the report table (#report_payment_daterange) shows 'Credit card' in the
  // 'Mode' column." TC-637's first draft checked tr:nth-child(1) td:nth-child(10) and 'Cash' visible anywhere on the page,
  // which another customer's row or a new column breaks or passes by chance.
  if (css && (m = text.match(/^assert (?:that )?the row (?:containing|with) (['"])(.+?)\1 in the (.+?) shows (['"])(.*?)\4 in the (['"]?)(.+?)\6 column\.?$/i))) {
    return { kind: 'assertRowCell', key: m[2], target: m[3], css, value: m[5], column: m[7] };
  }
  // "Assert the Fix Wt field (.fix_weight) shows '1.234'." -> the input's value (or the element's text)
  if (css && (m = text.match(/^assert (?:that )?(?:the )?(.+?) (?:shows|has the value|has value|equals|contains) (['"])(.*)\2\.?$/i))) {
    return { kind: 'assertValue', target: m[1], css, value: m[3], contains: /contains/i.test(text) };
  }
  // "Type the keys 'abc12.345' into the Rate field (.rate_fix_rate)." -> one key at a time, so the page's key filters run
  if (css && (m = text.match(/^type the keys (['"])(.*)\1 into the (.+?) (?:field|box|input)\.?$/i))) {
    return { kind: 'typeKeys', value: m[2], target: m[3], css };
  }
  for (const p of PATTERNS) {
    m = text.match(p.re);
    if (!m) continue;
    const step = { kind: p.kind, ...p.map(m) };
    if (!css) return step;
    if (!['click', 'type', 'select', 'press'].includes(step.kind)) break;
    if (step.kind === 'type' && !LITERAL.test(m[1].trim())) break;
    return { ...step, css };
  }
  return { kind: 'unknown', needsAI: true };
}

// The element named by "(#id)", when the step has one and it is on the page.
async function byCss(page, css) {
  if (!css) return null;
  const el = page.locator(css).first();
  try { await el.waitFor({ state: 'attached', timeout: 10000 }); } catch (_) { return null; }
  return el;
}

async function firstVisible(candidates) {
  for (const loc of candidates) {
    try {
      const n = await loc.count();
      for (let i = 0; i < n; i++) {
        const el = loc.nth(i);
        if (await el.isVisible()) return el;
      }
    } catch (_) { /* try next strategy */ }
  }
  return null;
}

// Finds an input by placeholder, label, then id/name that matches the words ("User Name" -> username).
async function findField(page, target) {
  const key = norm(target);
  return firstVisible([
    page.getByPlaceholder(target, { exact: false }),
    page.getByLabel(target, { exact: false }),
    page.locator(`input[id="${key}" i], input[name="${key}" i], textarea[id="${key}" i], textarea[name="${key}" i]`),
    page.locator(`input[id*="${key}" i], input[name*="${key}" i]`),
  ]);
}

const OPTION_WAIT_MS = 15000;

// Select2-aware dropdown pick: eTail renders most selects through Select2, where the real
// <select> is hidden. Opens the widget, types the value, picks the matching option.
async function selectOption(page, target, value, css) {
  const select = await findSelect(page, target, css);
  if (!select) throw new Error(`Dropdown "${target}"${css ? ` (${css})` : ''} not found`);
  // The option is already in the <select> (loaded with the page): pick it there and fire change. This also
  // works when a validation message has left the Select2 list open, where clicking the box would close it.
  const pickDirect = () => select.evaluate((el, v) => {
    const want = v.trim().toLowerCase();
    // An exact label wins even with an empty value ("All" = value ""): skipping it picked "Allocated" by its prefix.
    const opts = [...(el.options || [])].filter(o => !o.disabled);
    const o = opts.find(x => x.text.trim().toLowerCase() === want) || opts.find(x => x.value && x.text.trim().toLowerCase().startsWith(want));
    if (!o) return false;
    el.selectedIndex = o.index;
    // A native event reaches every jQuery copy on the page; window.jQuery may not be the one holding the widget.
    el.dispatchEvent(new Event('change', { bubbles: true }));
    if (window.jQuery && window.jQuery(el).data('select2')) window.jQuery(el).select2('close');
    return true;
  }, value);
  const t0 = Date.now();
  const settle = () => settleNet(page, t0, 10000);
  const container = select.locator('xpath=following-sibling::span[contains(@class,"select2")][1] | following-sibling::div[contains(@class,"select2")][1]');
  const isSelect2 = (await container.count()) > 0 &&
    await select.evaluate(el => el.classList.contains('select2-hidden-accessible') || el.offsetParent === null).catch(() => false);
  // Select2: pick through the widget, like a person. Setting the <select> and firing "change" only skipped the
  // page's "select2:select" handlers, which fill hidden fields (#id_branch): the step passed, the branch stayed 1, and
  // the test failed many steps later (TC-20 / TC-23 / TC-24 Aishwaryam, 21-28-11-2026). Direct is the fallback.
  if (!isSelect2 && await pickDirect()) { await settle(); return verifyPick(select, target, value); }
  if (isSelect2) {
    // Only a Select2 list that is open gets Escape. Pressed with none open it reaches the page: a Bootstrap popup with
    // data-keyboard="true" closes, losing the stones typed in it (TC-222 on the server, run 1934).
    if (await page.locator('.select2-container--open, .select2-drop-active').count().catch(() => 0)) {
      await page.keyboard.press('Escape').catch(() => {});
    }
    let viaWidget = false;
    try {
      await container.first().click();
      const search = page.locator('.select2-container--open .select2-search__field, .select2-drop-active input.select2-input').first();
      if (await search.count() && await search.isVisible()) await search.fill(value);
      const option = page.locator('.select2-container--open .select2-results__option, .select2-drop-active .select2-result-label')
        .filter({ hasText: value });
      const exact = option.filter({ hasText: new RegExp(`^\\s*${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i') });
      await option.first().waitFor({ state: 'visible', timeout: 10000 });
      await ((await exact.count()) ? exact.first() : option.first()).click();
      viaWidget = true;
    } catch (_) {
      if (await page.locator('.select2-container--open, .select2-drop-active').count().catch(() => 0)) {
        await page.keyboard.press('Escape').catch(() => {});
      }
    }
    if (viaWidget || await pickDirect()) { await settle(); return verifyPick(select, target, value); }
  }
  // A plain <select>: its options often come from the page's script or an AJAX reply just after the row appears.
  for (const until = Date.now() + OPTION_WAIT_MS; Date.now() < until;) {
    await page.waitForTimeout(250);
    if (await pickDirect()) { await settle(); return verifyPick(select, target, value); }
  }
  const have = await select.evaluate(el => [...(el.options || [])].map(o => o.text.trim()).filter(Boolean).slice(0, 12)).catch(() => []);
  throw new Error(`Dropdown "${target}" has no option "${value}" after ${OPTION_WAIT_MS / 1000} seconds. It has: ${have.join(', ') || '(no options)'}`);
}

// After a pick, the dropdown must still show it once the page's own handlers have run. A page that resets it (an AJAX
// reload of the options, a handler that refuses the choice) fails here, at the pick, not many steps later.
async function verifyPick(select, target, value) {
  const want = value.trim().toLowerCase();
  let shown = '', held = 0;
  // still picked on two looks 0.7 s apart: a handler that resets it right after the change is caught too
  for (let i = 0; i < 6 && held < 2; i++) {
    if (i) await select.page().waitForTimeout(700);
    shown = await select.evaluate(el => { const o = el.options && el.options[el.selectedIndex]; return o ? o.text.trim() : ''; })
      .catch(() => null);
    if (shown === null) return;   // the pick opened another page: nothing left to check
    const s = shown.toLowerCase();
    held = (s === want || s.startsWith(want)) ? held + 1 : 0;
  }
  if (held >= 2) return;
  throw new Error(`Picked "${value}" in "${target}", but the page put it back to "${shown || '(nothing)'}": ` +
    'the page refused or reset the choice (an earlier field may decide what this one allows).');
}

// Select2 clips the real <select> to 1px, so a click on it waits until the step times out: click its visible box instead.
async function select2Box(el) {
  const hiddenSelect = await el.evaluate(n => n.tagName === 'SELECT' &&
    (n.classList.contains('select2-hidden-accessible') || n.offsetParent === null)).catch(() => false);
  if (!hiddenSelect) return el;
  const box = el.locator('xpath=following-sibling::span[contains(@class,"select2")][1]');
  return (await box.count()) ? box.first() : el;
}

// The text typed into a field went into ANOTHER field: that field took the focus back while the runner focused this one.
// eTail's E-Mail box does it (customer.js: on blur an empty / invalid email is cleared and $(this).focus()), so once a
// Tab lands in it every later Type wrote into E-Mail and still passed (TC-225 run 5807: password, Address1, pincode).
// Fail at this step, naming the field that holds the focus, instead of passing and failing at Save with "empty fields".
async function failIfFocusStolen(el, step) {
  const r = await el.evaluate((e, want) => {
    const a = document.activeElement;
    if (!a || a === e || !('value' in a) || /^(BODY|BUTTON)$/.test(a.tagName)) return null;
    if (String(e.value) === want || !String(a.value).includes(want)) return null;
    const name = a.id ? '#' + a.id : (a.name ? `[name=${a.name}]` : a.tagName.toLowerCase());
    let label = '';
    if (a.id) { const l = document.querySelector(`label[for="${CSS.escape(a.id)}"]`); if (l) label = l.textContent.trim(); }
    return { name, label: label.replace(/\s*\*\s*$/, '') };
  }, step.value).catch(() => null);
  if (!r) return;
  const other = r.label ? `the ${r.label} field (${r.name})` : r.name;
  throw new Error(`The text went into ${other}, not into ${step.target}${step.css ? ` (${step.css})` : ''}: ` +
    `${other} keeps taking the focus back (the page re-focuses it when it is left empty or invalid). ` +
    `Fill ${other} with a valid value first, or do not move into it (e.g. no Tab from the field before it).`);
}

// Where a click went, for a click that "passed" but the page did nothing: which element got mousedown / mouseup /
// click, whether the click reached document (where jQuery's delegated handlers run) or something stopped it, and
// what sits at the point clicked. Only reported when something looks wrong, or the button is in a popup.
async function traceStart(page, el) {
  await el.evaluate(n => {   // the element to be clicked carries a mark, so each event can say whether it landed on it
    document.querySelectorAll('[data-lth-click]').forEach(x => x.removeAttribute('data-lth-click'));
    n.setAttribute('data-lth-click', '1');
  }).catch(() => {});
  await page.evaluate(() => {
    window.__lthTrace = [];
    if (!window.__lthTraceOn) {
      window.__lthTraceOn = true;
      const d = n => !n || !n.tagName ? String(n) : n.tagName.toLowerCase() + (n.id ? '#' + n.id : '') +
        (typeof n.className === 'string' && n.className.trim() ? '.' + n.className.trim().split(/\s+/).slice(0, 2).join('.') : '');
      for (const t of ['mousedown', 'mouseup', 'click']) {
        document.addEventListener(t, e => (window.__lthTrace || []).push({ t, on: d(e.target), hit: !!(e.target.closest && e.target.closest('[data-lth-click]')) }), true);
      }
      document.addEventListener('click', e => (window.__lthTrace || []).push({ t: 'reached', prevented: e.defaultPrevented }), false);
    }
  }).catch(() => {});
}

// -> null when the click was fine outside a popup, else { text, missed }: missed = no click event landed on the element.
async function traceRead(page, el, box) {
  const at = box ? [box.x + box.width / 2, box.y + box.height / 2] : null;
  const t = await page.evaluate(({ at }) => {
    const d = n => !n || !n.tagName ? String(n) : n.tagName.toLowerCase() + (n.id ? '#' + n.id : '') +
      (typeof n.className === 'string' && n.className.trim() ? '.' + n.className.trim().split(/\s+/).slice(0, 2).join('.') : '');
    return { events: window.__lthTrace || [], hit: at ? d(document.elementFromPoint(at[0], at[1])) : null };
  }, { at }).catch(() => null);   // the click opened another page: nothing to read, nothing to report
  if (!t) return null;
  const inModal = await el.evaluate(n => !!n.closest('.modal')).catch(() => false);
  const clicks = t.events.filter(e => e.t === 'click');
  const missed = clicks.length === 0 || !clicks.some(e => e.hit);
  const reached = t.events.some(e => e.t === 'reached');
  if (!missed && reached && !inModal) return null;
  const list = t.events.map(e => e.t === 'reached' ? `click reached document${e.prevented ? ' (default prevented)' : ''}` : `${e.t}:${e.on}`);
  return {
    missed,
    text: `Click trace: ${list.join(' > ') || 'no mouse events reached the page'}${t.hit ? ` | at the point: ${t.hit}` : ''}` +
      (clicks.length === 0 ? ' | NO click event' : missed ? ' | the click landed on another element' :
        !reached ? ' | the click was stopped before document: delegated handlers did not run' : ''),
  };
}

// A Bootstrap toggle button hides its checkbox / radio from the mouse, so a click on it times out: click its label.
async function toggleLabel(el) {
  const hiddenInput = await el.evaluate(n => n.tagName === 'INPUT' && /^(checkbox|radio)$/.test(n.type) && !!n.closest('label') &&
    (!!n.closest('[data-toggle="buttons"]') || n.offsetParent === null)).catch(() => false);
  return hiddenInput ? el.locator('xpath=ancestor::label[1]') : el;
}

async function findSelect(page, target, css) {
  const hinted = await byCss(page, css);
  if (hinted) return hinted;
  const key = norm(target);
  const byLabel = page.locator('label').filter({ hasText: new RegExp(target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') });
  if (await byLabel.count()) {
    const forId = await byLabel.first().getAttribute('for');
    if (forId) {
      const s = page.locator(`select#${forId}`);
      if (await s.count()) return s.first();
    }
    const near = byLabel.first().locator('xpath=following::select[1]');
    if (await near.count()) return near.first();
  }
  const s = page.locator(`select[id*="${key}" i], select[name*="${key}" i]`);
  return (await s.count()) ? s.first() : null;
}

// A radio button / checkbox by the text next to it. eTail writes many as <input type=radio> Non-Tagged (no <label>,
// often with the same id on every option), so the accessible name is empty and the id cannot tell them apart.
async function findChoice(page, text) {
  const byRole = await firstVisible([page.getByRole('radio', { name: text }), page.getByRole('checkbox', { name: text })]);
  if (byRole) return byRole;
  const idx = await page.evaluate(want => {
    const norm = s => (s || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const w = norm(want);
    const boxes = [...document.querySelectorAll('input[type=radio], input[type=checkbox]')];
    const textOf = el => {   // <label for>, wrapping <label>, else the text right after the input
      if (el.id) { const l = document.querySelector(`label[for="${CSS.escape(el.id)}"]`); if (l && norm(l.textContent)) return norm(l.textContent); }
      const wrap = el.closest('label'); if (wrap && norm(wrap.textContent)) return norm(wrap.textContent);
      let t = '', n = el.nextSibling;
      while (n && !(n.nodeType === 1 && /^(INPUT|SELECT|TEXTAREA|BR|DIV)$/.test(n.tagName))) { t += n.textContent || ''; n = n.nextSibling; }
      return norm(t);
    };
    const exact = boxes.findIndex(b => textOf(b) === w), part = boxes.findIndex(b => textOf(b).includes(w));
    return exact >= 0 ? exact : part;
  }, text).catch(() => -1);
  return idx >= 0 ? page.locator('input[type=radio], input[type=checkbox]').nth(idx) : null;
}

async function findClickable(page, target) {
  const choice = target.match(/^(.+?)\s+(?:radio(?:\s+button)?|checkbox|check box|option)$/i);   // "Non-Tagged radio"
  if (choice) {
    const el = await findChoice(page, choice[1].replace(/^['"]|['"]$/g, ''));
    if (el) return el;
  }
  return firstVisible([
    page.getByRole('button', { name: target, exact: false }),
    page.getByRole('link', { name: target, exact: false }),
    page.locator(`input[type=submit][value*="${target}" i], input[type=button][value*="${target}" i]`),
    page.getByText(target, { exact: false }),
  ]);
}

// Waiting after an action. "networkidle" never comes on pages that poll in the background (eTail dashboards, error
// monitors), so every click, pick and page load waited its full 10-15 s: TC-511 spent over 5 minutes doing nothing
// (28-11-2026). Instead, wait for the requests the action itself started: those that began within 1.5 s of it, and
// any that began while one of those was still open (a reply that loads the next list), leaving out the page's own
// polls (an address asked twice in the 10 s before, or 3 times since). Done when none is open and the page has been quiet for 0.4 s,
// or after `max`, as before.
const NET_TYPES = new Set(['xhr', 'fetch', 'document']);
function netLog(page) {
  if (page.__lthNet) return page.__lthNet;
  const log = new Map();
  page.on('request', r => {
    if (!NET_TYPES.has(r.resourceType())) return;
    const now = Date.now();
    // the address with its query, less cache-busters (jQuery's _=1732791234567): a poll asks the same one each time
    const path = r.url().replace(/([?&])_=\d+&?/, '$1').replace(/=\d{10,}(?=&|$)/g, '=');
    log.set(r, { at: now, done: 0, path });
    if (log.size > 500) for (const [k, v] of log) if (v.done && now - v.done > 60000) log.delete(k);
  });
  const fin = r => { const e = log.get(r); if (e && !e.done) e.done = Date.now(); };
  page.on('requestfinished', fin);
  page.on('requestfailed', fin);
  page.__lthNet = log;
  return log;
}
async function settleNet(page, since, max = 15000) {
  const log = netLog(page);
  const until = since + max;
  // a page's background polls: an address asked 2+ times in the 10 s before the action is not the action's own call
  const before = {};
  for (const e of log.values()) if (e.at < since && e.at >= since - 10000) before[e.path] = (before[e.path] || 0) + 1;
  await page.waitForTimeout(150);
  while (Date.now() < until) {
    const now = Date.now();
    const after = {};   // ... or asked 3+ times since the action (a page just opened has no "before")
    for (const e of log.values()) if (e.at >= since) after[e.path] = (after[e.path] || 0) + 1;
    const list = [...log.values()].filter(e => e.at >= since && !(before[e.path] >= 2) && !(after[e.path] >= 3))
      .sort((a, b) => a.at - b.at);
    let open = 0, last = since, chain = since + 1500;
    for (const e of list) {
      if (e.at > chain) continue;   // a later poll the action did not start
      if (!e.done) { open++; chain = Infinity; }
      last = Math.max(last, e.at, e.done || 0);
      if (e.done && chain !== Infinity) chain = Math.max(chain, e.done + 300);   // a follow-up the reply started
    }
    if (!open && now - last >= 400) return;
    await page.waitForTimeout(100);
  }
}

// Runs IN the page (Playwright sends its source, so it uses nothing from this file). el = the table / grid, or an element
// around or inside it. Any app's list: an HTML <table> (colspan counted; a DataTables table with scrolling keeps its
// header in a separate table, .dataTables_scrollHead, which is read too), or a grid built from divs with ARIA roles
// (role=grid / table / treegrid, rows role=row, header role=columnheader, cells role=gridcell / cell - ag-Grid, MUI
// DataGrid, AG / Kendo / PrimeNG ...; aria-colindex / aria-rowindex when the grid sets them, so a row split into pinned
// parts is one row). The row: a visible row with a cell that IS the key, else one whose text contains it. The column:
// the header whose text is the column name (else contains it). -> { ok } or { ok: false, error } with what it has.
function readRowCell(el, { key, column, value }) {
  const norm = s => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const vis = n => !!n && (n.offsetParent !== null || getComputedStyle(n).position === 'fixed');
  const GRID = '[role=grid], [role=table], [role=treegrid]';
  const isGrid = n => n.tagName === 'TABLE' || (n.matches && n.matches(GRID));
  const box = isGrid(el) ? el : (el.querySelector('table, ' + GRID) || el.closest('table, ' + GRID));
  if (!box) return { ok: false, error: 'no table or grid there' };
  let heads = [], rows = [];   // heads: [{ name, index }]; rows: [{ text, cells: Map(index -> text) }]
  if (box.tagName === 'TABLE') {
    const wrap = box.closest('.dataTables_wrapper');
    const headRows = [...box.querySelectorAll('thead tr')].filter(r => r.cells.length);
    const scrollHead = wrap && wrap.querySelector('.dataTables_scrollHead table');
    const hr = (headRows.length ? headRows : [...(scrollHead ? scrollHead.querySelectorAll('thead tr') : [])]).pop();
    if (!hr) return { ok: false, error: 'the table has no header row' };
    let at = 0;
    for (const c of hr.cells) { heads.push({ name: norm(c.innerText || c.textContent), index: at }); at += c.colSpan || 1; }
    for (const r of [...box.querySelectorAll('tbody tr')].filter(vis)) {
      const cells = new Map();
      let i = 0;
      for (const c of r.cells) { for (let j = 0; j < (c.colSpan || 1); j++) cells.set(i + j, norm(c.innerText)); i += c.colSpan || 1; }
      rows.push({ text: norm(r.innerText), cells });
    }
  } else {
    const colOf = (c, i) => (c.hasAttribute('aria-colindex') ? Number(c.getAttribute('aria-colindex')) : i);
    const byIndex = new Map();   // a later header row (the column names) wins over a group header above it
    for (const hr of box.querySelectorAll('[role=row]')) {
      const hc = [...hr.querySelectorAll('[role=columnheader]')];
      hc.forEach((c, i) => { const n = norm(c.innerText || c.textContent); if (n) byIndex.set(colOf(c, i), n); });
    }
    heads = [...byIndex].map(([index, name]) => ({ name, index }));
    if (!heads.length) return { ok: false, error: 'the grid has no column headers (role=columnheader)' };
    const merged = new Map();   // aria-rowindex -> one row (a row split into pinned-left / centre / pinned-right parts)
    let n = 0;
    for (const r of box.querySelectorAll('[role=row]')) {
      const cs = [...r.querySelectorAll('[role=gridcell], [role=cell], [role=rowheader]')];
      if (!cs.length || !vis(r)) continue;
      const id = r.hasAttribute('aria-rowindex') ? 'r' + r.getAttribute('aria-rowindex') : 'n' + n++;
      const row = merged.get(id) || { text: '', cells: new Map() };
      cs.forEach((c, i) => row.cells.set(colOf(c, i), norm(c.innerText)));
      merged.set(id, row);
    }
    rows = [...merged.values()].map(r => ({ ...r, text: [...r.cells.values()].join(' ') }));
  }
  const want = norm(column);
  const head = heads.find(h => h.name === want) || heads.find(h => h.name && h.name.includes(want));
  if (!head) return { ok: false, error: `no "${column}" column; the columns are: ${heads.map(h => h.name).filter(Boolean).join(', ')}` };
  const k = norm(key);
  let found = rows.filter(r => [...r.cells.values()].some(c => c === k));
  if (!found.length) found = rows.filter(r => r.text.includes(k));
  if (!found.length) {
    return { ok: false, error: `no row contains "${key}" (${rows.length} rows shown` +
      (rows.length ? `, first: ${rows.slice(0, 3).map(r => r.text.slice(0, 80)).join(' | ')}` : '') + ')' };
  }
  const v = norm(value);
  const cells = found.map(r => r.cells.get(head.index) || '');
  if (cells.some(c => c.includes(v))) return { ok: true };
  return { ok: false, error: `its "${column}" cell shows "${cells.slice(0, 3).join('" / "')}"` };
}

async function runAction(page, step) {
  netLog(page);   // before the action, so every request it starts is seen
  const t0 = Date.now();
  switch (step.kind) {
    case 'badHint':
      throw new Error(`The runner cannot read the selector (${step.hint}). Start it with # or . and use ids, classes, ` +
        'tag names, :first-child / :nth-child(n) and > only (no [attr], no quotes), e.g. (.side-item .ic-ai).');
    case 'navigate':
      try {
        await page.goto(step.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
      } catch (e) {
        if (/Download is starting/i.test(e.message)) {
          throw new Error(`This address downloads a file (a PDF print), it does not open as a page: ${step.url}. ` +
            'Remove this step and the text checks after it; check the saved data with SQL and the print by hand.');
        }
        // the previous step's page was still redirecting (e.g. eTail login -> Dashboard) and cancelled this one:
        // let that finish, then open the page again once
        if (!/ERR_ABORTED|interrupted by another navigation|frame was detached/i.test(e.message)) throw e;
        await page.waitForLoadState('load', { timeout: 15000 }).catch(() => {});
        await page.goto(step.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
      }
      await settleNet(page, t0, 15000);
      return;
    case 'type': {
      const el = (await byCss(page, step.css)) || await findField(page, step.target);
      if (!el) throw new Error(`Field "${step.target}"${step.css ? ` (${step.css})` : ''} not found`);
      await el.fill(step.value);
      await failIfFocusStolen(el, step);
      // A date field with a picker reads the typed text only on keyup; fill() sends none, so the picker kept its own
      // empty date and cleared the field on blur (TC-78 Ref Date). Tell the picker the value, then close it.
      await el.evaluate(e => {
        const $ = window.jQuery; if (!$) return;
        const j = $(e), v = e.value;
        if (j.data('datepicker') && typeof j.datepicker === 'function') { j.datepicker('update', v); j.datepicker('hide'); }
        else if (j.data('daterangepicker')) { /* range pickers: use "Set the date range" */ }
        else if (j.data('DateTimePicker')) j.data('DateTimePicker').date(v);
        else if (j.hasClass('hasDatepicker')) { j.datepicker('setDate', v); j.datepicker('hide'); }
        j.trigger('change');
      }).catch(() => {});
      return;
    }
    case 'select':
      return selectOption(page, step.target, step.value, step.css);
    case 'selectFirst': {
      // First real option (skips the empty "-- Select --"). Set on the <select> itself and fire change,
      // which also updates a Select2 widget and runs the page's own change handlers.
      const sel = await byCss(page, step.css);
      if (!sel) throw new Error(`Dropdown "${step.target}" (${step.css}) not found`);
      await retry(async () => (await sel.evaluate(el => [...(el.options || [])].some(o => o.value && !o.disabled))) || null);
      // Select2: pick that option through the widget, so the page's select2:select handlers run (see selectOption)
      const widget = await sel.evaluate((el, last) => {
        const s2 = el.classList.contains('select2-hidden-accessible') &&
          !!(el.nextElementSibling && /select2/.test(el.nextElementSibling.className || ''));
        const real = [...(el.options || [])].filter(x => x.value && !x.disabled);
        const o = last ? real[real.length - 1] : real[0];
        return s2 && o && o.text.trim() ? o.text.trim() : null;
      }, !!step.last).catch(() => null);
      if (widget) return selectOption(page, step.target, widget, step.css);
      const picked = await sel.evaluate((el, last) => {
        const real = [...(el.options || [])].filter(x => x.value && !x.disabled);
        const o = last ? real[real.length - 1] : real[0];
        if (!o) return null;
        el.value = o.value;
        el.dispatchEvent(new Event('change', { bubbles: true }));   // reaches every jQuery copy on the page
        return o.text.trim() || o.value;
      }, !!step.last);
      if (picked === null) throw new Error(`Dropdown "${step.target}" (${step.css}) has no options to pick`);
      await settleNet(page, t0, 10000);
      return;
    }
    case 'assertVisible': {
      const ok = await retry(async () => (await page.locator(step.css).first().isVisible()) || null);
      if (ok === null) throw new Error(`Expected ${step.target} (${step.css}) to be visible`);
      return;
    }
    case 'assertHidden': {
      // Not on the page counts as hidden. Every match must be hidden, not only the first one.
      const ok = await retry(async () => ((await page.locator(step.css).filter({ visible: true }).count()) === 0) || null);
      if (ok === null) throw new Error(`Expected ${step.target} (${step.css}) not to be visible`);
      return;
    }
    case 'click': {
      const el = (await byCss(page, step.css)) || await findClickable(page, step.target);
      if (!el) throw new Error(`"${step.target}"${step.css ? ` (${step.css})` : ''} not found to click`);
      const target = await toggleLabel(await select2Box(el));
      // The field typed in last still has focus: its blur handler runs on the mouse press and can move the layout, so
      // the button slides away before the release and the click lands on its parent (TC-218 on the server: mousedown
      // on the popup's Save, mouseup + click on .modal-footer, nothing saved). Let that happen before the press.
      // Not for a pick in the field's own suggestion list: blurring the field closes that list (jQuery UI autocomplete,
      // Select2, typeahead), so the item hid and the click waited 30 s (TC-7 Srivenkateswari, TC-60 Chinnannan, 28-11-2026).
      await page.evaluate(n => {
        const a = document.activeElement;
        const inList = n.closest('.ui-autocomplete, .ui-menu, [role=listbox], [role=option], .select2-results, .select2-drop, ' +
          '.select2-dropdown, .tt-menu, .typeahead, .dropdown-menu, .easy-autocomplete-container, .awesomplete');
        if (a && a !== document.body && a !== n && !n.contains(a) && !inList) a.blur();
      }, await target.elementHandle()).catch(() => {});
      await page.waitForTimeout(200);
      await traceStart(page, target);
      let box = await target.boundingBox().catch(() => null);
      const tClick = Date.now();   // requests counted from the press, not from the blur before it
      await target.click();
      let t = await traceRead(page, target, box);
      if (t && t.missed && await target.isVisible().catch(() => false)) {   // still missed: the page moved anyway, once more
        await page.waitForTimeout(500);
        await traceStart(page, target);
        box = await target.boundingBox().catch(() => null);
        await target.click();
        const again = await traceRead(page, target, box);
        t = { text: `Click missed the element (${t.text.replace(/^Click trace: /, '')}); clicked again: ${again ? again.text.replace(/^Click trace: /, '') : 'ok'}` };
      }
      step.trace = t && t.text;
      await page.waitForLoadState('domcontentloaded', { timeout: 30000 }).catch(() => {});
      await settleNet(page, tClick, 15000);
      return;
    }
    case 'assertTitle': {
      // Case-insensitive: the dev server serves "Logimax | Login" while older cases say "LOGIMAX | Login".
      const v = step.value.toLowerCase();
      const title = await retry(async () => {
        const t = (await page.title()).toLowerCase();
        return (step.mode === 'is' ? t === v : t.includes(v)) ? t : null;
      });
      if (title === null) throw new Error(`Expected title ${step.mode} "${step.value}", got "${await page.title()}"`);
      return;
    }
    case 'assertUrl': {
      const ok = await retry(async () => page.url().includes(step.value) || null);
      if (ok === null) throw new Error(`Expected URL to contain "${step.value}", got "${page.url()}"`);
      return;
    }
    case 'assertText':
      // any VISIBLE match: the first match in the page can be hidden (e.g. a collapsed sidebar's "Dashboard" label)
      await page.getByText(step.value, { exact: false }).filter({ visible: true }).first().waitFor({ state: 'visible', timeout: 10000 });
      return;
    case 'dateRange': {
      // Sets the picker through its own API and fires its callback + 'apply' event, exactly like choosing a custom
      // range and pressing Apply (preset buttons cannot be clicked reliably).
      const DMY = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/;
      if (!DMY.test(step.from) || !DMY.test(step.to)) throw new Error(`Dates must be DD-MM-YYYY (got "${step.from}" / "${step.to}")`);
      const res = await page.evaluate(({ css, from, to }) => {
        const $ = window.jQuery;
        if (!$) return 'no jQuery on this page';
        const el = $(css).first();
        if (!el.length) return `element ${css} not found`;
        const drp = el.data('daterangepicker');
        if (!drp) return `${css} is not a date range picker`;
        const m = window.moment;
        const parse = d => { const [dd, mm, yy] = d.split(/[-/]/); return m ? m(`${yy}-${mm.padStart(2, '0')}-${dd.padStart(2, '0')}`, 'YYYY-MM-DD') : d; };
        drp.setStartDate(parse(from));
        drp.setEndDate(parse(to));
        // run the page's own callback: v1 keeps it as cb (fired by notify()), v2+ as callback
        if (typeof drp.updateView === 'function') drp.updateView();
        if (typeof drp.updateInputText === 'function') drp.updateInputText();
        if (typeof drp.notify === 'function') drp.notify();
        else if (typeof drp.callback === 'function') drp.callback(drp.startDate, drp.endDate, drp.chosenLabel);
        else if (typeof drp.cb === 'function') drp.cb(drp.startDate, drp.endDate, drp.chosenLabel);
        el.trigger('apply.daterangepicker', drp);
        return 'ok';
      }, { css: step.css, from: step.from, to: step.to });
      if (res !== 'ok') throw new Error(`Could not set the date range: ${res}`);
      await page.waitForTimeout(300);
      return;
    }
    case 'assertRequired': {
      let st = null;
      const ok = await retry(async () => {
        const el = await byCss(page, step.css);
        if (!el) return null;
        st = await el.evaluate(n => ({
          validates: !!n.willValidate, missing: !!(n.validity && n.validity.valueMissing),
          required: !!n.required, readonly: !!n.readOnly, disabled: !!n.disabled, value: 'value' in n ? String(n.value) : '',
        }));
        return st.validates && st.missing ? true : null;
      }, 3000);
      if (ok !== null) return;
      if (!st) throw new Error(`Field "${step.target}" (${step.css}) not found`);
      const why = !st.required ? 'it is not marked required in the page, so the browser does not block Save for it'
        : st.readonly || st.disabled ? `it is required but ${st.readonly ? 'read-only' : 'disabled'}, and the browser skips such fields: an empty one does not block Save`
        : `it has a value ("${st.value.slice(0, 40)}")`;
      throw new Error(`Expected ${step.target} (${step.css}) to be a required field left empty, but ${why}`);
    }
    case 'assertMessage': {
      let got = null;
      const ok = await retry(async () => {
        const el = await byCss(page, step.css);
        if (!el) return null;
        got = await el.evaluate(n => {
          const out = [];
          if (n.validationMessage) out.push(n.validationMessage);
          if (n.getAttribute('placeholder')) out.push(n.getAttribute('placeholder'));
          // an error text the page put next to the field (jQuery validate label.error, .help-block, .text-danger ...)
          const box = n.closest('.form-group, .col-md-3, .col-md-4, .col-md-6, .col-sm-6, td') || n.parentElement;
          if (box) box.querySelectorAll('label.error, .error, .help-block, .text-danger, .invalid-feedback')
            .forEach(e => { if (e !== n && e.offsetParent !== null && e.innerText.trim()) out.push(e.innerText.trim()); });
          return out;
        });
        return got.some(t => t.toLowerCase().includes(step.value.toLowerCase())) || null;
      });
      if (ok === null) throw new Error(`Expected ${step.target} (${step.css}) to show the message "${step.value}", ` +
        (got && got.length ? `it shows: ${got.map(t => `"${t}"`).join(' / ')}` : got ? 'it shows no message' : 'field not found'));
      return;
    }
    case 'assertValue': {
      let got = null;
      const ok = await retry(async () => {
        const el = await byCss(page, step.css);
        if (!el) return null;
        got = String(await el.evaluate((n, all) => (n.tagName === 'SELECT' && all ? [...n.options].map(o => o.text.trim()).join(' | ')
          : ('value' in n && n.tagName !== 'BUTTON' ? n.value : n.innerText)) || '', step.contains)).trim();
        return (step.contains ? got.includes(step.value) : got === step.value) || null;
      });
      if (ok === null) throw new Error(`Expected ${step.target} (${step.css}) ${step.contains ? 'to contain' : 'to show'} "${step.value}", got "${got ?? 'not found'}"`);
      return;
    }
    case 'assertRowCell': {
      let got = null;
      const ok = await retry(async () => {
        const el = await byCss(page, step.css);
        if (!el) { got = { error: `${step.target} (${step.css}) not found` }; return null; }
        got = await el.evaluate(readRowCell, { key: step.key, column: step.column, value: step.value });
        return got.ok ? true : null;
      });
      if (ok === null) throw new Error(`Expected the row containing "${step.key}" in ${step.target} to show "${step.value}" ` +
        `in the "${step.column}" column: ${got ? got.error : 'nothing read'}`);
      return;
    }
    case 'typeKeys': {
      const el = await byCss(page, step.css);
      if (!el) throw new Error(`Field "${step.target}" (${step.css}) not found`);
      await el.click();
      await el.press('Control+A');
      await el.press('Delete');
      const asked = [];   // XHR / fetch the keys started: a search-as-you-type field
      const onReq = r => { if (['xhr', 'fetch'].includes(r.resourceType())) asked.push(r); };
      page.on('request', onReq);
      await el.pressSequentially(step.value, { delay: 40 }).finally(() => page.off('request', onReq));
      await failIfFocusStolen(el, step);
      if (!asked.length) return;
      // A jQuery UI autocomplete that a keyup's AJAX attaches (eTail Tag No: getSearchTags) opens only on the NEXT key;
      // a person waits for it and presses an arrow key or Backspace. The runner's last key came before the reply
      // (TC-3 NSK-299). The live tag search answers in seconds (run 866: 6 s was not enough), so first wait for the
      // replies to all the keys, then press Down (the value stays as typed), and if the list is still closed, delete the
      // last key and type it again. The field counts as an autocomplete by its 'ui-autocomplete-input' class, whatever
      // jQuery copy made it (run 860: window.jQuery was not the page's UI copy).
      await Promise.race([Promise.all(asked.map(r => r.response().catch(() => null))), page.waitForTimeout(20000)]);
      const state = () => el.evaluate(e => ({
        ac: e.classList.contains('ui-autocomplete-input'),
        open: [...document.querySelectorAll('.ui-autocomplete')].some(m => m.offsetParent !== null),
      })).catch(() => ({}));
      for (let i = 0, tries = 0; i < 10 && tries < 3; i++) {
        await page.waitForTimeout(400);
        const st = await state();
        if (st.open) break;
        if (!st.ac) continue;   // only an autocomplete gets keys (a rate / number box must keep its value)
        tries++;
        if (tries < 3) await el.press('ArrowDown');
        else { await el.press('Backspace'); await el.press(step.value.slice(-1)); }
      }
      return;
    }
    case 'press': {
      const el = (await byCss(page, step.css)) || await findField(page, step.target);
      if (!el) throw new Error(`Field "${step.target}"${step.css ? ` (${step.css})` : ''} not found`);
      await el.press(step.key);
      await settleNet(page, t0, 10000);
      return;
    }
    case 'wait':
      await page.waitForTimeout(step.ms);
      return;
    default:
      throw new Error('Unsupported step');
  }
}

// Polls a check for up to `ms` (eTail pages redirect after AJAX, e.g. login), returns null on timeout.
async function retry(check, ms = 10000) {
  const end = Date.now() + ms;
  for (;;) {
    try { const v = await check(); if (v !== null) return v; } catch (_) { /* page navigating */ }
    if (Date.now() > end) return null;
    await new Promise(r => setTimeout(r, 300));
  }
}

// CLAUDE.md UI rule: NaN / undefined / Infinity must never reach the screen.
async function uiRuleCheck(page) {
  const text = await page.locator('body').innerText().catch(() => '');
  const hits = [];
  for (const bad of ['NaN', 'undefined', 'Infinity']) {
    if (new RegExp(`(^|[^A-Za-z])${bad}([^A-Za-z]|$)`).test(text)) hits.push(bad);
  }
  return hits;
}

// The form on screen when a step fails, in screen order: each field's label, hint, value, whether it is mandatory and
// empty, and the error shown next to it. With only the failed line, the Tester Assistant guessed one field per run
// (12 -> 22 -> 26 -> 32 steps over four runs); with the whole form it sees every mandatory field still empty at once.
// The open popup is read when there is one (that is where the user is). -> { popup, fields: ["* Karigar (#karigar) = '' MANDATORY EMPTY"] }
async function formSnapshot(page) {
  return page.evaluate(() => {
    const vis = n => !!n && n.offsetParent !== null && getComputedStyle(n).visibility !== 'hidden';
    const txt = s => (s || '').replace(/\s+/g, ' ').trim();
    const modals = [...document.querySelectorAll('.modal')].filter(m => vis(m) && /\b(in|show)\b/.test(m.className));
    const root = modals.length ? modals[modals.length - 1] : document;
    const s2box = el => (el.tagName === 'SELECT' && el.nextElementSibling && /select2/.test(el.nextElementSibling.className || '')
      ? el.nextElementSibling : null);
    const labelOf = el => {
      if (el.id) { const l = document.querySelector(`label[for="${CSS.escape(el.id)}"]`); if (l && txt(l.innerText)) return txt(l.innerText); }
      const wrap = el.closest('label'); if (wrap && txt(wrap.innerText)) return txt(wrap.innerText);
      // the label written just before the field (walking back from it and its wrappers inside the group): a group
      // often holds several fields - its FIRST label named eTail's Employee select "Billing To" (TC-511, 28-11-2026)
      const grp = el.closest('.form-group, .input-group');
      for (let n = el; n && n !== grp && n !== document.body; n = n.parentElement) {
        for (let p = n.previousElementSibling; p; p = p.previousElementSibling) {
          if (p.matches('input, select, textarea') || p.querySelector('input, select, textarea')) break;   // another field's
          const l = p.tagName === 'LABEL' ? p : p.querySelector('label');
          if (l && txt(l.innerText)) return txt(l.innerText);
        }
      }
      const fields = grp ? grp.querySelectorAll('input:not([type=hidden]), select, textarea').length : 0;
      const gl = grp && grp.querySelector('label');
      if (gl && txt(gl.innerText) && fields <= 1) return txt(gl.innerText);   // a group's label only when it has one field
      const td = el.closest('td'); const prev = td && td.previousElementSibling;
      if (prev && !prev.querySelector('input, select, textarea') && txt(prev.innerText)) return txt(prev.innerText);
      if (td) {   // a field in a table row: its column heading
        const table = td.closest('table'), idx = [...td.parentNode.children].indexOf(td);
        const head = table && table.querySelector('thead tr');
        const th = head && head.children[idx];
        if (th && txt(th.innerText)) return txt(th.innerText);
      }
      return el.getAttribute('placeholder') || el.name || el.id || el.tagName.toLowerCase();
    };
    const out = [];
    for (const el of root.querySelectorAll('input, select, textarea')) {
      const type = (el.type || '').toLowerCase();
      if (['hidden', 'submit', 'button', 'image', 'reset', 'file'].includes(type)) continue;
      if (el.closest('.dataTables_filter, .dataTables_length, .select2-search, .select2-container')) continue;
      const box = s2box(el);
      if (!vis(el) && !vis(box)) continue;
      let label = labelOf(el);
      // mandatory = the field's OWN label has "*" (or the field is required), not another label in the same group
      const star = /\*/.test(label) || el.required || el.getAttribute('aria-required') === 'true';
      label = label.replace(/\s*\*\s*/g, ' ').trim().slice(0, 40);
      let value;
      if (type === 'checkbox' || type === 'radio') value = el.checked ? 'checked' : 'not checked';
      else if (el.tagName === 'SELECT') { const o = el.options[el.selectedIndex]; value = o && o.value !== '' ? txt(o.text) : ''; }
      else value = type === 'password' && el.value ? '****' : txt(el.value);
      const empty = value === '' && type !== 'checkbox' && type !== 'radio';
      const grp = el.closest('.form-group, td, .input-group');
      const errEl = grp && [...grp.querySelectorAll('.help-block, .invalid-feedback, label.error, span.error')].find(e => vis(e) && !e.closest('label') && /[a-z0-9]/i.test(txt(e.innerText)));   // not a label's "*" mark
      const bad = el.classList.contains('error') || el.classList.contains('is-invalid') || !!(grp && grp.classList.contains('has-error'));
      const hint = el.id ? `#${el.id}` : el.name ? `[name=${el.name}]` : (el.className ? '.' + String(el.className).trim().split(/\s+/)[0] : '');
      out.push(`${star ? '* ' : ''}${label}${hint ? ` (${hint})` : ''} = '${String(value).slice(0, 40)}'` +
        (empty && star ? ' MANDATORY EMPTY' : empty ? ' empty' : '') + (el.disabled || el.readOnly ? ' (read-only)' : '') +
        (errEl ? ` [error: ${txt(errEl.innerText).slice(0, 80)}]` : bad ? ' [marked as error]' : ''));
      if (out.length >= 60) break;
    }
    const top = modals[modals.length - 1];
    const title = top ? txt((top.querySelector('.modal-title') || {}).innerText || '') || 'a popup' : '';
    return { popup: title, fields: out };
  }).catch(() => ({ popup: '', fields: [] }));
}

module.exports = { parseStep, runAction, uiRuleCheck, formSnapshot };
