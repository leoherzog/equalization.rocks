// Pure DSP for SCNet (audiojs/scnet `scnet.int8.onnx`) (ARCHITECTURE.md §2.7, §5.3) [SEP §4].
// Restates the STFT/iSTFT of Music-Source-Separation-Training `models/scnet/scnet.py` `SCNet.forward`
// @ 84b1eac0887756b4f1a9d7a1ff49105939749ed2 (torch.stft without a window, normalized=True,
// center=True, reflect; MIT) and the segment input of @audio/neural-separate 0.7.1 `separate.js`
// `separateComplex`/`complexSegment` (MIT). No code was copied.
// Pure module: no browser globals.

import { RealFFT } from '../dsp/fft.js';
import { reflectIndex, transposePlane, SC_SEGMENT } from './ola.js';

/**
 * SCNet constants [SEP §4]: `L` samples per segment, `NFFT`/`HOP`, `NB` bins, `NT` frames, `PADDED` =
 * the length `SCNet.forward` pads a segment to (475·1024), `SCALE` = 1/√NFFT (normalized=True), `CTR`
 * = the centre pad, `S` sources (drums, bass, other, vocals).
 */
export const SC = Object.freeze({
  L: SC_SEGMENT,
  NFFT: 4096,
  HOP: 1024,
  NB: 2049,
  NT: 476,
  PADDED: 486400,
  SCALE: 1 / 64,
  CTR: 2048,
  OLA_LEN: 475 * 1024 + 4096,
  S: 4,
});

/** I/O names of the audiojs graph. */
export const SC_IO = Object.freeze({ input: 'mix_spec', output: 'stems_spec' });

/**
 * The two channels of SCNet segment `start` (padded coordinates) [SEP §4 step 3]: the normalised track,
 * reflect-padded by `border` when the schedule says so; past the end of the padded track the segment is
 * reflected when more than half of it is audio, else zero.
 * @param {ArrayLike<number>[]} x the two channels of the (int16-quantised) mix
 * @param {number} start
 * @param {import('./ola.js').ScSchedule} sched
 * @param {{mu: number, sigma: number}} [norm]
 * @param {Float32Array[]} [out] two arrays of L samples
 * @param {number} [N] track length (defaults to x[0].length)
 * @param {number} [from] when `x` is only a part of the track: its first frame
 * @returns {Float32Array[]}
 */
export function segmentInputScnet(x, start, sched, norm = { mu: 0, sigma: 1 }, out, N = x[0].length, from = 0) {
  const { L, M, border, padded } = sched;
  const res = out ?? [new Float32Array(L), new Float32Array(L)];
  const len = Math.max(0, Math.min(L, M - start));
  const reflectTail = len > L / 2;
  const { mu, sigma } = norm;
  for (let c = 0; c < 2; c++) {
    const src = x[c];
    const dst = res[c];
    const at = padded ? (p) => src[reflectIndex(p - border, N) - from] : (p) => src[p - from];
    for (let i = 0; i < L; i++) {
      if (i < len) dst[i] = (at(start + i) - mu) / sigma;
      else if (reflectTail) dst[i] = (at(start + reflectIndex(i, len)) - mu) / sigma;
      else dst[i] = 0;
    }
  }
  return res;
}

/** @type {{fft: RealFFT, frame: Float64Array, buf: Float64Array, re: Float64Array, im: Float64Array, rows: Float32Array} | null} */
let stftScratch = null;

/**
 * `mix_spec` of one segment [SEP §4 step 4]: each channel zero-padded to `PADDED`, frames of 4096 with
 * centred reflect padding and no window, forward FFT × 1/64. Layout `[1, 4, NB, NT]`, channel order
 * L re, L im, R re, R im.
 * @param {ArrayLike<number>[]} seg two channels of L samples
 * @param {Float32Array} [out] length 4·NB·NT
 * @returns {Float32Array}
 */
export function stftSegment(seg, out) {
  const { L, NFFT, HOP, NB, NT, PADDED, SCALE, CTR } = SC;
  const plane = NB * NT;
  const spec = out ?? new Float32Array(4 * plane);
  stftScratch ??= {
    fft: new RealFFT(NFFT),
    frame: new Float64Array(NFFT),
    buf: new Float64Array(PADDED),
    re: new Float64Array(NB),
    im: new Float64Array(NB),
    rows: new Float32Array(2 * plane),
  };
  const { fft, frame, buf, re, im, rows } = stftScratch;
  for (let c = 0; c < 2; c++) {
    const src = seg[c];
    for (let i = 0; i < L; i++) buf[i] = src[i];
    buf.fill(0, L);
    for (let t = 0; t < NT; t++) {
      const o = t * HOP - CTR;
      if (o >= 0 && o + NFFT <= PADDED) for (let n = 0; n < NFFT; n++) frame[n] = buf[o + n];
      else for (let n = 0; n < NFFT; n++) frame[n] = buf[reflectIndex(o + n, PADDED)];
      fft.forward(frame, re, im);
      const r = t * NB;
      for (let f = 0; f < NB; f++) {
        rows[r + f] = re[f] * SCALE;
        rows[plane + r + f] = im[f] * SCALE;
      }
    }
    transposePlane(rows, 0, NT, NB, spec, 2 * c * plane);
    transposePlane(rows, plane, NT, NB, spec, (2 * c + 1) * plane);
  }
  return spec;
}

/** @type {{fft: RealFFT, frame: Float64Array, y: Float64Array, invEnv: Float64Array, re: Float32Array, im: Float32Array} | null} */
let istftScratch = null;

function istftState() {
  const { L, NFFT, HOP, NB, NT, CTR, OLA_LEN } = SC;
  if (!istftScratch) {
    const env = new Float64Array(OLA_LEN);
    for (let t = 0; t < NT; t++) for (let n = 0; n < NFFT; n++) env[t * HOP + n] += 1;
    const invEnv = new Float64Array(L);
    for (let i = 0; i < L; i++) invEnv[i] = 64 / env[CTR + i]; // ×64 undoes normalized=True
    istftScratch = {
      fft: new RealFFT(NFFT),
      frame: new Float64Array(NFFT),
      y: new Float64Array(OLA_LEN),
      invEnv,
      re: new Float32Array(NB * NT),
      im: new Float32Array(NB * NT),
    };
  }
  return istftScratch;
}

/** Let go of the work arrays, which stay from one segment to the next. */
export function releaseScratch() {
  stftScratch = null;
  istftScratch = null;
}

/** @param {Float32Array} Y @param {Float32Array[][]|undefined} out @param {number} sources */
function istftPrepare(Y, out, sources) {
  const plane = SC.NB * SC.NT;
  if (Y.length < sources * 4 * plane) throw new RangeError(`istftSources: ${Y.length} values, need ${sources * 4 * plane}`);
  return out ?? Array.from({ length: sources }, () => [new Float32Array(SC.L), new Float32Array(SC.L)]);
}

/** iSTFT of source s, channel c of `Y` into `dst`. @param {Float32Array} Y @param {number} s @param {number} c @param {Float32Array} dst */
function istftOne(Y, s, c, dst) {
  const { L, NFFT, HOP, NB, NT, CTR } = SC;
  const plane = NB * NT;
  const { fft, frame, y, invEnv, re, im } = istftState();
  const reBase = 2 * (s * 2 + c) * plane;
  transposePlane(Y, reBase, NB, NT, re);
  transposePlane(Y, reBase + plane, NB, NT, im);
  y.fill(0);
  for (let t = 0; t < NT; t++) {
    fft.inverse(re.subarray(t * NB, t * NB + NB), im.subarray(t * NB, t * NB + NB), frame);
    const o = t * HOP;
    for (let n = 0; n < NFFT; n++) y[o + n] += frame[n];
  }
  for (let i = 0; i < L; i++) dst[i] = y[CTR + i] * invEnv[i];
}

/**
 * Sources from `stems_spec` [SEP §4 steps 5–6]: for source s and channel c, re plane at
 * `2(2s + c)·NB·NT` and im plane after it; `frame = irfft4096(X·64)` (rectangular window), overlap-added
 * at `t·HOP`, divided by the frame count, read from `CTR` for L samples (which also crops SCNet's pad).
 * @param {Float32Array} Y `[1, 4·sources, NB, NT]`
 * @param {Float32Array[][]} [out] `out[s][c]`, at least L samples each
 * @param {number} [sources]
 * @returns {Float32Array[][]}
 */
export function istftSources(Y, out, sources = SC.S) {
  const res = istftPrepare(Y, out, sources);
  for (let s = 0; s < sources; s++) for (let c = 0; c < 2; c++) istftOne(Y, s, c, res[s][c]);
  return res;
}

/**
 * `istftSources` in slices of one source, awaiting `pause()` before each (see HtIstft.runAsync).
 * @param {Float32Array} Y
 * @param {Float32Array[][]|undefined} out
 * @param {number} sources
 * @param {() => Promise<unknown>} pause
 * @returns {Promise<Float32Array[][]>}
 */
export async function istftSourcesAsync(Y, out, sources, pause) {
  const res = istftPrepare(Y, out, sources);
  for (let s = 0; s < sources; s++) {
    await pause();
    for (let c = 0; c < 2; c++) istftOne(Y, s, c, res[s][c]);
  }
  return res;
}
