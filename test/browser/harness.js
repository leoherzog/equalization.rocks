// In-page test harness for test/browser/*.html (ARCHITECTURE.md §12 F3).
//
//   import { test, assert, approx, metric, log, finish } from './harness.js';
//   test('adds', () => { assert(1 + 1 === 2, 'math'); });
//   test('async', async () => { approx(await something(), 0.5, 1e-3, 'value'); });
//   await finish();   // sets window.__testResult = {ok, failures, metrics, logs, tests}
//
// Tests run one after another in registration order (each may be async). Inside a test, a failed
// assert()/approx() throws an AssertionError that ends that test and records one failure; outside
// any test it records the failure and returns false. Uncaught errors and unhandled rejections
// on the page are recorded as failures too. tools/run-browser-tests.mjs waits for
// window.__testResult; while tests run, window.__testState shows progress (read on timeout).

/** @typedef {{value: number|string|boolean|null, unit?: string}} Metric */

const state = {
  /** @type {string|null} name of the running test */
  current: null,
  /** @type {string[]} */
  failures: [],
  /** @type {Record<string, Metric>} */
  metrics: {},
  /** @type {string[]} */
  logs: [],
  /** @type {{name: string, ok: boolean, ms: number}[]} */
  tests: [],
  done: false,
};
globalThis.__testState = state;

/** Query parameters of the test page. */
export const params = new URLSearchParams(globalThis.location?.search ?? '');

/**
 * What tools/run-browser-tests.mjs injected (`{withFull, modelSource, modules}`), or null when
 * the page was opened by hand.
 */
export const testEnv = globalThis.__SESSION_TEST_ENV__ ?? null;

/** True when the run was started with --with-full (htdemucs6s_full is in /_models/). */
export const withFull = params.get('withFull') === '1' || testEnv?.withFull === true;

export class AssertionError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AssertionError';
  }
}

let queue = Promise.resolve();

function describe(e) {
  if (e instanceof AssertionError) return e.message;
  if (e && typeof e === 'object' && 'message' in e) return `${e.name ?? 'Error'}: ${e.message}`;
  return String(e);
}

function fmt(v) {
  if (typeof v === 'string') return v;
  if (v instanceof Error) return `${v.name}: ${v.message}`;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

function recordFailure(msg) {
  state.failures.push(msg);
  console.warn(`[test] FAIL ${msg}`);
}

globalThis.addEventListener?.('error', (ev) => {
  recordFailure(`uncaught ${ev.error ? describe(ev.error) : ev.message}`);
});
globalThis.addEventListener?.('unhandledrejection', (ev) => {
  recordFailure(`unhandled rejection: ${describe(ev.reason)}`);
});

/**
 * Register a test. Tests run sequentially in registration order.
 * @param {string} name
 * @param {() => (void|Promise<void>)} fn
 * @returns {Promise<boolean>} resolves to whether the test passed
 */
export function test(name, fn) {
  const run = async () => {
    const entry = { name, ok: true, ms: 0 };
    state.tests.push(entry);
    state.current = name;
    const t0 = performance.now();
    try {
      await fn();
    } catch (e) {
      entry.ok = false;
      recordFailure(`${name}: ${describe(e)}`);
    } finally {
      entry.ms = Math.round((performance.now() - t0) * 10) / 10;
      state.current = null;
    }
    return entry.ok;
  };
  const p = queue.then(run);
  queue = p.catch(() => {});
  return p;
}

/**
 * Assert a condition.
 * @param {unknown} cond
 * @param {string} [msg]
 * @returns {boolean}
 */
export function assert(cond, msg = 'assertion failed') {
  if (cond) return true;
  if (state.current === null) {
    recordFailure(msg);
    return false;
  }
  throw new AssertionError(msg);
}

/**
 * Assert |a − b| ≤ tol (NaN and infinities fail).
 * @param {number} a
 * @param {number} b
 * @param {number} tol
 * @param {string} [msg]
 * @returns {boolean}
 */
export function approx(a, b, tol, msg = 'approx') {
  const d = Math.abs(a - b);
  return assert(Number.isFinite(d) && d <= tol, `${msg}: |${a} - ${b}| = ${d} > ${tol}`);
}

/**
 * Record a metric (shown in the runner's JSON line and in $S/results/<test>.json).
 * @param {string} name
 * @param {number|string|boolean|null} value
 * @param {string} [unit]
 * @returns {typeof value}
 */
export function metric(name, value, unit) {
  state.metrics[name] = unit === undefined ? { value } : { value, unit };
  return value;
}

/** Append a line to the result's logs (and console.debug it). */
export function log(...args) {
  const line = args.map(fmt).join(' ');
  state.logs.push(line);
  console.debug('[test]', line);
}

/**
 * Wait for every registered test, then publish window.__testResult (once).
 * @returns {Promise<{ok: boolean, failures: string[], metrics: Record<string, Metric>, logs: string[], tests: object[]}>}
 */
export async function finish() {
  await queue;
  if (!state.done) {
    state.done = true;
    globalThis.__testResult = {
      ok: state.failures.length === 0,
      failures: [...state.failures],
      metrics: { ...state.metrics },
      logs: [...state.logs],
      tests: state.tests.map((t) => ({ ...t })),
    };
  }
  return globalThis.__testResult;
}

/**
 * Fetch a URL as an ArrayBuffer (throws on a non-2xx status).
 * @param {string|URL} url
 * @returns {Promise<ArrayBuffer>}
 */
export async function fetchBytes(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GET ${url}: HTTP ${res.status}`);
  return res.arrayBuffer();
}

/**
 * Load a raw little-endian float32 file (for example a /_refdata fixture).
 * @param {string|URL} url
 * @returns {Promise<Float32Array>}
 */
export async function loadF32(url) {
  const buf = await fetchBytes(url);
  if (buf.byteLength % 4) throw new Error(`${url}: ${buf.byteLength} bytes is not a whole number of float32s`);
  return new Float32Array(buf);
}

/**
 * Load a WAV file as `{sampleRate, channels: Float32Array[]}`. Uses `decodeWav` from
 * js/dsp/wav.js when that module exists, else the harness's own decoder (PCM16/24, float32).
 * @param {string|URL} url
 * @returns {Promise<{sampleRate: number, channels: Float32Array[]}>}
 */
export async function loadWav(url) {
  const buf = await fetchBytes(url);
  const decode = await wavDecoder();
  return decode(buf);
}

let decoderPromise = null;

/** decodeWav from js/dsp/wav.js when present (known without a probing request), else the fallback. */
function wavDecoder() {
  decoderPromise ??= (async () => {
    const rel = 'js/dsp/wav.js';
    const listed = Array.isArray(testEnv?.modules) ? testEnv.modules.includes(rel) : null;
    if (listed === false) return decodeWavFallback;
    try {
      const mod = await import(new URL(`../../${rel}`, import.meta.url).href);
      if (typeof mod.decodeWav === 'function') return mod.decodeWav;
    } catch (e) {
      if (listed) throw e; // the module exists but is broken: that is a real failure
    }
    return decodeWavFallback;
  })();
  return decoderPromise;
}

/**
 * Minimal RIFF/WAVE decoder: PCM 16/24-bit and IEEE float 32-bit (also WAVE_FORMAT_EXTENSIBLE).
 * @param {ArrayBuffer} buf
 * @returns {{sampleRate: number, channels: Float32Array[]}}
 */
export function decodeWavFallback(buf) {
  const dv = new DataView(buf);
  const tag = (o) => String.fromCharCode(dv.getUint8(o), dv.getUint8(o + 1), dv.getUint8(o + 2), dv.getUint8(o + 3));
  if (buf.byteLength < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('not a RIFF/WAVE file');
  let fmt = null;
  let data = null;
  for (let o = 12; o + 8 <= buf.byteLength;) {
    const id = tag(o);
    const size = dv.getUint32(o + 4, true);
    const body = o + 8;
    if (id === 'fmt ') {
      let format = dv.getUint16(body, true);
      if (format === 0xfffe && size >= 26) format = dv.getUint16(body + 24, true);
      fmt = {
        format,
        channels: dv.getUint16(body + 2, true),
        sampleRate: dv.getUint32(body + 4, true),
        blockAlign: dv.getUint16(body + 12, true),
        bits: dv.getUint16(body + 14, true),
      };
    } else if (id === 'data') {
      data = { offset: body, size: Math.min(size, buf.byteLength - body) };
    }
    o = body + size + (size & 1);
  }
  if (!fmt || !data) throw new Error('WAV file without fmt or data chunk');
  const { format, channels: nCh, sampleRate, blockAlign, bits } = fmt;
  const ok = (format === 1 && (bits === 16 || bits === 24)) || (format === 3 && bits === 32);
  if (!ok) throw new Error(`unsupported WAV format ${format} / ${bits} bit`);
  const frames = Math.floor(data.size / blockAlign);
  const bytes = bits / 8;
  const channels = Array.from({ length: nCh }, () => new Float32Array(frames));
  for (let i = 0; i < frames; i++) {
    const base = data.offset + i * blockAlign;
    for (let c = 0; c < nCh; c++) {
      const o = base + c * bytes;
      let v;
      if (format === 3) v = dv.getFloat32(o, true);
      else if (bits === 16) v = dv.getInt16(o, true) / 32768;
      else v = (((dv.getUint8(o + 2) << 24) | (dv.getUint8(o + 1) << 16) | (dv.getUint8(o) << 8)) >> 8) / 8388608;
      channels[c][i] = v;
    }
  }
  return { sampleRate, channels };
}

/**
 * SHA-256 of bytes as lowercase hex (WebCrypto rejects SharedArrayBuffer views: copy first).
 * @param {ArrayBuffer|ArrayBufferView} bytes
 * @returns {Promise<string>}
 */
export async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}
