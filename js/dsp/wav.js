// RIFF/WAVE encoder and decoder (ARCHITECTURE.md §2.6) [RT §3: "write our own"].
// Pure module: no window, document, navigator or Web Audio at import time.
//
// encodeWav writes PCM16 (format 1) or IEEE float32 (format 3, with cbSize 0 and a `fact` chunk, as
// scipy and libsndfile do). decodeWav reads PCM 16/24-bit and float32, plain or WAVE_FORMAT_EXTENSIBLE,
// skips unknown chunks (with RIFF's even-byte padding), and clamps a bogus data size to the file.
// PCM16 scaling matches Chrome's decodeAudioData (measured in CfT 159 by F5; Chromium's int16 sample
// traits): decode v / 32767 for v ≥ 0 and v / 32768 for v < 0, so Node and browser tests read
// bit-identical samples from the same file. Encoding is the exact inverse, round(s·32767) for s ≥ 0 and
// round(s·32768) for s < 0, clamped to [−32768, 32767], so encode → decode is within 0.5 / 32767 for
// samples in [−1, 1]. PCM24 decodes as int24 / 8388608.

const FORMAT_PCM = 1;
const FORMAT_FLOAT = 3;
const FORMAT_EXTENSIBLE = 0xfffe;

/**
 * @param {DataView} v
 * @param {number} off
 * @param {string} s
 */
function writeTag(v, off, s) {
  for (let i = 0; i < 4; i++) v.setUint8(off + i, s.charCodeAt(i));
}

/**
 * @param {DataView} v
 * @param {number} off
 * @returns {string}
 */
function readTag(v, off) {
  return String.fromCharCode(v.getUint8(off), v.getUint8(off + 1), v.getUint8(off + 2), v.getUint8(off + 3));
}

/**
 * Encode channels into a WAV file.
 * @param {ArrayLike<number>[]} channels  one array per channel, all the same length
 * @param {number} sampleRate  positive integer
 * @param {{format?: 'pcm16' | 'float32'}} [opts]  default 'pcm16'
 * @returns {ArrayBuffer}
 */
export function encodeWav(channels, sampleRate, { format = 'pcm16' } = {}) {
  if (!channels || channels.length === 0) throw new RangeError('encodeWav: no channels');
  if (channels.length > 0xffff) throw new RangeError('encodeWav: too many channels');
  if (!Number.isInteger(sampleRate) || sampleRate <= 0) throw new RangeError(`encodeWav: sampleRate must be a positive integer, got ${sampleRate}`);
  if (format !== 'pcm16' && format !== 'float32') throw new RangeError(`encodeWav: format must be 'pcm16' or 'float32', got ${format}`);
  const nCh = channels.length;
  const frames = channels[0].length;
  for (const ch of channels) if (ch.length !== frames) throw new RangeError('encodeWav: channel lengths differ');

  const isFloat = format === 'float32';
  const bytesPer = isFloat ? 4 : 2;
  const blockAlign = nCh * bytesPer;
  const dataBytes = frames * blockAlign;
  const fmtBytes = isFloat ? 18 : 16;
  const factBytes = isFloat ? 12 : 0;
  const headerBytes = 12 + 8 + fmtBytes + factBytes + 8;
  const total = headerBytes + dataBytes + (dataBytes & 1);
  if (total - 8 > 0xffffffff) throw new RangeError('encodeWav: file would exceed the 4 GiB RIFF limit');

  const buf = new ArrayBuffer(total);
  const v = new DataView(buf);
  let o = 0;
  writeTag(v, o, 'RIFF');
  v.setUint32(o + 4, total - 8, true);
  writeTag(v, o + 8, 'WAVE');
  o += 12;
  writeTag(v, o, 'fmt ');
  v.setUint32(o + 4, fmtBytes, true);
  v.setUint16(o + 8, isFloat ? FORMAT_FLOAT : FORMAT_PCM, true);
  v.setUint16(o + 10, nCh, true);
  v.setUint32(o + 12, sampleRate, true);
  v.setUint32(o + 16, sampleRate * blockAlign, true);
  v.setUint16(o + 20, blockAlign, true);
  v.setUint16(o + 22, bytesPer * 8, true);
  if (isFloat) v.setUint16(o + 24, 0, true); // cbSize
  o += 8 + fmtBytes;
  if (isFloat) {
    writeTag(v, o, 'fact');
    v.setUint32(o + 4, 4, true);
    v.setUint32(o + 8, frames, true);
    o += 12;
  }
  writeTag(v, o, 'data');
  v.setUint32(o + 4, dataBytes, true);
  o += 8;

  if (isFloat) {
    for (let i = 0; i < frames; i++) {
      for (let c = 0; c < nCh; c++) {
        v.setFloat32(o, channels[c][i], true);
        o += 4;
      }
    }
  } else {
    for (let i = 0; i < frames; i++) {
      for (let c = 0; c < nCh; c++) {
        const x = channels[c][i];
        let s = Math.round(x >= 0 ? x * 32767 : x * 32768);
        if (s > 32767) s = 32767;
        else if (s < -32768) s = -32768;
        else if (s !== s) s = 0; // NaN
        v.setInt16(o, s, true);
        o += 2;
      }
    }
  }
  return buf;
}

/**
 * Decode a WAV file (PCM 16/24-bit or IEEE float32; plain or extensible format).
 * @param {ArrayBuffer | ArrayBufferView} input  e.g. an ArrayBuffer from fetch or a Node Buffer
 * @returns {{sampleRate: number, channels: Float32Array[]}}
 */
export function decodeWav(input) {
  const v = ArrayBuffer.isView(input)
    ? new DataView(input.buffer, input.byteOffset, input.byteLength)
    : new DataView(input);
  const len = v.byteLength;
  if (len < 12 || readTag(v, 0) !== 'RIFF' || readTag(v, 8) !== 'WAVE') throw new Error('decodeWav: not a RIFF/WAVE file');

  /** @type {{format: number, nCh: number, sampleRate: number, blockAlign: number, bits: number} | null} */
  let fmt = null;
  let dataOff = -1;
  let dataLen = 0;
  let o = 12;
  while (o + 8 <= len) {
    const tag = readTag(v, o);
    const size = v.getUint32(o + 4, true);
    const body = o + 8;
    if (tag === 'fmt ') {
      if (size < 16 || body + 16 > len) throw new Error('decodeWav: truncated fmt chunk');
      let format = v.getUint16(body, true);
      const bits = v.getUint16(body + 14, true);
      if (format === FORMAT_EXTENSIBLE) {
        if (size < 40 || body + 26 > len) throw new Error('decodeWav: truncated WAVE_FORMAT_EXTENSIBLE fmt chunk');
        format = v.getUint16(body + 24, true); // first two bytes of the SubFormat GUID
      }
      fmt = {
        format,
        nCh: v.getUint16(body + 2, true),
        sampleRate: v.getUint32(body + 4, true),
        blockAlign: v.getUint16(body + 12, true),
        bits,
      };
    } else if (tag === 'data') {
      dataOff = body;
      dataLen = Math.min(size, len - body);
      break;
    }
    o = body + size + (size & 1);
  }
  if (!fmt) throw new Error('decodeWav: no fmt chunk');
  if (dataOff < 0) throw new Error('decodeWav: no data chunk');
  const { format, nCh, sampleRate, bits } = fmt;
  if (nCh < 1) throw new Error('decodeWav: zero channels');
  let bytesPer;
  if (format === FORMAT_PCM && bits === 16) bytesPer = 2;
  else if (format === FORMAT_PCM && bits === 24) bytesPer = 3;
  else if (format === FORMAT_FLOAT && bits === 32) bytesPer = 4;
  else throw new Error(`decodeWav: unsupported encoding (format ${format}, ${bits} bits); only PCM16, PCM24 and float32`);
  const blockAlign = nCh * bytesPer;
  if (fmt.blockAlign !== blockAlign) throw new Error(`decodeWav: block align ${fmt.blockAlign} ≠ ${blockAlign}`);

  const frames = Math.floor(dataLen / blockAlign);
  const channels = [];
  for (let c = 0; c < nCh; c++) channels.push(new Float32Array(frames));
  let p = dataOff;
  if (bytesPer === 2) {
    for (let i = 0; i < frames; i++) {
      for (let c = 0; c < nCh; c++) {
        const s = v.getInt16(p, true);
        channels[c][i] = s >= 0 ? s / 32767 : s / 32768;
        p += 2;
      }
    }
  } else if (bytesPer === 3) {
    for (let i = 0; i < frames; i++) {
      for (let c = 0; c < nCh; c++) {
        const u = v.getUint8(p) | (v.getUint8(p + 1) << 8) | (v.getUint8(p + 2) << 16);
        channels[c][i] = ((u << 8) >> 8) / 8388608;
        p += 3;
      }
    }
  } else {
    for (let i = 0; i < frames; i++) {
      for (let c = 0; c < nCh; c++) {
        channels[c][i] = v.getFloat32(p, true);
        p += 4;
      }
    }
  }
  return { sampleRate, channels };
}
