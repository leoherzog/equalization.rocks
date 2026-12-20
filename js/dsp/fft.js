// FFT wrapper over the vendored fft.js 4.0.4 (MIT, indutny) [RT §3]; ARCHITECTURE.md §2.6.
// Pure module: no window, document, navigator or Web Audio at import time. Safe in workers.
//
// Conventions (numpy.fft.rfft / irfft):
//   forward  X[k] = Σ_t x[t]·e^(−2πi·k·t/n),          k = 0 … n/2   (n/2 + 1 bins)
//   inverse  x[t] = (1/n)·Σ_k X[k]·e^(+2πi·k·t/n),    over the Hermitian extension of the n/2 + 1 bins;
//            the imaginary parts of the DC and Nyquist bins are ignored (real output).

import FFT from '../../vendor/fft.js/4.0.4/fft.mjs';

/** @typedef {Float32Array | Float64Array} FloatArray */

/** @type {Map<number, FFT>} */
const fftCache = new Map();
/** @type {Map<number, RealFFT>} */
const realCache = new Map();

/**
 * @param {number} n
 * @param {number} min
 * @param {string} fn
 */
function checkSize(n, min, fn) {
  if (!Number.isInteger(n) || n < min || (n & (n - 1)) !== 0) {
    throw new RangeError(`${fn}: size must be a power of two ≥ ${min}, got ${n}`);
  }
}

/**
 * The vendored complex `FFT` instance for size `n` (power of two ≥ 2), cached per size.
 * Its complex arrays are interleaved `[re0, im0, re1, im1, …]`.
 * @param {number} n
 * @returns {FFT}
 */
export function getFFT(n) {
  checkSize(n, 2, 'getFFT');
  let f = fftCache.get(n);
  if (!f) fftCache.set(n, (f = new FFT(n)));
  return f;
}

/**
 * Real-input FFT of size `n` (power of two ≥ 4). The forward transform uses fft.js `realTransform`;
 * the inverse packs the Hermitian half spectrum into one complex FFT of size n/2.
 * An instance owns scratch buffers, so it is not re-entrant (one call at a time, which JS guarantees
 * within one thread). Use `getRealFFT(n)` for a shared cached instance.
 */
export class RealFFT {
  /** @param {number} n */
  constructor(n) {
    checkSize(n, 4, 'RealFFT');
    /** FFT size. */
    this.n = n;
    /** Number of bins of the half spectrum, n/2 + 1. */
    this.nBins = (n >> 1) + 1;
    const h = n >> 1;
    this._fft = getFFT(n);
    this._half = getFFT(h);
    this._spec = new Float64Array(2 * n); // realTransform output (bins 0 … n/2 are valid)
    this._frame = new Float64Array(n); // windowed frame scratch
    this._z = new Float64Array(2 * h); // packed half-size spectrum
    this._zt = new Float64Array(2 * h); // its inverse
    this._cos = new Float64Array(h);
    this._sin = new Float64Array(h);
    for (let k = 0; k < h; k++) {
      this._cos[k] = Math.cos((2 * Math.PI * k) / n);
      this._sin[k] = Math.sin((2 * Math.PI * k) / n);
    }
  }

  /**
   * Run the forward transform into the internal interleaved spectrum.
   * @param {ArrayLike<number>} input  n real samples
   * @returns {Float64Array}
   */
  _transform(input) {
    if (input.length < this.n) throw new RangeError(`RealFFT.forward: input has ${input.length} samples, need ${this.n}`);
    this._fft.realTransform(this._spec, input);
    return this._spec;
  }

  /**
   * Forward transform of `n` real samples into `n/2 + 1` complex bins.
   * @param {FloatArray | ArrayLike<number>} input  at least n samples (the first n are used)
   * @param {FloatArray} [outRe]  receives Re X[0 … n/2] (allocated as Float64Array when omitted)
   * @param {FloatArray} [outIm]  receives Im X[0 … n/2]
   * @returns {{re: FloatArray, im: FloatArray}}
   */
  forward(input, outRe, outIm) {
    const nb = this.nBins;
    const re = outRe ?? new Float64Array(nb);
    const im = outIm ?? new Float64Array(nb);
    if (re.length < nb || im.length < nb) throw new RangeError(`RealFFT.forward: output arrays need ${nb} bins`);
    const s = this._transform(input);
    for (let k = 0; k < nb; k++) {
      re[k] = s[2 * k];
      im[k] = s[2 * k + 1];
    }
    return { re, im };
  }

  /**
   * Inverse transform of the half spectrum `X[0 … n/2]` into `n` real samples, scaled by 1/n
   * (so `inverse(forward(x)) = x`).
   * @param {ArrayLike<number>} re  Re X[0 … n/2]
   * @param {ArrayLike<number>} im  Im X[0 … n/2] (im[0] and im[n/2] are ignored)
   * @param {FloatArray} [out]  receives n samples (allocated as Float64Array when omitted)
   * @returns {FloatArray}
   */
  inverse(re, im, out) {
    const n = this.n;
    const h = n >> 1;
    if (re.length < h + 1 || im.length < h + 1) throw new RangeError(`RealFFT.inverse: input arrays need ${h + 1} bins`);
    const y = out ?? new Float64Array(n);
    if (y.length < n) throw new RangeError(`RealFFT.inverse: output needs ${n} samples`);
    const z = this._z;
    const cs = this._cos;
    const sn = this._sin;
    // Z[k] = E[k] + i·O[k], with E[k] = (X[k] + X*[h−k]) / 2 and O[k] = (X[k] − X*[h−k]) / 2 · e^(+2πik/n),
    // where E and O are the half-size spectra of the even and odd samples.
    for (let k = 0; k < h; k++) {
      const ar = re[k];
      const ai = k === 0 ? 0 : im[k];
      const br = re[h - k];
      const bi = k === 0 ? 0 : -im[h - k]; // conj(X[h − k]); X[h] is real here
      const er = 0.5 * (ar + br);
      const ei = 0.5 * (ai + bi);
      const dr = 0.5 * (ar - br);
      const di = 0.5 * (ai - bi);
      const or = dr * cs[k] - di * sn[k];
      const oi = dr * sn[k] + di * cs[k];
      z[2 * k] = er - oi;
      z[2 * k + 1] = ei + or;
    }
    const zt = this._zt;
    this._half.inverseTransform(zt, z); // includes the 1/h scale
    for (let m = 0; m < h; m++) {
      y[2 * m] = zt[2 * m];
      y[2 * m + 1] = zt[2 * m + 1];
    }
    return y;
  }

  /**
   * Power spectrum `scale·|FFT(frame·window)|²` over the n/2 + 1 bins.
   * @param {ArrayLike<number>} frame  at least n samples (the first n are used)
   * @param {ArrayLike<number> | null} window  n weights, or null for a rectangular window
   * @param {FloatArray} [out]  receives n/2 + 1 values (allocated as Float32Array when omitted)
   * @param {number} [scale]
   * @returns {FloatArray}
   */
  power(frame, window, out, scale = 1) {
    const n = this.n;
    const nb = this.nBins;
    const p = out ?? new Float32Array(nb);
    if (p.length < nb) throw new RangeError(`powerSpectrum: output needs ${nb} bins`);
    if (frame.length < n) throw new RangeError(`powerSpectrum: frame has ${frame.length} samples, need ${n}`);
    let src = frame;
    if (window) {
      if (window.length !== n) throw new RangeError(`powerSpectrum: window length ${window.length} ≠ ${n}`);
      const f = this._frame;
      for (let t = 0; t < n; t++) f[t] = frame[t] * window[t];
      src = f;
    }
    const s = this._transform(src);
    for (let k = 0; k < nb; k++) {
      const a = s[2 * k];
      const b = s[2 * k + 1];
      p[k] = scale * (a * a + b * b);
    }
    return p;
  }
}

/**
 * Shared, cached `RealFFT` for size `n`.
 * @param {number} n
 * @returns {RealFFT}
 */
export function getRealFFT(n) {
  let r = realCache.get(n);
  if (!r) {
    r = new RealFFT(n);
    realCache.set(n, r);
  }
  return r;
}

/**
 * Power spectrum of one frame: `out[k] = scale·|Σ_t frame[t]·window[t]·e^(−2πikt/n)|²`, k = 0 … n/2,
 * with n = window.length (or frame.length when `window` is null). For the follower's convention
 * (a full-scale sine's peak bin reads 1.0) pass `scale = 1 / (Σw / 2)²` [GF §2.1].
 * GF's pseudocode form `powerSpectrum(frame, window, scale)` (a number in place of `out`) is also
 * accepted and allocates the output.
 * @param {ArrayLike<number>} frame
 * @param {ArrayLike<number> | null} window
 * @param {FloatArray | number} [out]  n/2 + 1 values (allocated as Float32Array when omitted)
 * @param {number} [scale]
 * @returns {FloatArray}
 */
export function powerSpectrum(frame, window, out, scale = 1) {
  if (typeof out === 'number') {
    scale = out;
    out = undefined;
  }
  const n = window ? window.length : frame.length;
  return getRealFFT(n).power(frame, window, out, scale);
}
