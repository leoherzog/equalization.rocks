// `session-recorder` AudioWorkletProcessor (ARCHITECTURE.md §2.14, §3.7, §10.1; [IN §9]).
//
// Records the context frames [from, to) of its (mono) input and posts them back as one Float32Array
// (transferred) as soon as the window is complete. The loopback calibration arms one window per
// sweep: `{from: S, to: S + len + maxLag}`, where S is the frame at which the stimulus starts.
//
// Messages (port):
//   {from, to}       arm a window (context frames, integers, from < to); replaces an armed window.
//                    The reply is the bare Float32Array of to − from samples [IN §9].
//   {dispose: true}  stop; process() then returns false so the node can be collected.
// A window can also be armed at construction with `processorOptions: {from, to}`, which is exact
// for offline renders (a port message may arrive after rendering has started).
//
// The frame clock. Chrome 159 refreshes the worklet scope's `currentFrame` only when the rendering
// thread wins a try-lock on the graph lock; while the main thread holds it (creating, connecting or
// disconnecting nodes), `currentFrame` repeats the previous call's value and then jumps two quanta
// ahead (R1 handback; about a third of the quanta under heavy graph churn). A stale quantum would
// misplace 128 samples (2.9 ms of round trip). So, as in worklets/capture-processor.js, the processor
// keeps its own counter `next` (the frame of the next quantum; process() runs once per rendered
// quantum, the node being pulled through a zero-gain sink) and reads `currentFrame` like this:
//   - a reading < `next` is stale (it equals the previous reading): keep counting;
//   - a reading ≥ `next` was refreshed this quantum: adopt it. From the first such reading the
//     counter is exact (`synced`). A forward jump while synced is adopted: those frames were never
//     rendered through this node and stay zero in the window.
// Quanta seen before the first fresh reading (normally only the first call) are held, then written
// once the clock is known, re-stamped backwards from the fresh frame.
//
// WORKLET-SAFE: imports nothing (§0.2). The processor name equals PROCESSOR.RECORDER in
// js/contracts/messages.js.

const PROCESSOR_NAME = 'session-recorder'; // PROCESSOR.RECORDER

/** Quanta held while the clock is not yet known; older ones are dropped. */
const PENDING_MAX = 16;

class SessionRecorderProcessor extends AudioWorkletProcessor {
  /** @param {{ processorOptions?: { from?: number, to?: number } }} [options] */
  constructor(options) {
    super();
    /** First frame of the armed window. */
    this.from = 0;
    /** End frame (exclusive) of the armed window. */
    this.to = 0;
    /** Samples of the armed window, or null when nothing is armed. @type {Float32Array|null} */
    this.buf = null;
    this.alive = true;
    /** Frame of the next quantum (−1 before the first call). */
    this.next = -1;
    /** True once a fresh `currentFrame` reading has been seen. */
    this.synced = false;
    /** Held quanta (allocated on first use) and their lengths. @type {Float32Array[]|null} */
    this.pend = null;
    this.pendN = new Int32Array(PENDING_MAX);
    this.pendCount = 0;
    const opts = (options && options.processorOptions) || {};
    if (opts.from !== undefined && opts.to !== undefined) this.arm(opts.from, opts.to);
    this.port.onmessage = (e) => this.onMessage(e.data);
  }

  /**
   * @param {number} from
   * @param {number} to
   */
  arm(from, to) {
    const f = Math.round(Number(from));
    const t = Math.round(Number(to));
    if (!(Number.isFinite(f) && Number.isFinite(t) && t > f && t - f <= 0x4000000)) return;
    this.from = f;
    this.to = t;
    this.buf = new Float32Array(t - f);
  }

  /** @param {any} msg */
  onMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.dispose) {
      this.buf = null;
      this.alive = false;
      return;
    }
    if (msg.from !== undefined && msg.to !== undefined) this.arm(msg.from, msg.to);
  }

  /**
   * Copy the part of one quantum (first frame `frame`, `n` samples, `ch` may be undefined = silence)
   * that falls inside the armed window, and post the window once it is complete.
   * @param {number} frame
   * @param {Float32Array|undefined} ch
   * @param {number} n
   */
  write(frame, ch, n) {
    const buf = this.buf;
    if (!buf) return;
    const a = Math.max(frame, this.from);
    const b = Math.min(frame + n, this.to);
    if (ch && b > a) buf.set(ch.subarray(a - frame, b - frame), a - this.from);
    if (frame + n >= this.to) {
      this.buf = null;
      this.port.postMessage(buf, [buf.buffer]);
    }
  }

  /**
   * Hold one quantum until the clock is known.
   * @param {Float32Array|undefined} ch
   * @param {number} n
   */
  hold(ch, n) {
    if (!this.pend || this.pend[0].length < n) {
      this.pend = [];
      for (let i = 0; i < PENDING_MAX; i++) this.pend.push(new Float32Array(n));
      this.pendCount = 0;
    }
    if (this.pendCount === PENDING_MAX) {
      // Drop the oldest held quantum (shift the list by one).
      const first = this.pend.shift();
      this.pend.push(/** @type {Float32Array} */ (first));
      this.pendN.copyWithin(0, 1);
      this.pendCount--;
    }
    const d = this.pend[this.pendCount];
    if (ch) d.set(ch.length === n ? ch : ch.subarray(0, n)); else d.fill(0, 0, n);
    this.pendN[this.pendCount] = n;
    this.pendCount++;
  }

  /**
   * Write the held quanta: they are the calls just before the quantum that starts at `frame`.
   * @param {number} frame
   */
  flush(frame) {
    let total = 0;
    for (let k = 0; k < this.pendCount; k++) total += this.pendN[k];
    let f = frame - total;
    for (let k = 0; k < this.pendCount; k++) {
      const n = this.pendN[k];
      if (f >= 0 && this.pend) this.write(f, this.pend[k].subarray(0, n), n);
      f += n;
    }
    this.pendCount = 0;
  }

  /**
   * @param {Float32Array[][]} inputs
   * @param {Float32Array[][]} outputs
   * @returns {boolean}
   */
  process(inputs, outputs) {
    // The quantum length is whatever this context renders (128 by default, 64 with renderSizeHint);
    // the output buffer always has it, even when the input is empty. Never hard-code 128.
    const out = outputs[0];
    const inp = inputs[0];
    const n = out && out.length > 0 ? out[0].length
      : inp && inp.length > 0 ? inp[0].length
      : globalThis.renderQuantumSize;
    if (!(n > 0)) return this.alive;

    const reading = currentFrame;
    let frame;
    let fresh = false;
    if (this.next < 0) {
      frame = reading; // the first reading may be stale: not synced yet
    } else if (reading >= this.next) {
      frame = reading; // refreshed this quantum: the true frame
      fresh = true;
    } else {
      frame = this.next; // stale (equals the previous reading): keep counting
    }
    this.next = frame + n;

    // An input with no active source arrives with zero channels: record silence.
    const ch = inp && inp.length > 0 ? inp[0] : undefined;
    if (this.synced) {
      this.write(frame, ch, n);
    } else if (fresh) {
      this.synced = true;
      this.flush(frame);
      this.write(frame, ch, n);
    } else if (this.buf) {
      this.hold(ch, n);
    }
    return this.alive;
  }
}

registerProcessor(PROCESSOR_NAME, SessionRecorderProcessor);
