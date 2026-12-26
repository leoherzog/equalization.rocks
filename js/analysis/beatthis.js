// Beat This! small0: front end, chunked inference and the 'minimal' peak picker [ANA §2.2–2.4a].
//
// Port of openmirlab beat-this-infer @ d8bc726b8778a4d0d7082085495db0e015a54311 (MIT,
// Copyright (c) 2026 Paul (openmirlab)), which vendors
// CPJKU beat_this @ b95c8ab0c58c2d9fcfd40508ae8dffbc05ac4f5c (MIT, Copyright (c) 2024 Institute of
// Computational Perception, JKU Linz): preprocessing.py `LogMelSpect` (torchaudio MelSpectrogram
// 22,050 Hz, n_fft 1024, hop 441, 30–11,000 Hz, 128 slaney mels, normalized='frame_length', power 1,
// then log1p(1000·x)), inference.py `split_piece` / `aggregate_prediction` (chunk 1500, border 6,
// keep_first) and model/postprocessor.py `postp_minimal` / `deduplicate_peaks`.
// Pure module: no browser globals. `ort` (onnxruntime-web) and the session are passed in.

import { getRealFFT } from '../dsp/fft.js';
import { hann } from '../dsp/window.js';
import { melFilterbank } from '../dsp/mel.js';

export const BT_SR = 22050;
export const BT_N_FFT = 1024;
export const BT_HOP = 441;
export const BT_N_MELS = 128;
export const BT_FPS = 50;
export const BT_CHUNK = 1500;
export const BT_BORDER = 6;

/** @type {{ lo: Int32Array, hi: Int32Array, w: Float64Array[] } | null} */
let fbCache = null;

/**
 * The slaney filterbank (513 × 128, norm none) as sparse rows per mel band.
 * @returns {{ lo: Int32Array, hi: Int32Array, w: Float64Array[] }}
 */
function sparseFilterbank() {
  if (fbCache) return fbCache;
  const nF = BT_N_FFT / 2 + 1;
  const fb = melFilterbank({ nFreqs: nF, fMin: 30, fMax: 11000, nMels: BT_N_MELS, sampleRate: BT_SR, scale: 'slaney' });
  const lo = new Int32Array(BT_N_MELS);
  const hi = new Int32Array(BT_N_MELS);
  const w = [];
  for (let m = 0; m < BT_N_MELS; m++) {
    let a = -1;
    let b = -1;
    for (let f = 0; f < nF; f++) {
      if (fb[f * BT_N_MELS + m] !== 0) {
        if (a < 0) a = f;
        b = f;
      }
    }
    if (a < 0) { a = 0; b = -1; }
    lo[m] = a;
    hi[m] = b + 1;
    const row = new Float64Array(Math.max(0, b + 1 - a));
    for (let f = a; f <= b; f++) row[f - a] = fb[f * BT_N_MELS + m];
    w.push(row);
  }
  fbCache = { lo, hi, w };
  return fbCache;
}

/**
 * Reflect index (numpy/torch 'reflect', no edge repeat), folded until it lands inside [0, n).
 * @param {number} i
 * @param {number} n
 */
function reflectIndex(i, n) {
  if (n === 1) return 0;
  const period = 2 * (n - 1);
  let k = i % period;
  if (k < 0) k += period;
  return k < n ? k : period - k;
}

/**
 * Beat This! log-mel spectrogram of mono 22,050 Hz audio [ANA §2.2]: reflect-pad 512, periodic Hann
 * 1024, hop 441, |rfft| / sqrt(1024), slaney mel (30–11,000 Hz, 128 bands), log1p(1000·x).
 * @param {ArrayLike<number>} x  mono samples at 22,050 Hz (never peak-normalised, ANA §1)
 * @returns {{ S: Float32Array, T: number }}  S row-major `[t·128 + m]`, T = 1 + floor(n / 441)
 */
export function logMelSpect(x) {
  const n = x.length;
  const T = 1 + Math.floor(n / BT_HOP);
  const S = new Float32Array(T * BT_N_MELS);
  if (n === 0) return { S, T };
  const pad = BT_N_FFT / 2;
  const win = hann(BT_N_FFT);
  const fft = getRealFFT(BT_N_FFT);
  const frame = new Float64Array(BT_N_FFT);
  const re = new Float64Array(BT_N_FFT / 2 + 1);
  const im = new Float64Array(BT_N_FFT / 2 + 1);
  const mag = new Float64Array(BT_N_FFT / 2 + 1);
  const { lo, hi, w } = sparseFilterbank();
  const norm = 1 / Math.sqrt(BT_N_FFT);
  for (let t = 0; t < T; t++) {
    const start = t * BT_HOP - pad;
    if (start >= 0 && start + BT_N_FFT <= n) {
      for (let k = 0; k < BT_N_FFT; k++) frame[k] = x[start + k] * win[k];
    } else {
      for (let k = 0; k < BT_N_FFT; k++) frame[k] = x[reflectIndex(start + k, n)] * win[k];
    }
    fft.forward(frame, re, im);
    for (let f = 0; f < mag.length; f++) mag[f] = Math.hypot(re[f], im[f]) * norm;
    const row = t * BT_N_MELS;
    for (let m = 0; m < BT_N_MELS; m++) {
      const wm = w[m];
      const a = lo[m];
      let acc = 0;
      for (let f = a; f < hi[m]; f++) acc += mag[f] * wm[f - a];
      S[row + m] = Math.log1p(1000 * acc);
    }
  }
  return { S, T };
}

/**
 * Chunk starts of Beat This! `split_piece` (avoid_short_end) [ANA §2.3]: −6, −6 + 1488, … while
 * start < T − 6; when T > 1488 the last start moves to T − 1494. `chunkStarts(3751)` → [−6, 1482, 2257].
 * @param {number} T
 * @param {number} [chunk]
 * @param {number} [border]
 * @returns {number[]}
 */
export function chunkStarts(T, chunk = BT_CHUNK, border = BT_BORDER) {
  const step = chunk - 2 * border;
  /** @type {number[]} */
  const starts = [];
  for (let s = -border; s < T - border; s += step) starts.push(s);
  if (T > step && starts.length) starts[starts.length - 1] = T - (chunk - border);
  return starts;
}

/**
 * Run the model once on a window of spectrogram rows.
 * @param {any} session  ort.InferenceSession (input `spect` [1, frames, 128])
 * @param {Float32Array} data  frames × 128 values
 * @param {number} frames
 * @param {any} ort  the onnxruntime-web module
 * @returns {Promise<{ beat: Float32Array, down: Float32Array }>}  logits, one per frame
 */
export async function beatThisWindow(session, data, frames, ort) {
  const input = new ort.Tensor('float32', data, [1, frames, BT_N_MELS]);
  const out = await session.run({ [session.inputNames?.[0] ?? 'spect']: input });
  const names = session.outputNames ?? ['beat', 'downbeat'];
  const b = out.beat ?? out[names[0]];
  const d = out.downbeat ?? out[names[1]];
  const res = { beat: Float32Array.from(b.data), down: Float32Array.from(d.data) };
  b.dispose?.();
  d.dispose?.();
  input.dispose?.();
  return res;
}

/**
 * Beat This! inference over a whole song: one window per run (border 6), border frames
 * discarded, chunks written in reverse order so that earlier chunks win where they overlap (keep_first)
 * [ANA §2.3].
 * @param {any} session
 * @param {Float32Array} S  `[t·128 + m]`
 * @param {number} T
 * @param {any} ort
 * @param {{ chunk?: number, signal?: AbortSignal, onProgress?: (done: number, total: number) => void,
 *   waitIfPaused?: () => Promise<void> }} [opts] `chunk`: frames per window. The heap grows with it: 750 needs about
 *   a quarter of what the model's own 1500 needs, with the same F-measure
 * @returns {Promise<{ beatL: Float32Array, downL: Float32Array }>}
 */
export async function runBeatThis(session, S, T, ort, { chunk = BT_CHUNK, signal, onProgress, waitIfPaused } = {}) {
  const starts = chunkStarts(T, chunk);
  const beatL = new Float32Array(T).fill(-1000);
  const downL = new Float32Array(T).fill(-1000);
  /** @type {{ s: number, beat: Float32Array, down: Float32Array }[]} */
  const parts = [];
  for (let i = 0; i < starts.length; i++) {
    await waitIfPaused?.();
    signal?.throwIfAborted();
    const s = starts[i];
    const a = Math.max(s, 0);
    const b = Math.min(s + chunk, T);
    const left = Math.max(0, -s);
    const right = Math.max(0, Math.min(BT_BORDER, s + chunk - T));
    const len = left + (b - a) + right;
    const data = new Float32Array(len * BT_N_MELS);
    data.set(S.subarray(a * BT_N_MELS, b * BT_N_MELS), left * BT_N_MELS);
    const { beat, down } = await beatThisWindow(session, data, len, ort);
    parts.push({ s, beat: beat.subarray(BT_BORDER, len - BT_BORDER), down: down.subarray(BT_BORDER, len - BT_BORDER) });
    onProgress?.(i + 1, starts.length);
  }
  for (let i = parts.length - 1; i >= 0; i--) {
    const { s, beat, down } = parts[i];
    const at = s + BT_BORDER;
    const n = Math.min(beat.length, T - at);
    beatL.set(beat.subarray(0, n), at);
    downL.set(down.subarray(0, n), at);
  }
  return { beatL, downL };
}

/**
 * Frames whose logit is the maximum within ±3 frames and > 0 (Beat This! max_pool1d(7, 1, 3)).
 * @param {ArrayLike<number>} l
 * @returns {number[]}
 */
export function peakFrames(l) {
  const T = l.length;
  /** @type {number[]} */
  const out = [];
  for (let t = 0; t < T; t++) {
    const v = l[t];
    if (!(v > 0)) continue;
    let isMax = true;
    for (let k = Math.max(0, t - 3); k <= Math.min(T - 1, t + 3); k++) {
      if (l[k] > v) { isMax = false; break; }
    }
    if (isMax) out.push(t);
  }
  return out;
}

/**
 * Beat This! `deduplicate_peaks`: groups of peaks no more than `width` frames from the running mean
 * of the group are replaced by that mean.
 * @param {number[]} peaks
 * @param {number} [width]
 * @returns {number[]}
 */
export function deduplicatePeaks(peaks, width = 1) {
  /** @type {number[]} */
  const result = [];
  if (!peaks.length) return result;
  let p = peaks[0];
  let c = 1;
  for (let i = 1; i < peaks.length; i++) {
    const p2 = peaks[i];
    if (p2 - p <= width) {
      c += 1;
      p += (p2 - p) / c;
    } else {
      result.push(p);
      p = p2;
      c = 1;
    }
  }
  result.push(p);
  return result;
}

/**
 * Beat This! 'minimal' postprocessing [ANA §2.4a]: peaks (max over ±3 frames, logit > 0), adjacent
 * peaks merged to their mean frame, time = frame / fps; each downbeat snaps to the nearest beat and
 * duplicates are removed.
 * @param {ArrayLike<number>} beatL
 * @param {ArrayLike<number>} downL
 * @param {number} [fps]
 * @returns {{ beats: Float64Array, downbeats: Float64Array }}
 */
export function minimalPeaks(beatL, downL, fps = BT_FPS) {
  const beats = Float64Array.from(deduplicatePeaks(peakFrames(beatL)), (f) => f / fps);
  const downs = deduplicatePeaks(peakFrames(downL)).map((f) => f / fps);
  if (beats.length) {
    for (let i = 0; i < downs.length; i++) {
      let bi = 0;
      let bd = Math.abs(beats[0] - downs[i]);
      for (let j = 1; j < beats.length; j++) {
        const d = Math.abs(beats[j] - downs[i]);
        if (d < bd) { bd = d; bi = j; }
      }
      downs[i] = beats[bi];
    }
  }
  const uniq = [...new Set(downs)].sort((a, b) => a - b);
  return { beats, downbeats: Float64Array.from(uniq) };
}
