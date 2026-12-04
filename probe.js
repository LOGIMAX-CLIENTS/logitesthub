#!/usr/bin/env node
// Page probe: signs in the way a run does, opens each page and reads how it really behaves - nothing is clicked or saved.
// Usage: node probe.js --vars <variables.json> [--login <login helper.md>] <url> [<url> ...]
// Prints one line "PROBE_JSON: {...}" with { ok, error, pages: [{ url, final_url, title, popup, messages, fields,
// buttons, traps }] }.
//
// Why: the Test Assistant reads the code, not the live page. A default the page picks on open (Country = India), a
// field that is required but read-only (Customer Age), a field that takes the focus back when left empty (E-Mail) and
// a popup that opens on load are not in the view file - each cost one failed run (TC-225, TC-228, TC-229). Read once
// from the real screen and given to the AI, the first draft already knows them.
const fs = require('fs');
const { chromium } = require('playwright');
const { loadVars, fill, makeMasker } = require('./lib/vars');
const { parseStep, runAction } = require('./lib/actions');
const { parseCase } = require('./lib/testcase');

const MAX_FIELDS = 80, MAX_OPTIONS = 40, MAX_TRAPS = 30;

function args(argv) {
  const a = { urls: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--vars') a.vars = argv[++i];
    else if (argv[i] === '--login') a.login = argv[++i];
    else if (argv[i] === '--headed') a.headed = true;
    else a.urls.push(argv[i]);
  }
  return a;
}

// Every visible field of the page (or of the popup open on it), with what the page set on open.
async function readPage(page) {
  return page.evaluate(({ MAX_FIELDS, MAX_OPTIONS }) => {
    const vis = n => !!n && n.offsetParent !== null && getComputedStyle(n).visibility !== 'hidden';
    const txt = s => (s || '').replace(/\s+/g, ' ').trim();
    // a Bootstrap modal, an ARIA / <dialog> popup or a SweetAlert - any app, not only eTail
    const modals = [...document.querySelectorAll('.modal, [role=dialog], [role=alertdialog], dialog[open], .swal2-popup')]
      .filter(m => vis(m) && (!m.classList.contains('modal') || /\b(in|show)\b/.test(m.className)));
    const top = modals[modals.length - 1];
    const s2box = el => (el.tagName === 'SELECT' && el.nextElementSibling && /select2/.test(el.nextElementSibling.className || '')
      ? el.nextElementSibling : null);
    const labelOf = el => {
      if (el.id) { const l = document.querySelector(`label[for="${CSS.escape(el.id)}"]`); if (l && txt(l.innerText)) return txt(l.innerText); }
      const wrap = el.closest('label'); if (wrap && txt(wrap.innerText)) return txt(wrap.innerText);
      const grp = el.closest('.form-group, .input-group');
      for (let n = el; n && n !== grp && n !== document.body; n = n.parentElement) {
        for (let p = n.previousElementSibling; p; p = p.previousElementSibling) {
          if (p.matches('input, select, textarea') || p.querySelector('input, select, textarea')) break;
          const l = p.tagName === 'LABEL' ? p : p.querySelector('label');
          if (l && txt(l.innerText)) return txt(l.innerText);
        }
      }
      const gl = grp && grp.querySelector('label');
      if (gl && txt(gl.innerText) && grp.querySelectorAll('input:not([type=hidden]), select, textarea').length <= 1) return txt(gl.innerText);
      const td = el.closest('td'); const prev = td && td.previousElementSibling;
      if (prev && !prev.querySelector('input, select, textarea') && txt(prev.innerText)) return txt(prev.innerText);
      return el.getAttribute('placeholder') || el.name || el.id || '';
    };
    const fields = [];
    for (const el of document.querySelectorAll('input, select, textarea')) {
      const type = (el.type || el.tagName).toLowerCase();
      if (['hidden', 'submit', 'button', 'image', 'reset'].includes(type)) continue;
      if (el.closest('.dataTables_filter, .dataTables_length, .select2-search, .select2-container')) continue;
      const box = s2box(el);
      if (!vis(el) && !vis(box)) continue;
      const raw = labelOf(el);
      const f = {
        id: el.id ? '#' + el.id : (el.name ? `[name=${el.name}]` : ''),
        label: raw.replace(/\s*\*\s*/g, ' ').trim().slice(0, 50), type,
        star: /\*/.test(raw), required: !!el.required, readonly: !!el.readOnly, disabled: !!el.disabled,
        in_popup: !!(top && top.contains(el)),
      };
      if (type === 'checkbox' || type === 'radio') f.value = el.checked ? 'checked' : '';
      else if (el.tagName === 'SELECT') {
        const o = el.options[el.selectedIndex];
        f.value = o && o.value !== '' ? txt(o.text).slice(0, 60) : '';
        if (f.value) f.option_value = o.value.slice(0, 30);
        f.select2 = !!box;
        f.options_count = [...el.options].filter(x => x.value !== '').length;
        f.options = [...el.options].filter(x => x.value !== '').slice(0, MAX_OPTIONS).map(x => txt(x.text).slice(0, 40));
      } else f.value = type === 'password' && el.value ? '****' : txt(el.value).slice(0, 60);
      if (el.maxLength > 0) f.maxlength = el.maxLength;
      if (el.getAttribute('pattern')) f.pattern = el.getAttribute('pattern').slice(0, 60);
      if (el.getAttribute('min')) f.min = el.getAttribute('min');
      if (el.getAttribute('max')) f.max = el.getAttribute('max');
      if (el.getAttribute('placeholder')) f.placeholder = el.getAttribute('placeholder').slice(0, 40);
      const cls = String(el.className || '');
      const hints = ['datepicker', 'date', 'numeric', 'number', 'decimal', 'mobile', 'email', 'autocomplete', 'typeahead']
        .filter(h => new RegExp(`\\b${h}`, 'i').test(cls));
      if (hints.length) f.class_hints = hints;
      if (el.getAttribute('onkeypress') || el.getAttribute('oninput')) f.key_filter = true;   // e.g. digits only
      fields.push(f);
      if (fields.length >= MAX_FIELDS) break;
    }
    const buttons = [...document.querySelectorAll('button, input[type=submit], input[type=button], a.btn')]
      .filter(vis).map(b => ({ text: txt(b.innerText || b.value).slice(0, 30), id: b.id ? '#' + b.id : '' }))
      .filter(b => b.text || b.id).slice(0, 25);
    const heads = [...document.querySelectorAll('h1, h2, h3, .page-header, .box-title, .content-header h1, .breadcrumb')]
      .filter(vis).map(h => txt(h.innerText).slice(0, 80)).filter(Boolean).slice(0, 5);
    const msgs = [...document.querySelectorAll('#toaster .alert, .toast-message, .jq-toast-single, .swal2-html-container, .alert-danger, .alert-warning, .alert-info')]
      .filter(vis).map(e => txt(e.innerText).replace(/^\W*Close\s+/, '').slice(0, 150)).filter(Boolean).slice(0, 5);
    const popup = top ? txt((top.querySelector('.modal-title, .swal2-title, [class*=title], h1, h2, h3, h4') || {}).innerText || '')
      .slice(0, 80) || 'a popup' : '';
    return { title: document.title.slice(0, 80), heads, popup, messages: msgs, fields, buttons };
  }, { MAX_FIELDS, MAX_OPTIONS });
}

// A field that takes the focus back when it is left empty (eTail's E-Mail: its blur handler re-focuses it), so the
// text of the NEXT step goes into it (TC-225). Focus each empty text field, move to another field, and see who has it.
async function findTraps(page) {
  return page.evaluate(async MAX_TRAPS => {
    const vis = n => !!n && n.offsetParent !== null && getComputedStyle(n).visibility !== 'hidden';
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const all = [...document.querySelectorAll('input, textarea')].filter(el =>
      vis(el) && !el.readOnly && !el.disabled && !el.value && /^(text|email|tel|number|password|search|url|textarea|)$/.test((el.type || '').toLowerCase()));
    const traps = [];
    for (const el of all.slice(0, MAX_TRAPS)) {
      const other = all.find(x => x !== el && !el.contains(x));
      if (!other) break;
      el.focus(); await sleep(50);
      if (document.activeElement !== el) continue;
      other.focus(); await sleep(250);
      if (document.activeElement === el) traps.push(el.id ? '#' + el.id : (el.name ? `[name=${el.name}]` : el.tagName.toLowerCase()));
      el.blur(); other.blur();
      if (document.activeElement === el) { document.body.focus(); }
    }
    return traps;
  }, MAX_TRAPS).catch(() => []);
}

// A dropdown whose options the page loads only after another one is picked (eTail payment/add: Employee is empty until
// a Branch is chosen), so the first read shows "0 options" and a wrong option name in the draft is not caught (run
// #6163 failed on "Developer Logimax"; the list has "Developer - 1111111111"). Pick the first option of each empty
// dropdown in screen order (parent before child, up to MAX_PARENTS), wait for the page's own script, and read the
// dropdowns whose list changed. Only the form on screen changes - nothing is clicked or saved.
const MAX_PARENTS = 4;
async function findDependents(page) {
  return page.evaluate(async ({ MAX_PARENTS, MAX_OPTIONS }) => {
    const vis = n => !!n && n.offsetParent !== null && getComputedStyle(n).visibility !== 'hidden';
    const txt = s => (s || '').replace(/\s+/g, ' ').trim();
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const key = el => (el.id ? '#' + el.id : (el.name ? `[name=${el.name}]` : ''));
    const shown = el => vis(el) || (el.nextElementSibling && /select2/.test(el.nextElementSibling.className || '') && vis(el.nextElementSibling));
    const selects = () => [...document.querySelectorAll('select')].filter(el => key(el) && !el.disabled && shown(el));
    const opts = el => [...el.options].filter(o => o.value !== '').map(o => txt(o.text).slice(0, 40));
    const labelOf = el => {
      const l = el.id && document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      const g = el.closest('.form-group');
      return txt((l && l.innerText) || (g && g.querySelector('label') && g.querySelector('label').innerText) || key(el))
        .replace(/\s*\*\s*/g, ' ').trim().slice(0, 40);
    };
    const out = {}, tried = new Set();
    for (let i = 0; i < MAX_PARENTS; i++) {
      const parent = selects().find(el => !tried.has(key(el)) && !el.value && opts(el).length);
      if (!parent) break;
      tried.add(key(parent));
      const before = new Map(selects().filter(el => el !== parent).map(el => [key(el), opts(el).join('|')]));
      const first = [...parent.options].find(o => o.value !== '');
      parent.value = first.value;
      parent.dispatchEvent(new Event('change', { bubbles: true }));   // also runs jQuery / Select2 handlers (one call, one AJAX)
      let changed = [];
      for (let t = 0; t < 12; t++) {   // up to ~3.6 s for the page's AJAX to fill the child list
        await sleep(300);
        changed = selects().filter(el => el !== parent && before.has(key(el)) && before.get(key(el)) !== opts(el).join('|'));
        if (changed.length && t >= 2) break;
      }
      for (const el of changed) {
        const o = opts(el);
        if (o.length) out[key(el)] = { parent: `${labelOf(parent)} (${key(parent)})`, picked: txt(first.text).slice(0, 40),
          options_count: o.length, options: o.slice(0, MAX_OPTIONS) };
      }
    }
    return out;
  }, { MAX_PARENTS, MAX_OPTIONS }).catch(() => ({}));
}

(async () => {
  const a = args(process.argv.slice(2));
  const out = { ok: false, error: '', pages: [] };
  const print = () => console.log('PROBE_JSON: ' + JSON.stringify(out));
  if (!a.urls.length) { out.error = 'No page to open'; print(); return; }
  const { vars, secretValues } = a.vars ? loadVars(a.vars) : { vars: {}, secretValues: [] };
  const mask = makeMasker(secretValues);
  let browser;
  try {
    browser = await chromium.launch({ headless: !a.headed });
    const page = await (await browser.newContext({ viewport: { width: 1366, height: 768 } })).newPage();
    page.on('dialog', d => d.dismiss().catch(() => {}));   // an alert on blur / load must not hang the probe
    const loginText = a.login && fs.existsSync(a.login) ? fs.readFileSync(a.login, 'utf8') : '';
    for (const s of loginText ? parseCase('# probe\n', '.', loginText).steps : []) {
      const step = parseStep(fill(s.text, vars));
      if (step.needsAI) throw new Error(`The login step "${mask(s.text)}" needs AI; the probe runs without it`);
      try { await runAction(page, step); } catch (e) { throw new Error(`Sign-in step "${mask(s.text)}" failed: ${mask(e.message.split('\n')[0])}`); }
    }
    for (const raw of a.urls) {
      const url = fill(raw, vars);
      const p = { url };
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
        await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
        await page.waitForTimeout(800);   // Select2 / masks / on-load popups are set up by scripts after load
        p.final_url = page.url();
        Object.assign(p, await readPage(page));
        p.traps = await findTraps(page);
        const deps = await findDependents(page);   // last: it changes the dropdowns on screen
        for (const f of p.fields || []) if (f.id && deps[f.id]) f.after = deps[f.id];
      } catch (e) {
        p.error = mask(e.message.split('\n')[0]).slice(0, 300);
      }
      out.pages.push(p);
    }
    out.ok = true;
  } catch (e) {
    out.error = mask(String(e.message || e).split('\n')[0]).slice(0, 300);
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
  print();
})();
