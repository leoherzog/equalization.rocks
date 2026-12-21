// Unit tests for the F3 dev server and test harness (ARCHITECTURE.md §12 F3):
// classifyConsole and the runner's pure helpers, tools/serve.py over real HTTP (headers, MIME
// types, path traversal, Range, mounts), tools/fetch-models.py argument checks, pw.mjs guards,
// and test/browser/harness.js semantics in Node.
// Run: node --test test/unit/runner.test.mjs   (needs python3; no browser, no network)

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_TIMEOUT_S, classifyConsole, discoverTests, featurePathsFrom, listModules, loadFeaturePaths,
  pageTimeoutS, parseArgs, profileName,
} from '../../tools/run-browser-tests.mjs';
import { REPO_ROOT, isInsideRepo, launch, startServer } from '../../tools/pw.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
assert.equal(REPO_ROOT, path.resolve(HERE, '..', '..'));

// The FEATURES list of ARCHITECTURE.md §2.1 (js/features.js holds the real one once F4 exists).
const FEATURES_21 = [
  './storage/song-store.js', './import/pipeline.js', './play/session.js', './input/footswitch-service.js',
  './nav/cue-router.js', './audio/input-service.js', './follow/follow-service.js', './nav/improviser.js',
  './bench/calibration-flow.js', './bench/takes.js',
  './ui/library-view.js', './ui/play-view.js', './ui/mixer-view.js', './ui/grid-tools.js',
  './ui/follow-view.js', './ui/cues-view.js', './ui/footswitch-view.js', './ui/bench-view.js',
];
const NOT_FOUND = 'Failed to load resource: the server responded with a status of 404 (File not found)';
const ORIGIN = 'http://localhost:51234';

/** A stand-in for Playwright's ConsoleMessage (methods, not properties). */
const pwMsg = (type, text, url) => ({ type: () => type, text: () => text, location: () => ({ url, lineNumber: 0 }) });

describe('classifyConsole', () => {
  const opts = { featurePaths: FEATURES_21 };

  test('a 404 for /favicon.ico is ignored', () => {
    assert.equal(classifyConsole({ type: 'error', text: NOT_FOUND, url: `${ORIGIN}/favicon.ico` }, opts), 'ignored');
    assert.equal(classifyConsole(pwMsg('error', NOT_FOUND, `${ORIGIN}/favicon.ico`), opts), 'ignored');
    assert.equal(classifyConsole({ type: 'error', text: NOT_FOUND, location: { url: `${ORIGIN}/favicon.ico` } }), 'ignored');
    // Chromium's wording for other status texts
    assert.equal(classifyConsole({ type: 'error', text: 'Failed to load resource: the server responded with a status of 404 (Not Found)', url: `${ORIGIN}/favicon.ico` }), 'ignored');
  });

  test('a 404 for every FEATURES module is ignored', () => {
    for (const f of FEATURES_21) {
      const url = new URL(f, `${ORIGIN}/js/app.js`).href;
      assert.equal(classifyConsole(pwMsg('error', NOT_FOUND, url), opts), 'ignored', url);
      assert.equal(classifyConsole(pwMsg('error', NOT_FOUND, `${url}?v=2`), opts), 'ignored', `${url}?v=2`);
    }
    // URL paths are accepted as featurePaths too
    assert.equal(classifyConsole(pwMsg('error', NOT_FOUND, `${ORIGIN}/js/nav/cue-router.js`), { featurePaths: ['/js/nav/cue-router.js'] }), 'ignored');
  });

  test('a failed request to the kit icon host is ignored off localhost and fails on localhost', () => {
    const REFUSED = 'Failed to load resource: the server responded with a status of 403 ()';
    const url = 'https://ka-p.fontawesome.com/releases/v7.1.0/svgs/solid/guitar.svg';
    assert.equal(classifyConsole(pwMsg('error', REFUSED, url), { ...opts, pageHost: 'lan.test' }), 'ignored');
    assert.equal(classifyConsole(pwMsg('error', 'Failed to load resource: net::ERR_FAILED', url), { pageHost: '192.168.1.20' }), 'ignored');
    assert.equal(classifyConsole(pwMsg('error', REFUSED, url), { ...opts, pageHost: 'localhost' }), 'fail');
    assert.equal(classifyConsole(pwMsg('error', REFUSED, url), opts), 'fail', 'page host unknown');
    // Only the icon host, and only a failed request.
    assert.equal(classifyConsole(pwMsg('error', REFUSED, 'https://kit.webawesome.com/c091c003930a4b78.js'), { pageHost: 'lan.test' }), 'fail');
    assert.equal(classifyConsole(pwMsg('error', 'TypeError: x is not a function', url), { pageHost: 'lan.test' }), 'fail');
  });

  test('other 404s fail', () => {
    const urls = [
      `${ORIGIN}/js/dsp/wav.js`, // a module that is not a feature
      `${ORIGIN}/js/storage/opfs.js`,
      `${ORIGIN}/storage/song-store.js`, // a feature name at the wrong path
      `${ORIGIN}/test/browser/storage/song-store.js`,
      `${ORIGIN}/js/storage/song-store.js.map`,
      `${ORIGIN}/favicon.png`,
      `${ORIGIN}/_models/x/y.onnx`,
      `${ORIGIN}/`,
    ];
    for (const url of urls) assert.equal(classifyConsole(pwMsg('error', NOT_FOUND, url), opts), 'fail', url);
    // without featurePaths a feature 404 fails as well
    assert.equal(classifyConsole(pwMsg('error', NOT_FOUND, `${ORIGIN}/js/storage/song-store.js`)), 'fail');
    // a 404 message without a usable URL fails
    assert.equal(classifyConsole({ type: 'error', text: NOT_FOUND }, opts), 'fail');
    assert.equal(classifyConsole({ type: 'error', text: NOT_FOUND, url: 'not a url' }, opts), 'fail');
  });

  test('other error-level messages fail', () => {
    const texts = [
      'Uncaught TypeError: x is not a function',
      'Failed to load resource: the server responded with a status of 500 (Internal Server Error)',
      'Failed to load resource: the server responded with a status of 400 (Bad request path)',
      'Failed to load resource: net::ERR_CONNECTION_REFUSED',
      `something about ${NOT_FOUND}`, // not at the start
      '[W:onnxruntime:, session_state.cc] a native ORT warning printed via console.error',
    ];
    for (const t of texts) {
      assert.equal(classifyConsole(pwMsg('error', t, `${ORIGIN}/favicon.ico`), opts), 'fail', t);
      assert.equal(classifyConsole(pwMsg('error', t, `${ORIGIN}/js/app.js`), opts), 'fail', t);
    }
    // console.assert failures are error level
    assert.equal(classifyConsole(pwMsg('assert', 'Assertion failed', `${ORIGIN}/x.js`), opts), 'fail');
    assert.equal(classifyConsole(pwMsg('assert', NOT_FOUND, `${ORIGIN}/favicon.ico`), opts), 'fail');
  });

  test('non-error messages pass', () => {
    for (const type of ['log', 'info', 'debug', 'warning', 'trace', 'dir', 'table']) {
      assert.equal(classifyConsole(pwMsg(type, 'Uncaught nothing', `${ORIGIN}/x.js`), opts), 'ok', type);
    }
  });

  test('featurePathsFrom resolves FEATURES entries against js/app.js', () => {
    const set = featurePathsFrom(FEATURES_21);
    assert.equal(set.size, 18);
    assert.ok(set.has('/js/storage/song-store.js'));
    assert.ok(set.has('/js/ui/bench-view.js'));
    for (const p of set) assert.match(p, /^\/js\/[a-z]+\/[a-z-]+\.js$/);
  });

  test('js/features.js, when it exists, yields 18 feature paths under /js/', async () => {
    const file = path.join(REPO_ROOT, 'js', 'features.js');
    const set = await loadFeaturePaths(file);
    if (!fs.existsSync(file)) {
      assert.equal(set.size, 0);
      return;
    }
    assert.equal(set.size, 18);
    for (const p of set) assert.ok(p.startsWith('/js/'), p);
  });
});

describe('runner helpers', () => {
  test('parseArgs', () => {
    assert.deepEqual(parseArgs([]),
      { filter: null, profile: null, chromeBeta: false, headed: false, withFull: false, help: false, root: null });
    assert.deepEqual(parseArgs(['smoke', '--profile', 'a', '--chrome-beta', '--headed', '--with-full']),
      { filter: 'smoke', profile: 'a', chromeBeta: true, headed: true, withFull: true, help: false, root: null });
    assert.equal(parseArgs(['--root', '/tmp/x']).root, '/tmp/x');
    assert.equal(parseArgs(['--root=/tmp/y']).root, '/tmp/y');
    assert.equal(parseArgs(['--profile=b', 'x']).profile, 'b');
    assert.equal(parseArgs(['-h']).help, true);
    assert.throws(() => parseArgs(['--nope']), /unknown option/);
    assert.throws(() => parseArgs(['a', 'b']), /only one filter/);
    assert.throws(() => parseArgs(['--profile']), /needs a NAME/);
    assert.throws(() => parseArgs(['--profile', '--headed']), /needs a NAME/);
  });

  test('profileName', () => {
    assert.equal(profileName({}), 'all');
    assert.equal(profileName({ filter: 'smoke' }), 'smoke');
    assert.equal(profileName({ filter: 'smoke', profile: 'a' }), 'a');
    assert.equal(profileName({ filter: 'smoke', chromeBeta: true }), 'beta-smoke');
    assert.equal(profileName({ chromeBeta: true }), 'beta-all');
    assert.throws(() => profileName({ profile: '../x' }));
    assert.throws(() => profileName({ filter: 'a/b' }));
    assert.throws(() => profileName({ profile: '.hidden' }));
  });

  test('pageTimeoutS reads <meta name="test-timeout">', () => {
    assert.equal(pageTimeoutS('<html><head></head></html>'), DEFAULT_TIMEOUT_S);
    assert.equal(DEFAULT_TIMEOUT_S, 120);
    assert.equal(pageTimeoutS('<meta name="test-timeout" content="300">'), 300);
    assert.equal(pageTimeoutS("<meta content='45.5' name='test-timeout'>"), 45.5);
    assert.equal(pageTimeoutS('<META NAME="test-timeout" CONTENT="10" />'), 10);
    assert.equal(pageTimeoutS('<meta name="viewport" content="30"><meta name="test-timeout" content="0">'), 120);
    assert.equal(pageTimeoutS('<meta name="test-timeout-x" content="30">'), 120);
  });

  test('discoverTests filters by substring; a spec sharing a page name gets a .spec id', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'f3-discover-'));
    try {
      const specsDir = path.join(tmp, 'specs');
      fs.mkdirSync(specsDir);
      for (const f of ['smoke.html', 'engine-offline.html', 'engine-realtime.html', 'harness.js', 'notes.txt']) {
        fs.writeFileSync(path.join(tmp, f), '');
      }
      for (const f of ['shell.spec.mjs', 'engine-offline.spec.mjs', 'helper.mjs']) fs.writeFileSync(path.join(specsDir, f), '');
      const all = discoverTests(null, { root: tmp, browserDir: tmp, specsDir });
      assert.equal(all.find((t) => t.id === 'shell').rel, 'specs/shell.spec.mjs');
      assert.deepEqual(all.map((t) => [t.kind, t.id]), [
        ['page', 'engine-offline'], ['page', 'engine-realtime'], ['page', 'smoke'],
        ['spec', 'engine-offline.spec'], ['spec', 'shell'],
      ]);
      assert.deepEqual(discoverTests('engine', { browserDir: tmp, specsDir }).map((t) => t.id),
        ['engine-offline', 'engine-realtime', 'engine-offline.spec']);
      assert.deepEqual(discoverTests('zzz', { browserDir: tmp, specsDir }), []);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('the repository has the smoke page, and listModules sees the contracts', () => {
    assert.ok(discoverTests('smoke').some((t) => t.kind === 'page' && t.rel === 'test/browser/smoke.html'));
    const mods = listModules();
    assert.ok(mods.includes('js/contracts/constants.js'));
    assert.ok(mods.includes('js/contracts/models.json'));
    assert.ok(mods.every((m) => /^(js|workers|worklets)\//.test(m)));
  });
});

describe('pw.mjs guards (no browser is started)', () => {
  test('isInsideRepo', () => {
    assert.equal(isInsideRepo(REPO_ROOT), true);
    assert.equal(isInsideRepo(path.join(REPO_ROOT, 'tools')), true);
    assert.equal(isInsideRepo(os.tmpdir()), false);
    assert.equal(isInsideRepo(path.join(REPO_ROOT, '..', 'elsewhere')), false);
  });

  test('launch refuses bad profile directories before loading Playwright', async () => {
    const tmp = os.tmpdir();
    await assert.rejects(launch({}), /profileDir is required/);
    await assert.rejects(launch({ profileDir: path.join(REPO_ROOT, 'profile') }), /outside the repository/);
    await assert.rejects(launch({ mode: 'chrome-beta', profileDir: path.join(tmp, 'smoke') }), /beta-<name>/);
    await assert.rejects(launch({ mode: 'cft', profileDir: path.join(tmp, 'beta-smoke') }), /Chrome Beta profile/);
  });
});

/** HEAD/GET with the path sent exactly as given (like curl --path-as-is). */
function request(port, reqPath, { method = 'HEAD', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: reqPath, method, headers, agent: false }, (res) => {
      let bytes = 0;
      res.on('data', (c) => { bytes += c.length; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, bytes }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('tools/serve.py', () => {
  let tmp;
  let srv;
  let srvNone;
  const modelRel = 'org/model@0123456789abcdef0123456789abcdef01234567/model.onnx';
  const modelBytes = 100_000;
  // ORT's binary sits in the mirror at <package>@<version>/<file> (js/util/ort.js ORT_WASM_LOCAL_PATH).
  const wasmRel = 'onnxruntime-web@1.31.1/ort-wasm-simd-threaded.asyncify.wasm';

  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'f3-serve-'));
    const models = path.join(tmp, 'models');
    fs.mkdirSync(path.join(models, path.dirname(modelRel)), { recursive: true });
    fs.writeFileSync(path.join(models, modelRel), Buffer.alloc(modelBytes, 7));
    fs.mkdirSync(path.join(models, path.dirname(wasmRel)), { recursive: true });
    fs.writeFileSync(path.join(models, wasmRel), Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
    fs.mkdirSync(path.join(models, '.partial'));
    fs.writeFileSync(path.join(models, '.partial', 'x.part'), 'partial');
    fs.writeFileSync(path.join(tmp, 'secret.txt'), 'outside the mount');
    fs.symlinkSync(path.join(tmp, 'secret.txt'), path.join(models, 'link.txt'));
    const songs = path.join(tmp, 'songs');
    fs.mkdirSync(path.join(songs, 'short'), { recursive: true });
    fs.writeFileSync(path.join(songs, 'short', 'mix.wav'), Buffer.alloc(44));
    srv = await startServer({ models, testsongs: songs });
    srvNone = await startServer({ coep: 'none' });
  });

  after(async () => {
    await srv?.stop();
    await srvNone?.stop();
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('binds a free port and reports it', () => {
    assert.ok(srv.port > 0 && srv.port < 65536);
    assert.equal(srv.url, `http://localhost:${srv.port}/`);
    assert.notEqual(srv.port, srvNone.port);
  });

  test('isolation and caching headers on files, errors and mounts; no CORP, no Permissions-Policy', async () => {
    for (const p of ['/js/contracts/constants.js', '/no/such/file.js', `/_models/${modelRel}`, '/_models/../x']) {
      const r = await request(srv.port, p);
      assert.equal(r.headers['cross-origin-opener-policy'], 'same-origin', p);
      assert.equal(r.headers['cross-origin-embedder-policy'], 'credentialless', p);
      assert.equal(r.headers['cross-origin-resource-policy'], undefined, p);
      assert.equal(r.headers['cache-control'], 'no-cache', p);
      assert.equal(r.headers['permissions-policy'], undefined, p);
    }
  });

  test('--coep none omits COOP and COEP but keeps Cache-Control', async () => {
    const r = await request(srvNone.port, '/js/contracts/constants.js');
    assert.equal(r.status, 200);
    assert.equal(r.headers['cross-origin-opener-policy'], undefined);
    assert.equal(r.headers['cross-origin-embedder-policy'], undefined);
    assert.equal(r.headers['cross-origin-resource-policy'], undefined);
    assert.equal(r.headers['cache-control'], 'no-cache');
  });

  test('MIME types', async () => {
    const cases = {
      '/js/contracts/constants.js': 'text/javascript; charset=utf-8',
      '/tools/pw.mjs': 'text/javascript; charset=utf-8',
      '/js/contracts/models.json': 'application/json',
      '/test/browser/smoke.html': 'text/html; charset=utf-8',
      [`/_models/${wasmRel}`]: 'application/wasm',
      '/vendor/onnxruntime-web/1.31.1/ort.webgpu.min.mjs': 'text/javascript; charset=utf-8',
      [`/_models/${modelRel}`]: 'application/octet-stream',
      '/_testsongs/short/mix.wav': 'audio/wav',
    };
    for (const [p, type] of Object.entries(cases)) {
      const r = await request(srv.port, p);
      assert.equal(r.status, 200, p);
      assert.equal(r.headers['content-type'], type, p);
    }
  });

  test('path traversal is rejected with 400 or 404 (after percent-decoding)', async () => {
    const attempts = [
      '/_models/../../etc/hosts',
      '/_models/%2e%2e/%2e%2e/etc/hosts',
      '/_models/%2E%2E/%2E%2E/etc/hosts',
      '/_models/..%5c..%5cetc/hosts',
      '/_models/..%5C..%5Cetc/hosts',
      '/_models/..\\..\\etc/hosts',
      '/_models/org/..%2f..%2f..%2fetc/hosts',
      '/_models/%252e%252e/%252e%252e/etc/hosts',
      '/../../etc/hosts',
      '/%2e%2e/%2e%2e/etc/hosts',
      '/js/..%2f..%2f..%2fetc/hosts',
      '/_models/./org',
      '/_models/%00',
      '/_models/%ff',
      '/_testsongs/../../../../etc/hosts',
      '/_refdata/../../etc/hosts',
    ];
    for (const p of attempts) {
      for (const method of ['HEAD', 'GET']) {
        const r = await request(srv.port, p, { method });
        assert.ok(r.status === 400 || r.status === 404, `${method} ${p} -> ${r.status}`);
      }
    }
    // The first line of defence answers 400 to any '.'/'..' segment or backslash, before any
    // file system lookup (the mount resolver and the root handler would also refuse them).
    for (const p of ['/_models/../../etc/hosts', '/_models/%2e%2e/%2e%2e/etc/hosts', '/_models/..%5c..%5cetc/hosts',
      '/js/../tools/serve.py', '/js/%2e%2e/tools/serve.py', '/./js/contracts/constants.js', '/js\\contracts\\constants.js']) {
      assert.equal((await request(srv.port, p)).status, 400, p);
    }
  });

  test('mounts: no listing, no hidden names, no symlink escape; unmounted prefixes 404', async () => {
    for (const p of ['/_models/', '/_models', '/_models/org', '/_models/org/', '/_models/.partial/x.part',
      '/_models/link.txt', '/_testsongs/short', '/_testsongs/short/', '/_refdata/anything.f32']) {
      const r = await request(srv.port, p, { method: 'GET' });
      assert.equal(r.status, 404, p);
    }
    assert.equal((await request(srvNone.port, `/_models/${modelRel}`)).status, 404);
  });

  test('hidden names are refused outside the mounts too (.git, .dev.vars, .npmrc)', async () => {
    // .git/HEAD and .npmrc exist in the repository root; .dev.vars may (it holds the npm token).
    for (const p of ['/.git/HEAD', '/.git/config', '/.dev.vars', '/.npmrc', '/%2egit/HEAD', '/js/.hidden', '/.gitignore']) {
      for (const method of ['HEAD', 'GET']) assert.equal((await request(srv.port, p, { method })).status, 404, `${method} ${p}`);
    }
    assert.equal((await request(srv.port, '/index.html')).status, 200);
  });

  test('Range is ignored: 200 with the full length', async () => {
    const r = await request(srv.port, `/_models/${modelRel}`, { method: 'GET', headers: { Range: 'bytes=10-' } });
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-length'], String(modelBytes));
    assert.equal(r.bytes, modelBytes);
    assert.equal(r.headers['content-range'], undefined);
    const r2 = await request(srv.port, '/js/contracts/models.json', { method: 'GET', headers: { Range: 'bytes=0-9' } });
    assert.equal(r2.status, 200);
    assert.equal(Number(r2.headers['content-length']), fs.statSync(path.join(REPO_ROOT, 'js/contracts/models.json')).size);
  });

  test('If-Modified-Since gives 304 on mounts and the root', async () => {
    for (const p of [`/_models/${modelRel}`, '/js/contracts/constants.js']) {
      const first = await request(srv.port, p);
      const r = await request(srv.port, p, { headers: { 'If-Modified-Since': first.headers['last-modified'] } });
      assert.equal(r.status, 304, p);
    }
  });

  test('only GET and HEAD', async () => {
    const r = await request(srv.port, `/_models/${modelRel}`, { method: 'PUT' });
    assert.equal(r.status, 501);
  });
});

describe('tools/fetch-models.py (no network)', () => {
  const script = path.join(REPO_ROOT, 'tools', 'fetch-models.py');
  const run = (args) => spawnSync('python3', ['-I', script, ...args], { encoding: 'utf8' });

  test('usage errors exit 2', () => {
    const dest = path.join(os.tmpdir(), 'f3-fetch-never-created');
    let r = run(['--dest', dest, '--only', 'nope']);
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /unknown model id/);
    r = run(['--dest', dest, '--only', 'htdemucs6s_full']);
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /needs --with-full/);
    r = run(['--dest', path.join(REPO_ROOT, 'models')]);
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /outside the repository/);
    assert.equal(fs.existsSync(dest), false);
  });

  test('a registry entry that could escape the mirror is refused', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'f3-reg-'));
    try {
      const good = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'js/contracts/models.json'), 'utf8')).linkseg;
      const variants = [
        { ...good, repo: '../evil' },
        { ...good, repo: 'a/b/c' },
        { ...good, file: '../x.onnx' },
        { ...good, file: 'sub/x.onnx' },
        { ...good, rev: 'main' },
        { ...good, sha256: 'abc' },
        { ...good, bytes: -1 },
      ];
      for (const [i, v] of variants.entries()) {
        const reg = path.join(tmp, `reg${i}.json`);
        fs.writeFileSync(reg, JSON.stringify({ linkseg: v }));
        const r = run(['--dest', path.join(tmp, 'm'), '--registry', reg, '--check']);
        assert.equal(r.status, 2, `variant ${i}: ${r.stderr}`);
      }
      assert.equal(fs.existsSync(path.join(tmp, 'm')), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('an ORT binary pin that could escape the mirror or leave jsDelivr is refused', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'f3-ortpin-'));
    try {
      const good = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'js/contracts/ort-wasm.json'), 'utf8'));
      const variants = [
        { ...good, package: '../evil' },
        { ...good, version: 'latest' },
        { ...good, file: '../x.wasm' },
        { ...good, file: 'sub/x.wasm' },
        { ...good, sha256: 'abc' },
        { ...good, bytes: 0 },
        { ...good, urls: ['https://example.com/ort.wasm'] },
        { ...good, urls: [] },
      ];
      for (const [i, v] of variants.entries()) {
        const pin = path.join(tmp, `pin${i}.json`);
        fs.writeFileSync(pin, JSON.stringify(v));
        const r = run(['--dest', path.join(tmp, 'm'), '--ort-wasm', pin, '--check']);
        assert.equal(r.status, 2, `variant ${i}: ${r.stderr}`);
      }
      assert.equal(fs.existsSync(path.join(tmp, 'm')), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('--check covers ORT\'s binary by default and with --only ortwasm', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'f3-ortcheck-'));
    try {
      let r = run(['--dest', tmp, '--check']);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /ortwasm: missing/);
      assert.match(r.stdout, /checked 7 model\(s\)/);
      r = run(['--dest', tmp, '--only', 'ortwasm', '--check']);
      assert.equal(r.status, 1);
      assert.match(r.stdout, /0 ok, 1 missing or wrong/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('--check reports a missing mirror without network', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'f3-check-'));
    try {
      const r = run(['--dest', tmp, '--only', 'linkseg,cqtplan', '--check']);
      assert.equal(r.status, 1);
      assert.match(r.stdout, /0 ok, 2 missing or wrong/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('--check passes on $SESSION_MODELS when the mirror is there', (t) => {
    const dest = process.env.SESSION_MODELS;
    if (!dest || !fs.existsSync(dest)) {
      t.skip('SESSION_MODELS not set or missing');
      return;
    }
    const r = run(['--dest', dest, '--check']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /7 ok, 0 missing or wrong/); // six models and ORT's binary
  });
});

describe('test/browser/harness.js in Node', () => {
  // The harness reports to console.warn/console.debug; keep the test output clean.
  const saved = { warn: console.warn, debug: console.debug };
  before(() => { console.warn = () => {}; console.debug = () => {}; });
  after(() => Object.assign(console, saved));

  test('test/assert/approx/metric/log/finish', async () => {
    const h = await import('../../test/browser/harness.js');
    const order = [];
    h.test('passes', async () => {
      await new Promise((r) => setTimeout(r, 5));
      order.push('a');
      h.assert(true, 'fine');
      h.approx(0.1 + 0.2, 0.3, 1e-12, 'sum');
      h.metric('m1', 1.5, 'ms');
      h.metric('m2', 'apple');
      h.log('note', { x: 1 });
    });
    h.test('fails on assert and stops', () => {
      order.push('b');
      h.assert(false, 'deliberate');
      order.push('not reached');
    });
    h.test('fails on approx', () => {
      order.push('c');
      h.approx(1, 2, 0.5, 'too far');
    });
    h.test('NaN never approximates', () => h.approx(NaN, NaN, 1, 'nan'));
    h.test('throws', () => { throw new RangeError('boom'); });
    assert.equal(h.assert(false, 'outside any test'), false);
    const r = await h.finish();
    assert.deepEqual(order, ['a', 'b', 'c']);
    assert.equal(r.ok, false);
    assert.deepEqual(r.failures, [
      'outside any test',
      'fails on assert and stops: deliberate',
      'fails on approx: too far: |1 - 2| = 1 > 0.5',
      'NaN never approximates: nan: |NaN - NaN| = NaN > 1',
      'throws: RangeError: boom',
    ]);
    assert.deepEqual(r.metrics, { m1: { value: 1.5, unit: 'ms' }, m2: { value: 'apple' } });
    assert.deepEqual(r.logs, ['note {"x":1}']);
    assert.deepEqual(r.tests.map((t) => [t.name, t.ok]), [
      ['passes', true], ['fails on assert and stops', false], ['fails on approx', false],
      ['NaN never approximates', false], ['throws', false],
    ]);
    assert.equal(globalThis.__testResult, r);
    assert.equal(await h.finish(), r, 'finish publishes once');
  });

  test('decodeWavFallback: PCM16, PCM24, float32 and extensible', async () => {
    const { decodeWavFallback } = await import('../../test/browser/harness.js');
    const wav = ({ format, bits, channels, sampleRate, frames, extensible = false }) => {
      const bps = bits / 8;
      const fmtSize = extensible ? 40 : 16;
      const dataSize = frames.length * channels * bps;
      const buf = new ArrayBuffer(12 + 8 + fmtSize + 8 + 8 + dataSize); // RIFF, fmt, empty LIST, data
      const dv = new DataView(buf);
      const str = (o, s) => [...s].forEach((ch, i) => dv.setUint8(o + i, ch.charCodeAt(0)));
      str(0, 'RIFF'); dv.setUint32(4, buf.byteLength - 8, true); str(8, 'WAVE');
      str(12, 'fmt '); dv.setUint32(16, fmtSize, true);
      dv.setUint16(20, extensible ? 0xfffe : format, true); dv.setUint16(22, channels, true);
      dv.setUint32(24, sampleRate, true); dv.setUint32(28, sampleRate * channels * bps, true);
      dv.setUint16(32, channels * bps, true); dv.setUint16(34, bits, true);
      if (extensible) { dv.setUint16(36, 22, true); dv.setUint16(44, format, true); }
      let o = 20 + fmtSize;
      str(o, 'LIST'); dv.setUint32(o + 4, 0, true); o += 8; // an unrelated empty chunk first
      str(o, 'data'); dv.setUint32(o + 4, dataSize, true); o += 8;
      for (const fr of frames) {
        for (const v of fr) {
          if (format === 3) dv.setFloat32(o, v, true);
          else if (bits === 16) dv.setInt16(o, Math.round(v * 32768), true);
          else {
            const x = Math.round(v * 8388608) & 0xffffff;
            dv.setUint8(o, x & 0xff); dv.setUint8(o + 1, (x >> 8) & 0xff); dv.setUint8(o + 2, (x >> 16) & 0xff);
          }
          o += bps;
        }
      }
      assert.equal(o, buf.byteLength);
      return buf;
    };
    const frames = [[0, -1], [0.5, 0.25], [-0.5, -0.25]];
    for (const [format, bits, tol, extensible] of [[1, 16, 1 / 32768, false], [1, 24, 1 / 8388608, false], [3, 32, 0, false], [3, 32, 0, true], [1, 16, 1 / 32768, true]]) {
      const buf = wav({ format, bits, channels: 2, sampleRate: 44100, frames, extensible });
      const out = decodeWavFallback(buf);
      assert.equal(out.sampleRate, 44100);
      assert.equal(out.channels.length, 2);
      assert.equal(out.channels[0].length, 3);
      for (let i = 0; i < 3; i++) {
        for (let c = 0; c < 2; c++) {
          assert.ok(Math.abs(out.channels[c][i] - frames[i][c]) <= tol, `${format}/${bits} [${i}][${c}]`);
        }
      }
    }
    assert.throws(() => decodeWavFallback(new ArrayBuffer(8)), /RIFF/);
    const bad = wav({ format: 1, bits: 16, channels: 1, sampleRate: 8000, frames: [[0]] });
    new DataView(bad).setUint16(34, 8, true); // 8-bit PCM is not supported
    assert.throws(() => decodeWavFallback(bad), /unsupported/);
  });
});

describe('SESSION_STEPS step filter (test/browser/wa.mjs)', () => {
  test('wantStep counts the steps asked and run, so the runner can fail a spec whose steps all miss', async () => {
    const { wantStep, stepFilter, stepTally } = await import('../browser/wa.mjs');
    const saved = process.env.SESSION_STEPS;
    try {
      process.env.SESSION_STEPS = 'no such step';
      stepTally.asked = 0;
      stepTally.ran = 0;
      assert.equal(wantStep('mixer restores'), false);
      assert.equal(wantStep('default tab'), false);
      assert.deepEqual(stepFilter(), ['no such step']);
      assert.deepEqual({ ...stepTally }, { asked: 2, ran: 0 });
      process.env.SESSION_STEPS = 'tab, mixer';
      assert.equal(wantStep('default tab'), true);
      assert.deepEqual({ ...stepTally }, { asked: 3, ran: 1 });
      delete process.env.SESSION_STEPS;
      assert.equal(wantStep('anything'), true);
      assert.deepEqual(stepFilter(), []);
    } finally {
      if (saved === undefined) delete process.env.SESSION_STEPS;
      else process.env.SESSION_STEPS = saved;
    }
  });
});
