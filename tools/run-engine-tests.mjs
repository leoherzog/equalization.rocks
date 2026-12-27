#!/usr/bin/env node
// Browser tests in the engines of iPhones and of Firefox (ARCHITECTURE.md §12): WebKit in an off-screen web view
// (tools/engine-host.swift), Firefox headless.
//
//   node tools/run-engine-tests.mjs --engine webkit|firefox [part …]
//
// - A part is `flow` (test/browser/flow.js inside the app: start, seed, open, play, Next, pause) or the name of a page
//   test/browser/<part>.html. Without a part: PARTS.
// - Holds the machine-wide browser lock (tools/pw.mjs) from start to end and opens one browser at a time, a new one for
//   each part.
// - Neither engine can be driven from outside. So tools/serve.py puts a script into every page (`inject` below) that posts
//   the running test and the result to /_report. Always with the header `require-corp`: only Chromium knows `credentialless`.
// - A page that is killed, that reports nothing for a minute or that needs longer than its test-timeout fails, with the
//   name of the test that was running.
// - Without swiftc, a private WebKit call or Firefox it reports a skip with the reason and exits 0. An engine-host.swift
//   that does not compile is a failure.
// - When it is stopped, also with SIGKILL, the browser and the server end: both watch a pipe from this process.
// - At the end of a WebKit run it deletes the files that the network process of our web view leaves in its temporary folder,
//   up to several GB, unless another of our web views runs.
// - Prints one JSON line per part and a summary line on stdout, writes $S/results/<part>.<engine>.json, exits 1 on a failure.
// It is a Mac's web view, not an iPhone: no memory limit of a phone, no Safari around it.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { LS } from '../js/contracts/constants.js';
import { REPO_ROOT, acquireBrowserLock, startServer } from './pw.mjs';
import { pageTimeoutS, scratchRoot, skippedTests, testMounts, writeResult } from './run-browser-tests.mjs';

export const ENGINES = ['webkit', 'firefox'];
/** The parts that need no driver. */
export const PARTS = ['flow', 'smoke', 'storage', 'capture', 'engine-offline', 'analysis-a', 'follower-worker', 'separation', 'mixer', 'mixer-split'];

const FIREFOX = '/Applications/Firefox.app/Contents/MacOS/firefox';
const VIEW = { width: 390, height: 844 };
const FLOW_TIMEOUT_S = 120;
/** A page posts its state every second; after this long without one it is lost. */
const SILENT_MS = 60000;

const USAGE = `usage: node tools/run-engine-tests.mjs --engine ${ENGINES.join('|')} [part …]
  part  ${PARTS.join(', ')} (all of these by default), or another page of test/browser/
env: SESSION_PW or S (scratch root), SESSION_MODELS, SESSION_TESTSONGS, SESSION_REFDATA`;

/** The program that shows the web view. macOS names the folder of its network process after it. */
const HOST = 'session-engine-host';
const LEFT = path.join(os.tmpdir(), `com.apple.WebKit.Networking+${HOST}`);

const pageFile = (part) => path.join(REPO_ROOT, 'test', 'browser', `${part}.html`);

/**
 * @param {string[]} argv arguments after the script name
 * @returns {{ engine: string|null, parts: string[], help: boolean }}
 */
export function parseArgs(argv) {
  const out = { engine: null, parts: [], help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--engine') out.engine = argv[++i];
    else if (a.startsWith('-')) throw new Error(`unknown option ${a}`);
    else if (!/^[\w-]+$/.test(a) || (a !== 'flow' && !fs.existsSync(pageFile(a)))) throw new Error(`no part ${a}`);
    else out.parts.push(a);
  }
  if (!out.help && !ENGINES.includes(out.engine)) throw new Error(`--engine must be ${ENGINES.join(' or ')}`);
  if (!out.parts.length) out.parts = [...PARTS];
  return out;
}

/** Runs in every page before its own scripts, as text. `?part=` names the part; pages without it are left alone. */
function inject(modelSourceKey) {
  const part = new URLSearchParams(location.search).get('part');
  if (!part) return;
  const post = (msg) => fetch('/_report', { method: 'POST', body: JSON.stringify({ part, ...msg }) }).catch(() => {});
  const errors = [];
  localStorage.setItem(modelSourceKey, 'local');
  globalThis.__SESSION_TEST_ENV__ = Object.freeze({ withFull: false, modelSource: 'local' });
  Object.defineProperty(Object.getPrototypeOf(navigator), 'webdriver', { get: () => true, configurable: true });
  // The same rule as in tools/run-browser-tests.mjs: a message of level error, and an uncaught error, is a failure.
  const { error } = console;
  console.error = (...args) => {
    errors.push(`console error: ${args.map((a) => a?.stack ?? String(a)).join(' ').slice(0, 1000)}`);
    error.apply(console, args);
  };
  addEventListener('error', (e) => {
    if (e.message && !e.message.startsWith('ResizeObserver loop')) errors.push(`uncaught: ${e.message} (${e.filename}:${e.lineno})`);
  });
  addEventListener('unhandledrejection', (e) => errors.push(`unhandled rejection: ${e.reason?.stack ?? e.reason}`));

  if (part === 'flow') {
    addEventListener('DOMContentLoaded', () => {
      import(new URL('/test/browser/flow.js', location.href).href).then((m) => m.runFlow())
        .catch((e) => post({ result: { ok: false, failures: [`flow.js: ${e?.stack ?? e}`] }, errors }));
    });
  }
  const timer = setInterval(() => {
    const result = globalThis.__testResult;
    if (result) clearInterval(timer);
    post(result ? { result, errors } : { current: globalThis.__testState?.current ?? null });
  }, 1000);
}

/** The paths of all programs that run, or null. */
function running() {
  const r = spawnSync('/bin/ps', ['-axo', 'comm='], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim().split('\n') : null;
}

/** Delete what is in the folder that WebKit's network process leaves, but not while a web view of ours may use it. */
export function emptyFolder(folder = LEFT, programs = running()) {
  if (!programs || programs.some((p) => path.basename(p) === HOST) || !fs.existsSync(folder)) return;
  for (const name of fs.readdirSync(folder)) fs.rmSync(path.join(folder, name), { recursive: true, force: true });
}

/** Starts the pages of one engine. `open` gives a child process whose browser lives as long as its stdin is open. */
const engines = {
  webkit: {
    /** @returns {string|null} why this engine cannot run here; throws when our own program does not compile */
    prepare(scratch) {
      this.host = path.join(scratch, 'engine-host', HOST);
      fs.mkdirSync(path.dirname(this.host), { recursive: true });
      const swiftc = (...args) => spawnSync('swiftc', args, { encoding: 'utf8' });
      const start = (r) => r.stderr.trim().split('\n').slice(0, 5).join(' ');
      // macOS has a /usr/bin/swiftc without Xcode too; it only says that the tools are missing.
      const version = swiftc('--version');
      if (version.error) return `swiftc: ${version.error.message}`;
      if (version.status !== 0) return `swiftc: ${start(version)}`;
      const r = swiftc('-swift-version', '5', '-O', path.join(REPO_ROOT, 'tools', 'engine-host.swift'), '-o', this.host);
      if (r.status !== 0) throw new Error(`swiftc cannot build tools/engine-host.swift: ${start(r)}`);
      return null;
    },
    open(url) {
      return spawn(this.host, [url, String(VIEW.width), String(VIEW.height)], { stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    },
    finish() {
      const r = spawnSync(this.host, ['--forget'], { encoding: 'utf8', timeout: 20000 });
      if (r.status !== 0) info(`the web view's data store was not deleted: ${r.stdout.trim() || r.signal}`);
      emptyFolder();
    },
  },
  firefox: {
    prepare(scratch) {
      if (!fs.existsSync(FIREFOX)) return `no ${FIREFOX}`;
      this.profile = path.join(scratch, 'pw-profiles', 'engine-firefox');
      fs.rmSync(this.profile, { recursive: true, force: true });
      fs.mkdirSync(this.profile, { recursive: true });
      const prefs = {
        'media.autoplay.default': 0,
        'media.autoplay.blocking_policy': 0,
        'media.volume_scale': '0.0',
        'browser.shell.checkDefaultBrowser': false,
        'browser.aboutwelcome.enabled': false,
        'datareporting.policy.dataSubmissionEnabled': false,
        'toolkit.telemetry.enabled': false,
        'app.update.enabled': false,
      };
      fs.writeFileSync(path.join(this.profile, 'user.js'),
        Object.entries(prefs).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});\n`).join(''));
      return null;
    },
    open(url) {
      // Firefox does not watch its stdin, so a shell does: it ends Firefox when the pipe closes.
      const watch = 'exec 3<&0; "$0" "$@" </dev/null 3<&- & p=$!; { cat <&3 >/dev/null; kill $p; } 2>/dev/null & w=$!; wait $p; kill $w 2>/dev/null';
      return spawn('/bin/sh', ['-c', watch, FIREFOX, '--headless', '--no-remote', '--profile', this.profile,
        '--window-size', `${VIEW.width},${VIEW.height}`, url], { stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    },
    finish() {
      fs.rmSync(this.profile, { recursive: true, force: true });
    },
  },
};

function info(line) {
  process.stderr.write(`[engine] ${line}\n`);
}

/** Close the page's browser; after 5 s end its whole process group. @param {import('node:child_process').ChildProcess} child */
async function closeBrowser(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise((resolve) => child.once('exit', resolve));
  child.stdin.end();
  const timer = setTimeout(() => {
    try { process.kill(-(/** @type {number} */ (child.pid)), 'SIGKILL'); } catch { /* it ended just now */ }
  }, 5000);
  await gone;
  clearTimeout(timer);
}

/**
 * Open one part and wait for its result.
 * @param {string} part
 * @param {{ child: import('node:child_process').ChildProcess, timeoutS: number, readReports: () => any[] }} o
 * @returns {Promise<{ result: any, failures: string[], skipped?: string }>}
 */
async function watchPart(part, { child, timeoutS, readReports }) {
  let current = null;
  let last = Date.now();
  let killed = null;
  let ended = false;
  let out = '';
  child.stdout.setEncoding('utf8').on('data', (d) => {
    out += d;
    for (let i = out.indexOf('\n'); i >= 0; i = out.indexOf('\n')) {
      const line = out.slice(0, i);
      out = out.slice(i + 1);
      const [word] = line.split(' ', 1);
      if (word === 'PAGE') info(`page process ${line.slice(5)}`);
      else if (word === 'KILLED') killed = `the page was killed: its process ended (${line.slice(7)})`;
      else if (word === 'FAILED') killed = line.slice(7);
    }
  });
  let err = '';
  child.stderr.setEncoding('utf8').on('data', (d) => { err = (err + d).slice(-2000); });
  child.once('exit', () => { ended = true; });
  child.once('error', (e) => { killed = e.message; });

  const deadline = Date.now() + timeoutS * 1000;
  const lost = (why) => ({ result: null, failures: [`${why}${current ? `, during "${current}"` : ''}`] });
  for (;;) {
    for (const r of readReports()) {
      if (r.part !== part) continue;
      last = Date.now();
      if (r.result) return { result: r.result, failures: [...(r.result.failures ?? []), ...r.errors] };
      current = r.current;
    }
    if (ended && child.exitCode === 3) return { result: null, failures: [], skipped: killed ?? 'a private WebKit call is missing' };
    if (killed) return lost(killed);
    if (ended) return lost(`the browser ended (${child.signalCode ?? `status ${child.exitCode}`}) ${err.trim().split('\n').at(-1)}`);
    if (Date.now() > deadline) return lost(`timed out after ${timeoutS} s`);
    if (Date.now() - last > SILENT_MS) return lost(`no word from the page for ${SILENT_MS / 1000} s: killed or stuck`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

/**
 * Run the parts. Returns the process exit code.
 * @param {string[]} argv
 */
export async function main(argv) {
  let opts;
  let scratch;
  try {
    opts = parseArgs(argv);
    if (opts.help) {
      process.stdout.write(`${USAGE}\n`);
      return 0;
    }
    scratch = scratchRoot();
  } catch (e) {
    process.stderr.write(`${e.message}\n${USAGE}\n`);
    return 1;
  }
  const t0 = Date.now();
  const engine = engines[/** @type {'webkit'|'firefox'} */ (opts.engine)];
  const dir = path.join(scratch, 'engine-host');
  const reportFile = path.join(dir, 'report.jsonl');
  const injectFile = path.join(dir, 'inject.js');
  let release = () => {};
  let server = null;
  /** @type {import('node:child_process').ChildProcess|null} */
  let child = null;
  let ready = false;
  let stopped = false;
  /** @type {Promise<void>|null} */
  let cleaning = null;
  const cleanup = () => (cleaning ??= (async () => {
    if (child) await closeBrowser(child);
    if (ready) engine.finish();
    if (server) await server.stop();
    for (const f of [reportFile, injectFile]) fs.rmSync(f, { force: true });
    release();
  })());
  const onSignal = (sig) => {
    stopped = true;
    info(`${sig}: closing the browser and the server`);
    cleanup().finally(() => process.exit(130));
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  let passed = 0;
  let failed = 0;
  let skipped = 0;
  const print = (part, r) => {
    process.stdout.write(`${JSON.stringify({ test: part, engine: opts.engine, ...r })}\n`);
    if (r.skipped) skipped++;
    else if (r.ok) passed++;
    else failed++;
  };
  try {
    release = await acquireBrowserLock(`run-engine-tests ${opts.engine}`);
    let missing = engine.prepare(scratch);
    if (!missing) {
      ready = true;
      fs.mkdirSync(dir, { recursive: true });
      fs.rmSync(reportFile, { force: true }); // of a run that was killed
      fs.writeFileSync(injectFile, `(${inject})(${JSON.stringify(LS.modelSource)});`);
      server = await startServer({ ...testMounts(scratch), coep: 'require-corp', inject: injectFile, report: reportFile });
    }
    let read = 0;
    const readReports = () => {
      const lines = fs.readFileSync(reportFile, 'utf8').split('\n').slice(0, -1);
      return lines.slice(read, read = lines.length).map((l) => JSON.parse(l));
    };
    for (const part of opts.parts) {
      if (stopped) return 130;
      if (missing) {
        print(part, { ok: true, skipped: missing });
        continue;
      }
      info(`${opts.engine} ${part} …`);
      const started = Date.now();
      const url = part === 'flow' ? `${server.url}?part=flow#session` : `${server.url}test/browser/${part}.html?part=${part}`;
      const timeoutS = part === 'flow' ? FLOW_TIMEOUT_S : pageTimeoutS(fs.readFileSync(pageFile(part), 'utf8'));
      child = engine.open(url);
      const r = await watchPart(part, { child, timeoutS, readReports });
      await closeBrowser(child);
      child = null;
      if (stopped) return 130;
      if (r.skipped) missing = r.skipped;
      const { tests = [], metrics = {}, logs = [] } = r.result ?? {};
      const line = {
        ok: !r.failures.length, ms: Date.now() - started, failures: r.failures, ...(r.skipped ? { skipped: r.skipped } : {}),
        tests: tests.length, skippedTests: skippedTests(tests), metrics,
      };
      const result = writeResult(path.join(scratch, 'results'), `${part}.${opts.engine}`, { test: part, engine: opts.engine, ...line, tests, logs, finishedAt: new Date().toISOString() });
      print(part, { ...line, result });
    }
  } catch (e) {
    process.stderr.write(`error: ${e?.stack ?? e}\n`);
    failed += opts.parts.length - passed - failed - skipped;
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    await cleanup();
  }
  process.stdout.write(`${JSON.stringify({ summary: true, engine: opts.engine, total: opts.parts.length, passed, failed, skipped, ms: Date.now() - t0 })}\n`);
  return failed ? 1 : 0;
}

const isMain = import.meta.main
  ?? (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url);
if (isMain) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
