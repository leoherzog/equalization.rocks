// Jump clips on the virtual source timeline (ARCHITECTURE.md §7.3, §2.10).
//
// Every Signalsmith node holds the song at v ∈ [0, D), then a 0.5 s zero guard chunk, then the
// clips in allocation order. A clip is [pre-roll P][crossfade X][post-roll P] per stem and channel:
//
//   pre  = song[cutX − X − P, cutX − X)
//   xf   = song[cutX − X + k]·gOut[k] + song[landX − X + k]·gIn[k]      (equal-power curves)
//   post = song[landX, landX + P)
//   vXfStart = clip.vStart + P,  vXfEnd = vXfStart + X
//
// Positions are handled in frames (cutX, landX, X and P are rounded to whole frames once), so every
// node gets byte-identical clips at identical v ranges. Clip buffers live in one SharedArrayBuffer per
// clip: structured clone shares it with every node instead of copying [RT §2.5 item 5].
//
// Pure module: no window, document, navigator or Web Audio.

import { PCM_SCALE, SAMPLE_RATE } from '../contracts/constants.js';

/** Length of the zero guard chunk appended after the song (§7.3). */
export const GUARD_S = 0.5;
/** Clip budget per bank load, and how many of those may be seek clips (§7.3). */
export const MAX_CLIPS = 64;
export const MAX_SEEK_CLIPS = 24;

/**
 * @typedef {import('../contracts/types.js').StemName} StemName
 * @typedef {(stem: StemName, x0Frames: number, n: number) => Float32Array[]} SongReader
 *   returns one array per channel holding song frames [x0, x0 + n), zero outside the song
 */

/**
 * A built clip. Seconds on the virtual source timeline; `cutX`, `landX`, `xfadeS`, `guardS` are
 * the frame-rounded values used for the content.
 * @typedef {{ id: string, key: string, seek: boolean, cutX: number, landX: number, xfadeS: number, guardS: number,
 *             vStart: number, vXfStart: number, vXfEnd: number, vEnd: number, vStartFrames: number,
 *             lengthFrames: number, sampleRate: number, buffers: Partial<Record<StemName, Float32Array[]>> }} Clip
 */

/**
 * Equal-power crossfade curves of n frames: gOut[k] = cos θ, gIn[k] = sin θ with
 * θ = (π/2)·(k + ½)/n, so gOut² + gIn² = 1 for every k.
 * @param {number} n
 * @returns {{ gOut: Float64Array, gIn: Float64Array }}
 */
export function equalPowerCurves(n) {
  if (!Number.isInteger(n) || n < 0) throw new RangeError(`equalPowerCurves: n must be a non-negative integer, got ${n}`);
  const gOut = new Float64Array(n);
  const gIn = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    const th = (Math.PI / 2) * ((k + 0.5) / n);
    gOut[k] = Math.cos(th);
    gIn[k] = Math.sin(th);
  }
  return { gOut, gIn };
}

/**
 * Frame layout of a clip.
 * @param {{ cutX: number, landX: number, xfadeS: number, guardS: number }} spec
 * @param {number} [sampleRate]
 * @returns {{ cutF: number, landF: number, xfF: number, padF: number, lengthF: number }}
 */
export function clipLayout({ cutX, landX, xfadeS, guardS }, sampleRate = SAMPLE_RATE) {
  for (const [k, v] of Object.entries({ cutX, landX, xfadeS, guardS })) {
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new TypeError(`clipLayout: ${k} must be a finite number, got ${v}`);
  }
  if (!(xfadeS > 0)) throw new RangeError(`clipLayout: xfadeS must be > 0, got ${xfadeS}`);
  if (!(guardS > 0)) throw new RangeError(`clipLayout: guardS must be > 0, got ${guardS}`);
  const cutF = Math.round(cutX * sampleRate);
  const landF = Math.round(landX * sampleRate);
  const xfF = Math.max(1, Math.round(xfadeS * sampleRate));
  const padF = Math.max(1, Math.round(guardS * sampleRate));
  return { cutF, landF, xfF, padF, lengthF: 2 * padF + xfF };
}

/**
 * Cache key of a clip: identical cut, landing and crossfade (in frames) give identical content.
 * @param {{ cutX: number, landX: number, xfadeS: number, guardS: number }} spec
 * @param {number} [sampleRate]
 */
export function clipKey(spec, sampleRate = SAMPLE_RATE) {
  const { cutF, landF, xfF, padF } = clipLayout(spec, sampleRate);
  return `${cutF}|${landF}|${xfF}|${padF}`;
}

/**
 * Build a clip's content for every stem (§7.3 formula, sample-exact).
 * @param {{ cutX: number, landX: number, xfadeS: number, guardS: number, stemPolicy?: object }} spec
 * @param {SongReader} read
 * @param {{ vStartFrames: number, stems: StemName[], id: string, seek?: boolean, sampleRate?: number,
 *           shared?: boolean }} opts `shared` (default true) puts the buffers in a SharedArrayBuffer
 * @returns {Clip}
 */
export function buildClip(spec, read, { vStartFrames, stems, id, seek = false, sampleRate = SAMPLE_RATE, shared = true }) {
  if (!Number.isInteger(vStartFrames) || vStartFrames < 0) throw new RangeError(`buildClip: vStartFrames must be a non-negative integer, got ${vStartFrames}`);
  if (!Array.isArray(stems) || !stems.length) throw new TypeError('buildClip: stems required');
  const { cutF, landF, xfF, padF, lengthF } = clipLayout(spec, sampleRate);
  const { gOut, gIn } = equalPowerCurves(xfF);

  // Two reads per stem: outgoing [cut − X − P, cut) and incoming [land − X, land + P).
  const sources = stems.map((stem) => {
    const out = read(stem, cutF - xfF - padF, padF + xfF);
    const inc = read(stem, landF - xfF, xfF + padF);
    if (!out?.length || out.length !== inc?.length) throw new TypeError(`buildClip: reader returned inconsistent channels for ${stem}`);
    return { stem, out, inc };
  });
  const totalCh = sources.reduce((n, s) => n + s.out.length, 0);
  const buf = shared ? new SharedArrayBuffer(totalCh * lengthF * 4) : new ArrayBuffer(totalCh * lengthF * 4);

  /** @type {Partial<Record<StemName, Float32Array[]>>} */
  const buffers = {};
  let ch = 0;
  for (const { stem, out, inc } of sources) {
    const chans = [];
    for (let c = 0; c < out.length; c++, ch++) {
      const dst = new Float32Array(buf, ch * lengthF * 4, lengthF);
      const o = out[c];
      const n = inc[c];
      if (o.length < padF + xfF || n.length < xfF + padF) throw new RangeError(`buildClip: reader returned a short channel for ${stem}`);
      dst.set(o.subarray(0, padF), 0);
      for (let k = 0; k < xfF; k++) dst[padF + k] = o[padF + k] * gOut[k] + n[k] * gIn[k];
      dst.set(n.subarray(xfF, xfF + padF), padF + xfF);
      chans.push(dst);
    }
    buffers[stem] = chans;
  }

  const sr = sampleRate;
  return {
    id,
    key: `${cutF}|${landF}|${xfF}|${padF}`,
    seek,
    cutX: cutF / sr,
    landX: landF / sr,
    xfadeS: xfF / sr,
    guardS: padF / sr,
    vStart: vStartFrames / sr,
    vXfStart: (vStartFrames + padF) / sr,
    vXfEnd: (vStartFrames + padF + xfF) / sr,
    vEnd: (vStartFrames + lengthF) / sr,
    vStartFrames,
    lengthFrames: lengthF,
    sampleRate: sr,
    buffers,
  };
}

/**
 * Hands out clip regions on the virtual source timeline after the song and its guard chunk, in
 * order, with a budget (§7.3): at most `maxClips` per bank load, of which at most `maxSeekClips`
 * may be seek clips. Chunks cannot be removed one by one, so the only way back is `reset()`
 * together with `StretchBank.reset()`.
 */
export class ClipAllocator {
  #songFrames;
  #sampleRate;
  #guardFrames;
  #maxClips;
  #maxSeekClips;
  #end = 0;
  #clips = 0;
  #seekClips = 0;

  /**
   * @param {{ songFrames: number, sampleRate?: number, maxClips?: number, maxSeekClips?: number, guardS?: number }} o
   */
  constructor({ songFrames, sampleRate = SAMPLE_RATE, maxClips = MAX_CLIPS, maxSeekClips = MAX_SEEK_CLIPS, guardS = GUARD_S }) {
    if (!Number.isInteger(songFrames) || songFrames < 0) throw new RangeError(`ClipAllocator: songFrames must be a non-negative integer, got ${songFrames}`);
    this.#songFrames = songFrames;
    this.#sampleRate = sampleRate;
    this.#guardFrames = Math.round(guardS * sampleRate);
    this.#maxClips = maxClips;
    this.#maxSeekClips = maxSeekClips;
    this.reset();
  }

  /** Frames of the song. */
  get songFrames() { return this.#songFrames; }
  /** Frames of the guard chunk. */
  get guardFrames() { return this.#guardFrames; }
  /** First clip frame: songFrames + guardFrames (= D + 0.5 s). */
  get baseFrames() { return this.#songFrames + this.#guardFrames; }
  /** Current end of the virtual timeline in frames (the nodes' buffered end). */
  get endFrames() { return this.#end; }
  get sampleRate() { return this.#sampleRate; }
  get clips() { return this.#clips; }
  get seekClips() { return this.#seekClips; }
  get maxClips() { return this.#maxClips; }
  get maxSeekClips() { return this.#maxSeekClips; }

  /** True when another clip (a seek clip when `seek`) still fits the budget. */
  canAlloc({ seek = false } = {}) {
    return this.#clips < this.#maxClips && (!seek || this.#seekClips < this.#maxSeekClips);
  }

  /**
   * Reserve `lengthFrames` frames for one clip (shared by every stem).
   * @param {number} lengthFrames
   * @param {{ seek?: boolean }} [opts]
   * @returns {number|null} the region's first frame, or null when the budget is spent
   */
  alloc(lengthFrames, { seek = false } = {}) {
    if (!Number.isInteger(lengthFrames) || lengthFrames <= 0) throw new RangeError(`ClipAllocator.alloc: lengthFrames must be a positive integer, got ${lengthFrames}`);
    if (!this.canAlloc({ seek })) return null;
    const start = this.#end;
    this.#end += lengthFrames;
    this.#clips++;
    if (seek) this.#seekClips++;
    return start;
  }

  /** Forget every clip: the next region starts at D + 0.5 s again and the budget is full. */
  reset() {
    this.#end = this.baseFrames;
    this.#clips = 0;
    this.#seekClips = 0;
  }

  /**
   * Allocate and build one clip (alloc + buildClip).
   * @param {{ cutX: number, landX: number, xfadeS: number, guardS: number }} spec
   * @param {SongReader} read
   * @param {{ stems: StemName[], id: string, seek?: boolean, shared?: boolean }} opts
   * @returns {Clip|null} null when the budget is spent
   */
  make(spec, read, { stems, id, seek = false, shared = true }) {
    const { lengthF } = clipLayout(spec, this.#sampleRate);
    const vStartFrames = this.alloc(lengthF, { seek });
    if (vStartFrames === null) return null;
    return buildClip(spec, read, { vStartFrames, stems, id, seek, sampleRate: this.#sampleRate, shared });
  }
}

/**
 * A SongReader over planar channel arrays per stem. Float32 arrays are read without a copy inside the song and
 * zero-padded at its edges; int16 arrays (a Pcm of format 's16') always become float copies.
 * @param {Partial<Record<StemName, (Float32Array|Int16Array)[]>>} views
 * @returns {SongReader}
 */
export function viewReader(views) {
  return (stem, x0, n) => {
    const chans = views[stem];
    if (!chans) throw new RangeError(`viewReader: no audio for stem ${stem}`);
    return chans.map((ch) => {
      const int16 = ch instanceof Int16Array;
      if (!int16 && x0 >= 0 && x0 + n <= ch.length) return ch.subarray(x0, x0 + n);
      const out = new Float32Array(n);
      const a = Math.max(0, x0);
      const b = Math.min(ch.length, x0 + n);
      if (b > a) out.set(ch.subarray(a, b), a - x0);
      if (int16) for (let i = 0; i < n; i++) out[i] *= PCM_SCALE;
      return out;
    });
  };
}
