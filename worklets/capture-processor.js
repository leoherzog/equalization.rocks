// `session-capture` AudioWorkletProcessor (ARCHITECTURE.md §2.11, §3.5, §3.7).
//
// Two inputs (0 = instrument mono, 1 = backing tap mono) and one silent output (the node is kept
// in the render graph through a zero-gain node, js/follow/capture.js). While running, every render
// quantum is written into the SlotRing, stamped with the context frame of its first sample. The
// processor only copies samples; all feature extraction happens in the follower worker [GF §1].
//
// The stamp clock. Chrome 159 refreshes the worklet scope's `currentFrame` only when the rendering
// thread wins a try-lock on the graph lock; while the main thread holds it (creating, connecting or
// disconnecting nodes) `currentFrame` keeps its previous value for that quantum and then jumps two
// quanta ahead (probed: 140 such readings in 3 s of main-thread graph changes). The very first
// call can also read a stale 0. Stamping `currentFrame` directly would therefore mislabel slots.
// So the processor keeps its own counter, `next` = the frame of the next quantum, and reads
// `currentFrame` as follows (process() runs once per rendered quantum):
//   - a stale reading equals the previous call's reading, which is < `next`: keep counting;
//   - a reading ≥ `next` has been refreshed this quantum, so it is the true frame: adopt it. From
//     the first such reading on the counter is exact (`synced`).
// Quanta captured before the first fresh reading (normally only the very first call) are held in a
// small buffer and written once the clock is known, re-stamped backwards from the fresh frame.
//
// WORKLET-SAFE: imports only js/contracts/sab-layouts.js (§0.2). AudioWorkletGlobalScope has no URL,
// TextDecoder, setTimeout or performance, so the processor and port-message names below are
// literals; they must equal PROCESSOR.CAPTURE and PORT.CAPTURE_START / PORT.CAPTURE_STOP in
// js/contracts/messages.js (test/browser/capture.html exercises them through those constants).

import { SlotRingWriter } from '../js/contracts/sab-layouts.js';

/**
 * @typedef {{ nSlots: number, maxQuantum: number, nCh: number, ctrl: SharedArrayBuffer,
 *             stamps: SharedArrayBuffer, counts: SharedArrayBuffer, data: SharedArrayBuffer }} SlotRingSabs
 */

const PROCESSOR_NAME = 'session-capture'; // PROCESSOR.CAPTURE
const MSG_START = 'capture-start'; // PORT.CAPTURE_START: {type, ring?: SlotRingSabs}
const MSG_STOP = 'capture-stop'; // PORT.CAPTURE_STOP: {type, dispose?: boolean}

/** Quanta held while the clock is not yet known; older ones are dropped (they become a gap). */
const PENDING_MAX = 16;

class SessionCaptureProcessor extends AudioWorkletProcessor {
  /**
   * `processorOptions` may carry `{ring: SlotRingSabs, running: boolean}`: the ring is then known
   * from the first render quantum on, and `running: true` starts capturing at once (an offline
   * render that must be stamped from frame 0 uses this; the app starts with a port message).
   * @param {{ processorOptions?: { ring?: SlotRingSabs, running?: boolean } }} [options]
   */
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    /** @type {SlotRingWriter|null} */
    this.writer = null;
    this.running = false;
    this.alive = true;
    /** Frame of the next quantum (−1 before the first call). */
    this.next = -1;
    /** True once a fresh `currentFrame` reading has been seen: `next` is then exact. */
    this.synced = false;
    /** Reused every quantum so process() allocates nothing. @type {(Float32Array|undefined)[]} */
    this.channels = [undefined, undefined];
    // Pending quanta (allocated on first use): planar copies and their lengths, a ring of PENDING_MAX.
    /** @type {Float32Array[]|null} */ this.pend0 = null;
    /** @type {Float32Array[]|null} */ this.pend1 = null;
    this.pendN = new Int32Array(PENDING_MAX);
    this.pendHead = 0;
    this.pendCount = 0;
    if (opts.ring) {
      this.writer = new SlotRingWriter(opts.ring);
      if (opts.running) this.setRunning(true);
    }
    this.port.onmessage = (e) => this.onMessage(e.data);
  }

  /** @param {boolean} on */
  setRunning(on) {
    this.running = on && this.writer !== null;
    if (this.writer) this.writer.setRunning(this.running);
  }

  /** @param {any} msg */
  onMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === MSG_START) {
      if (msg.ring && (!this.writer || this.writer.ctrl.buffer !== msg.ring.ctrl)) {
        // A different ring: clear the old one's RUNNING flag and forget quanta held for it. (A ring
        // posted again arrives as new SharedArrayBuffer objects on the same memory; re-creating its
        // writer is harmless.)
        if (this.writer) this.writer.setRunning(false);
        this.writer = new SlotRingWriter(msg.ring);
        this.pendCount = 0;
      }
      this.setRunning(true);
    } else if (msg.type === MSG_STOP) {
      this.setRunning(false);
      // After dispose the processor reports itself inactive, so the node can be collected.
      if (msg.dispose) this.alive = false;
    }
  }

  /**
   * Hold one quantum until the clock is known.
   * @param {(Float32Array|undefined)[]} ch
   * @param {number} n
   */
  hold(ch, n) {
    if (!this.pend0 || this.pend0[0].length < n) {
      this.pend0 = [];
      this.pend1 = [];
      for (let i = 0; i < PENDING_MAX; i++) {
        this.pend0.push(new Float32Array(n));
        this.pend1.push(new Float32Array(n));
      }
      this.pendCount = 0;
    }
    if (this.pendCount === PENDING_MAX) {
      this.pendHead = (this.pendHead + 1) % PENDING_MAX; // drop the oldest
      this.pendCount--;
    }
    const i = (this.pendHead + this.pendCount) % PENDING_MAX;
    const d0 = /** @type {Float32Array[]} */ (this.pend0)[i];
    const d1 = /** @type {Float32Array[]} */ (this.pend1)[i];
    if (ch[0]) d0.set(ch[0].length === n ? ch[0] : ch[0].subarray(0, n)); else d0.fill(0, 0, n);
    if (ch[1]) d1.set(ch[1].length === n ? ch[1] : ch[1].subarray(0, n)); else d1.fill(0, 0, n);
    this.pendN[i] = n;
    this.pendCount++;
  }

  /**
   * Write the held quanta: they are the calls just before the quantum that starts at `frame`.
   * @param {number} frame
   */
  flush(frame) {
    if (this.pendCount === 0 || !this.writer) {
      this.pendCount = 0;
      return;
    }
    let total = 0;
    for (let k = 0; k < this.pendCount; k++) total += this.pendN[(this.pendHead + k) % PENDING_MAX];
    let f = frame - total;
    const ch = this.channels;
    for (let k = 0; k < this.pendCount; k++) {
      const i = (this.pendHead + k) % PENDING_MAX;
      const n = this.pendN[i];
      ch[0] = /** @type {Float32Array[]} */ (this.pend0)[i];
      ch[1] = /** @type {Float32Array[]} */ (this.pend1)[i];
      if (f >= 0) this.writer.write(f, ch, n);
      f += n;
    }
    this.pendHead = 0;
    this.pendCount = 0;
  }

  /**
   * @param {Float32Array[][]} inputs
   * @param {Float32Array[][]} outputs
   * @returns {boolean}
   */
  process(inputs, outputs) {
    // The quantum length is whatever this context renders (128 by default, 64 with
    // renderSizeHint: 64); the output buffer always has it, even when both inputs are empty.
    const out = outputs[0];
    const a = inputs[0];
    const b = inputs[1];
    const n = out && out.length > 0 ? out[0].length
      : a && a.length > 0 ? a[0].length
      : b && b.length > 0 ? b[0].length
      : globalThis.renderQuantumSize;
    if (!(n > 0)) return this.alive;

    const reading = currentFrame;
    let frame;
    if (this.next < 0) {
      frame = reading; // the first reading may be stale: not synced yet
    } else if (reading >= this.next) {
      frame = reading; // refreshed this quantum: the true frame
      if (!this.synced) {
        this.synced = true;
        this.flush(frame);
      }
    } else {
      frame = this.next; // stale (equals the previous reading): keep counting
    }
    this.next = frame + n;

    if (this.running) {
      // An input with no active source arrives with zero channels (for example an
      // AudioBufferSourceNode that has ended): pass undefined and the writer stores zeros.
      const ch = this.channels;
      ch[0] = a && a.length > 0 ? a[0] : undefined;
      ch[1] = b && b.length > 0 ? b[0] : undefined;
      if (this.synced) /** @type {SlotRingWriter} */ (this.writer).write(frame, ch, n);
      else this.hold(ch, n);
    }
    return this.alive;
  }
}

registerProcessor(PROCESSOR_NAME, SessionCaptureProcessor);
