// Audio file formats (ARCHITECTURE.md §2.5, §4.3).
//
// `.s16`: raw little-endian Int16, PLANAR (all frames of channel 0, then all frames of channel 1),
// no header (frames and channels come from the manifest). Sample = int16 × PCM_SCALE, i.e. a fixed
// 6 dB of headroom. Planar layout lets the separator write each finalized range at a known offset.
// `.f32`: raw little-endian Float32, mono (bench takes `mic.f32`, `back.f32`).
//
// S16Writer, readS16Into, F32Appender and readF32 work on a FileSystemSyncAccessHandle (worker-only);
// encodeS16/decodeS16 are plain buffer helpers usable anywhere (for example the main thread writing
// `mix.s16` with `writeFile`).
// Pure module: no browser globals.

import { PCM_SCALE } from '../contracts/constants.js';

/** @typedef {import('./opfs.js').SyncHandle} SyncHandle */

/** True on little-endian hosts (every platform Chrome runs on); a big-endian host byte-swaps. */
const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/** Samples converted per read/write call (256 KB of int16). */
const CHUNK = 1 << 17;

/**
 * Bytes of a `.s16` file.
 * @param {number} frames
 * @param {number} [channels]
 * @returns {number}
 */
export function s16Bytes(frames, channels = 2) {
  checkInt('frames', frames, 0);
  checkInt('channels', channels, 1);
  return frames * channels * 2;
}

/**
 * Quantise one float sample to the `.s16` grid: `round(clamp(x / PCM_SCALE, −32768, 32767))`.
 * NaN becomes 0.
 * @param {number} x
 * @returns {number}
 */
export function quantizeS16(x) {
  const v = x / PCM_SCALE;
  if (!(v > -32768)) return v <= -32768 ? -32768 : 0;
  if (v >= 32767) return 32767;
  return Math.round(v);
}

/**
 * @param {string} name
 * @param {number} v
 * @param {number} min
 */
function checkInt(name, v, min) {
  if (!Number.isInteger(v) || v < min) throw new RangeError(`${name} must be an integer ≥ ${min}, got ${v}`);
}

/** Swap the bytes of every 2- or 4-byte word in place (big-endian hosts only). */
function swapBytes(/** @type {Uint8Array} */ u8, /** @type {2|4} */ width) {
  for (let i = 0; i + width <= u8.length; i += width) {
    for (let a = i, b = i + width - 1; a < b; a++, b--) {
      const t = u8[a];
      u8[a] = u8[b];
      u8[b] = t;
    }
  }
}

/**
 * Write planar int16 ranges into a `.s16` file through a sync access handle (worker-only). The file
 * is sized to `s16Bytes(frames, channels)` on construction, keeping any data already there (so a
 * resumed separation continues in the same file). Ranges may be written in any order.
 */
export class S16Writer {
  /**
   * @param {SyncHandle} syncHandle opened read-write (default mode)
   * @param {number} frames frames per channel of the whole file
   * @param {number} [channels]
   */
  constructor(syncHandle, frames, channels = 2) {
    this.handle = syncHandle;
    this.frames = frames;
    this.channels = channels;
    this.bytes = s16Bytes(frames, channels);
    this.scratch = new Int16Array(Math.min(CHUNK, Math.max(1, frames)));
    if (syncHandle.getSize() !== this.bytes) syncHandle.truncate(this.bytes);
  }

  /**
   * Write frames `[frame0, frame0 + n)` of every channel. Each sample is scaled by 1/PCM_SCALE,
   * rounded and clamped to int16 (no dither). `chans[c]` holds the range's samples from index 0.
   * @param {number} frame0
   * @param {ArrayLike<number>[]} chans one array per channel, each with at least `n` samples
   * @param {number} n
   */
  writeRange(frame0, chans, n) {
    checkInt('frame0', frame0, 0);
    checkInt('n', n, 0);
    if (frame0 + n > this.frames) throw new RangeError(`writeRange [${frame0}, ${frame0 + n}) exceeds ${this.frames} frames`);
    if (!chans || chans.length < this.channels) throw new RangeError(`writeRange needs ${this.channels} channels, got ${chans?.length}`);
    const scratch = this.scratch;
    const u8 = new Uint8Array(scratch.buffer);
    for (let c = 0; c < this.channels; c++) {
      const src = chans[c];
      if (src.length < n) throw new RangeError(`channel ${c} has ${src.length} samples, writeRange needs ${n}`);
      for (let done = 0; done < n; done += scratch.length) {
        const m = Math.min(scratch.length, n - done);
        for (let i = 0; i < m; i++) scratch[i] = quantizeS16(src[done + i]);
        if (!LITTLE_ENDIAN) swapBytes(u8.subarray(0, m * 2), 2);
        const at = (c * this.frames + frame0 + done) * 2;
        const wrote = this.handle.write(u8.subarray(0, m * 2), { at });
        if (wrote !== m * 2) throw new Error(`short write: ${wrote} of ${m * 2} bytes at ${at}`);
      }
    }
  }

  /** Persist written data (`close()` also flushes). */
  flush() {
    this.handle.flush();
  }
}

/**
 * Read frames `[from, to)` of a `.s16` file into the targets (worker-only): frame `f` of channel `c` goes to
 * `targets[c][f]`, as it is into an Int16Array and as `int16 × PCM_SCALE` into a Float32Array. Reads as many
 * channels as there are targets. Targets may be views on SharedArrayBuffers (Pcm channels).
 * @param {SyncHandle} syncHandle any mode; readers use `read-only` (§0.2)
 * @param {number} frames frames per channel of the whole file
 * @param {(Float32Array|Int16Array)[]} targets one per channel, each at least `to` long
 * @param {{ from?: number, to?: number }} [range]
 * @returns {number} frames read per channel
 */
export function readS16Into(syncHandle, frames, targets, { from = 0, to = frames } = {}) {
  checkInt('frames', frames, 0);
  checkInt('from', from, 0);
  checkInt('to', to, from);
  if (to > frames) throw new RangeError(`readS16Into: to (${to}) exceeds frames (${frames})`);
  if (!targets?.length) throw new RangeError('readS16Into: no targets');
  const need = s16Bytes(frames, targets.length);
  const size = syncHandle.getSize();
  if (size < need) throw new RangeError(`readS16Into: the file has ${size} bytes, ${targets.length} channel(s) × ${frames} frames need ${need}`);
  const n = to - from;
  const scratch = new Int16Array(Math.min(CHUNK, Math.max(1, n)));
  const u8 = new Uint8Array(scratch.buffer);
  for (let c = 0; c < targets.length; c++) {
    const t = targets[c];
    if (t.length < to) throw new RangeError(`readS16Into: target ${c} has ${t.length} samples, needs ${to}`);
    for (let done = 0; done < n; done += scratch.length) {
      const m = Math.min(scratch.length, n - done);
      const at = (c * frames + from + done) * 2;
      const got = syncHandle.read(u8.subarray(0, m * 2), { at });
      if (got !== m * 2) throw new Error(`short read: ${got} of ${m * 2} bytes at ${at}`);
      if (!LITTLE_ENDIAN) swapBytes(u8.subarray(0, m * 2), 2);
      const base = from + done;
      if (t instanceof Int16Array) t.set(scratch.subarray(0, m), base);
      else for (let i = 0; i < m; i++) t[base + i] = scratch[i] * PCM_SCALE;
    }
  }
  return n;
}

/**
 * Encode planar channels as `.s16` bytes. Int16Array planes are copied as they are; any other
 * numeric arrays (Float32Array) are quantised with `quantizeS16`. All planes must have `frames`
 * samples.
 * @param {(Int16Array|ArrayLike<number>)[]} planes
 * @param {number} [frames] defaults to the first plane's length
 * @returns {ArrayBuffer}
 */
export function encodeS16(planes, frames = planes[0]?.length ?? 0) {
  if (!planes?.length) throw new RangeError('encodeS16: no channels');
  const out = new Int16Array(frames * planes.length);
  for (let c = 0; c < planes.length; c++) {
    const p = planes[c];
    if (p.length !== frames) throw new RangeError(`encodeS16: channel ${c} has ${p.length} samples, expected ${frames}`);
    const dst = out.subarray(c * frames, (c + 1) * frames);
    if (p instanceof Int16Array) dst.set(p);
    else for (let i = 0; i < frames; i++) dst[i] = quantizeS16(p[i]);
  }
  if (!LITTLE_ENDIAN) swapBytes(new Uint8Array(out.buffer), 2);
  return out.buffer;
}

/**
 * Decode `.s16` bytes into float channels (`int16 × PCM_SCALE`).
 * @param {ArrayBuffer|Uint8Array} buf
 * @param {number} frames
 * @param {number} [channels]
 * @returns {Float32Array[]}
 */
export function decodeS16(buf, frames, channels = 2) {
  const need = s16Bytes(frames, channels);
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (u8.byteLength < need) throw new RangeError(`decodeS16: ${u8.byteLength} bytes, need ${need}`);
  const copy = u8.slice(0, need);
  if (!LITTLE_ENDIAN) swapBytes(copy, 2);
  const i16 = new Int16Array(copy.buffer);
  const out = [];
  for (let c = 0; c < channels; c++) {
    const ch = new Float32Array(frames);
    const base = c * frames;
    for (let i = 0; i < frames; i++) ch[i] = i16[base + i] * PCM_SCALE;
    out.push(ch);
  }
  return out;
}

/**
 * Appends mono float32 samples to a `.f32` file through a sync access handle (worker-only), for
 * bench takes (`mic.f32`, `back.f32`). Gaps are written as zeros with `appendZeros`.
 */
export class F32Appender {
  /**
   * @param {SyncHandle} syncHandle opened read-write (default mode)
   * @param {{ truncate?: boolean }} [opts] `truncate` (default true) starts an empty file; false
   *   continues after the last whole sample already in the file
   */
  constructor(syncHandle, { truncate = true } = {}) {
    this.handle = syncHandle;
    if (truncate) syncHandle.truncate(0);
    const size = syncHandle.getSize();
    /** Samples in the file. */
    this.frames = Math.floor(size / 4);
    if (size % 4) syncHandle.truncate(this.frames * 4);
    /** @type {Float32Array|null} */
    this.scratch = null;
  }

  /**
   * Append `samples[0 … n)`. Samples may be a view on a SharedArrayBuffer.
   * @param {Float32Array} samples
   * @param {number} [n]
   * @returns {number} samples in the file afterwards
   */
  append(samples, n = samples.length) {
    checkInt('n', n, 0);
    if (n > samples.length) throw new RangeError(`append: n (${n}) exceeds ${samples.length} samples`);
    let src = samples.subarray(0, n);
    if (!LITTLE_ENDIAN) {
      src = Float32Array.from(src);
      swapBytes(new Uint8Array(src.buffer), 4);
    }
    const bytes = new Uint8Array(src.buffer, src.byteOffset, n * 4);
    const at = this.frames * 4;
    const wrote = this.handle.write(bytes, { at });
    if (wrote !== n * 4) throw new Error(`short write: ${wrote} of ${n * 4} bytes at ${at}`);
    this.frames += n;
    return this.frames;
  }

  /**
   * Append `n` zero samples.
   * @param {number} n
   * @returns {number} samples in the file afterwards
   */
  appendZeros(n) {
    checkInt('n', n, 0);
    this.scratch ??= new Float32Array(CHUNK);
    for (let done = 0; done < n; done += this.scratch.length) this.append(this.scratch, Math.min(this.scratch.length, n - done));
    return this.frames;
  }

  /** Persist appended data (`close()` also flushes). */
  flush() {
    this.handle.flush();
  }
}

/**
 * Read samples `[from, to)` of a `.f32` file (worker-only).
 * @param {SyncHandle} syncHandle
 * @param {{ from?: number, to?: number }} [range] `to` defaults to the end of the file
 * @returns {Float32Array}
 */
export function readF32(syncHandle, { from = 0, to } = {}) {
  const total = Math.floor(syncHandle.getSize() / 4);
  const end = to ?? total;
  checkInt('from', from, 0);
  checkInt('to', end, from);
  if (end > total) throw new RangeError(`readF32: to (${end}) exceeds the ${total} samples in the file`);
  const out = new Float32Array(end - from);
  const u8 = new Uint8Array(out.buffer);
  const got = syncHandle.read(u8, { at: from * 4 });
  if (got !== u8.length) throw new Error(`short read: ${got} of ${u8.length} bytes`);
  if (!LITTLE_ENDIAN) swapBytes(u8, 4);
  return out;
}
