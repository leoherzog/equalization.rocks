// The static rules for converted script files: node --test test/unit/dom-rules.test.mjs
// Runs tools/check-converted.mjs over js/, workers/ and worklets/, and tests its comment scanner and rules.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { blankComments, checkFiles, checkSource, pageIds } from '../../tools/check-converted.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** Files that still drive the transplanted native markup. Each conversion package removes its own; the list ends empty. */
const PENDING = [
  'js/ui/play-view.js', 'js/ui/grid-tools.js', 'js/ui/timeline-canvas.js',
  'js/ui/cues-view.js', 'js/ui/mixer-view.js', 'js/ui/follow-view.js', 'js/ui/footswitch-view.js',
  'js/ui/bench-view.js', 'js/nav/improviser.js', 'js/bench/calibration-flow.js', 'js/input/sources/screen.js',
];

/** Every script under the three published folders, '/'-separated and relative to the repository. */
function scripts() {
  return ['js', 'workers', 'worklets']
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
    clean("document.getElementById('mix-drums-vol'); document.getElementById('selftest-row-3');");
    clean("root.querySelector('#fs-row-1, #import-abc, #section-2, #song-ff');");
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
    const bad = spawnSync(process.execPath, [tool, PENDING[0]], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, new RegExp(`^${PENDING[0].replace(/[./]/g, '\\$&')}:\\d+: `, 'm'));
  });
});
