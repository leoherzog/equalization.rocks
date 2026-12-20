// Loopback round-trip maths (ARCHITECTURE.md §10.1, [IN §9]): the exponential sweep stimulus,
// GCC-PHAT-β delay estimation with parabolic refinement, and the run statistics (median, MAD).
//
// `fft`, `makeSweep`, `findDelay` and `median` are the [IN §9] code (checked in Node there); the
// rest are small helpers around them. Pure: no browser globals, no imports; Node tests import it.

/** The [IN §9] stimulus: exponential sine sweep 100 Hz – 8 kHz, 0.5 s, 10 ms raised-cosine fades, −6 dBFS. */
export const SWEEP = Object.freeze({ seconds: 0.5, f0: 100, f1: 8000, fadeMs: 10, gain: 0.5 });

/** GCC-PHAT weighting exponent β [IN §9]. */
export const BETA = 0.7;

/** Minimum peak-to-sidelobe ratio for a run to count [IN §9]. */
export const MIN_PSR = 3;

/** Lags closer than this to the peak are not sidelobes (2 ms) [IN §9]. */
export const SIDELOBE_GUARD_S = 0.002;

/** Smallest power of two ≥ n (n ≥ 1). @param {number} n */
export function nextPow2(n) {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

/**
 * In-place iterative radix-2 complex FFT; the length must be a power of 2. `inverse` computes the
 * inverse transform including the 1/n scale.
 * @param {Float64Array|Float32Array|number[]} re
 * @param {Float64Array|Float32Array|number[]} im
 * @param {boolean} [inverse]
 */
export function fft(re, im, inverse = false) {
  const n = re.length;
  if (n !== im.length) throw new RangeError('fft: re and im differ in length');
  if (n & (n - 1)) throw new RangeError(`fft: length ${n} is not a power of 2`);
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (inverse ? 2 : -2) * Math.PI / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < half; k++) {
        const a = i + k;
        const b = a + half;
        const xr = re[b] * cr - im[b] * ci;
        const xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr;
        im[b] = im[a] - xi;
        re[a] += xr;
        im[a] += xi;
        const t = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = t;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i++) {
      re[i] /= n;
      im[i] /= n;
    }
  }
}

/**
 * Exponential sine sweep with raised-cosine fades at both ends [IN §9].
 * @param {number} sampleRate
 * @param {{ seconds?: number, f0?: number, f1?: number, fadeMs?: number, gain?: number }} [o]
 * @returns {Float32Array}
 */
export function makeSweep(sampleRate, { seconds = SWEEP.seconds, f0 = SWEEP.f0, f1 = SWEEP.f1, fadeMs = SWEEP.fadeMs, gain = SWEEP.gain } = {}) {
  const n = Math.round(seconds * sampleRate);
  const s = new Float32Array(n);
  const k = Math.log(f1 / f0);
  const fade = Math.round((fadeMs * sampleRate) / 1000);
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    const phase = ((2 * Math.PI * f0 * seconds) / k) * (Math.exp((t / seconds) * k) - 1);
    let w = 1;
    if (i < fade) w = 0.5 - 0.5 * Math.cos((Math.PI * i) / fade);
    else if (i > n - fade) w = 0.5 - 0.5 * Math.cos((Math.PI * (n - i)) / fade);
    s[i] = gain * w * Math.sin(phase);
  }
  return s;
}

/**
 * @typedef {{ lag: number, peak: number, psr: number, polarity: 1|-1 }} DelayEstimate
 *   lag in frames (sub-sample), peak = |r| at the peak, psr = peak ÷ largest |r| farther than
 *   `guard` frames away, polarity = sign of r at the peak
 */

/**
 * Lag (frames, sub-sample) at which `ref` appears in `rec`, by GCC-PHAT-β [IN §9]:
 * R = X·S* / |X·S*|^β, inverse FFT, peak search over 0 ≤ lag ≤ maxLag, parabolic interpolation on
 * |r| around the peak. A negative peak (inverted path) is found as well; `polarity` reports it.
 * @param {ArrayLike<number>} rec the recorded window (its first sample is lag 0)
 * @param {ArrayLike<number>} ref the stimulus
 * @param {{ maxLag?: number, beta?: number, guard?: number }} [o]
 * @returns {DelayEstimate}
 */
export function findDelay(rec, ref, { maxLag = rec.length - ref.length, beta = BETA, guard = 96 } = {}) {
  if (!rec.length || !ref.length) throw new RangeError('findDelay: empty input');
  const n = nextPow2(rec.length + ref.length);
  const ar = new Float64Array(n);
  const ai = new Float64Array(n);
  const br = new Float64Array(n);
  const bi = new Float64Array(n);
  ar.set(rec);
  br.set(ref);
  fft(ar, ai);
  fft(br, bi);
  for (let i = 0; i < n; i++) {
    // X · conj(S), partially whitened
    const r = ar[i] * br[i] + ai[i] * bi[i];
    const im = ai[i] * br[i] - ar[i] * bi[i];
    const mag = Math.pow(Math.hypot(r, im) + 1e-12, beta);
    ar[i] = r / mag;
    ai[i] = im / mag;
  }
  fft(ar, ai, true);
  let best = 0;
  let bestAbs = -1;
  const hi = Math.max(0, Math.min(maxLag, n - 1));
  for (let l = 0; l <= hi; l++) {
    const a = Math.abs(ar[l]);
    if (a > bestAbs) {
      bestAbs = a;
      best = l;
    }
  }
  let side = 0;
  for (let l = 0; l <= hi; l++) if (Math.abs(l - best) > guard) side = Math.max(side, Math.abs(ar[l]));
  let frac = 0;
  if (best > 0 && best < hi) {
    const y0 = Math.abs(ar[best - 1]);
    const y1 = bestAbs;
    const y2 = Math.abs(ar[best + 1]);
    const d = y0 - 2 * y1 + y2;
    if (d !== 0) frac = (0.5 * (y0 - y2)) / d;
  }
  // No sidelobe at all: a clean peak (PSR ∞), or nothing correlated at all (an all-zero input: PSR 0).
  const psr = side > 0 ? bestAbs / side : bestAbs > 0 ? Infinity : 0;
  return { lag: best + frac, peak: bestAbs, psr, polarity: ar[best] < 0 ? -1 : 1 };
}

/**
 * Median (the mean of the two middle values for an even count). NaN for an empty list.
 * @param {ArrayLike<number>} xs
 */
export function median(xs) {
  const s = Array.from(xs).sort((a, b) => a - b);
  if (!s.length) return NaN;
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * Median absolute deviation from `center` (default: the median).
 * @param {ArrayLike<number>} xs
 * @param {number} [center]
 */
export function mad(xs, center = median(xs)) {
  return median(Array.from(xs, (x) => Math.abs(x - center)));
}

/**
 * Root mean square of `x[from, to)` (0 for an empty range).
 * @param {ArrayLike<number>} x
 * @param {number} [from]
 * @param {number} [to]
 */
export function rms(x, from = 0, to = x.length) {
  const a = Math.max(0, Math.floor(from));
  const b = Math.min(x.length, Math.ceil(to));
  if (b <= a) return 0;
  let e = 0;
  for (let i = a; i < b; i++) e += x[i] * x[i];
  return Math.sqrt(e / (b - a));
}

/**
 * @typedef {DelayEstimate & { ok: boolean, reason: string|null, preRms: number, sweepRms: number }} RunResult
 *   reason: null when accepted, else 'psr' (no clear correlation peak) or 'level' (the input during
 *   the sweep is not above the pre-roll noise floor)
 */

/**
 * Analyse one recorded window [IN §9 steps 4–5]. `window` starts `preFrames` before the frame at
 * which the stimulus was started; lag 0 is that frame. A run is accepted when the peak-to-sidelobe
 * ratio is ≥ `minPsr` and the input RMS over the found sweep exceeds the pre-roll RMS by more than
 * `minRiseDb` (digital silence in both fails: "no loopback signal").
 * @param {Float32Array} window
 * @param {Float32Array} sweep
 * @param {{ preFrames: number, maxLag?: number, guard?: number, minPsr?: number, minRiseDb?: number, beta?: number }} o
 * @returns {RunResult}
 */
export function analyzeRun(window, sweep, { preFrames, maxLag, guard = 96, minPsr = MIN_PSR, minRiseDb = 1, beta = BETA }) {
  const rec = window.subarray(preFrames);
  const d = findDelay(rec, sweep, { maxLag: maxLag ?? rec.length - sweep.length, guard, beta });
  const preRms = rms(window, 0, preFrames);
  const sweepRms = rms(rec, d.lag, d.lag + sweep.length);
  let reason = null;
  if (!(d.psr >= minPsr)) reason = 'psr';
  else if (!(sweepRms > preRms * 10 ** (minRiseDb / 20))) reason = 'level';
  return { ...d, ok: reason === null, reason, preRms, sweepRms };
}

/**
 * @typedef {{ rttFrames: number, rttMs: number, jitterMs: number, polarity: 1|-1, psr: number, runs: number }} RunSummary
 */

/**
 * Combine the accepted runs [IN §9 step 6]: RTT = median of the lags, jitter = MAD of the lags,
 * polarity = sign of the median polarity, psr = median PSR.
 * @param {{ lag: number, psr: number, polarity: 1|-1 }[]} runs accepted runs (at least one)
 * @param {number} sampleRate
 * @returns {RunSummary}
 */
export function summarizeRuns(runs, sampleRate) {
  if (!runs.length) throw new RangeError('summarizeRuns: no runs');
  const lags = runs.map((r) => r.lag);
  const rtt = median(lags);
  const jitter = mad(lags, rtt);
  return {
    rttFrames: rtt,
    rttMs: (rtt / sampleRate) * 1000,
    jitterMs: (jitter / sampleRate) * 1000,
    polarity: median(runs.map((r) => r.polarity)) < 0 ? -1 : 1,
    psr: median(runs.map((r) => r.psr)),
    runs: runs.length,
  };
}
