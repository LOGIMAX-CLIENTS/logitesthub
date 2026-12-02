const fs = require('fs');
const path = require('path');

// Shared helpers (login.md, ...) for cases that have no folder of their own, e.g. uploaded in the web app.
const DEFAULT_HELPERS = process.env.LTH_HELPERS_DIR || 'tests/helpers';

// "@import ../helpers/login.md" -> that file's lines, in place (nested imports too).
// Looked up relative to baseDir (the case's own folder), then by file name in the shared helpers folder.
// A missing helper throws: running on without the login steps would only fail later with a confusing error.
function expandImports(text, baseDir, seen = [], depth = 0) {
  return text.split(/\r?\n/).map(raw => {
    const m = raw.trim().match(/^@import\s+(.+?)\s*$/);
    if (!m) return raw;
    const ref = m[1].replace(/^["']|["']$/g, '');
    const tries = [baseDir && path.resolve(baseDir, ref), path.join(DEFAULT_HELPERS, path.basename(ref))].filter(Boolean);
    const file = tries.find(f => fs.existsSync(f) && fs.statSync(f).isFile());
    if (!file) throw new Error(`Helper not found: ${ref} (looked in ${tries.join(' , ')})`);
    if (seen.includes(file) || depth >= 5) throw new Error(`Helper imports itself in a loop: ${ref}`);
    const helper = fs.readFileSync(file, 'utf8').replace(/^---[\s\S]*?\n---\s*\n/, '')
      .split(/\r?\n/).filter(l => !/^# /.test(l.trim())).join('\n');   // a helper's own "# " title must not replace the case title
    return expandImports(helper, path.dirname(file), [...seen, file], depth + 1);
  }).join('\n');
}

// The project's login helper goes in front of every case, so nobody writes login steps by hand.
// Skipped when the case says "login: none" in its front matter (a test of the login page itself),
// or when it already signs in on its own (a "## Sign in" / "## Login" section, or an @import of a login helper).
// A section only counts as the case's own sign-in when its title STARTS with Sign in / Log in / Login (not "Login
// Password", "Login Id" ...), or when a section whose title names it really signs in (clicks Sign In / Login, opens a
// login URL, types a user name). TC-228 "## Only Login Password empty" (a Customer form field) skipped the helper, the
// run was never signed in and every step after the first Navigate met the Sign In page (runs 5963-5965).
const SIGNIN_TITLE = /^\s*##+\s*(?:sign\s*in|log\s*in|login)\b(?!\s*(?:password|pass\s*word|id|name|field|mobile|otp)\b)/i;
const SIGNIN_STEP = /^\s*(?:click (?:the |on )?['"]?(?:sign\s*in|log\s*in|login)\b|navigate to \S*log_?in|type .+? into the (?:user\s*name|username)\b)/i;
function skipsLogin(text) {
  const fm = (text.match(/^---\s*\n([\s\S]*?)\n---\s*\n/) || [])[1] || '';
  if (/^\s*login\s*:\s*['"]?(none|no|off|false|skip)['"]?\s*$/im.test(fm) || /^\s*@import\s+\S*login/im.test(text)) return true;
  const sections = text.split(/^(?=\s*##+\s)/m).filter(s => /^\s*##+\s/.test(s));
  return sections.some(s => {
    const [title, ...body] = s.split(/\r?\n/);
    if (SIGNIN_TITLE.test(title)) return true;
    return /\b(?:sign\s*in|log\s*in|login)\b/i.test(title) && body.some(l => SIGNIN_STEP.test(l));
  });
}

function withLogin(text, loginText) {
  if (!loginText || !loginText.trim() || skipsLogin(text)) return text;
  const steps = loginText.replace(/^---[\s\S]*?\n---\s*\n/, '').split(/\r?\n/)
    .filter(l => l.trim() && !/^#\s/.test(l.trim())).join('\n');
  const block = `## Sign in (project login helper)\n${steps}\n`;
  const head = text.match(/^(---[\s\S]*?\n---\s*\n)?(\s*# .*\n)?/)[0];   // keep front matter + title first
  return head + (head && !head.endsWith('\n\n') ? '\n' : '') + block + '\n' + text.slice(head.length);
}

// Reads a TestMU-Ai _test.md: front matter is skipped, "# " is the title,
// "## " starts a section, every other non-empty line is one step.
function parseCase(text, baseDir, loginText) {
  text = String(text).replace(/^﻿/, '');   // a BOM (Windows PowerShell) would hide the front matter
  const body = expandImports(withLogin(text, loginText).replace(/^---[\s\S]*?\n---\s*\n/, ''), baseDir);
  let title = 'Untitled test', section = '';
  const steps = [];
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (/^# /.test(line)) { title = line.slice(2).trim(); continue; }
    if (/^##+ /.test(line)) { section = line.replace(/^##+ /, '').trim(); continue; }
    steps.push({ section, text: line.replace(/^(\d+\.|[-*])\s+/, '') });
  }
  return { title, steps };
}

module.exports = { parseCase, expandImports, withLogin, skipsLogin };
