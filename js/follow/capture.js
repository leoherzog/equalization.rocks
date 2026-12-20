// Frame-stamped capture of [instrument, backing tap] into a SlotRing (ARCHITECTURE.md §2.11, §3.5).
//
// createCapture() loads worklets/capture-processor.js once per context, creates the
// `session-capture` AudioWorkletNode, connects `instrument` to input 0 and `backingTap` to input 1,
// and keeps the node in the render graph through a zero-gain node to `destination` (its output is
// silent; nothing captured is ever heard). The ring's SharedArrayBuffers go to the follower worker
// (`fol/init {ring}`), which drains them (§3.4).
//
// Browser only (Web Audio); nothing runs at import time.

import { createSlotRing, RING, RING_DEFAULTS } from '../contracts/sab-layouts.js';
import { PORT, PROCESSOR } from '../contracts/messages.js';

/** URL of the capture worklet module. */
export const CAPTURE_WORKLET_URL = new URL('../../worklets/capture-processor.js', import.meta.url).href;

/** @type {WeakMap<BaseAudioContext, Promise<void>>} */
const loaded = new WeakMap();

/**
 * Load the capture worklet module into `ctx` (once per context; a failed load is retried on the
 * next call).
 * @param {BaseAudioContext} ctx
 * @returns {Promise<void>}
 */
export function loadCaptureWorklet(ctx) {
  let p = loaded.get(ctx);
  if (!p) {
    p = ctx.audioWorklet.addModule(CAPTURE_WORKLET_URL);
    loaded.set(ctx, p);
    p.catch(() => loaded.delete(ctx));
  }
  return p;
}

/**
 * @typedef {object} Capture
 * @property {AudioWorkletNode} node the `session-capture` node (input 0 instrument, input 1 backing tap)
 * @property {import('../contracts/types.js').SlotRingSabs} ring the SlotRing it writes (post it to `fol/init`)
 * @property {() => void} start start writing every render quantum (`PORT.CAPTURE_START`)
 * @property {() => void} stop stop writing (`PORT.CAPTURE_STOP`); the next start() leaves a stamp gap
 * @property {() => void} dispose stop, disconnect everything and let the processor end (idempotent)
 * @property {() => CaptureStatus} status read the ring's control words
 * @property {number} processorErrors count of `processorerror` events so far
 */

/**
 * @typedef {{ written: number, read: number, pending: number, dropped: number, running: boolean }} CaptureStatus
 *   written/read are the ring's WRITE_SEQ/READ_SEQ (Int32, wrapping), pending = written − read
 */

/**
 * Create a capture node writing `[instrument, backingTap]` into a new SlotRing.
 *
 * Returns a Promise (the worklet module loads asynchronously the first time per context).
 * `instrument` may be any mono node: the input chain's `mono` in the app, an AudioBufferSourceNode
 * or an oscillator in tests. A missing `backingTap` leaves input 1 unconnected; it is captured as
 * zeros. Inputs are down-mixed to mono (`channelCount: 1`, `explicit`, `speakers`).
 *
 * @param {BaseAudioContext} ctx
 * @param {{ instrument?: AudioNode|null, backingTap?: AudioNode|null, nSlots?: number,
 *           maxQuantum?: number, autoStart?: boolean,
 *           onError?: (e: Event) => void }} [opts]
 *   `nSlots` (power of two) and `maxQuantum` size the ring (§3.5 defaults); `autoStart: true` hands
 *   the ring to the processor's constructor already running, so the first rendered quantum is
 *   captured (deterministic offline renders); otherwise call start().
 * @returns {Promise<Capture>}
 */
export async function createCapture(ctx, {
  instrument = null,
  backingTap = null,
  nSlots = RING_DEFAULTS.nSlots,
  maxQuantum = RING_DEFAULTS.maxQuantum,
  autoStart = false,
  onError,
} = {}) {
  await loadCaptureWorklet(ctx);
  const ring = createSlotRing({ nSlots, maxQuantum, nCh: 2 });
  const ctrl = new Int32Array(ring.ctrl);
  const node = new AudioWorkletNode(ctx, PROCESSOR.CAPTURE, {
    numberOfInputs: 2,
    numberOfOutputs: 1,
    outputChannelCount: [1],
    channelCount: 1,
    channelCountMode: 'explicit',
    channelInterpretation: 'speakers',
    processorOptions: { ring, running: autoStart === true },
  });
  const sink = new GainNode(ctx, { gain: 0 });
  node.connect(sink);
  sink.connect(ctx.destination);
  if (instrument) instrument.connect(node, 0, 0);
  if (backingTap) backingTap.connect(node, 0, 1);

  let disposed = false;
  /** @type {Capture} */
  const capture = {
    node,
    ring,
    processorErrors: 0,
    start() {
      if (disposed) throw new Error('createCapture: start() after dispose()');
      // The processor already holds the ring (processorOptions), so the message needs no payload;
      // re-sending it would make the processor treat it as a new ring.
      node.port.postMessage({ type: PORT.CAPTURE_START });
    },
    stop() {
      if (!disposed) node.port.postMessage({ type: PORT.CAPTURE_STOP });
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      node.port.postMessage({ type: PORT.CAPTURE_STOP, dispose: true });
      for (const [src, input] of /** @type {[AudioNode|null, number][]} */ ([[instrument, 0], [backingTap, 1]])) {
        if (!src) continue;
        try { src.disconnect(node, 0, input); } catch { /* already disconnected */ }
      }
      node.disconnect();
      sink.disconnect();
    },
    status() {
      const written = Atomics.load(ctrl, RING.WRITE_SEQ);
      const read = Atomics.load(ctrl, RING.READ_SEQ);
      return {
        written,
        read,
        pending: (written - read) | 0,
        dropped: Atomics.load(ctrl, RING.DROPPED),
        running: Atomics.load(ctrl, RING.RUNNING) === 1,
      };
    },
  };
  node.onprocessorerror = (e) => {
    capture.processorErrors++;
    console.warn('session-capture: processor error', e);
    onError?.(e);
  };
  return capture;
}
