// Exact 2:1 decimation 44,100 → 22,050 Hz and mono downmix (ARCHITECTURE.md §2.6, §6.1) [ANA §1].
// Pure module: no window, document, navigator or Web Audio at import time. Safe in workers.
//
// The low-pass is a linear-phase 255-tap Kaiser-windowed sinc, not a half-band (a half-band is −6 dB
// at 11.025 kHz by construction):
//   h[k] = 2·fc·sinc(2·fc·(k − 127)) · kaiser(255, β = 12)[k],  fc = 0.24 cycles/sample (10,584 Hz),
//   normalised to unit DC gain.
// Zero-phase application: y[i] = Σ_k h[k]·x[2i + k − 127], zeros outside x, output length ceil(n/2).

import { kaiser } from './window.js';

/** Number of taps of the decimation low-pass. */
export const DECIMATE2_TAPS = 255;
/** Cut-off in cycles per input sample (10,584 Hz at 44.1 kHz). */
export const DECIMATE2_FC = 0.24;
/** Kaiser β of the decimation low-pass. */
export const DECIMATE2_BETA = 12;

const HALF = (DECIMATE2_TAPS - 1) / 2; // 127, the centre tap

/** @type {Float64Array | null} */
let tapsCache = null;

/**
 * The decimation filter taps (255, symmetric, Σ = 1). Cached and shared: treat as read-only.
 * @returns {Float64Array}
 */
export function decimate2Taps() {
  if (tapsCache) return tapsCache;
  const w = kaiser(DECIMATE2_TAPS, DECIMATE2_BETA);
  const h = new Float64Array(DECIMATE2_TAPS);
  const twoFc = 2 * DECIMATE2_FC;
  let sum = 0;
  for (let k = 0; k < DECIMATE2_TAPS; k++) {
    const u = twoFc * (k - HALF);
    const sinc = u === 0 ? 1 : Math.sin(Math.PI * u) / (Math.PI * u);
    h[k] = twoFc * sinc * w[k];
    sum += h[k];
  }
  for (let k = 0; k < DECIMATE2_TAPS; k++) h[k] /= sum;
  // Enforce exact symmetry (the window is symmetric; this removes any last-bit asymmetry of sin()).
  for (let k = 0; k < HALF; k++) {
    const m = 0.5 * (h[k] + h[DECIMATE2_TAPS - 1 - k]);
    h[k] = m;
    h[DECIMATE2_TAPS - 1 - k] = m;
  }
  tapsCache = h;
  return h;
}

/**
 * Magnitude response |H(f)| of the decimation low-pass at `freqHz` for an input rate `sampleRate`
 * (zero-phase, so H is real: h[127] + 2·Σ_{k<127} h[k]·cos(2πf(127 − k)/fs)).
 * @param {number} freqHz
 * @param {number} [sampleRate]
 * @returns {number}
 */
export function decimate2Response(freqHz, sampleRate = 44100) {
  const h = decimate2Taps();
  const w = (2 * Math.PI * freqHz) / sampleRate;
  let acc = h[HALF];
  for (let k = 0; k < HALF; k++) acc += 2 * h[k] * Math.cos(w * (HALF - k));
  return Math.abs(acc);
}

/**
 * Exact 2:1 decimation (44,100 → 22,050 Hz) with the zero-phase 255-tap low-pass:
 * `y[i] = Σ_k h[k]·x[2i + k − 127]`, samples outside `x` read as 0. Accumulates in float64.
 * @param {ArrayLike<number>} x  input samples (any length, including 0)
 * @returns {Float32Array}  ceil(x.length / 2) samples
 */
export function decimate2(x) {
  const h = decimate2Taps();
  const n = x.length;
  const m = Math.ceil(n / 2);
  const y = new Float32Array(m);
  const H = HALF;
  const last = DECIMATE2_TAPS - 1;
  for (let i = 0; i < m; i++) {
    const c = 2 * i;
    let acc;
    if (c - H >= 0 && c + H < n) {
      // Interior: fold the symmetric taps, h[k] = h[254 − k].
      acc = h[H] * x[c];
      const base = c - H;
      const top = c + H;
      for (let k = 0; k < H; k++) acc += h[k] * (x[base + k] + x[top - k]);
    } else {
      acc = 0;
      const kLo = Math.max(0, H - c);
      const kHi = Math.min(last, n - 1 - c + H);
      for (let k = kLo; k <= kHi; k++) acc += h[k] * x[c + k - H];
    }
    y[i] = acc;
  }
  return y;
}

/**
 * Mono downmix by the arithmetic mean of the channels (`(L + R)/2` for stereo) [ANA §1].
 * @param {ArrayLike<number>[]} channels  one or more channels of equal length (SAB views are fine)
 * @returns {Float32Array}  a new, non-shared array
 */
export function monoMean(channels) {
  if (!channels || channels.length === 0) throw new RangeError('monoMean: no channels');
  const n = channels[0].length;
  for (const ch of channels) {
    if (ch.length !== n) throw new RangeError('monoMean: channel lengths differ');
  }
  const out = new Float32Array(n);
  if (channels.length === 1) {
    out.set(channels[0]);
  } else if (channels.length === 2) {
    const L = channels[0];
    const R = channels[1];
    for (let i = 0; i < n; i++) out[i] = (L[i] + R[i]) * 0.5;
  } else {
    const inv = 1 / channels.length;
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let c = 0; c < channels.length; c++) s += channels[c][i];
      out[i] = s * inv;
    }
  }
  return out;
}
