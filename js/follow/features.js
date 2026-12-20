// Follower features [GF §2] with the ARCHITECTURE.md §8.3 amendments: gain-invariant log spectral
// flux over Dixon/MATCH bands (60 Hz–10 kHz) scaled by a running p95 over the filled entries,
// plus a level-relative chroma at weight 0.25. The same Framer + FeatureExtractor code computes the
// reference (stage B, js/follow/reference.js) and the live stream (workers/follower-worker.js).
//
// The band map restates the MATCH Vamp / matchmaker LSE map as GF §2.1 describes it (parameters
// only; no MATCH code is copied, MATCH Vamp is GPL-2).
//
// Pure module: no window, document, navigator or Web Audio at import time.

import { getRealFFT } from '../dsp/fft.js';
import { hann } from '../dsp/window.js';
import { RunningPercentile } from '../dsp/stats.js';

/** Feature frame rate (frames per second). */
export const FPS = 50;
/** Chroma weight in `F` [GF §2.1]. */
export const CHROMA_WEIGHT = 0.25;
/** Per-frame decay of the running peaks (onset floor and chroma level): 0.5 dB/s at 50 fps. */
export const PEAK_DECAY = 0.9977;
/** Adaptive floor 50 dB below the running peak, spread over the bands. */
export const FLOOR_REL = 1e-5;
/** Frames in the onset-scale history (10 s). */
export const ONSET_HISTORY = 500;
/** Lower bound of the onset scale. */
export const SCALE_MIN = 1e-3;
/**
 * The reference's onset-scale floor as a fraction of the p95 of its onsetRaw over reference-active
 * frames (integration round 3). After a long tacet the running p95 over filled entries is that of
 * silence, so without a floor the first strums saturate every band (scale 1e−3) and the live and
 * reference features of that bar cannot match: the fine tier then locked one bar ahead for ≈ 6 s after
 * `basic`'s 4-bar intro. The floor is stored in the reference header (`meta.onsetScaleFloor`) and the
 * follower gives the live extractor the same floor, so both sides scale alike. At 0.35 the floor does not
 * act in steady playing (on the test songs the running p95 there has its 5th percentile at ≈ 0.45–0.75× and
 * its median at ≈ 0.9× the song's p95; Tier A is unchanged within 0.3 ms); at 0.5 it acted in sparse passages and raised the step fixture's off-beat confidence 0.027 → 0.091.
 */
export const ONSET_FLOOR_FRAC = 0.35;
/** Initial value of the running peaks. */
export const PEAK_INIT = 1e-6;

/**
 * Hop and FFT size for a sample rate: hop = round(sr/50), NFFT 2048 up to 48 kHz, 4096 above.
 * @param {number} sr
 * @returns {{hop: number, nfft: number}}
 */
export function frameParams(sr) {
  return { hop: Math.round(sr / FPS), nfft: sr <= 48000 ? 2048 : 4096 };
}

/**
 * Dixon/MATCH band map [GF §2.1]: bins 0…K (K = 33) map one-to-one, bins above K map to semitone
 * bands; bins outside [fmin, fmax] are unused (−1); the used bands are renumbered 0…NB−1.
 * NB = 77 at 44.1 kHz and 75 at 48 kHz (NFFT 2048).
 * @param {number} sr
 * @param {number} nfft
 * @param {number} [fmin]
 * @param {number} [fmax]
 * @returns {Int16Array} band index per bin (nfft/2 + 1 entries)
 */
export function buildBandMap(sr, nfft, fmin = 60, fmax = 10000) {
  const nBins = nfft / 2 + 1;
  const df = sr / nfft;
  const K = Math.floor(2 / (2 ** (1 / 12) - 1)); // 33
  const crossMidi = Math.floor(Math.log2((K * df) / 440) * 12 + 69 + 0.5);
  const raw = new Int32Array(nBins).fill(-1);
  for (let k = 0; k < nBins; k++) {
    const f = k * df;
    if (f < fmin || f > fmax) continue;
    if (k <= K) raw[k] = k;
    else {
      const midi = Math.min(127, Math.log2(f / 440) * 12 + 69);
      raw[k] = K + Math.floor(midi + 0.5) - crossMidi;
    }
  }
  const used = [...new Set(Array.from(raw).filter((v) => v >= 0))].sort((a, b) => a - b);
  const remap = new Map(used.map((u, i) => [u, i]));
  const map = new Int16Array(nBins);
  for (let k = 0; k < nBins; k++) map[k] = raw[k] >= 0 ? /** @type {number} */ (remap.get(raw[k])) : -1;
  return map;
}

/**
 * Number of bands of a band map (1 + its largest index).
 * @param {Int16Array} map
 */
export function bandCount(map) {
  let m = -1;
  for (const v of map) if (v > m) m = v;
  return m + 1;
}

/**
 * Chroma map [GF §2.1]: bins in [fmin, fmax] → nearest semitone mod 12 (pitch class, A = 9);
 * other bins −1.
 * @param {number} sr
 * @param {number} nfft
 * @param {number} [fmin]
 * @param {number} [fmax]
 * @returns {Int8Array}
 */
export function buildChromaMap(sr, nfft, fmin = 80, fmax = 5000) {
  const nBins = nfft / 2 + 1;
  const df = sr / nfft;
  const map = new Int8Array(nBins).fill(-1);
  for (let k = 0; k < nBins; k++) {
    const f = k * df;
    if (f < fmin || f > fmax) continue;
    const m = Math.round(12 * Math.log2(f / 440) + 69);
    map[k] = ((m % 12) + 12) % 12;
  }
  return map;
}

/**
 * Cuts a sample stream into analysis frames on the context-frame grid: frame i covers context
 * frames [i·hop, i·hop + nfft) and is stamped at its window start (GF §4.5 framing). Accepts one or
 * several channels (all framed in lockstep). The first frame emitted is the first whole window at or
 * after the first sample pushed. A jump forward in `frame0` is filled with zeros; samples before the
 * expected position (an overlap) are skipped.
 */
export class Framer {
  /**
   * @param {{hop: number, nfft: number, channels?: number}} opts
   */
  constructor({ hop, nfft, channels = 1 }) {
    if (!(Number.isInteger(hop) && hop > 0 && Number.isInteger(nfft) && nfft >= hop)) throw new RangeError('Framer: need integers 0 < hop ≤ nfft');
    /** Hop in samples. */
    this.hop = hop;
    /** Window length in samples. */
    this.nfft = nfft;
    /** Channels framed in lockstep. */
    this.channels = channels;
    /** @type {Float32Array[]} */
    this.buf = Array.from({ length: channels }, () => new Float32Array(nfft + 8192));
    /** Context frame of buf[·][0]; null before the first push. @type {number|null} */
    this.bufStart = null;
    /** Valid samples in the buffers. */
    this.bufLen = 0;
    /** Index of the next frame to emit. */
    this.nextFrame = 0;
  }

  /** Context frame the next pushed sample should have (null before the first push). */
  get expected() {
    return this.bufStart === null ? null : this.bufStart + this.bufLen;
  }

  /**
   * Push samples starting at context frame `frame0`; `cb(frameIdx, windowStartFrame, frame)` runs for
   * every completed window (`frame` is a view, or an array of views for several channels, valid only
   * during the call).
   * @param {Float32Array|Float32Array[]} samples one array per channel (a bare array for one channel)
   * @param {number} frame0
   * @param {(frameIdx: number, windowStart: number, frame: any) => void} cb
   * @param {number} [n] samples to use (default: the array length)
   */
  push(samples, frame0, cb, n) {
    const chans = Array.isArray(samples) ? samples : [samples];
    if (chans.length !== this.channels) throw new RangeError(`Framer: expected ${this.channels} channel(s), got ${chans.length}`);
    let count = n ?? chans[0].length;
    let src0 = 0;
    if (this.bufStart === null) {
      this.bufStart = frame0;
      this.bufLen = 0;
      this.nextFrame = Math.ceil(frame0 / this.hop);
    } else {
      const exp = this.bufStart + this.bufLen;
      if (frame0 > exp) this.#zeros(frame0 - exp, cb);
      else if (frame0 < exp) {
        const skip = Math.min(count, exp - frame0);
        src0 = skip;
        count -= skip;
      }
    }
    while (count > 0) {
      const take = Math.min(count, this.buf[0].length - this.bufLen);
      for (let c = 0; c < this.channels; c++) this.buf[c].set(chans[c].subarray(src0, src0 + take), this.bufLen);
      this.bufLen += take;
      src0 += take;
      count -= take;
      this.#emit(cb);
    }
  }

  /**
   * Feed `n` zero samples (a capture gap) at the expected position.
   * @param {number} n
   * @param {(frameIdx: number, windowStart: number, frame: any) => void} cb
   */
  #zeros(n, cb) {
    while (n > 0) {
      const take = Math.min(n, this.buf[0].length - this.bufLen);
      for (let c = 0; c < this.channels; c++) this.buf[c].fill(0, this.bufLen, this.bufLen + take);
      this.bufLen += take;
      n -= take;
      this.#emit(cb);
    }
  }

  /** @param {(frameIdx: number, windowStart: number, frame: any) => void} cb */
  #emit(cb) {
    const { hop, nfft } = this;
    for (;;) {
      const ws = this.nextFrame * hop;
      const off = ws - (/** @type {number} */ (this.bufStart));
      if (off + nfft > this.bufLen) break;
      const views = this.buf.map((b) => b.subarray(off, off + nfft));
      cb(this.nextFrame, ws, this.channels === 1 ? views[0] : views);
      this.nextFrame++;
    }
    // Drop samples before the next window start.
    const keepFrom = this.nextFrame * hop - (/** @type {number} */ (this.bufStart));
    if (keepFrom > 0) {
      const drop = Math.min(keepFrom, this.bufLen);
      if (drop > 0) {
        for (const b of this.buf) b.copyWithin(0, drop, this.bufLen);
        this.bufLen -= drop;
        this.bufStart = /** @type {number} */ (this.bufStart) + drop;
      }
    }
  }
}

/**
 * @typedef {object} FrameFeatures
 * @property {Float32Array} F  NB onset values (scaled, clipped at 16/NB) then 12 chroma values (× 0.25);
 *   not gated (the caller zeroes F on gate-closed frames)
 * @property {Float32Array} E  NB band energies
 * @property {number} levelDb  10·log10(ΣE + 1e−12) (a full-scale sine reads +1.76 dB)
 * @property {number} flux  onsetRaw / scale (the scaled ΣO the onset picker uses)
 * @property {number} onsetRaw  ΣO before scaling (the value the p95 history stores)
 * @property {number} scale  the onset scale used for this frame: max(p95 of the history, scaleFloor)
 * @property {Float32Array} [O]  the NB unscaled onsets (only with `keepRaw`; compressed with `onsetPow` ≠ 1)
 * @property {number} [onsetRawF]  Σ of the compressed onsets o_b^p (only with `onsetPow` ≠ 1)
 * @property {number} [scaleF]  the scale of F's compressed onsets: max(p95 of their history, scaleFloorF)
 *   (only with `onsetPow` ≠ 1)
 */

/**
 * Streaming feature extractor, one per stream [GF §2.2]. Deterministic; no timers.
 * `energyOnly` (the backing tap) computes only `E` and `levelDb`.
 *
 * Onset compression (`onsetPow` p ≠ 1, the bass follower profile, profile.js): F's onset part uses c_b = o_b^p,
 * scaled by its own running p95 of Σ c_b (floor `scaleFloorF`), so the many weak re-entry onsets of a stem the
 * separation gates between notes no longer outweigh the real ones. `flux`, `onsetRaw` and their history stay
 * uncompressed: the onset picker, instrumentOnsetRate and `fol/level`'s onsetRate keep their meaning (the
 * follower reads them for nothing else). With p = 1 nothing of this is computed or allocated.
 */
export class FeatureExtractor {
  /** Fields that are configuration (not run state) for follower snapshots. */
  static SNAP_SKIP = ['win', 'fft', 'bandOf', 'chromaOf', 'P'];

  /**
   * @param {{sr: number, energyOnly?: boolean, onsetPow?: number}} opts
   */
  constructor({ sr, energyOnly = false, onsetPow = 1 }) {
    const { hop, nfft } = frameParams(sr);
    /** Sample rate. */
    this.sr = sr;
    /** Hop in samples (882 at 44.1 kHz). */
    this.hop = hop;
    /** FFT size. */
    this.nfft = nfft;
    /** Only band energies and level. */
    this.energyOnly = energyOnly;
    this.win = hann(nfft);
    let sw = 0;
    for (let k = 0; k < nfft; k++) sw += this.win[k];
    /** Power normalisation: a full-scale sine's peak bin reads 1.0 (0 dB). */
    this.pnorm = 1 / (sw / 2) ** 2;
    this.fft = getRealFFT(nfft);
    this.bandOf = buildBandMap(sr, nfft, 60, 10000);
    /** Number of bands (77 at 44.1 kHz). */
    this.NB = bandCount(this.bandOf);
    /** Feature dimension NB + 12 (89 at 44.1 kHz). */
    this.D = this.NB + 12;
    this.chromaOf = buildChromaMap(sr, nfft, 80, 5000);
    this.P = new Float64Array(nfft / 2 + 1);
    this.prevL = new Float64Array(this.NB);
    /** False until the first frame (whose flux is 0, as in the prototype). */
    this.primed = false;
    /** Running peak of ΣE (adaptive floor). */
    this.peak = PEAK_INIT;
    /** Running peak of the total chroma-range power (level-relative chroma, §8.3). */
    this.cpeak = PEAK_INIT;
    /** p95 history of onsetRaw over the filled entries (§2.6, §8.3). */
    this.hist = new RunningPercentile({ window: ONSET_HISTORY });
    /** Frames processed. */
    this.frames = 0;
    /** Lower bound of the onset scale: SCALE_MIN, or the reference's floor (`setScaleFloor`). */
    this.scaleFloor = SCALE_MIN;
    /** Also return the unscaled per-band onsets `O` (the reference's two-pass floor, reference.js). */
    this.keepRaw = false;
    /** F's onset compression exponent (1 = none; `setOnsetPow`). */
    this.onsetPow = 1;
    /** p95 history of Σ o_b^p (only while onsetPow ≠ 1). @type {RunningPercentile|null} */
    this.histF = null;
    /** Lower bound of F's compressed onset scale: SCALE_MIN, or the reference's `meta.onsetScaleFloorF`. */
    this.scaleFloorF = SCALE_MIN;
    if (onsetPow !== 1) this.setOnsetPow(onsetPow);
  }

  /**
   * Set F's onset compression exponent. The compressed history is created at the first p ≠ 1 and kept while p
   * changes between compressed values; p = 1 drops it, so a front end back on the default profile holds exactly
   * the state of one that never left it (its snapshots restore into a fresh one).
   * @param {number} p 0 < p ≤ 1
   */
  setOnsetPow(p) {
    if (!(p > 0 && p <= 1)) throw new RangeError(`FeatureExtractor.setOnsetPow: need 0 < p ≤ 1, got ${p}`);
    this.onsetPow = p;
    if (p === 1) this.histF = null;
    else if (!this.histF) this.histF = new RunningPercentile({ window: ONSET_HISTORY });
  }

  /**
   * Set the floor of F's compressed onset scale (the reference's `meta.onsetScaleFloorF`), with the rule of
   * `setScaleFloor`: a missing or bad value means SCALE_MIN.
   * @param {number|null|undefined} v
   */
  setScaleFloorF(v) {
    this.scaleFloorF = Number.isFinite(v) && /** @type {number} */ (v) > SCALE_MIN ? /** @type {number} */ (v) : SCALE_MIN;
  }

  /**
   * Replace the compressed onset history (at `fol/start`, from the reference's `onsetRawF`, like
   * `seedOnsetHistory`). Without compression there is no such history and this does nothing.
   * @param {ArrayLike<number>} values
   */
  seedOnsetHistoryF(values) {
    this.histF?.seed(values);
  }

  /**
   * Set the onset-scale floor (the reference's `meta.onsetScaleFloor`); a missing or bad value means
   * SCALE_MIN, as before the floor existed (references written without it).
   * @param {number|null|undefined} v
   */
  setScaleFloor(v) {
    this.scaleFloor = Number.isFinite(v) && /** @type {number} */ (v) > SCALE_MIN ? /** @type {number} */ (v) : SCALE_MIN;
  }

  /**
   * Replace the onset-scale history (at `fol/start`: the reference's onsetRaw over the 500 frames
   * before the start position, §8.3).
   * @param {ArrayLike<number>} values
   */
  seedOnsetHistory(values) {
    this.hist.seed(values);
  }

  /**
   * The scale the next frame would use if its own onsetRaw were `v` (for tests): max(p95, scaleFloor).
   * @returns {number}
   */
  currentScale() {
    const p = this.hist.value(0.95);
    return Number.isFinite(p) ? Math.max(p, this.scaleFloor) : this.scaleFloor;
  }

  /**
   * Process one frame of `nfft` samples (window start = the frame's stamp).
   * @param {ArrayLike<number>} frame
   * @returns {FrameFeatures}
   */
  process(frame) {
    const NB = this.NB;
    const P = this.fft.power(frame, this.win, this.P, this.pnorm);
    const E = new Float32Array(NB);
    const bandOf = this.bandOf;
    let tot = 0;
    for (let k = 0; k < P.length; k++) {
      const b = bandOf[k];
      if (b >= 0) E[b] += P[k];
    }
    for (let b = 0; b < NB; b++) tot += E[b];
    const levelDb = 10 * Math.log10(tot + 1e-12);
    this.frames++;
    if (this.energyOnly) return { F: new Float32Array(0), E, levelDb, flux: 0, onsetRaw: 0, scale: 0 };

    // Onset part: half-wave rectified Δlog10(E + adaptive floor), scaled by the running p95.
    this.peak = Math.max(tot, this.peak * PEAK_DECAY);
    const eps = (this.peak * FLOOR_REL) / NB;
    const F = new Float32Array(this.D);
    const prevL = this.prevL;
    let s = 0;
    for (let b = 0; b < NB; b++) {
      const L = Math.log10(E[b] + eps);
      const o = this.primed ? Math.max(L - prevL[b], 0) : 0;
      prevL[b] = L;
      F[b] = o;
      s += o;
    }
    this.primed = true;
    this.hist.push(s);
    const p95 = this.hist.value(0.95);
    const scale = Math.max(Number.isFinite(p95) ? p95 : 0, this.scaleFloor);
    const clip = 16 / NB;
    const p = this.onsetPow;
    /** @type {Float32Array|null} */
    let O;
    let sF = 0;
    let scaleF = 0;
    if (p === 1) {
      O = this.keepRaw ? F.slice(0, NB) : null;
      for (let b = 0; b < NB; b++) F[b] = Math.min(F[b] / scale, clip);
    } else {
      // c_b from the stored (float32) o_b, scaled by the compressed history alone.
      for (let b = 0; b < NB; b++) {
        const c = F[b] ** p;
        F[b] = c;
        sF += c;
      }
      const hF = /** @type {RunningPercentile} */ (this.histF);
      hF.push(sF);
      const p95F = hF.value(0.95);
      scaleF = Math.max(Number.isFinite(p95F) ? p95F : 0, this.scaleFloorF);
      O = this.keepRaw ? F.slice(0, NB) : null;
      for (let b = 0; b < NB; b++) F[b] = Math.min(F[b] / scaleF, clip);
    }

    // Chroma part, level-relative: log10(1 + 1e4·P[k]/Ppeak), L2-normalised, × 0.25.
    const chromaOf = this.chromaOf;
    let ctot = 0;
    for (let k = 0; k < P.length; k++) if (chromaOf[k] >= 0) ctot += P[k];
    this.cpeak = Math.max(ctot, this.cpeak * PEAK_DECAY);
    const inv = 1e4 / this.cpeak;
    const C = new Float64Array(12);
    for (let k = 0; k < P.length; k++) {
      const c = chromaOf[k];
      if (c >= 0) C[c] += Math.log10(1 + inv * P[k]);
    }
    let cn = 0;
    for (let c = 0; c < 12; c++) cn += C[c] * C[c];
    cn = Math.sqrt(cn) || 1;
    for (let c = 0; c < 12; c++) F[NB + c] = (CHROMA_WEIGHT * C[c]) / cn;
    if (p !== 1) return O ? { F, E, levelDb, flux: s / scale, onsetRaw: s, scale, onsetRawF: sF, scaleF, O } : { F, E, levelDb, flux: s / scale, onsetRaw: s, scale, onsetRawF: sF, scaleF };
    return O ? { F, E, levelDb, flux: s / scale, onsetRaw: s, scale, O } : { F, E, levelDb, flux: s / scale, onsetRaw: s, scale };
  }
}
