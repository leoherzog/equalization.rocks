// Unit tests for the dev server and test harness (ARCHITECTURE.md §13.2):
// classifyConsole and the runner's pure helpers, tools/serve.py over real HTTP (headers, MIME
// types, path traversal, Range, mounts), tools/fetch-models.py argument checks, pw.mjs guards,
// the arguments of tools/run-engine-tests.mjs, and test/browser/harness.js semantics in Node.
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
  DEFAULT_TIMEOUT_S, classifyConsole, discoverTests, groupRuns,
  pageTimeoutS, parseArgs, profileName, readSpec, skippedTests,
} from '../../tools/run-browser-tests.mjs';
import { PARTS, emptyFolder, parseArgs as parseEngineArgs } from '../../tools/run-engine-tests.mjs';
import { DEVICES, REPO_ROOT, isInsideRepo, launch, startServer } from '../../tools/pw.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
assert.equal(REPO_ROOT, path.resolve(HERE, '..', '..'));

const NOT_FOUND = 'Failed to load resource: the server responded with a status of 404 (File not found)';
const ORIGIN = 'http://localhost:51234';

/** A stand-in for Playwright's ConsoleMessage (methods, not properties). */
const pwMsg = (type, text, url) => ({ type: () => type, text: () => text, location: () => ({ url, lineNumber: 0 }) });

describe('classifyConsole', () => {
  test('a 404 for /favicon.ico is ignored', () => {
    assert.equal(classifyConsole({ type: 'error', text: NOT_FOUND, url: `${ORIGIN}/favicon.ico` }), 'ignored');
    assert.equal(classifyConsole(pwMsg('error', NOT_FOUND, `${ORIGIN}/favicon.ico`)), 'ignored');
    assert.equal(classifyConsole({ type: 'error', text: NOT_FOUND, location: { url: `${ORIGIN}/favicon.ico` } }), 'ignored');
    // Chromium's wording for other status texts
    assert.equal(classifyConsole({ type: 'error', text: 'Failed to load resource: the server responded with a status of 404 (Not Found)', url: `${ORIGIN}/favicon.ico` }), 'ignored');
  });

  test('a failed request to the kit icon host is ignored off localhost and fails on localhost', () => {
    const REFUSED = 'Failed to load resource: the server responded with a status of 403 ()';
    const url = 'https://ka-p.fontawesome.com/releases/v7.1.0/svgs/solid/guitar.svg';
    assert.equal(classifyConsole(pwMsg('error', REFUSED, url), { pageHost: 'lan.test' }), 'ignored');
    assert.equal(classifyConsole(pwMsg('error', 'Failed to load resource: net::ERR_FAILED', url), { pageHost: '192.168.1.20' }), 'ignored');
    assert.equal(classifyConsole(pwMsg('error', REFUSED, url), { pageHost: 'localhost' }), 'fail');
    assert.equal(classifyConsole(pwMsg('error', REFUSED, url)), 'fail', 'page host unknown');
    // Only the icon host, and only a failed request.
    assert.equal(classifyConsole(pwMsg('error', REFUSED, 'https://kit.webawesome.com/c091c003930a4b78.js'), { pageHost: 'lan.test' }), 'fail');
    assert.equal(classifyConsole(pwMsg('error', 'TypeError: x is not a function', url), { pageHost: 'lan.test' }), 'fail');
  });

  test('the imports of the kit sheets that isolation blocks are ignored, the linked sheets are not', () => {
    const BLOCKED = 'Failed to load resource: net::ERR_BLOCKED_BY_RESPONSE.NotSameOriginAfterDefaultedToSameOriginByCoep';
    const kit = (/** @type {string} */ sheet) => `https://ka-p.webawesome.com/kit/c091c003930a4b78/webawesome@3.4.0/styles/${sheet}`;
    const imported = [
      kit('layers.css'), kit('utilities/align-items.css'), kit('color/variants.css'), kit('color/variants/brand.css'),
      kit('color/palettes/base.css'), kit('color/palettes/bright.css'), 'https://fonts.bunny.net/css?family=quicksand:500',
    ];
    for (const url of imported) {
      assert.equal(classifyConsole(pwMsg('error', BLOCKED, url)), 'ignored', url);
      assert.equal(classifyConsole(pwMsg('error', 'Failed to load resource: net::ERR_FAILED', url)), 'fail', url);
    }
    const linked = [kit('native.css'), kit('utilities.css'), kit('themes/awesome.css'), kit('color/palettes/elegant.css')];
    for (const url of [...linked, 'https://cdn.example/styles/layers.css', '']) {
      assert.equal(classifyConsole(pwMsg('error', BLOCKED, url)), 'fail', url);
    }
  });

  test('other 404s fail', () => {
    const urls = [
      `${ORIGIN}/js/dsp/wav.js`,
      `${ORIGIN}/js/storage/song-store.js`, // a feature module
      `${ORIGIN}/js/storage/song-store.js.map`,
      `${ORIGIN}/favicon.png`,
      `${ORIGIN}/_models/x/y.onnx`,
      `${ORIGIN}/`,
    ];
    for (const url of urls) assert.equal(classifyConsole(pwMsg('error', NOT_FOUND, url)), 'fail', url);
    // a 404 message without a usable URL fails
    assert.equal(classifyConsole({ type: 'error', text: NOT_FOUND }), 'fail');
    assert.equal(classifyConsole({ type: 'error', text: NOT_FOUND, url: 'not a url' }), 'fail');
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
      assert.equal(classifyConsole(pwMsg('error', t, `${ORIGIN}/favicon.ico`)), 'fail', t);
      assert.equal(classifyConsole(pwMsg('error', t, `${ORIGIN}/js/app.js`)), 'fail', t);
    }
    // console.assert failures are error level
    assert.equal(classifyConsole(pwMsg('assert', 'Assertion failed', `${ORIGIN}/x.js`)), 'fail');
    assert.equal(classifyConsole(pwMsg('assert', NOT_FOUND, `${ORIGIN}/favicon.ico`)), 'fail');
  });

  test('non-error messages pass', () => {
    for (const type of ['log', 'info', 'debug', 'warning', 'trace', 'dir', 'table']) {
      assert.equal(classifyConsole(pwMsg(type, 'Uncaught nothing', `${ORIGIN}/x.js`)), 'ok', type);
    }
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

  test('readSpec: the devices and fakes a spec asks for', () => {
    const run = () => {};
    assert.deepEqual(readSpec({ default: run }), { devices: ['desktop'], fakes: null });
    assert.deepEqual(readSpec({ default: run, device: 'phone', fakes: 'ios' }), { devices: ['phone'], fakes: 'ios' });
    assert.deepEqual(readSpec({ default: run, device: ['phone', 'tablet'] }).devices, ['phone', 'tablet']);
    assert.match(readSpec({}).problem, /no default export function/);
    for (const device of ['watch', [], ['phone', 'watch'], ['phone', 'phone'], 'toString']) {
      assert.match(readSpec({ default: run, device }).problem, /use desktop, phone, tablet/, JSON.stringify(device));
    }
    assert.match(readSpec({ default: run, fakes: 'symbian' }).problem, /use ios, android/);
  });

  test('groupRuns: one browser for each device and fakes, and two result ids for a spec with two devices', () => {
    const groups = groupRuns([
      { id: 'smoke' },
      { id: 'touch-play', devices: ['phone', 'tablet'], fakes: null },
      { id: 'shell', devices: ['desktop'], fakes: null },
      { id: 'ios-paths', devices: ['phone'], fakes: 'ios' },
      { id: 'touch-shell', devices: ['phone'], fakes: null },
      { id: 'broken', problem: 'cannot import spec' },
    ]);
    assert.deepEqual(groups.map((g) => [g.name, g.device, g.fakes, g.runs.map((t) => t.id)]), [
      ['desktop', 'desktop', null, ['smoke', 'shell', 'broken']],
      ['phone', 'phone', null, ['touch-play@phone', 'touch-shell']],
      ['tablet', 'tablet', null, ['touch-play@tablet']],
      ['phone-ios', 'phone', 'ios', ['ios-paths']],
    ]);
  });

  test('the repository has the smoke page', () => {
    assert.ok(discoverTests('smoke').some((t) => t.kind === 'page' && t.rel === 'test/browser/smoke.html'));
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
    await assert.rejects(launch({ device: /** @type {any} */ ('watch'), profileDir: path.join(tmp, 'smoke') }), /unknown device watch/);
  });

  test('the touch devices have a finger, the desktop has Playwright\'s defaults', () => {
    assert.deepEqual(DEVICES.desktop, {});
    assert.deepEqual([DEVICES.phone, DEVICES.tablet].map((/** @type {any} */ d) => [d.viewport.width, d.viewport.height, d.hasTouch, d.isMobile]),
      [[390, 844, true, true], [1024, 768, true, true]]);
  });
});

/** HEAD/GET (or another method with a body) with the path sent exactly as given (like curl --path-as-is). */
function request(port, reqPath, { method = 'HEAD', headers = {}, body = undefined } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: reqPath, method, headers, agent: false }, (res) => {
      let bytes = 0;
      let text = '';
      res.on('data', (c) => { bytes += c.length; text += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, bytes, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

describe('tools/serve.py', () => {
  let tmp;
  let srv;
  let srvNone;
  const modelRel = 'org/model@0123456789abcdef0123456789abcdef01234567/model.onnx';
  const modelBytes = 100_000;
  // ORT's binary sits in the mirror at <package>@<version>/<file> (js/util/ort.js ORT_BUILDS.webgpu.localPath).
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
      assert.equal(r.headers['cross-origin-embedder-policy'], 'require-corp', p);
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

  test('only GET and HEAD, and no script in a page, without --report and --inject', async () => {
    const r = await request(srv.port, `/_models/${modelRel}`, { method: 'PUT' });
    assert.equal(r.status, 501);
    assert.equal((await request(srv.port, '/_report', { method: 'POST', body: '{}' })).status, 501);
    const page = await request(srv.port, '/test/browser/smoke.html', { method: 'GET' });
    assert.equal(page.text, fs.readFileSync(path.join(REPO_ROOT, 'test/browser/smoke.html'), 'utf8'));
  });

  describe('--inject and --report', () => {
    let own;
    let report;
    const script = 'globalThis.injected = "\\1 <b>";';

    before(async () => {
      report = path.join(tmp, 'report.jsonl');
      const inject = path.join(tmp, 'inject.js');
      fs.writeFileSync(inject, script);
      own = await startServer({ inject, report });
    });
    after(() => own?.stop());

    test('the script is the first thing in <head> of every HTML answer, never of another file, and there is no 304', async () => {
      for (const p of ['/', '/index.html', '/?part=flow', '/test/browser/smoke.html?part=smoke']) {
        const r = await request(own.port, p, { method: 'GET', headers: { 'If-Modified-Since': new Date().toUTCString() } });
        assert.equal(r.status, 200, p);
        assert.ok(r.text.includes(`<head><script>${script}</script>`), p);
        assert.equal(Number(r.headers['content-length']), r.bytes, p);
        assert.equal(r.headers['cross-origin-opener-policy'], 'same-origin', p);
        assert.equal((await request(own.port, p)).bytes, 0, `HEAD ${p}`);
      }
      assert.ok(!(await request(own.port, '/js/contracts/constants.js', { method: 'GET' })).text.includes('injected'));
      assert.equal((await request(own.port, '/no/such.html')).status, 404);
      assert.equal((await request(own.port, '/js/../index.html')).status, 400);
    });

    test('a script that would end its element early is refused', async () => {
      const bad = path.join(tmp, 'bad.js');
      fs.writeFileSync(bad, 'x = "</SCRIPT>";');
      await assert.rejects(startServer({ inject: bad }), /contains <\/script/);
    });

    test('POST /_report appends one line of JSON; other paths, other bodies and large ones are refused', async () => {
      const post = (p, body, headers = {}) => request(own.port, p, { method: 'POST', body, headers });
      assert.equal((await post('/_report', '{"a":\n 1}')).status, 204);
      assert.equal((await post('/_report', '["é"]')).status, 204);
      assert.equal((await post('/_report', 'not json')).status, 400);
      assert.equal((await post('/_report', undefined, { 'Content-Length': String(64 << 20) })).status, 413);
      assert.equal((await post('/index.html', '{}')).status, 404);
      assert.equal((await post('/_report/x', '{}')).status, 404);
      assert.deepEqual(fs.readFileSync(report, 'utf8').trim().split('\n').map((l) => JSON.parse(l)), [{ a: 1 }, ['é']]);
    });
  });
});

describe('tools/run-engine-tests.mjs (no browser is started)', () => {
  test('parseArgs', () => {
    assert.deepEqual(parseEngineArgs(['--engine', 'webkit']), { engine: 'webkit', parts: PARTS, help: false });
    assert.deepEqual(parseEngineArgs(['--engine', 'firefox', 'flow', 'smoke']).parts, ['flow', 'smoke']);
    assert.deepEqual(parseEngineArgs(['--engine', 'webkit', 'latency-offline']).parts, ['latency-offline']);
    assert.throws(() => parseEngineArgs([]), /--engine must be webkit or firefox/);
    assert.throws(() => parseEngineArgs(['--engine', 'chrome']), /--engine must be/);
    assert.throws(() => parseEngineArgs(['--engine', 'webkit', 'nope']), /no part nope/);
    assert.throws(() => parseEngineArgs(['--engine', 'webkit', '../index']), /no part/);
    for (const part of PARTS) parseEngineArgs(['--engine', 'webkit', part]);
  });

  test('what a web view leaves is deleted when none runs, and nothing beside it', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'f3-left-'));
    try {
      const [ours, other] = ['com.apple.WebKit.Networking+session-engine-host', 'com.apple.WebKit.Networking+com.apple.Safari'].map((n) => path.join(tmp, n));
      for (const dir of [ours, other]) {
        fs.mkdirSync(path.join(dir, 'folder'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'BlobRegistryFiles-abc'), 'x');
      }
      const left = () => [ours, other].map((dir) => fs.readdirSync(dir).length);
      emptyFolder(ours, null);
      emptyFolder(ours, ['/sbin/launchd', '/x/engine-host/session-engine-host']);
      assert.deepEqual(left(), [2, 2]);
      emptyFolder(ours, ['/sbin/launchd', '/x/session-engine-host/node']);
      assert.deepEqual(left(), [0, 2]);
      emptyFolder(path.join(tmp, 'none'), []);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  /**
   * Run the parts flow and smoke in WebKit where the shell script `swiftc` is the only one, or where there is none.
   * @param {string|null} swiftc
   */
  function runWithSwiftc(swiftc) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'f3-engine-'));
    try {
      const python = spawnSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).stdout.trim();
      fs.symlinkSync(python, path.join(tmp, 'python3'));
      if (swiftc) fs.writeFileSync(path.join(tmp, 'swiftc'), `#!/bin/sh\n${swiftc}\n`, { mode: 0o755 });
      const r = spawnSync(process.execPath, [path.join(REPO_ROOT, 'tools', 'run-engine-tests.mjs'), '--engine', 'webkit', 'flow', 'smoke'], {
        cwd: tmp, encoding: 'utf8', env: { ...process.env, PATH: tmp, S: tmp, TMPDIR: tmp, SESSION_BROWSER_LOCK: path.join(tmp, 'browser.lock') },
      });
      const lines = r.stdout.trim().split('\n').map((l) => JSON.parse(l));
      return { status: r.status, stderr: r.stderr, parts: lines.slice(0, -1), summary: lines.at(-1) };
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  test('without a swiftc that runs, the parts are skipped with the reason, and that is no failure', () => {
    // /usr/bin/swiftc is there without Xcode too, and then every call of it fails.
    for (const [swiftc, reason] of [[null, /swiftc: .*ENOENT/], ['echo "no developer tools" >&2; exit 1', /no developer tools/]]) {
      const r = runWithSwiftc(swiftc);
      assert.equal(r.status, 0);
      assert.deepEqual(r.parts.map((l) => [l.test, l.ok]), [['flow', true], ['smoke', true]]);
      for (const l of r.parts) assert.match(l.skipped, reason);
      assert.equal(r.summary.skipped, 2);
    }
  });

  test('an engine-host.swift that does not compile is a failure', () => {
    const r = runWithSwiftc('[ "$1" = --version ] && exit 0\necho "error: cannot convert value" >&2; exit 1');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /cannot build tools\/engine-host\.swift: error: cannot convert value/);
    assert.deepEqual([r.summary.passed, r.summary.failed, r.summary.skipped], [0, 2, 0]);
  });

  test('a private WebKit call that is gone skips the parts', () => {
    const host = '#!/bin/sh\\n[ "$1" = --forget ] && exit 0\\necho "FAILED WKWebView has no _x:"; exit 3\\n';
    const r = runWithSwiftc(`[ "$1" = --version ] && exit 0\nfor out; do :; done\nprintf '${host}' > "$out"; /bin/chmod +x "$out"`);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.parts.map((l) => [l.test, l.ok, l.skipped]), [['flow', true, 'WKWebView has no _x:'], ['smoke', true, 'WKWebView has no _x:']]);
    assert.deepEqual([r.summary.passed, r.summary.failed, r.summary.skipped], [0, 0, 2]);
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
        { ...good, builds: {} },
        { ...good, builds: { wasm: { ...good.builds.wasm, file: '../x.wasm' } } },
        { ...good, builds: { wasm: { ...good.builds.wasm, urls: good.urls } } },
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

  test('--check covers ORT\'s two binaries by default and one with --only ortwasm', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'f3-ortcheck-'));
    try {
      let r = run(['--dest', tmp, '--check']);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /ortwasm: missing/);
      assert.match(r.stderr, /ortwasm-plain: missing/);
      assert.match(r.stdout, /checked 8 model\(s\)/);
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
    assert.match(r.stdout, /8 ok, 0 missing or wrong/); // six models and ORT's two binaries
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
    h.test('is skipped', () => { order.push('not reached'); }, { skip: 'not in this browser' });
    h.test('is not skipped', () => {}, { skip: false });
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
      ['NaN never approximates', false], ['throws', false], ['is skipped', true], ['is not skipped', true],
    ]);
    assert.deepEqual(r.tests.filter((t) => t.skipped), [{ name: 'is skipped', ok: true, ms: 0, skipped: 'not in this browser' }]);
    assert.equal(globalThis.__testResult, r);
    assert.deepEqual(skippedTests(r.tests), ['is skipped: not in this browser']);
    assert.equal(await h.finish(), r, 'finish publishes once');
  });

  test('isChromium is true for Chrome with and without a window, and false for the other engines', async () => {
    const own = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const chrome = (name) => `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) ${name}/159.0.0.0 Safari/537.36`;
    const agents = [
      [chrome('Chrome'), true], [chrome('HeadlessChrome'), true],
      ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Mobile/15E148 Safari/604.1', false],
      ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:163.0) Gecko/20100101 Firefox/163.0', false],
    ];
    try {
      for (const [i, [userAgent, want]] of agents.entries()) {
        Object.defineProperty(globalThis, 'navigator', { value: { userAgent }, configurable: true });
        const h = await import(`../../test/browser/harness.js?agent=${i}`);
        assert.equal(h.isChromium, want, String(userAgent));
      }
    } finally {
      if (own) Object.defineProperty(globalThis, 'navigator', own);
      else delete globalThis.navigator;
    }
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
