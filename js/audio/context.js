// The shared AudioContext (ARCHITECTURE.md §2.10, [IN §8.2], [GF §8]).
//
// - One context per page: `new AudioContext({sampleRate: 44100, latencyHint, renderSizeHint, sinkId})`. The hint is
//   'interactive', on Android 'playback' with the setting `audioBuffer: 'steady'`. Both hints are read only at
//   construction, so another render size needs a reload, another buffer `session.restartAudio()`.
// - A touch or key wakes it while it has never run (autoplay policy) and after every stop that the app did not make
//   (§15.6). That starts no song. After `sleepSharedContext()` no touch wakes it, only the app.
// - `setSink(id)` switches the output and emits `EV.SINK_CHANGED` on the bus (follow mode turns off and
//   the calibration key changes, §8.6). `sinkSwitching()` tells the stop that this makes from one by the system.
// - `outputLooksBluetooth(ctx)`: null until at least 1 s of audio has been output since the context
//   started or the sink last changed (outputLatency reads 0 before audio flows), then outputLatency > 60 ms.

import { ensureRunning, suspendOwn, usePlayback, watchContext } from '../../shared/audio-session.js';
import { getDevice } from '../../shared/device.js';
import { SAMPLE_RATE } from '../contracts/constants.js';
import { EV, emit } from '../contracts/events.js';

/** outputLatency above this suggests a Bluetooth output [GF §8]. */
export const BLUETOOTH_LATENCY_S = 0.06;
/** Audio that must have been output before outputLatency is trusted. */
export const LATENCY_SETTLE_S = 1;
/** How long closing a context may take: while a call has the audio it may never end. */
const CLOSE_MS = 1000;
/** What may wake the context. A touch counts as an activation from `pointerup` on, a mouse button from `pointerdown` on. */
const GESTURES = ['pointerdown', 'pointerup', 'touchend', 'click', 'keydown'];

/** @type {AudioContext|null} */
let shared = null;
/** @type {Promise<AudioContext> | null} */
let creating = null;
/** The gestures that wake the shared context. @type {ReturnType<typeof resumeOnGesture>|null} */
let gestures = null;
/** @type {EventTarget|null} */
let busRef = null;
/** Context time from which outputLatency is trusted (+ LATENCY_SETTLE_S). @type {WeakMap<BaseAudioContext, number>} */
const settleFrom = new WeakMap();
/** @type {WeakMap<BaseAudioContext, string>} */
const lastSink = new WeakMap();
/** Calls of setSink() that wait for the browser. */
let switches = 0;

/**
 * @param {string|number|undefined} rs
 * @returns {string|number}
 */
function normalizeRenderSize(rs) {
  if (rs === undefined || rs === null || rs === '' || rs === 'default') return 'default';
  if (rs === 'hardware') return 'hardware';
  const n = Number(rs);
  if (Number.isInteger(n) && n > 0) return n;
  throw new RangeError(`renderSize must be 'default', 'hardware' or a positive integer, got ${rs}`);
}

/** Remember the bus that `EV.SINK_CHANGED` goes to. @param {EventTarget|null} bus */
export function setContextBus(bus) {
  busRef = bus;
}

/**
 * Emit EV.SINK_CHANGED once per actual change.
 * @param {AudioContext} ctx
 * @param {string} sinkId
 */
function sinkChanged(ctx, sinkId) {
  if (lastSink.get(ctx) === sinkId) return;
  lastSink.set(ctx, sinkId);
  settleFrom.set(ctx, ctx.currentTime);
  if (busRef) emit(busRef, EV.SINK_CHANGED, { sinkId });
}

/**
 * Wake `ctx` on a touch or key on `target`: now, unless it runs, and again after every stop that the app did not make.
 * @param {AudioContext} ctx
 * @param {EventTarget} [target]
 * @returns {{ arm(): void, disarm(): void, end(): void }} disarm: until the next external stop; end: for good
 */
export function resumeOnGesture(ctx, target = globalThis) {
  const wake = async () => {
    if (await ensureRunning(ctx) === 'running') disarm();
  };
  const arm = () => { for (const e of GESTURES) target.addEventListener?.(e, wake, true); };
  const disarm = () => { for (const e of GESTURES) target.removeEventListener?.(e, wake, true); };
  const off = watchContext(ctx, { onExternalStop: (state) => { if (state !== 'closed') arm(); } });
  if (ctx.state !== 'running') arm();
  return { arm, disarm, end() { off(); disarm(); } };
}

/**
 * The page's AudioContext, created on first call.
 * @param {{ sinkId?: string, renderSize?: string|number, audioBuffer?: 'fast'|'steady', bus?: EventTarget }} [o]
 * @returns {Promise<AudioContext>}
 */
export async function getSharedContext({ sinkId = '', renderSize = 'default', audioBuffer = 'fast', bus } = {}) {
  if (bus) setContextBus(bus);
  if (shared) return shared;
  if (creating) return creating;
  creating = (async () => {
    const rs = normalizeRenderSize(renderSize);
    /** @type {AudioContextOptions & { renderSizeHint?: string|number }} */
    const opts = { sampleRate: SAMPLE_RATE, latencyHint: getDevice().android && audioBuffer === 'steady' ? 'playback' : 'interactive' };
    if (typeof BaseAudioContext !== 'undefined' && 'renderQuantumSize' in BaseAudioContext.prototype) opts.renderSizeHint = rs;
    let ctx;
    usePlayback();
    if (sinkId) {
      try {
        ctx = new AudioContext({ ...opts, sinkId });
      } catch (e) {
        console.warn(`AudioContext: output ${sinkId} unavailable, using the default output`, e);
      }
    }
    ctx ??= new AudioContext(opts);
    shared = ctx;
    settleFrom.set(ctx, 0);
    lastSink.set(ctx, typeof ctx.sinkId === 'string' ? ctx.sinkId : '');
    ctx.addEventListener?.('sinkchange', () => sinkChanged(ctx, typeof ctx.sinkId === 'string' ? ctx.sinkId : ''));
    gestures = resumeOnGesture(ctx);
    return ctx;
  })();
  try {
    return await creating;
  } finally {
    creating = null;
  }
}

/** The shared context if it exists (never creates one). @returns {AudioContext|null} */
export function peekSharedContext() {
  return shared;
}

/** Suspend the shared context because the app wants it. No touch on the page wakes it then. */
export async function sleepSharedContext() {
  if (!shared) return;
  gestures?.disarm();
  await suspendOwn(shared);
}

/** Wake the shared context without a song. When that fails, the next touch or key tries again. */
export async function wakeSharedContext() {
  if (!shared) return;
  gestures?.arm();
  if (await ensureRunning(shared) === 'running') gestures?.disarm();
}

/** Close the shared context and forget it: the next getSharedContext() makes a new one. */
export async function closeSharedContext() {
  const ctx = shared;
  if (!ctx) return;
  shared = null;
  gestures?.end();
  gestures = null;
  await Promise.race([ctx.close().catch(() => {}), new Promise((resolve) => { setTimeout(resolve, CLOSE_MS); })]);
}

/**
 * Switch the shared context's output device and emit EV.SINK_CHANGED.
 * @param {string} id '' = the default output
 * @param {{ bus?: EventTarget }} [o]
 */
export async function setSink(id, { bus } = {}) {
  if (bus) setContextBus(bus);
  const ctx = shared ?? (await getSharedContext());
  if (typeof ctx.setSinkId !== 'function') throw new Error('This browser cannot choose the audio output (AudioContext.setSinkId)');
  switches += 1;
  try {
    await ctx.setSinkId(id);
  } finally {
    switches -= 1;
  }
  sinkChanged(ctx, id);
}

/** Whether the output is being switched: Chrome stops a running context for that and starts it again. */
export function sinkSwitching() {
  return switches > 0;
}

/**
 * Bluetooth-output heuristic [GF §8]: null until at least 1 s of audio has been output since the
 * context started or the sink changed, then `outputLatency > 0.06`.
 * @param {BaseAudioContext & { outputLatency?: number }} ctx
 * @returns {boolean|null}
 */
export function outputLooksBluetooth(ctx) {
  if (!ctx || ctx.state !== 'running') return null;
  if (typeof ctx.outputLatency !== 'number') return null;
  const from = settleFrom.get(ctx) ?? 0;
  if (ctx.currentTime - from < LATENCY_SETTLE_S) return null;
  return ctx.outputLatency > BLUETOOTH_LATENCY_S;
}
