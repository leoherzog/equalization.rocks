#!/usr/bin/env node
// Browser test runner (ARCHITECTURE.md §13.1–13.2).
//
//   node tools/run-browser-tests.mjs [filter] [--profile NAME] [--chrome-beta] [--headed] [--with-full] [--realsongs]
//
// - Starts tools/serve.py on a free port with /_models, /_testsongs and /_refdata mounted from
//   $SESSION_MODELS, $SESSION_TESTSONGS and $SESSION_REFDATA (each only when the directory exists).
// - Holds the machine-wide browser lock (tools/pw.mjs) from start to end, so nothing else runs between two tests.
// - Launches one persistent browser context with the profile $S/pw-profiles/<NAME> (NAME =
//   --profile, else the filter, else "all"; Chrome Beta uses beta-<NAME>), so parallel runs never
//   share a port, a profile or its OPFS. Specs for another device or with fakes come afterwards, each group in a
//   browser of its own with the profile <NAME>-<device>[-<fakes>].
// - Runs every test/browser/*.html whose name contains the filter (waits for window.__testResult;
//   timeout from <meta name="test-timeout" content="seconds">, default 120) and every
//   test/browser/specs/*.spec.mjs whose name contains it
//   (`export default async ({page, context, baseURL, startServer, launch, log, withFull, device}) => result`).
//   A spec may also export
//     timeout = seconds
//     device = 'desktop' (default), 'phone', 'tablet' or an array of them: for several the spec runs once on each, and the
//       results are named <id>@<device>
//     fakes = a profile of test/browser/fakes.js ('ios', 'android', …), put into every context of the spec
//   `launch({device, fakes, …})` opens a context of the spec's own, by default like the one it got.
// - Every page gets localStorage['session.dev.modelSource'] = 'local' and
//   globalThis.__SESSION_TEST_ENV__ = {withFull, modelSource} through an init script.
// - Console messages of error level ('error' and failed 'assert') fail the test, except
//   "Failed to load resource … 404" for /favicon.ico.
//   Uncaught page errors and crashes fail it too.
// - SESSION_STEPS (comma-separated substrings) runs only the matching steps of each spec (test/browser/wa.mjs); a spec
//   none of whose steps match fails with "0 steps ran", and the summary line names the filter.
// - Prints one JSON line per test and a summary line on stdout, writes $S/results/<test>.json,
//   and exits 1 on any failure.
// - Opt-in real-song group: with --realsongs the specs in test/realsongs/*.spec.mjs are
//   discovered too (filter `realsong` selects only them). They need SESSION_REALSONGS (licensed songs kept
//   outside the repository, ARCHITECTURE.md §13.7) and report a skip without it. Without --realsongs nothing
//   changes.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { FAKE_PROFILES, fakesScript } from '../test/browser/fakes.js';
import { BRAND_UNTIL_GATE } from '../test/browser/flow.js';
import { stepFilter, stepTally } from '../test/browser/wa.mjs';
import { LS } from '../js/contracts/constants.js';
import { MODELS, localModelPath } from '../js/contracts/models.js';
import { ORT_BUILDS } from '../js/util/ort.js';
import {
  DEVICES, REPO_ROOT, acquireBrowserLock, appVersion, executableFor, isInsideRepo, launch, loadPlaywright, startServer,
} from './pw.mjs';

/** Default per-test timeout in seconds (pages and specs). */
export const DEFAULT_TIMEOUT_S = 120;

const browserDirOf = (root) => path.join(root, 'test', 'browser');
const specsDirOf = (root) => path.join(root, 'test', 'browser', 'specs');
const realsongsDirOf = (root) => path.join(root, 'test', 'realsongs');
const FAILED_404 = /^Failed to load resource: the server responded with a status of 404\b/;
const FAILED_LOAD = /^Failed to load resource\b/;
/** The icon host of the Web Awesome kit. It serves only the hosts on the kit's allowlist, which has `localhost`. */
const KIT_ICON_HOST = 'ka-p.fontawesome.com';
/** What Chrome logs for a stylesheet or font that Cross-Origin-Embedder-Policy blocks. */
const BLOCKED_BY_COEP = /^Failed to load resource: net::ERR_BLOCKED_BY_RESPONSE\.NotSameOriginAfterDefaultedToSameOriginByCoep\b/;
/** The sheets that the kit's stylesheets import, and the host of the font that one of them imports. */
const KIT_HOST = 'ka-p.webawesome.com';
const KIT_IMPORTS = /\/styles\/(?:layers|utilities\/[\w-]+|color\/variants(?:\/[\w-]+)?|color\/palettes\/(?:base|default|bright))\.css$/;
const KIT_FONT_HOST = 'fonts.bunny.net';
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const ERROR_TYPES = new Set(['error', 'assert']);

const USAGE = `Browser tests of equalization.rocks (the host tabs and Session Musician). They need network access to the
Web Awesome kit hosts.
usage: node tools/run-browser-tests.mjs [filter] [--profile NAME] [--chrome-beta] [--headed] [--with-full] [--realsongs] [--root DIR]
  filter         substring of a test name (test/browser/<name>.html, test/browser/specs/<name>.spec.mjs)
  --profile NAME persistent profile $S/pw-profiles/NAME (default: the filter, or "all")
  --chrome-beta  use /Applications/Google Chrome Beta.app (headed, profile beta-NAME)
  --headed       show the Chrome for Testing window
  --with-full    tests may use htdemucs6s_full (needs fetch-models.py --with-full)
  --realsongs    also run the optional real-song specs (test/realsongs/*.spec.mjs; they skip without SESSION_REALSONGS)
  --root DIR     serve and discover tests in DIR instead of the repository (to test the runner itself)
env: SESSION_PW (required), SESSION_MODELS, SESSION_TESTSONGS, SESSION_REFDATA, S (scratch root),
     SESSION_REALSONGS (only with --realsongs)`;

/**
 * Parse the command line.
 * @param {string[]} argv arguments after the script name
 * @returns {{filter: string|null, profile: string|null, chromeBeta: boolean, headed: boolean, withFull: boolean,
 *   help: boolean, root: string|null, realsongs?: true}}  `realsongs` only when --realsongs is given
 */
export function parseArgs(argv) {
  const out = {
    filter: null, profile: null, chromeBeta: false, headed: false, withFull: false, help: false, root: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--chrome-beta') out.chromeBeta = true;
    else if (a === '--headed') out.headed = true;
    else if (a === '--with-full') out.withFull = true;
    else if (a === '--realsongs') /** @type {any} */ (out).realsongs = true;
    else if (a === '--profile' || a.startsWith('--profile=')) {
      const v = a === '--profile' ? argv[++i] : a.slice('--profile='.length);
      if (!v || v.startsWith('-')) throw new Error('--profile needs a NAME');
      out.profile = v;
    } else if (a === '--root' || a.startsWith('--root=')) {
      const v = a === '--root' ? argv[++i] : a.slice('--root='.length);
      if (!v || v.startsWith('-')) throw new Error('--root needs a DIR');
      out.root = v;
    } else if (a.startsWith('-')) throw new Error(`unknown option ${a}`);
    else if (out.filter === null) out.filter = a;
    else throw new Error(`only one filter is allowed (got ${out.filter} and ${a})`);
  }
  return out;
}

/**
 * Directory name of the persistent profile below $S/pw-profiles/.
 * @param {{filter?: string|null, profile?: string|null, chromeBeta?: boolean}} opts
 */
export function profileName({ filter = null, profile = null, chromeBeta = false }) {
  const name = profile ?? filter ?? 'all';
  if (!NAME_RE.test(name)) {
    throw new Error(`profile name ${JSON.stringify(name)} must match ${NAME_RE} (pass --profile NAME)`);
  }
  return chromeBeta ? `beta-${name}` : name;
}

/** @param {any} msg @param {string} key */
function field(msg, key) {
  const v = msg?.[key];
  return typeof v === 'function' ? v.call(msg) : v;
}

/**
 * Classify a console message (a Playwright ConsoleMessage or a plain object
 * `{type, text, url}` / `{type, text, location: {url}}`).
 * - 'ok': not error level (log, info, debug, warning, …)
 * - 'ignored': "Failed to load resource … 404" for /favicon.ico; a failed request
 *   to the kit's icon host when the page is not on `localhost` (the kit refuses other hosts, so a page opened
 *   on a LAN name to test the gate has no icons); and the imports inside the kit's stylesheets that isolation
 *   blocks, because index.html links those sheets itself and takes its font from another host
 * - 'fail': every other 'error' or failed 'assert' message
 * @param {any} msg
 * @param {{pageHost?: string|null}} [opts] the host name of the page that logged the message, when known
 * @returns {'ok'|'ignored'|'fail'}
 */
export function classifyConsole(msg, { pageHost = null } = {}) {
  const type = String(field(msg, 'type') ?? '');
  if (!ERROR_TYPES.has(type)) return 'ok';
  const text = String(field(msg, 'text') ?? '');
  const loc = field(msg, 'location');
  const url = loc?.url ?? field(msg, 'url') ?? '';
  if (type === 'error' && FAILED_LOAD.test(text) && pageHost && pageHost !== 'localhost') {
    let host = null;
    try {
      host = new URL(url).hostname;
    } catch { /* no usable URL: not whitelisted */ }
    if (host === KIT_ICON_HOST) return 'ignored';
  }
  if (type === 'error' && BLOCKED_BY_COEP.test(text)) {
    const { hostname = '', pathname = '' } = URL.canParse(url) ? new URL(url) : {};
    if (hostname === KIT_FONT_HOST || (hostname === KIT_HOST && KIT_IMPORTS.test(pathname))) return 'ignored';
  }
  if (type === 'error' && FAILED_404.test(text)) {
    let pathname = null;
    try {
      pathname = new URL(url).pathname;
    } catch { /* no usable URL: not whitelisted */ }
    if (pathname === '/favicon.ico') return 'ignored';
  }
  return 'fail';
}

/**
 * Per-page timeout from `<meta name="test-timeout" content="seconds">`.
 * @param {string} html
 * @returns {number} seconds
 */
export function pageTimeoutS(html) {
  for (const m of String(html).matchAll(/<meta\b[^>]*>/gi)) {
    const tag = m[0];
    if (!/\bname\s*=\s*["']?test-timeout["'\s>/]/i.test(tag)) continue;
    const c = /\bcontent\s*=\s*["']?\s*([0-9]+(?:\.[0-9]+)?)/i.exec(tag);
    if (c && Number(c[1]) > 0) return Number(c[1]);
  }
  return DEFAULT_TIMEOUT_S;
}

/**
 * Find the tests whose name contains `filter`.
 * @param {string|null} filter
 * @param {{root?: string, browserDir?: string, specsDir?: string, realsongsDir?: string|null}} [dirs] `rel` is
 *   relative to `root`; `realsongsDir` (the opt-in real-song group) adds its `*.spec.mjs` files as specs
 * @returns {{id: string, name: string, kind: 'page'|'spec', file: string, rel: string}[]}
 */
export function discoverTests(filter, { root = REPO_ROOT, browserDir = browserDirOf(root), specsDir = specsDirOf(root), realsongsDir = null } = {}) {
  const list = (dir, suffix) => (fs.existsSync(dir) ? fs.readdirSync(dir) : [])
    .filter((f) => f.endsWith(suffix) && fs.statSync(path.join(dir, f)).isFile())
    .map((f) => ({ name: f.slice(0, -suffix.length), file: path.join(dir, f) }))
    .filter((t) => !filter || t.name.includes(filter))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const pages = list(browserDir, '.html').map((t) => ({ ...t, kind: 'page', id: t.name }));
  const pageNames = new Set(pages.map((p) => p.name));
  const specs = [...list(specsDir, '.spec.mjs'), ...(realsongsDir ? list(realsongsDir, '.spec.mjs') : [])]
    .map((t) => ({ ...t, kind: 'spec', id: pageNames.has(t.name) ? `${t.name}.spec` : t.name }));
  return [...pages, ...specs].map((t) => ({ ...t, rel: path.relative(root, t.file).split(path.sep).join('/') }));
}

/**
 * Import a spec and read what it asks for. A spec that cannot run gets `problem` and is reported as a failed test.
 * @param {{id: string, kind: 'page'|'spec', file: string}} t
 */
async function loadSpec(t) {
  if (t.kind === 'page') return t;
  let mod;
  try {
    mod = await import(pathToFileURL(t.file).href);
  } catch (e) {
    return { ...t, problem: `cannot import spec: ${clip(String(e?.stack ?? e), 1000)}` };
  }
  return { ...t, mod, ...readSpec(mod) };
}

/**
 * The devices and fakes of a spec module, or its `problem`.
 * @param {{default?: any, device?: any, fakes?: any}} mod
 * @returns {{devices?: string[], fakes?: string|null, problem?: string}}
 */
export function readSpec(mod) {
  if (typeof mod.default !== 'function') return { problem: 'spec has no default export function' };
  const devices = [mod.device ?? 'desktop'].flat();
  if (!devices.length || new Set(devices).size !== devices.length || !devices.every((d) => Object.hasOwn(DEVICES, d))) {
    return { problem: `spec exports device ${JSON.stringify(mod.device)}: use ${Object.keys(DEVICES).join(', ')} or an array of them` };
  }
  const fakes = mod.fakes ?? null;
  if (fakes !== null && !FAKE_PROFILES.includes(fakes)) {
    return { problem: `spec exports fakes ${JSON.stringify(fakes)}: use ${FAKE_PROFILES.join(', ')}` };
  }
  return { devices, fakes };
}

/**
 * The runs of the tests, grouped by what the browser must look like: one browser for each group. A spec for several
 * devices is one run in each of their groups, with the id <id>@<device>.
 * @param {{id: string, devices?: string[], fakes?: string|null}[]} tests
 * @returns {{name: string, device: string, fakes: string|null, runs: object[]}[]} `name` is `device[-fakes]`
 */
export function groupRuns(tests) {
  const groups = new Map();
  for (const t of tests) {
    const { devices = ['desktop'], fakes = null } = t;
    for (const device of devices) {
      const name = fakes ? `${device}-${fakes}` : device;
      if (!groups.has(name)) groups.set(name, { name, device, fakes, runs: [] });
      groups.get(name).runs.push({ ...t, id: devices.length > 1 ? `${t.id}@${device}` : t.id });
    }
  }
  return [...groups.values()];
}

/** Scratch root: $S, else the parent of $SESSION_PW. Never inside the repository. */
export function scratchRoot() {
  const s = process.env.S || (process.env.SESSION_PW && path.dirname(path.resolve(process.env.SESSION_PW)));
  if (!s) throw new Error('set S (scratch root) or SESSION_PW');
  const abs = path.resolve(s);
  if (isInsideRepo(abs)) throw new Error(`scratch root must be outside the repository: ${abs}`);
  return abs;
}

function dirIfExists(p) {
  return p && fs.existsSync(p) && fs.statSync(p).isDirectory() ? path.resolve(p) : undefined;
}

/** The directories behind /_models/, /_testsongs/ and /_refdata/ (undefined without a directory). @param {string} scratch */
export function testMounts(scratch) {
  return {
    models: dirIfExists(process.env.SESSION_MODELS || path.join(scratch, 'models')),
    testsongs: dirIfExists(process.env.SESSION_TESTSONGS || path.join(scratch, 'testsongs')),
    refdata: dirIfExists(process.env.SESSION_REFDATA || path.join(scratch, 'refdata')),
  };
}

/** The cases that a page skipped, with the reasons. @param {{name: string, skipped?: string}[]} [tests] window.__testResult.tests */
export function skippedTests(tests = []) {
  return tests.filter((t) => t.skipped).map((t) => `${t.name}: ${t.skipped}`);
}

/** @param {string} dir @param {string} id @param {object} obj @returns {string} the file */
export function writeResult(dir, id, obj) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.json`);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`);
  fs.renameSync(tmp, file);
  return file;
}

function info(line) {
  process.stderr.write(`[run] ${line}\n`);
}

const clip = (s, n = 2000) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** Collects console messages and page errors of every attached context into the current bucket. */
class Sink {
  constructor() {
    this.bucket = null;
    this.stray = [];
  }

  begin() {
    this.bucket = { console: [], pageErrors: [], crashes: 0 };
    return this.bucket;
  }

  end() {
    const b = this.bucket;
    this.bucket = null;
    return b;
  }

  attach(context) {
    context.on('console', (msg) => {
      let pageHost = null;
      try {
        pageHost = new URL(msg.page?.()?.url() ?? '').hostname;
      } catch { /* a worker's message, or a page with no URL yet: host unknown */ }
      const verdict = classifyConsole(msg, { pageHost });
      if (verdict === 'ok' && !/^(warning|error|assert)$/.test(msg.type())) return;
      const loc = msg.location?.() ?? {};
      const entry = {
        type: msg.type(), text: clip(msg.text()), url: loc.url ?? '', line: loc.lineNumber ?? loc.line,
        worker: Boolean(msg.worker?.()), verdict,
      };
      (this.bucket?.console ?? this.stray).push(entry);
    });
    context.on('weberror', (we) => {
      const e = we.error();
      const text = clip(`${e?.name ?? 'Error'}: ${e?.message ?? String(e)}`);
      if (this.bucket) this.bucket.pageErrors.push(text);
      else this.stray.push({ type: 'pageerror', text, verdict: 'fail' });
    });
    const onPage = (page) => page.on('crash', () => { if (this.bucket) this.bucket.crashes++; });
    context.pages().forEach(onPage);
    context.on('page', onPage);
  }
}

function withTimeout(promise, ms, what) {
  let timer;
  const t = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`${what} timed out after ${ms / 1000} s`), { timeout: true })), ms);
  });
  return Promise.race([promise, t]).finally(() => clearTimeout(timer));
}

async function runPage(t, { context, baseURL, withFull }) {
  const timeoutS = pageTimeoutS(fs.readFileSync(t.file, 'utf8'));
  const url = new URL(t.rel, baseURL);
  if (withFull) url.searchParams.set('withFull', '1');
  const page = await context.newPage();
  const deadline = Date.now() + timeoutS * 1000;
  const out = { timeoutS, url: url.href, result: null, failures: [] };
  try {
    await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: timeoutS * 1000 });
    const left = Math.max(1000, deadline - Date.now());
    await page.waitForFunction(() => globalThis.__testResult !== undefined, null, { timeout: left, polling: 100 });
    out.result = await page.evaluate(() => globalThis.__testResult);
  } catch (e) {
    const timedOut = e?.name === 'TimeoutError' || /Timeout/i.test(String(e?.message));
    out.failures.push(timedOut
      ? `timed out after ${timeoutS} s waiting for window.__testResult`
      : `runner: ${clip(String(e?.message ?? e), 500)}`);
    try {
      out.partial = await withTimeout(page.evaluate(() => {
        const s = globalThis.__testState;
        return s ? { current: s.current, failures: s.failures, metrics: s.metrics, logs: s.logs.slice(-50) } : null;
      }), 3000, 'reading __testState');
    } catch { /* page unusable */ }
  } finally {
    await page.close().catch(() => {});
  }
  return out;
}

async function runSpec(t, env) {
  const { context, baseURL, withFull, mode, headed, profileDir, mounts, sink, prepare, device, root } = env;
  const out = { timeoutS: DEFAULT_TIMEOUT_S, result: null, failures: [], logs: [] };
  if (t.problem) {
    out.failures.push(t.problem);
    return out;
  }
  const { mod } = t;
  if (Number(mod.timeout) > 0) out.timeoutS = Number(mod.timeout);
  const auxContexts = [];
  const auxServers = [];
  let auxCount = 0;
  const specLaunch = async ({ consoleCheck = true, profileDir: dir, fakes = t.fakes, ...rest } = {}) => {
    const c = await launch({ mode, headed, device, profileDir: dir ?? `${profileDir}-aux${++auxCount}`, ...rest });
    auxContexts.push(c);
    await prepare(c, fakes);
    if (consoleCheck) sink.attach(c);
    return c;
  };
  const specServer = async (opts = {}) => {
    const s = await startServer({ ...mounts, root: root === REPO_ROOT ? undefined : root, ...opts });
    auxServers.push(s);
    return s;
  };
  const log = (...args) => {
    out.logs.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  };
  const page = await context.newPage();
  const keep = new Set(context.pages());
  keep.delete(page);
  stepTally.asked = 0;
  stepTally.ran = 0;
  try {
    const r = await withTimeout(
      Promise.resolve().then(() => mod.default({
        page, context, baseURL, startServer: specServer, launch: specLaunch, log, withFull, device, profileDir, repoRoot: root,
      })),
      out.timeoutS * 1000, 'spec',
    );
    out.result = r === undefined ? { ok: true } : r;
    if (stepFilter().length && stepTally.asked > 0 && stepTally.ran === 0) {
      out.failures.push(`SESSION_STEPS=${process.env.SESSION_STEPS} matched none of the spec's ${stepTally.asked} steps (0 steps ran)`);
    }
  } catch (e) {
    out.failures.push(e?.timeout ? `timed out after ${out.timeoutS} s` : clip(String(e?.stack ?? e), 2000));
  } finally {
    for (const c of auxContexts) await c.close().catch(() => {});
    for (const s of auxServers) await s.stop().catch(() => {});
    for (const p of context.pages()) if (!keep.has(p)) await p.close().catch(() => {});
  }
  return out;
}

function initScriptFn({ key, env }) {
  try {
    globalThis.localStorage.setItem(key, 'local');
  } catch { /* opaque origin (about:blank) or storage blocked */ }
  try {
    Object.defineProperty(globalThis, '__SESSION_TEST_ENV__', { value: Object.freeze(env), configurable: true });
  } catch { /* ignore */ }
}

/**
 * Run the selected tests. Returns the process exit code.
 * @param {string[]} argv
 */
export async function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    process.stderr.write(`${e.message}\n${USAGE}\n`);
    return 1;
  }
  if (opts.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }

  const t0 = Date.now();
  let scratch;
  let profile;
  let groups;
  let total = 0;
  const root = opts.root ? path.resolve(opts.root) : REPO_ROOT;
  try {
    if (!fs.existsSync(browserDirOf(root))) throw new Error(`no test/browser directory in ${root}`);
    loadPlaywright();
    scratch = scratchRoot();
    profile = profileName(opts);
    const tests = discoverTests(opts.filter, { root, ...(opts.realsongs ? { realsongsDir: realsongsDirOf(root) } : {}) });
    groups = groupRuns(await Promise.all(tests.map(loadSpec)));
    for (const g of groups) total += g.runs.length;
  } catch (e) {
    process.stderr.write(`error: ${e.message}\n`);
    return 1;
  }
  if (!total) {
    process.stderr.write(`error: no browser test matches ${JSON.stringify(opts.filter ?? '')}\n`);
    return 1;
  }

  const mode = opts.chromeBeta ? 'chrome-beta' : 'cft';
  const headed = opts.chromeBeta || opts.headed;
  const profileDir = path.join(scratch, 'pw-profiles', profile);
  const resultsDir = path.join(scratch, 'results');
  const mounts = testMounts(scratch);
  for (const [k, v] of Object.entries(mounts)) if (!v) info(`note: /_${k}/ not mounted (no directory)`);
  if (opts.realsongs) {
    info(process.env.SESSION_REALSONGS
      ? `real-song group: songs from SESSION_REALSONGS=${process.env.SESSION_REALSONGS}`
      : 'real-song group: SESSION_REALSONGS is not set, so its specs report a skip');
  }
  {
    // Pages load ORT's binaries from the mirror (js/util/ort.js), so every test that runs a model needs them there.
    const missing = Object.values(ORT_BUILDS).some(({ localPath, bytes }) => {
      const f = mounts.models && path.join(mounts.models, ...localPath.split('/'));
      return !f || !fs.existsSync(f) || fs.statSync(f).size !== bytes;
    });
    if (missing) {
      info('warning: the model mirror lacks a binary of ONNX Runtime, so tests that run a model fail; add it with '
        + 'python3 -I tools/fetch-models.py --dest $S/models');
    }
  }
  if (opts.withFull) {
    const spec = MODELS.htdemucs6s_full;
    const f = mounts.models && path.join(mounts.models, ...localModelPath(spec).split('/'));
    if (!f || !fs.existsSync(f) || fs.statSync(f).size !== spec.bytes) {
      process.stderr.write('error: --with-full needs htdemucs6s_full in the model mirror: '
        + 'python3 -I tools/fetch-models.py --dest $S/models --with-full\n');
      return 1;
    }
  }

  const env = { withFull: opts.withFull, modelSource: 'local' };
  const prepare = async (c, fakes) => {
    await c.addInitScript(initScriptFn, { key: LS.modelSource, env });
    if (fakes) await c.addInitScript({ content: fakesScript(fakes, { brand: BRAND_UNTIL_GATE }) });
  };
  const sink = new Sink();
  let release = () => {};
  let server = null;
  let context = null;
  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    if (context) await context.close().catch(() => {});
    if (server) await server.stop().catch(() => {});
    release();
  };
  const onSignal = (sig) => {
    info(`${sig}: closing the browser and the server`);
    cleanup().finally(() => process.exit(130));
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  let passed = 0;
  let failed = 0;
  let browser = null;
  try {
    release = await acquireBrowserLock();
    server = await startServer({ ...mounts, root: root === REPO_ROOT ? undefined : root });
    info(`server ${server.url} (pid ${server.pid}); profile ${profileDir}; ${mode}${headed ? ' headed' : ' headless'}`);
    if (stepFilter().length) info(`SESSION_STEPS filter: ${stepFilter().join(', ')} (a spec whose steps all miss it fails)`);

    for (const g of groups) {
      const groupDir = g.name === 'desktop' ? profileDir : `${profileDir}-${g.name}`;
      context = await launch({ mode, headed, device: g.device, profileDir: groupDir, contextOptions: { baseURL: server.url } });
      const blank = context.pages()[0] ?? await context.newPage();
      const exe = executableFor(mode);
      browser = {
        executable: exe,
        version: appVersion(exe),
        userAgent: await blank.evaluate(() => navigator.userAgent).catch(() => null),
      };
      info(`${g.name} browser: ${browser.version ?? '?'} (${browser.userAgent})`);
      await prepare(context, g.fakes);
      sink.attach(context);

      for (const t of g.runs) {
        info(`${t.kind} ${t.id} …`);
        const bucket = sink.begin();
        const started = Date.now();
        const run = t.kind === 'page'
          ? await runPage(t, { context, baseURL: server.url, withFull: opts.withFull })
          : await runSpec(t, {
            context, baseURL: server.url, withFull: opts.withFull, mode, headed, profileDir: groupDir, mounts, sink, prepare, device: g.device, root,
          });
        sink.end();
        const ms = Date.now() - started;
        const r = run.result;
        const failures = [...run.failures];
        if (r && typeof r === 'object') {
          if (Array.isArray(r.failures)) failures.push(...r.failures.map(String));
          if (r.ok === false && !(Array.isArray(r.failures) && r.failures.length)) failures.push('result.ok is false');
        } else if (t.kind === 'page' && !run.failures.length) {
          failures.push('window.__testResult is not an object');
        }
        for (const c of bucket.console) {
          if (c.verdict === 'fail') failures.push(`console ${c.type}: ${c.text}${c.url ? ` (${c.url})` : ''}`);
        }
        for (const pe of bucket.pageErrors) failures.push(`uncaught: ${pe}`);
        if (bucket.crashes) failures.push(`page crashed (${bucket.crashes})`);
        const ok = failures.length === 0;
        if (ok) passed++;
        else failed++;
        const record = {
          test: t.id,
          kind: t.kind,
          file: t.rel,
          ok,
          ms,
          failures,
          metrics: (r && r.metrics) || {},
          logs: [...((r && Array.isArray(r.logs)) ? r.logs : []), ...(run.logs ?? [])],
          tests: (r && r.tests) || undefined,
          console: bucket.console,
          partial: run.partial,
          timeoutS: run.timeoutS,
          url: run.url,
          browser: { mode, headless: !headed, ...browser },
          device: g.device,
          profile: groupDir,
          server: server.url,
          finishedAt: new Date().toISOString(),
        };
        const file = writeResult(resultsDir, t.id, record);
        process.stdout.write(`${JSON.stringify({
          test: t.id, kind: t.kind, ok, ms, failures, skippedTests: skippedTests(record.tests), metrics: record.metrics,
          consoleIgnored: bucket.console.filter((c) => c.verdict === 'ignored').length, result: file,
        })}\n`);
      }
      await context.close();
      context = null;
    }
  } catch (e) {
    process.stderr.write(`error: ${e?.stack ?? e}\n`);
    if (server) {
      const tail = server.stderr().split('\n').slice(-20).join('\n');
      if (tail.trim()) process.stderr.write(`serve.py stderr (tail):\n${tail}\n`);
    }
    failed += total - passed - failed;
  } finally {
    await cleanup();
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  }
  process.stdout.write(`${JSON.stringify({
    summary: true, total, passed, failed, ms: Date.now() - t0, mode, headless: !headed,
    ...(stepFilter().length ? { steps: stepFilter() } : {}),
    profile: profileDir, results: resultsDir,
    // error-level messages that arrived outside any test (informational, not counted as failures)
    strayErrors: sink.stray.filter((m) => m.verdict === 'fail').map((m) => m.text),
  })}\n`);
  return failed ? 1 : 0;
}

const isMain = import.meta.main
  ?? (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url);
if (isMain) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
