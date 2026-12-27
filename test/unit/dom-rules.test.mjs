// The static rules for converted script files: node --test test/unit/dom-rules.test.mjs
// Runs tools/check-converted.mjs over js/, shared/, workers/ and worklets/, and tests its comment scanner and rules.
// Also compares the modulepreload links of index.html with what app.js imports.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { blankComments, checkFiles, checkSource, pageIds } from '../../tools/check-converted.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** Files exempt from the rules while they still drove the transplanted native markup. Every view is converted, so it stays empty. */
const PENDING = [];

/** Every script under the four published folders, '/'-separated and relative to the repository. */
function scripts() {
  return ['js', 'shared', 'workers', 'worklets']
    .flatMap((dir) => readdirSync(path.join(ROOT, dir), { recursive: true }).map((f) => `${dir}/${String(f).split(path.sep).join('/')}`))
    .filter((f) => /\.m?js$/.test(f))
    .sort();
}

describe('the comment scanner (blankComments)', () => {
  const same = (src, out) => {
    assert.equal(out.length, src.length, 'same length');
    assert.equal(out.split('\n').length, src.split('\n').length, 'same lines');
  };

  test('line and block comments become spaces; line breaks stay', () => {
    const src = 'const a = 1; // femto\n/* innerHTML\n   over two lines */ const b = 2;\n';
    const out = blankComments(src);
    same(src, out);
    assert.doesNotMatch(out, /femto|innerHTML/);
    assert.match(out, /const a = 1;/);
    assert.match(out.split('\n')[2], /^\s+const b = 2;$/);
  });

  test("a '//' inside a string is not a comment", () => {
    const src = "const url = 'https://example.org/a'; const two = \"http://x//y\"; // gone";
    const out = blankComments(src);
    assert.ok(out.includes("'https://example.org/a'"));
    assert.ok(out.includes('"http://x//y"'));
    assert.doesNotMatch(out, /gone/);
  });

  test('a template literal holding // is kept, and so is code inside its substitutions', () => {
    const src = 'const t = `http://${host /* inner */}/a//b ${ { a: `x//y` }.a }`; // tail\nnext();';
    const out = blankComments(src);
    same(src, out);
    assert.ok(out.includes('`http://${host'));
    assert.ok(out.includes('/a//b'));
    assert.ok(out.includes('`x//y`'));
    assert.doesNotMatch(out, /inner|tail/);
    assert.match(out, /next\(\);$/);
  });

  test('a block comment holding a quote does not open a string', () => {
    const src = "/* it's a \"comment\" with a ` too */ const s = 'kept'; // and it's over\nconst t = 'also';";
    const out = blankComments(src);
    assert.ok(out.includes("const s = 'kept';"));
    assert.ok(out.includes("const t = 'also';"));
    assert.doesNotMatch(out, /comment|over/);
  });

  test('a quote or // inside a regular expression does not start a string or a comment', () => {
    const src = "const re = /['\"]\\/\\//g; const q = a / b; // gone\nconst after = 'kept';";
    const out = blankComments(src);
    assert.ok(out.includes("/['\"]\\/\\//g"));
    assert.ok(out.includes('a / b;'));
    assert.ok(out.includes("const after = 'kept';"));
    assert.doesNotMatch(out, /gone/);
  });

  test('an escaped quote does not end a string', () => {
    const out = blankComments("const s = 'it\\'s // here'; // gone");
    assert.ok(out.includes("'it\\'s // here'"));
    assert.doesNotMatch(out, /gone/);
  });
});

describe('the rules (checkSource)', () => {
  const ids = new Set(['app', 'settings', 'gate-title']);
  const messages = (src) => checkSource(src, ids).map((h) => `${h.line}: ${h.message}`);
  const flagged = (src, part) => {
    const got = messages(src);
    assert.ok(got.some((m) => m.includes(part)), `expected a hit with ${JSON.stringify(part)}, got ${JSON.stringify(got)}`);
  };
  const clean = (src) => assert.deepEqual(messages(src), []);

  test('markup built from strings', () => {
    for (const src of ["el.innerHTML = '<b>x</b>';", 'el.outerHTML;', "el.insertAdjacentHTML('beforeend', s);", 'new DOMParser();',
      'el.setHTML(s);', "document.write('x');"]) flagged(src, 'builds markup from a string');
    clean("el.textContent = 'x'; // innerHTML would be wrong");
  });

  test('helpers and selectors of the native controls', () => {
    flagged("sel.append(new Option('a', '1'));", 'new Option()');
    flagged("root.querySelector('button[data-x]');", 'button[');
    flagged('const B = `button[data-cue]`;', 'button[');
    clean("root.closest('wa-button[data-x]');");
    flagged("const v = '--femto-color';", 'old CSS framework');
    flagged("addEventListener('hashchange', f);", 'hashchange');
    flagged("document.querySelector('dialog[open]');", 'native dialog');
    clean("document.querySelector('wa-dialog[open], dialog[open]');");
    flagged("btn.setAttribute('aria-busy', 'true');", 'aria-busy');
    flagged("recordBtn.setAttribute('aria-busy', 'true');", 'aria-busy');
    clean("cell.setAttribute('aria-busy', 'true');");
  });

  test('the line of a hit is the line in the file', () => {
    assert.deepEqual(checkSource("// one\n/* two\n three */\nel.innerHTML = '';\n", ids).map((h) => h.line), [4]);
  });

  test('id lookups are checked against the page; other # strings are not id claims', () => {
    flagged("document.getElementById('nope');", '#nope');
    flagged("const $ = (id) => document.getElementById(id); $('gone');", '#gone');
    flagged("root.querySelector('#app > #missing-one');", '#missing-one');
    flagged("el.closest('#old-card');", '#old-card');
    flagged("el.matches('#old-card, .x');", '#old-card');
    clean("document.getElementById('app'); $('settings'); root.querySelector('#app #gate-title');");
    clean("location.hash = '#session/bench'; const msg = 'the private field #pcm';");
    clean("root.querySelector('a[href=\"#session/bench\"]');");
    clean("// document.getElementById('leave') is gone\n/* `#library` */");
  });

  test('ids built at run time are skipped', () => {
    clean('document.getElementById(`${view}-title`);');
    clean('root.querySelector(`#song-${id} td`);');
    clean("document.getElementById('mix-vol-drums'); document.getElementById('selftest-row-3');");
    clean("root.querySelector('#fs-action-next, #fs-dev-1, #import-job-12, #section-2, #song-0123456789abcdef');");
  });

  test('static ids that share a run-time prefix are still checked', () => {
    // Checked against the real page: index.html has these static ids.
    assert.deepEqual(checkSource("document.getElementById('import-jobs'); $('section-list'); root.querySelector('#song-file, #import-form');", pageIds()), []);
    flagged("document.getElementById('import-jobz');", '#import-jobz');
    flagged("$('song-file-old');", '#song-file-old');
    flagged("root.querySelector('#section-list-old li');", '#section-list-old');
    flagged("document.getElementById('mix-drums-vol');", '#mix-drums-vol');
    flagged("document.getElementById('song-ff');", '#song-ff');
  });

  test('pageIds reads every id of index.html, templates included', () => {
    const ids2 = pageIds();
    for (const id of ['app', 'session-root', 'settings', 'confirm-dialog', 'gate-title', 'tpl-session', 'library-title']) {
      assert.ok(ids2.has(id), id);
    }
    assert.deepEqual([...pageIds('<p id="a"></p><template><i id="b"></i></template>')], ['a', 'b']);
  });
});

describe('the script files obey the rules', () => {
  test('every script outside PENDING is clean', () => {
    const files = scripts().filter((f) => !PENDING.includes(f));
    assert.ok(files.length > 100, `only ${files.length} scripts found`);
    assert.deepEqual(checkFiles(files.map((f) => path.join(ROOT, f))), []);
  });

  test('every PENDING entry is a script of the site', () => {
    const all = scripts();
    for (const f of PENDING) assert.ok(all.includes(f), `${f} is not a script of the site`);
  });

  test('the command line reports file:line and exits 1 on a hit, 0 when clean', () => {
    const tool = path.join(ROOT, 'tools/check-converted.mjs');
    const ok = spawnSync(process.execPath, [tool, 'js/ui/wa.js', 'js/ui/modal.js'], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stderr);
    // No script of the site breaks a rule any more, so the failing input is a throwaway file outside the repository.
    const dir = mkdtempSync(path.join(tmpdir(), 'check-converted-'));
    try {
      const file = path.join(dir, 'bad.js');
      writeFileSync(file, "const a = 1;\nel.innerHTML = '<b>x</b>';\n");
      const bad = spawnSync(process.execPath, [tool, file], { cwd: ROOT, encoding: 'utf8' });
      assert.equal(bad.status, 1);
      const name = path.relative(ROOT, file);
      assert.ok(bad.stderr.split('\n').some((line) => line.startsWith(`${name}:2: `)), bad.stderr);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('index.html preloads every module that app.js imports, directly or not, and no other', () => {
  const found = new Set(['app.js']);
  for (const file of found) {
    const src = blankComments(readFileSync(path.join(ROOT, file), 'utf8'));
    for (const [, spec] of src.matchAll(/^(?:import|export)\b[^'";]*'(\.[^']+)'/gm)) found.add(path.posix.join(path.posix.dirname(file), spec));
  }
  found.delete('app.js');
  const html = readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const linked = [...html.matchAll(/<link rel="modulepreload" href="([^"]+)">/g)].map((m) => m[1]);
  assert.deepEqual(linked.sort(), [...found].sort());
});
