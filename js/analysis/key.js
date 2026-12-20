// Key from the beat chords: Krumhansl–Kessler profiles against a chord-tone histogram [ANA §4.6].
//
// Every beat whose chord is not X or N adds 1/|tones| to each of its chord tones; the key is the
// argmax of the Pearson correlation between that 12-bin histogram and the 24 rotated profiles
// (C major … B major, then C minor … B minor; the first maximum wins ties); `conf` is the best minus
// the second-best correlation and `alt` the second best.
//
// Pure module: no window, document, navigator or Web Audio at import time.

import { chordTones } from './chords.js';

/** Krumhansl–Kessler major profile, index 0 = tonic [ANA §4.6]. */
export const KK_MAJOR = Object.freeze([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88]);
/** Krumhansl–Kessler minor profile, index 0 = tonic [ANA §4.6]. */
export const KK_MINOR = Object.freeze([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17]);

/** Key names for display, C = 0. */
export const KEY_TONICS = Object.freeze(['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B']);

/**
 * @typedef {import('../contracts/types.js').Key} Key
 */

/**
 * Chord-tone histogram over beats (X and N skipped).
 * @param {ArrayLike<number>} beatChord ChordMini class per beat
 * @returns {Float64Array} 12 bins, C = 0
 */
export function chordToneHistogram(beatChord) {
  const h = new Float64Array(12);
  for (let j = 0; j < beatChord.length; j++) {
    const tones = chordTones(beatChord[j]);
    if (!tones) continue;
    const w = 1 / tones.length;
    for (const p of tones) h[p] += w;
  }
  return h;
}

/**
 * Pearson correlation of two equal-length vectors (NaN when either is constant).
 * @param {ArrayLike<number>} a
 * @param {ArrayLike<number>} b
 */
export function pearson(a, b) {
  const n = a.length;
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < n; i++) {
    ma += a[i];
    mb += b[i];
  }
  ma /= n;
  mb /= n;
  let sab = 0;
  let saa = 0;
  let sbb = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i] - ma;
    const db = b[i] - mb;
    sab += da * db;
    saa += da * da;
    sbb += db * db;
  }
  return saa > 0 && sbb > 0 ? sab / Math.sqrt(saa * sbb) : NaN;
}

/**
 * Profile rotated to a tonic: `rotated[p] = profile[(p − tonic) mod 12]`.
 * @param {ArrayLike<number>} profile
 * @param {number} tonic
 */
export function rotateProfile(profile, tonic) {
  const out = new Float64Array(12);
  for (let p = 0; p < 12; p++) out[p] = profile[(p - tonic + 12) % 12];
  return out;
}

/**
 * Correlation of a histogram with all 24 keys, in the order C major … B major, C minor … B minor.
 * @param {ArrayLike<number>} hist
 * @returns {{ tonic: number, mode: 'major'|'minor', r: number }[]}
 */
export function keyCorrelations(hist) {
  /** @type {{ tonic: number, mode: 'major'|'minor', r: number }[]} */
  const out = [];
  for (const [mode, profile] of /** @type {const} */ ([['major', KK_MAJOR], ['minor', KK_MINOR]])) {
    for (let t = 0; t < 12; t++) out.push({ tonic: t, mode, r: pearson(hist, rotateProfile(profile, t)) });
  }
  return out;
}

/**
 * Estimate the key from the beat chords [ANA §4.6]. The histogram counts beats, so `grid` is not
 * needed for the estimate; it is accepted for the §2.8 signature.
 * @param {{ beatChord: ArrayLike<number> } | ArrayLike<number>} beatChords `chords` (or the beatChord array)
 * @param {unknown} [grid]
 * @returns {Key|null} null when no beat has a chord
 */
export function estimateKey(beatChords, grid) {
  void grid;
  const beatChord = /** @type {any} */ (beatChords)?.beatChord ?? beatChords;
  const hist = chordToneHistogram(/** @type {ArrayLike<number>} */ (beatChord));
  const cands = keyCorrelations(hist).filter((c) => Number.isFinite(c.r));
  if (cands.length < 2) return null;
  let best = 0;
  for (let i = 1; i < cands.length; i++) if (cands[i].r > cands[best].r) best = i;
  let second = best === 0 ? 1 : 0;
  for (let i = 0; i < cands.length; i++) if (i !== best && cands[i].r > cands[second].r) second = i;
  const b = cands[best];
  const s = cands[second];
  return {
    tonic: b.tonic,
    mode: b.mode,
    conf: Math.round((b.r - s.r) * 1e6) / 1e6,
    alt: { tonic: s.tonic, mode: s.mode },
  };
}
