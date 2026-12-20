// Playwright launcher helpers for Session's browser tests (ARCHITECTURE.md §12 F3, §13.1).
//
// Playwright is not a dependency of the repository. It is installed once into a scratch
// directory named by SESSION_PW (see §13.2):
//   mkdir -p $S/pw && cd $S/pw && npm init -y && PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm i playwright@1.65.2
// Self-check: node -e "import('./tools/pw.mjs').then(m => m.selfCheck())"
//
// Machine-wide browser lock: every browser started through this module (launch(), or the
// `chromium` returned by loadPlaywright()) first takes one lock shared by every process of this
// user, so only one Session test browser runs on the computer at a time. Several test browsers
// at once, each separating a song on the GPU, can exhaust a 16 GB machine's memory. The lock is
// re-entrant within a process, released when the last browser of the process closes or the
// process exits, and taken over when its holder has died. Lock path: $SESSION_BROWSER_LOCK, or
// ~/.cache/session-dev/browser.lock. Status: node tools/pw.mjs --lock-status

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Absolute path of the repository root (the parent of tools/). */
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Chrome Beta on this Mac (§13.1). */
export const CHROME_BETA_PATH = '/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta';

/** The Playwright version the cached chromium-1255 build belongs to. */
export const PLAYWRIGHT_VERSION = '1.65.2';

/**
 * Launch arguments for every browser (§13.1). No `--enable-features=Vulkan` (Linux only) and no
 * `--disable-gpu` (WebGPU must stay available).
 */
export const DEFAULT_ARGS = Object.freeze([
  '--enable-unsafe-webgpu',
  '--autoplay-policy=no-user-gesture-required',
  '--use-fake-ui-for-media-stream',
]);

const SERVE_PY = path.join(REPO_ROOT, 'tools', 'serve.py');

/** @param {string} line */
function stderrLog(line) {
  process.stderr.write(`[pw] ${line}\n`);
}

/** True when `p` is the repository root or inside it (generated data must stay out of it, §0.2). */
export function isInsideRepo(p) {
  const rel = path.relative(REPO_ROOT, path.resolve(p));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

let cached = null;

/**
 * Load Playwright from `$SESSION_PW` (`createRequire($SESSION_PW/package.json)('playwright')`).
 * @returns {{chromium: any, module: any, version: string, dir: string}} `chromium` (BrowserType),
 *   the whole `playwright` module, its version and the resolved SESSION_PW directory
 */
export function loadPlaywright() {
  if (cached) return cached;
  const dir = process.env.SESSION_PW;
  if (!dir) {
    throw new Error('SESSION_PW is not set. Point it at the scratch directory where playwright@'
      + `${PLAYWRIGHT_VERSION} is installed (ARCHITECTURE.md §13.2).`);
  }
  const req = createRequire(path.join(path.resolve(dir), 'package.json'));
  let pw;
  try {
    pw = req('playwright');
  } catch (e) {
    throw new Error(`cannot load playwright from SESSION_PW=${dir}: ${e.message}. Install it with `
      + `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm i playwright@${PLAYWRIGHT_VERSION} in that directory.`);
  }
  const version = req('playwright/package.json').version;
  if (version !== PLAYWRIGHT_VERSION) {
    stderrLog(`warning: playwright ${version} in SESSION_PW; the cached chromium-1255 build belongs to ${PLAYWRIGHT_VERSION}`);
  }
  cached = Object.freeze({ chromium: lockedBrowserType(pw.chromium), module: pw, version, dir: path.resolve(dir) });
  return cached;
}

// ---------------------------------------------------------------------------------------------
// Machine-wide browser lock

/** Directory used as the lock (created atomically with mkdir; `owner.json` inside names the holder). */
export function browserLockPath() {
  return path.resolve(process.env.SESSION_BROWSER_LOCK || path.join(os.homedir(), '.cache', 'session-dev', 'browser.lock'));
}

const LOCK_POLL_MS = 1000;
const LOCK_REPORT_MS = 60_000;
/** Give up after this long (default 4 h; SESSION_BROWSER_LOCK_TIMEOUT_S overrides, 0 = never). */
function lockTimeoutMs() {
  const v = Number(process.env.SESSION_BROWSER_LOCK_TIMEOUT_S);
  return Number.isFinite(v) && v >= 0 ? v * 1000 : 4 * 3600_000;
}

/** Boot time of this computer in whole minutes since the epoch (a lock from before a restart is stale). */
function bootMinute() {
  return Math.round((Date.now() - os.uptime() * 1000) / 60_000);
}

/** @param {number} pid */
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return /** @type {any} */ (e).code === 'EPERM';
  }
}

/**
 * Who holds the browser lock, or null when it is free.
 * @returns {{pid: number, label: string, since: number, boot: number, alive: boolean, stale: boolean}|null}
 */
export function browserLockStatus() {
  const dir = browserLockPath();
  let st;
  try {
    st = fs.statSync(dir);
  } catch {
    return null;
  }
  let owner = null;
  try {
    owner = JSON.parse(fs.readFileSync(path.join(dir, 'owner.json'), 'utf8'));
  } catch {
    // Being created right now, or left half-written by a killed process.
  }
  if (!owner) {
    const young = Date.now() - st.mtimeMs < 10_000;
    return { pid: 0, label: '(unknown)', since: st.mtimeMs, boot: bootMinute(), alive: young, stale: !young };
  }
  const alive = pidAlive(owner.pid);
  const sameBoot = Math.abs((owner.boot ?? 0) - bootMinute()) <= 2;
  return { ...owner, alive, stale: !alive || !sameBoot };
}

let lockDepth = 0;
/** @type {Promise<void>|null} */
let lockPending = null;
let lockExitHookInstalled = false;

function releaseNow() {
  try {
    const dir = browserLockPath();
    const owner = JSON.parse(fs.readFileSync(path.join(dir, 'owner.json'), 'utf8'));
    if (owner.pid === process.pid) fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Already gone.
  }
}

/**
 * Take the machine-wide browser lock (re-entrant within this process). Waits, reporting on stderr,
 * while another live process holds it; takes it over from a dead holder or one from before a restart.
 * @param {string} [label] what the lock is for (shown to waiting processes)
 * @returns {Promise<() => void>} release function (idempotent)
 */
export async function acquireBrowserLock(label) {
  // Two launches of one process at once: the second waits for the first to take the lock, then shares it.
  if (lockPending) await lockPending.catch(() => {});
  if (lockDepth > 0) {
    lockDepth++;
    return onceRelease();
  }
  lockPending = takeBrowserLock(label);
  try {
    await lockPending;
  } finally {
    lockPending = null;
  }
  lockDepth = 1;
  return onceRelease();
}

/** @param {string} [label] */
async function takeBrowserLock(label) {
  const dir = browserLockPath();
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const name = label || process.argv.slice(1).map((a) => path.basename(a)).join(' ').slice(0, 160);
  const t0 = Date.now();
  let lastReport = 0;
  const timeout = lockTimeoutMs();
  for (;;) {
    try {
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'owner.json'),
        JSON.stringify({ pid: process.pid, label: name, since: Date.now(), boot: bootMinute() }));
      break;
    } catch (e) {
      if (/** @type {any} */ (e).code !== 'EEXIST') throw e;
    }
    const st = browserLockStatus();
    if (st && st.stale) {
      stderrLog(`browser lock: taking over a stale lock from pid ${st.pid} (${st.label})`);
      fs.rmSync(dir, { recursive: true, force: true });
      continue;
    }
    const waited = Date.now() - t0;
    if (timeout > 0 && waited > timeout) {
      throw new Error(`browser lock: still held by pid ${st?.pid} (${st?.label}) after ${Math.round(waited / 1000)} s; `
        + `only one Session test browser may run at a time (${dir})`);
    }
    if (Date.now() - lastReport >= LOCK_REPORT_MS) {
      lastReport = Date.now();
      const held = st ? Math.round((Date.now() - st.since) / 1000) : 0;
      stderrLog(`waiting for the browser lock: held by pid ${st?.pid} (${st?.label}) for ${held} s; `
        + `only one Session test browser runs at a time`);
    }
    await new Promise((r) => setTimeout(r, LOCK_POLL_MS));
  }
  if (Date.now() - t0 > 2000) stderrLog(`browser lock acquired after ${Math.round((Date.now() - t0) / 1000)} s`);
  if (!lockExitHookInstalled) {
    lockExitHookInstalled = true;
    process.on('exit', releaseNow);
  }
}

function onceRelease() {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    lockDepth = Math.max(0, lockDepth - 1);
    if (lockDepth === 0) releaseNow();
  };
}

/**
 * Wrap a Playwright BrowserType so that launch() and launchPersistentContext() hold the browser
 * lock until the browser or context closes.
 * @param {any} bt
 */
function lockedBrowserType(bt) {
  const wrap = (method, closeEvent) => async (...a) => {
    const release = await acquireBrowserLock();
    try {
      const target = await bt[method](...a);
      target.once(closeEvent, release);
      return target;
    } catch (e) {
      release();
      throw e;
    }
  };
  const launchLocked = wrap('launch', 'disconnected');
  const persistentLocked = wrap('launchPersistentContext', 'close');
  return new Proxy(bt, {
    get(t, prop, recv) {
      if (prop === 'launch') return launchLocked;
      if (prop === 'launchPersistentContext') return persistentLocked;
      const v = Reflect.get(t, prop, recv);
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
}

/**
 * Start `tools/serve.py` as a child process (run with `python3 -I`).
 * @param {object} [opts]
 * @param {number} [opts.port] 0 (default) picks a free port
 * @param {'credentialless'|'require-corp'|'none'} [opts.coep]
 * @param {string} [opts.models] directory mounted at /_models/
 * @param {string} [opts.testsongs] directory mounted at /_testsongs/
 * @param {string} [opts.refdata] directory mounted at /_refdata/
 * @param {string} [opts.root] document root (default: the repository root)
 * @param {boolean} [opts.quiet] suppress per-request logging (default true)
 * @param {number} [opts.startTimeoutMs]
 * @returns {Promise<{url: string, port: number, stop: () => Promise<void>, stderr: () => string, pid: number}>}
 *   `url` is `http://localhost:<port>/` (with the trailing slash)
 */
export function startServer({
  port = 0, coep, models, testsongs, refdata, root, quiet = true, startTimeoutMs = 15000,
} = {}) {
  const args = ['-I', SERVE_PY, '--port', String(port), '--exit-on-stdin-eof'];
  if (quiet) args.push('--quiet');
  if (coep) args.push('--coep', coep);
  if (root) args.push('--root', root);
  if (models) args.push('--models-dir', models);
  if (testsongs) args.push('--testsongs-dir', testsongs);
  if (refdata) args.push('--refdata-dir', refdata);
  const python = process.env.SESSION_PYTHON || 'python3';
  const child = spawn(python, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  const errLines = [];
  let errBuf = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    errBuf += chunk;
    let i;
    while ((i = errBuf.indexOf('\n')) >= 0) {
      errLines.push(errBuf.slice(0, i));
      errBuf = errBuf.slice(i + 1);
      if (errLines.length > 500) errLines.shift();
    }
  });
  child.stdin.on('error', () => {});
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));

  /** Stop this server (only ever the child started here). */
  async function stop() {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.stdin.end();
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
    await exited;
    clearTimeout(timer);
  }

  return new Promise((resolve, reject) => {
    let out = '';
    let settled = false;
    const fail = (msg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stop().finally(() => reject(new Error(`${msg}\n${errLines.concat(errBuf).join('\n')}`)));
    };
    const timer = setTimeout(() => fail(`serve.py printed no PORT line within ${startTimeoutMs} ms`), startTimeoutMs);
    child.once('error', (e) => fail(`cannot start ${python}: ${e.message}`));
    exited.then(({ code, signal }) => fail(`serve.py exited early (code ${code}, signal ${signal})`));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (settled) return;
      out += chunk;
      const m = /^PORT (\d+)$/m.exec(out);
      if (!m) return;
      settled = true;
      clearTimeout(timer);
      const p = Number(m[1]);
      resolve({
        url: `http://localhost:${p}/`,
        port: p,
        stop,
        stderr: () => errLines.concat(errBuf ? [errBuf] : []).join('\n'),
        pid: child.pid,
      });
    });
  });
}

const loggedExecutables = new Set();

/**
 * The executable a mode resolves to.
 * @param {'cft'|'chrome-beta'} mode
 */
export function executableFor(mode) {
  if (mode === 'chrome-beta') return CHROME_BETA_PATH;
  if (mode === 'cft') return loadPlaywright().chromium.executablePath();
  throw new TypeError(`unknown browser mode: ${mode}`);
}

/**
 * Version of a macOS browser app from its Info.plist (CFBundleShortVersionString), or null.
 * @param {string} exe path of the executable inside `<App>.app/Contents/MacOS/`
 * @returns {string|null}
 */
export function appVersion(exe) {
  try {
    const plist = fs.readFileSync(path.join(path.dirname(path.dirname(exe)), 'Info.plist'), 'utf8');
    const m = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(plist);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

/**
 * Launch a persistent browser context (§13.1).
 * - `cft`: Playwright's Chrome for Testing with `channel: 'chromium'`, which resolves the cached
 *   full chromium-1255 build in headless mode too (plain headless would ask for the missing
 *   headless shell).
 * - `chrome-beta`: `/Applications/Google Chrome Beta.app`, always headed; its profile directory
 *   name must start with `beta-` (Chrome 160 would upgrade a CfT profile), and a CfT launch
 *   refuses a `beta-` profile.
 * Logs the resolved executable path once per mode and process.
 * @param {object} opts
 * @param {'cft'|'chrome-beta'} [opts.mode]
 * @param {boolean} [opts.headed]
 * @param {string} opts.profileDir persistent profile directory (outside the repository)
 * @param {string[]} [opts.args] extra launch arguments (appended to DEFAULT_ARGS)
 * @param {object} [opts.contextOptions] extra options for launchPersistentContext (baseURL, viewport, …)
 * @returns {Promise<any>} Playwright BrowserContext
 */
export async function launch({ mode = 'cft', headed = false, profileDir, args = [], contextOptions = {} } = {}) {
  if (!profileDir) throw new TypeError('launch: profileDir is required');
  const dir = path.resolve(profileDir);
  if (isInsideRepo(dir)) throw new Error(`launch: profile directory must be outside the repository: ${dir}`);
  const base = path.basename(dir);
  if (mode === 'chrome-beta' && !base.startsWith('beta-')) {
    throw new Error(`launch: a Chrome Beta profile directory must be named beta-<name> (got ${base})`);
  }
  if (mode === 'cft' && base.startsWith('beta-')) {
    throw new Error(`launch: ${base} is a Chrome Beta profile; use another directory for Chrome for Testing`);
  }
  const { chromium } = loadPlaywright();
  const exe = executableFor(mode);
  if (!fs.existsSync(exe)) throw new Error(`launch(${mode}): executable not found: ${exe}`);
  if (!loggedExecutables.has(mode)) {
    loggedExecutables.add(mode);
    stderrLog(`${mode} executable: ${exe} (${appVersion(exe) ?? 'version unknown'})`);
  }
  const options = { ...contextOptions, args: [...DEFAULT_ARGS, ...args] };
  if (mode === 'cft') {
    options.channel = 'chromium';
    options.headless = !headed;
  } else {
    options.executablePath = exe;
    options.headless = false;
  }
  fs.mkdirSync(dir, { recursive: true });
  try {
    return await chromium.launchPersistentContext(dir, options);
  } catch (e) {
    if (/ProcessSingleton|profile.*in use|SingletonLock/i.test(String(e?.message))) {
      throw new Error(`launch: profile ${dir} is in use by another browser; use another --profile. (${e.message.split('\n')[0]})`);
    }
    throw e;
  }
}

/**
 * Print Playwright's version and the executables it would use, and check they exist.
 * @returns {{playwright: string, playwrightDir: string, cft: string, cftExists: boolean, cftVersion: string|null,
 *   chromeBeta: string, chromeBetaExists: boolean, chromeBetaVersion: string|null}}
 */
export function selfCheck() {
  const pw = loadPlaywright();
  const cft = executableFor('cft');
  const info = {
    playwright: pw.version,
    playwrightDir: pw.dir,
    cft,
    cftExists: fs.existsSync(cft),
    cftVersion: appVersion(cft),
    chromeBeta: CHROME_BETA_PATH,
    chromeBetaExists: fs.existsSync(CHROME_BETA_PATH),
    chromeBetaVersion: appVersion(CHROME_BETA_PATH),
  };
  process.stdout.write(`playwright ${info.playwright} (${info.playwrightDir})\n`
    + `cft executable: ${info.cft} ${info.cftExists ? `(${info.cftVersion ?? 'version unknown'})` : '(MISSING)'}\n`
    + `chrome-beta executable: ${info.chromeBeta} ${info.chromeBetaExists ? `(${info.chromeBetaVersion ?? 'version unknown'})` : '(missing)'}\n`);
  return info;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv.includes('--lock-status')) {
  const st = browserLockStatus();
  process.stdout.write(st
    ? `browser lock ${browserLockPath()}: held by pid ${st.pid} (${st.label}) for ${Math.round((Date.now() - st.since) / 1000)} s${st.stale ? ' (stale)' : ''}\n`
    : `browser lock ${browserLockPath()}: free\n`);
}
