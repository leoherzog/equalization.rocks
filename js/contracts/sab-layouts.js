// SharedArrayBuffer layouts (ARCHITECTURE.md §3.5) and AudioBuffer copy helpers (§0.2).
//
// WORKLET-SAFE: this module has no imports of any kind and uses only ECMAScript built-ins, Atomics
// and SharedArrayBuffer. AudioWorkletGlobalScope has no URL, TextDecoder, setTimeout or performance,
// and worklets/capture-processor.js loads this file. Keep it that way.
//
// Web Audio (copyFromChannel/copyToChannel) and WebCrypto reject views on a SharedArrayBuffer, so the
// helpers below copy through getChannelData(c) and TypedArray.prototype.set only.

/** Default Pcm sample rate; must equal SAMPLE_RATE in constants.js (asserted by contracts.test.mjs). */
export const PCM_SAMPLE_RATE = 44100;

/**
 * @typedef {{ frames: number, sampleRate: number, channels: SharedArrayBuffer[] }} Pcm
 *   planar float32, one SharedArrayBuffer of `frames × 4` bytes per channel
 */

/**
 * Allocate a zero-filled planar float32 Pcm in SharedArrayBuffers.
 * @param {number} frames
 * @param {number} [channels]
 * @param {number} [sampleRate]
 * @returns {Pcm}
 */
export function createPcm(frames, channels = 2, sampleRate = PCM_SAMPLE_RATE) {
  if (!Number.isInteger(frames) || frames < 0) throw new RangeError(`createPcm: frames must be a non-negative integer, got ${frames}`);
  if (!Number.isInteger(channels) || channels < 1) throw new RangeError(`createPcm: channels must be a positive integer, got ${channels}`);
  const bufs = [];
  for (let c = 0; c < channels; c++) bufs.push(new SharedArrayBuffer(frames * 4));
  return { frames, sampleRate, channels: bufs };
}

/**
 * Float32Array views (shared) on every channel of a Pcm.
 * @param {Pcm} pcm
 * @returns {Float32Array[]}
 */
export function pcmViews(pcm) {
  return pcm.channels.map((b) => new Float32Array(b, 0, pcm.frames));
}

/**
 * Copy plain channel arrays into a new Pcm (all channels must have the same length).
 * @param {ArrayLike<number>[]} arrays
 * @param {number} [sampleRate]
 * @returns {Pcm}
 */
export function pcmFromChannels(arrays, sampleRate = PCM_SAMPLE_RATE) {
  if (!arrays.length) throw new RangeError('pcmFromChannels: no channels');
  const frames = arrays[0].length;
  for (const a of arrays) if (a.length !== frames) throw new RangeError('pcmFromChannels: channel lengths differ');
  const pcm = createPcm(frames, arrays.length, sampleRate);
  const views = pcmViews(pcm);
  for (let c = 0; c < arrays.length; c++) views[c].set(arrays[c]);
  return pcm;
}

/**
 * Copy an AudioBuffer (or anything with `length`, `sampleRate`, `numberOfChannels`, `getChannelData`)
 * into a new Pcm. Reads through `getChannelData(c)`, never `copyFromChannel` (§0.2).
 * @param {{ length: number, sampleRate: number, numberOfChannels: number, getChannelData(c: number): Float32Array }} audioBuffer
 * @returns {Pcm}
 */
export function pcmFromAudioBuffer(audioBuffer) {
  const pcm = createPcm(audioBuffer.length, audioBuffer.numberOfChannels, audioBuffer.sampleRate);
  const views = pcmViews(pcm);
  for (let c = 0; c < views.length; c++) views[c].set(audioBuffer.getChannelData(c).subarray(0, audioBuffer.length));
  return pcm;
}

/**
 * Fill an AudioBuffer from a Pcm, starting at Pcm frame `from`. Writes through `getChannelData(c).set`,
 * never `copyToChannel` (§0.2). Frames past the end of the Pcm are zero-filled. A buffer with more
 * channels than the Pcm repeats the Pcm's last channel (mono → stereo).
 * @param {{ length: number, numberOfChannels: number, getChannelData(c: number): Float32Array }} audioBuffer
 * @param {Pcm} pcm
 * @param {{ from?: number }} [opts]
 * @returns {number} frames copied from the Pcm
 */
export function fillAudioBuffer(audioBuffer, pcm, { from = 0 } = {}) {
  if (!Number.isInteger(from) || from < 0) throw new RangeError(`fillAudioBuffer: from must be a non-negative integer, got ${from}`);
  const views = pcmViews(pcm);
  const n = Math.max(0, Math.min(audioBuffer.length, pcm.frames - from));
  for (let c = 0; c < audioBuffer.numberOfChannels; c++) {
    const dst = audioBuffer.getChannelData(c);
    const src = views[Math.min(c, views.length - 1)];
    if (n > 0) dst.set(src.subarray(from, from + n));
    if (n < audioBuffer.length) dst.fill(0, n, audioBuffer.length);
  }
  return n;
}

// ---------------------------------------------------------------------------------------------
// SlotRing: frame-stamped capture ring, single producer (capture worklet) → single consumer
// (follower worker), §3.5.
//
//   ctrl   Int32Array(4)                       [WRITE_SEQ, READ_SEQ, DROPPED, RUNNING]
//   stamps Float64Array(nSlots)                context frame of each slot's first sample
//   counts Int32Array(nSlots)                  frames in the slot (≤ maxQuantum)
//   data   Float32Array(nSlots × maxQuantum × nCh)  slot s, frame k, channel c at (s·maxQuantum + k)·nCh + c
//
// Sequence numbers are Int32 and wrap at 2^31; differences are taken with `| 0` and slot indices
// with `& (nSlots − 1)`, which is why nSlots must be a power of two.
// ---------------------------------------------------------------------------------------------

/** Indices into the SlotRing `ctrl` Int32Array. */
export const RING = Object.freeze({ WRITE_SEQ: 0, READ_SEQ: 1, DROPPED: 2, RUNNING: 3 });

/** Default SlotRing geometry: ≈ 5.9 s of stereo audio at 44.1 kHz, 2 MB. */
export const RING_DEFAULTS = Object.freeze({ nSlots: 2048, maxQuantum: 128, nCh: 2 });

/**
 * @typedef {{ nSlots: number, maxQuantum: number, nCh: number, ctrl: SharedArrayBuffer,
 *             stamps: SharedArrayBuffer, counts: SharedArrayBuffer, data: SharedArrayBuffer }} SlotRingSabs
 */

/**
 * Allocate the SharedArrayBuffers of a SlotRing. Post the result to the worklet
 * (`{type: PORT.CAPTURE_START, ring}`) and to the follower worker (`fol/init {ring}`).
 * @param {{ nSlots?: number, maxQuantum?: number, nCh?: number }} [opts]
 * @returns {SlotRingSabs}
 */
export function createSlotRing({ nSlots = RING_DEFAULTS.nSlots, maxQuantum = RING_DEFAULTS.maxQuantum, nCh = RING_DEFAULTS.nCh } = {}) {
  if (!Number.isInteger(nSlots) || nSlots < 2 || (nSlots & (nSlots - 1)) !== 0 || nSlots > 1 << 24) {
    throw new RangeError(`createSlotRing: nSlots must be a power of two between 2 and 2^24, got ${nSlots}`);
  }
  if (!Number.isInteger(maxQuantum) || maxQuantum < 1) throw new RangeError(`createSlotRing: bad maxQuantum ${maxQuantum}`);
  if (!Number.isInteger(nCh) || nCh < 1) throw new RangeError(`createSlotRing: bad nCh ${nCh}`);
  return {
    nSlots,
    maxQuantum,
    nCh,
    ctrl: new SharedArrayBuffer(4 * 4),
    stamps: new SharedArrayBuffer(nSlots * 8),
    counts: new SharedArrayBuffer(nSlots * 4),
    data: new SharedArrayBuffer(nSlots * maxQuantum * nCh * 4),
  };
}

class RingBase {
  /** @param {SlotRingSabs} sabs */
  constructor(sabs) {
    this.nSlots = sabs.nSlots;
    this.maxQuantum = sabs.maxQuantum;
    this.nCh = sabs.nCh;
    this.mask = sabs.nSlots - 1;
    this.ctrl = new Int32Array(sabs.ctrl);
    this.stamps = new Float64Array(sabs.stamps);
    this.counts = new Int32Array(sabs.counts);
    this.data = new Float32Array(sabs.data);
  }

  /** Slots dropped because the ring was full. */
  get dropped() { return Atomics.load(this.ctrl, RING.DROPPED); }

  /** Slots written but not yet drained. */
  get pending() { return (Atomics.load(this.ctrl, RING.WRITE_SEQ) - Atomics.load(this.ctrl, RING.READ_SEQ)) | 0; }

  /** The RUNNING flag (set by the capture processor between capture-start and capture-stop). */
  get running() { return Atomics.load(this.ctrl, RING.RUNNING) === 1; }
}

/** Producer side (the capture worklet). Allocation-free per call. */
export class SlotRingWriter extends RingBase {
  /** @param {boolean} on */
  setRunning(on) { Atomics.store(this.ctrl, RING.RUNNING, on ? 1 : 0); }

  /**
   * Write `n` frames that start at context frame `frame0`. `channels[c]` may be `undefined` or an
   * empty array (an input with no active source): that channel is written as zeros, as is any part
   * past the end of a short array. Blocks longer than `maxQuantum` are split over several slots.
   * @param {number} frame0 context frame (`currentFrame`) of the first sample
   * @param {(Float32Array|undefined)[]} channels
   * @param {number} n
   * @returns {boolean} false if any slot was dropped because the ring was full (DROPPED counts it)
   */
  write(frame0, channels, n) {
    let ok = true;
    for (let off = 0; off < n; off += this.maxQuantum) {
      const k = Math.min(n - off, this.maxQuantum);
      if (!this.#writeSlot(frame0 + off, channels, off, k)) ok = false;
    }
    return ok;
  }

  /**
   * @param {number} frame0
   * @param {(Float32Array|undefined)[]} channels
   * @param {number} off offset into each channel array
   * @param {number} n frames in this slot
   */
  #writeSlot(frame0, channels, off, n) {
    const ctrl = this.ctrl;
    const w = Atomics.load(ctrl, RING.WRITE_SEQ);
    const r = Atomics.load(ctrl, RING.READ_SEQ);
    if (((w - r) | 0) >= this.nSlots) {
      Atomics.add(ctrl, RING.DROPPED, 1);
      return false;
    }
    const slot = w & this.mask;
    const nCh = this.nCh;
    const data = this.data;
    const base = slot * this.maxQuantum * nCh;
    this.stamps[slot] = frame0;
    this.counts[slot] = n;
    for (let c = 0; c < nCh; c++) {
      const src = channels[c];
      const m = src ? Math.max(0, Math.min(n, src.length - off)) : 0;
      let i = base + c;
      for (let k = 0; k < m; k++, i += nCh) data[i] = src[off + k];
      for (let k = m; k < n; k++, i += nCh) data[i] = 0;
    }
    Atomics.store(ctrl, RING.WRITE_SEQ, (w + 1) | 0); // publishes the slot
    return true;
  }
}

/** Consumer side (the follower worker). */
export class SlotRingReader extends RingBase {
  /**
   * Process every published slot in order, then release them. `fn` gets a view of the slot's
   * interleaved samples (`n × nCh`, channel 0 = instrument, 1 = backing tap) that is valid only
   * during the call. Gap detection is the caller's job: compare each `frame0` with the expected
   * next frame.
   * @param {(frame0: number, interleaved: Float32Array, n: number) => void} fn
   * @returns {number} slots processed
   */
  drain(fn) {
    const ctrl = this.ctrl;
    const r = Atomics.load(ctrl, RING.READ_SEQ);
    const w = Atomics.load(ctrl, RING.WRITE_SEQ);
    const count = (w - r) | 0;
    const stride = this.maxQuantum * this.nCh;
    let i = 0;
    try {
      for (; i < count; i++) {
        const slot = (r + i) & this.mask;
        const n = this.counts[slot];
        const base = slot * stride;
        fn(this.stamps[slot], this.data.subarray(base, base + n * this.nCh), n);
      }
    } finally {
      // On a throw, the failing slot counts as consumed so a bad slot cannot wedge the ring.
      const consumed = i < count ? i + 1 : count;
      Atomics.store(ctrl, RING.READ_SEQ, (r + consumed) | 0);
    }
    return count;
  }
}
