// Real-song suite (fix round 4, T5): block readers for long stereo files, so a five-minute song's ten or so
// stereo stems never have to be in memory at once.
//
// - WAV: PCM16 or IEEE float32, interleaved (the layout of tools/make-test-song.py: mix.wav PCM16, stems
//   float32). PCM16 is scaled by 1/32768, as Chrome's decodeAudioData does when the app imports a file.
// - `.s16`: the app's stem files (ARCHITECTURE.md §4.3): planar int16, all of channel 0 then all of channel 1,
//   scaled by PCM_SCALE.

import fs from 'node:fs';
import { PCM_SCALE } from '../../js/contracts/constants.js';

/**
 * @typedef {{ frames: number, channels: number, sampleRate: number,
 *   read: (start: number, count: number) => Float32Array[], close: () => void }} BlockSource
 */

/**
 * Parse a RIFF/WAVE header.
 * @param {number} fd
 * @returns {{ format: number, channels: number, sampleRate: number, bits: number, dataOffset: number, frames: number }}
 */
function wavHeader(fd) {
  const size = fs.fstatSync(fd).size;
  const head = Buffer.alloc(12);
  fs.readSync(fd, head, 0, 12, 0);
  if (head.toString('latin1', 0, 4) !== 'RIFF' || head.toString('latin1', 8, 12) !== 'WAVE') throw new Error('not a RIFF/WAVE file');
  let pos = 12;
  /** @type {{ format: number, channels: number, sampleRate: number, bits: number }|null} */
  let fmt = null;
  const h = Buffer.alloc(8);
  while (pos + 8 <= size) {
    fs.readSync(fd, h, 0, 8, pos);
    const id = h.toString('latin1', 0, 4);
    const len = h.readUInt32LE(4);
    if (id === 'fmt ') {
      const b = Buffer.alloc(Math.min(len, 40));
      fs.readSync(fd, b, 0, b.length, pos + 8);
      let format = b.readUInt16LE(0);
      if (format === 0xfffe && b.length >= 26) format = b.readUInt16LE(24);
      fmt = { format, channels: b.readUInt16LE(2), sampleRate: b.readUInt32LE(4), bits: b.readUInt16LE(14) };
    } else if (id === 'data') {
      if (!fmt) throw new Error('data chunk before fmt chunk');
      const bytes = Math.min(len, size - pos - 8);
      return { ...fmt, dataOffset: pos + 8, frames: Math.floor(bytes / (fmt.channels * (fmt.bits / 8))) };
    }
    pos += 8 + len + (len & 1);
  }
  throw new Error('no data chunk');
}

/**
 * A block reader over a WAV file.
 * @param {string} file
 * @returns {BlockSource}
 */
export function openWav(file) {
  const fd = fs.openSync(file, 'r');
  const hd = wavHeader(fd);
  const isFloat = hd.format === 3 && hd.bits === 32;
  const isPcm16 = hd.format === 1 && hd.bits === 16;
  if (!isFloat && !isPcm16) {
    fs.closeSync(fd);
    throw new Error(`${file}: only PCM16 and float32 WAV are supported (format ${hd.format}, ${hd.bits} bits)`);
  }
  const bps = hd.bits / 8;
  const block = hd.channels * bps;
  return {
    frames: hd.frames,
    channels: hd.channels,
    sampleRate: hd.sampleRate,
    read(start, count) {
      const n = Math.max(0, Math.min(count, hd.frames - start));
      const u8 = new Uint8Array(new ArrayBuffer(n * block));
      if (n > 0) fs.readSync(fd, u8, 0, u8.length, hd.dataOffset + start * block);
      const nc = hd.channels;
      const out = Array.from({ length: nc }, () => new Float32Array(count));
      // little-endian views (every Mac and PC this runs on)
      const v = isFloat ? new Float32Array(u8.buffer, 0, n * nc) : new Int16Array(u8.buffer, 0, n * nc);
      const s = isFloat ? 1 : 1 / 32768;
      for (let c = 0; c < nc; c++) {
        const ch = out[c];
        for (let i = 0, j = c; i < n; i++, j += nc) ch[i] = v[j] * s;
      }
      return out;
    },
    close() { fs.closeSync(fd); },
  };
}

/**
 * A block reader over an app `.s16` stem (planar int16).
 * @param {string} file
 * @param {number} [channels]
 * @returns {BlockSource}
 */
export function openS16(file, channels = 2) {
  const fd = fs.openSync(file, 'r');
  const size = fs.fstatSync(fd).size;
  if (size % (2 * channels) !== 0) {
    fs.closeSync(fd);
    throw new Error(`${file}: ${size} bytes is not a whole number of ${channels}-channel int16 frames`);
  }
  const frames = size / (2 * channels);
  return {
    frames,
    channels,
    sampleRate: 44100,
    read(start, count) {
      const n = Math.max(0, Math.min(count, frames - start));
      const out = Array.from({ length: channels }, () => new Float32Array(count));
      const u8 = new Uint8Array(new ArrayBuffer(n * 2));
      const v = new Int16Array(u8.buffer);
      for (let c = 0; c < channels; c++) {
        if (n > 0) fs.readSync(fd, u8, 0, n * 2, (c * frames + start) * 2);
        const ch = out[c];
        for (let i = 0; i < n; i++) ch[i] = v[i] * PCM_SCALE;
      }
      return out;
    },
    close() { fs.closeSync(fd); },
  };
}

/**
 * A source that is the sum of other sources (all of the same length and channel count).
 * @param {BlockSource[]} parts
 * @returns {BlockSource}
 */
export function sumSource(parts) {
  if (!parts.length) throw new Error('sumSource: no parts');
  const { frames, channels, sampleRate } = parts[0];
  return {
    frames,
    channels,
    sampleRate,
    read(start, count) {
      const out = Array.from({ length: channels }, () => new Float32Array(count));
      for (const p of parts) {
        const b = p.read(start, count);
        for (let c = 0; c < channels; c++) for (let i = 0; i < count; i++) out[c][i] += b[c][i];
      }
      return out;
    },
    close() { /* the parts are closed by their owner */ },
  };
}
