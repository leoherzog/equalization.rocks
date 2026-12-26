// Unit tests for the Cloudflare Pages deployment (AGENTS.md "Publishing", ARCHITECTURE.md §1 Deployment):
// tools/build-site.mjs and _headers. Offline. Run: node --test test/unit/deploy.test.mjs
//
// Pages serves exactly the folder that tools/build-site.mjs writes, each file with the headers in _headers.
// These tests keep that folder equal to what the page loads (the host tabs and Session Musician), under
// Cloudflare's 25 MiB limit per file, free of the docs, tests, tools and package files, and keep the headers
// equal to the dev server's. Serving the repository root as is must keep working too, so every root entry is
// either published or listed as deliberately not published.

import { after, before, test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SITE, PAGES_CONFIG, NOT_SITE, MAX_FILE_BYTES, buildSite } from '../../tools/build-site.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SCRIPT = path.join(ROOT, 'tools/build-site.mjs');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

/** The host's own modules at the repository root (everything of Session Musician lives under js/, workers/, worklets/). */
const HOST_MODULES = SITE.filter((n) => n.endsWith('.js'));

let tmp;
let site;
before(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'session-site-'));
  site = buildSite(path.join(tmp, 'dist'));
});
after(() => rmSync(tmp, { recursive: true, force: true }));

/**
 * Top-level names that git tracks or would track. `--others --exclude-standard` sees a new file before its first
 * commit and leaves out ignored ones (.dev.vars, .DS_Store, node_modules). Without git, every non-dot entry.
 * @returns {{ names: string[], viaGit: boolean }}
 */
function rootEntries() {
  const r = spawnSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { cwd: ROOT, encoding: 'utf8' });
  if (r.error || r.status !== 0) {
    return { names: readdirSync(ROOT).filter((n) => !n.startsWith('.')), viaGit: false };
  }
  const names = new Set();
  for (const f of r.stdout.split('\0')) if (f) names.add(f.split('/')[0]);
  // A file deleted from the work tree but still in the index is not served; only what exists counts.
  return { names: [...names].filter((n) => existsSync(path.join(ROOT, n))).sort(), viaGit: true };
}

describe('tools/build-site.mjs', () => {
  test('the site, Pages config and not-published lists', () => {
    assert.deepEqual([...SITE], [
      'index.html', '404.html', 'styles.css', 'app.js', 'tabs.js', 'signalchain.js', 'mixer.js', 'effects.js',
      'mixer-worker.js', 'mixer-worklet.js', 'separation-model.js',
      'separation-runtime.js', 'separation-worker.js',
      'js', 'shared', 'workers', 'worklets', 'vendor', 'assets', 'robots.txt', 'sitemap.xml',
    ]);
    assert.deepEqual([...PAGES_CONFIG], ['_headers']);
    assert.ok(NOT_SITE.includes('.npmrc'), '.npmrc (the tracked registry config) is never published');
    const overlap = NOT_SITE.filter((n) => SITE.includes(n) || PAGES_CONFIG.includes(n));
    assert.deepEqual(overlap, []);
  });

  test('every root entry is published, Pages config, or deliberately not published', () => {
    const { names, viaGit } = rootEntries();
    const known = new Set([...SITE, ...PAGES_CONFIG, ...NOT_SITE]);
    const unlisted = names.filter((n) => !known.has(n));
    assert.deepEqual(unlisted, [], `root entries in none of SITE, PAGES_CONFIG, NOT_SITE (${viaGit ? 'git' : 'readdir'})`);
    const code = NOT_SITE.filter((n) => /\.(?:m?js|html)$/.test(n));
    assert.deepEqual(code, [], 'a root page or module must be published: serving the root as is would differ from dist');
    for (const name of [...SITE, ...PAGES_CONFIG]) assert.ok(existsSync(path.join(ROOT, name)), `missing ${name}`);
  });

  test('publishes the page, its modules and _headers, and nothing else', () => {
    for (const rel of ['index.html', 'styles.css', 'app.js', 'tabs.js', 'js/boot.js', 'js/app.js', 'workers/separation-worker.js',
      'worklets/capture-processor.js', 'vendor/onnxruntime-web/1.31.1/ort.webgpu.min.mjs',
      'vendor/signalsmith-stretch/1.3.2/SignalsmithStretch.mjs', 'assets/site.webmanifest', 'robots.txt', 'sitemap.xml', '_headers']) {
      assert.ok(site.files.includes(rel), rel);
    }
    const tops = new Set(site.files.map((f) => f.split('/')[0]));
    assert.deepEqual([...tops].sort(), [...SITE, ...PAGES_CONFIG].sort());
    for (const dir of ['test/', 'tools/', 'docs/', 'node_modules/']) {
      assert.ok(!site.files.some((f) => f.startsWith(dir)), `${dir} is never published`);
    }
    assert.ok(!site.files.some((f) => /^package(?:-lock)?\.json$/.test(f)), 'package files are never published');
    assert.deepEqual(site.files.filter((f) => f.endsWith('.md') && !f.startsWith('vendor/')), [], 'no Markdown outside vendor/');
    assert.ok(!site.files.includes('assets/generate.py'), 'the icon renderer is a dev tool');
    assert.ok(!site.files.some((f) => f.endsWith('.DS_Store')), 'Finder metadata is never published');
    assert.ok(!site.files.some((f) => f.endsWith('.wasm')), 'ORT\'s binary comes from a CDN, not from the site');
  });

  test('copies every file byte for byte', () => {
    for (const rel of site.files) {
      assert.ok(readFileSync(path.join(site.out, rel)).equals(readFileSync(path.join(ROOT, rel))), rel);
    }
  });

  test('404.html loads and links by root-absolute URLs, since Pages serves it at any path depth', () => {
    const urls = [...read('404.html').matchAll(/\b(?:href|src)="([^"]+)"/g)].map((m) => m[1]);
    assert.ok(urls.includes('/'), 'a link home');
    for (const url of urls) {
      assert.match(url, /^\/(?!\/)/, url);
      if (url !== '/') assert.ok(site.files.includes(url.slice(1)), url);
    }
  });

  test('every published file is under the 25 MiB limit per static asset', () => {
    assert.equal(MAX_FILE_BYTES, 25 * 2 ** 20);
    const big = site.files.filter((rel) => statSync(path.join(site.out, rel)).size > MAX_FILE_BYTES);
    assert.deepEqual(big, []);
  });

  test('everything the page and its modules load by a literal path is published', async () => {
    const files = new Set(site.files);
    const missing = [];
    const need = (from, target) => {
      const rel = path.posix.normalize(target);
      if (!files.has(rel)) missing.push(`${from} -> ${rel}`);
    };
    const external = (url) => /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(url);
    // index.html: every literal href and src (absolute URLs and fragments aside).
    for (const [, url] of read('index.html').matchAll(/\b(?:href|src)="([^"]+)"/g)) {
      if (!external(url)) need('index.html', url.split(/[?#]/)[0]);
    }
    // Root host modules: workers and worklet modules named by a document-relative literal.
    for (const file of HOST_MODULES) {
      const src = read(file);
      for (const [, spec] of src.matchAll(/new Worker\(\s*['"]([^'"]+)['"]/g)) if (!external(spec)) need(file, spec);
      for (const [, spec] of src.matchAll(/\baddModule\(\s*['"]([^'"]+)['"]/g)) if (!external(spec)) need(file, spec);
    }
    // Modules: relative imports, new URL(…, import.meta.url) and appUrl('…') with a literal path.
    const modules = site.files.filter((f) => /\.m?js$/.test(f) && !f.startsWith('vendor/'));
    for (const file of modules) {
      const src = read(file);
      const rel = (spec) => path.posix.join(path.posix.dirname(file), spec);
      for (const [, spec] of src.matchAll(/\bfrom\s+['"](\.{1,2}\/[^'"]+)['"]/g)) need(file, rel(spec));
      for (const [, spec] of src.matchAll(/\bimport\s*\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g)) need(file, rel(spec));
      for (const [, spec] of src.matchAll(/\bimport\s+['"](\.{1,2}\/[^'"]+)['"]/g)) need(file, rel(spec));
      for (const [, spec] of src.matchAll(/new URL\(\s*['"]([^'"]*[^/'"])['"]\s*,\s*import\.meta\.url/g)) {
        if (!external(spec)) need(file, rel(spec));
      }
      for (const [, spec] of src.matchAll(/\bappUrl\(\s*['"]([^'"]+)['"]\s*\)/g)) need(file, spec);
    }
    // Paths that Session's code hands to appUrl(), new Worker() or import() through a name.
    const C = await import('../../js/contracts/constants.js');
    for (const p of [C.STRETCH_URL, 'vendor/fft.js/4.0.4/fft.mjs', `${C.ORT_DIR}ort.webgpu.min.mjs`, `${C.ORT_DIR}ort-wasm-simd-threaded.asyncify.mjs`]) {
      need('js/contracts/constants.js', p);
    }
    const { WORKER } = await import('../../js/contracts/messages.js');
    for (const name of Object.values(WORKER)) need('js/util/worker-pool.js', `workers/${name}-worker.js`);
    const { FEATURES } = await import('../../js/features.js');
    for (const f of FEATURES) need('js/app.js', path.posix.join('js', f));
    assert.deepEqual(missing, []);
    assert.ok(modules.length > 50, `only ${modules.length} modules scanned`);
  });

  test('a rebuild replaces its own output; the repository and foreign folders are refused', () => {
    const out = path.join(tmp, 'again');
    buildSite(out);
    writeFileSync(path.join(out, 'js', 'stale.js'), '// left from an older build');
    const second = buildSite(out);
    assert.ok(!existsSync(path.join(out, 'js', 'stale.js')), 'a stale file inside a site folder is removed');
    assert.equal(second.files.length, site.files.length);
    assert.throws(() => buildSite(ROOT), /must not be the repository/);
    assert.throws(() => buildSite(path.dirname(ROOT)), /must not be the repository or contain it/);
    const foreign = path.join(tmp, 'foreign');
    mkdirSync(foreign);
    writeFileSync(path.join(foreign, 'notes.txt'), 'keep me');
    assert.throws(() => buildSite(foreign), /holds notes\.txt/);
    assert.equal(readFileSync(path.join(foreign, 'notes.txt'), 'utf8'), 'keep me');
  });

  test('the command line: exit 0 with a summary, 2 on a usage error, 1 on a refused folder', () => {
    const ok = spawnSync(process.execPath, [SCRIPT, '--out', path.join(tmp, 'cli')], { encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, new RegExp(`^build-site: ${site.files.length} files, [\\d,]+ bytes -> `));
    const bad = spawnSync(process.execPath, [SCRIPT, '--nope'], { encoding: 'utf8' });
    assert.equal(bad.status, 2);
    const refused = spawnSync(process.execPath, [SCRIPT, '--out', ROOT], { encoding: 'utf8' });
    assert.equal(refused.status, 1);
  });
});

describe('_headers', () => {
  test('every response gets the two isolation headers that tools/serve.py sends by default, and no CORP', () => {
    const lines = read('_headers').split('\n').filter((l) => l.trim());
    assert.deepEqual(lines, [
      '/*',
      '  Cross-Origin-Opener-Policy: same-origin',
      '  Cross-Origin-Embedder-Policy: credentialless',
    ]);
    const serve = read('tools/serve.py');
    assert.match(serve, /coep = "credentialless"/, 'the dev server default COEP changed: update _headers too');
    assert.match(serve, /"Cross-Origin-Opener-Policy", "same-origin"/);
    assert.doesNotMatch(serve, /Cross-Origin-Resource-Policy/);
  });
});
