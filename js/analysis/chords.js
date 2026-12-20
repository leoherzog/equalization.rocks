// ChordMini (ChordNet 2E1D) inference, smoothing and beat-synchronous chords [ANA §4.1, §4.3].
//
// The smoothing is a port of musetric packages/ai/src/runtime/chords/smoothArgmax.wgsl.ts and the
// segment builder of packages/ai/src/chords/chordSegments.ts @ 594472c277ebdb5bb5bce3f19a9c53b3eb744eec
// (MIT, Copyright (c) 2020-2026 Vladlen Popelenkov); both files are byte-identical at that commit to their
// last change (8df4320, 69349e1). The window layout (static batches of 16 windows of 108 frames, zero
// padded) follows the same repository's chordNetGpuRuntime.ts. Beat chords and `triadOf` are this
// project's design (§A4.3).
//
// Pure module: no window, document, navigator or Web Audio at import time.

/** Chord roots, C = 0 [ANA §4.1]. */
export const CHORD_ROOTS = Object.freeze(['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']);

/** The 14 ChordMini qualities in class order: class = 14·root + quality index [ANA §4.1]. */
export const CHORD_QUALITIES = Object.freeze([
  'min', 'maj', 'dim', 'aug', 'min6', 'maj6', 'min7', 'minmaj7', 'maj7', '7', 'dim7', 'hdim7', 'sus2', 'sus4',
]);

/** Chord tones of each quality as pitch classes relative to the root [ANA §4.6]. */
export const QUALITY_TONES = Object.freeze([
  [0, 3, 7], [0, 4, 7], [0, 3, 6], [0, 4, 8], [0, 3, 7, 9], [0, 4, 7, 9], [0, 3, 7, 10], [0, 3, 7, 11],
  [0, 4, 7, 11], [0, 4, 7, 10], [0, 3, 6, 9], [0, 3, 6, 10], [0, 2, 7], [0, 5, 7],
].map((t) => Object.freeze(t)));

/** Quality index → triad quality [ANA §4.3 triadOf]. */
const QUALITY_TRIAD = Object.freeze(['min', 'maj', 'dim', 'aug', 'min', 'maj', 'min', 'min', 'maj', 'maj', 'dim', 'dim', 'sus', 'sus']);

/** Class index of 'X' (unknown chord). */
export const CHORD_X = 168;
/** Class index of 'N' (no chord). */
export const CHORD_N = 169;
/** Number of ChordMini classes. */
export const CHORD_CLASSES = 170;

/**
 * The 170 class labels: per root the 14 qualities (the major chord as the bare root, `'C'`, the others
 * as `'C:min'`, `'C:maj7'`, …), then `'X'` and `'N'` [ANA §4.1].
 * @type {readonly string[]}
 */
export const CHORD_LABELS = Object.freeze([
  ...CHORD_ROOTS.flatMap((r) => CHORD_QUALITIES.map((q) => (q === 'maj' ? r : `${r}:${q}`))),
  'X',
  'N',
]);

/** ChordMini I/O constants [ANA §A0, §4.1]. */
export const CHORDMINI = Object.freeze({
  /** frames per window */
  seqLen: 108,
  /** windows per run (static batch) */
  batch: 16,
  /** CQT bins per frame */
  bins: 144,
  classes: CHORD_CLASSES,
  /** smoothing radius in frames (kernel 9) */
  smoothRadius: 4,
  hop: 2048,
  sampleRate: 22050,
  /** seconds per frame, 2048 / 22050 */
  frameS: 2048 / 22050,
});

/**
 * @typedef {import('../contracts/types.js').Triad} Triad
 */

/**
 * Triad of a class index: maj, maj6, maj7, 7 → 'maj'; min, min6, min7, minmaj7 → 'min'; dim, dim7,
 * hdim7 → 'dim'; aug → 'aug'; sus2, sus4 → 'sus'; X and N → null [ANA §4.3].
 * @param {number} idx
 * @returns {Triad|null}
 */
export function triadOf(idx) {
  if (!(Number.isInteger(idx) && idx >= 0 && idx < CHORD_X)) return null;
  return { root: Math.floor(idx / 14), q: /** @type {Triad['q']} */ (QUALITY_TRIAD[idx % 14]) };
}

/**
 * Absolute pitch classes of a chord class, or null for X and N.
 * @param {number} idx
 * @returns {number[]|null}
 */
export function chordTones(idx) {
  if (!(Number.isInteger(idx) && idx >= 0 && idx < CHORD_X)) return null;
  const root = Math.floor(idx / 14);
  return QUALITY_TONES[idx % 14].map((p) => (root + p) % 12);
}

/**
 * Run ChordMini over CQT frames: frames are cut into windows of 108, grouped into runs of 16 windows
 * (static input `[16, 108, 144]`), the last run zero-padded [ANA §4.1].
 * @param {{ run(feeds: Record<string, any>): Promise<Record<string, {data: Float32Array}>>, inputNames?: readonly string[], outputNames?: readonly string[] }} session
 * @param {Float32Array} F  `F[t·144 + b]` (log CQT of harm22k)
 * @param {number} frames
 * @param {{ Tensor: new (type: string, data: Float32Array, dims: number[]) => any }} ort
 * @param {{ signal?: AbortSignal, onProgress?: (run: number, runs: number) => void }} [opts]
 * @returns {Promise<Float32Array>} logits `[w·108 + i]·170 + c` for every frame of the `ceil(frames/108)`
 *   real windows (the padded frames of the last window included, because the smoothing counts them)
 */
export async function runChordMini(session, F, frames, ort, { signal, onProgress } = {}) {
  const { seqLen, batch, bins, classes } = CHORDMINI;
  if (!(Number.isInteger(frames) && frames >= 1)) throw new RangeError(`runChordMini: frames must be ≥ 1, got ${frames}`);
  if (F.length < frames * bins) throw new RangeError(`runChordMini: F has ${F.length} values, ${frames} frames need ${frames * bins}`);
  const inName = session.inputNames?.[0] ?? 'features';
  const outName = session.outputNames?.[0] ?? 'logits';
  const windows = Math.ceil(frames / seqLen);
  const runs = Math.ceil(windows / batch);
  const runFrames = batch * seqLen;
  const logits = new Float32Array(windows * seqLen * classes);
  for (let r = 0; r < runs; r++) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const f0 = r * runFrames;
    const n = Math.min(runFrames, frames - f0);
    const input = new Float32Array(runFrames * bins);
    input.set(F.subarray(f0 * bins, (f0 + n) * bins));
    const feeds = { [inName]: new ort.Tensor('float32', input, [batch, seqLen, bins]) };
    const out = await session.run(feeds);
    const data = out[outName].data;
    if (data.length !== runFrames * classes) throw new Error(`ChordMini returned ${data.length} values, expected ${runFrames * classes}`);
    const keepFrames = Math.min(runFrames, windows * seqLen - f0);
    logits.set(data.subarray(0, keepFrames * classes), f0 * classes);
    /** @type {any} */ (out[outName]).dispose?.();
    onProgress?.(r + 1, runs);
  }
  return logits;
}

/**
 * smoothArgmax.wgsl: for frame i in window w = floor(i/108), sum (in float32) the logits of frames
 * i − 4 … i + 4 that lie in the same window, then take the first maximum.
 * @param {Float32Array} logits as returned by `runChordMini` (whole windows)
 * @param {number} frames real frame count
 * @returns {Uint8Array} class index per frame
 */
export function smoothArgmax(logits, frames) {
  const { seqLen, classes, smoothRadius: R } = CHORDMINI;
  const need = Math.ceil(frames / seqLen) * seqLen * classes;
  if (logits.length < need) throw new RangeError(`smoothArgmax: ${logits.length} logits, ${frames} frames need ${need} (whole windows)`);
  const idx = new Uint8Array(frames);
  const fr = Math.fround;
  for (let i = 0; i < frames; i++) {
    const w0 = i - (i % seqLen);
    const local = i - w0;
    const a = Math.max(0, local - R);
    const b = Math.min(seqLen - 1, local + R);
    let best = 0;
    let bestValue = -3.402823466e38;
    for (let c = 0; c < classes; c++) {
      let total = 0;
      for (let k = a; k <= b; k++) total = fr(total + logits[(w0 + k) * classes + c]);
      if (total > bestValue) {
        bestValue = total;
        best = c;
      }
    }
    idx[i] = best;
  }
  return idx;
}

/** @param {number} v */
const round3 = (v) => Math.round(v * 1000) / 1000;

/**
 * Runs of equal class index as `{start, end, label}` (chordSegments.ts; times rounded to 1 ms).
 * @param {ArrayLike<number>} frameIdx
 * @param {number} [frameS]
 * @returns {{ start: number, end: number, label: string }[]}
 */
export function chordSegments(frameIdx, frameS = CHORDMINI.frameS) {
  /** @type {{ start: number, end: number, label: string }[]} */
  const segments = [];
  if (frameIdx.length === 0) return segments;
  let prev = frameIdx[0];
  let start = 0;
  for (let i = 1; i < frameIdx.length; i++) {
    if (frameIdx[i] !== prev) {
      const end = i * frameS;
      segments.push({ start: round3(start), end: round3(end), label: CHORD_LABELS[prev] });
      start = end;
      prev = frameIdx[i];
    }
  }
  segments.push({ start: round3(start), end: round3(frameIdx.length * frameS), label: CHORD_LABELS[prev] });
  return segments;
}

/**
 * Smoothed class index per frame and the chord segments [ANA §4.3].
 * @param {Float32Array} logits from `runChordMini`
 * @param {number} frames
 * @returns {{ frameIdx: Uint8Array, segments: { start: number, end: number, label: string }[] }}
 */
export function decodeChords(logits, frames) {
  const frameIdx = smoothArgmax(logits, frames);
  return { frameIdx, segments: chordSegments(frameIdx) };
}

/**
 * Beat-synchronous chords (§A4.3, design): the chord of beat j is the most frequent smoothed index
 * among the frames whose time `k·2048/22050` lies in `[beat_j, beat_{j+1})` (ties: the one that occurs
 * first), `beatChordConf[j]` its share of those frames. The last beat's interval ends at the song's
 * duration. A beat that contains no frame takes the frame nearest its interval's middle, with
 * confidence 0 (so the jump graph's chord rule ignores it).
 * @param {ArrayLike<number>} frameIdx smoothed class per frame
 * @param {{ beats: ArrayLike<number>, durationS?: number, duration?: number }} grid
 * @param {{ frameS?: number }} [opts]
 * @returns {{ beatChord: number[], beatChordConf: number[], beatTriad: (Triad|null)[] }}
 */
export function beatChords(frameIdx, grid, { frameS = CHORDMINI.frameS } = {}) {
  const beats = grid.beats;
  const nB = beats.length;
  const T = frameIdx.length;
  const duration = grid.durationS ?? grid.duration ?? (nB ? beats[nB - 1] : 0);
  /** @type {number[]} */ const beatChord = new Array(nB);
  /** @type {number[]} */ const beatChordConf = new Array(nB);
  const counts = new Int32Array(CHORD_CLASSES);
  let k = 0;
  for (let j = 0; j < nB; j++) {
    const t0 = beats[j];
    const t1 = j + 1 < nB ? beats[j + 1] : Math.max(t0, duration);
    while (k < T && k * frameS < t0) k++;
    let n = 0;
    let best = -1;
    let bestCount = 0;
    const first = k;
    for (let i = first; i < T && i * frameS < t1; i++) {
      const c = frameIdx[i];
      const v = ++counts[c];
      n++;
      if (v > bestCount) {
        bestCount = v;
        best = c;
      }
    }
    // Ties: `v > bestCount` keeps the class that first reached the top count; re-scan for the earliest
    // occurrence among the classes tied at the top.
    if (n > 0) {
      for (let i = first; i < T && i * frameS < t1; i++) {
        if (counts[frameIdx[i]] === bestCount) {
          best = frameIdx[i];
          break;
        }
      }
      for (let i = first; i < T && i * frameS < t1; i++) counts[frameIdx[i]] = 0;
      beatChord[j] = best;
      beatChordConf[j] = Math.round((bestCount / n) * 1e4) / 1e4;
    } else {
      const near = T ? Math.min(T - 1, Math.max(0, Math.round((0.5 * (t0 + t1)) / frameS))) : -1;
      beatChord[j] = near >= 0 ? frameIdx[near] : CHORD_N;
      beatChordConf[j] = 0;
    }
  }
  return { beatChord, beatChordConf, beatTriad: beatChord.map(triadOf) };
}
