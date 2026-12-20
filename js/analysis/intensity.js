// Stem intensity per bar and drum onsets per beat (ARCHITECTURE.md §2.8, §6.3 step 4, §9.5).
//
// barDb[k][bar] = RMS level (dBFS, floored at −100 dB, 0.01 dB steps) of stem k over the bar.
// Drum onsets: spectral flux of the drums stem (1024-point periodic Hann, hop 256, frames centred at
// f·256 samples, log-compressed magnitudes Y = ln(1 + 100·|X|), flux = Σ_k max(0, Y_f[k] − Y_{f−1}[k]));
// peaks are local maxima above
// median + 3·MAD of the flux, at least 50 ms apart (the higher one wins); counted per beat interval
// [beat_j, beat_{j+1}) (the last beat ends at the song's duration).
// The instrument's per-bar onset rate and activity come from the follower reference (§8.2, §9.5) and
// are merged by stage B; they are not computed here. The instrumentOnsetRate / instrumentActiveFrac pair
// belongs to the legacy stem (guitar on 6-stem models, other on 4-stem); any other stem's rates live in
// intensity.parts[stem] (js/contracts/instruments.js, D29).
//
// Pure module: no window, document, navigator or Web Audio at import time.

import { RealFFT } from '../dsp/fft.js';
import { hann } from '../dsp/window.js';
import { median, mad } from '../dsp/stats.js';
import { STEMS_6, isStemName } from '../contracts/stems.js';

/** Constants of the intensity analysis. */
export const INTENSITY = Object.freeze({
  sampleRate: 22050,
  floorDb: -100,
  nfft: 1024,
  hop: 256,
  minGapS: 0.05,
  madK: 3,
  /** magnitude compression of the flux: ln(1 + fluxLogMul·|X|) */
  fluxLogMul: 100,
});

/** @typedef {import('../contracts/types.js').StemName} StemName */
/**
 * @typedef {{ beats: ArrayLike<number>, bars: { start: number, end: number }[], durationS?: number, duration?: number }} IntensityGrid
 */

/** @param {IntensityGrid} grid */
const durationOf = (grid) => grid.durationS ?? grid.duration ?? grid.bars[grid.bars.length - 1]?.end ?? 0;

/**
 * Per-bar RMS level of a mono signal in dBFS (`10·log10(mean x²)`, floored, rounded to 0.01 dB). The
 * last bar ends at the song's duration.
 * @param {ArrayLike<number>} x
 * @param {IntensityGrid} grid
 * @param {{ sampleRate?: number }} [opts]
 * @returns {number[]}
 */
export function barLevelsDb(x, grid, { sampleRate = INTENSITY.sampleRate } = {}) {
  const n = x.length;
  const dur = durationOf(grid);
  return grid.bars.map((bar, i) => {
    const end = i === grid.bars.length - 1 ? Math.max(bar.end, dur) : bar.end;
    const a = Math.max(0, Math.min(n, Math.round(bar.start * sampleRate)));
    const b = Math.max(a, Math.min(n, Math.round(end * sampleRate)));
    let s = 0;
    for (let k = a; k < b; k++) s += x[k] * x[k];
    const db = b > a && s > 0 ? 10 * Math.log10(s / (b - a)) : -Infinity;
    return Math.round(Math.max(INTENSITY.floorDb, db) * 100) / 100;
  });
}

/**
 * Spectral flux of a mono 22,050 Hz signal (log-compressed magnitude, half-wave rectified, frame 0 = 0).
 * The compression makes the flux of decaying noise (cymbals, snare tails) small next to real attacks:
 * on the synthetic `basic` drums the share of beats with exactly the true onset count rose from 0.38
 * (plain magnitude) to 0.47, on `waltz` from 0.33 to 0.62.
 * @param {ArrayLike<number>} x
 * @returns {Float32Array} one value per frame (frame f centred at f·hop samples)
 */
export function spectralFlux(x) {
  const { nfft, hop } = INTENSITY;
  const n = x.length;
  const frames = n > 0 ? 1 + Math.floor(n / hop) : 0;
  const flux = new Float32Array(frames);
  const w = hann(nfft);
  const fft = new RealFFT(nfft);
  const nb = nfft / 2 + 1;
  const P = new Float64Array(nb);
  let prev = new Float64Array(nb);
  let cur = new Float64Array(nb);
  const frame = new Float64Array(nfft);
  const half = nfft / 2;
  const mul = INTENSITY.fluxLogMul;
  for (let f = 0; f < frames; f++) {
    const s0 = f * hop - half;
    for (let i = 0; i < nfft; i++) {
      const j = s0 + i;
      frame[i] = j >= 0 && j < n ? x[j] : 0;
    }
    fft.power(frame, w, P, 1);
    let s = 0;
    for (let k = 0; k < nb; k++) {
      cur[k] = Math.log1p(mul * Math.sqrt(P[k]));
      if (f > 0) {
        const d = cur[k] - prev[k];
        if (d > 0) s += d;
      }
    }
    flux[f] = s;
    const t = prev;
    prev = cur;
    cur = t;
  }
  return flux;
}

/**
 * Onset times from a spectral flux: local maxima above median + 3·MAD, at least 50 ms apart (when two
 * are closer, the higher stays).
 * @param {ArrayLike<number>} flux
 * @param {{ fps?: number }} [opts] frames per second (default 22050 / 256)
 * @returns {Float64Array} seconds
 */
export function fluxPeaks(flux, { fps = INTENSITY.sampleRate / INTENSITY.hop } = {}) {
  const n = flux.length;
  if (n < 3) return new Float64Array(0);
  const thr = median(flux) + INTENSITY.madK * mad(flux);
  /** @type {{ t: number, v: number }[]} */
  const kept = [];
  for (let f = 1; f < n - 1; f++) {
    const v = flux[f];
    if (!(v > thr && v > flux[f - 1] && v >= flux[f + 1])) continue;
    const t = f / fps;
    const last = kept[kept.length - 1];
    if (last && t - last.t < INTENSITY.minGapS - 1e-9) {
      if (v > last.v) {
        last.t = t;
        last.v = v;
      }
    } else kept.push({ t, v });
  }
  return Float64Array.from(kept, (k) => k.t);
}

/**
 * Drum onsets of a mono 22,050 Hz drums stem (spectral-flux peaks).
 * @param {ArrayLike<number>} drums22k
 * @returns {Float64Array} seconds
 */
export function drumOnsets(drums22k) {
  return fluxPeaks(spectralFlux(drums22k));
}

/**
 * Count onsets per beat interval `[beat_j, beat_{j+1})`; the last beat ends at the song's duration.
 * @param {ArrayLike<number>} onsets seconds, ascending
 * @param {IntensityGrid} grid
 * @returns {number[]}
 */
export function onsetsPerBeat(onsets, grid) {
  const beats = grid.beats;
  const nB = beats.length;
  const dur = durationOf(grid);
  const out = new Array(nB).fill(0);
  let k = 0;
  for (let j = 0; j < nB; j++) {
    const t0 = beats[j];
    const t1 = j + 1 < nB ? beats[j + 1] : Math.max(t0, dur);
    while (k < onsets.length && onsets[k] < t0) k++;
    let c = 0;
    while (k + c < onsets.length && onsets[k + c] < t1) c++;
    out[j] = c;
    k += c;
  }
  return out;
}

/**
 * Per-bar levels of every stem and drum onsets per beat (§2.8). Stems are listed in model output order
 * (`STEMS_6` order); unknown names are ignored.
 * @param {Partial<Record<StemName, Float32Array>>} stems mono 22,050 Hz per stem
 * @param {IntensityGrid} grid
 * @returns {{ stems: StemName[], barDb: number[][], drumOnsetsPerBeat: number[] }}
 */
export function stemIntensity(stems, grid) {
  const names = STEMS_6.filter((s) => isStemName(s) && stems[s]);
  return {
    stems: names,
    barDb: names.map((s) => barLevelsDb(/** @type {Float32Array} */ (stems[s]), grid)),
    drumOnsetsPerBeat: stems.drums ? onsetsPerBeat(drumOnsets(stems.drums), grid) : new Array(grid.beats.length).fill(0),
  };
}
