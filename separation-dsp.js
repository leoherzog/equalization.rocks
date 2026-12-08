// Pure DSP for splitting a song with HTDemucs-6s: the segment schedule and its overlap-add weights, whole-song
// normalisation, the model input, and the JS iSTFT that turns the model's spectrogram output into stems. No browser
// globals at import, so Node can load it.
// Ported from the session project's js/separation/htdemucs.js, ola.js and js/dsp/fft.js, which restate demucs
// `htdemucs.py`, `spec.py` and `apply.py` (Meta, MIT) and the StemSplit demucs-onnx output layout (MIT) that
// yanivbl/stem-splitter-htdemucs-6s cuts before its iSTFT.

import FFT from './vendor/fft.js/4.0.4/fft.mjs';

/**
 * HTDemucs-6s constants. `L` samples per segment (7.8 s), `STRIDE` between segment starts (0.75 L), `NFFT` and `HOP`
 * of the STFT, `NB` bins (Nyquist kept, always zero), `NT` frames (two zero frames on each side), `OFF` the position of
 * output sample 0 in the raw overlap-add buffer of `OLA_LEN` samples (the model's re-pad of 1536 plus torch's centre
 * pad of 2048), `S` stems, `C` channels.
 */
export const HT = Object.freeze({
  SR: 44100,
  L: 343980,
  STRIDE: 257985,
  NFFT: 4096,
  HOP: 1024,
  NB: 2049,
  NT: 340,
  OFF: 3584,
  OLA_LEN: 339 * 1024 + 4096,
  S: 6,
  C: 2,
});

/** Input and output names of the yanivbl core graph: the frequency branch before its iSTFT, and the time branch. */
export const HT_IO = Object.freeze({ input: 'mix', spec: '/Pad_2_output_0', time: '/Add_4_output_0' });

/** The model's stem order, which is also the order of the stems in every output. */
export const STEMS = Object.freeze(['drums', 'bass', 'other', 'vocals', 'guitar', 'piano']);

// --- Schedule and weights ---

/**
 * Segment starts of `apply_model`: from 0 in steps of `STRIDE`, stopping at the first segment that reaches the end.
 * A 4-minute song (10,584,000 frames) gives 41 segments.
 * @param {number} N song length in frames
 * @returns {number[]}
 */
export function segmentStarts(N) {
  checkLength(N, 'segmentStarts');
  const starts = [];
  for (let s = 0; ; s += HT.STRIDE) {
    starts.push(s);
    if (s + HT.L >= N) break;
  }
  return starts;
}

/**
 * Frames that are final once segments 0 … k have been added: everything before the next segment's start, or the whole
 * song after the last segment.
 * @param {number[]} starts
 * @param {number} k
 * @param {number} N
 */
export function finalFrontier(starts, k, N) {
  return k + 1 < starts.length ? starts[k + 1] : N;
}

let weight = null;

/**
 * Triangular overlap-add weight of `apply_model` (`transition_power` 1): `(k + 1) / half` below `half = floor(L / 2)`,
 * else `(L − k) / half`, never 0. Cached and shared, so treat it as read-only.
 * @returns {Float64Array}
 */
export function overlapWeight() {
  if (!weight) {
    const { L } = HT;
    const half = Math.floor(L / 2);
    weight = new Float64Array(L);
    for (let k = 0; k < L; k++) weight[k] = (k < half ? k + 1 : L - k) / half;
  }
  return weight;
}

// --- Model input ---

/**
 * Whole-song statistics of the mono mean `(x0 + x1) / 2`, as `demucs.api` takes them: the mean, and the unbiased
 * standard deviation plus 1e-8, accumulated in float64.
 * @param {ArrayLike<number>} x0
 * @param {ArrayLike<number>} x1
 * @param {number} [n] frames
 * @returns {{mu: number, sigma: number}}
 */
export function trackStats(x0, x1, n = x0.length) {
  if (!(n > 0)) return { mu: 0, sigma: 1 };
  let s = 0;
  for (let i = 0; i < n; i++) s += (x0[i] + x1[i]) * 0.5;
  const mu = s / n;
  let q = 0;
  for (let i = 0; i < n; i++) {
    const d = (x0[i] + x1[i]) * 0.5 - mu;
    q += d * d;
  }
  return { mu, sigma: Math.sqrt(q / Math.max(1, n - 1)) + 1e-8 };
}

/**
 * The model input of the segment that starts at `start`: planar `[ch0 L | ch1 L]`, normalised as `(x − mu) / sigma`,
 * and zero past the end of the song.
 * @param {ArrayLike<number>[]} x the song's two channels
 * @param {number} start
 * @param {number} [L]
 * @param {{mu: number, sigma: number}} [norm]
 * @param {Float32Array} [out] 2L samples
 * @param {number} [N] song length in frames
 * @returns {Float32Array}
 */
export function segmentInput(x, start, L = HT.L, norm = { mu: 0, sigma: 1 }, out = new Float32Array(2 * L), N = x[0].length) {
  const len = Math.max(0, Math.min(L, N - start));
  const { mu, sigma } = norm;
  for (let c = 0; c < 2; c++) {
    const src = x[c];
    const base = c * L;
    for (let i = 0; i < len; i++) out[base + i] = (src[start + i] - mu) / sigma;
    out.fill(0, base + len, base + L);
  }
  return out;
}

// --- Inverse FFT ---

const ffts = new Map();

/** The vendored complex FFT of size `n`, cached per size. Its complex arrays interleave `[re0, im0, re1, im1, …]`. */
function complexFFT(n) {
  let f = ffts.get(n);
  if (!f) ffts.set(n, (f = new FFT(n)));
  return f;
}

/**
 * Inverse real FFT of size `n` (a power of two ≥ 4), as numpy's `irfft`: it packs the Hermitian half spectrum into one
 * complex FFT of size n/2. An instance owns scratch buffers, so it runs one call at a time.
 */
export class RealFFT {
  /** @param {number} n */
  constructor(n) {
    if (!Number.isInteger(n) || n < 4 || (n & (n - 1)) !== 0) throw new RangeError(`RealFFT: size must be a power of two ≥ 4, got ${n}`);
    const h = n >> 1;
    this.n = n;
    this.half = complexFFT(h);
    this.z = new Float64Array(2 * h);
    this.zt = new Float64Array(2 * h);
    this.cos = new Float64Array(h);
    this.sin = new Float64Array(h);
    for (let k = 0; k < h; k++) {
      this.cos[k] = Math.cos((2 * Math.PI * k) / n);
      this.sin[k] = Math.sin((2 * Math.PI * k) / n);
    }
  }

  /**
   * Inverse transform of the half spectrum `X[0 … n/2]` into `n` real samples, scaled by 1/n. The imaginary parts of
   * the DC and Nyquist bins are ignored.
   * @param {ArrayLike<number>} re
   * @param {ArrayLike<number>} im
   * @param {Float32Array|Float64Array} [out] n samples
   * @returns {Float32Array|Float64Array}
   */
  inverse(re, im, out) {
    const n = this.n;
    const h = n >> 1;
    if (re.length < h + 1 || im.length < h + 1) throw new RangeError(`RealFFT.inverse: input arrays need ${h + 1} bins`);
    const y = out ?? new Float64Array(n);
    if (y.length < n) throw new RangeError(`RealFFT.inverse: output needs ${n} samples`);
    const { z, cos: cs, sin: sn } = this;
    // Z[k] = E[k] + i·O[k], with E[k] = (X[k] + X*[h−k]) / 2 and O[k] = (X[k] − X*[h−k]) / 2 · e^(+2πik/n), where E and
    // O are the half-size spectra of the even and odd samples.
    for (let k = 0; k < h; k++) {
      const ar = re[k];
      const ai = k === 0 ? 0 : im[k];
      const br = re[h - k];
      const bi = k === 0 ? 0 : -im[h - k];
      const er = 0.5 * (ar + br);
      const ei = 0.5 * (ai + bi);
      const dr = 0.5 * (ar - br);
      const di = 0.5 * (ai - bi);
      const or = dr * cs[k] - di * sn[k];
      const oi = dr * sn[k] + di * cs[k];
      z[2 * k] = er - oi;
      z[2 * k + 1] = ei + or;
    }
    const zt = this.zt;
    this.half.inverseTransform(zt, z); // includes the 1/h scale
    for (let m = 0; m < h; m++) {
      y[2 * m] = zt[2 * m];
      y[2 * m + 1] = zt[2 * m + 1];
    }
    return y;
  }
}

/** Periodic Hann window `0.5 − 0.5·cos(2πk/n)` in float64, the STFT window of torch. */
function hann(n) {
  const w = new Float64Array(n);
  for (let k = 0; k < n; k++) w[k] = 0.5 - 0.5 * Math.cos((2 * Math.PI * k) / n);
  return w;
}

// --- iSTFT ---

/**
 * The JS iSTFT of the model's frequency branch, plus its time branch. For every stem and channel,
 * `X[k] = Z_re + i·Z_im` (k = 0 … 2048), each frame is `irfft4096(X · 64) · hann`, overlap-added at `t · HOP`, divided
 * by the Hann² envelope, read from `OFF`, and added to `XT`. That is 4,080 inverse FFTs per segment, in float64.
 */
export class HtIstft {
  constructor() {
    const { NFFT, HOP, NB, NT, OLA_LEN, OFF, L } = HT;
    this.fft = new RealFFT(NFFT);
    const w = hann(NFFT);
    // 64 × the window: ×√4096 undoes torch's normalized=True.
    this.win64 = new Float64Array(NFFT);
    for (let n = 0; n < NFFT; n++) this.win64[n] = 64 * w[n];
    const env = new Float64Array(OLA_LEN);
    for (let t = 0; t < NT; t++) for (let n = 0; n < NFFT; n++) env[t * HOP + n] += w[n] * w[n];
    // 1 / envelope over the output range [OFF, OFF + L).
    this.invEnv = new Float64Array(L);
    for (let i = 0; i < L; i++) this.invEnv[i] = 1 / env[OFF + i];
    this.re = new Float32Array(NB * NT);
    this.im = new Float32Array(NB * NT);
    this.frame = new Float64Array(NFFT);
    this.y = new Float64Array(OLA_LEN);
  }

  /**
   * @param {Float32Array} Z `[1, S, C, 2, NB, NT]`, axis 3 holding re and im
   * @param {Float32Array|null} XT `[1, S, C, L]`, or null for no time branch
   * @param {Float32Array[][]} [out] `out[s][c]`, each at least L samples
   * @returns {Float32Array[][]}
   */
  run(Z, XT, out) {
    const res = this.#prepare(Z, XT, out);
    for (let s = 0; s < HT.S; s++) for (let c = 0; c < HT.C; c++) this.#stem(Z, XT, s, c, res[s][c]);
    return res;
  }

  /**
   * `run` one stem at a time, awaiting `pause()` before each, so a model run in flight on the same thread can make
   * progress meanwhile: ORT's WebGPU backend continues through promise callbacks.
   * @param {Float32Array} Z
   * @param {Float32Array|null} XT
   * @param {Float32Array[][]|undefined} out
   * @param {() => Promise<unknown>} pause
   * @returns {Promise<Float32Array[][]>}
   */
  async runAsync(Z, XT, out, pause) {
    const res = this.#prepare(Z, XT, out);
    for (let s = 0; s < HT.S; s++) {
      await pause();
      for (let c = 0; c < HT.C; c++) this.#stem(Z, XT, s, c, res[s][c]);
    }
    return res;
  }

  #prepare(Z, XT, out) {
    const { NB, NT, L, S, C } = HT;
    const plane = NB * NT;
    if (Z.length < S * C * 2 * plane) throw new RangeError(`HtIstft: Z has ${Z.length} values, need ${S * C * 2 * plane}`);
    if (XT && XT.length < S * C * L) throw new RangeError(`HtIstft: XT has ${XT.length} values, need ${S * C * L}`);
    return out ?? Array.from({ length: S }, () => [new Float32Array(L), new Float32Array(L)]);
  }

  /** iSTFT of stem s, channel c into `dst` (L samples), plus the time branch. */
  #stem(Z, XT, s, c, dst) {
    const { NB, NT, HOP, NFFT, OFF, L, C } = HT;
    const plane = NB * NT;
    const { re, im, frame, y, win64, invEnv, fft } = this;
    const reBase = ((s * C + c) * 2) * plane;
    transposePlane(Z, reBase, NB, NT, re);
    transposePlane(Z, reBase + plane, NB, NT, im);
    y.fill(0);
    for (let t = 0; t < NT; t++) {
      const fr = re.subarray(t * NB, t * NB + NB);
      const fi = im.subarray(t * NB, t * NB + NB);
      let any = false;
      for (let k = 0; k < NB; k++) {
        if (fr[k] !== 0 || fi[k] !== 0) {
          any = true;
          break;
        }
      }
      if (!any) continue; // the model's zero-padded frames add nothing
      fft.inverse(fr, fi, frame);
      const o = t * HOP;
      for (let n = 0; n < NFFT; n++) y[o + n] += frame[n] * win64[n];
    }
    const tb = (s * C + c) * L;
    if (XT) for (let i = 0; i < L; i++) dst[i] = XT[tb + i] + y[OFF + i] * invEnv[i];
    else for (let i = 0; i < L; i++) dst[i] = y[OFF + i] * invEnv[i];
  }
}

/**
 * Copies the row-major `rows × cols` plane at `src[off …]` into `dst` as its transpose, in cache-friendly tiles. It
 * turns the model's `[bin, frame]` planes into frame-major rows.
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

// --- Overlap-add ---

/**
 * Weighted overlap-add over a sliding window, so memory stays at about `L + strideMax` frames per stream however long
 * the song is. Frames are absolute, and every frame from `base` on stays live until `finalizeUntil` moves past it.
 * The accumulators are float32, since a frame sums at most two weighted contributions; the weight sum, shared by every
 * stream, is float64. Per segment: `addWeight(start, w, n)` once, `add(stream, start, data, w, n)` per stream, then
 * `finalizeUntil(frontier, cb)`.
 */
export class SlidingAccumulator {
  /**
   * @param {number} nStreams 12 for 6 stems × 2 channels
   * @param {number} L segment length
   * @param {number} strideMax largest distance between consecutive segment starts
   * @param {number} [base] first live frame
   */
  constructor(nStreams, L, strideMax, base = 0) {
    if (!Number.isInteger(nStreams) || nStreams < 1) throw new RangeError(`SlidingAccumulator: bad nStreams ${nStreams}`);
    checkLength(L, 'SlidingAccumulator L');
    checkLength(strideMax, 'SlidingAccumulator strideMax');
    if (!Number.isInteger(base) || base < 0) throw new RangeError(`SlidingAccumulator: bad base ${base}`);
    this.nStreams = nStreams;
    this.L = L;
    this.cap = L + strideMax;
    this.base = base;
    this.acc = Array.from({ length: nStreams }, () => new Float32Array(this.cap));
    this.wsum = new Float64Array(this.cap);
  }

  #offset(start, n) {
    const o = start - this.base;
    if (!Number.isInteger(start) || o < 0) throw new RangeError(`SlidingAccumulator: start ${start} is before the live frame ${this.base}`);
    if (o + n > this.cap) throw new RangeError(`SlidingAccumulator: [${start}, ${start + n}) exceeds the window [${this.base}, ${this.base + this.cap})`);
    return o;
  }

  /**
   * Adds a segment's weights to the shared weight sum, once per segment.
   * @param {number} start absolute frame of `weight[0]`
   * @param {ArrayLike<number>} weight
   * @param {number} [n] samples to add
   */
  addWeight(start, weight, n = weight.length) {
    const o = this.#offset(start, n);
    const ws = this.wsum;
    for (let i = 0; i < n; i++) ws[o + i] += weight[i];
  }

  /**
   * `acc[stream][start + i] += data[i] · weight[i]` for `i < n`.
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
   * Finalizes frames `[base, frame)`: every stream is normalised in place (`acc / wsum`, 0 where the weight sum is
   * 0), `cb(stream, base, data)` runs for each stream in order, and the window slides to `frame`. `data` is valid only
   * until this call returns, and the callback may modify it. Returns the number of frames finalized.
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

// --- Checks ---

/**
 * SNR in dB of `est` against `ref` over both channels of one stem and the first `n` samples:
 * `10·log10(max(Σ ref², floorEnergy) / Σ (ref − est)²)`. Identical inputs, silent ones included, give +Infinity. The
 * floor keeps a near-silent stem from failing on differences nobody could hear.
 * @param {ArrayLike<number>[]} ref
 * @param {ArrayLike<number>[]} est
 * @param {number} [n]
 * @param {number} [floorEnergy]
 * @returns {number}
 */
export function stemSnrDb(ref, est, n = ref[0].length, floorEnergy = 0) {
  let s = 0;
  let e = 0;
  for (let c = 0; c < ref.length; c++) {
    const r = ref[c];
    const x = est[c];
    for (let i = 0; i < n; i++) {
      const d = r[i] - x[i];
      s += r[i] * r[i];
      e += d * d;
    }
  }
  if (e === 0) return Infinity;
  return 10 * Math.log10(Math.max(s, floorEnergy) / e);
}

/**
 * Index of the first NaN or ±Infinity in `data`, or −1 when every value is finite.
 * @param {ArrayLike<number>} data
 */
export function firstNonFinite(data) {
  for (let i = 0; i < data.length; i++) {
    const v = data[i];
    if (!(v - v === 0)) return i;
  }
  return -1;
}

function checkLength(n, what) {
  if (!Number.isInteger(n) || n < 1) throw new RangeError(`${what}: length must be a positive integer, got ${n}`);
}
