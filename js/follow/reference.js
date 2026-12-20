// Follower reference features (ARCHITECTURE.md §8.2) and the `.bin` file format (§4.4).
//
// `computeReference` runs the same Framer + FeatureExtractor as the live path over the instrument
// stem (mono, 44.1 kHz), applies the reference gate (`refActivity`), zeroes F on inactive frames,
// builds the causal low-res features from the gated F, and derives per-bar instrumentOnsetRate and
// instrumentActiveFrac with the shared onset picker. Called from stage B and `an/follower-ref` in the
// analysis worker, and by tests.
// Instruments round: the follower profile of the stem (profile.js) selects the onset compression and the
// reference gate, and a named profile is written into the header (`profile`), so the live follower applies the
// same one. The default profile (guitar, piano, other) writes exactly the header and arrays of before.
//
// Pure module: no window, document, navigator or Web Audio at import time.

import { FeatureExtractor, Framer, FPS, ONSET_FLOOR_FRAC, SCALE_MIN } from './features.js';
import { GATE, refActivity } from './gate.js';
import { buildLowres, LOWRES } from './coarse.js';
import { pickOnsets, onsetRate } from './onsets.js';
import { followProfile } from './profile.js';
import { FEATURE_VERSION } from '../contracts/constants.js';

/** @typedef {import('../contracts/types.js').RefFeatures} RefFeatures */

/** "SFR1" as a little-endian u32. */
export const REF_MAGIC = 0x31524653;

/**
 * @typedef {object} ReferenceOptions
 * @property {number} sr sample rate of `instrumentMono` (the AudioContext rate, 44,100)
 * @property {{bars?: {start: number, end: number}[], duration?: number, durationS?: number}|null} [grid]
 *   an Analysis, a Grid's `toFollowerGrid()` shape, or null (no per-bar values)
 * @property {(value: number, max: number) => void} [onProgress]
 * @property {string} [modelId] header field (the separation model of the stem)
 * @property {string} [stem] header field (the instrument stem name)
 * @property {string} [songId] header field
 * @property {string} [createdAt] header field (ISO time; default now)
 * @property {import('./profile.js').FollowProfile} [profile] the follower profile (default: the stem's,
 *   `followProfile(stem)`)
 */

/**
 * Compute the reference features of an instrument stem.
 * @param {Float32Array} instrumentMono
 * @param {ReferenceOptions} opts
 * @returns {RefFeatures & {levelDb: Float32Array, flux: Float32Array, picks: Uint8Array, onsetRawF?: Float32Array}}
 */
export function computeReference(instrumentMono, { sr, grid = null, onProgress, modelId = '', stem = '', songId = '', createdAt, profile = followProfile(stem) }) {
  const fe = new FeatureExtractor({ sr, onsetPow: profile.onsetPow });
  fe.keepRaw = true;
  const { hop, nfft, NB, D } = fe;
  const compressed = profile.onsetPow !== 1;
  const len = instrumentMono.length;
  const nRef = Math.max(1, Math.ceil(len / hop));
  const F = new Float32Array(nRef * D);
  const levelDb = new Float32Array(nRef);
  const onsetRaw = new Float32Array(nRef);
  const flux = new Float32Array(nRef);
  const scale = new Float64Array(nRef);
  const O = new Float32Array(nRef * NB);
  // F's compressed onset sums and scales (onset compression only).
  const onsetRawF = compressed ? new Float32Array(nRef) : null;
  const scaleF = compressed ? new Float64Array(nRef) : null;
  const framer = new Framer({ hop, nfft });
  let done = 0;
  const every = 500;
  const onFrame = (/** @type {number} */ idx, /** @type {number} */ _ws, /** @type {Float32Array} */ frame) => {
    if (idx >= nRef) return;
    const r = fe.process(frame);
    F.set(r.F, idx * D);
    levelDb[idx] = r.levelDb;
    onsetRaw[idx] = r.onsetRaw;
    flux[idx] = r.flux;
    scale[idx] = r.scale;
    if (onsetRawF && scaleF) {
      onsetRawF[idx] = /** @type {number} */ (r.onsetRawF);
      scaleF[idx] = /** @type {number} */ (r.scaleF);
    }
    if (r.O) O.set(r.O, idx * NB);
    done = idx + 1;
    if (onProgress && done % every === 0) onProgress(done, nRef);
  };
  const chunk = 1 << 16;
  for (let at = 0; at < len; at += chunk) framer.push(instrumentMono.subarray(at, Math.min(len, at + chunk)), at, onFrame);
  // Zero padding so the last frames (window past the end) exist: frame i exists for every i·hop < len.
  const pad = new Float32Array(nfft);
  framer.push(pad, len, onFrame);
  if (done < nRef) throw new Error(`computeReference: produced ${done} of ${nRef} frames`);
  onProgress?.(nRef, nRef);

  const { active, p95Db } = refActivity(levelDb, { fps: FPS, openDb: profile.gateOpenDb, closeDb: profile.gateCloseDb, holdS: profile.gateHoldS });
  // Onset-scale floor (features.js ONSET_FLOOR_FRAC): frames whose running scale fell below it (after a
  // tacet, at the start) are rescaled with it, exactly as a FeatureExtractor with that floor would have.
  const onsetScaleFloor = scaleFloorOf(onsetRaw, active);
  const clip = 16 / NB;
  /** @type {number|null} */
  let onsetScaleFloorF = null;
  if (!onsetRawF || !scaleF) {
    for (let i = 0; i < nRef; i++) {
      if (!(scale[i] < onsetScaleFloor)) continue;
      for (let b = 0; b < NB; b++) F[i * D + b] = Math.min(O[i * NB + b] / onsetScaleFloor, clip);
      flux[i] = onsetRaw[i] / onsetScaleFloor;
    }
  } else {
    // With onset compression F has its own scale and floor (the uncompressed one still rescales the flux).
    for (let i = 0; i < nRef; i++) if (scale[i] < onsetScaleFloor) flux[i] = onsetRaw[i] / onsetScaleFloor;
    const floorF = scaleFloorOf(onsetRawF, active);
    onsetScaleFloorF = floorF;
    for (let i = 0; i < nRef; i++) {
      if (!(scaleF[i] < floorF)) continue;
      for (let b = 0; b < NB; b++) F[i * D + b] = Math.min(O[i * NB + b] / floorF, clip);
    }
  }
  for (let i = 0; i < nRef; i++) if (!active[i]) F.fill(0, i * D, (i + 1) * D);
  const lowres = buildLowres(F, nRef, D);
  const nLR = Math.floor(nRef / LOWRES.hop);
  const picks = pickOnsets(flux, active, { fps: FPS });

  /** @type {number[]} */
  const instrumentOnsetRate = [];
  /** @type {number[]} */
  const instrumentActiveFrac = [];
  const bars = grid?.bars ?? null;
  if (bars) {
    const duration = grid?.durationS ?? grid?.duration ?? len / sr;
    for (let b = 0; b < bars.length; b++) {
      const a = Math.min(nRef, Math.round(bars[b].start * FPS));
      const end = b === bars.length - 1 ? duration : bars[b].end;
      const z = Math.min(nRef, Math.max(a, Math.round(end * FPS)));
      instrumentOnsetRate.push(round4(onsetRate(picks, a, z, FPS)));
      let n = 0;
      for (let i = a; i < z; i++) n += active[i];
      instrumentActiveFrac.push(z > a ? round4(n / (z - a)) : 0);
    }
  }

  /** @type {Record<string, any>} */
  const meta = {
    version: FEATURE_VERSION,
    sr,
    hop,
    nfft,
    NB,
    D,
    fps: FPS,
    nRef,
    nLR,
    lowresHop: LOWRES.hop,
    lowresWin: LOWRES.win,
    lowresPhase: LOWRES.phase,
    causal: true,
    gate: { lp0Db: GATE.lp0Db, lpFloorDb: GATE.lpFloorDb, openDb: profile.gateOpenDb, closeDb: profile.gateCloseDb, relFloorDb: GATE.relFloorDb, p95Db },
    fZeroedWhenInactive: true,
    onsetScaleFloor,
    modelId,
    stem,
    songId,
    createdAt: createdAt ?? new Date().toISOString(),
  };
  // Appended only for a named profile, so a default-profile header keeps its keys, order and bytes.
  if (profile.id !== 'default') meta.profile = { ...profile };
  if (onsetRawF) {
    meta.onsetScaleFloorF = onsetScaleFloorF;
    meta.onsetRawF = true;
  }
  /** @type {RefFeatures & {levelDb: Float32Array, flux: Float32Array, picks: Uint8Array, onsetRawF?: Float32Array}} */
  const out = {
    F, active, lowres, onsetRaw, nRef, nLR, D, meta,
    instrumentOnsetRate: bars ? instrumentOnsetRate : undefined,
    instrumentActiveFrac: bars ? instrumentActiveFrac : undefined,
    levelDb, flux, picks,
  };
  if (onsetRawF) out.onsetRawF = onsetRawF;
  return out;
}

/**
 * The onset-scale floor: ONSET_FLOOR_FRAC × the p95 of the positive onsetRaw over reference-active frames
 * (at least SCALE_MIN).
 * @param {Float32Array} onsetRaw
 * @param {Uint8Array} active
 */
export function scaleFloorOf(onsetRaw, active) {
  const v = [];
  for (let i = 0; i < onsetRaw.length; i++) if (active[i] && onsetRaw[i] > 0) v.push(onsetRaw[i]);
  if (!v.length) return SCALE_MIN;
  v.sort((a, b) => a - b);
  return Math.max(SCALE_MIN, ONSET_FLOOR_FRAC * v[Math.floor(0.95 * (v.length - 1))]);
}

/** @param {number} v */
function round4(v) {
  return Math.round(v * 1e4) / 1e4;
}

/**
 * Encode reference features as the §4.4 `.bin`: u32 magic, u32 headerBytes, the UTF-8 JSON header
 * zero-padded to a multiple of 4 (headerBytes = the padded length), then F (float32 nRef × D),
 * active (u8, padded to 4), lowres (float32 nLR × D), onsetRaw (float32 nRef), little-endian; with the header
 * flag `onsetRawF: true` (onset compression) also onsetRawF (float32 nRef) after onsetRaw.
 * The per-bar instrumentOnsetRate/instrumentActiveFrac ride in the header when present.
 * @param {RefFeatures & {onsetRawF?: Float32Array}} ref
 * @returns {ArrayBuffer}
 */
export function encodeRef(ref) {
  const { nRef, nLR, D } = ref;
  if (ref.F.length !== nRef * D || ref.active.length !== nRef || ref.lowres.length !== nLR * D || ref.onsetRaw.length !== nRef) {
    throw new RangeError('encodeRef: array lengths do not match nRef/nLR/D');
  }
  const withF = /** @type {any} */ (ref.meta)?.onsetRawF === true;
  if (withF && ref.onsetRawF?.length !== nRef) throw new RangeError('encodeRef: the header flags onsetRawF but the array is missing or not nRef long');
  /** @type {Record<string, any>} */
  const header = { ...ref.meta, nRef, nLR, D };
  if (ref.instrumentOnsetRate) header.instrumentOnsetRate = ref.instrumentOnsetRate;
  if (ref.instrumentActiveFrac) header.instrumentActiveFrac = ref.instrumentActiveFrac;
  const jb = new TextEncoder().encode(JSON.stringify(header));
  const headerBytes = Math.ceil(jb.length / 4) * 4;
  const activeBytes = Math.ceil(nRef / 4) * 4;
  const total = 8 + headerBytes + nRef * D * 4 + activeBytes + nLR * D * 4 + nRef * 4 + (withF ? nRef * 4 : 0);
  const buf = new ArrayBuffer(total);
  const dv = new DataView(buf);
  dv.setUint32(0, REF_MAGIC, true);
  dv.setUint32(4, headerBytes, true);
  new Uint8Array(buf, 8, jb.length).set(jb);
  let at = 8 + headerBytes;
  at = putF32(dv, at, ref.F);
  new Uint8Array(buf, at, nRef).set(ref.active);
  at += activeBytes;
  at = putF32(dv, at, ref.lowres);
  at = putF32(dv, at, ref.onsetRaw);
  if (withF) putF32(dv, at, /** @type {Float32Array} */ (ref.onsetRawF));
  return buf;
}

/**
 * @param {DataView} dv
 * @param {number} at
 * @param {Float32Array} a
 */
function putF32(dv, at, a) {
  for (let k = 0; k < a.length; k++) dv.setFloat32(at + 4 * k, a[k], true);
  return at + 4 * a.length;
}

/**
 * @param {DataView} dv
 * @param {number} at
 * @param {number} n
 */
function getF32(dv, at, n) {
  const out = new Float32Array(n);
  for (let k = 0; k < n; k++) out[k] = dv.getFloat32(at + 4 * k, true);
  return out;
}

/**
 * Decode a §4.4 `.bin` (with `onsetRawF` when its header flags one).
 * @param {ArrayBuffer|ArrayBufferView} input
 * @returns {RefFeatures & {onsetRawF?: Float32Array}}
 */
export function decodeRef(input) {
  const u8 = input instanceof ArrayBuffer ? new Uint8Array(input) : new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (u8.byteLength < 8 || dv.getUint32(0, true) !== REF_MAGIC) throw new TypeError('decodeRef: not a follower reference (bad magic)');
  const headerBytes = dv.getUint32(4, true);
  if (headerBytes % 4 !== 0 || 8 + headerBytes > u8.byteLength) throw new TypeError('decodeRef: bad header length');
  let end = 8 + headerBytes;
  while (end > 8 && u8[end - 1] === 0) end--;
  const meta = JSON.parse(new TextDecoder().decode(u8.subarray(8, end)));
  const { nRef, nLR, D } = meta;
  const activeBytes = Math.ceil(nRef / 4) * 4;
  const withF = meta.onsetRawF === true;
  const need = 8 + headerBytes + nRef * D * 4 + activeBytes + nLR * D * 4 + nRef * 4 + (withF ? nRef * 4 : 0);
  if (u8.byteLength !== need) throw new TypeError(`decodeRef: ${u8.byteLength} bytes, header implies ${need}`);
  let at = 8 + headerBytes;
  const F = getF32(dv, at, nRef * D);
  at += nRef * D * 4;
  const active = u8.slice(at, at + nRef);
  at += activeBytes;
  const lowres = getF32(dv, at, nLR * D);
  at += nLR * D * 4;
  const onsetRaw = getF32(dv, at, nRef);
  at += nRef * 4;
  const { instrumentOnsetRate, instrumentActiveFrac, ...rest } = meta;
  /** @type {RefFeatures & {onsetRawF?: Float32Array}} */
  const ref = { F, active, lowres, onsetRaw, nRef, nLR, D, meta: rest, instrumentOnsetRate, instrumentActiveFrac };
  if (withF) ref.onsetRawF = getF32(dv, at, nRef);
  return ref;
}
