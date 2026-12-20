// Foote novelty sections, the fallback without LinkSeg [ANA §3.5 (design)].
//
// Design after msaf algorithms/foote/segmenter.py @ ddc57156cb14ec0ca23438322e0aedfc449fb178 (MIT,
// github.com/urinieto/msaf): a Gaussian-tapered checkerboard kernel slid along the diagonal of a
// self-similarity matrix. This project's recipe [ANA §3.5]: beat-synchronous features = the Beat This!
// mel (128) averaged per beat and z-scored per dimension, concatenated with a 12-bin chroma from a
// 4096-point FFT of mix22k (hop 2048, 80 Hz – 5 kHz, L2-normalised, weight 0.5); cosine self-similarity;
// a 16-beat kernel; novelty peaks at least 8 beats apart and above mean + 0.5·std; boundaries snapped to
// downbeats and refined by §A3.4 steps 2–3; sections whose mean feature vectors have cosine similarity
// > 0.9 share a group letter. Every Foote section has `label: 'unknown'` and a name "Section A",
// "Section A 2", ….
// Pure module: no browser globals.

import { getRealFFT } from '../dsp/fft.js';
import { hann } from '../dsp/window.js';
import { refineBoundaries, sectionsFromEdges, groupLetter } from './structure.js';

/** @typedef {import('../contracts/types.js').Section} Section */
/** @typedef {import('./structure.js').GridLike} GridLike */

export const FOOTE_KERNEL_BEATS = 16;
export const FOOTE_MIN_GAP_BEATS = 8;
export const FOOTE_THRESHOLD_STD = 0.5;
export const FOOTE_GROUP_COS = 0.9;
export const CHROMA_WEIGHT = 0.5;
const N_MELS = 128;
const FPS = 50;
const SR = 22050;
const CHROMA_FFT = 4096;
const CHROMA_HOP = 2048;

/**
 * 12-bin chroma frames of mono 22,050 Hz audio: 4096-point Hann FFT, hop 2048, magnitudes of the bins
 * between 80 Hz and 5 kHz summed per pitch class (C = 0), each frame L2-normalised.
 * @param {ArrayLike<number>} x
 * @returns {{ C: Float32Array, frames: number, times: Float64Array }}  C `[k·12 + pc]`; times = frame centres
 */
export function chromaFrames(x) {
  const n = x.length;
  const frames = n >= CHROMA_FFT ? 1 + Math.floor((n - CHROMA_FFT) / CHROMA_HOP) : n > 0 ? 1 : 0;
  const C = new Float32Array(frames * 12);
  const times = new Float64Array(frames);
  const w = hann(CHROMA_FFT);
  const fft = getRealFFT(CHROMA_FFT);
  const frame = new Float64Array(CHROMA_FFT);
  const re = new Float64Array(CHROMA_FFT / 2 + 1);
  const im = new Float64Array(CHROMA_FFT / 2 + 1);
  const b0 = Math.ceil((80 * CHROMA_FFT) / SR);
  const b1 = Math.floor((5000 * CHROMA_FFT) / SR);
  const pcOf = new Int8Array(CHROMA_FFT / 2 + 1);
  for (let b = b0; b <= b1; b++) {
    const midi = 69 + 12 * Math.log2((b * SR) / CHROMA_FFT / 440);
    pcOf[b] = ((Math.round(midi) % 12) + 12) % 12;
  }
  for (let k = 0; k < frames; k++) {
    const s = k * CHROMA_HOP;
    for (let i = 0; i < CHROMA_FFT; i++) frame[i] = (s + i < n ? x[s + i] : 0) * w[i];
    fft.forward(frame, re, im);
    const row = k * 12;
    for (let b = b0; b <= b1; b++) C[row + pcOf[b]] += Math.hypot(re[b], im[b]);
    let nrm = 0;
    for (let p = 0; p < 12; p++) nrm += C[row + p] * C[row + p];
    nrm = Math.sqrt(nrm);
    if (nrm > 0) for (let p = 0; p < 12; p++) C[row + p] /= nrm;
    times[k] = (s + CHROMA_FFT / 2) / SR;
  }
  return { C, frames, times };
}

/**
 * Beat-synchronous Foote features [ANA §3.5]: per beat j (span [beats[j], beats[j+1])), the mean
 * Beat This! mel row, z-scored per dimension over beats, followed by 0.5 × the L2-normalised mean
 * chroma of the frames centred in the span (the nearest frame when none is). Without `mix22k` the
 * chroma part is zero.
 * @param {{ S: Float32Array, T: number, mix22k?: ArrayLike<number>|null, chroma?: ReturnType<typeof chromaFrames>|null }} features
 * @param {ArrayLike<number>} beats
 * @returns {{ X: Float32Array, N: number, D: number }}  X `[j·D + d]`, D = 140
 */
export function beatFeatures({ S, T, mix22k = null, chroma = null }, beats) {
  const N = beats.length;
  const D = N_MELS + 12;
  const X = new Float32Array(N * D);
  const ibi = [];
  for (let j = 1; j < N; j++) ibi.push(beats[j] - beats[j - 1]);
  ibi.sort((a, b) => a - b);
  const typical = ibi.length ? ibi[ibi.length >> 1] : 0.5;
  const mel = new Float64Array(N * N_MELS);
  for (let j = 0; j < N; j++) {
    const t0 = beats[j];
    const t1 = j + 1 < N ? beats[j + 1] : t0 + typical;
    const f0 = Math.max(0, Math.min(T - 1, Math.round(t0 * FPS)));
    const f1 = Math.max(f0 + 1, Math.min(T, Math.round(t1 * FPS)));
    for (let f = f0; f < f1; f++) for (let m = 0; m < N_MELS; m++) mel[j * N_MELS + m] += S[f * N_MELS + m];
    for (let m = 0; m < N_MELS; m++) mel[j * N_MELS + m] /= f1 - f0;
  }
  for (let m = 0; m < N_MELS; m++) {
    let mu = 0;
    for (let j = 0; j < N; j++) mu += mel[j * N_MELS + m];
    mu /= N || 1;
    let v = 0;
    for (let j = 0; j < N; j++) v += (mel[j * N_MELS + m] - mu) ** 2;
    const sd = Math.sqrt(v / (N || 1)) || 1;
    for (let j = 0; j < N; j++) X[j * D + m] = (mel[j * N_MELS + m] - mu) / sd;
  }
  const ch = chroma ?? (mix22k && mix22k.length ? chromaFrames(mix22k) : null);
  if (ch && ch.frames > 0) {
    for (let j = 0; j < N; j++) {
      const t0 = beats[j];
      const t1 = j + 1 < N ? beats[j + 1] : t0 + typical;
      const acc = new Float64Array(12);
      let cnt = 0;
      for (let k = 0; k < ch.frames; k++) {
        if (ch.times[k] >= t0 && ch.times[k] < t1) {
          for (let p = 0; p < 12; p++) acc[p] += ch.C[k * 12 + p];
          cnt++;
        }
      }
      if (!cnt) {
        let kb = 0;
        for (let k = 1; k < ch.frames; k++) if (Math.abs(ch.times[k] - t0) < Math.abs(ch.times[kb] - t0)) kb = k;
        for (let p = 0; p < 12; p++) acc[p] = ch.C[kb * 12 + p];
      }
      let nrm = 0;
      for (let p = 0; p < 12; p++) nrm += acc[p] * acc[p];
      nrm = Math.sqrt(nrm);
      for (let p = 0; p < 12; p++) X[j * D + N_MELS + p] = nrm > 0 ? (CHROMA_WEIGHT * acc[p]) / nrm : 0;
    }
  }
  return { X, N, D };
}

/**
 * Cosine self-similarity of the rows of X.
 * @param {Float32Array} X
 * @param {number} N
 * @param {number} D
 * @returns {Float32Array}  N × N
 */
export function cosineSSM(X, N, D) {
  const U = new Float64Array(N * D);
  for (let j = 0; j < N; j++) {
    let nrm = 0;
    for (let d = 0; d < D; d++) nrm += X[j * D + d] ** 2;
    nrm = Math.sqrt(nrm) || 1;
    for (let d = 0; d < D; d++) U[j * D + d] = X[j * D + d] / nrm;
  }
  const M = new Float32Array(N * N);
  for (let i = 0; i < N; i++) {
    for (let j = i; j < N; j++) {
      let s = 0;
      for (let d = 0; d < D; d++) s += U[i * D + d] * U[j * D + d];
      M[i * N + j] = s;
      M[j * N + i] = s;
    }
  }
  return M;
}

/**
 * Gaussian-tapered checkerboard kernel (msaf compute_gaussian_krnl: std = floor(M/3), symmetric
 * window; the off-diagonal quadrants negative).
 * @param {number} M  even size in beats
 * @returns {Float64Array}  M × M
 */
export function checkerboardKernel(M) {
  const std = Math.floor(M / 3);
  const g = new Float64Array(M);
  for (let k = 0; k < M; k++) g[k] = Math.exp(-0.5 * ((k - (M - 1) / 2) / std) ** 2);
  const h = M >> 1;
  const G = new Float64Array(M * M);
  for (let i = 0; i < M; i++) {
    for (let j = 0; j < M; j++) {
      const sign = (i < h) === (j < h) ? 1 : -1;
      G[i * M + j] = sign * g[i] * g[j];
    }
  }
  return G;
}

/**
 * Novelty at the start of each beat: Σ SSM[i−M/2 … i+M/2) × kernel, defined for M/2 ≤ i ≤ N − M/2
 * (0 elsewhere), scaled to a maximum of 1.
 * @param {Float32Array} ssm
 * @param {number} N
 * @param {number} [M]
 * @returns {Float64Array}
 */
export function footeNovelty(ssm, N, M = FOOTE_KERNEL_BEATS) {
  const G = checkerboardKernel(M);
  const h = M >> 1;
  const nc = new Float64Array(N);
  for (let i = h; i <= N - h; i++) {
    let s = 0;
    for (let a = 0; a < M; a++) {
      const r = (i - h + a) * N;
      for (let b = 0; b < M; b++) s += ssm[r + i - h + b] * G[a * M + b];
    }
    nc[i] = s;
  }
  let mx = 0;
  for (let i = 0; i < N; i++) mx = Math.max(mx, nc[i]);
  if (mx > 0) for (let i = 0; i < N; i++) nc[i] = Math.max(0, nc[i] / mx);
  return nc;
}

/**
 * Novelty peaks: local maxima above mean + 0.5·std (over the defined range), then the strongest first
 * with at least `minGap` beats between kept peaks.
 * @param {Float64Array} nc
 * @param {number} [minGap]
 * @param {number} [M]
 * @returns {number[]}  beat indices, ascending
 */
export function footePeaks(nc, minGap = FOOTE_MIN_GAP_BEATS, M = FOOTE_KERNEL_BEATS) {
  const N = nc.length;
  const h = M >> 1;
  let mu = 0;
  let cnt = 0;
  for (let i = h; i <= N - h; i++) { mu += nc[i]; cnt++; }
  if (!cnt) return [];
  mu /= cnt;
  let v = 0;
  for (let i = h; i <= N - h; i++) v += (nc[i] - mu) ** 2;
  const thr = mu + FOOTE_THRESHOLD_STD * Math.sqrt(v / cnt);
  const cands = [];
  for (let i = Math.max(1, h); i <= Math.min(N - 2, N - h); i++) {
    if (nc[i] > thr && nc[i] > nc[i - 1] && nc[i] >= nc[i + 1]) cands.push(i);
  }
  cands.sort((a, b) => nc[b] - nc[a] || a - b);
  const kept = [];
  for (const c of cands) if (kept.every((k) => Math.abs(k - c) >= minGap)) kept.push(c);
  return kept.sort((a, b) => a - b);
}

/**
 * Foote sections [ANA §3.5].
 * @param {{ S: Float32Array, T: number, mix22k?: ArrayLike<number>|null }} features
 *   the Beat This! log-mel `S` (`[t·128 + m]`, T frames) and, for chroma, the mono 22,050 Hz mix
 * @param {GridLike & { beats: ArrayLike<number> }} grid  `{beats, bars, duration}` from `buildGrid`
 * @returns {Section[]}
 */
export function footeSections(features, grid) {
  const beats = grid.beats;
  const { X, N, D } = beatFeatures(features, beats);
  const ssm = cosineSSM(X, N, D);
  const nc = footeNovelty(ssm, N);
  const peaks = footePeaks(nc);
  const times = peaks.map((i) => beats[i]);
  const acts = peaks.map((i) => nc[i]);
  const barRange = (/** @type {[number, number]} */ r) => {
    const a = grid.bars[r[0]].firstBeat ?? 0;
    const b = r[1] < grid.bars.length ? (grid.bars[r[1]].firstBeat ?? N) : N;
    return [a, b];
  };
  const meanVec = (/** @type {[number, number]} */ r) => {
    const [a, b] = barRange(r);
    const v = new Float64Array(D);
    for (let j = a; j < b; j++) for (let d = 0; d < D; d++) v[d] += X[j * D + d];
    return v;
  };
  const cos = (/** @type {Float64Array} */ u, /** @type {Float64Array} */ v) => {
    let s = 0;
    let nu = 0;
    let nv = 0;
    for (let d = 0; d < D; d++) { s += u[d] * v[d]; nu += u[d] * u[d]; nv += v[d] * v[d]; }
    return nu > 0 && nv > 0 ? s / Math.sqrt(nu * nv) : 0;
  };
  const similarity = (/** @type {[number, number]} */ a, /** @type {[number, number]} */ b) => cos(meanVec(a), meanVec(b));
  const activationAtBar = (/** @type {number} */ bar) => {
    const j = grid.bars[bar]?.firstBeat ?? 0;
    let a = 0;
    for (let k = Math.max(0, j - 1); k <= Math.min(N - 1, j + 1); k++) a = Math.max(a, nc[k]);
    return a;
  };
  const edges = refineBoundaries({ times, acts, grid, similarity, activationAtBar });
  const vecs = [];
  for (let s = 0; s < edges.length - 1; s++) vecs.push(meanVec([edges[s], edges[s + 1]]));
  const groupOf = [];
  let nGroups = 0;
  for (let s = 0; s < vecs.length; s++) {
    let best = -1;
    let bestSim = FOOTE_GROUP_COS;
    for (let p = 0; p < s; p++) {
      const c = cos(vecs[s], vecs[p]);
      if (c > bestSim) { bestSim = c; best = p; }
    }
    groupOf.push(best >= 0 ? groupOf[best] : nGroups++);
  }
  const describe = (/** @type {number} */ s) => ({ label: /** @type {'unknown'} */ ('unknown'), group: groupLetter(groupOf[s]) });
  const name = (/** @type {{group: string}[]} */ base) => {
    /** @type {Map<string, number>} */
    const seen = new Map();
    return base.map((d) => {
      const k = (seen.get(d.group) ?? 0) + 1;
      seen.set(d.group, k);
      return k > 1 ? `Section ${d.group} ${k}` : `Section ${d.group}`;
    });
  };
  return sectionsFromEdges(edges, grid, describe, name);
}
