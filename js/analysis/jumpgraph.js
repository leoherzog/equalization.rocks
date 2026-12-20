// Jump graph: which bar lines can be joined seamlessly [ANA §5] (this project's design).
//
//   Dbeat(i, j)  = 0.5·(1 − cos(chroma_i, chroma_j)) + 0.35·min(1, mean|timbre_i − timbre_j| / 2)
//                  + 0.15·min(1, |loud_i − loud_j| / 6 dB)
//   Dbar(a, b)   = mean over k of Dbeat(firstBeat_a + k, firstBeat_b + k) if beatCount_a = beatCount_b, else ∞
//   Dseam(c → l) = ½·(Dbar(c − 1, l − 1) + Dbar(c, l))   cut at the bar line that starts bar c,
//                                                         land at the one that starts bar l
//   q(c → l)     = Dseam/τ × (0.8 if l starts a section, else 0.9 if l starts a 4-bar phrase of its
//                  section, else 1); ∞ when a hard rule is violated.
//
// Seams at the song edges keep the terms that exist: Dbar(c, l) alone when l = 0 (§A5.2) or c = 0,
// Dbar(c − 1, l − 1) alone when c = nBars (the song-end bar line, used by `again` on the last section
// and by vamps that end with the song).
//
// Hard rules (q = ∞): |c − l| ≥ 2; equal beat counts in every compared bar pair; when both
// beatChordConf ≥ 0.6, the triad of the first beat of bar l equals that of bar c; neither x_c nor x_l
// lies more than 0.15 s inside a vocal phrase; no cut out of a fade-out bar (bar c − 1) and no landing
// on one (bar l), where fade-out bars are the last section's bars whose backing level is more than
// 10 dB below the song's median bar level. The backing (backing22k) is every stem but the model's guitar
// stem, independent of the player's instrument (D28), so the graph is a property of the song.
// Refinement (JUMP.boundaryExempt, on by default): a seam from a section boundary to a section start
// is exempt from the chord and vocal rules, because a new section may change harmony and singers phrase
// by sections; without it a song whose singer never pauses between verse and chorus has no finite
// `again` for any of those sections.
// Adaptive τ: the smallest value with at least ceil(nBars/4) cut bar lines having a valid edge with
// Dseam ≤ τ, clamped to [p10, p50] of all finite Dseam.
//
// Pure module: no window, document, navigator or Web Audio at import time.

import { melFilterbank } from '../dsp/mel.js';
import { RealFFT } from '../dsp/fft.js';
import { hann } from '../dsp/window.js';
import { percentile, median } from '../dsp/stats.js';

/** Every tunable constant of the jump graph, in one place for the bench [ANA §5]. */
export const JUMP = Object.freeze({
  sampleRate: 22050,
  /** timbre: slaney log-mel of backing22k (every stem but the model's guitar stem, whatever the instrument) */
  nMels: 20,
  nfft: 1024,
  hop: 512,
  fMin: 30,
  fMax: 11000,
  logFloor: 1e-6,
  /** Dbeat weights and scales */
  wChroma: 0.5,
  wTimbre: 0.35,
  wLoud: 0.15,
  timbreScale: 2,
  loudScaleDb: 6,
  /** level floor for silent beats and bars (dBFS) */
  floorDb: -120,
  /** hard rules */
  minJumpBars: 2,
  chordConfMin: 0.6,
  vocalInsideS: 0.15,
  vocalFps: 50,
  vocalPercentile: 0.9,
  vocalRelDb: 20,
  vocalFloorDb: -45,
  vocalMergeS: 0.4,
  vocalMinS: 0.5,
  fadeDb: 10,
  /**
   * Section boundaries are phrase boundaries: a seam that cuts at a section boundary (a section start
   * or the song end) and lands on a section start is exempt from the chord and vocal rules (its quality
   * comes from Dseam alone). false = the strict §A5.3 reading.
   */
  boundaryExempt: true,
  /** soft preference */
  qSectionStart: 0.8,
  qPhraseStart: 0.9,
  phraseBars: 4,
  /** adaptive τ */
  tauCutFrac: 0.25,
  tauLoP: 0.1,
  tauHiP: 0.5,
  tauMin: 1e-6,
  /** output */
  maxEdgesPerCut: 4,
  edgeMaxQ: 1,
  vampBars: Object.freeze([1, 2, 4]),
});

/** Bits of the hard-rule mask of a seam. */
export const BLOCK = Object.freeze({ distance: 1, meter: 2, chord: 4, vocal: 8, fade: 16, edge: 32 });

/**
 * Names of the hard rules set in a mask.
 * @param {number} mask
 * @returns {string[]}
 */
export function blockReasons(mask) {
  return Object.entries(BLOCK).filter(([, bit]) => mask & bit).map(([name]) => name);
}

/** @typedef {import('../contracts/types.js').BeatFeatures} BeatFeatures */
/** @typedef {import('../contracts/types.js').Jump} Jump */
/** @typedef {import('../contracts/types.js').Section} Section */
/** @typedef {import('../contracts/types.js').Triad} Triad */
/**
 * The grid fields the jump graph reads (an Analysis has them all).
 * @typedef {{ beats: ArrayLike<number>, bars: { start: number, end: number, firstBeat: number, beatCount: number }[],
 *             durationS?: number, duration?: number }} JumpGrid
 */

/** @param {JumpGrid} grid */
const durationOf = (grid) => grid.durationS ?? grid.duration ?? grid.bars[grid.bars.length - 1]?.end ?? 0;

/**
 * Beat intervals `[t0, t1)`: each beat to the next; the last beat ends at the song's duration, or one
 * beat length later when that comes first.
 * @param {JumpGrid} grid
 * @returns {{ t0: Float64Array, t1: Float64Array }}
 */
export function beatIntervals(grid) {
  const b = grid.beats;
  const n = b.length;
  const dur = durationOf(grid);
  const t0 = Float64Array.from(b);
  const t1 = new Float64Array(n);
  for (let j = 0; j < n; j++) {
    if (j + 1 < n) t1[j] = b[j + 1];
    else {
      const len = n > 1 ? b[j] - b[j - 1] : dur - b[j];
      t1[j] = Math.max(b[j] + 1e-3, Math.min(dur, b[j] + len));
    }
  }
  return { t0, t1 };
}

/** @type {Map<string, {fb: Float32Array, lo: Int32Array, hi: Int32Array}>} */
const fbCache = new Map();

function melBank() {
  const key = `${JUMP.nfft}/${JUMP.nMels}`;
  let e = fbCache.get(key);
  if (!e) {
    const nFreqs = JUMP.nfft / 2 + 1;
    const fb = melFilterbank({ nFreqs, fMin: JUMP.fMin, fMax: JUMP.fMax, nMels: JUMP.nMels, sampleRate: JUMP.sampleRate, scale: 'slaney' });
    const lo = new Int32Array(JUMP.nMels).fill(nFreqs);
    const hi = new Int32Array(JUMP.nMels).fill(-1);
    for (let f = 0; f < nFreqs; f++) {
      for (let m = 0; m < JUMP.nMels; m++) {
        if (fb[f * JUMP.nMels + m] !== 0) {
          if (f < lo[m]) lo[m] = f;
          if (f > hi[m]) hi[m] = f;
        }
      }
    }
    e = { fb, lo, hi };
    fbCache.set(key, e);
  }
  return e;
}

/**
 * `log10(1e-6 + mel)` frames of a 22,050 Hz signal: 20 slaney bands (30 Hz–11 kHz) of the power
 * spectrum (1024-point periodic Hann, scaled so a full-scale sine's peak bin reads 1), frames centred at
 * `f·512` samples (zero padding outside the signal).
 * @param {ArrayLike<number>} x
 * @returns {{ M: Float32Array, frames: number }} `M[f·20 + m]`
 */
export function logMelFrames(x) {
  const { nfft, hop, nMels, logFloor } = JUMP;
  const { fb, lo, hi } = melBank();
  const n = x.length;
  const frames = 1 + Math.floor(n / hop);
  const M = new Float32Array(frames * nMels);
  const w = hann(nfft);
  let sw = 0;
  for (let i = 0; i < nfft; i++) sw += w[i];
  const scale = 1 / (sw / 2) ** 2;
  const fft = new RealFFT(nfft);
  const frame = new Float64Array(nfft);
  const P = new Float64Array(nfft / 2 + 1);
  const half = nfft / 2;
  for (let f = 0; f < frames; f++) {
    const s0 = f * hop - half;
    for (let i = 0; i < nfft; i++) {
      const j = s0 + i;
      frame[i] = j >= 0 && j < n ? x[j] : 0;
    }
    fft.power(frame, w, P, scale);
    for (let m = 0; m < nMels; m++) {
      let e = 0;
      for (let k = lo[m]; k <= hi[m]; k++) e += P[k] * fb[k * nMels + m];
      M[f * nMels + m] = Math.log10(logFloor + e);
    }
  }
  return { M, frames };
}

/**
 * Frame range `[a, b)` of frames at `k·step` seconds lying in `[t0, t1)`.
 * @param {number} t0 @param {number} t1 @param {number} step @param {number} frames
 */
function frameRange(t0, t1, step, frames) {
  let a = Math.max(0, Math.ceil(t0 / step) - 1);
  while (a < frames && a * step < t0) a++;
  let b = a;
  while (b < frames && b * step < t1) b++;
  return [a, b];
}

/**
 * Per-beat features of the jump graph [ANA §5.1]: timbre = mean over the beat of the 20 log-mel bands
 * of `backing22k`, z-scored per band over the song; chroma = the beat's mean of `exp(F)` from the CQT of
 * `harm22k`, folded to 12 pitch classes (bin b → class floor(b·12/binsPerOctave) mod 12) and
 * L2-normalised; loudness = RMS of `backing22k` over the beat in dBFS; conf = beatConf.
 * A beat with no frame inside takes the frame nearest its middle.
 * @param {Float32Array} backing22k every stem but the model's guitar stem, summed at 22,050 Hz; it does not
 *   depend on the player's instrument (stage B pins it, D28)
 * @param {{ F: Float32Array, frames: number, nBins?: number, hop?: number, sampleRate?: number, binsPerOctave?: number }} harmChroma
 *   the CQT of harm22k (`cqt()` output: log magnitude)
 * @param {JumpGrid} grid
 * @param {ArrayLike<number>} [beatConf]
 * @returns {BeatFeatures & { nMels: number }}
 */
export function beatFeatures(backing22k, harmChroma, grid, beatConf) {
  const sr = JUMP.sampleRate;
  const nMels = JUMP.nMels;
  const nBeats = grid.beats.length;
  const { t0, t1 } = beatIntervals(grid);
  const timbre = new Float32Array(nBeats * nMels);
  const chroma = new Float32Array(nBeats * 12);
  const loud = new Float32Array(nBeats);
  const conf = new Float32Array(nBeats);

  const { M, frames: nM } = logMelFrames(backing22k);
  const melStep = JUMP.hop / sr;
  const acc = new Float64Array(nMels);
  for (let j = 0; j < nBeats; j++) {
    let [a, b] = frameRange(t0[j], t1[j], melStep, nM);
    if (b <= a) {
      a = Math.min(nM - 1, Math.max(0, Math.round((0.5 * (t0[j] + t1[j])) / melStep)));
      b = a + 1;
    }
    acc.fill(0);
    for (let f = a; f < b; f++) for (let m = 0; m < nMels; m++) acc[m] += M[f * nMels + m];
    for (let m = 0; m < nMels; m++) timbre[j * nMels + m] = acc[m] / (b - a);
  }
  for (let m = 0; m < nMels; m++) {
    let mu = 0;
    for (let j = 0; j < nBeats; j++) mu += timbre[j * nMels + m];
    mu /= Math.max(1, nBeats);
    let v = 0;
    for (let j = 0; j < nBeats; j++) v += (timbre[j * nMels + m] - mu) ** 2;
    const sd = Math.sqrt(v / Math.max(1, nBeats));
    for (let j = 0; j < nBeats; j++) timbre[j * nMels + m] = sd > 1e-9 ? (timbre[j * nMels + m] - mu) / sd : 0;
  }

  const nBins = harmChroma.nBins ?? 144;
  const bpo = harmChroma.binsPerOctave ?? 24;
  const cqStep = (harmChroma.hop ?? 2048) / (harmChroma.sampleRate ?? sr);
  const nF = harmChroma.frames;
  const cls = new Int32Array(nBins);
  for (let bb = 0; bb < nBins; bb++) cls[bb] = Math.floor((bb * 12) / bpo) % 12;
  const pc = new Float64Array(12);
  for (let j = 0; j < nBeats; j++) {
    pc.fill(0);
    if (nF > 0) {
      let [a, b] = frameRange(t0[j], t1[j], cqStep, nF);
      if (b <= a) {
        a = Math.min(nF - 1, Math.max(0, Math.round((0.5 * (t0[j] + t1[j])) / cqStep)));
        b = a + 1;
      }
      for (let f = a; f < b; f++) {
        const row = f * nBins;
        for (let bb = 0; bb < nBins; bb++) pc[cls[bb]] += Math.exp(harmChroma.F[row + bb]);
      }
    }
    let norm = 0;
    for (let p = 0; p < 12; p++) norm += pc[p] * pc[p];
    norm = Math.sqrt(norm);
    for (let p = 0; p < 12; p++) chroma[j * 12 + p] = norm > 0 ? pc[p] / norm : 0;
  }

  const n = backing22k.length;
  for (let j = 0; j < nBeats; j++) {
    const a = Math.max(0, Math.min(n, Math.round(t0[j] * sr)));
    const b = Math.max(a, Math.min(n, Math.round(t1[j] * sr)));
    let s = 0;
    for (let i = a; i < b; i++) s += backing22k[i] * backing22k[i];
    loud[j] = b > a && s > 0 ? Math.max(JUMP.floorDb, 10 * Math.log10(s / (b - a))) : JUMP.floorDb;
    conf[j] = beatConf ? beatConf[j] ?? 1 : 1;
  }
  return { timbre, chroma, loud, conf, nBeats, nMels };
}

/**
 * Dbeat(i, j) [ANA §5.2]. Two silent (all-zero) chroma vectors count as identical.
 * @param {BeatFeatures & { nMels?: number }} f
 * @param {number} i
 * @param {number} j
 */
export function beatDistance(f, i, j) {
  const nMels = f.nMels ?? f.timbre.length / f.nBeats;
  let dot = 0;
  let ni = 0;
  let nj = 0;
  for (let p = 0; p < 12; p++) {
    const a = f.chroma[i * 12 + p];
    const b = f.chroma[j * 12 + p];
    dot += a * b;
    ni += a * a;
    nj += b * b;
  }
  let cos;
  if (ni > 0 && nj > 0) cos = Math.min(1, Math.max(-1, dot / Math.sqrt(ni * nj)));
  else cos = ni === 0 && nj === 0 ? 1 : 0;
  let mt = 0;
  for (let m = 0; m < nMels; m++) mt += Math.abs(f.timbre[i * nMels + m] - f.timbre[j * nMels + m]);
  mt /= nMels;
  const dl = Math.abs(f.loud[i] - f.loud[j]);
  return JUMP.wChroma * (1 - cos) + JUMP.wTimbre * Math.min(1, mt / JUMP.timbreScale) + JUMP.wLoud * Math.min(1, dl / JUMP.loudScaleDb);
}

/**
 * Dbar for every pair of bars [ANA §5.2]: `D[a·nBars + b]`, ∞ when the beat counts differ.
 * @param {BeatFeatures} features
 * @param {JumpGrid} grid
 * @returns {Float64Array}
 */
export function barDistances(features, grid) {
  const bars = grid.bars;
  const nBars = bars.length;
  const D = new Float64Array(nBars * nBars);
  for (let a = 0; a < nBars; a++) {
    D[a * nBars + a] = 0;
    for (let b = a + 1; b < nBars; b++) {
      const A = bars[a];
      const B = bars[b];
      let d = Infinity;
      if (A.beatCount === B.beatCount && A.beatCount > 0 && A.firstBeat + A.beatCount <= features.nBeats && B.firstBeat + B.beatCount <= features.nBeats) {
        d = 0;
        for (let k = 0; k < A.beatCount; k++) d += beatDistance(features, A.firstBeat + k, B.firstBeat + k);
        d /= A.beatCount;
      }
      D[a * nBars + b] = d;
      D[b * nBars + a] = d;
    }
  }
  return D;
}

/**
 * Vocal phrases [ANA §5.3]: runs where the vocals level exceeds max(p90 − 20 dB, −45 dBFS), gaps
 * shorter than 0.4 s merged, runs shorter than 0.5 s dropped.
 * @param {ArrayLike<number>|null|undefined} vocalsRms vocals level in dBFS per frame
 * @param {{ fps?: number }} [opts] frame rate (default 50)
 * @returns {[number, number][]} `[start, end]` in seconds
 */
export function vocalPhrases(vocalsRms, { fps = JUMP.vocalFps } = {}) {
  if (!vocalsRms || vocalsRms.length === 0) return [];
  const thr = Math.max(percentile(vocalsRms, JUMP.vocalPercentile) - JUMP.vocalRelDb, JUMP.vocalFloorDb);
  /** @type {[number, number][]} */
  const runs = [];
  let i = 0;
  const n = vocalsRms.length;
  while (i < n) {
    if (vocalsRms[i] > thr) {
      let j = i;
      while (j < n && vocalsRms[j] > thr) j++;
      const start = i / fps;
      const end = j / fps;
      const last = runs[runs.length - 1];
      if (last && start - last[1] < JUMP.vocalMergeS) last[1] = end;
      else runs.push([start, end]);
      i = j;
    } else i++;
  }
  return runs.filter(([a, b]) => b - a >= JUMP.vocalMinS);
}

/**
 * Per-bar backing level (dBFS, power mean of the bar's beats weighted by beat length).
 * @param {BeatFeatures} features
 * @param {JumpGrid} grid
 * @returns {Float64Array}
 */
export function barLevelsFromBeats(features, grid) {
  const { t0, t1 } = beatIntervals(grid);
  const out = new Float64Array(grid.bars.length);
  grid.bars.forEach((bar, i) => {
    let p = 0;
    let w = 0;
    for (let k = 0; k < bar.beatCount; k++) {
      const j = bar.firstBeat + k;
      if (j >= features.nBeats) break;
      const d = t1[j] - t0[j];
      p += d * 10 ** (features.loud[j] / 10);
      w += d;
    }
    out[i] = w > 0 && p > 0 ? Math.max(JUMP.floorDb, 10 * Math.log10(p / w)) : JUMP.floorDb;
  });
  return out;
}

/**
 * Index of the section that `out` targets [ANA §5.4]: the last section labelled `outro`; without one, the
 * last section that is not `silence` (a silent tail after the music is not an outro: jumping there would
 * just stop the band; fix round 4); else the last section; −1 without sections. `BarGraph` (js/nav) uses
 * the same rule, so `outQ` and the cue targets agree.
 * @param {{ label?: string }[]} sections
 */
export function outroSectionIndex(sections) {
  for (let i = sections.length - 1; i >= 0; i--) if (sections[i].label === 'outro') return i;
  for (let i = sections.length - 1; i >= 0; i--) if (sections[i].label !== 'silence') return i;
  return sections.length - 1;
}

/**
 * Fade-out bars: bars of the last section whose backing level is more than 10 dB below the song's
 * median bar level [ANA §5.3].
 * @param {ArrayLike<number>} barLevelDb
 * @param {{ startBar: number, endBar: number }[]} sections
 * @returns {Uint8Array}
 */
export function fadeOutBars(barLevelDb, sections) {
  const nBars = barLevelDb.length;
  const fade = new Uint8Array(nBars);
  if (nBars === 0) return fade;
  const med = median(barLevelDb);
  const last = sections[sections.length - 1] ?? { startBar: 0, endBar: nBars };
  for (let b = Math.max(0, last.startBar); b < Math.min(nBars, last.endBar); b++) {
    if (barLevelDb[b] < med - JUMP.fadeDb) fade[b] = 1;
  }
  return fade;
}

/** @param {number} v */
const r4 = (v) => (Number.isFinite(v) ? Math.round(v * 1e4) / 1e4 : null);

/**
 * @typedef {object} JumpInputs
 * @property {BeatFeatures} features
 * @property {JumpGrid} grid
 * @property {{ startBar: number, endBar: number, label?: string }[]} [sections]
 * @property {(Triad|null)[]} [beatTriad] per beat (chord rule)
 * @property {ArrayLike<number>} [beatChordConf] per beat (chord rule applies when both ≥ 0.6)
 * @property {ArrayLike<number>|null} [vocalsRms] vocals level in dBFS per frame (vocal rule)
 * @property {number} [vocalFps] frame rate of vocalsRms (default 50)
 * @property {boolean} [boundaryExempt] exempt section-boundary seams from the chord and vocal rules
 *   (default JUMP.boundaryExempt)
 */

/**
 * The whole jump analysis with its intermediate matrices (for tests and diagnostics).
 * `dseam[c·nBars + l]` and `mask[c·nBars + l]` for cut bar lines c = 0 … nBars and landing bars
 * l = 0 … nBars − 1; `q(c, l)` gives the quality (∞ when blocked).
 * @param {JumpInputs} inputs
 */
export function jumpDetails({ features, grid, sections, beatTriad, beatChordConf, vocalsRms, vocalFps = JUMP.vocalFps, boundaryExempt = JUMP.boundaryExempt }) {
  const bars = grid.bars;
  const nBars = bars.length;
  const dur = durationOf(grid);
  const secs = sections && sections.length ? sections : [{ startBar: 0, endBar: nBars, label: 'unknown' }];
  const Dbar = barDistances(features, grid);
  const phrases = vocalPhrases(vocalsRms, { fps: vocalFps });
  const barLevelDb = barLevelsFromBeats(features, grid);
  const fade = fadeOutBars(barLevelDb, secs);

  /** @param {number} x */
  const inVocal = (x) => phrases.some(([a, b]) => x > a + JUMP.vocalInsideS && x < b - JUMP.vocalInsideS);
  const lineX = Float64Array.from({ length: nBars + 1 }, (_, c) => (c < nBars ? bars[c].start : dur));
  const vocalAt = Uint8Array.from(lineX, (x) => (inVocal(x) ? 1 : 0));

  /** @param {number} bar */
  const triadAt = (bar) => {
    const j = bars[bar].firstBeat;
    return { t: beatTriad?.[j] ?? null, conf: beatChordConf ? beatChordConf[j] ?? 0 : 0 };
  };
  /** @param {Triad|null} a @param {Triad|null} b */
  const sameTriad = (a, b) => (a === null || b === null ? a === b : a.root === b.root && a.q === b.q);

  const starts = new Set(secs.map((s) => s.startBar));
  /** @param {number} c @param {number} l */
  const exempt = (c, l) => boundaryExempt && (c === nBars || starts.has(c)) && starts.has(l);

  const secOfBar = new Int32Array(nBars).fill(-1);
  secs.forEach((s, i) => {
    for (let b = Math.max(0, s.startBar); b < Math.min(nBars, s.endBar); b++) secOfBar[b] = i;
  });
  const factor = new Float64Array(nBars).fill(1);
  for (let l = 0; l < nBars; l++) {
    const s = secs[secOfBar[l]];
    if (!s) continue;
    if (l === s.startBar) factor[l] = JUMP.qSectionStart;
    else if ((l - s.startBar) % JUMP.phraseBars === 0) factor[l] = JUMP.qPhraseStart;
  }

  const dseam = new Float64Array((nBars + 1) * nBars).fill(Infinity);
  const mask = new Uint8Array((nBars + 1) * nBars);
  /** @type {number[]} */
  const finite = [];
  const minPerCut = new Float64Array(nBars + 1).fill(Infinity);
  for (let c = 0; c <= nBars; c++) {
    for (let l = 0; l < nBars; l++) {
      let m = 0;
      if (Math.abs(c - l) < JUMP.minJumpBars) m |= BLOCK.distance;
      let sum = 0;
      let terms = 0;
      let meterOk = true;
      if (c >= 1 && l >= 1) {
        const d = Dbar[(c - 1) * nBars + (l - 1)];
        if (!Number.isFinite(d)) meterOk = false;
        sum += d;
        terms++;
      }
      if (c < nBars) {
        const d = Dbar[c * nBars + l];
        if (!Number.isFinite(d)) meterOk = false;
        sum += d;
        terms++;
      }
      if (terms === 0) m |= BLOCK.edge;
      if (!meterOk) m |= BLOCK.meter;
      const free = exempt(c, l);
      if (c < nBars && !free) {
        const A = triadAt(c);
        const B = triadAt(l);
        if (A.conf >= JUMP.chordConfMin && B.conf >= JUMP.chordConfMin && !sameTriad(A.t, B.t)) m |= BLOCK.chord;
      }
      if (!free && (vocalAt[c] || vocalAt[l])) m |= BLOCK.vocal;
      if ((c >= 1 && fade[c - 1]) || fade[l]) m |= BLOCK.fade;
      const idx = c * nBars + l;
      mask[idx] = m;
      if (terms > 0 && meterOk) dseam[idx] = sum / terms;
      if (m === 0) {
        finite.push(dseam[idx]);
        if (dseam[idx] < minPerCut[c]) minPerCut[c] = dseam[idx];
      }
    }
  }

  // Adaptive τ [ANA §5.3].
  let tau = null;
  /** @type {{ tau0: number, p10: number, p50: number, need: number }|null} */
  let tauInfo = null;
  if (finite.length) {
    const need = Math.ceil(nBars * JUMP.tauCutFrac);
    const mins = Array.from(minPerCut).filter(Number.isFinite).sort((a, b) => a - b);
    const tau0 = mins.length >= need && need > 0 ? mins[need - 1] : Infinity;
    const p10 = percentile(finite, JUMP.tauLoP);
    const p50 = percentile(finite, JUMP.tauHiP);
    tau = Math.max(JUMP.tauMin, Math.min(p50, Math.max(p10, tau0)));
    tauInfo = { tau0, p10, p50, need };
  }

  /** q of the seam c → l (Infinity when blocked or out of range). @param {number} c @param {number} l */
  const q = (c, l) => {
    if (tau === null || !(c >= 0 && c <= nBars && l >= 0 && l < nBars)) return Infinity;
    const idx = c * nBars + l;
    if (mask[idx] !== 0) return Infinity;
    return (dseam[idx] / tau) * factor[l];
  };

  /** @type {{ from: number, to: number, d: number, q: number }[]} */
  const edges = [];
  for (let c = 0; c <= nBars; c++) {
    /** @type {{ l: number, q: number }[]} */
    const cand = [];
    for (let l = 0; l < nBars; l++) {
      const v = q(c, l);
      if (v <= JUMP.edgeMaxQ) cand.push({ l, q: v });
    }
    cand.sort((a, b) => a.q - b.q || Math.abs(c - a.l) - Math.abs(c - b.l) || a.l - b.l);
    for (const e of cand.slice(0, JUMP.maxEdgesPerCut)) {
      edges.push({ from: c, to: e.l, d: /** @type {number} */ (r4(dseam[c * nBars + e.l])), q: /** @type {number} */ (r4(e.q)) });
    }
  }

  const againQ = secs.map((s) => r4(q(s.endBar, s.startBar)));
  const nextQ = Array.from({ length: nBars }, (_, b) => {
    const s = secOfBar[b];
    return s >= 0 && s + 1 < secs.length ? r4(q(b, secs[s + 1].startBar)) : null;
  });
  const oi = outroSectionIndex(secs);
  const outroStart = oi >= 0 ? secs[oi].startBar : Math.max(0, nBars - 2);
  const outQ = Array.from({ length: nBars }, (_, b) => r4(q(b, outroStart)));
  /** @type {Record<string, (number|null)[]>} */
  const vampQ = {};
  for (const n of JUMP.vampBars) {
    vampQ[n] = Array.from({ length: nBars }, (_, b) => {
      const s = secs[secOfBar[b]];
      if (!s || (b - s.startBar) % n !== 0 || b + n > s.endBar) return null;
      return r4(q(b + n, b));
    });
  }

  /** @type {Jump} */
  const jump = {
    version: 1,
    tau: tau === null ? null : r4(tau),
    edges,
    vampQ: /** @type {Jump['vampQ']} */ (vampQ),
    againQ,
    nextQ,
    outQ,
  };
  return { jump, nBars, Dbar, dseam, mask, tau, tauInfo, q, phrases, vocalAt, barLevelDb, fade, factor, minPerCut };
}

/**
 * Build the jump graph JSON [ANA §5.5] (∞ written as null).
 * @param {JumpInputs} inputs
 * @returns {Jump}
 */
export function buildJumpGraph(inputs) {
  return jumpDetails(inputs).jump;
}
