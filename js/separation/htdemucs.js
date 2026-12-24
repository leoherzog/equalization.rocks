// Pure DSP for HTDemucs-6s (ARCHITECTURE.md §2.7, §5.3) [SEP §3].
// Restates the STFT/iSTFT conventions of demucs `htdemucs.py` (`_spec`, `_ispec`) and `spec.py`
// (torch.stft/istft, periodic Hann, normalized=True, center=True) (MIT), and the real-valued output
// layout of StemSplit demucs-onnx `export/patch.py` (`_ispec_real`, `_mask_real`; PyPI 0.3.5, MIT)
// that yanivbl/stem-splitter-htdemucs-6s @ c418299614350c266011295e85c46dd3b3858529 cuts before its
// iSTFT. No code was copied.
// Pure module: no browser globals.
// The Mixer's separation-worker.js imports this file, so nothing it imports may need JSON modules.

import { RealFFT } from '../dsp/fft.js';
import { hann } from '../dsp/window.js';
import { reflectIndex, transposePlane as transpose, HT_SEGMENT } from './ola.js';

/**
 * HTDemucs-6s constants [SEP §3]:
 * - `L` samples per segment, `NFFT`/`HOP` of the STFT, `NB` bins (Nyquist kept, zero), `NT` frames
 *   (2 zero frames on each side)
 * - `PAD` = `_spec`'s re-pad (hop/2·3), `CTR` = torch's centre pad (nfft/2), `OFF` = PAD + CTR, the
 *   position of output sample 0 in the raw overlap-add buffer of `OLA_LEN` samples
 * - `LE` = frames kept by `_spec` (ceil(L/HOP)), `S` sources, `C` channels
 */
export const HT = Object.freeze({
  SR: 44100,
  L: HT_SEGMENT,
  NFFT: 4096,
  HOP: 1024,
  NB: 2049,
  NT: 340,
  PAD: 1536,
  CTR: 2048,
  OFF: 3584,
  LE: 336,
  OLA_LEN: 339 * 1024 + 4096,
  S: 6,
  C: 2,
});

/** Output names of the yanivbl core graph and kramp's full graph. */
export const HT_IO = Object.freeze({
  input: 'mix',
  spec: '/Pad_2_output_0',
  time: '/Add_4_output_0',
  stems: 'stems',
});

/**
 * Whole-track statistics of the mono mean `(x0 + x1)/2` (`demucs.api`): mean and unbiased standard
 * deviation plus 1e-8 [SEP §3 step 1], accumulated in float64.
 * @param {ArrayLike<number>} x0
 * @param {ArrayLike<number>} x1
 * @param {number} [n] frames (defaults to x0.length)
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
 * The model input of the segment starting at `start`: planar `[ch0 L | ch1 L]`, normalised as
 * `(x − mu)/sigma`, zero after the end of the track [SEP §3 step 4].
 * @param {ArrayLike<number>[]} x the two channels of the (int16-quantised) mix
 * @param {number} start
 * @param {number} [L]
 * @param {{mu: number, sigma: number}} [norm]
 * @param {Float32Array} [out] length 2L
 * @param {number} [N] track length (defaults to x[0].length)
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

/**
 * The JS iSTFT of the frequency branch plus the time branch [SEP §3 steps 5–6]: for every source and
 * channel, `X[k] = Z_re + i·Z_im` (k = 0 … 2048), `frame = irfft4096(X·64)·hann`, overlap-added at
 * `t·HOP`, divided by the Hann² envelope, read from `OFF`, plus `XT`. 4,080 inverse FFTs per 6-source
 * segment, in float64.
 */
export class HtIstft {
  /** @param {{sources?: number}} [opts] number of sources in `Z`/`XT` (6 for the model) */
  constructor({ sources = HT.S } = {}) {
    const { NFFT, HOP, NB, NT, OLA_LEN, OFF, L } = HT;
    this.sources = sources;
    this.fft = new RealFFT(NFFT);
    const w = hann(NFFT);
    /** 64 × periodic Hann (×√4096 undoes normalized=True). */
    this.win64 = new Float64Array(NFFT);
    for (let n = 0; n < NFFT; n++) this.win64[n] = 64 * w[n];
    const env = new Float64Array(OLA_LEN);
    for (let t = 0; t < NT; t++) for (let n = 0; n < NFFT; n++) env[t * HOP + n] += w[n] * w[n];
    /** 1 / envelope over the output range `[OFF, OFF + L)`. */
    this.invEnv = new Float64Array(L);
    for (let i = 0; i < L; i++) this.invEnv[i] = 1 / env[OFF + i];
    this.re = new Float32Array(NB * NT);
    this.im = new Float32Array(NB * NT);
    this.frame = new Float64Array(NFFT);
    this.y = new Float64Array(OLA_LEN);
  }

  /**
   * @param {Float32Array} Z `[1, S, C, 2, NB, NT]` (axis 3: re, im)
   * @param {Float32Array|null} XT `[1, S, C, L]`, or null for no time branch
   * @param {Float32Array[][]} [out] `out[s][c]`, each at least L samples (allocated when omitted)
   * @returns {Float32Array[][]}
   */
  run(Z, XT, out) {
    const res = this.#prepare(Z, XT, out);
    for (let s = 0; s < this.sources; s++) for (let c = 0; c < HT.C; c++) this.#stem(Z, XT, s, c, res[s][c]);
    return res;
  }

  /**
   * `run` in slices of one source, awaiting `pause()` before each, so that a model run in flight on the
   * same thread (ORT's WebGPU EP continues through promise callbacks) can make progress meanwhile.
   * @param {Float32Array} Z
   * @param {Float32Array|null} XT
   * @param {Float32Array[][]|undefined} out
   * @param {() => Promise<unknown>} pause
   * @returns {Promise<Float32Array[][]>}
   */
  async runAsync(Z, XT, out, pause) {
    const res = this.#prepare(Z, XT, out);
    for (let s = 0; s < this.sources; s++) {
      await pause();
      for (let c = 0; c < HT.C; c++) this.#stem(Z, XT, s, c, res[s][c]);
    }
    return res;
  }

  /** @param {Float32Array} Z @param {Float32Array|null} XT @param {Float32Array[][]|undefined} out */
  #prepare(Z, XT, out) {
    const { NB, NT, L, C } = HT;
    const S = this.sources;
    const plane = NB * NT;
    if (Z.length < S * C * 2 * plane) throw new RangeError(`HtIstft: Z has ${Z.length} values, need ${S * C * 2 * plane}`);
    if (XT && XT.length < S * C * L) throw new RangeError(`HtIstft: XT has ${XT.length} values, need ${S * C * L}`);
    return out ?? Array.from({ length: S }, () => [new Float32Array(L), new Float32Array(L)]);
  }

  /**
   * iSTFT of source s, channel c into `dst` (L samples), plus the time branch.
   * @param {Float32Array} Z @param {Float32Array|null} XT @param {number} s @param {number} c @param {Float32Array} dst
   */
  #stem(Z, XT, s, c, dst) {
    const { NB, NT, HOP, NFFT, OFF, L, C } = HT;
    const plane = NB * NT;
    const { re, im, frame, y, win64, invEnv, fft } = this;
    const reBase = ((s * C + c) * 2) * plane;
    transpose(Z, reBase, NB, NT, re);
    transpose(Z, reBase + plane, NB, NT, im);
    y.fill(0);
    for (let t = 0; t < NT; t++) {
      const fr = re.subarray(t * NB, t * NB + NB);
      const fi = im.subarray(t * NB, t * NB + NB);
      let any = false;
      for (let k = 0; k < NB; k++) if (fr[k] !== 0 || fi[k] !== 0) { any = true; break; }
      if (!any) continue; // _ispec's zero frames contribute nothing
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
 * JS `_spec` of one segment, laid out like the model's `Z` output for a single source (`[1, 1, C, 2,
 * NB, NT]`), for iSTFT self-test 1 [SEP §3 self-tests]: reflect-pad by `PAD` and `PAD + LE·HOP − L`,
 * Hann STFT × 1/64 with centred reflect padding, drop the Nyquist bin (left zero), keep frames 2 … 337
 * (frames 0, 1, 338, 339 left zero, as `_ispec` pads them).
 * Dropping the Nyquist bin loses whatever the input has at 22,050 Hz, so the round trip is exact only for
 * inputs without content there (music; not white noise). `keepNyquist: true` keeps that bin, which makes
 * the round trip exact for any input (a check of every other convention).
 * @param {ArrayLike<number>[]} x two channels of L samples
 * @param {{keepNyquist?: boolean}} [opts]
 * @returns {Float32Array}
 */
export function specForSelfTest(x, { keepNyquist = false } = {}) {
  const { L, NFFT, HOP, NB, NT, PAD, CTR, LE, C } = HT;
  const P = LE * HOP + 2 * PAD; // 347,136
  const B = P + 2 * CTR; // 351,232
  const fft = new RealFFT(NFFT);
  const w = hann(NFFT);
  const frame = new Float64Array(NFFT);
  const re = new Float64Array(NB);
  const im = new Float64Array(NB);
  const plane = NB * NT;
  const Z = new Float32Array(C * 2 * plane);
  const xp = new Float64Array(P);
  const b = new Float64Array(B);
  for (let c = 0; c < C; c++) {
    const src = x[c];
    for (let j = 0; j < P; j++) xp[j] = src[reflectIndex(j - PAD, L)];
    for (let j = 0; j < B; j++) b[j] = xp[reflectIndex(j - CTR, P)];
    const reBase = c * 2 * plane;
    const imBase = reBase + plane;
    for (let t = 2; t < NT - 2; t++) {
      const o = t * HOP;
      for (let n = 0; n < NFFT; n++) frame[n] = b[o + n] * w[n];
      fft.forward(frame, re, im);
      const nb = keepNyquist ? NB : NB - 1;
      for (let f = 0; f < nb; f++) {
        Z[reBase + f * NT + t] = re[f] / 64;
        Z[imBase + f * NT + t] = im[f] / 64;
      }
    }
  }
  return Z;
}

/**
 * Split kramp's full-graph `stems` output (`[1, S, C, L]`, iSTFT already in the graph) into
 * `out[s][c]` copies [SEP §1 "Reference and safety net"].
 * @param {Float32Array} data
 * @param {Float32Array[][]} [out]
 * @param {number} [sources]
 * @returns {Float32Array[][]}
 */
export function stemsFromFull(data, out, sources = HT.S) {
  const { L, C } = HT;
  if (data.length < sources * C * L) throw new RangeError(`stemsFromFull: ${data.length} values, need ${sources * C * L}`);
  const res = out ?? Array.from({ length: sources }, () => [new Float32Array(L), new Float32Array(L)]);
  for (let s = 0; s < sources; s++) for (let c = 0; c < C; c++) res[s][c].set(data.subarray((s * C + c) * L, (s * C + c + 1) * L));
  return res;
}

/**
 * SNR in dB of `est` against `ref` over both channels of one stem, over the first `n` samples:
 * `10·log10(max(Σ ref², floorEnergy) / Σ (ref − est)²)`. Identical inputs (including two silent ones)
 * give +Infinity. `floorEnergy` (default 0: the plain SNR) keeps near-silent stems from failing on
 * irrelevant differences; see STEM_SNR_FLOOR_DB in policy.js.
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
