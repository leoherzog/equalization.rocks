// LinkSeg 7-class structure model: inputs, inference and decoding [ANA §3.2–3.3].
//
// Port of LinkSeg-web (github.com/elicwhite/LinkSeg-web) src/windows.ts, src/mel.ts and src/decode.ts
// @ 694d27356082712dc82a3e06dbf9c7d543c9e399 (MIT, Copyright (c) 2026 LinkSeg-web contributors); the
// decoder is LinkSeg-web's byte-faithful port of LinkSeg post_processing.py. Model: LinkSeg 7-class,
// M. Buisson, B. McFee, S. Essid, "Using Pairwise Link Prediction and Graph Attention Networks for Music
// Structure Analysis", ISMIR 2024; ONNX weights elicwhite/linkseg-7c-onnx, CC-BY-4.0.
// Differences from LinkSeg-web: the STFT runs in float64 (js/dsp/fft.js) instead of a float32 radix-2
// FFT, the HTK filterbank comes from js/dsp/mel.js (bit-exact with mel-fb.json), and `apred` is kept for
// `psame` and `sameSegmentProb` (the decoder also returns the latter for the section post-processing).
// Pure module: no browser globals.

import { getRealFFT } from '../dsp/fft.js';
import { hann } from '../dsp/window.js';
import { melFilterbank } from '../dsp/mel.js';
import { LIMITS } from '../../shared/device.js';

export const LS_SR = 22050;
export const LS_N_FFT = 1024;
export const LS_HOP = 256;
export const LS_N_MELS = 64;
export const LS_FRAMES = 64;
export const LS_WIN = 16382;
export const LS_MAX_BEATS = 1500;
export const LS_MIN_BEATS = 4;
/**
 * How many beats go into one run: up to `whole` the song at once, more in windows of `window` beats, `hop` beats apart.
 * The heap grows with the square of a run's beats. These are the desktop's values, where only a failed run gives windows;
 * `an/init` brings those of a phone or tablet. A `window` below LS_MIN_BEATS switches LinkSeg off above `whole`.
 * @typedef {{ whole: number, window: number, hop: number }} LinksegLimits
 * @type {Readonly<LinksegLimits>}
 */
export const LS_LIMITS = LIMITS.desktop.linkseg;
const PAD = (LS_HOP * 64 - 2) / 2; // 8191
const AMIN = 1e-10;
/** Label class order [ANA §3.3]. */
export const LINKSEG_LABELS = Object.freeze(['silence', 'verse', 'chorus', 'intro', 'outro', 'inst', 'bridge']);
export const LS_CLASSES = LINKSEG_LABELS.length;

/** @type {{ lo: Int32Array, hi: Int32Array, w: Float64Array[] } | null} */
let fbCache = null;

function sparseFilterbank() {
  if (fbCache) return fbCache;
  const nF = LS_N_FFT / 2 + 1;
  // fma: true reproduces LinkSeg-web's mel-fb.json bit for bit.
  const fb = melFilterbank({ nFreqs: nF, fMin: 0, fMax: 11025, nMels: LS_N_MELS, sampleRate: LS_SR, scale: 'htk', fma: true });
  const lo = new Int32Array(LS_N_MELS);
  const hi = new Int32Array(LS_N_MELS);
  const w = [];
  for (let m = 0; m < LS_N_MELS; m++) {
    let a = -1;
    let b = -1;
    for (let f = 0; f < nF; f++) {
      if (fb[f * LS_N_MELS + m] !== 0) {
        if (a < 0) a = f;
        b = f;
      }
    }
    if (a < 0) { a = 0; b = -1; }
    lo[m] = a;
    hi[m] = b + 1;
    const row = new Float64Array(Math.max(0, b + 1 - a));
    for (let f = a; f <= b; f++) row[f - a] = fb[f * LS_N_MELS + m];
    w.push(row);
  }
  fbCache = { lo, hi, w };
  return fbCache;
}

/**
 * The beat times LinkSeg sees (LinkSeg-web windows.ts): frames floor(t·22050/256) of every beat t ≥ 0,
 * plus frame 0, sorted and unique, halved (every second kept) until ≤ 1500, back to seconds.
 * @param {ArrayLike<number>} beats  seconds
 * @returns {Float64Array}
 */
export function linksegBeatTimes(beats) {
  const set = new Set([0]);
  for (let i = 0; i < beats.length; i++) {
    const f = Math.floor((beats[i] * LS_SR) / LS_HOP);
    if (f >= 0) set.add(f);
  }
  let frames = [...set].sort((a, b) => a - b);
  while (frames.length > LS_MAX_BEATS) frames = frames.filter((_, i) => i % 2 === 0);
  return Float64Array.from(frames, (f) => (f * LS_HOP) / LS_SR);
}

/**
 * One 16,382-sample window → 64 mel × 64 frames of dB, written `[mel·64 + t]` at `dst[off …]`
 * (reflect-pad 512, periodic Hann 1024, hop 256, power, HTK mel, 10·log10(max(x, 1e-10))).
 * @param {Float32Array} win
 * @param {Float32Array} dst
 * @param {number} off
 * @param {{ frame: Float64Array, re: Float64Array, im: Float64Array, pow: Float64Array, padded: Float32Array }} scratch
 */
function melWindowInto(win, dst, off, scratch) {
  const L = win.length;
  const P = LS_N_FFT / 2;
  const { frame, re, im, pow, padded } = scratch;
  for (let k = 0; k < P; k++) padded[k] = win[P - k];
  padded.set(win, P);
  for (let k = 0; k < P; k++) padded[P + L + k] = win[L - 2 - k];
  const w = hann(LS_N_FFT);
  const fft = getRealFFT(LS_N_FFT);
  const { lo, hi, w: fw } = sparseFilterbank();
  for (let t = 0; t < LS_FRAMES; t++) {
    const s = t * LS_HOP;
    for (let n = 0; n < LS_N_FFT; n++) frame[n] = padded[s + n] * w[n];
    fft.forward(frame, re, im);
    for (let b = 0; b < pow.length; b++) pow[b] = re[b] * re[b] + im[b] * im[b];
    for (let m = 0; m < LS_N_MELS; m++) {
      const row = fw[m];
      const a = lo[m];
      let acc = 0;
      for (let b = a; b < hi[m]; b++) acc += row[b - a] * pow[b];
      dst[off + m * LS_FRAMES + t] = 10 * Math.log10(Math.max(acc, AMIN));
    }
  }
}

/**
 * Model input for LinkSeg [ANA §3.2]: per beat the window `edgePad(mix22k, 8191)[floor(bt·22050) : +16382]`
 * turned into a 64 × 64 dB mel image; `data` is `[N, 1, 64, 64]` = `[n·4096 + mel·64 + t]`.
 * @param {ArrayLike<number>} mix22k  mono 22,050 Hz
 * @param {ArrayLike<number>} beats  beat times in seconds (the DBN grid)
 * @param {{ signal?: AbortSignal }} [opts]
 * @returns {{ data: Float32Array, N: number, bt: Float64Array }}
 */
export function linksegInputs(mix22k, beats, { signal } = {}) {
  const bt = linksegBeatTimes(beats);
  const N = bt.length;
  const L = mix22k.length;
  const padded = new Float32Array(L + 2 * PAD);
  if (L > 0) {
    padded.fill(mix22k[0], 0, PAD);
    padded.set(mix22k, PAD);
    padded.fill(mix22k[L - 1], PAD + L);
  }
  const data = new Float32Array(N * LS_N_MELS * LS_FRAMES);
  const scratch = {
    frame: new Float64Array(LS_N_FFT),
    re: new Float64Array(LS_N_FFT / 2 + 1),
    im: new Float64Array(LS_N_FFT / 2 + 1),
    pow: new Float64Array(LS_N_FFT / 2 + 1),
    padded: new Float32Array(LS_WIN + LS_N_FFT),
  };
  const win = new Float32Array(LS_WIN);
  for (let i = 0; i < N; i++) {
    if ((i & 31) === 0) signal?.throwIfAborted();
    // librosa time_to_frames(frames_to_time(f), sr, 1), with the same float arithmetic as LinkSeg-web.
    const start = Math.floor((bt[i] * LS_SR) / 1);
    const end = start + LS_WIN;
    if (end <= padded.length) win.set(padded.subarray(start, end));
    else {
      const avail = Math.max(0, padded.length - start);
      win.set(padded.subarray(start, start + avail));
      win.fill(padded[padded.length - 1] ?? 0, avail);
    }
    melWindowInto(win, data, i * LS_N_MELS * LS_FRAMES, scratch);
  }
  return { data, N, bt };
}

/**
 * Run LinkSeg once on all beats.
 * @param {any} session  ort.InferenceSession (input `mel` [N, 1, 64, 64])
 * @param {{ data: Float32Array, N: number }} inputs
 * @param {any} ort
 * @returns {Promise<{ bound: Float32Array, label: Float32Array, apred: Float32Array, N: number }>}
 *   `bound` [N − 1] (already a sigmoid), `label` [N·7] logits, `apred` [N·N·3] logits
 */
export async function runLinkSeg(session, { data, N }, ort) {
  const mel = new ort.Tensor('float32', data, [N, 1, LS_N_MELS, LS_FRAMES]);
  const out = await session.run({ mel });
  const res = {
    bound: Float32Array.from(out.bound.data),
    label: Float32Array.from(out.label.data),
    apred: Float32Array.from(out.apred.data),
    N,
  };
  for (const k of ['bound', 'label', 'apred']) out[k].dispose?.();
  mel.dispose?.();
  return res;
}

/**
 * First beats of the windows over N beats: one every `hop` beats, the last one ending with the song.
 * @param {number} N
 * @param {number} window
 * @param {number} hop
 * @returns {number[]}
 */
export function linksegWindows(N, window, hop) {
  /** @type {number[]} */
  const starts = [];
  for (let s = 0; s + window < N; s += hop) starts.push(s);
  starts.push(Math.max(0, N - window));
  return starts;
}

/**
 * @typedef {{ signal?: AbortSignal, onRun?: (done: number, runs: number) => void, waitIfPaused?: () => Promise<void> }} RunHooks
 *   `waitIfPaused` is awaited before every run; `onRun` is told after it
 */

/**
 * LinkSeg in windows of beats, for a song whose single run needs too much memory. Where windows overlap, the
 * logits are averaged with weights that fall towards a window's edges. A pair of beats that no window holds is asked for
 * in extra runs over two half windows each, so that a chorus is still found again at the other end of the song.
 * @param {any} session
 * @param {{ data: Float32Array, N: number }} inputs
 * @param {any} ort
 * @param {{ window: number, hop: number }} limits
 * @param {RunHooks} [hooks]
 * @returns {ReturnType<typeof runLinkSeg>}
 */
export async function runLinkSegWindows(session, { data, N }, ort, limits, { signal, onRun, waitIfPaused } = {}) {
  const W = Math.min(limits.window, N);
  const half = W >> 1;
  const mels = LS_N_MELS * LS_FRAMES;
  const starts = linksegWindows(N, W, limits.hop);
  const blocks = linksegWindows(N, half, half);
  const far = blocks.flatMap((a, p) => blocks.slice(p + 1).map((b) => [a, b]))
    .filter(([a, b]) => !starts.some((s) => s <= a && b + half <= s + W));
  let done = 0;
  const run = async (/** @type {Float32Array} */ mel, /** @type {number} */ n) => {
    await waitIfPaused?.();
    signal?.throwIfAborted();
    const out = await runLinkSeg(session, { data: mel, N: n }, ort);
    onRun?.(++done, starts.length + far.length);
    return out;
  };

  const bound = new Float32Array(N - 1);
  const label = new Float32Array(N * LS_CLASSES);
  const apred = new Float32Array(N * N * 3);
  const beatW = new Float32Array(N);
  const boundW = new Float32Array(N - 1);
  const pairW = new Float32Array(N * N);
  const weight = Float64Array.from({ length: W }, (_, i) => 1e-3 + Math.min(i, W - 1 - i) / W);
  for (const s of starts) {
    const o = await run(data.subarray(s * mels, (s + W) * mels), W);
    for (let i = 0; i < W; i++) {
      const w = weight[i];
      if (i < W - 1) {
        bound[s + i] += w * o.bound[i];
        boundW[s + i] += w;
      }
      beatW[s + i] += w;
      for (let c = 0; c < LS_CLASSES; c++) label[(s + i) * LS_CLASSES + c] += w * o.label[i * LS_CLASSES + c];
      for (let j = 0; j < W; j++) {
        const d = (s + i) * N + s + j;
        const ww = w * weight[j];
        pairW[d] += ww;
        for (let c = 0; c < 3; c++) apred[3 * d + c] += ww * o.apred[3 * (i * W + j) + c];
      }
    }
  }
  for (let i = 0; i < N - 1; i++) bound[i] /= boundW[i];
  for (let i = 0; i < N * LS_CLASSES; i++) label[i] /= beatW[Math.floor(i / LS_CLASSES)];
  for (let d = 0; d < N * N; d++) if (pairW[d]) for (let c = 0; c < 3; c++) apred[3 * d + c] /= pairW[d];

  const two = new Float32Array(far.length ? 2 * half * mels : 0);
  for (const [a, b] of far) {
    two.set(data.subarray(a * mels, (a + half) * mels), 0);
    two.set(data.subarray(b * mels, (b + half) * mels), half * mels);
    const o = await run(two, 2 * half);
    for (let i = 0; i < half; i++) {
      for (let j = 0; j < half; j++) {
        const d = (a + i) * N + b + j;
        if (pairW[d]) continue;
        for (let c = 0; c < 3; c++) {
          apred[3 * d + c] = o.apred[3 * (i * 2 * half + half + j) + c];
          apred[3 * ((b + j) * N + a + i) + c] = o.apred[3 * ((half + j) * 2 * half + i) + c];
        }
      }
    }
  }
  return { bound, label, apred, N };
}

/**
 * LinkSeg over a song: one run, or windows for a song of more than `limits.whole` beats and when the one run fails
 * (a long song needs more memory than the heap can have).
 * @param {any} session
 * @param {{ data: Float32Array, N: number }} inputs
 * @param {any} ort
 * @param {LinksegLimits} [limits]
 * @param {RunHooks} [hooks]
 * @returns {Promise<{ out: Awaited<ReturnType<typeof runLinkSeg>>, windows: boolean }>}
 */
export async function runLinkSegSong(session, inputs, ort, limits = LS_LIMITS, hooks = {}) {
  const { N } = inputs;
  if (N <= limits.whole) {
    await hooks.waitIfPaused?.();
    hooks.signal?.throwIfAborted();
    try {
      const out = await runLinkSeg(session, inputs, ort);
      hooks.onRun?.(1, 1);
      return { out, windows: false };
    } catch (e) {
      if (hooks.signal?.aborted || N <= limits.window) throw e;
      console.warn(`analysis: LinkSeg failed on ${N} beats at once (${/** @type {any} */ (e)?.message ?? e}); using windows of ${limits.window}`);
    }
  }
  return { out: await runLinkSegWindows(session, inputs, ort, limits, hooks), windows: true };
}

/**
 * LinkSeg decoder [ANA §3.3] (LinkSeg-web decode.ts `linksegDecode`, byte-faithful port of LinkSeg
 * post_processing.py): boundary peaks of `bound` at the midpoints of consecutive beat times over a
 * ±`peakWindowS` window (left maximum, empty → 0; right maximum, empty → 10; peak if above both and
 * above `tau`); segments between `[0, peaks…, last]`; each segment's label is the mode (smallest class
 * on ties) of the per-beat argmax (first maximum on ties).
 * @param {{ bound: ArrayLike<number>, label: ArrayLike<number>, apred?: ArrayLike<number>, N?: number }} out
 * @param {ArrayLike<number>} bt  the beat times the model saw (length N)
 * @param {number} duration
 * @param {{ peakWindowS?: number, tau?: number }} [opts]
 * @returns {{ boundaries: number[], labels: string[], labelIdx: number[], peaks: number[],
 *   mid: Float64Array, segIdx: number[], beatLabel: Uint8Array, sameSegment: Float32Array|null }}
 *   `boundaries` = [0, peak times…, duration] (S + 1 values for S segments); `peaks` = indices into
 *   `mid`/`bound`; `segIdx` = segment start indices into the beats ([0, peaks…, N − 2]);
 *   `beatLabel[i]` = the decoded label class of the segment containing beat i; `sameSegment` =
 *   `sameSegmentProb(out.apred, N)` when `out` carries `apred` (an addition for `toSections` step 3b, not
 *   part of LinkSeg-web's decoder), else null.
 */
export function decodeSegments(out, bt, duration, { peakWindowS = 8, tau = 0 } = {}) {
  const { bound, label } = out;
  const N = bt.length;
  const mid = new Float64Array(Math.max(0, N - 1));
  for (let i = 0; i < N - 1; i++) mid[i] = (bt[i] + bt[i + 1]) / 2;
  const peaks = pickPeaks(bound, mid, peakWindowS, peakWindowS, tau);
  const idxs = [0, ...peaks, mid.length - 1];
  const labelIdx = [];
  for (let s = 0; s < idxs.length - 1; s++) {
    /** @type {number[]} */
    const preds = [];
    for (let r = idxs[s]; r < idxs[s + 1]; r++) preds.push(argmaxRow(label, r, LS_CLASSES));
    labelIdx.push(preds.length ? modeSmallest(preds) : 0);
  }
  const boundaries = [0, ...peaks.map((i) => mid[i]), duration];
  const beatLabel = new Uint8Array(N);
  let s = 0;
  for (let r = 0; r < N; r++) {
    while (s + 1 < labelIdx.length && r >= idxs[s + 1]) s++;
    beatLabel[r] = labelIdx[s] ?? 0;
  }
  const sameSegment = out.apred && out.apred.length === 3 * N * N ? sameSegmentProb(out.apred, N) : null;
  return { boundaries, labels: labelIdx.map((c) => LINKSEG_LABELS[c]), labelIdx, peaks, mid, segIdx: idxs.slice(0, -1), beatLabel, sameSegment };
}

/**
 * @param {ArrayLike<number>} beatTimes
 * @param {number} index
 * @param {number} avgFuture
 * @param {number} avgPast
 * @returns {[number, number]}
 */
function getIndices(beatTimes, index, avgFuture, avgPast) {
  let limitLeft = 0;
  let limitRight = beatTimes.length - 1;
  for (let i = index; i > 0; i--) {
    if (beatTimes[index] - beatTimes[i] > avgFuture) {
      limitLeft = i - 1;
      break;
    }
  }
  for (let i = index; i < beatTimes.length; i++) {
    if (beatTimes[i] - beatTimes[index] > avgPast) {
      limitRight = i - 1;
      break;
    }
  }
  return [limitLeft, limitRight];
}

/**
 * @param {ArrayLike<number>} nc
 * @param {ArrayLike<number>} beatTimes
 * @param {number} maxFuture
 * @param {number} maxPast
 * @param {number} tau
 * @returns {number[]}
 */
function pickPeaks(nc, beatTimes, maxFuture, maxPast, tau) {
  /** @type {number[]} */
  const peaks = [];
  for (let i = 1; i < nc.length - 1; i++) {
    const [lo, hi] = getIndices(beatTimes, i, maxFuture, maxPast);
    let maxLeft = -Infinity;
    for (let j = i - 1; j > lo; j--) maxLeft = Math.max(maxLeft, nc[j]);
    if (maxLeft === -Infinity) maxLeft = 0;
    let maxRight = -Infinity;
    for (let j = i + 1; j < hi; j++) maxRight = Math.max(maxRight, nc[j]);
    if (maxRight === -Infinity) maxRight = 10;
    if (maxLeft < nc[i] && nc[i] > maxRight && nc[i] > tau) peaks.push(i);
  }
  return peaks;
}

/**
 * @param {ArrayLike<number>} label
 * @param {number} row
 * @param {number} n
 */
function argmaxRow(label, row, n) {
  let best = 0;
  let bestVal = label[row * n];
  for (let c = 1; c < n; c++) {
    const v = label[row * n + c];
    if (v > bestVal) {
      bestVal = v;
      best = c;
    }
  }
  return best;
}

/** scipy.stats.mode: the most frequent value, the smallest on ties. @param {number[]} values */
function modeSmallest(values) {
  /** @type {Map<number, number>} */
  const counts = new Map();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  let bestVal = Infinity;
  let bestCount = -1;
  for (const [v, c] of counts) {
    if (c > bestCount || (c === bestCount && v < bestVal)) {
      bestCount = c;
      bestVal = v;
    }
  }
  return bestVal;
}

/**
 * Probability that beats i and j carry the same label [ANA §3.3]: softmax(apred[i, j])[1] +
 * softmax(apred[i, j])[2] (classes: 0 different label, 1 same label in another segment, 2 same segment).
 * @param {ArrayLike<number>} apred  N·N·3 logits
 * @param {number} N
 * @returns {Float32Array}  N × N, row-major
 */
export function psame(apred, N) {
  const out = new Float32Array(N * N);
  for (let k = 0; k < N * N; k++) {
    const a = apred[3 * k];
    const b = apred[3 * k + 1];
    const c = apred[3 * k + 2];
    const mx = Math.max(a, b, c);
    const ea = Math.exp(a - mx);
    const eb = Math.exp(b - mx);
    const ec = Math.exp(c - mx);
    out[k] = (eb + ec) / (ea + eb + ec);
  }
  return out;
}

/**
 * Probability that beats i and j lie in the same segment: softmax(apred[i, j])[2] (LinkSeg's link class
 * "same segment", the `SSM_segment` part of its training target). `toSections` uses it to tell a weak
 * boundary inside one passage from a real one between two sections with the same label.
 * @param {ArrayLike<number>} apred  N·N·3 logits
 * @param {number} N
 * @returns {Float32Array}  N × N, row-major
 */
export function sameSegmentProb(apred, N) {
  const out = new Float32Array(N * N);
  for (let k = 0; k < N * N; k++) {
    const a = apred[3 * k];
    const b = apred[3 * k + 1];
    const c = apred[3 * k + 2];
    const mx = Math.max(a, b, c);
    const ea = Math.exp(a - mx);
    const eb = Math.exp(b - mx);
    const ec = Math.exp(c - mx);
    out[k] = ec / (ea + eb + ec);
  }
  return out;
}
