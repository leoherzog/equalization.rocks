// Constant-Q transform from a precomputed plan (`cqt-plan.bin`), the input features of ChordMini
// [ANA §4.2].
//
// Port of musetric packages/cqt @ 594472c277ebdb5bb5bce3f19a9c53b3eb744eec (MIT, Copyright (c) 2020-2026
// Vladlen Popelenkov): src/cqt/planDecode.es.ts and src/cqt/plan.es.ts (binary format and validation),
// src/cqt/frameCount.es.ts (frame count), src/resample/downsample.wgsl.ts (half-band decimation),
// src/cqt/frame.wgsl.ts and src/cqt/project.wgsl.ts (framing, rfft, sparse projection, log magnitude).
// Each of those files is byte-identical at that commit to its last change (81c9c30, 07f19df).
// The GPU shaders become plain loops here; sums run in float64 (the shaders use float32).
//
//   levels[0] = x (22,050 Hz);  levels[k+1] = downsample(levels[k])
//   downsample(x)[i] = √2 · Σ_tap h[tap] · x[2i + tap − 127]      (zeros outside x; length ceil(n/2))
//   frames = min over octaves o of 1 + floor(len(levels[early + o.index]) / hop_o)
//   octave o: frame t = levels[early + o.index][hop_o·t − fft/2 … hop_o·t + fft/2) (zeros outside),
//             X = rfft(frame) (no window: it is folded into the coefficients),
//             F[t, b] = ln(|Σ_{k=rowOffsets[b]}^{rowOffsets[b+1]−1} X[fftBins[k]]·coef[k]| + 1e-6)
//
// Pure module: no window, document, navigator or Web Audio at import time.

import { RealFFT } from '../dsp/fft.js';

/** "MCQT" as a little-endian u32. */
export const CQT_PLAN_MAGIC = 0x5451434d;
/** Fixed header size of `cqt-plan.bin`. */
export const CQT_PLAN_HEADER_BYTES = 128;
const OCTAVE_BYTES = 32;
/** Added to the magnitude before the logarithm (project.wgsl). */
export const CQT_LOG_EPS = 1e-6;

/**
 * @typedef {object} CqtOctavePlan
 * @property {number} index octave number (0 = highest); its signal is `levels[early + index]`
 * @property {number} sampleRate
 * @property {number} hopLength
 * @property {number} fftSize
 * @property {number} binStart first output bin of this octave
 * @property {number} binCount
 */

/**
 * A decoded CQT plan (the `Plan` of types.js, owned by this module).
 * @typedef {object} Plan
 * @property {number} formatVersion
 * @property {string} generator
 * @property {{ sampleRate: number, hopLength: number, nBins: number, binsPerOctave: number, fmin: number,
 *              output: 'magnitude'|'logMagnitude' }} config
 * @property {number} earlyDownsampleCount
 * @property {CqtOctavePlan[]} octaves
 * @property {Uint32Array} rowOffsets  nBins + 1
 * @property {Uint32Array} fftBins     coefficientCount
 * @property {Float32Array} coefficients 2 · coefficientCount, interleaved (re, im)
 * @property {Float32Array} binLengths nBins (unused for log magnitude)
 * @property {{ tapCount: number, halfCoefficients: Float32Array, gain: number, delay: number, boundary: 'constant' }} downsample
 * @property {number} coefficientCount
 * @property {number} payloadBytes
 * @property {string} payloadSha256 the SHA-256 the header records for the payload (lowercase hex)
 */

/** @param {number} v */
const isPositiveInteger = (v) => Number.isSafeInteger(v) && v > 0;

/**
 * Decode and validate `cqt-plan.bin` [ANA §4.2]. The bytes are copied, so the typed arrays of the
 * plan never alias the caller's buffer.
 * @param {ArrayBuffer|ArrayBufferView} bytes
 * @returns {Plan}
 */
export function loadCqtPlan(bytes) {
  const src = bytes instanceof ArrayBuffer
    ? new Uint8Array(bytes)
    : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u8 = src.slice();
  const buf = u8.buffer;
  if (u8.byteLength < CQT_PLAN_HEADER_BYTES) throw new RangeError('CQT plan is shorter than its header');
  const dv = new DataView(buf);
  if (dv.getUint32(0, true) !== CQT_PLAN_MAGIC) throw new RangeError('CQT plan has an invalid magic value');
  const formatVersion = dv.getUint32(4, true);
  if (dv.getUint32(8, true) !== CQT_PLAN_HEADER_BYTES) throw new RangeError('CQT plan has an unsupported header size');
  const payloadStart = CQT_PLAN_HEADER_BYTES;
  const payloadBytes = dv.getUint32(60, true);
  const payloadEnd = payloadStart + payloadBytes;
  if (payloadEnd !== u8.byteLength) throw new RangeError('CQT plan has an invalid payload size');
  const outputKind = dv.getUint32(12, true);
  if (outputKind > 1) throw new RangeError('CQT plan has an unsupported output kind');
  const config = {
    sampleRate: dv.getFloat64(16, true),
    hopLength: dv.getUint32(24, true),
    nBins: dv.getUint32(28, true),
    binsPerOctave: dv.getUint32(32, true),
    fmin: dv.getFloat64(40, true),
    output: /** @type {'magnitude'|'logMagnitude'} */ (outputKind === 0 ? 'magnitude' : 'logMagnitude'),
  };
  const earlyDownsampleCount = dv.getUint32(36, true);
  const octaveCount = dv.getUint32(48, true);
  const tapCount = dv.getUint32(52, true);
  const coefficientCount = dv.getUint32(56, true);
  const generatorBytes = dv.getUint32(64, true);
  const generatorOffset = dv.getUint32(68, true);
  const offsets = {
    octaves: dv.getUint32(72, true),
    rowOffsets: dv.getUint32(76, true),
    fftBins: dv.getUint32(80, true),
    coefficients: dv.getUint32(84, true),
    binLengths: dv.getUint32(88, true),
    downsample: dv.getUint32(92, true),
  };
  const rowCount = config.nBins + 1;
  const halfCount = (tapCount + 1) / 2;

  /** @param {number} offset @param {number} byteLength @param {string} label */
  const checkRange = (offset, byteLength, label) => {
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(byteLength) || offset < payloadStart || byteLength < 0 || offset + byteLength > payloadEnd) {
      throw new RangeError(`Invalid CQT plan ${label} range`);
    }
  };
  checkRange(generatorOffset, generatorBytes, 'generator');
  checkRange(offsets.octaves, octaveCount * OCTAVE_BYTES, 'octaves');
  checkRange(offsets.rowOffsets, rowCount * 4, 'row offsets');
  checkRange(offsets.fftBins, coefficientCount * 4, 'FFT bins');
  checkRange(offsets.coefficients, coefficientCount * 8, 'coefficients');
  checkRange(offsets.binLengths, config.nBins * 4, 'bin lengths');
  checkRange(offsets.downsample, Math.max(0, Math.floor(halfCount)) * 4, 'downsample coefficients');
  for (const [label, off] of Object.entries(offsets)) {
    if (off % 4 !== 0) throw new RangeError(`CQT plan ${label} offset must be aligned to 4 bytes`);
  }

  let generator = '';
  for (let i = 0; i < generatorBytes; i++) {
    const ch = u8[generatorOffset + i];
    if (ch > 0x7f) throw new RangeError('CQT plan generator must use ASCII text');
    generator += String.fromCharCode(ch);
  }
  /** @type {CqtOctavePlan[]} */
  const octaves = [];
  for (let i = 0; i < octaveCount; i++) {
    const b = offsets.octaves + i * OCTAVE_BYTES;
    octaves.push({
      index: dv.getUint32(b, true),
      sampleRate: dv.getFloat64(b + 4, true),
      hopLength: dv.getUint32(b + 12, true),
      fftSize: dv.getUint32(b + 16, true),
      binStart: dv.getUint32(b + 20, true),
      binCount: dv.getUint32(b + 24, true),
    });
  }
  let payloadSha256 = '';
  for (let i = 0; i < 32; i++) payloadSha256 += u8[96 + i].toString(16).padStart(2, '0');

  /** @type {Plan} */
  const plan = {
    formatVersion,
    generator,
    config,
    earlyDownsampleCount,
    octaves,
    rowOffsets: new Uint32Array(buf, offsets.rowOffsets, rowCount),
    fftBins: new Uint32Array(buf, offsets.fftBins, coefficientCount),
    coefficients: new Float32Array(buf, offsets.coefficients, coefficientCount * 2),
    binLengths: new Float32Array(buf, offsets.binLengths, config.nBins),
    downsample: {
      tapCount,
      halfCoefficients: new Float32Array(buf, offsets.downsample, Math.max(0, Math.floor(halfCount))),
      gain: Math.SQRT2,
      delay: (tapCount - 1) / 2,
      boundary: 'constant',
    },
    coefficientCount,
    payloadBytes,
    payloadSha256,
  };
  validateCqtPlan(plan);
  return plan;
}

/**
 * The checks of musetric `validateCqtPlan`, plus two this port needs to stay in bounds: every
 * `fftBins` entry of a bin is below its octave's `fftSize/2 + 1`, and octave `index` values make the
 * level count finite.
 * @param {Plan} plan
 */
export function validateCqtPlan(plan) {
  const { config, octaves, rowOffsets, fftBins, coefficients, binLengths, downsample } = plan;
  if (!isPositiveInteger(plan.formatVersion)) throw new RangeError('CQT plan formatVersion must be a positive safe integer');
  if (plan.generator.length === 0) throw new RangeError('CQT plan generator must not be empty');
  if (!(Number.isFinite(config.sampleRate) && config.sampleRate > 0)) throw new RangeError('CQT sampleRate must be positive');
  if (!isPositiveInteger(config.hopLength)) throw new RangeError('CQT hopLength must be a positive integer');
  if (!isPositiveInteger(config.nBins)) throw new RangeError('CQT nBins must be a positive integer');
  if (!isPositiveInteger(config.binsPerOctave)) throw new RangeError('CQT binsPerOctave must be a positive integer');
  if (!(Number.isFinite(config.fmin) && config.fmin > 0)) throw new RangeError('CQT fmin must be positive');
  if (!(Number.isSafeInteger(plan.earlyDownsampleCount) && plan.earlyDownsampleCount >= 0)) {
    throw new RangeError('CQT earlyDownsampleCount must be a non-negative safe integer');
  }
  if (octaves.length !== Math.ceil(config.nBins / config.binsPerOctave)) throw new RangeError('CQT plan octave count does not match its config');
  let expectedStart = config.nBins;
  for (const o of octaves) {
    if (!(Number.isSafeInteger(o.index) && o.index >= 0 && o.index < 64)) throw new RangeError('CQT octave index must be a small non-negative integer');
    if (!(Number.isFinite(o.sampleRate) && o.sampleRate > 0)) throw new RangeError('CQT octave sampleRate must be positive');
    if (!isPositiveInteger(o.hopLength)) throw new RangeError('CQT octave hopLength must be positive');
    if (!isPositiveInteger(o.fftSize) || (o.fftSize & (o.fftSize - 1)) !== 0 || o.fftSize < 4) {
      throw new RangeError('CQT octave fftSize must be a power of two ≥ 4');
    }
    if (!isPositiveInteger(o.binCount)) throw new RangeError('CQT octave binCount must be positive');
    expectedStart -= o.binCount;
    if (o.binStart !== expectedStart) throw new RangeError('CQT octaves must map high frequencies to low');
  }
  if (expectedStart !== 0) throw new RangeError('CQT octave bins do not cover the configured CQT bins');
  if (rowOffsets.length !== config.nBins + 1) throw new RangeError('CQT rowOffsets have an invalid length');
  if (rowOffsets[0] !== 0) throw new RangeError('CQT rowOffsets must start at zero');
  for (let i = 1; i < rowOffsets.length; i++) {
    if (rowOffsets[i] < rowOffsets[i - 1]) throw new RangeError('CQT rowOffsets must be monotonic');
  }
  const count = rowOffsets[rowOffsets.length - 1];
  if (fftBins.length !== count || plan.coefficientCount !== count) throw new RangeError('CQT fftBins length does not match rowOffsets');
  if (coefficients.length !== count * 2) throw new RangeError('CQT coefficients must use interleaved complex values');
  if (binLengths.length !== config.nBins) throw new RangeError('CQT binLengths have an invalid length');
  for (const o of octaves) {
    const nb = o.fftSize / 2 + 1;
    for (let k = rowOffsets[o.binStart]; k < rowOffsets[o.binStart + o.binCount]; k++) {
      if (fftBins[k] >= nb) throw new RangeError(`CQT fftBins[${k}] = ${fftBins[k]} is outside the ${o.fftSize}-point spectrum`);
    }
  }
  const { tapCount, halfCoefficients, gain, delay } = downsample;
  if (!(Number.isSafeInteger(tapCount) && tapCount >= 3 && tapCount % 2 === 1)) throw new RangeError('Downsample tapCount must be an odd integer ≥ 3');
  if (halfCoefficients.length !== (tapCount + 1) / 2) throw new RangeError('Downsample halfCoefficients have an invalid length');
  if (!(Number.isFinite(gain) && gain > 0)) throw new RangeError('Downsample gain must be a positive finite number');
  if (!(Number.isSafeInteger(delay) && delay >= 0)) throw new RangeError('Downsample delay must be a non-negative safe integer');
  if (!/^[a-f0-9]{64}$/.test(plan.payloadSha256)) throw new RangeError('CQT plan payloadSha256 must be a SHA-256 hex digest');
}

/**
 * SHA-256 of the plan's payload (everything after the 128-byte header), lowercase hex, for comparison
 * with `plan.payloadSha256`. Uses WebCrypto (`crypto.subtle`, also in Node).
 * @param {ArrayBuffer|ArrayBufferView} bytes
 * @returns {Promise<string>}
 */
export async function cqtPlanPayloadSha256(bytes) {
  const src = bytes instanceof ArrayBuffer
    ? new Uint8Array(bytes)
    : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const payload = src.slice(CQT_PLAN_HEADER_BYTES);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', payload);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * The plan's half-band decimator (downsample.wgsl): `y[i] = gain · Σ_tap h[|tap − delay|]·x[2i + tap − delay]`
 * with zeros outside `x`, output length `ceil(n/2)`.
 * @param {ArrayLike<number>} x
 * @param {Plan['downsample']} ds
 * @returns {Float32Array}
 */
export function cqtDownsample(x, ds) {
  const n = x.length;
  const out = new Float32Array(Math.ceil(n / 2));
  const h = ds.halfCoefficients;
  const D = ds.delay;
  const g = ds.gain;
  for (let i = 0; i < out.length; i++) {
    const c = 2 * i;
    let acc = h[0] * x[c];
    if (c - D >= 0 && c + D < n) {
      for (let d = 1; d <= D; d++) acc += h[d] * (x[c - d] + x[c + d]);
    } else {
      for (let d = 1; d <= D; d++) {
        const a = c - d;
        const b = c + d;
        acc += h[d] * ((a >= 0 ? x[a] : 0) + (b < n ? x[b] : 0));
      }
    }
    out[i] = g * acc;
  }
  return out;
}

/**
 * Number of CQT frames for a signal of `sampleCount` samples (frameCount.es.ts):
 * min over octaves of `1 + floor(len(levels[early + index]) / hop)`.
 * @param {number} sampleCount
 * @param {Pick<Plan, 'earlyDownsampleCount'|'octaves'>} plan
 * @returns {number}
 */
export function cqtFrameCount(sampleCount, plan) {
  if (!(Number.isSafeInteger(sampleCount) && sampleCount >= 0)) throw new RangeError('CQT sampleCount must be a non-negative safe integer');
  if (sampleCount < 2 ** plan.earlyDownsampleCount) throw new RangeError('CQT input is shorter than the plan early-downsample factor');
  if (plan.octaves.length === 0) throw new RangeError('CQT plan must contain at least one octave');
  let frames = Infinity;
  for (const o of plan.octaves) {
    let len = sampleCount;
    for (let k = 0; k < plan.earlyDownsampleCount + o.index; k++) len = Math.ceil(len / 2);
    frames = Math.min(frames, 1 + Math.floor(len / o.hopLength));
  }
  return frames;
}

/**
 * Constant-Q transform of a 22,050 Hz mono signal [ANA §4.2].
 * @param {Plan} plan
 * @param {Float32Array} x  `harm22k` (22,050 Hz mono; never peak-normalised, ANA §A1)
 * @param {{ signal?: AbortSignal }} [opts]
 * @returns {{ F: Float32Array, frames: number, nBins: number }} `F[t·nBins + b]`: log magnitude
 *   (or magnitude when the plan says so), frame `t` centred at `t·hop / sampleRate` seconds
 */
export function cqt(plan, x, { signal } = {}) {
  const nBins = plan.config.nBins;
  const frames = cqtFrameCount(x.length, plan);
  const F = new Float32Array(frames * nBins);
  const maxLevel = plan.earlyDownsampleCount + Math.max(...plan.octaves.map((o) => o.index));
  /** @type {(Float32Array|ArrayLike<number>)[]} */
  const levels = [x];
  for (let k = 1; k <= maxLevel; k++) {
    if (signal?.aborted) throw abortError();
    levels.push(cqtDownsample(levels[k - 1], plan.downsample));
  }
  const log = plan.config.output === 'logMagnitude';
  const { rowOffsets, fftBins, coefficients: coef } = plan;
  /** @type {Map<number, {fft: RealFFT, frame: Float64Array, re: Float64Array, im: Float64Array}>} */
  const scratch = new Map();
  for (const o of plan.octaves) {
    if (signal?.aborted) throw abortError();
    const s = levels[plan.earlyDownsampleCount + o.index];
    const N = o.fftSize;
    const half = N >> 1;
    let sc = scratch.get(N);
    if (!sc) {
      sc = { fft: new RealFFT(N), frame: new Float64Array(N), re: new Float64Array(half + 1), im: new Float64Array(half + 1) };
      scratch.set(N, sc);
    }
    const { fft, frame, re, im } = sc;
    const len = s.length;
    for (let t = 0; t < frames; t++) {
      const start = o.hopLength * t - half;
      if (start >= 0 && start + N <= len) {
        for (let i = 0; i < N; i++) frame[i] = s[start + i];
      } else {
        for (let i = 0; i < N; i++) {
          const j = start + i;
          frame[i] = j >= 0 && j < len ? s[j] : 0;
        }
      }
      fft.forward(frame, re, im);
      const row = t * nBins;
      for (let b = o.binStart; b < o.binStart + o.binCount; b++) {
        let sr = 0;
        let si = 0;
        for (let k = rowOffsets[b]; k < rowOffsets[b + 1]; k++) {
          const f = fftBins[k];
          const cr = coef[2 * k];
          const ci = coef[2 * k + 1];
          const xr = re[f];
          const xi = im[f];
          sr += cr * xr - ci * xi;
          si += cr * xi + ci * xr;
        }
        const mag = Math.sqrt(sr * sr + si * si);
        F[row + b] = log ? Math.log(mag + CQT_LOG_EPS) : mag;
      }
    }
  }
  return { F, frames, nBins };
}

/**
 * Centre frequency of CQT bin `b` (`fmin · 2^(b / binsPerOctave)`).
 * @param {Pick<Plan, 'config'>} plan
 * @param {number} b
 */
export function cqtBinFrequency(plan, b) {
  return plan.config.fmin * 2 ** (b / plan.config.binsPerOctave);
}

function abortError() {
  return new DOMException('Aborted', 'AbortError');
}
