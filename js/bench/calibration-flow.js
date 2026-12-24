// Latency calibration flow and the bench's latency card (ARCHITECTURE.md §10.1, §2.14, §11.2).
//
// install(ctx) registers `ctx.services.calibration`:
//   measure({method, channel})  loopback round trip on the chosen loopback channel (input 2 for a cable,
//                               the mic channel for the acoustic method), through the same device and
//                               MediaStream as following (`ctx.services.input.openChain(ac, {channel})`),
//                               then the engine offset (the same sweep through a Signalsmith node);
//   measureEngineOffset()       the engine offset alone, against the stored round trip;
//   estimateBleed({seconds})    plays the open song's backing (your part's stem muted) and asks the follower
//                               worker for the bleed gain (`fol/estimate-bleed`) [GF §3.1], stored for your
//                               instrument (guitar: the top-level fields; any other: `parts[instrument]` with the
//                               Follow input channel, D33);
//   useEstimate()               the uncalibrated estimate (baseLatency + outputLatency + input latency);
//   saveBias(ms, instrument)    the follow controller's learned bias for the current key and the instrument (§8.5);
//   cancel()                    aborts the running job (leaving the Session Musician tab calls it); true when one ran;
//   current, key, busy, last, getOutput(), refresh().
// It writes `store.calibration` (the Calibration for the current input label + output + render size, or
// null) and emits EV.CALIBRATION whenever that changes.
// Fix round 4 (T4): the output in the key is the one the AudioContext really plays to (`ac.sinkId`, once the context
// exists; the Settings value only before that, or when the saved device was not available and the context fell back
// to the default output), and every new measurement records the output's name as `outputLabel` (additive field), so
// follow mode can tell when "System default" has become another device (`currentOutputLabel()`,
// follow-service's `outputMismatch`).
//
// mount(ctx) binds `#latency-card` (Web Awesome controls): Allow input, the device and loopback-channel wa-selects
// (through `ctx.services.input`), method, Measure, the readouts, the Follow me card's `#headphones` ↔ settings.headphones
// (the single source the mixer and follow mode read), the `#latency-offset` wa-number-input ↔ settings.feelOffsetMs,
// the bleed test, "use the estimate" and `#calibration-status`.
//
// Browser only; nothing runs at import time.

import { EV, emit, on } from '../contracts/events.js';
import { OP } from '../contracts/messages.js';
import {
  calibrationKey, keyOf, loadCalibration, saveCalibration, updateCalibration, makeCalibration,
  measureRoundTrip, estimateRoundTripS, LoopbackError, partCalibration, partPatch,
} from '../audio/calibrate.js';
import { INSTRUMENT_LABELS, PART_NOUNS, normalizeInstrument } from '../contracts/instruments.js';
import { SEPARATION_MODEL_IDS } from '../contracts/models.js';
import { STEM_LABELS, instrumentStem } from '../contracts/stems.js';
import { peekSharedContext } from '../audio/context.js';
import { createCapture } from '../follow/capture.js';
import { getWorker } from '../util/worker-pool.js';
import { inputOptions } from '../audio/input-service.js';
import { readControl, setInnerAria, setOptions, setText } from '../ui/wa.js';

/** @typedef {import('../contracts/types.js').Calibration} Calibration */
/** @typedef {import('../contracts/types.js').AppContext} AppContext */
/** @typedef {import('../contracts/types.js').Instrument} Instrument */
/** @typedef {import('../contracts/types.js').StemName} StemName */
/** @typedef {import('../audio/calibrate.js').RoundTrip} RoundTrip */

/** Seconds of backing the bleed test listens to [GF §3.1]. */
export const BLEED_SECONDS = 5;

/**
 * What the bleed test asks of the player while the backing plays: the guitar text is the one the bench page pins
 * (latency-offline.html); a singer stays quiet, a drummer does not play.
 * @type {Readonly<Record<Instrument, string>>}
 */
const BLEED_ASK = Object.freeze({
  guitar: 'Mute your guitar',
  bass: 'Mute your bass',
  keys: 'Don’t play your keys',
  vocals: 'Stay quiet',
  drums: 'Don’t play',
});

/**
 * The status line while the bleed test plays the backing.
 * @param {unknown} instrument an Instrument; 'piano' is keys, anything else guitar
 * @param {number} seconds
 */
export function bleedPrompt(instrument, seconds) {
  return `${BLEED_ASK[normalizeInstrument(instrument) ?? 'guitar']}: playing the backing for ${seconds} s…`;
}

/**
 * The player's instrument for the calibration: the one the open song was opened with (its stem is the one the
 * bleed test mutes), else the setting, else guitar.
 * @param {AppContext} ctx
 * @returns {Instrument}
 */
function instrumentOf(ctx) {
  const s = /** @type {any} */ (ctx.services)?.session;
  return normalizeInstrument(s?.instrument) ?? normalizeInstrument(settingOf(ctx, 'instrument')) ?? 'guitar';
}

/**
 * The stems `instrument` can be on: its stem on the open song's separation model (`store.song.modelId`), or on
 * any separation model when no song is published (a page that drives the engine directly, as
 * latency-offline.html does), so guitar and keys may also be a 4-stem model's Other.
 * @param {AppContext} ctx
 * @param {Instrument} instrument
 * @returns {StemName[]}
 */
function partStems(ctx, instrument) {
  const modelId = ctx.store?.get('song')?.modelId;
  const models = SEPARATION_MODEL_IDS.includes(modelId) ? [modelId] : SEPARATION_MODEL_IDS;
  return models.map((m) => instrumentStem(m, instrument));
}

/**
 * @typedef {object} CalibrationService
 * @property {(o?: { method?: 'cable'|'acoustic', channel?: 0|1, runs?: number, engineOffset?: boolean,
 *            signal?: AbortSignal, onProgress?: (p: { via: string, run: number, runs: number }) => void }) => Promise<Calibration>} measure
 * @property {(o?: { runs?: number, signal?: AbortSignal, onProgress?: (p: object) => void }) => Promise<Calibration>} measureEngineOffset
 * @property {(o?: { seconds?: number, signal?: AbortSignal, instrument?: Instrument }) => Promise<Calibration>} estimateBleed
 *   stores the bleed for `instrument` (default: the open song's instrument, else the setting); refuses an
 *   instrument whose stem is not the one the open song mutes
 * @property {() => Promise<Calibration>} useEstimate
 * @property {(ms: number, instrument?: Instrument) => Calibration|null} saveBias the learned bias for `instrument`
 *   (default guitar: the top-level biasMs)
 * @property {(partial: Partial<Calibration>) => Calibration|null} updateCurrent merge fields into the current
 *   key's calibration (null when there is none)
 * @property {Calibration|null} current the calibration for the current input/output/render size
 * @property {string} key the current calibration key
 * @property {string|null} busy the running job ('measure' | 'engine-offset' | 'bleed' | 'estimate') or null
 * @property {{ buffer: RoundTrip|null, stretch: RoundTrip|null, stretchError: string|null } | null} last
 *   details of the last loopback measurement
 * @property {() => Promise<AudioNode>} getOutput the node every calibration stimulus passes through on
 *   its way to `destination` (a test loopback taps it)
 * @property {() => Calibration|null} refresh re-read the current key and publish
 * @property {() => Promise<string>} currentOutputLabel the name of the output in use ('' when the browser does not
 *   tell; fix round 4)
 * @property {() => boolean} cancel abort the running job (it rejects with an AbortError and stores nothing); true when
 *   a job was running
 */

/**
 * Register `ctx.services.calibration`.
 * @param {AppContext} ctx
 */
export function install(ctx) {
  ctx.services.calibration = createCalibrationService(ctx);
}

/**
 * Bind the latency card (un-hides `#latency-card`).
 * @param {AppContext} ctx
 * @param {Document} [doc] the page (unit tests pass a stand-in)
 */
export function mount(ctx, doc = globalThis.document) {
  const svc = /** @type {CalibrationService|undefined} */ (ctx.services.calibration);
  if (svc) bindLatencyCard(ctx, svc, doc);
}

/** @param {number} ms @param {AbortSignal} [signal] */
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    }, { once: true });
  });
}

/**
 * Wait until the context clock reaches `t` (polled every 20 ms).
 * @param {BaseAudioContext} ac @param {number} t @param {AbortSignal} [signal]
 */
async function sleepUntil(ac, t, signal) {
  const deadline = performance.now() + Math.max(0, t - ac.currentTime) * 1000 + 5000;
  while (ac.currentTime < t) {
    if (performance.now() > deadline) throw new Error('The AudioContext clock is not advancing');
    await sleep(20, signal);
  }
}

/**
 * Create the calibration service (install() uses this).
 * @param {AppContext} ctx
 * @param {{ storage?: { getItem(k: string): string|null, setItem(k: string, v: string): void } | null,
 *           getWorker?: (name: string) => any, createCapture?: typeof createCapture }} [o] the follower worker and
 *   the capture are replaceable for tests (the bleed test runs in Node on fakes), as in follow-service
 * @returns {CalibrationService}
 */
export function createCalibrationService(ctx, { storage = globalThis.localStorage ?? null, ...deps } = {}) {
  const opts = { storage };
  const capture = deps.createCapture ?? createCapture;
  const followerWorker = () => (deps.getWorker ?? getWorker)('follower');
  /** @type {AudioContext|null} */
  let ac = null;
  /** @type {WeakMap<BaseAudioContext, GainNode>} */
  const outputs = new WeakMap();
  /** The output the calibration is keyed by: the chosen sink ('' = default output). */
  let sinkId = String(settingOf(ctx, 'sinkId') ?? '');
  /** @type {string|null} */
  let busy = null;
  /** @type {Calibration|null} */
  let current = null;
  let currentJson = 'null';
  let key = '';
  /** @type {CalibrationService['last']} */
  let last = null;
  /** Aborts the running job; one per job, so a cancel never reaches the next one. @type {AbortController|null} */
  let jobAbort = null;

  function inputLabel() {
    return String(ctx.store?.get('input')?.label ?? '');
  }

  /** The render quantum of the context in use (the app's shared one once it exists), else the setting. */
  function renderSize() {
    const a = /** @type {any} */ (ac ?? peekSharedContext());
    return a?.renderQuantumSize ?? settingOf(ctx, 'renderSize') ?? 'default';
  }

  function headphones() {
    return settingOf(ctx, 'headphones') === true;
  }

  /** The output the context plays to ('' = the default output): the context's own sinkId once it exists. */
  function outputSinkId() {
    const a = /** @type {any} */ (ac ?? peekSharedContext());
    return typeof a?.sinkId === 'string' ? a.sinkId : sinkId;
  }

  function currentKey() {
    return calibrationKey({ inputLabel: inputLabel(), sinkId: outputSinkId(), renderSize: renderSize() });
  }

  /**
   * The name of the output in use (fix round 4): the `audiooutput` entry of the context's sinkId, or the browser's
   * "default" entry (Chrome names it "Default - <device>") for the default output. Labels need input permission;
   * '' when unknown.
   */
  async function currentOutputLabel() {
    const md = globalThis.navigator?.mediaDevices;
    if (!md?.enumerateDevices) return '';
    try {
      const want = outputSinkId() || 'default';
      const outs = (await md.enumerateDevices()).filter((d) => d.kind === 'audiooutput');
      const dev = outs.find((d) => d.deviceId === want);
      return String(dev?.label ?? '').trim();
    } catch (e) {
      console.debug('calibration: could not list the outputs', e);
      return '';
    }
  }

  /** A new record with the output's name (fix round 4). @param {Calibration} cal */
  async function withOutputLabel(cal) {
    return /** @type {Calibration} */ ({ ...cal, outputLabel: await currentOutputLabel() });
  }

  /** Re-key, re-read and publish when the calibration for the current key changed. */
  function refresh() {
    key = currentKey();
    const cal = loadCalibration(key, opts);
    const json = JSON.stringify(cal);
    if (json !== currentJson) {
      current = cal;
      currentJson = json;
      ctx.store?.set('calibration', cal);
      if (ctx.bus) emit(ctx.bus, EV.CALIBRATION, { calibration: cal });
    }
    return current;
  }

  /**
   * Mark `job` as running. Returns the signal the job must honour: cancel() aborts it, and so does the caller's own
   * signal when one is given.
   * @param {string} job
   * @param {AbortSignal} [signal]
   * @returns {AbortSignal}
   */
  function claim(job, signal) {
    if (busy) throw new Error(`A calibration step is already running (${busy})`);
    busy = job;
    jobAbort = new AbortController();
    return signal ? AbortSignal.any([signal, jobAbort.signal]) : jobAbort.signal;
  }

  function release() {
    busy = null;
    jobAbort = null;
  }

  /** Abort the running job (leaving the tab, E.3 step 4). Its own `finally` releases the input, the capture and the mix. */
  function cancel() {
    if (!busy || !jobAbort) return false;
    jobAbort.abort(new DOMException('Calibration cancelled', 'AbortError'));
    return true;
  }

  function needInput() {
    const input = ctx.services?.input;
    if (!input) throw new Error('Audio input is not available in this build');
    return input;
  }

  async function audio() {
    const a = /** @type {AudioContext} */ (await ctx.getAudioContext());
    if (a.state === 'suspended') await a.resume();
    if (ac !== a) {
      ac = a;
      refresh(); // the render size is now the context's
    }
    return a;
  }

  /** @param {BaseAudioContext} a */
  function outputFor(a) {
    let g = outputs.get(a);
    if (!g) {
      g = new GainNode(a, { gain: 1 });
      g.connect(a.destination);
      outputs.set(a, g);
    }
    return g;
  }

  /**
   * The loopback round trip, then (by default) the engine offset.
   * @type {CalibrationService['measure']}
   */
  async function measure({ method = 'cable', channel = 1, runs, engineOffset = true, signal, onProgress } = {}) {
    if (method !== 'cable' && method !== 'acoustic') throw new TypeError(`calibration.measure: method must be 'cable' or 'acoustic', got ${String(method)}`);
    if (channel !== 0 && channel !== 1) throw new TypeError(`calibration.measure: channel must be 0 or 1, got ${String(channel)}`);
    const sig = claim('measure', signal);
    try {
      const input = needInput();
      const a = await audio();
      const out = outputFor(a);
      sig.throwIfAborted();
      const chain = await input.openChain(a, { channel });
      /** @type {RoundTrip} */
      let rt;
      /** @type {RoundTrip|null} */
      let rs = null;
      /** @type {string|null} */
      let stretchError = null;
      try {
        sig.throwIfAborted();
        rt = await measureRoundTrip(a, chain.mono, { runs, via: 'buffer', output: out, signal: sig, onProgress });
        if (engineOffset) {
          try {
            rs = await measureRoundTrip(a, chain.mono, { runs, via: 'stretch', output: out, signal: sig, onProgress });
          } catch (err) {
            if (sig.aborted) throw err;
            stretchError = err instanceof Error ? err.message : String(err);
            console.warn('calibration: the engine-offset measurement failed; keeping the previous offset', err);
          }
        }
      } finally {
        chain.close();
      }
      sig.throwIfAborted();
      last = { buffer: rt, stretch: rs, stretchError };
      const label = inputLabel();
      const sinkOut = outputSinkId();
      const prev = loadCalibration(calibrationKey({ inputLabel: label, sinkId: sinkOut, renderSize: rt.renderQuantumSize }), opts);
      const cal = await withOutputLabel(makeCalibration({
        ...rt,
        method,
        loopChannel: channel,
        engineOffsetMs: rs ? ((rs.rttFrames - rt.rttFrames) / rt.sampleRate) * 1000 : undefined,
        headphones: headphones(),
        inputLabel: label,
        sinkId: sinkOut,
      }, prev));
      sig.throwIfAborted(); // a cancel while the output's name was read: store nothing
      saveCalibration(cal, opts);
      refresh();
      return cal;
    } finally {
      release();
    }
  }

  /**
   * The engine offset alone [GF §8]: the sweep through a Signalsmith node at rate 1, against the
   * stored loopback round trip (same key, same loopback channel).
   * @type {CalibrationService['measureEngineOffset']}
   */
  async function measureEngineOffset({ runs, signal, onProgress } = {}) {
    const cal = refresh();
    if (!cal || cal.method === 'estimate' || cal.loopChannel === null) {
      throw new Error('Measure the round trip with a loopback first: the engine offset is measured against it.');
    }
    const sig = claim('engine-offset', signal);
    try {
      const input = needInput();
      const a = await audio();
      sig.throwIfAborted();
      const chain = await input.openChain(a, { channel: cal.loopChannel });
      /** @type {RoundTrip} */
      let rs;
      try {
        sig.throwIfAborted();
        rs = await measureRoundTrip(a, chain.mono, { runs, via: 'stretch', output: outputFor(a), signal: sig, onProgress });
      } finally {
        chain.close();
      }
      sig.throwIfAborted();
      last = { buffer: null, stretch: rs, stretchError: null };
      const next = updateCalibration(keyOf(cal), { engineOffsetMs: ((rs.rttFrames - cal.rttFrames) / rs.sampleRate) * 1000 }, opts);
      refresh();
      return /** @type {Calibration} */ (next);
    } finally {
      release();
    }
  }

  /**
   * The speaker-bleed gain [GF §3.1]: play the open song's backing (the instrument stem muted) and let
   * the follower worker estimate G[b] over `seconds` of capture on the Follow input. It is stored for the
   * player's instrument (D33): guitar's in the top-level fields as before, any other's in its `parts` slot
   * together with the Follow input channel it was measured on. The muted stem is always the open song's
   * instrument stem (`engine.mixer.instrumentStem`), so an `instrument` whose stem is another one (a caller's,
   * or the session's while a reopen for another part has already swapped the engine's stem) is refused before
   * anything plays: its bleed would be measured with the wrong part playing and stored in the wrong slot.
   * @type {CalibrationService['estimateBleed']}
   */
  async function estimateBleed({ seconds = BLEED_SECONDS, signal, instrument = instrumentOf(ctx) } = {}) {
    const id = normalizeInstrument(instrument);
    if (!id) throw new TypeError(`calibration.estimateBleed: not an instrument: ${String(instrument)}`);
    const cal = refresh();
    if (!cal) throw new Error('Measure the round trip first: the bleed test needs it.');
    // §10.1 step 2: the bleed test runs only when "I use headphones" is off (the card's button enforces
    // this too; programmatic callers such as R3 and B2 get the same rule here).
    if (headphones()) throw new Error('The bleed test is for speakers: switch off “I use headphones” on Play first.');
    if (ctx.store?.get('follow')?.enabled) throw new Error('Switch follow mode off first: the bleed test uses the follower’s capture.');
    const engine = /** @type {any} */ (ctx.services?.session)?.engine;
    if (!engine?.song) throw new Error('Open a song first: the bleed test plays its backing.');
    const inst = engine.mixer?.instrumentStem ?? null;
    if (!partStems(ctx, id).includes(inst)) {
      const muted = inst ? `the ${STEM_LABELS[/** @type {StemName} */ (inst)] ?? inst} stem` : 'no stem';
      throw new Error(`The open song mutes ${muted}, not your ${PART_NOUNS[id]} part: the bleed test needs your own part muted.`);
    }
    const sig = claim('bleed', signal);
    /** @type {import('../follow/capture.js').Capture|null} */
    let cap = null;
    /** @type {{ mute: boolean, solo: boolean, volDb: number } | null} */
    let restoreMix = null;
    let started = false;
    let chain = null;
    try {
      const input = needInput();
      const a = await audio();
      if (engine.context && engine.context !== a) throw new Error('The song plays on another AudioContext');
      sig.throwIfAborted();
      chain = await input.openChain(a); // the Follow channel: the instrument input
      sig.throwIfAborted();
      cap = await capture(a, { instrument: chain.mono, backingTap: engine.backingTap });
      const worker = followerWorker();
      await worker.call(OP.FOL_INIT, { ring: cap.ring, sampleRate: a.sampleRate });
      sig.throwIfAborted();
      cap.start();
      if (inst && engine.mixer.getStem(inst).mute === false) {
        restoreMix = engine.mixer.getStem(inst);
        engine.setStem(inst, { mute: true });
      }
      let tStart = a.currentTime;
      if (engine.state !== 'playing' && engine.state !== 'count-in') {
        const run = await engine.play({ countIn: false });
        started = run !== null;
        if (run) tStart = run.tStart;
        else if (engine.state !== 'playing' && engine.state !== 'count-in') {
          throw new DOMException('The bleed test was cancelled: playback stopped before it started', 'AbortError');
        }
      }
      // Listen once the backing has made the round trip to the input.
      await sleepUntil(a, tStart + cal.rttFrames / cal.sampleRate + 0.1, sig);
      const res = await worker.call(OP.FOL_ESTIMATE_BLEED, { seconds, rtFrames: cal.rttFrames }, { signal: sig });
      sig.throwIfAborted(); // an answer that crossed a cancel is dropped
      // The parts of the record as stored now (not as at the start), so nothing written meanwhile is lost.
      const stored = loadCalibration(keyOf(cal), opts) ?? cal;
      const channel = ctx.store?.get('input')?.channel ?? null;
      const next = updateCalibration(keyOf(cal), partPatch(stored, instrument, { bleedG: res.bleedG, noiseFloorDb: res.noiseFloorDb, channel }), opts);
      refresh();
      return /** @type {Calibration} */ (next);
    } finally {
      if (started) engine.pause();
      if (restoreMix) engine.setStem(inst, { mute: restoreMix.mute });
      cap?.dispose();
      chain?.close();
      release();
    }
  }

  /**
   * The uncalibrated estimate [IN §9 option 4]: baseLatency + outputLatency + the input track's latency.
   * @type {CalibrationService['useEstimate']}
   */
  async function useEstimate() {
    const sig = claim('estimate');
    try {
      const a = await audio();
      // outputLatency reads 0 until audio has flowed for a moment.
      if (a.currentTime < 1) await sleepUntil(a, 1, sig);
      /** @type {number|null} */
      let inputLatencyMs = null;
      const st = ctx.store?.get('input');
      const input = ctx.services?.input;
      if (input && st?.granted && !st.test) {
        const chain = await input.openChain(a);
        try {
          await sleep(300, sig);
          const track = chain.stream?.getAudioTracks()[0];
          const lat = /** @type {any} */ (track)?.stats?.latency;
          if (typeof lat === 'number' && Number.isFinite(lat)) inputLatencyMs = lat;
        } catch { /* stats unavailable: leave the input part out */ } finally {
          chain.close();
        }
      }
      const rttS = estimateRoundTripS({ baseLatency: a.baseLatency, outputLatency: a.outputLatency, inputLatencyMs });
      const label = inputLabel();
      const sinkOut = outputSinkId();
      const rq = /** @type {any} */ (a).renderQuantumSize ?? 128;
      const prev = loadCalibration(calibrationKey({ inputLabel: label, sinkId: sinkOut, renderSize: rq }), opts);
      const cal = await withOutputLabel(makeCalibration({
        method: 'estimate',
        rttFrames: rttS * a.sampleRate,
        sampleRate: a.sampleRate,
        jitterMs: 0,
        psr: 0,
        runs: 0,
        renderQuantumSize: rq,
        baseLatency: a.baseLatency,
        outputLatency: a.outputLatency,
        loopChannel: null,
        headphones: headphones(),
        inputLabel: label,
        sinkId: sinkOut,
      }, prev));
      sig.throwIfAborted();
      saveCalibration(cal, opts);
      refresh();
      return cal;
    } finally {
      release();
    }
  }

  /**
   * Store the controller's learned bias for the current key (§10.1 step 4) and the instrument it was learned
   * with (D33): guitar's is the top-level biasMs, any other instrument's lives in its `parts` slot. Null when
   * the current input/output has no calibration yet.
   * @param {number} ms
   * @param {Instrument} [instrument]
   */
  function saveBias(ms, instrument = 'guitar') {
    if (typeof ms !== 'number' || !Number.isFinite(ms)) throw new TypeError(`calibration.saveBias: expected a finite number of ms, got ${String(ms)}`);
    return updateCurrent(partPatch(loadCalibration(currentKey(), opts), instrument, { biasMs: ms }));
  }

  /**
   * Merge `partial` into the current key's calibration (null when there is none).
   * @param {Partial<Calibration>} partial
   */
  function updateCurrent(partial) {
    const next = updateCalibration(currentKey(), partial, opts);
    refresh();
    return next;
  }

  // Re-key when the input, the output or the render size changes.
  ctx.store?.subscribe('input', () => refresh());
  if (ctx.bus) {
    on(ctx.bus, EV.SINK_CHANGED, (/** @type {any} */ detail) => {
      sinkId = String(detail?.sinkId ?? '');
      refresh();
    });
  }
  ctx.settings?.subscribe?.('sinkId', (/** @type {string} */ v) => {
    sinkId = String(v ?? '');
    refresh();
  });
  refresh();

  return {
    measure,
    measureEngineOffset,
    estimateBleed,
    useEstimate,
    saveBias,
    updateCurrent,
    cancel,
    get current() { return current; },
    get key() { return key; },
    get busy() { return busy; },
    get last() { return last; },
    async getOutput() { return outputFor(await audio()); },
    refresh,
    currentOutputLabel,
  };
}

/**
 * @param {AppContext} ctx
 * @param {string} name
 */
function settingOf(ctx, name) {
  try {
    return /** @type {any} */ (ctx.settings)?.get(name);
  } catch {
    return undefined;
  }
}

// =============================================================================================
// The latency card
// =============================================================================================

/** A millisecond value for the UI, with a real minus sign. @param {number} ms @param {number} [d] */
function fmtMs(ms, d = 2) {
  const s = Math.abs(ms).toFixed(d);
  return `${ms < 0 && Number(s) !== 0 ? '−' : ''}${s} ms`;
}

/** @param {Calibration} cal */
function methodText(cal) {
  if (cal.method === 'estimate') return 'the browser’s estimate (uncalibrated)';
  const ch = cal.loopChannel === null ? '' : ` on input ${cal.loopChannel + 1}`;
  return cal.method === 'cable' ? `a cable loopback${ch}` : `a microphone${ch}`;
}

/** " on input 2" for an input channel ('' when unknown). @param {0|1|'sum'|null|undefined} channel */
function onInput(channel) {
  if (channel === 'sum') return ' on both inputs';
  return channel === 0 || channel === 1 ? ` on input ${channel + 1}` : '';
}

/**
 * The status line under the card. Guitar's bias and bleed are the top-level fields, worded as before this
 * round; any other instrument's are its own (partCalibration), named with the part and the Follow input.
 * @param {Calibration|null} cal
 * @param {boolean} hp settings.headphones
 * @param {unknown} [instrument] the player's Instrument ('piano' is keys, anything else guitar)
 * @param {0|1|'sum'|null} [channel] the Follow input channel
 */
export function statusText(cal, hp, instrument = 'guitar', channel = null) {
  if (!cal) return 'Not calibrated for this input and output yet. Follow mode needs a round-trip measurement.';
  const when = new Date(cal.date);
  const date = Number.isNaN(when.getTime()) ? cal.date : when.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  const parts = [`Calibrated with ${methodText(cal)} (${date}): round trip ${fmtMs(cal.rttMs)}.`];
  if (cal.polarity === -1) parts.push('The loopback is inverted (polarity −1).');
  const id = normalizeInstrument(instrument) ?? 'guitar';
  if (id === 'guitar') {
    parts.push(cal.biasMs !== 0 ? `Learned timing bias: ${fmtMs(cal.biasMs, 0)}.` : 'No timing bias learned yet.');
    if (!hp) parts.push(cal.bleedG ? 'Speaker bleed measured.' : 'Speaker bleed not measured yet.');
    return parts.join(' ');
  }
  const p = partCalibration(cal, id, channel);
  const yours = `your ${INSTRUMENT_LABELS[id].toLowerCase()}`;
  parts.push(p.biasMs !== 0 ? `Learned timing bias for ${yours}: ${fmtMs(p.biasMs, 0)}.` : `No timing bias learned for ${yours} yet.`);
  if (!hp) parts.push(p.bleedG ? `Speaker bleed measured for ${yours}${onInput(channel)}.` : `Speaker bleed not measured for ${yours}${onInput(channel)} yet.`);
  return parts.join(' ');
}

/**
 * Bind `#latency-card` to the service, the input service and the settings.
 * @param {AppContext} ctx
 * @param {CalibrationService} svc
 * @param {Document} doc
 */
function bindLatencyCard(ctx, svc, doc) {
  const card = doc?.getElementById('latency-card');
  if (!card) return;
  const $ = (/** @type {string} */ id) => /** @type {any} */ (doc.getElementById(id));
  // wa-button, wa-select, wa-switch and wa-number-input hosts; any of them may be missing (the unit tests' stand-in
  // page has only the card, the status line and the bleed button).
  const allowBtn = $('latency-allow-input');
  const deviceSel = $('latency-input');
  const channelSel = $('latency-channel');
  const methodSel = $('latency-method');
  const measureBtn = $('measure-latency');
  const rttOut = $('rtt');
  const reportedOut = $('rtt-reported');
  const spreadOut = $('rtt-spread');
  const offsetOut = $('engine-offset');
  const hpBox = $('headphones');
  const bleedBtn = $('measure-bleed');
  const bleedWhy = $('bleed-why');
  const feelInput = $('latency-offset');
  const estimateBtn = $('use-estimate');
  const statusOut = $('calibration-status');
  /** Progress or result of the last action; cleared when the calibration changes. */
  let note = '';
  /** The description last given to the bleed button, so a re-render writes nothing new. */
  let describedWhy = '';

  const input = ctx.services?.input;
  // The readouts and the status line are rewritten on every sweep, mostly with the same text: write only changes.
  const write = (/** @type {any} */ el, /** @type {string} */ t) => { if (el) setText(el, t); };

  function render() {
    const cal = svc.current;
    write(rttOut, cal ? `${fmtMs(cal.rttMs)}${cal.method === 'estimate' ? ' (estimate)' : ''}` : '—');
    write(reportedOut, cal ? fmtMs((cal.baseLatency + cal.outputLatency) * 1000, 1) : '—');
    write(spreadOut, cal && cal.method !== 'estimate' ? `± ${fmtMs(cal.jitterMs)} over ${cal.runs} sweeps` : '—');
    write(offsetOut, cal && cal.method !== 'estimate' ? fmtMs(cal.engineOffsetMs) : '—');
    const hp = settingOf(ctx, 'headphones') === true;
    const status = statusText(cal, hp, instrumentOf(ctx), ctx.store?.get('input')?.channel ?? null);
    write(statusOut, note ? `${note} ${status}` : status);
    const isBusy = svc.busy !== null;
    for (const b of [measureBtn, estimateBtn]) if (b) b.disabled = isBusy || !input;
    // The spinner is safe here: Measure is disabled while any job runs, so `loading` swallows no click.
    if (measureBtn) measureBtn.loading = svc.busy === 'measure';
    if (bleedBtn) bleedBtn.disabled = isBusy || hp || !cal;
    const why = hp ? 'Not needed with headphones. To measure it, switch off “I use headphones” on Play.' : cal ? '' : 'Measure the round trip first.';
    write(bleedWhy, why);
    if (bleedBtn && why !== describedWhy) {
      describedWhy = why;
      void setInnerAria(bleedBtn, { 'aria-description': why || null });
    }
    if (hpBox && hpBox.checked !== hp) hpBox.checked = hp;
    if (feelInput && doc.activeElement !== feelInput) feelInput.value = String(settingOf(ctx, 'feelOffsetMs') ?? 0);
    if (allowBtn) allowBtn.hidden = !input || ctx.store?.get('input')?.granted === true;
  }

  /** Counts device-list refreshes: a slow list() must not overwrite a newer one. */
  let fillSeq = 0;

  /** Fill the device wa-select from the input service (inputOptions). */
  async function fillDevices() {
    if (!deviceSel) return;
    const seq = ++fillSeq;
    /** @type {MediaDeviceInfo[]} */
    let devices = [];
    try {
      devices = input ? await input.list() : [];
    } catch (err) {
      console.warn('calibration: could not list the audio inputs', err);
    }
    if (seq !== fillSeq) return;
    const st = ctx.store?.get('input') ?? {};
    deviceSel.disabled = !st.granted || st.test === true;
    await setOptions(deviceSel, inputOptions(st, devices), st.deviceId ?? '');
  }

  /**
   * Run one card action with progress in the status line and errors reported. `fn` resolves with
   * what to announce and what (if anything) to keep in front of the status line.
   * @param {string} start
   * @param {() => Promise<{ say: string, keep?: string }>} fn
   */
  async function run(start, fn) {
    note = start;
    try {
      const job = fn(); // the service marks itself busy synchronously
      render();
      const { say, keep = '' } = await job;
      note = keep;
      ctx.announce?.(say);
    } catch (err) {
      if (/** @type {any} */ (err)?.name === 'AbortError') {
        // svc.cancel() (leaving the tab) is the user's doing, not a failure: say so in the status line, no alert.
        note = 'Calibration cancelled.';
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        note = err instanceof LoopbackError ? msg : `Calibration failed: ${msg}`;
        console.warn('calibration:', err);
        if (ctx.bus) emit(ctx.bus, EV.ERROR, { message: note, detail: err instanceof Error ? err : String(err), fatal: false });
      }
    } finally {
      render();
    }
  }

  allowBtn?.addEventListener('click', () => {
    if (!input) return;
    input.allow().then(() => fillDevices(), (err) => {
      const refused = err?.name === 'NotAllowedError';
      const message = refused ? 'Audio input was refused. Allow the microphone for this site in the browser, then try again.' : `Audio input failed: ${err?.message ?? err}`;
      if (ctx.bus) emit(ctx.bus, EV.ERROR, { message, detail: err instanceof Error ? err : String(err), fatal: false });
    }).finally(render);
  });

  deviceSel?.addEventListener('change', () => {
    const deviceId = readControl(deviceSel);
    if (!input || typeof deviceId !== 'string') return; // nothing selected: the select has no options
    input.select({ deviceId }).catch((err) => {
      fillDevices(); // the previous input stays selected: show it again
      if (ctx.bus) emit(ctx.bus, EV.ERROR, { message: `Could not open that input: ${err?.message ?? err}`, detail: err instanceof Error ? err : String(err), fatal: false });
    });
  });

  measureBtn?.addEventListener('click', () => {
    const method = methodSel?.value === 'acoustic' ? 'acoustic' : 'cable';
    const channel = channelSel?.value === '0' ? 0 : 1;
    run('Measuring the round trip…', async () => {
      const cal = await svc.measure({
        method,
        channel,
        onProgress: (p) => {
          note = p.via === 'stretch' ? `Measuring the engine offset: sweep ${p.run} of ${p.runs}…` : `Measuring the round trip: sweep ${p.run} of ${p.runs}…`;
          render();
        },
      });
      const failed = svc.last?.stretchError ? `The engine offset could not be measured (${svc.last.stretchError}).` : '';
      return { say: `Round trip measured: ${fmtMs(cal.rttMs)}. ${failed}`.trim(), keep: failed };
    });
  });

  bleedBtn?.addEventListener('click', () => {
    // One instrument for the prompt, the measurement and the result, even if the setting changes meanwhile.
    const instrument = instrumentOf(ctx);
    run(bleedPrompt(instrument, BLEED_SECONDS), async () => {
      const cal = await svc.estimateBleed({ seconds: BLEED_SECONDS, instrument });
      const channel = ctx.store?.get('input')?.channel ?? null;
      const g = (partCalibration(cal, instrument, channel).bleedG ?? []).slice().sort((x, y) => x - y);
      const med = g.length ? g[g.length >> 1] : 0;
      const db = med > 0 ? `${(10 * Math.log10(med)).toFixed(1).replace('-', '−')} dB` : '−∞ dB';
      const whose = instrument === 'guitar' ? '' : ` for your ${INSTRUMENT_LABELS[instrument].toLowerCase()}${onInput(channel)}`;
      const say = `Speaker bleed measured${whose}: median gain ${db}.`;
      return { say, keep: say };
    });
  });

  estimateBtn?.addEventListener('click', () => {
    run('Reading the browser’s latency estimate…', async () => {
      const cal = await svc.useEstimate();
      return { say: `Using the browser’s estimate: ${fmtMs(cal.rttMs)}.` };
    });
  });

  hpBox?.addEventListener('change', () => {
    try {
      ctx.settings?.set('headphones', hpBox.checked);
      if (svc.current && svc.current.headphones !== hpBox.checked) svc.updateCurrent({ headphones: hpBox.checked });
    } catch (err) {
      console.warn('calibration: could not save the headphones setting', err);
    }
    render();
  });

  feelInput?.addEventListener('change', () => {
    // A wa-number-input's value is a string after typing, and null when it is empty.
    const text = String(feelInput.value ?? '').trim();
    const v = Number(text);
    try {
      if (text === '' || !Number.isFinite(v)) throw new TypeError('not a number');
      ctx.settings?.set('feelOffsetMs', Math.round(v));
    } catch {
      // Out of range or not a number: show the stored value again.
    }
    feelInput.value = String(settingOf(ctx, 'feelOffsetMs') ?? 0);
  });

  // Initial values: the loopback channel and method of the current calibration (input 2 and the
  // cable method otherwise).
  const cal0 = svc.current;
  if (channelSel) channelSel.value = cal0?.loopChannel === 0 ? '0' : '1';
  if (methodSel) methodSel.value = cal0?.method === 'acoustic' ? 'acoustic' : 'cable';

  ctx.store?.subscribe('calibration', () => render());
  ctx.store?.subscribe('input', () => { fillDevices().finally(render); });
  ctx.settings?.subscribe?.('headphones', () => render());
  ctx.settings?.subscribe?.('feelOffsetMs', () => render());
  // The status line names the player's part: a new instrument, or a song opened with one, re-renders it.
  ctx.settings?.subscribe?.('instrument', () => render());
  ctx.store?.subscribe('song', () => render());
  globalThis.navigator?.mediaDevices?.addEventListener?.('devicechange', () => { fillDevices(); });

  card.hidden = false;
  fillDevices().finally(render);
  render();
}
