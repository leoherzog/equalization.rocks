// Pure musical-grid queries over an Analysis (ARCHITECTURE.md §2.2, [ANA §2.5]).
//
// Conventions:
// - Bars and beats are 0-based. Everything before the first downbeat is the pickup bar −1, which
//   spans [0, bars[0].start); the beats in it are the last `pickupBeats` beats of a virtual bar.
// - Bar i spans [bars[i].start, bars[i].end); the last bar ends at `duration`. `barStart(nBars)` and
//   `barEnd(nBars)` are `duration` (the song-end line).
// - Fractions and phases are clamped to [0, 1].
// - Tempo (fix round 4): beat lengths, `tempo.localBpm` and `tempo.songBpm` all come from the
//   estimator below (`localBeatLengths`, `songBeatLength`, `tempoOf`), never from medians of
//   inter-beat intervals, which snap to the analysis frame grid (20 ms: 180 BPM read as 176.5).
// Pure module: no browser globals.

/** @typedef {import('./types.js').Analysis} Analysis */
/** @typedef {import('./types.js').Section} Section */
/** @typedef {import('./types.js').Bar} Bar */

/**
 * First index i with arr[i] > x (arr ascending); arr.length if none.
 * @param {ArrayLike<number>} arr
 * @param {number} x
 */
function upperBound(arr, x) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] > x) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/** @param {number} v @param {number} lo @param {number} hi */
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

/** @param {number[]} values (sorted in place) */
function median(values) {
  values.sort((a, b) => a - b);
  const m = values.length >> 1;
  return values.length % 2 ? values[m] : 0.5 * (values[m - 1] + values[m]);
}

// ---------------------------------------------------------------------------------------------
// Tempo from beat times (fix round 4).
//
// The local beat length at beat j is the slope of a weighted least-squares line through
// (beat number, beat time) over a window around j. A slope has no frame quantisation: beats on a
// 20 ms grid at 180 BPM give 16.67 frames per beat, where a median of intervals can only give 16
// or 17. Details:
// - Beat numbers (`beatNumbers`): 0, 1, 2, …, except that an interval of k ≥ 2 local periods (a beat
//   the DBN dropped) advances the number by k.
// - Window: beat j's length is its own interval j → j + 1, so the window is centred on that interval,
//   h0 beats either side of it (beats j − h0 … j + 1 + h0), with h0 = clamp(ceil(spanS / median
//   interval), 4, 16) (9 at 180 BPM, 6 at 120, 4 below 80 BPM), shifted inside the song at its ends so
//   every beat has a full window (the last beat takes the last interval).
//   A real band's beats scatter about ±12 ms around its tempo; over ±4 beats that alone moves the
//   slope by more than 1 % at 180 BPM (measured on a real song with a click track), ±3 s does not.
// - Weights: (beatConf / median beatConf)², clamped to [weightFloor, 1] (uniform without usable
//   confidences). Beats the DBN placed with no evidence (a break, a ring-out) barely count, and
//   while a window's weight is below minWeightFrac × its beat count it widens by 1.5× (h grows), so a
//   weak stretch takes its tempo from the confident beats around it.
// - Steps: when the centred fit's RMS residual exceeds kinkFrac × the median interval (a tempo step,
//   a dropped beat) and the window that starts with interval j (beats j … j + 1 + 2h0) or the one that
//   ends with it (j − 2h0 … j + 1) fits with less than sideRatio × that residual, the better one-sided
//   slope is used, so a step is not smeared over the window: the beats before it keep the old tempo
//   and the first beat of the new tempo has the new length.
// The song tempo is 60 / the median local beat length; when the song is steady (≥ steadyFrac of the
// beats within ±steadyTol of that median) it is refined to the pooled least-squares slope over the
// runs of steady beats (one intercept per run; a run ends at an interval more than splitFrac off its
// beat-number step × the median, e.g. at an extra beat), which is exact to ≪ 0.1 % on a quantised click.

/** Constants of the tempo estimator (ARCHITECTURE.md §2.2, As built (fix round 4)). */
export const TEMPO_EST = Object.freeze({
  spanS: 3,
  minHalfBeats: 4,
  maxHalfBeats: 16,
  minWeightFrac: 0.6,
  weightFloor: 0.02,
  minConfRef: 0.05,
  kinkFrac: 0.06,
  sideRatio: 0.5,
  steadyTol: 0.015,
  steadyFrac: 0.75,
  splitFrac: 0.3,
});

/** Beat lengths are rounded to 0.1 ns (exact grids then give exact lengths). @param {number} v */
const roundLen = (v) => Math.round(v * 1e10) / 1e10;
/** BPM values are rounded to 1e-4 BPM (as stored in analysis.json). @param {number} v */
const roundBpm = (v) => Math.round(v * 1e4) / 1e4;

/**
 * Regression weights from beat confidences: (conf / median conf)² clamped to [weightFloor, 1];
 * `null` (uniform weights) when `beatConf` is missing, has the wrong length or a non-numeric entry,
 * or its median is below `minConfRef` (no confidence information, e.g. the fallback grid).
 * @param {ArrayLike<number>} beats
 * @param {ArrayLike<number>|null|undefined} beatConf
 * @returns {Float64Array|null}
 */
export function beatWeights(beats, beatConf) {
  const n = beats.length;
  if (!beatConf || beatConf.length !== n || n === 0) return null;
  const c = new Array(n);
  for (let i = 0; i < n; i++) {
    const v = beatConf[i];
    if (typeof v !== 'number' || !(v >= 0)) return null;
    c[i] = v;
  }
  const ref = median(c.slice());
  if (!(ref >= TEMPO_EST.minConfRef)) return null;
  return Float64Array.from(c, (v) => Math.max(TEMPO_EST.weightFloor, Math.min(1, v / ref) ** 2));
}

/**
 * Weighted least-squares slope (seconds per beat) of beat time against beat number `u` over the beats
 * lo … hi, with coordinates relative to beat c (exact for exact grids), and the weighted RMS residual.
 * @param {ArrayLike<number>} t
 * @param {Float64Array} u beat numbers (`beatNumbers`)
 * @param {Float64Array|null} w
 * @param {number} lo
 * @param {number} hi
 * @param {number} c
 * @param {boolean} withRms
 */
function fitSlope(t, u, w, lo, hi, c, withRms) {
  let S = 0;
  let Sx = 0;
  let Sy = 0;
  let Sxx = 0;
  let Sxy = 0;
  const t0 = t[c];
  const u0 = u[c];
  for (let i = lo; i <= hi; i++) {
    const wi = w ? w[i] : 1;
    const x = u[i] - u0;
    const y = t[i] - t0;
    S += wi;
    Sx += wi * x;
    Sy += wi * y;
    Sxx += wi * x * x;
    Sxy += wi * x * y;
  }
  const slope = (S * Sxy - Sx * Sy) / (S * Sxx - Sx * Sx);
  let rms = 0;
  if (withRms) {
    const icpt = (Sy - slope * Sx) / S;
    let r2 = 0;
    for (let i = lo; i <= hi; i++) {
      const r = t[i] - t0 - icpt - slope * (u[i] - u0);
      r2 += (w ? w[i] : 1) * r * r;
    }
    rms = Math.sqrt(r2 / S);
  }
  return { slope, rms };
}

/**
 * Beat numbers for the regression: 0, 1, 2, … except that an interval of k ≥ 2 local beat periods
 * (k = round(interval / median of the 9 intervals around it); a beat the DBN dropped) advances the
 * number by k, so the beats after a gap stay on the line of the beats before it.
 * @param {ArrayLike<number>} t
 * @returns {Float64Array}
 */
export function beatNumbers(t) {
  const n = t.length;
  const u = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    const near = [];
    for (let k = Math.max(1, i - 4); k <= Math.min(n - 1, i + 4); k++) near.push(t[k] - t[k - 1]);
    const ref = median(near);
    const k = ref > 0 ? Math.max(1, Math.round((t[i] - t[i - 1]) / ref)) : 1;
    u[i] = u[i - 1] + k;
  }
  return u;
}

/**
 * Median inter-beat interval (the scale of the estimator's windows and thresholds).
 * @param {ArrayLike<number>} t
 */
function medianInterval(t) {
  const iv = [];
  for (let i = 1; i < t.length; i++) iv.push(t[i] - t[i - 1]);
  return median(iv);
}

/**
 * Local beat length (seconds) at every beat: a confidence-weighted local least-squares slope of beat
 * time against beat index (see the notes above `TEMPO_EST`). NaN everywhere with fewer than 2 beats.
 * @param {ArrayLike<number>} beats strictly increasing beat times
 * @param {ArrayLike<number>|null} [beatConf] per-beat confidence in [0, 1] (optional)
 * @returns {Float64Array}
 */
export function localBeatLengths(beats, beatConf = null) {
  const n = beats.length;
  const out = new Float64Array(n);
  if (n < 2) return out.fill(NaN);
  const E = TEMPO_EST;
  const w = beatWeights(beats, beatConf);
  const u = beatNumbers(beats);
  const p0 = medianInterval(beats);
  const h0 = p0 > 0 ? clamp(Math.ceil(E.spanS / p0 - 1e-9), E.minHalfBeats, E.maxHalfBeats) : E.minHalfBeats;
  for (let j = 0; j < n; j++) {
    // Beat j's length is its own interval j → j + 1 (the last beat takes the last interval), so the
    // windows are centred on that interval: beats c − h … c + 1 + h.
    const c = Math.min(j, n - 2);
    let h = h0;
    let lo = 0;
    let hi = n - 1;
    for (;;) {
      lo = c - h;
      hi = c + 1 + h;
      if (lo < 0) { hi = Math.min(n - 1, hi - lo); lo = 0; }
      if (hi > n - 1) { lo = Math.max(0, lo - (hi - (n - 1))); hi = n - 1; }
      if (!w || (lo === 0 && hi === n - 1)) break;
      let sw = 0;
      for (let i = lo; i <= hi; i++) sw += w[i];
      if (sw >= E.minWeightFrac * (hi - lo + 1)) break;
      h = Math.ceil(h * 1.5);
    }
    let fit = fitSlope(beats, u, w, lo, hi, c, h === h0);
    if (h === h0 && fit.rms > E.kinkFrac * p0) {
      // A kink in the window (tempo step, dropped beat): the window starting with interval c, or the
      // one ending with it, if it fits much better.
      const centred = fit;
      for (const [a, b] of [[c, c + 1 + 2 * h0], [c - 2 * h0, c + 1]]) {
        if (a < 0 || b > n - 1) continue;
        const side = fitSlope(beats, u, w, a, b, c, true);
        if (side.rms < E.sideRatio * centred.rms && side.rms < fit.rms) fit = side;
      }
    }
    const s = fit.slope;
    out[j] = roundLen(s > 0 && Number.isFinite(s) ? s : p0);
  }
  return out;
}

/**
 * Song beat length (seconds): the median local beat length, refined to the pooled least-squares
 * slope over the runs of steady beats when the song is steady (see the notes above `TEMPO_EST`).
 * NaN with fewer than 2 beats.
 * @param {ArrayLike<number>} beats
 * @param {ArrayLike<number>|null} [beatConf]
 * @param {ArrayLike<number>|null} [lens] `localBeatLengths(beats, beatConf)` if already computed
 * @returns {number}
 */
export function songBeatLength(beats, beatConf = null, lens = null) {
  const n = beats.length;
  if (n < 2) return NaN;
  const E = TEMPO_EST;
  const L = lens ?? localBeatLengths(beats, beatConf);
  const pm = median(Array.from(L));
  if (!(pm > 0)) return pm;
  const steady = new Uint8Array(n);
  let nSteady = 0;
  for (let i = 0; i < n; i++) {
    if (Math.abs(L[i] / pm - 1) <= E.steadyTol) {
      steady[i] = 1;
      nSteady++;
    }
  }
  if (nSteady < E.steadyFrac * n) return pm;
  const w = beatWeights(beats, beatConf);
  const u = beatNumbers(beats);
  let num = 0;
  let den = 0;
  /** Pool the run of beats a … b (inclusive). @param {number} a @param {number} b */
  const pool = (a, b) => {
    if (b - a < 1) return;
    let S = 0;
    let Sx = 0;
    let Sy = 0;
    const t0 = beats[a];
    for (let i = a; i <= b; i++) {
      const wi = w ? w[i] : 1;
      S += wi;
      Sx += wi * (u[i] - u[a]);
      Sy += wi * (beats[i] - t0);
    }
    const xm = Sx / S;
    const ym = Sy / S;
    for (let i = a; i <= b; i++) {
      const wi = w ? w[i] : 1;
      const x = u[i] - u[a] - xm;
      num += wi * x * (beats[i] - t0 - ym);
      den += wi * x * x;
    }
  };
  let start = -1;
  for (let i = 0; i < n; i++) {
    const joins = steady[i] && start >= 0 && Math.abs((beats[i] - beats[i - 1]) / ((u[i] - u[i - 1]) * pm) - 1) <= E.splitFrac;
    if (start >= 0 && !joins) {
      pool(start, i - 1);
      start = -1;
    }
    if (steady[i] && start < 0) start = i;
  }
  if (start >= 0) pool(start, n - 1);
  const p = den > 0 ? num / den : pm;
  return p > 0 && Number.isFinite(p) ? roundLen(p) : pm;
}

/**
 * The `tempo` block of an Analysis (§4.5) from its beats: `songBpm` and `localBpm[j]` = 60 / the
 * beat lengths above, rounded to 1e-4 BPM. Derived data: song-store recomputes it on every load, so
 * analyses written before fix round 4 show the corrected tempo without re-analysis.
 * @param {ArrayLike<number>} beats
 * @param {ArrayLike<number>|null} [beatConf]
 * @returns {{ songBpm: number, localBpm: number[] }}
 */
export function tempoOf(beats, beatConf = null) {
  const lens = localBeatLengths(beats, beatConf);
  const p = songBeatLength(beats, beatConf, lens);
  return { songBpm: roundBpm(60 / p), localBpm: Array.from(lens, (l) => roundBpm(60 / l)) };
}

export class Grid {
  /** @type {Float64Array} */ #beats;
  /** @type {Int32Array} */ #beatInBar;
  /** @type {Float64Array} */ #beatLen;
  /** @type {Float64Array|null} */ #beatConf;
  /** @type {Int32Array} */ #beatBar;
  /** @type {Float64Array} */ #barStart;
  /** @type {Float64Array} */ #barEnd;
  /** @type {Int32Array} */ #barFirstBeat;
  /** @type {Int32Array} */ #barBeatCount;
  /** @type {Bar[]} */ #bars;
  /** @type {Section[]} */ #sections;
  /** @type {Float64Array} */ #sectionStart;
  /** @type {Int32Array} */ #sectionStartBar;
  /** @type {number} */ #meter;
  /** @type {number} */ #duration;
  /** @type {number} */ #pickupBeats;

  /**
   * @param {Pick<Analysis, 'beats'|'bars'|'meter'> & Partial<Analysis> & { duration?: number }} analysis
   *   an Analysis, or the `fol/load` grid `{beats, beatInBar, meter, bars, sections, duration}`
   */
  constructor(analysis) {
    if (!analysis || typeof analysis !== 'object') throw new TypeError('Grid: analysis object required');
    const { beats, bars } = analysis;
    if (!Array.isArray(beats) || beats.length < 2) throw new TypeError('Grid: at least two beats required');
    if (!Array.isArray(bars) || bars.length < 1) throw new TypeError('Grid: at least one bar required');
    const duration = analysis.durationS ?? analysis.duration;
    if (typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0) throw new TypeError('Grid: durationS (or duration) required');
    if (analysis.meter !== 3 && analysis.meter !== 4) throw new TypeError(`Grid: meter must be 3 or 4, got ${analysis.meter}`);

    const n = beats.length;
    this.#beats = Float64Array.from(beats);
    this.#beatInBar = Int32Array.from(analysis.beatInBar ?? []);
    this.#meter = analysis.meter;
    this.#duration = duration;
    this.#bars = bars;
    this.#barStart = Float64Array.from(bars, (b) => b.start);
    this.#barEnd = Float64Array.from(bars, (b, i) => (i === bars.length - 1 ? duration : b.end));
    this.#barFirstBeat = Int32Array.from(bars, (b) => b.firstBeat);
    this.#barBeatCount = Int32Array.from(bars, (b) => b.beatCount);
    this.#pickupBeats = analysis.pickupBeats ?? bars[0].firstBeat;

    // Local beat length: the weighted local regression slope (as tempo.localBpm, fix round 4), from the
    // beats and, when present, their confidences.
    const conf = Array.isArray(analysis.beatConf) && analysis.beatConf.length === n ? analysis.beatConf : null;
    this.#beatConf = conf ? Float64Array.from(conf) : null;
    this.#beatLen = localBeatLengths(this.#beats, this.#beatConf);

    // Bar of every beat (−1 for pickup beats).
    this.#beatBar = new Int32Array(n).fill(-1);
    for (let i = 0; i < bars.length; i++) {
      const end = Math.min(n, this.#barFirstBeat[i] + this.#barBeatCount[i]);
      for (let j = Math.max(0, this.#barFirstBeat[i]); j < end; j++) this.#beatBar[j] = i;
    }

    this.#sections = Array.isArray(analysis.sections) ? analysis.sections : [];
    this.#sectionStart = Float64Array.from(this.#sections, (s) => s.start);
    this.#sectionStartBar = Int32Array.from(this.#sections, (s) => s.startBar);
  }

  /** Number of bars (the pickup is not counted). */
  get nBars() { return this.#barStart.length; }
  /** Number of beats, pickup beats included. */
  get nBeats() { return this.#beats.length; }
  /** Beats per bar (3 or 4). */
  get meter() { return this.#meter; }
  /** Song duration in seconds (= the last bar's end). */
  get duration() { return this.#duration; }
  /** Beats before the first downbeat. */
  get pickupBeats() { return this.#pickupBeats; }
  /** Number of sections. */
  get nSections() { return this.#sections.length; }
  /** The sections array of the analysis (do not mutate). @returns {readonly Section[]} */
  get sections() { return this.#sections; }

  /** @param {number} i @param {number} lo @param {number} hi @param {string} what */
  #checkIndex(i, lo, hi, what) {
    if (!Number.isInteger(i) || i < lo || i > hi) throw new RangeError(`Grid.${what}: index ${i} outside [${lo}, ${hi}]`);
  }

  /**
   * Start of bar i in song seconds. i = −1 is the pickup (0); i = nBars is `duration`.
   * @param {number} i
   */
  barStart(i) {
    this.#checkIndex(i, -1, this.nBars, 'barStart');
    if (i === -1) return 0;
    return i === this.nBars ? this.#duration : this.#barStart[i];
  }

  /**
   * End of bar i (= start of bar i + 1); the last bar and i = nBars give `duration`; i = −1 gives bars[0].start.
   * @param {number} i
   */
  barEnd(i) {
    this.#checkIndex(i, -1, this.nBars, 'barEnd');
    if (i === -1) return this.#barStart[0];
    return i === this.nBars ? this.#duration : this.#barEnd[i];
  }

  /**
   * The Bar record of bar i (0 … nBars − 1), as in the analysis (do not mutate).
   * @param {number} i
   * @returns {Bar}
   */
  bar(i) {
    this.#checkIndex(i, 0, this.nBars - 1, 'bar');
    return this.#bars[i];
  }

  /**
   * Time of beat j; j = nBeats gives `duration`.
   * @param {number} j
   */
  beatTime(j) {
    this.#checkIndex(j, 0, this.nBeats, 'beatTime');
    return j === this.nBeats ? this.#duration : this.#beats[j];
  }

  /**
   * Bar of beat j (−1 for pickup beats).
   * @param {number} j
   */
  barOfBeat(j) {
    this.#checkIndex(j, 0, this.nBeats - 1, 'barOfBeat');
    return this.#beatBar[j];
  }

  /**
   * Bar containing song time x and the fraction of it elapsed. x before the first downbeat → bar −1
   * (pickup, spanning [0, bars[0].start)); x past the end → last bar, frac 1.
   * @param {number} x
   * @returns {{ bar: number, frac: number }}
   */
  barAt(x) {
    const i = upperBound(this.#barStart, x) - 1;
    if (i < 0) {
      const end = this.#barStart[0];
      return { bar: -1, frac: end > 0 ? clamp(x / end, 0, 1) : 0 };
    }
    const s = this.#barStart[i];
    const e = this.#barEnd[i];
    return { bar: i, frac: e > s ? clamp((x - s) / (e - s), 0, 1) : 0 };
  }

  /**
   * Beat containing x and its phase. Before the first beat → beat −1 (phase measured on a virtual beat
   * of the local length); the last beat spans one local beat length.
   * @param {number} x
   * @returns {{ beat: number, frac: number }}
   */
  beatAt(x) {
    const b = this.#beats;
    const j = upperBound(b, x) - 1;
    if (j < 0) {
      const len = this.#beatLen[0];
      return { beat: -1, frac: clamp((x - (b[0] - len)) / len, 0, 1) };
    }
    const next = j + 1 < b.length ? b[j + 1] : b[j] + this.#beatLen[j];
    return { beat: j, frac: clamp((x - b[j]) / (next - b[j]), 0, 1) };
  }

  /**
   * Local beat length at x (seconds per beat at the beat at or before x): the confidence-weighted local
   * least-squares slope of `localBeatLengths` (fix round 4), so `60 / beatLenAt(x)` equals
   * `tempo.localBpm` of that beat up to its 1e-4 BPM rounding.
   * @param {number} x
   */
  beatLenAt(x) {
    const j = clamp(upperBound(this.#beats, x) - 1, 0, this.nBeats - 1);
    return this.#beatLen[j];
  }

  /**
   * Nominal bar length at x: `beatLenAt(x) × meter` (robust for a truncated last bar).
   * @param {number} x
   */
  barLenAt(x) {
    return this.beatLenAt(x) * this.#meter;
  }

  /**
   * First bar whose start is strictly later than `x + minAheadS`; `nBars` (the song-end line) if none.
   * @param {number} x
   * @param {number} [minAheadS]
   */
  nextBarLine(x, minAheadS = 0) {
    return upperBound(this.#barStart, x + minAheadS);
  }

  /**
   * Index of the first beat strictly later than `x + minAheadS`; `nBeats` if none.
   * @param {number} x
   * @param {number} [minAheadS]
   */
  nextBeat(x, minAheadS = 0) {
    return upperBound(this.#beats, x + minAheadS);
  }

  /**
   * Time of the first beat strictly later than `x + minAheadS`; `Infinity` if none.
   * @param {number} x
   * @param {number} [minAheadS]
   */
  nextBeatTime(x, minAheadS = 0) {
    const j = this.nextBeat(x, minAheadS);
    return j < this.nBeats ? this.#beats[j] : Infinity;
  }

  /**
   * Index of the section containing song time x (clamped: the pickup belongs to section 0, times past
   * the end to the last section); −1 when the analysis has no sections.
   * @param {number} x
   */
  sectionAt(x) {
    const n = this.#sections.length;
    if (!n) return -1;
    return clamp(upperBound(this.#sectionStart, x) - 1, 0, n - 1);
  }

  /**
   * Index of the section containing bar `bar` (clamped like sectionAt); −1 without sections.
   * @param {number} bar
   */
  sectionAtBar(bar) {
    const n = this.#sections.length;
    if (!n) return -1;
    return clamp(upperBound(this.#sectionStartBar, bar) - 1, 0, n - 1);
  }

  /**
   * @param {number} i
   * @returns {Section}
   */
  section(i) {
    this.#checkIndex(i, 0, this.#sections.length - 1, 'section');
    return this.#sections[i];
  }

  /**
   * First phrase boundary strictly after `bar`: multiples of `n` bars from the start of the section
   * that contains `bar`, capped at that section's end bar. A pickup bar (−1) gives the first section's
   * start; `bar ≥ nBars` gives nBars. For "at or after b", call `phraseBoundaryAfter(b − 1, n)`.
   * @param {number} bar
   * @param {number} [n]
   * @returns {number}
   */
  phraseBoundaryAfter(bar, n = 4) {
    if (!Number.isInteger(bar)) throw new RangeError(`Grid.phraseBoundaryAfter: bar must be an integer, got ${bar}`);
    if (!Number.isInteger(n) || n < 1) throw new RangeError(`Grid.phraseBoundaryAfter: n must be a positive integer, got ${n}`);
    if (bar >= this.nBars) return this.nBars;
    const si = this.sectionAtBar(Math.max(bar, 0));
    // Without sections the whole song is one section starting at bar 0.
    const startBar = si < 0 ? 0 : this.#sections[si].startBar;
    const endBar = si < 0 ? this.nBars : this.#sections[si].endBar;
    if (bar < startBar) return startBar;
    const k = Math.floor((bar - startBar) / n) + 1;
    return Math.min(startBar + k * n, endBar);
  }

  /**
   * Musical position of song time x: bar (−1 = pickup), 0-based beat within the bar, and the phase
   * within that beat.
   * @param {number} x
   * @returns {{ bar: number, beat: number, phase: number }}
   */
  musicalPos(x) {
    const { bar } = this.barAt(x);
    const { beat: j, frac } = this.beatAt(x);
    let beat;
    let phase = frac;
    if (bar >= 0) {
      beat = j - this.#barFirstBeat[bar];
      if (beat < 0) { beat = 0; phase = 0; }
      const last = Math.max(0, this.#barBeatCount[bar] - 1);
      if (beat > last) { beat = last; phase = 1; }
    } else {
      // Pickup beats are the last `pickupBeats` beats of a virtual bar of `meter` beats.
      beat = Math.max(0, this.#meter - this.#pickupBeats + j);
    }
    return { bar, beat, phase };
  }

  /**
   * The grid subset the follower worker needs (`fol/load`'s `grid`, §3.4). Plain arrays, cloneable.
   * @returns {import('./types.js').FolGrid}
   */
  toFollowerGrid() {
    return {
      beats: Array.from(this.#beats),
      beatInBar: Array.from(this.#beatInBar),
      meter: /** @type {3|4} */ (this.#meter),
      bars: this.#bars.map((b) => ({ ...b })),
      sections: this.#sections.map((s) => ({ ...s })),
      duration: this.#duration,
      // Fix round 4: the follower's Grid weights its tempo regression like this one (optional field).
      ...(this.#beatConf ? { beatConf: Array.from(this.#beatConf) } : {}),
    };
  }
}
