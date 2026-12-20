// Small statistics helpers (ARCHITECTURE.md §2.6).
// Pure module: no window, document, navigator or Web Audio at import time.
//
// Percentiles take p as a fraction in [0, 1] (0.95 = p95) and interpolate linearly between order
// statistics (numpy's default 'linear' method). Empty inputs give NaN.

/** Floor of `rmsDb` for silence or an empty range, in dB. */
export const DB_FLOOR = -200;

/**
 * @param {number} p
 * @param {string} fn
 */
function checkP(p, fn) {
  if (!(p >= 0 && p <= 1)) throw new RangeError(`${fn}: p must be a fraction in [0, 1], got ${p}`);
}

/**
 * Sorted float64 copy.
 * @param {ArrayLike<number>} arr
 * @returns {Float64Array}
 */
function sortedCopy(arr) {
  return Float64Array.from(arr).sort();
}

/**
 * Linear-interpolated percentile of an ascending array.
 * @param {Float64Array} s
 * @param {number} p
 * @returns {number}
 */
function sortedPercentile(s, p) {
  const n = s.length;
  if (n === 0) return NaN;
  const r = p * (n - 1);
  const lo = Math.floor(r);
  const hi = Math.min(lo + 1, n - 1);
  return s[lo] + (r - lo) * (s[hi] - s[lo]);
}

/**
 * Percentile `p` ∈ [0, 1] (linear interpolation, numpy's default). Does not modify `arr`.
 * @param {ArrayLike<number>} arr
 * @param {number} p
 * @returns {number}  NaN when `arr` is empty
 */
export function percentile(arr, p) {
  checkP(p, 'percentile');
  return sortedPercentile(sortedCopy(arr), p);
}

/**
 * Median (mean of the two middle values for an even count). Does not modify `arr`.
 * @param {ArrayLike<number>} arr
 * @returns {number}  NaN when `arr` is empty
 */
export function median(arr) {
  return sortedPercentile(sortedCopy(arr), 0.5);
}

/**
 * Median absolute deviation `median(|x − median(x)|)`, unscaled (multiply by 1.4826 for a
 * normal-consistent σ estimate).
 * @param {ArrayLike<number>} arr
 * @returns {number}  NaN when `arr` is empty
 */
export function mad(arr) {
  const m = median(arr);
  const d = new Float64Array(arr.length);
  for (let i = 0; i < arr.length; i++) d[i] = Math.abs(arr[i] - m);
  return median(d);
}

/**
 * One exponential-moving-average step: `prev + alpha·(x − prev)`. A non-finite `prev` (no history
 * yet) returns `x`.
 * @param {number | undefined | null} prev
 * @param {number} x
 * @param {number} alpha  in (0, 1]
 * @returns {number}
 */
export function ema(prev, x, alpha) {
  if (prev === undefined || prev === null || !Number.isFinite(prev)) return x;
  return prev + alpha * (x - prev);
}

/**
 * EMA coefficient for a time constant: `1 − exp(−dt/τ)` (e.g. τ = 0.5 s at 50 fps → dt = 0.02).
 * @param {number} tau  time constant, same unit as dt (> 0)
 * @param {number} dt  update interval
 * @returns {number}
 */
export function emaAlpha(tau, dt) {
  if (!(tau > 0)) throw new RangeError(`emaAlpha: tau must be > 0, got ${tau}`);
  return 1 - Math.exp(-dt / tau);
}

/**
 * Least-squares slope of ys against xs (uses the first min(xs.length, ys.length) pairs).
 * @param {ArrayLike<number>} xs
 * @param {ArrayLike<number>} ys
 * @returns {number}  NaN with fewer than 2 points or no spread in xs
 */
export function linregSlope(xs, ys) {
  const n = Math.min(xs.length, ys.length);
  if (n < 2) return NaN;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i++) {
    mx += xs[i];
    my += ys[i];
  }
  mx /= n;
  my /= n;
  let sxy = 0;
  let sxx = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx;
    sxy += dx * (ys[i] - my);
    sxx += dx * dx;
  }
  return sxx > 0 ? sxy / sxx : NaN;
}

/**
 * Signal-to-noise ratio of an estimate against a reference: `10·log10(Σ ref² / Σ (ref − est)²)` over
 * the first min(ref.length, est.length) samples.
 * @param {ArrayLike<number>} ref
 * @param {ArrayLike<number>} est
 * @returns {number}  +Infinity when est equals ref; NaN when both sums are 0
 */
export function snrDb(ref, est) {
  const n = Math.min(ref.length, est.length);
  let s = 0;
  let e = 0;
  for (let i = 0; i < n; i++) {
    const r = ref[i];
    const d = r - est[i];
    s += r * r;
    e += d * d;
  }
  if (e === 0) return s === 0 ? NaN : Infinity;
  return 10 * Math.log10(s / e);
}

/**
 * RMS level in dBFS of `x[from … to)`: `10·log10(mean(x²))`, floored at DB_FLOOR (−200 dB).
 * A full-scale sine reads −3.01 dB.
 * @param {ArrayLike<number>} x
 * @param {number} [from]
 * @param {number} [to]
 * @returns {number}
 */
export function rmsDb(x, from = 0, to = x.length) {
  const a = Math.max(0, Math.floor(from));
  const b = Math.min(x.length, Math.floor(to));
  if (b <= a) return DB_FLOOR;
  let s = 0;
  for (let i = a; i < b; i++) s += x[i] * x[i];
  const ms = s / (b - a);
  return Math.max(DB_FLOOR, 10 * Math.log10(ms));
}

/**
 * Running percentile over the last `window` values, from a log-spaced histogram (O(bins) per query,
 * O(1) per push). Values outside [logMin, logMax] (including 0 and negatives) count in the end bins.
 * `value(p)` uses the **filled entries only** (min(count, window)), so p95 is meaningful from the
 * first push (ARCHITECTURE.md §2.6, §8.3; the GF prototype's behaviour). The two order statistics
 * around rank p·(m − 1) are each placed inside their bin (spread evenly in log space over the
 * bin's entries) and interpolated linearly, so the result is within one bin of the exact
 * sort-based percentile of the in-range values.
 */
export class RunningPercentile {
  /**
   * @param {{window?: number, bins?: number, logMin?: number, logMax?: number}} [opts]
   */
  constructor({ window = 500, bins = 512, logMin = 1e-4, logMax = 1e3 } = {}) {
    if (!Number.isInteger(window) || window < 1) throw new RangeError(`RunningPercentile: window must be a positive integer, got ${window}`);
    if (!Number.isInteger(bins) || bins < 1) throw new RangeError(`RunningPercentile: bins must be a positive integer, got ${bins}`);
    if (!(logMin > 0) || !(logMax > logMin)) throw new RangeError(`RunningPercentile: need 0 < logMin < logMax, got ${logMin}, ${logMax}`);
    /** Ring length. */
    this.window = window;
    /** Histogram bin count. */
    this.bins = bins;
    /** Lower edge of bin 0. */
    this.logMin = logMin;
    /** Upper edge of the last bin. */
    this.logMax = logMax;
    this._lnMin = Math.log(logMin);
    this._lnSpan = Math.log(logMax) - this._lnMin;
    this._binsPerLn = bins / this._lnSpan;
    this._ring = new Float64Array(window);
    this._ringBin = new Int32Array(window);
    this._hist = new Int32Array(bins);
    this._head = 0;
    this._count = 0;
  }

  /** Total number of values pushed since construction or the last `clear`/`seed`. */
  get count() {
    return this._count;
  }

  /** Number of values the percentile is taken over: min(count, window). */
  get filled() {
    return Math.min(this._count, this.window);
  }

  /**
   * Ratio between consecutive bin edges, (logMax/logMin)^(1/bins).
   * @returns {number}
   */
  get binRatio() {
    return Math.exp(this._lnSpan / this.bins);
  }

  /**
   * Histogram bin of a value (clamped to the end bins).
   * @param {number} v
   * @returns {number}
   */
  binOf(v) {
    if (!(v > this.logMin)) return 0; // also NaN, 0 and negatives
    const b = Math.floor((Math.log(v) - this._lnMin) * this._binsPerLn);
    return b >= this.bins ? this.bins - 1 : b < 0 ? 0 : b;
  }

  /** Forget every value. */
  clear() {
    this._hist.fill(0);
    this._head = 0;
    this._count = 0;
  }

  /**
   * Add a value; once `window` values are held, the oldest is dropped.
   * @param {number} v
   */
  push(v) {
    const i = this._head;
    if (this._count >= this.window) this._hist[this._ringBin[i]]--;
    const b = this.binOf(v);
    this._ring[i] = v;
    this._ringBin[i] = b;
    this._hist[b]++;
    this._head = i + 1 === this.window ? 0 : i + 1;
    this._count++;
  }

  /**
   * Replace the history with `values` (as `clear()` then `push` of each; only the last `window`
   * matter), e.g. to pre-seed the follower's onset history from the reference.
   * @param {ArrayLike<number>} values
   */
  seed(values) {
    this.clear();
    const start = Math.max(0, values.length - this.window);
    for (let i = start; i < values.length; i++) this.push(values[i]);
    this._count = values.length;
  }

  /**
   * Estimate of the order statistic of 0-based rank `j` among the filled entries.
   * @param {number} j
   * @param {boolean} fromTop  scan from the top bin (faster for high ranks)
   * @returns {number}
   */
  _orderStat(j, fromTop) {
    const hist = this._hist;
    const nb = this.bins;
    let b;
    let below; // entries in bins below b
    if (fromTop) {
      let above = 0;
      const m = this.filled;
      for (b = nb - 1; b > 0; b--) {
        const c = hist[b];
        if (m - above - c <= j) break;
        above += c;
      }
      below = m - above - hist[b];
    } else {
      below = 0;
      for (b = 0; b < nb - 1; b++) {
        const c = hist[b];
        if (below + c > j) break;
        below += c;
      }
    }
    const c = hist[b];
    const frac = c > 0 ? (j - below + 0.5) / c : 0.5;
    return Math.exp(this._lnMin + (b + frac) / this._binsPerLn);
  }

  /**
   * Percentile p ∈ [0, 1] over the filled entries (linear interpolation between order statistics,
   * as `percentile`).
   * @param {number} p
   * @returns {number}  NaN when nothing has been pushed
   */
  value(p) {
    checkP(p, 'RunningPercentile.value');
    const m = this.filled;
    if (m === 0) return NaN;
    const r = p * (m - 1);
    const lo = Math.floor(r);
    const fromTop = p >= 0.5;
    const vLo = this._orderStat(lo, fromTop);
    if (r === lo || lo + 1 >= m) return vLo;
    const vHi = this._orderStat(lo + 1, fromTop);
    return vLo + (r - lo) * (vHi - vLo);
  }
}
