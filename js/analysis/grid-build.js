// Beat/bar grid from the DBN result, with the user's overrides [ANA §2.4 sanity flags, §2.5 (design)].
//
// - beatInBar comes from the DBN (1 = downbeat); bars start at downbeats; beats before the first
//   downbeat are the pickup (fewer than `meter` beats).
// - beatConf[j] = max sigmoid(beat logit) within ±2 frames of beat j.
// - Tempo (fix round 4): `tempo` = `tempoOf(beats, beatConf)` from js/contracts/grid.js, a
//   confidence-weighted local least-squares slope of beat time against beat index per beat and a
//   robust song value, the same estimator Grid.beatLenAt uses (before fix round 4: medians of
//   intervals, which snap to the 20 ms frame grid, so 180 BPM read as 176.5). Stage A first moves the
//   DBN's frame-grid beats to sub-frame times with `refineBeats` (the centroid of the beat activation
//   around each beat frame).
// - User overrides: `meter` (the caller re-runs the DBN with only that meter), `tempoScale` 2 inserts the
//   midpoint between consecutive beats and 0.5 drops every second beat counted from the first downbeat,
//   after which beats are renumbered from the first downbeat; `downbeatShift` rotates beatInBar.
// The result always satisfies `validateAnalysis` (§4.5): ≥ 2 strictly increasing beats inside the song,
// every bar numbered 1, 2, … from its downbeat, a pickup shorter than a bar, the last bar ending at
// the song's duration.
// Pure module: no browser globals.

import { songBeatLength, tempoOf } from '../contracts/grid.js';

/** @typedef {import('../contracts/types.js').Bar} Bar */
/** @typedef {import('../contracts/types.js').GridUser} GridUser */

/** Beat F-measure tolerance (±70 ms) [ANA §2.4]. */
export const F_WINDOW_S = 0.07;
/** The DBN tempo range; a song tempo within NEAR_BOUND_BPM of either end is suspicious. */
export const DBN_BPM_RANGE = Object.freeze([55, 215]);
export const NEAR_BOUND_BPM = 3;
/** `gridFlags.uncertain` when the DBN/minimal beat F-measure is below this. */
export const F_UNCERTAIN = 0.8;

/** @param {number} x */
const sigmoid = (x) => 1 / (1 + Math.exp(-x));
/** @param {number} v @param {number} [d] */
const round6 = (v, d = 1e6) => Math.round(v * d) / d;

/**
 * Beat F-measure with a one-to-one matching within ±`window` seconds (mir_eval style, no trimming).
 * Both lists must be sorted ascending. Returns 0 when either list is empty.
 * @param {ArrayLike<number>} est
 * @param {ArrayLike<number>} ref
 * @param {number} [window]
 * @returns {number}
 */
export function beatFMeasure(est, ref, window = F_WINDOW_S) {
  if (!est.length || !ref.length) return 0;
  // Greedy matching in time order is maximal for intervals of equal width.
  let i = 0;
  let matched = 0;
  for (let r = 0; r < ref.length; r++) {
    while (i < est.length && est[i] < ref[r] - window - 1e-9) i++;
    if (i < est.length && Math.abs(est[i] - ref[r]) <= window + 1e-9) {
      matched++;
      i++;
    }
  }
  const p = matched / est.length;
  const q = matched / ref.length;
  return p + q > 0 ? (2 * p * q) / (p + q) : 0;
}

/**
 * Song tempo in BPM: 60 / `songBeatLength` (js/contracts/grid.js, fix round 4), not rounded; NaN with
 * fewer than two beats.
 * @param {ArrayLike<number>} beats
 * @param {ArrayLike<number>|null} [beatConf]
 */
export function songBpmOf(beats, beatConf = null) {
  if (beats.length < 2) return NaN;
  return 60 / songBeatLength(beats, beatConf);
}

/** Half-width (frames) of the activation centroid in `refineBeats`. */
export const REFINE_RADIUS = 2;

/**
 * Sub-frame beat times (fix round 4): each beat moves from its frame f = round(t·fps) to the centroid
 * of sigmoid(beat logit) over frames f − radius … f + radius (narrowed symmetrically at the ends of
 * the logits; a beat outside them keeps its time). The DBN reports beats on the 20 ms frame grid; on a
 * real song with a click track this lowers the median |beat − click| from 9.5 to 7.1 ms with the same
 * beat F-measure (ARCHITECTURE.md §A2.5, As built (fix round 4)). A shift is at most `radius` frames,
 * far less than the DBN's shortest beat interval (14 frames), so the order of the beats is kept.
 * @param {ArrayLike<number>} beats beat times in seconds (the DBN's frame / fps)
 * @param {ArrayLike<number>} beatL beat logits, one per frame
 * @param {{ fps?: number, radius?: number }} [o]
 * @returns {Float64Array}
 */
export function refineBeats(beats, beatL, { fps = 50, radius = REFINE_RADIUS } = {}) {
  const out = new Float64Array(beats.length);
  for (let j = 0; j < beats.length; j++) {
    const f = Math.round(beats[j] * fps);
    // A symmetric window, narrowed at the ends of the logits (a one-sided one would pull the beat inwards).
    const r = Math.min(radius, f, beatL.length - 1 - f);
    let s = 0;
    let w = 0;
    for (let k = -r; k <= r; k++) {
      const p = sigmoid(beatL[f + k]);
      s += p * k;
      w += p;
    }
    out[j] = r >= 0 && w > 0 ? (f + s / w) / fps : beats[j];
  }
  return out;
}

/**
 * Sanity flags [ANA §2.4]: `fMeasure` between the DBN beats and the minimal peaks (±70 ms); `nearBound`
 * when the DBN song tempo is within 3 BPM of 55 or 215; `uncertain = fMeasure < 0.8 || nearBound`.
 * @param {{ beats: ArrayLike<number> }} dbn
 * @param {{ beats: ArrayLike<number> }} minimal
 * @returns {{ uncertain: boolean, fMeasure: number, nearBound: boolean }}
 */
export function gridFlags(dbn, minimal) {
  const fMeasure = beatFMeasure(dbn.beats, minimal.beats);
  const bpm = songBpmOf(dbn.beats);
  const nearBound = Number.isFinite(bpm) && DBN_BPM_RANGE.some((b) => Math.abs(bpm - b) <= NEAR_BOUND_BPM);
  return { uncertain: fMeasure < F_UNCERTAIN || nearBound || !Number.isFinite(bpm), fMeasure: round6(fMeasure), nearBound };
}

/**
 * Number beats uniformly with `meter`, so that beat `anchor` is a downbeat.
 * @param {number} n
 * @param {number} anchor
 * @param {number} meter
 * @returns {Uint8Array}
 */
function uniformNumbers(n, anchor, meter) {
  const out = new Uint8Array(n);
  for (let j = 0; j < n; j++) out[j] = ((((j - anchor) % meter) + meter) % meter) + 1;
  return out;
}

/**
 * Apply a tempo scale to a beat list [ANA §2.5]: ×2 inserts the midpoint between consecutive beats,
 * ×0.5 keeps every second beat counted from the first downbeat; then every beat is renumbered with
 * `meter` from the (first) original downbeat. Scale 1 returns copies.
 * @param {ArrayLike<number>} beats
 * @param {ArrayLike<number>} beatInBar
 * @param {number} meter
 * @param {1|2|0.5} scale
 * @returns {{ beats: Float64Array, beatInBar: Uint8Array }}
 */
export function applyTempoScale(beats, beatInBar, meter, scale) {
  const n = beats.length;
  if (scale === 1 || n < 2) return { beats: Float64Array.from(beats), beatInBar: Uint8Array.from(beatInBar) };
  let first = Array.prototype.findIndex.call(beatInBar, (v) => v === 1);
  if (first < 0) first = 0;
  if (scale === 2) {
    const out = new Float64Array(2 * n - 1);
    for (let j = 0; j < n; j++) {
      out[2 * j] = beats[j];
      if (j + 1 < n) out[2 * j + 1] = 0.5 * (beats[j] + beats[j + 1]);
    }
    return { beats: out, beatInBar: uniformNumbers(out.length, 2 * first, meter) };
  }
  if (scale === 0.5) {
    const kept = [];
    for (let j = first % 2; j < n; j += 2) kept.push(beats[j]);
    const anchor = (first - (first % 2)) / 2;
    return { beats: Float64Array.from(kept), beatInBar: uniformNumbers(kept.length, anchor, meter) };
  }
  throw new RangeError(`applyTempoScale: scale must be 1, 2 or 0.5, got ${scale}`);
}

/**
 * Make a numbering valid for §4.5: the beats before the first downbeat are renumbered backwards from it
 * (so the pickup is shorter than a bar), and inside every bar beats count 1, 2, …, with a bar longer
 * than `meter` split every `meter` beats. A list without downbeats starts its first bar at beat 0.
 * @param {Uint8Array} bib
 * @param {number} meter
 * @returns {Uint8Array}
 */
export function sanitizeNumbers(bib, meter) {
  const n = bib.length;
  let first = bib.indexOf(1);
  if (first < 0) return uniformNumbers(n, 0, meter);
  const out = new Uint8Array(n);
  for (let j = 0; j < first; j++) out[j] = ((((j - first) % meter) + meter) % meter) + 1;
  // The renumbered pickup may contain a downbeat (first ≥ meter): bars then start there.
  let pos = 0;
  for (let j = first; j < n; j++) {
    if (bib[j] === 1 || pos >= meter) pos = 0;
    out[j] = ++pos;
  }
  return out;
}

/**
 * Build the beat grid [ANA §2.5].
 * @param {{ beats: ArrayLike<number>, beatInBar: ArrayLike<number>, meter: number,
 *   beatL?: ArrayLike<number>|null, duration: number, fps?: number }} dbn
 *   DBN beats/beatInBar/meter (already decoded with `user.meter` when set), the beat logits for
 *   `beatConf`, and the song duration in seconds
 * @param {Partial<GridUser>} [user]
 * @returns {{ beats: number[], beatInBar: number[], meter: 3|4, beatConf: number[], bars: Bar[],
 *   pickupBeats: number, tempo: { songBpm: number, localBpm: number[] }, fallback: boolean,
 *   user: GridUser }}
 */
export function buildGrid({ beats, beatInBar, meter, beatL = null, duration, fps = 50 }, user = {}) {
  if (!(duration > 0)) throw new RangeError(`buildGrid: duration must be > 0, got ${duration}`);
  const u = {
    meter: user.meter === 3 || user.meter === 4 ? user.meter : null,
    tempoScale: user.tempoScale === 2 || user.tempoScale === 0.5 ? user.tempoScale : 1,
    downbeatShift: Number.isInteger(user.downbeatShift) ? user.downbeatShift : 0,
  };
  const m = /** @type {3|4} */ (u.meter ?? (meter === 3 ? 3 : 4));

  // Keep beats inside [0, duration) and strictly increasing (6-decimal JSON values).
  /** @type {number[]} */
  let bt = [];
  /** @type {number[]} */
  let nb = [];
  for (let j = 0; j < beats.length; j++) {
    const t = round6(beats[j]);
    if (!(t >= 0) || !(t < duration)) continue;
    if (bt.length && !(t > bt[bt.length - 1])) continue;
    bt.push(t);
    nb.push(beatInBar[j] ?? 0);
  }
  let fallback = false;
  if (bt.length < 2) {
    // Nothing usable (silence, a few seconds of noise): a uniform 120 BPM grid, flagged uncertain.
    fallback = true;
    const step = Math.min(0.5, duration / 2);
    bt = [];
    for (let t = 0; t < duration - 1e-9 && bt.length < 100000; t += step) bt.push(round6(t));
    if (bt.length < 2) bt = [0, round6(duration / 2)];
    nb = Array.from(uniformNumbers(bt.length, 0, m));
  }

  let scaled = applyTempoScale(bt, nb, m, u.tempoScale);
  let bib = scaled.beatInBar;
  if (u.downbeatShift) {
    const s = u.downbeatShift;
    bib = Uint8Array.from(bib, (v) => ((((v - 1 - s) % m) + m) % m) + 1);
  }
  bib = sanitizeNumbers(bib, m);
  const outBeats = Array.from(scaled.beats, (v) => round6(v));

  // Bars.
  const n = outBeats.length;
  /** @type {Bar[]} */
  const bars = [];
  const downs = [];
  for (let j = 0; j < n; j++) if (bib[j] === 1) downs.push(j);
  for (let i = 0; i < downs.length; i++) {
    const fb = downs[i];
    const next = i + 1 < downs.length ? downs[i + 1] : n;
    bars.push({ i, start: outBeats[fb], end: i + 1 < downs.length ? outBeats[next] : duration, firstBeat: fb, beatCount: next - fb });
  }

  // Confidence and tempo.
  const beatConf = new Array(n);
  for (let j = 0; j < n; j++) {
    let c = 0;
    if (beatL && beatL.length) {
      const f = Math.round(outBeats[j] * fps);
      for (let k = Math.max(0, f - 2); k <= Math.min(beatL.length - 1, f + 2); k++) c = Math.max(c, sigmoid(beatL[k]));
    }
    beatConf[j] = round6(Math.min(1, Math.max(0, c)));
  }
  // Tempo from the stored (rounded) beats and confidences, exactly as song-store recomputes it on load.
  const tempo = tempoOf(outBeats, beatConf);
  return {
    beats: outBeats, beatInBar: Array.from(bib), meter: m, beatConf, bars, pickupBeats: downs[0] ?? 0,
    tempo, fallback, user: u,
  };
}
