// IntensityFollower: how hard the player is playing → per-bar stem gain targets for the band
// (ARCHITECTURE.md §9.4 rule R3, §9.5, §2.13).
//
// Inputs (10 Hz, `FollowLevel` from `ctx.services.follow.onLevel`, R2/R3): the bleed-subtracted level `gateDb`
// (§9.5 ✱: the level is `FollowLevel.gateDb`; `FollowLevel.levelDb`, the raw input level, is used only when
// `gateDb` is missing), `onsetRate` (onsets per second over the last 2 s, picked on gate-open frames only, R2's
// shared `OnsetPicker`) and `gateOpen`. The caller adds where the player is: `x` (the song second the player heard at
// the sample's capture time) or `bar`, and optionally `barS` (the bar's length in context seconds) and `rate`.
// The reference rate is `analysis.intensity.instrumentOnsetRate`, computed by the same picker on the reference
// (§8.2).
//
//   loud  = smoothstep(−9 dB, +9 dB, recent − contour − usual)           0.5 = as loud as usual
//   dense = clamp((onsetRate / refShape) / liveScale, 0, 2) / 2                   live-relative (§9.5 ✱, R2)
//           refShape = refRate / refMed over the live window; liveScale = the player's rate per unit of refShape
//   I_raw = 0.6·loud + 0.4·dense            only while the gate is open; held otherwise
//   I     = EMA with a span of 2 bars (time constant 1 bar)
//   level = I < 0.35 → low, I > 0.7 → high, else mid; leaving low needs I ≥ 0.40, leaving high needs I ≤ 0.65
//   gains (dB, relative to the user's mix): low → drums −9, bass −3, piano/other/guitar −2, vocals 0;
//           mid → 0; high → drums +1, bass +1; never below the floors (drums −9 dB, every other stem −4 dB);
//           the instrument stem is never touched
//
// As built (N3); each point is in the N3 handback with its measurements:
// - `loud` does not use the running peak `lp` (§9.5 wrote smoothstep(lp − 18, lp − 3, level)). Measured on R2's
//   Karplus-Strong fixture through the real LiveFrontEnd: gate-open samples sit within about 0.6 dB of `lp` while
//   strumming, so that term is ≈ 1 for any steady playing (I ≈ 0.8, "high" from the second bar), and a −9 dB passage
//   moved it for only about 2 bars because `lp` releases at 1 dB/s. Instead:
//   · recent = the 80th percentile of the gate-open levels over the last bar (it moves with the player's gain; a
//     mean of frame levels moves less, because a louder player opens the gate on more quiet frames);
//   · usual = the median over the last 16 gate-open bars of each bar's 80th percentile, leaving out bars more than
//     3 dB from it (a soft or loud passage does not redefine "usual") unless 16 such bars come in a row (the
//     player's level really changed); `loud` is 0.5 until 2 gate-open bars are known;
//   · contour = the reference instrument's bar level (`analysis.intensity.barDb` of the instrument stem,
//     compensated by its activity fraction, since barDb is an RMS over the whole bar) minus its median over the
//     bars where the reference plays, weighted 0.5 (`contourWeight`): the recording's own dynamics, half taken
//     out. With the full contour the KS fixture's driven live riff read "high" (the live drive compresses single
//     notes against strums less than the clean reference does); without it the app's `basic` take read "low"
//     through its whole solo, where the recording itself is 6 dB quieter. 0 where barDb is missing or the
//     reference does not play.
// - `dense` is live-relative, as §9.5 ✱ prescribes, but the player's norm is measured against the reference shape
//   of the same bars (N3 fix round 1): liveScale = the median over the last 8 gate-open bars of each bar's
//   Σ onsetRate / Σ refShape over its gate-open samples (a bar counts when ≥ 50 % of its samples had the gate
//   open), i.e. the player's onset rate in a bar of the song's median density. §9.5's liveMed (the median of the
//   raw live rate) mixed a running live norm with a song-wide reference norm, so for a player who follows the
//   recording `dense` measured the section instead of the player (0.25 in a section twice as dense as the song,
//   1 in one half as dense). With liveScale, playing as the recording does reads 0.5 in every section.
//   refMed = the median of the reference rate over the bars where the reference plays (rate > 0 and, when
//   known, instrumentActiveFrac ≥ 0.5). `dense` is 0.5 (neutral) while fewer than 2 live bars are known and
//   when the song has no reference rates (`instrumentOnsetRate: null`); the reference shape is 1 in bars where
//   the reference does not play (the player is then compared with their own norm only). The reference rate,
//   refMed and liveScale are floored at 0.5 onsets/s before dividing. The 8-bar window has no outlier rule
//   (unlike `usual`): the live picker counts strums about 3× as often as the reference while it counts single
//   notes about 1×, so a change of technique moves liveScale by about 3× and must be re-learned within a few bars.
// - The reference rate is averaged over the same 2 s window the live rate covers (`x` − 2 s·rate … `x`), so a
//   section change does not move the ratio before the live window reaches it; with only `bar` given it is
//   `refRate[bar]`.
// - Level changes are decided per bar line by `targetsForBar` (the caller applies them at that bar line with a
//   half-bar ramp): at most one level step per bar.
//
// Pure module: no window, document, navigator or Web Audio.

import { median, percentile } from '../dsp/stats.js';

/** @typedef {import('../contracts/types.js').Analysis} Analysis */
/** @typedef {import('../contracts/types.js').StemName} StemName */
/** @typedef {'low'|'mid'|'high'} IntensityLevel */
/**
 * @typedef {{ levelDb?: number, gateDb?: number, lp?: number, onsetRate: number, gateOpen: boolean, tCap?: number,
 *             x?: number|null, bar?: number|null, barS?: number, rate?: number }} LevelSample
 *   a FollowLevel (§2.11) plus the player's position: `x` song seconds (preferred) or `bar`; `barS` = bar length
 *   in context seconds (default: from the analysis at rate 1); `rate` = playback rate (default 1); `lp` is not
 *   used (see the header)
 * @typedef {{ intensity: number, level: IntensityLevel, gainsDb: Partial<Record<StemName, number>>, changed: boolean,
 *             target: IntensityLevel }} BarTargets
 *   target = the level I asks for (with hysteresis); level = where the band goes this bar (one step at most)
 */

/** §9.5 constants (seconds, dB, onsets per second, fractions). */
export const INTENSITY = Object.freeze({
  /** weights of I_raw */
  wLoud: 0.6,
  wDense: 0.4,
  /** recent = this percentile of the gate-open levels over the last bar (and of each bar, for `usual`) */
  levelPct: 0.8,
  /** loud = smoothstep(−loudSpanDb, +loudSpanDb, recent − contour − usual) */
  loudSpanDb: 9,
  /** usual = the median over this many gate-open bars, … */
  loudBars: 16,
  /** … leaving out bars further than this from it (dB) … */
  loudOutlierDb: 3,
  /** … unless this many such bars come in a row */
  loudReanchorBars: 16,
  /** both onset rates are floored at this before dividing (§9.5's max(refRate, 0.5)) */
  rateFloor: 0.5,
  /** liveScale: median over this many gate-open bars … */
  liveBars: 8,
  /** … and `dense` stays 0.5 until this many are known */
  liveMinBars: 2,
  /** weight of the reference's bar-level contour in `loud` (0: the player's level alone) */
  contourWeight: 0.5,
  /** a reference bar level at or below this (dBFS) counts as silent */
  refSilentDb: -60,
  /** a bar is gate-open when at least this fraction of its samples had the gate open */
  barOpenFrac: 0.5,
  /** … and it has at least this many samples */
  barMinSamples: 3,
  /** the live onset rate covers this many seconds (R2 `FOLLOW.onsetRateS`) */
  liveWindowS: 2,
  /** a reference bar plays when instrumentActiveFrac ≥ this */
  refActiveFrac: 0.5,
  /** EMA span in bars (α = 2/(N+1) per sample ⇔ time constant ≈ span/2) */
  emaSpanBars: 2,
  /** level thresholds and hysteresis */
  lowBelow: 0.35,
  highAbove: 0.7,
  hysteresis: 0.05,
  /** I before any gate-open sample (the band's normal mix) */
  initial: 0.5,
  /** bar length when nothing better is known (s) */
  defaultBarS: 2,
});

/** Gain targets per level, dB relative to the user's mix (§9.5). Stems not named get 0 dB. */
export const LEVEL_GAINS_DB = Object.freeze({
  low: Object.freeze({ drums: -9, bass: -3, piano: -2, other: -2, guitar: -2, vocals: 0 }),
  mid: Object.freeze({}),
  high: Object.freeze({ drums: 1, bass: 1 }),
});

/** The lowest intensity gain per stem (§9.5): drums −9 dB, every other stem −4 dB. */
export const FLOOR_DB = Object.freeze({ drums: -9, others: -4 });

/** Level order, low to high. */
export const LEVELS = Object.freeze(/** @type {IntensityLevel[]} */ (['low', 'mid', 'high']));

/** @param {number} v @param {number} lo @param {number} hi */
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

/**
 * Hermite smoothstep: 0 below e0, 1 above e1.
 * @param {number} e0 @param {number} e1 @param {number} v
 */
export function smoothstep(e0, e1, v) {
  if (!(e1 > e0)) return v >= e1 ? 1 : 0;
  const t = clamp((v - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * The level I asks for, given where the band is now (hysteresis: entering low or high uses the plain
 * thresholds; leaving them needs the threshold crossed by `hysteresis`).
 * @param {number} I
 * @param {IntensityLevel} current
 * @param {{ lowBelow?: number, highAbove?: number, hysteresis?: number }} [o]
 * @returns {IntensityLevel}
 */
export function classifyLevel(I, current, { lowBelow = INTENSITY.lowBelow, highAbove = INTENSITY.highAbove, hysteresis = INTENSITY.hysteresis } = {}) {
  const eps = 1e-9; // 0.7 − 0.05 is 0.6499999999999999 in binary floating point
  const lowEdge = current === 'low' ? lowBelow + hysteresis : lowBelow;
  const highEdge = current === 'high' ? highAbove - hysteresis : highAbove;
  if (current === 'low') return I >= lowEdge - eps ? (I > highAbove ? 'high' : 'mid') : 'low';
  if (current === 'high') return I <= highEdge + eps ? (I < lowBelow ? 'low' : 'mid') : 'high';
  return I < lowBelow ? 'low' : I > highAbove ? 'high' : 'mid';
}

/**
 * One level step from `current` toward `target` (low ↔ mid ↔ high).
 * @param {IntensityLevel} current @param {IntensityLevel} target
 * @returns {IntensityLevel}
 */
export function stepToward(current, target) {
  const a = LEVELS.indexOf(current);
  const b = LEVELS.indexOf(target);
  if (a < 0) return 'mid';
  if (b < 0 || a === b) return current;
  return LEVELS[a + Math.sign(b - a)];
}

/**
 * Gain targets of a level for the backing stems (the instrument stem is never touched), clamped to the floors.
 * @param {IntensityLevel} level
 * @param {readonly string[]} stems
 * @param {string|null} instrumentStem
 * @param {Partial<Record<IntensityLevel, Record<string, number>>>} [table]
 * @returns {Partial<Record<StemName, number>>}
 */
export function gainsFor(level, stems, instrumentStem, table = LEVEL_GAINS_DB) {
  const row = /** @type {Record<string, number>} */ (table[level] ?? {});
  /** @type {Record<string, number>} */
  const out = {};
  for (const s of stems) {
    if (s === instrumentStem) continue;
    const db = Number.isFinite(row[s]) ? row[s] : 0;
    out[s] = Math.max(db, s === 'drums' ? FLOOR_DB.drums : FLOOR_DB.others);
  }
  return /** @type {Partial<Record<StemName, number>>} */ (out);
}

export class IntensityFollower {
  /** @type {StemName[]} */ #stems;
  /** @type {StemName|null} */ #instrument;
  /** @type {Float64Array|null} per-bar reference onset rate */ #refRate = null;
  /** @type {Float64Array|null} per-bar reference activity */ #refActive = null;
  /** @type {Float64Array|null} per-bar reference level of the instrument stem (dB, analysis.intensity.barDb) */ #refDb = null;
  #refDbMed = NaN;
  /** @type {{ t: number, db: number }[]} gate-open levels of the last bar */ #recent = [];
  /** @type {Float64Array} bar starts (s) */ #barStart;
  /** @type {Float64Array} bar ends (s) */ #barEnd;
  #refMed = NaN;
  #I = INTENSITY.initial;
  #raw = INTENSITY.initial;
  #loud = NaN;
  #dense = 0.5;
  /** the reference shape of the last sample (1: none) */ #shape = 1;
  /** @type {IntensityLevel} */ #level = 'mid';
  /** @type {IntensityLevel} */ #target = 'mid';
  /** @type {number[]} the last gate-open bars' live scale (Σ onsetRate / Σ refShape) */ #liveBars = [];
  /** @type {number[]} the last gate-open bars' mean levels (dB) */ #levelBars = [];
  /** @type {number[]} gate-open bar levels outside ±loudOutlierDb of the usual level, in a row (dB) */ #outBars = [];
  /** @type {{ bar: number, n: number, open: number, sum: number, shape: number, dbs: number[], dur: number }|null} the bar being accumulated */ #acc = null;
  /** @type {number|null} */ #lastT = null;
  /** @type {BarTargets|null} */ #last = null;
  /** @type {number|null} */ #lastTBar = null;
  #samples = 0;

  /**
   * @param {{ analysis?: Analysis|null, stems?: readonly StemName[], instrumentStem?: StemName|null }} [o]
   *   analysis: its `bars` and `intensity.instrumentOnsetRate`/`instrumentActiveFrac` (both may be missing);
   *   stems: the song's stems; instrumentStem: the player's stem (never given an intensity gain)
   */
  constructor({ analysis = null, stems = [], instrumentStem = null } = {}) {
    this.#stems = [...stems];
    this.#instrument = instrumentStem;
    const bars = Array.isArray(analysis?.bars) ? analysis.bars : [];
    this.#barStart = Float64Array.from(bars, (b) => Number(b.start));
    this.#barEnd = Float64Array.from(bars, (b) => Number(b.end));
    const it = analysis?.intensity ?? null;
    const rate = Array.isArray(it?.instrumentOnsetRate) ? it.instrumentOnsetRate : null;
    const act = Array.isArray(it?.instrumentActiveFrac) ? it.instrumentActiveFrac : null;
    const k = Array.isArray(it?.stems) && instrumentStem ? it.stems.indexOf(instrumentStem) : -1;
    const row = k >= 0 && Array.isArray(it?.barDb?.[k]) ? it.barDb[k] : null;
    if (row && INTENSITY.contourWeight > 0) {
      // barDb is the RMS over the whole bar; while playing, the reference is louder by 1/activity (power).
      this.#refDb = Float64Array.from(row, (v, b) => {
        if (typeof v !== 'number' || !Number.isFinite(v)) return NaN;
        const f = act && Number.isFinite(act[b]) ? Number(act[b]) : 1;
        return f > 0 ? v - 10 * Math.log10(Math.min(1, f)) : NaN;
      });
      /** @type {number[]} */
      const vals = [];
      for (let b = 0; b < this.#refDb.length; b++) {
        if (this.#refDb[b] > INTENSITY.refSilentDb && !(act && Number.isFinite(act[b]) && act[b] < INTENSITY.refActiveFrac)) vals.push(this.#refDb[b]);
      }
      this.#refDbMed = vals.length ? median(vals) : NaN;
    }
    if (rate) {
      this.#refRate = Float64Array.from(rate, (v) => (typeof v === 'number' && Number.isFinite(v) ? v : NaN));
      if (act) this.#refActive = Float64Array.from(act, (v) => (typeof v === 'number' && Number.isFinite(v) ? v : NaN));
      /** @type {number[]} */
      const playing = [];
      for (let b = 0; b < this.#refRate.length; b++) if (this.#refPlays(b)) playing.push(this.#refRate[b]);
      this.#refMed = playing.length ? median(playing) : NaN;
    }
  }

  /** The current intensity I (0…1). */
  get intensity() { return this.#I; }
  /** The level the band is at (after the last `targetsForBar`). @returns {IntensityLevel} */
  get level() { return this.#level; }
  /** The level I currently asks for (with hysteresis). @returns {IntensityLevel} */
  get target() { return this.#target; }
  /**
   * Diagnostics: the last loud and dense terms, I_raw, liveScale (onsets/s at the reference's median density;
   * `liveMed` is the same value under its §9.5 name), refShape (of the last sample), refMed and the sample count.
   */
  get diag() {
    return {
      loud: this.#loud, dense: this.#dense, raw: this.#raw, I: this.#I, level: this.#level, target: this.#target,
      liveScale: this.#liveBars.length ? median(this.#liveBars) : NaN, liveMed: this.#liveBars.length ? median(this.#liveBars) : NaN,
      liveBars: this.#liveBars.length, refShape: this.#shape, refMed: this.#refMed,
      levelRef: this.#levelBars.length ? median(this.#levelBars) : NaN, levelBars: this.#levelBars.length,
      outBars: this.#outBars.length,
      samples: this.#samples,
    };
  }
  /** True when the analysis has per-bar reference onset rates. */
  get hasReference() { return this.#refRate !== null && Number.isFinite(this.#refMed); }

  /** Back to the band's normal mix: I = 0.5, level mid, live history forgotten. */
  reset() {
    this.#I = INTENSITY.initial;
    this.#raw = INTENSITY.initial;
    this.#loud = NaN;
    this.#dense = 0.5;
    this.#shape = 1;
    this.#level = 'mid';
    this.#target = 'mid';
    this.#liveBars = [];
    this.#levelBars = [];
    this.#outBars = [];
    this.#recent = [];
    this.#acc = null;
    this.#lastT = null;
    this.#last = null;
    this.#lastTBar = null;
    this.#samples = 0;
  }

  /** The band back at the normal mix (level mid) without forgetting I or the player's history. */
  resetLevel() {
    this.#level = 'mid';
    this.#target = classifyLevel(this.#I, 'mid');
    this.#last = null;
    this.#lastTBar = null;
  }

  /** @param {number} b */
  #refPlays(b) {
    const r = this.#refRate?.[b];
    if (!(r > 0)) return false;
    const a = this.#refActive?.[b];
    return a === undefined || Number.isNaN(a) || a >= INTENSITY.refActiveFrac;
  }

  /** Bar index of song second x (−1 before the first bar). @param {number} x */
  #barOf(x) {
    const s = this.#barStart;
    if (!s.length || x < s[0]) return -1;
    let lo = 0;
    let hi = s.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (s[mid] <= x) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  /** @param {number} b */
  #barLen(b) {
    if (b >= 0 && b < this.#barStart.length) {
      const d = this.#barEnd[b] - this.#barStart[b];
      if (d > 0) return d;
    }
    return INTENSITY.defaultBarS;
  }

  /**
   * The reference's shape factor refRate/refMed for the live window ending at `x` (or in `bar`): 1 when the
   * reference does not play there or has no rates.
   * @param {number|null} x @param {number} bar @param {number} rate
   */
  #refShape(x, bar, rate) {
    const R = this.#refRate;
    if (!R || !Number.isFinite(this.#refMed)) return 1;
    const med = Math.max(this.#refMed, INTENSITY.rateFloor);
    if (x !== null && Number.isFinite(x) && this.#barStart.length) {
      // Time-weighted mean over the bars that the live 2 s window covers (song seconds = 2 s · rate).
      const x0 = x - INTENSITY.liveWindowS * rate;
      let w = 0;
      let sum = 0;
      for (let b = Math.max(0, this.#barOf(x0)); b < this.#barStart.length && this.#barStart[b] < x; b++) {
        const lo = Math.max(x0, this.#barStart[b]);
        const hi = Math.min(x, this.#barEnd[b]);
        if (hi <= lo) continue;
        const d = hi - lo;
        const plays = this.#refPlays(b);
        sum += d * (plays ? Math.max(R[b], INTENSITY.rateFloor) / med : 1);
        w += d;
      }
      return w > 0 ? sum / w : 1;
    }
    if (bar < 0 || bar >= R.length || !this.#refPlays(bar)) return 1;
    return Math.max(R[bar], INTENSITY.rateFloor) / med;
  }

  /**
   * Learn the player's usual level from a gate-open bar's mean level: the median of the last `loudBars` bars,
   * leaving out bars more than `loudOutlierDb` away from it (a soft or loud passage must not move what "usual"
   * means), unless `loudReanchorBars` such bars come in a row (the player's level really changed).
   * @param {number} db
   */
  #learnLevel(db) {
    const bars = this.#levelBars;
    if (bars.length >= INTENSITY.liveMinBars && Math.abs(db - median(bars)) > INTENSITY.loudOutlierDb) {
      this.#outBars.push(db);
      if (this.#outBars.length < INTENSITY.loudReanchorBars) return;
      bars.length = 0;
      bars.push(...this.#outBars);
    } else {
      bars.push(db);
    }
    this.#outBars = [];
    while (bars.length > INTENSITY.loudBars) bars.shift();
  }

  /** Close the bar being accumulated (it joins liveScale and the usual level when its gate was mostly open). */
  #closeBar() {
    const a = this.#acc;
    this.#acc = null;
    if (!a || a.n < INTENSITY.barMinSamples || a.open / a.n < INTENSITY.barOpenFrac || a.open === 0) return;
    this.#liveBars.push(a.sum / Math.max(a.shape, 1e-9));
    if (this.#liveBars.length > INTENSITY.liveBars) this.#liveBars.shift();
    this.#learnLevel(percentile(a.dbs, INTENSITY.levelPct) - this.#contour(a.bar));
  }

  /**
   * The reference's level shape in bar `b` (dB above its own median level), weighted by contourWeight: 0 when the
   * reference level is unknown or the reference does not play there.
   * @param {number} b
   */
  #contour(b) {
    const db = this.#refDb?.[b];
    if (db === undefined || !Number.isFinite(db) || !Number.isFinite(this.#refDbMed) || db <= INTENSITY.refSilentDb) return 0;
    const a = this.#refActive?.[b];
    if (a !== undefined && Number.isFinite(a) && a < INTENSITY.refActiveFrac) return 0;
    return INTENSITY.contourWeight * (db - this.#refDbMed);
  }

  /**
   * One level sample (10 Hz). Samples without a position are ignored.
   * @param {LevelSample} s
   */
  onLevel(s) {
    if (!s) return;
    const x = typeof s.x === 'number' && Number.isFinite(s.x) ? s.x : null;
    let bar = x !== null ? this.#barOf(x) : (Number.isInteger(s.bar) ? /** @type {number} */ (s.bar) : null);
    if (bar === null) return;
    if (bar < 0) bar = 0;
    const rate = Number.isFinite(s.rate) && /** @type {number} */ (s.rate) > 0 ? /** @type {number} */ (s.rate) : 1;
    const barS = Number.isFinite(s.barS) && /** @type {number} */ (s.barS) > 0 ? /** @type {number} */ (s.barS) : this.#barLen(bar) / rate;
    const t = Number.isFinite(s.tCap) ? /** @type {number} */ (s.tCap) : null;
    let dt = 0.1;
    if (t !== null && this.#lastT !== null) dt = clamp(t - this.#lastT, 0, 0.5);
    if (t !== null) this.#lastT = t;
    this.#samples++;

    // Per-bar live statistics for liveScale: a new bar index, or more than 1.5 bars in one index (a 1-bar loop).
    if (this.#acc && (this.#acc.bar !== bar || this.#acc.dur > 1.5 * barS)) this.#closeBar();
    if (!this.#acc) this.#acc = { bar, n: 0, open: 0, sum: 0, shape: 0, dbs: [], dur: 0 };
    const acc = this.#acc;
    acc.n++;
    acc.dur += dt;
    const onsetRate = Number.isFinite(s.onsetRate) ? Math.max(0, s.onsetRate) : 0;
    const level = Number.isFinite(s.gateDb) ? /** @type {number} */ (s.gateDb) : Number(s.levelDb);
    const open = Boolean(s.gateOpen) && Number.isFinite(level);
    const tNow = t ?? this.#samples * 0.1;
    while (this.#recent.length && this.#recent[0].t < tNow - barS) this.#recent.shift();
    if (open) {
      // The reference's shape over the window this live rate covers (1 without reference rates).
      this.#shape = this.#refShape(x, bar, rate);
      acc.open++;
      acc.sum += onsetRate;
      acc.shape += this.#shape;
      acc.dbs.push(level);
      this.#recent.push({ t: tNow, db: level });
    }

    if (open) {
      // loud: the recent level (the 80th percentile of the last bar's gate-open levels) against the player's usual
      // level (0.5 there, 0 at −loudSpanDb, 1 at +loudSpanDb).
      const recent = this.#recent.length >= INTENSITY.barMinSamples ? percentile(this.#recent.map((r) => r.db), INTENSITY.levelPct) : NaN;
      this.#loud = this.#levelBars.length >= INTENSITY.liveMinBars && Number.isFinite(recent)
        ? smoothstep(-INTENSITY.loudSpanDb, INTENSITY.loudSpanDb, recent - this.#contour(bar) - median(this.#levelBars))
        : 0.5;
      if (this.#refRate === null || !Number.isFinite(this.#refMed) || this.#liveBars.length < INTENSITY.liveMinBars) {
        this.#dense = 0.5;
      } else {
        const liveScale = Math.max(median(this.#liveBars), INTENSITY.rateFloor);
        this.#dense = clamp(onsetRate / (liveScale * Math.max(this.#shape, 1e-9)), 0, 2) / 2;
      }
      this.#raw = INTENSITY.wLoud * this.#loud + INTENSITY.wDense * this.#dense;
    }
    // EMA with a span of N = emaSpanBars bars of samples: α = 2/(N+1), as a continuous time constant.
    const n = Math.max(1, (INTENSITY.emaSpanBars * barS) / Math.max(dt, 1e-3));
    const tau = ((n - 1) / 2) * Math.max(dt, 1e-3);
    const alpha = tau > 0 ? 1 - Math.exp(-dt / tau) : 1;
    this.#I = clamp(this.#I + alpha * (this.#raw - this.#I), 0, 1);
    this.#target = classifyLevel(this.#I, this.#level);
  }

  /**
   * The band's targets for the bar starting at bar line `bar`: at most one level step from the current one.
   * Call it once per bar line; a repeated call with the same `tBar` returns the same result without stepping.
   * `bar` does not enter the decision (I already reflects where the player is; §2.13 names it): a bar line can
   * come twice (a vamp, an extension), so the repeat guard uses `tBar`.
   * @param {number} bar
   * @param {{ tBar?: number }} [o]
   * @returns {BarTargets}
   */
  targetsForBar(bar, { tBar } = {}) {
    if (tBar !== undefined && this.#last && this.#lastTBar !== null && Math.abs(tBar - this.#lastTBar) < 1e-6) return { ...this.#last, changed: false };
    const target = classifyLevel(this.#I, this.#level);
    this.#target = target;
    const next = stepToward(this.#level, target);
    const changed = next !== this.#level;
    this.#level = next;
    const res = { intensity: this.#I, level: next, gainsDb: gainsFor(next, this.#stems, this.#instrument), changed, target };
    this.#last = res;
    this.#lastTBar = tBar ?? null;
    return { ...res, gainsDb: { ...res.gainsDb } };
  }

  /** Gain targets of a level for this song's backing stems. @param {IntensityLevel} level */
  gainsFor(level) { return gainsFor(level, this.#stems, this.#instrument); }
}
