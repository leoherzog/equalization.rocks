// Window functions (ARCHITECTURE.md §2.6).
// Pure module: no window, document, navigator or Web Audio at import time.
//
// Every window is computed in float64 and cached per (kind, length, options). The returned arrays
// are shared between callers: treat them as read-only.

/** @type {Map<string, Float64Array>} */
const cache = new Map();

/**
 * @param {number} n
 * @param {string} fn
 */
function checkLength(n, fn) {
  if (!Number.isInteger(n) || n < 1) throw new RangeError(`${fn}: length must be a positive integer, got ${n}`);
}

/**
 * Generalised cosine window `a − (1 − a)·cos(2πk/N)`, with N = n (periodic) or n − 1 (symmetric).
 * @param {number} n
 * @param {number} a
 * @param {boolean} periodic
 * @returns {Float64Array}
 */
function cosineWindow(n, a, periodic) {
  const w = new Float64Array(n);
  if (n === 1) {
    w[0] = 1;
    return w;
  }
  const N = periodic ? n : n - 1;
  const b = 1 - a;
  for (let k = 0; k < n; k++) w[k] = a - b * Math.cos((2 * Math.PI * k) / N);
  return w;
}

/**
 * Hann window `0.5 − 0.5·cos(2πk/N)`. Periodic (the default, N = n) is the STFT window used by
 * torch/torchaudio and every front end in this app; symmetric uses N = n − 1. Cached and shared.
 * @param {number} n
 * @param {{periodic?: boolean}} [opts]
 * @returns {Float64Array}
 */
export function hann(n, { periodic = true } = {}) {
  checkLength(n, 'hann');
  const key = `hann:${n}:${periodic ? 'p' : 's'}`;
  let w = cache.get(key);
  if (!w) cache.set(key, (w = cosineWindow(n, 0.5, periodic)));
  return w;
}

/**
 * Hamming window `0.54 − 0.46·cos(2πk/N)` (torch's coefficients). Periodic by default, like `hann`.
 * Cached and shared.
 * @param {number} n
 * @param {{periodic?: boolean}} [opts]
 * @returns {Float64Array}
 */
export function hamming(n, { periodic = true } = {}) {
  checkLength(n, 'hamming');
  const key = `hamming:${n}:${periodic ? 'p' : 's'}`;
  let w = cache.get(key);
  if (!w) cache.set(key, (w = cosineWindow(n, 0.54, periodic)));
  return w;
}

/**
 * Modified Bessel function of the first kind, order 0, by its power series
 * `Σ ((x/2)^k / k!)²` (converges for every finite x; about 40 terms at x = 12).
 * @param {number} x
 * @returns {number}
 */
export function besselI0(x) {
  const q = (x * x) / 4;
  let term = 1;
  let sum = 1;
  for (let k = 1; k < 1000; k++) {
    term *= q / (k * k);
    sum += term;
    if (term < sum * 1e-17) break;
  }
  return sum;
}

/**
 * Symmetric Kaiser window `I0(β·√(1 − (2k/(n − 1) − 1)²)) / I0(β)`, as `numpy.kaiser(n, beta)`.
 * The centre sample (odd n) is exactly 1. Cached and shared.
 * @param {number} n
 * @param {number} beta
 * @returns {Float64Array}
 */
export function kaiser(n, beta) {
  checkLength(n, 'kaiser');
  if (!Number.isFinite(beta) || beta < 0) throw new RangeError(`kaiser: beta must be a finite number ≥ 0, got ${beta}`);
  const key = `kaiser:${n}:${beta}`;
  let w = cache.get(key);
  if (w) return w;
  w = new Float64Array(n);
  if (n === 1) {
    w[0] = 1;
  } else {
    const denom = besselI0(beta);
    const half = (n - 1) / 2;
    for (let k = 0; k < n; k++) {
      const r = (k - half) / half;
      w[k] = besselI0(beta * Math.sqrt(Math.max(0, 1 - r * r))) / denom;
    }
  }
  cache.set(key, w);
  return w;
}
