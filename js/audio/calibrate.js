// Loopback round-trip calibration (ARCHITECTURE.md §10.1, [IN §9], [GF §8]) and the calibration store.
//
// measureRoundTrip() plays the [IN §9] sweep K times and records each one through the
// `session-recorder` worklet on the input chain that live following uses, then estimates the delay
// with GCC-PHAT-β (latency-math.js). `via: 'buffer'` plays the sweep with an AudioBufferSourceNode
// started at frame S; `via: 'stretch'` plays the same sweep through a Signalsmith node at rate 1,
// scheduled so that the sweep is emitted at S (`output = S/sr`): RT_stretch − RT_buffer is the engine
// offset [GF §8], which the follow controller adds to the round trip.
//
// Calibrations live in `localStorage[LS.latency]` as `Record<calibrationKey, Calibration>`; the key is
// input label + output sink + render size [IN §9 step 7].
//
// The speaker bleed, its noise floor and the learned bias belong to the player's instrument (instruments round
// D33): guitar keeps the top-level fields (so guitar records stay byte-identical), every other instrument has a
// `parts[instrument]` slot whose bleed applies only on the input channel it was measured on. The key has no
// channel, so a DI guitar on input 1 and a vocal mic on input 2 would otherwise share one estimate, and a guitar
// bias would suppress a singer's warm start. partCalibration, partPatch and followConfigureArgs are the one
// place that rule lives (Follow mode, the bench's takes and the calibration flow use them).
//
// Pure at import time (Node tests import the key and storage helpers); Web Audio is used only
// inside the measuring functions.

import { LS } from '../contracts/constants.js';
import { PROCESSOR } from '../contracts/messages.js';
import { validateCalibration } from '../contracts/schema.js';
import { normalizeInstrument } from '../contracts/instruments.js';
import { StretchBank } from '../engine/stretch-bank.js';
import { analyzeRun, makeSweep, summarizeRuns, SIDELOBE_GUARD_S } from './latency-math.js';

/** @typedef {import('../contracts/types.js').Calibration} Calibration */
/** @typedef {import('../contracts/types.js').Instrument} Instrument */
/** @typedef {import('../contracts/types.js').PartCalibration} PartCalibration */
/** @typedef {import('./latency-math.js').RunResult} RunResult */
/** @typedef {{ getItem(key: string): string|null, setItem(key: string, value: string): void }} StorageLike */

/** URL of the recorder worklet module. */
export const RECORDER_WORKLET_URL = new URL('../../worklets/recorder-processor.js', import.meta.url).href;

/** Measurement defaults [IN §9]. */
export const MEASURE = Object.freeze({
  /** Sweeps per measurement. */
  runs: 5,
  /** Longest round trip searched for (s). */
  maxLagS: 0.5,
  /** Recorded before each sweep to measure the noise floor (s). */
  preRollS: 0.1,
  /** Wait after connecting the recorder, so the input settles (ms). */
  settleMs: 500,
  /** Lead time before a sweep: 0.3 s + up to 0.2 s at random (avoids aliasing with room echoes). */
  leadS: 0.3,
  leadRandS: 0.2,
  /** Extra attempts allowed for runs whose start was scheduled too late (a stalled main thread). */
  extraAttempts: 3,
  /** A spread (MAD) above this is worth a warning [IN §9 step 6]. */
  jitterWarnMs: 0.5,
});

/** Silence before and after the sweep inside the calibration stretcher's buffer (s). */
const STRETCH_PAD_S = 0.25;

/** The [IN §9] failure: no run had a clear correlation peak above the noise floor. */
export class LoopbackError extends Error {
  /**
   * @param {string} message
   * @param {{ accepted: number, rejected: string[] }} [info]
   */
  constructor(message, info = { accepted: 0, rejected: [] }) {
    super(message);
    this.name = 'LoopbackError';
    this.accepted = info.accepted;
    this.rejected = info.rejected;
  }
}

// =============================================================================================
// Recorder worklet
// =============================================================================================

/** @type {WeakMap<BaseAudioContext, Promise<void>>} */
const recorderModules = new WeakMap();

/**
 * Load worklets/recorder-processor.js into `ctx` (once per context; retried after a failure).
 * @param {BaseAudioContext} ctx
 * @returns {Promise<void>}
 */
export function loadRecorderWorklet(ctx) {
  let p = recorderModules.get(ctx);
  if (!p) {
    p = ctx.audioWorklet.addModule(RECORDER_WORKLET_URL);
    recorderModules.set(ctx, p);
    p.catch(() => recorderModules.delete(ctx));
  }
  return p;
}

/**
 * @typedef {object} Recorder
 * @property {AudioWorkletNode} node the `session-recorder` node (pulled through a zero gain to `destination`)
 * @property {(from: number, to: number) => Promise<Float32Array>} arm record context frames [from, to);
 *   resolves with the window when it is complete (arming again rejects a pending window)
 * @property {() => Promise<Float32Array>} next the next window the processor posts (for a window armed
 *   at construction)
 * @property {() => void} dispose disconnect and let the processor end (idempotent)
 */

/**
 * Create a `session-recorder` node fed by `input` (any node; it is down-mixed to mono).
 * @param {BaseAudioContext} ctx
 * @param {AudioNode|null} input
 * @param {{ window?: { from: number, to: number } }} [o] arm a window at construction (exact offline)
 * @returns {Promise<Recorder>}
 */
export async function createRecorder(ctx, input, { window } = {}) {
  await loadRecorderWorklet(ctx);
  const node = new AudioWorkletNode(ctx, PROCESSOR.RECORDER, {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [1],
    channelCount: 1,
    channelCountMode: 'explicit',
    channelInterpretation: 'speakers',
    processorOptions: window ? { from: window.from, to: window.to } : {},
  });
  const sink = new GainNode(ctx, { gain: 0 });
  node.connect(sink).connect(ctx.destination);
  input?.connect(node);
  /** @type {{ resolve: (b: Float32Array) => void, reject: (e: unknown) => void } | null} */
  let pending = null;
  /** @type {Float32Array[]} */
  const arrived = [];
  let disposed = false;
  node.port.onmessage = (e) => {
    const p = pending;
    pending = null;
    if (p) p.resolve(e.data);
    else arrived.push(e.data);
  };
  /** @returns {Promise<Float32Array>} */
  const next = () => {
    if (disposed) return Promise.reject(new DOMException('The recorder was disposed', 'AbortError'));
    const got = arrived.shift();
    if (got) return Promise.resolve(got);
    pending?.reject(new DOMException('Superseded by a new window', 'AbortError'));
    return new Promise((resolve, reject) => { pending = { resolve, reject }; });
  };
  return {
    node,
    next,
    arm(from, to) {
      if (!(Number.isInteger(from) && Number.isInteger(to) && to > from)) throw new RangeError(`recorder.arm: bad window [${from}, ${to})`);
      arrived.length = 0;
      const p = next();
      node.port.postMessage({ from, to });
      return p;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      pending?.reject(new DOMException('The recorder was disposed', 'AbortError'));
      pending = null;
      if (input) {
        try { input.disconnect(node); } catch { /* already disconnected */ }
      }
      node.disconnect();
      sink.disconnect();
      node.port.postMessage({ dispose: true });
    },
  };
}

// =============================================================================================
// Calibration stretcher (the engine path, [GF §8])
// =============================================================================================

/**
 * @typedef {object} CalibrationStretcher
 * @property {AudioWorkletNode & Record<string, Function>} node a Signalsmith node (DEFAULT_CONFIG, like
 *   every non-drum stem) holding [pad][sweep][pad]; nothing is ever connected to its input
 * @property {number} latencyS node.latency() after configure
 * @property {number} leadS how far ahead of the sweep frame a run must be scheduled
 * @property {(S: number) => Promise<boolean>} play schedule the sweep to be emitted at context frame S
 *   (`{active, output: S/sr − pad, input: 0, rate: 1}`, inactive after it); resolves false when the
 *   segment reached the node too late to be honoured
 */

/** @type {WeakMap<BaseAudioContext, Promise<CalibrationStretcher>>} */
const stretchers = new WeakMap();

/**
 * The context's calibration stretcher, created on first use. Like every Signalsmith node it is never
 * discarded (its processor always reports itself active, so a dropped node would keep running): it
 * stays inactive and disconnected between measurements.
 * @param {BaseAudioContext} ctx
 * @returns {Promise<CalibrationStretcher>}
 */
export function calibrationStretcher(ctx) {
  let p = stretchers.get(ctx);
  if (!p) {
    p = (async () => {
      const bank = await StretchBank.create(ctx);
      await bank.ensureNodes(['other']);
      const node = /** @type {AudioWorkletNode & Record<string, Function>} */ (bank.node('other'));
      const latencyS = /** @type {number} */ (bank.latencyOf('other'));
      const sr = ctx.sampleRate;
      const sweep = makeSweep(sr);
      const pad = Math.round(STRETCH_PAD_S * sr);
      const buf = new Float32Array(pad + sweep.length + pad);
      buf.set(sweep, pad);
      node.schedule({ active: false });
      await node.dropBuffers();
      await node.addBuffers([buf, buf]);
      const L = sweep.length;
      return {
        node,
        latencyS,
        leadS: latencyS + 0.05 + pad / sr,
        async play(S) {
          const t0 = (S - pad) / sr;
          await Promise.all([
            node.schedule({ active: true, output: t0, input: 0, rate: 1 }),
            node.schedule({ active: false, output: (S + L + pad) / sr, input: (pad + L + pad) / sr, rate: 1 }),
          ]);
          // The node looks segments up at currentTime + its output latency (≤ latencyS).
          return ctx.currentTime + latencyS < t0;
        },
      };
    })();
    stretchers.set(ctx, p);
    p.catch(() => stretchers.delete(ctx));
  }
  return p;
}

// =============================================================================================
// Measuring
// =============================================================================================

/**
 * @typedef {import('./latency-math.js').RunSummary & {
 *   via: 'buffer'|'stretch', lags: number[], psrs: number[], attempts: number, rejected: string[],
 *   sampleRate: number, renderQuantumSize: number, baseLatency: number, outputLatency: number }} RoundTrip
 *   rttFrames is the median lag (frames) of the accepted runs; `rejected` lists the reason of every run
 *   that failed a quality gate ('psr' | 'level')
 */

/**
 * @param {number} ms
 * @param {AbortSignal} [signal]
 */
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(undefined);
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Race `p` against a timeout and an abort signal.
 * @template T
 * @param {Promise<T>} p
 * @param {number} ms
 * @param {AbortSignal} [signal]
 * @returns {Promise<T>}
 */
function within(p, ms, signal) {
  return new Promise((resolve, reject) => {
    const done = () => {
      clearTimeout(t);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      done();
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    const t = setTimeout(() => {
      done();
      reject(new DOMException('The recorder did not deliver its window (is the AudioContext running?)', 'TimeoutError'));
    }, ms);
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    p.then((v) => { done(); resolve(v); }, (e) => { done(); reject(e); });
  });
}

/**
 * Measure the round trip from the context's output back to `monoInput` [IN §9].
 *
 * For each of `runs` sweeps: choose S = ceil((currentTime + lead + rand·0.2)·sr), arm the recorder for
 * [S − preRoll, S + len + maxLag), start the sweep at S (an AudioBufferSourceNode, or the calibration
 * stretcher with `via: 'stretch'`) into `output`, then GCC-PHAT-β with parabolic refinement. Runs
 * with PSR < 3 or no level above the pre-roll are rejected; runs whose start was scheduled too late
 * are repeated (up to `extraAttempts` times). RTT = median, jitter = MAD of the accepted lags.
 * Throws a LoopbackError when fewer than ⌈runs/2⌉ runs were accepted.
 *
 * @param {AudioContext} ctx a running real-time context
 * @param {AudioNode} monoInput the input chain's `mono` (the node live following also uses)
 * @param {{ runs?: number, via?: 'buffer'|'stretch', output?: AudioNode, signal?: AbortSignal,
 *           onProgress?: (p: { via: 'buffer'|'stretch', run: number, runs: number }) => void,
 *           settleMs?: number, maxLagS?: number, preRollS?: number, extraAttempts?: number }} [o]
 *   `output` is where the stimulus goes (default `ctx.destination`)
 * @returns {Promise<RoundTrip>}
 */
export async function measureRoundTrip(ctx, monoInput, {
  runs = MEASURE.runs,
  via = 'buffer',
  output = ctx.destination,
  signal,
  onProgress,
  settleMs = MEASURE.settleMs,
  maxLagS = MEASURE.maxLagS,
  preRollS = MEASURE.preRollS,
  extraAttempts = MEASURE.extraAttempts,
} = {}) {
  if (!(Number.isInteger(runs) && runs >= 1)) throw new RangeError(`measureRoundTrip: runs must be a positive integer, got ${runs}`);
  if (via !== 'buffer' && via !== 'stretch') throw new TypeError(`measureRoundTrip: via must be 'buffer' or 'stretch', got ${String(via)}`);
  if (typeof OfflineAudioContext !== 'undefined' && ctx instanceof OfflineAudioContext) {
    throw new TypeError('measureRoundTrip needs a real-time AudioContext (use createRecorder offline)');
  }
  if (ctx.state === 'suspended') await ctx.resume();
  if (ctx.state !== 'running') throw new Error(`measureRoundTrip: the AudioContext is ${ctx.state}`);
  const sr = ctx.sampleRate;
  const sweep = makeSweep(sr);
  const L = sweep.length;
  const maxLag = Math.round(maxLagS * sr);
  const pre = Math.round(preRollS * sr);
  const guard = Math.round(SIDELOBE_GUARD_S * sr);
  const stretch = via === 'stretch' ? await calibrationStretcher(ctx) : null;
  /** @type {AudioBuffer|null} */
  let buffer = null;
  if (!stretch) {
    buffer = new AudioBuffer({ length: L, numberOfChannels: 1, sampleRate: sr });
    buffer.getChannelData(0).set(sweep);
  }
  const recorder = await createRecorder(ctx, monoInput);
  if (stretch) stretch.node.connect(output);
  /** @type {RunResult[]} */
  const accepted = [];
  /** @type {string[]} */
  const rejected = [];
  let attempts = 0;
  try {
    await sleep(settleMs, signal);
    while (accepted.length + rejected.length < runs) {
      if (attempts >= runs + extraAttempts) break;
      attempts++;
      if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
      onProgress?.({ via, run: accepted.length + rejected.length + 1, runs });
      const lead = (stretch ? stretch.leadS : 0) + MEASURE.leadS + Math.random() * MEASURE.leadRandS;
      const S = Math.ceil((ctx.currentTime + lead) * sr);
      const windowP = recorder.arm(S - pre, S + L + maxLag);
      windowP.catch(() => {}); // awaited below; avoid an unhandled rejection if scheduling throws
      /** @type {AudioBufferSourceNode|null} */
      let src = null;
      let inTime;
      if (stretch) {
        inTime = await stretch.play(S);
      } else {
        src = new AudioBufferSourceNode(ctx, { buffer });
        src.connect(output);
        src.start(S / sr);
        inTime = ctx.currentTime + 0.02 < S / sr;
      }
      let win;
      try {
        const waitMs = ((S + L + maxLag) / sr - ctx.currentTime) * 1000 + 3000;
        win = await within(windowP, waitMs, signal);
      } finally {
        src?.disconnect();
      }
      if (!inTime) {
        console.warn(`measureRoundTrip: run ${attempts} was scheduled too late; repeating it`);
        continue;
      }
      const r = analyzeRun(win, sweep, { preFrames: pre, maxLag, guard });
      if (r.ok) accepted.push(r);
      else rejected.push(/** @type {string} */ (r.reason));
    }
  } finally {
    recorder.dispose();
    if (stretch) {
      stretch.node.schedule({ active: false });
      try { stretch.node.disconnect(output); } catch { /* not connected */ }
    }
  }
  const need = Math.ceil(runs / 2);
  if (accepted.length < need) {
    throw new LoopbackError(
      `No clear loopback signal: ${accepted.length} of ${runs} sweeps came back clearly (check the cable or microphone, the channel and the volume).`,
      { accepted: accepted.length, rejected },
    );
  }
  const summary = summarizeRuns(accepted, sr);
  if (summary.jitterMs > MEASURE.jitterWarnMs) {
    console.warn(`measureRoundTrip: the round trip varies by ${summary.jitterMs.toFixed(2)} ms between sweeps (above ${MEASURE.jitterWarnMs} ms)`);
  }
  return {
    ...summary,
    via,
    lags: accepted.map((r) => r.lag),
    psrs: accepted.map((r) => r.psr),
    attempts,
    rejected,
    sampleRate: sr,
    renderQuantumSize: /** @type {any} */ (ctx).renderQuantumSize ?? 128,
    baseLatency: ctx.baseLatency ?? 0,
    outputLatency: ctx.outputLatency ?? 0,
  };
}

/**
 * The uncalibrated estimate [IN §9 option 4]: RTT ≈ baseLatency + outputLatency + the input track's
 * reported latency. Accuracy unverified; stored with `method: 'estimate'`.
 * @param {{ baseLatency?: number, outputLatency?: number, inputLatencyMs?: number|null }} o seconds, seconds, ms
 * @returns {number} seconds
 */
export function estimateRoundTripS({ baseLatency = 0, outputLatency = 0, inputLatencyMs = 0 }) {
  const parts = [baseLatency, outputLatency, (inputLatencyMs ?? 0) / 1000];
  return parts.reduce((s, v) => s + (Number.isFinite(v) && v > 0 ? v : 0), 0);
}

// =============================================================================================
// Calibration records and the store
// =============================================================================================

/**
 * The storage key of a calibration: input label + output sink + render quantum size [IN §9 step 7].
 * Equal inputs give equal keys; `sinkId` '' (the default output) is written `default`, and a
 * renderSize of 'default' (or missing) is the 128-frame quantum Chrome renders by default.
 * @param {{ inputLabel?: string, sinkId?: string, renderSize?: number|string }} o
 * @returns {string}
 */
export function calibrationKey({ inputLabel = '', sinkId = '', renderSize = 'default' } = {}) {
  const label = String(inputLabel ?? '').trim();
  const sink = String(sinkId ?? '').trim() || 'default';
  let rs = renderSize;
  if (rs === undefined || rs === null || rs === '' || rs === 'default') rs = 128;
  else if (typeof rs === 'string' && /^\d+$/.test(rs.trim())) rs = Number(rs);
  return JSON.stringify([label, sink, rs]);
}

/**
 * The key of a stored calibration (from its own fields).
 * @param {Pick<Calibration, 'inputLabel'|'sinkId'|'renderQuantumSize'>} cal
 */
export function keyOf(cal) {
  return calibrationKey({ inputLabel: cal.inputLabel, sinkId: cal.sinkId, renderSize: cal.renderQuantumSize });
}

/** @param {StorageLike|null|undefined} storage @returns {Record<string, unknown>} */
function readAll(storage) {
  if (!storage) return {};
  try {
    const raw = storage.getItem(LS.latency);
    const o = raw ? JSON.parse(raw) : {};
    return o && typeof o === 'object' && !Array.isArray(o) ? o : {};
  } catch (err) {
    console.warn('calibration: stored calibrations unreadable, ignoring them', err);
    return {};
  }
}

/**
 * @param {StorageLike|null|undefined} storage
 * @param {Record<string, unknown>} all
 */
function writeAll(storage, all) {
  if (!storage) throw new Error('calibration: no storage available');
  storage.setItem(LS.latency, JSON.stringify(all));
}

/** @param {Calibration} cal */
function assertValid(cal) {
  const problems = validateCalibration(cal);
  if (problems.length) throw new TypeError(`invalid calibration: ${problems.join('; ')}`);
}

/**
 * Every valid stored calibration by key.
 * @param {{ storage?: StorageLike|null }} [o]
 * @returns {Record<string, Calibration>}
 */
export function loadAllCalibrations({ storage = globalThis.localStorage ?? null } = {}) {
  /** @type {Record<string, Calibration>} */
  const out = {};
  for (const [k, v] of Object.entries(readAll(storage))) {
    if (validateCalibration(v).length === 0) out[k] = /** @type {Calibration} */ (v);
  }
  return out;
}

/**
 * Store `cal` under its key (computed from its inputLabel, sinkId and renderQuantumSize) and return
 * the key. Throws a TypeError for an invalid calibration. Other keys are left alone.
 * @param {Calibration} cal
 * @param {{ storage?: StorageLike|null }} [o]
 * @returns {string}
 */
export function saveCalibration(cal, { storage = globalThis.localStorage ?? null } = {}) {
  assertValid(cal);
  const key = keyOf(cal);
  const all = readAll(storage);
  all[key] = cal;
  writeAll(storage, all);
  return key;
}

/**
 * The calibration stored under `key`, or null (none, or invalid).
 * @param {string} key
 * @param {{ storage?: StorageLike|null }} [o]
 * @returns {Calibration|null}
 */
export function loadCalibration(key, { storage = globalThis.localStorage ?? null } = {}) {
  const v = readAll(storage)[key];
  if (v === undefined) return null;
  return validateCalibration(v).length === 0 ? /** @type {Calibration} */ (v) : null;
}

/**
 * Merge `partial` into the calibration stored under `key` and store it again (every other field is
 * kept). Returns the updated calibration, or null when nothing is stored under `key`. Throws a
 * TypeError when the result is invalid (nothing is written then). The key fields (inputLabel,
 * sinkId, renderQuantumSize) cannot move a record to another key.
 * @param {string} key
 * @param {Partial<Calibration>} partial
 * @param {{ storage?: StorageLike|null }} [o]
 * @returns {Calibration|null}
 */
export function updateCalibration(key, partial, { storage = globalThis.localStorage ?? null } = {}) {
  const all = readAll(storage);
  const prev = all[key];
  if (prev === undefined || validateCalibration(prev).length) return null;
  const next = { .../** @type {Calibration} */ (prev), ...partial };
  assertValid(next);
  if (keyOf(next) !== key) throw new TypeError('updateCalibration: inputLabel, sinkId and renderQuantumSize identify the record and cannot change');
  all[key] = next;
  writeAll(storage, all);
  return next;
}

/**
 * Build the Calibration for a new measurement. Fields that other steps own are carried over from
 * `prev` (the record under the same key): the learned `biasMs` (§10.1 step 4: a new measurement
 * keeps it), the bleed estimate (`bleedG`, `noiseFloorDb`), the other instruments' `parts` (only
 * when `prev` has them), and `engineOffsetMs` when this measurement did not include one.
 * @param {{ method: Calibration['method'], rttFrames: number, sampleRate: number, jitterMs?: number,
 *           polarity?: 1|-1, psr?: number, runs?: number, renderQuantumSize?: number, baseLatency?: number,
 *           outputLatency?: number, engineOffsetMs?: number, loopChannel?: 0|1|null, headphones?: boolean,
 *           inputLabel?: string, sinkId?: string, date?: string }} m
 * @param {Calibration|null} [prev]
 * @returns {Calibration}
 */
export function makeCalibration(m, prev = null) {
  const finite = (/** @type {number|undefined} */ v, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
  /** @type {Calibration} */
  const cal = {
    rttFrames: m.rttFrames,
    rttMs: (m.rttFrames / m.sampleRate) * 1000,
    jitterMs: finite(m.jitterMs),
    polarity: m.polarity === -1 ? -1 : 1,
    // A digital loopback can have no sidelobe at all (PSR ∞); JSON and the schema need a finite number.
    psr: Math.min(finite(m.psr, 1e9), 1e9),
    runs: m.runs ?? 0,
    sampleRate: m.sampleRate,
    renderQuantumSize: m.renderQuantumSize ?? 128,
    baseLatency: Math.max(0, finite(m.baseLatency)),
    outputLatency: Math.max(0, finite(m.outputLatency)),
    engineOffsetMs: m.engineOffsetMs ?? prev?.engineOffsetMs ?? 0,
    bleedG: prev?.bleedG ?? null,
    noiseFloorDb: prev?.noiseFloorDb ?? null,
    headphones: m.headphones ?? prev?.headphones ?? false,
    biasMs: prev?.biasMs ?? 0,
    loopChannel: m.loopChannel ?? null,
    inputLabel: m.inputLabel ?? '',
    sinkId: m.sinkId ?? '',
    date: m.date ?? new Date().toISOString(),
    method: m.method,
    // The other instruments' bleed and bias are kept like guitar's; a record without parts gains no key.
    ...(prev?.parts ? { parts: prev.parts } : {}),
  };
  return cal;
}

// =============================================================================================
// Per-instrument bleed and bias (instruments round D33)
// =============================================================================================

/**
 * The instrument a calibration slot belongs to: undefined or null is guitar (the top-level fields), 'piano' is
 * keys; anything else that is not an instrument throws, so a typo can never write a slot the schema rejects.
 * @param {unknown} instrument
 * @returns {Instrument}
 */
function slotOf(instrument) {
  if (instrument === undefined || instrument === null) return 'guitar';
  const id = normalizeInstrument(instrument);
  if (!id) throw new RangeError(`not an instrument: ${String(instrument)}`);
  return id;
}

/**
 * The bleed, noise floor and learned bias that apply to `instrument` on input `channel`. Guitar reads the
 * top-level fields, measured on any channel as before this round. Every other instrument reads
 * `cal.parts[instrument]` ({null, null, 0} when it has none); its bleed and noise floor are null when the slot
 * records a channel other than `channel`. The bias never depends on the channel.
 * @param {Calibration|null|undefined} cal
 * @param {Instrument|'piano'|null} [instrument] null is guitar, 'piano' keys (any other value throws)
 * @param {0|1|'sum'|null} [channel] the Follow input channel (`store.input.channel`)
 * @returns {{ bleedG: number[]|null, noiseFloorDb: number|null, biasMs: number }}
 */
export function partCalibration(cal, instrument = 'guitar', channel = null) {
  const id = slotOf(instrument);
  /** @type {any} */
  const src = id === 'guitar' ? cal : (cal?.parts && Object.hasOwn(cal.parts, id) ? cal.parts[id] : null);
  if (!src) return { bleedG: null, noiseFloorDb: null, biasMs: 0 };
  const here = id === 'guitar' || src.channel === null || src.channel === undefined || src.channel === channel;
  return {
    bleedG: here && Array.isArray(src.bleedG) ? src.bleedG : null,
    noiseFloorDb: here && typeof src.noiseFloorDb === 'number' ? src.noiseFloorDb : null,
    biasMs: Number(src.biasMs) || 0,
  };
}

/**
 * The `updateCalibration` patch that stores `patch` ({bleedG, noiseFloorDb, channel, biasMs}, any subset) for
 * `instrument`. Guitar: the patch itself, minus `channel` (guitar's bleed applies on any channel and the record
 * keeps exactly today's fields). Any other instrument: a `parts` object with every other instrument's slot kept
 * and this one complete (the schema needs all four fields), the fields not in `patch` kept from the old slot.
 * Does not modify `cal`.
 * @param {Calibration|null|undefined} cal the record the patch goes into (its other parts are carried over)
 * @param {Instrument|'piano'|null|undefined} instrument null or undefined is guitar, 'piano' keys (any other
 *   value throws)
 * @param {Partial<PartCalibration>} patch
 * @returns {Partial<Calibration>}
 */
export function partPatch(cal, instrument, patch) {
  const id = slotOf(instrument);
  if (id === 'guitar') {
    const top = { ...patch };
    delete top.channel;
    return top;
  }
  const old = cal?.parts && Object.hasOwn(cal.parts, id) ? cal.parts[/** @type {'bass'} */ (id)] : null;
  /** @type {PartCalibration} */
  const slot = { bleedG: null, noiseFloorDb: null, channel: null, biasMs: 0, ...old, ...patch };
  return { parts: { ...cal?.parts, [id]: slot } };
}

/**
 * `fol/configure` arguments (§8.6) for the player's instrument: the round trip, then the bleed and noise floor
 * that apply to `instrument` on `channel` (partCalibration). With headphones there is no speaker bleed to
 * subtract and no adaptation. For guitar this is exactly the arguments Follow mode sent before this round.
 * @param {Calibration|null|undefined} cal
 * @param {boolean} headphones settings.headphones
 * @param {{ instrument?: Instrument|'piano'|null, channel?: 0|1|'sum'|null }} [o] the instrument as for partCalibration
 * @returns {{ rtFrames: number, bleedG: number[]|null, noiseFloorDb: number|null, adaptBleed: boolean, coarse: 'lost-only' }}
 */
export function followConfigureArgs(cal, headphones, { instrument = 'guitar', channel = null } = {}) {
  const p = partCalibration(cal, instrument, channel);
  return {
    rtFrames: Math.max(0, Number(cal?.rttFrames) || 0),
    bleedG: headphones ? null : p.bleedG,
    noiseFloorDb: p.noiseFloorDb,
    adaptBleed: !headphones,
    coarse: 'lost-only',
  };
}
