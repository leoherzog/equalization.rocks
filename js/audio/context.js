// The shared AudioContext (ARCHITECTURE.md §2.10, [IN §8.2], [GF §8]).
//
// - One context per page: `new AudioContext({sampleRate: 44100, latencyHint: 'interactive',
//   renderSizeHint, sinkId})`. renderSizeHint is read only at construction, so a different render size
//   needs a reload (`renderSizeNeedsReload`).
// - It is resumed on the first user gesture (autoplay policy).
// - `setSink(id)` switches the output and emits `EV.SINK_CHANGED` on the bus (follow mode turns off and
//   the calibration key changes, §8.6).
// - `outputLooksBluetooth(ctx)`: null until at least 1 s of audio has been output since the context
//   started or the sink last changed (outputLatency reads 0 before audio flows), then outputLatency > 60 ms.

import { SAMPLE_RATE } from '../contracts/constants.js';
import { EV, emit } from '../contracts/events.js';

/** outputLatency above this suggests a Bluetooth output [GF §8]. */
export const BLUETOOTH_LATENCY_S = 0.06;
/** Audio that must have been output before outputLatency is trusted. */
export const LATENCY_SETTLE_S = 1;

/** @type {{ ctx: AudioContext, renderSize: string|number } | null} */
let shared = null;
/** @type {Promise<AudioContext> | null} */
let creating = null;
/** @type {EventTarget|null} */
let busRef = null;
/** Context time from which outputLatency is trusted (+ LATENCY_SETTLE_S). @type {WeakMap<BaseAudioContext, number>} */
const settleFrom = new WeakMap();
/** @type {WeakMap<BaseAudioContext, string>} */
const lastSink = new WeakMap();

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
 * Resume `ctx` on the first pointerdown or keydown on `target` (autoplay policy).
 * @param {AudioContext} ctx
 * @param {EventTarget} [target]
 * @returns {() => void} remove the listeners
 */
export function resumeOnGesture(ctx, target = globalThis) {
  if (!target?.addEventListener) return () => {};
  const events = ['pointerdown', 'keydown', 'touchend'];
  const handler = () => {
    if (ctx.state === 'suspended') ctx.resume().catch((e) => console.warn('AudioContext.resume failed', e));
    if (ctx.state !== 'suspended') remove();
  };
  const remove = () => events.forEach((e) => target.removeEventListener(e, handler, true));
  events.forEach((e) => target.addEventListener(e, handler, true));
  return remove;
}

/**
 * The page's AudioContext, created on first call.
 * @param {{ sinkId?: string, renderSize?: string|number, bus?: EventTarget }} [o]
 * @returns {Promise<AudioContext>}
 */
export async function getSharedContext({ sinkId = '', renderSize = 'default', bus } = {}) {
  if (bus) setContextBus(bus);
  if (shared) return shared.ctx;
  if (creating) return creating;
  creating = (async () => {
    const rs = normalizeRenderSize(renderSize);
    /** @type {AudioContextOptions & { renderSizeHint?: string|number }} */
    const opts = { sampleRate: SAMPLE_RATE, latencyHint: 'interactive' };
    if (typeof BaseAudioContext !== 'undefined' && 'renderQuantumSize' in BaseAudioContext.prototype) opts.renderSizeHint = rs;
    let ctx;
    if (sinkId) {
      try {
        ctx = new AudioContext({ ...opts, sinkId });
      } catch (e) {
        console.warn(`AudioContext: output ${sinkId} unavailable, using the default output`, e);
      }
    }
    ctx ??= new AudioContext(opts);
    shared = { ctx, renderSize: rs };
    settleFrom.set(ctx, 0);
    lastSink.set(ctx, typeof ctx.sinkId === 'string' ? ctx.sinkId : '');
    ctx.addEventListener?.('sinkchange', () => sinkChanged(ctx, typeof ctx.sinkId === 'string' ? ctx.sinkId : ''));
    if (ctx.state === 'suspended') resumeOnGesture(ctx);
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
  return shared?.ctx ?? null;
}

/**
 * True when the shared context exists and was built with a different render size: the new value
 * takes effect only after a reload.
 * @param {string|number} renderSize
 */
export function renderSizeNeedsReload(renderSize) {
  return shared !== null && normalizeRenderSize(renderSize) !== shared.renderSize;
}

/**
 * Switch the shared context's output device and emit EV.SINK_CHANGED.
 * @param {string} id '' = the default output
 * @param {{ bus?: EventTarget }} [o]
 */
export async function setSink(id, { bus } = {}) {
  if (bus) setContextBus(bus);
  const ctx = shared?.ctx ?? (await getSharedContext());
  if (typeof ctx.setSinkId !== 'function') throw new Error('This browser cannot choose the audio output (AudioContext.setSinkId)');
  await ctx.setSinkId(id);
  sinkChanged(ctx, id);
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
