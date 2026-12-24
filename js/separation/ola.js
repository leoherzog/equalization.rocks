// Overlap-add bookkeeping shared by both separation models (ARCHITECTURE.md §2.7, §5.3).
// Restates the segment schedules and weights of demucs `apply.py` `apply_model` (overlap 0.25,
// transition_power 1; MIT) [SEP §3 steps 2–3] and of Music-Source-Separation-Training
// `utils/model_utils.py` `demix` @ 84b1eac0887756b4f1a9d7a1ff49105939749ed2 (MIT), with the two
// departures that @audio/neural-separate 0.7.1 `separate.js` documents (stop at the first segment that
// reaches the end; first/last fades per segment) [SEP §4 steps 2, 7]. No code was copied.
// Pure module: no browser globals.
// The Mixer's separation-worker.js imports this file, so nothing it imports may need JSON modules.

/** HTDemucs-6s segment length: 7.8 s at 44.1 kHz [SEP §2]. */
export const HT_SEGMENT = 343980;
/** SCNet segment length: 11 s at 44.1 kHz [SEP §4]. */
export const SC_SEGMENT = 485100;

/**
 * numpy/torch `reflect` padding index: mirrors without repeating the edge sample (period 2(n − 1)),
 * for any distance outside `[0, n)`.
 * @param {number} i
 * @param {number} n
 * @returns {number}
 */
export function reflectIndex(i, n) {
  if (n <= 1) return 0;
  const period = 2 * (n - 1);
  let j = i % period;
  if (j < 0) j += period;
  return j < n ? j : period - j;
}

/**
 * @typedef {{ starts: number[], L: number, stride: number }} HtSchedule
 */

/**
 * HTDemucs segment starts: `stride = floor(0.75·L)`, starting at 0, stopping at the first segment
 * that reaches the end (`s + L ≥ N`) [SEP §3 step 2]. `N = 10,584,000` (4 min) gives 41 segments.
 * @param {number} N track length in frames (≥ 1)
 * @param {number} [L]
 * @returns {HtSchedule}
 */
export function htdemucsSchedule(N, L = HT_SEGMENT) {
  checkLength(N, 'htdemucsSchedule');
  const stride = Math.floor(0.75 * L);
  const starts = [];
  for (let s = 0; ; s += stride) {
    starts.push(s);
    if (s + L >= N) break;
  }
  return { starts, L, stride };
}

/** @type {Map<number, Float64Array>} */
const htWeightCache = new Map();

/**
 * Triangular overlap-add weight of `apply_model` (`transition_power = 1`): `w[k] = (k + 1)/half` for
 * `k < half`, else `(L − k)/half`, with `half = floor(L/2)`; never 0 [SEP §3 step 3]. Cached and
 * shared: do not write into it.
 * @param {number} L
 * @returns {Float64Array}
 */
export function htdemucsWeight(L = HT_SEGMENT) {
  let w = htWeightCache.get(L);
  if (!w) {
    checkLength(L, 'htdemucsWeight');
    const half = Math.floor(L / 2);
    w = new Float64Array(L);
    for (let k = 0; k < L; k++) w[k] = (k < half ? k + 1 : L - k) / half;
    htWeightCache.set(L, w);
  }
  return w;
}

/**
 * @typedef {{ starts: number[], L: number, step: number, border: number, padded: boolean,
 *             M: number, fade: number }} ScSchedule
 *  `starts` are in padded coordinates `[0, M)`; output frame `i` is padded frame `i + border` when
 *  `padded`, else `i` (and `M = N`).
 */

/**
 * SCNet segment schedule [SEP §4 step 2]: `step = floor(L·stepFrac)` (0.5 → 242,550), `border = L − step`;
 * if `N > 2·border` the normalised track is reflect-padded by `border` on each side (`padded`), giving
 * `M = N + 2·border`; starts from 0 by `step`, stopping at the first segment with `s + L ≥ M`;
 * `fade = floor(L/10)`. `N = 10,584,000` gives 45 segments.
 * @param {number} N
 * @param {number} [L]
 * @param {number} [stepFrac]
 * @returns {ScSchedule}
 */
export function scnetSchedule(N, L = SC_SEGMENT, stepFrac = 0.5) {
  checkLength(N, 'scnetSchedule');
  const step = Math.max(1, Math.floor(L * stepFrac));
  const border = L - step;
  const padded = border > 0 && N > 2 * border;
  const M = padded ? N + 2 * border : N;
  const starts = [];
  for (let s = 0; ; s += step) {
    starts.push(s);
    if (s + L >= M) break;
  }
  return { starts, L, step, border: padded ? border : 0, padded, M, fade: Math.floor(L / 10) };
}

/**
 * SCNet overlap-add weight of position `i` in segment `k` of `last + 1` segments [SEP §4 step 7]:
 * 1, ramped up over the first `fade` samples unless `k = 0`, ramped down over the last `fade` samples
 * unless `k = last`. The ramps reach exactly 0 at the segment's first and last sample.
 * @param {number} k
 * @param {number} last index of the last segment
 * @param {number} i position in the segment, `0 ≤ i < L`
 * @param {number} [L]
 * @param {number} [fade]
 * @returns {number}
 */
export function scnetFade(k, last, i, L = SC_SEGMENT, fade = Math.floor(L / 10)) {
  let w = 1;
  if (k > 0 && i < fade) w = i / (fade - 1);
  if (k < last && i >= L - fade) w = Math.min(w, (L - 1 - i) / (fade - 1));
  return w;
}

/**
 * The whole weight vector of SCNet segment `k` (length `L`).
 * @param {number} k
 * @param {number} last
 * @param {number} [L]
 * @param {number} [fade]
 * @returns {Float64Array}
 */
export function scnetWeight(k, last, L = SC_SEGMENT, fade = Math.floor(L / 10)) {
  const w = new Float64Array(L);
  for (let i = 0; i < L; i++) w[i] = scnetFade(k, last, i, L, fade);
  return w;
}

/**
 * Frames (in schedule coordinates) that are final once segments `0 … k` have been added: everything
 * before the next segment's start, or everything when `k` is the last segment.
 * @param {number[]} starts
 * @param {number} k
 * @param {number} total `N` (HTDemucs) or `M` (SCNet)
 * @returns {number}
 */
export function finalFrontier(starts, k, total) {
  return k + 1 < starts.length ? starts[k + 1] : total;
}

/**
 * Weighted overlap-add over a sliding window, so that memory stays at about `L + strideMax` frames
 * per stream however long the track is. Frames are absolute (schedule coordinates). Every frame from
 * `base` on is live until `finalizeUntil` moves `base` past it.
 *
 * Accumulators are float32 (a frame sums at most two weighted contributions); the weight sum, shared
 * by all streams, is float64. Usage per segment: `addWeight(start, w, n)` once, `add(stream, start,
 * data, w, n)` per stream, then `finalizeUntil(frontier, cb)`.
 */
export class SlidingAccumulator {
  /**
   * @param {number} nStreams for example 12 (6 stems × 2 channels)
   * @param {number} L segment length
   * @param {number} strideMax largest distance between consecutive segment starts
   * @param {number} [base] first live frame (the first segment's start; on resume the restarted segment's)
   */
  constructor(nStreams, L, strideMax, base = 0) {
    if (!Number.isInteger(nStreams) || nStreams < 1) throw new RangeError(`SlidingAccumulator: bad nStreams ${nStreams}`);
    checkLength(L, 'SlidingAccumulator L');
    checkLength(strideMax, 'SlidingAccumulator strideMax');
    if (!Number.isInteger(base) || base < 0) throw new RangeError(`SlidingAccumulator: bad base ${base}`);
    this.nStreams = nStreams;
    this.L = L;
    /** Window length in frames. */
    this.cap = L + strideMax;
    /** First live (not yet finalized) frame. */
    this.base = base;
    /** @type {Float32Array[]} */
    this.acc = Array.from({ length: nStreams }, () => new Float32Array(this.cap));
    this.wsum = new Float64Array(this.cap);
  }

  /** @param {number} start @param {number} n */
  #offset(start, n) {
    const o = start - this.base;
    if (!Number.isInteger(start) || o < 0) throw new RangeError(`SlidingAccumulator: start ${start} is before the live frame ${this.base}`);
    if (o + n > this.cap) throw new RangeError(`SlidingAccumulator: [${start}, ${start + n}) exceeds the window [${this.base}, ${this.base + this.cap})`);
    return o;
  }

  /**
   * Add a segment's weights to the shared weight sum (once per segment, not per stream).
   * @param {number} start absolute frame of `weight[0]`
   * @param {ArrayLike<number>} weight
   * @param {number} [n] samples to add (≤ weight.length)
   */
  addWeight(start, weight, n = weight.length) {
    const o = this.#offset(start, n);
    const ws = this.wsum;
    for (let i = 0; i < n; i++) ws[o + i] += weight[i];
  }

  /**
   * `acc[stream][start + i] += data[i]·weight[i]` for `i < n`.
   * @param {number} stream
   * @param {number} start
   * @param {ArrayLike<number>} data
   * @param {ArrayLike<number>} weight
   * @param {number} [n]
   */
  add(stream, start, data, weight, n = data.length) {
    const o = this.#offset(start, n);
    const a = this.acc[stream];
    if (!a) throw new RangeError(`SlidingAccumulator: no stream ${stream}`);
    for (let i = 0; i < n; i++) a[o + i] += data[i] * weight[i];
  }

  /**
   * Finalize frames `[base, frame)`: every stream is normalised in place (`acc / wsum`, 0 where the
   * weight sum is 0), then `cb(stream, base, data)` is called for each stream in order, then the window
   * slides to `frame`. `data` (a Float32Array of `frame − base` samples) is valid only until this call
   * returns; the callback may modify it. Returns the number of frames finalized.
   * @param {number} frame
   * @param {(stream: number, frame0: number, data: Float32Array) => void} cb
   * @returns {number}
   */
  finalizeUntil(frame, cb) {
    const n = frame - this.base;
    if (n <= 0) return 0;
    if (n > this.cap) throw new RangeError(`SlidingAccumulator: cannot finalize ${n} frames (window ${this.cap})`);
    const ws = this.wsum;
    for (const a of this.acc) {
      for (let i = 0; i < n; i++) {
        const w = ws[i];
        a[i] = w > 0 ? a[i] / w : 0;
      }
    }
    const frame0 = this.base;
    for (let s = 0; s < this.nStreams; s++) cb(s, frame0, this.acc[s].subarray(0, n));
    for (const a of this.acc) {
      a.copyWithin(0, n);
      a.fill(0, this.cap - n);
    }
    ws.copyWithin(0, n);
    ws.fill(0, this.cap - n);
    this.base = frame;
    return n;
  }
}

/**
 * Copy the plane `src[off … off + rows·cols)` (row-major `rows × cols`) into `dst` as row-major
 * `cols × rows` (its transpose), in cache-friendly tiles. Used to turn the models' `[bin, frame]`
 * spectrogram planes into frame-major rows and back.
 * @param {ArrayLike<number>} src
 * @param {number} off
 * @param {number} rows
 * @param {number} cols
 * @param {Float32Array|Float64Array} dst at least rows·cols long
 * @param {number} [dstOff]
 */
export function transposePlane(src, off, rows, cols, dst, dstOff = 0) {
  const B = 32;
  for (let r0 = 0; r0 < rows; r0 += B) {
    const r1 = Math.min(rows, r0 + B);
    for (let c0 = 0; c0 < cols; c0 += B) {
      const c1 = Math.min(cols, c0 + B);
      for (let r = r0; r < r1; r++) {
        const s = off + r * cols;
        for (let c = c0; c < c1; c++) dst[dstOff + c * rows + r] = src[s + c];
      }
    }
  }
}

/**
 * @param {number} n
 * @param {string} what
 */
function checkLength(n, what) {
  if (!Number.isInteger(n) || n < 1) throw new RangeError(`${what}: length must be a positive integer, got ${n}`);
}
