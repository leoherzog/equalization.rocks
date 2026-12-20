// Mel filterbanks: a JS restatement of torchaudio `functional.melscale_fbanks`, `_hz_to_mel`,
// `_mel_to_hz` and `_create_triangular_filterbank` (torchaudio, BSD-2-Clause; read from the analysis
// scout's copy of torchaudio/functional/functional.py, SHA-256 dc462a67270b2250…, torchaudio 2.11.0),
// with its float32 arithmetic emulated step by step; ARCHITECTURE.md §2.6 [ANA §2.2, §3.2].
// Pure module: no window, document, navigator or Web Audio at import time.
//
// melscale_fbanks(n_freqs, f_min, f_max, n_mels, sample_rate, norm, mel_scale), all tensors float32:
//   all_freqs = linspace(0, sample_rate // 2, n_freqs)          (integer division, as torchaudio)
//   m_pts     = linspace(hz_to_mel(f_min), hz_to_mel(f_max), n_mels + 2)   (hz_to_mel in float64)
//   f_pts     = mel_to_hz(m_pts)
//   fb[f, m]  = max(0, min(−(f_pts[m] − all_freqs[f]) / (f_pts[m+1] − f_pts[m]),
//                          (f_pts[m+2] − all_freqs[f]) / (f_pts[m+2] − f_pts[m+1])))
//   norm 'slaney': fb[:, m] *= 2 / (f_pts[m+2] − f_pts[m])
// torch.linspace(start, end, steps) in float32: step = (end − start)/(steps − 1); value i is
// start + step·i for i < steps/2, else end − step·(steps − 1 − i). Builds differ in whether the
// compiler fuses that multiply-add (the `fma` option). Measured against the two reference files
// (test/unit/dsp.test.mjs): fma = false reproduces musetric's mel-filterbank.bin (slaney, 513 × 128)
// bit-exactly, fma = true reproduces LinkSeg-web's mel-fb.json (HTK, 64 × 513) bit-exactly, and
// either setting stays within 2e-5 of both.

/** @typedef {'slaney' | 'htk'} MelScale */

const f32 = Math.fround;

const SLANEY_F_SP = 200 / 3;
const SLANEY_MIN_LOG_HZ = 1000;
const SLANEY_MIN_LOG_MEL = SLANEY_MIN_LOG_HZ / SLANEY_F_SP; // 15
const SLANEY_LOGSTEP = Math.log(6.4) / 27;

/**
 * @param {string} scale
 * @param {string} fn
 */
function checkScale(scale, fn) {
  if (scale !== 'htk' && scale !== 'slaney') throw new RangeError(`${fn}: scale must be 'htk' or 'slaney', got ${scale}`);
}

/**
 * Hertz → mel (float64). HTK: `2595·log10(1 + f/700)`. Slaney (librosa/torchaudio): linear
 * `f / (200/3)` below 1 kHz, logarithmic above (`15 + ln(f/1000) / (ln 6.4 / 27)`).
 * @param {number} freq
 * @param {MelScale} [scale]
 * @returns {number}
 */
export function hzToMel(freq, scale = 'htk') {
  checkScale(scale, 'hzToMel');
  if (scale === 'htk') return 2595 * Math.log10(1 + freq / 700);
  if (freq >= SLANEY_MIN_LOG_HZ) return SLANEY_MIN_LOG_MEL + Math.log(freq / SLANEY_MIN_LOG_HZ) / SLANEY_LOGSTEP;
  return freq / SLANEY_F_SP;
}

/**
 * Mel → hertz (float64), the inverse of `hzToMel`.
 * @param {number} mel
 * @param {MelScale} [scale]
 * @returns {number}
 */
export function melToHz(mel, scale = 'htk') {
  checkScale(scale, 'melToHz');
  if (scale === 'htk') return 700 * (10 ** (mel / 2595) - 1);
  if (mel >= SLANEY_MIN_LOG_MEL) return SLANEY_MIN_LOG_HZ * Math.exp(SLANEY_LOGSTEP * (mel - SLANEY_MIN_LOG_MEL));
  return SLANEY_F_SP * mel;
}

/**
 * float32 torch.linspace.
 * @param {number} start
 * @param {number} end
 * @param {number} steps
 * @param {boolean} fma  fuse `start + step·i` into one rounding
 * @returns {Float64Array}  float32 values held in float64
 */
function linspace32(start, end, steps, fma) {
  const out = new Float64Array(steps);
  const s = f32(start);
  const e = f32(end);
  if (steps === 1) {
    out[0] = s;
    return out;
  }
  const step = f32(f32(e - s) / (steps - 1));
  const halfway = Math.floor(steps / 2);
  for (let i = 0; i < steps; i++) {
    const k = i < halfway ? i : steps - 1 - i;
    const prod = fma ? step * k : f32(step * k); // step·k is exact in float64 (24 + 32 bits)
    out[i] = i < halfway ? f32(s + prod) : f32(e - prod);
  }
  return out;
}

/**
 * torchaudio `_mel_to_hz` on a float32 tensor, one element.
 * @param {number} m  float32 mel value
 * @param {MelScale} scale
 * @returns {number}
 */
function melToHz32(m, scale) {
  if (scale === 'htk') return f32(700 * f32(f32(10 ** f32(m / 2595)) - 1));
  if (m >= SLANEY_MIN_LOG_MEL) return f32(SLANEY_MIN_LOG_HZ * f32(Math.exp(f32(f32(SLANEY_LOGSTEP) * f32(m - SLANEY_MIN_LOG_MEL)))));
  return f32(f32(SLANEY_F_SP) * m);
}

/**
 * Triangular mel filterbank exactly as torchaudio `melscale_fbanks` (default `norm` none), float32.
 * Layout: `[nFreqs × nMels]`, row-major, `fb[f·nMels + m]` (torch's `(n_freqs, n_mels)`), so a mel
 * frame is `mel[m] = Σ_f spec[f]·fb[f·nMels + m]`. Not cached: callers keep their own copy.
 * @param {{nFreqs: number, fMin: number, fMax: number, nMels: number, sampleRate: number,
 *          scale?: MelScale, norm?: 'slaney' | null, fma?: boolean}} opts
 *   `scale` defaults to 'htk' (torchaudio's default); `fma` selects the linspace rounding (see the
 *   file header; false by default).
 * @returns {Float32Array}
 */
export function melFilterbank({ nFreqs, fMin, fMax, nMels, sampleRate, scale = 'htk', norm = null, fma = false }) {
  if (!Number.isInteger(nFreqs) || nFreqs < 2) throw new RangeError(`melFilterbank: nFreqs must be an integer ≥ 2, got ${nFreqs}`);
  if (!Number.isInteger(nMels) || nMels < 1) throw new RangeError(`melFilterbank: nMels must be a positive integer, got ${nMels}`);
  if (!(sampleRate > 0)) throw new RangeError(`melFilterbank: sampleRate must be > 0, got ${sampleRate}`);
  if (!(fMin >= 0) || !(fMax > fMin)) throw new RangeError(`melFilterbank: need 0 ≤ fMin < fMax, got ${fMin}, ${fMax}`);
  checkScale(scale, 'melFilterbank');
  if (norm !== null && norm !== 'slaney') throw new RangeError(`melFilterbank: norm must be null or 'slaney', got ${norm}`);

  const freqs = linspace32(0, Math.floor(sampleRate / 2), nFreqs, fma);
  const mPts = linspace32(hzToMel(fMin, scale), hzToMel(fMax, scale), nMels + 2, fma);
  const fPts = mPts.map((m) => melToHz32(m, scale));

  const fb = new Float32Array(nFreqs * nMels);
  for (let m = 0; m < nMels; m++) {
    const lo = fPts[m];
    const mid = fPts[m + 1];
    const hi = fPts[m + 2];
    const dDown = f32(mid - lo);
    const dUp = f32(hi - mid);
    const enorm = norm === 'slaney' ? f32(2 / f32(hi - lo)) : 1;
    for (let f = 0; f < nFreqs; f++) {
      const down = f32(-f32(lo - freqs[f]) / dDown);
      const up = f32(f32(hi - freqs[f]) / dUp);
      const v = Math.max(0, Math.min(down, up));
      fb[f * nMels + m] = norm === 'slaney' ? f32(v * enorm) : v;
    }
  }
  return fb;
}
