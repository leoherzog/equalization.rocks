// Decoding an imported song into the quantised mix (ARCHITECTURE.md §2.9, §5.1 stage 2, §4.3).
//
// decodeFile(): `new OfflineAudioContext(2, 1, 44100).decodeAudioData(bytes)` decodes and resamples to
// 44.1 kHz [SEP §3 step 0]; mono is duplicated; more than two channels are down-mixed by rendering
// through an OfflineAudioContext with a `channelCount: 2, channelInterpretation: 'speakers'` node.
// Every sample is quantised to the `.s16` grid while it is copied into SharedArrayBuffers, and the
// int16 planes are returned as well, so `mix.s16` and the in-memory mix are the same numbers (a resumed
// separation reads exactly what a fresh one read). A phone or tablet gets the int16 planes only.
//
// A song that is too long is refused before the decode, which needs about 75 MB of memory for a minute: by the length
// that a WAV or AIFF header states, or on a phone or tablet by what the browser says when that is above twice the limit.
//
// Web Audio exists only on the main thread, so decodeFile() runs there. The other exports are pure and
// import nothing from the browser at module scope.

import { getDevice } from '../../shared/device.js';
import { MAX_SONG_SECONDS, PCM_SCALE, SAMPLE_RATE } from '../contracts/constants.js';
import { createPcm, pcmViews } from '../contracts/sab-layouts.js';
import { encodeS16, quantizeS16, s16Bytes } from '../storage/pcm-file.js';

/** @typedef {import('../contracts/types.js').Pcm} Pcm */

/** File extensions accepted besides `audio/*` MIME types (the `#song-file` accept list, plus AIFF). */
export const AUDIO_EXTENSIONS = Object.freeze(['mp3', 'm4a', 'aac', 'wav', 'flac', 'ogg', 'oga', 'opus', 'aif', 'aiff', 'qta']);

/** How long the browser may take to estimate the length of a file. */
const METADATA_TIMEOUT_MS = 5000;

/** Seconds as in "12:40". @param {number} s */
const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/** The song is longer than MAX_SONG_SECONDS. */
export class SongTooLongError extends Error {
  /** @param {number} seconds @param {string} [fileName] */
  constructor(seconds, fileName = '') {
    super(`${fileName ? `“${fileName}” is` : 'This song is'} ${clock(seconds)} long; songs can be up to ${clock(MAX_SONG_SECONDS)}.`);
    this.name = 'SongTooLongError';
    this.seconds = seconds;
  }
}

/** The browser could not decode the file as audio (or it holds no samples). */
export class DecodeError extends Error {
  /** @param {string} message @param {unknown} [cause] */
  constructor(message, cause) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'DecodeError';
  }
}

/**
 * Lower-case extension of a file name ('' when there is none).
 * @param {string} name
 */
export function extensionOf(name) {
  const m = /\.([^./\\]+)$/.exec(String(name ?? ''));
  return m ? m[1].toLowerCase() : '';
}

/**
 * Whether a picked or dropped file looks like audio: an `audio/*` MIME type, or (when the browser
 * reports no or a generic type) one of AUDIO_EXTENSIONS. Decoding is the final judge.
 * @param {{ name?: string, type?: string }} file
 * @returns {boolean}
 */
export function isAudioFile(file) {
  const type = String(file?.type ?? '').toLowerCase();
  if (type.startsWith('audio/')) return true;
  const ext = extensionOf(file?.name ?? '');
  if (!AUDIO_EXTENSIONS.includes(ext)) return false;
  // Some systems label .ogg/.opus/.m4a as video or application types; text types never pass.
  return !type.startsWith('text/') && !type.startsWith('image/');
}

// ---------------------------------------------------------------------------------------------
// Source format sniffing. decodeAudioData resamples to the context rate and hides the file's own
// rate, so the manifest's `source.sampleRate` comes from the container header. `seconds` is the length that the
// header states.
// ---------------------------------------------------------------------------------------------

const MP3_RATES = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
const ADTS_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

/** @param {Uint8Array} b @param {number} at @param {string} s */
function hasAscii(b, at, s) {
  if (at < 0 || at + s.length > b.length) return false;
  for (let i = 0; i < s.length; i++) if (b[at + i] !== s.charCodeAt(i)) return false;
  return true;
}

/** IEEE 754 80-bit extended (AIFF COMM sample rate), big-endian. @param {DataView} v @param {number} at */
function readExtended(v, at) {
  const se = v.getUint16(at);
  const hi = v.getUint32(at + 2);
  const lo = v.getUint32(at + 6);
  const exp = (se & 0x7fff) - 16383 - 63;
  const mant = hi * 2 ** 32 + lo;
  const x = mant * 2 ** exp;
  return se & 0x8000 ? -x : x;
}

/** @param {Uint8Array} b @param {DataView} v @param {number} fileSize */
function sniffRiff(b, v, fileSize) {
  /** @type {Sniffed} */
  const out = { container: 'wav', sampleRate: null, channels: null };
  let byteRate = 0;
  let at = 12;
  while (at + 8 <= b.length) {
    const size = v.getUint32(at + 4, true);
    if (hasAscii(b, at, 'fmt ') && at + 20 <= b.length) {
      out.channels = v.getUint16(at + 10, true);
      out.sampleRate = v.getUint32(at + 12, true);
      byteRate = v.getUint32(at + 16, true);
    }
    if (hasAscii(b, at, 'data')) {
      // A program that writes into a pipe does not know the size and states a very large one, as RF64 does on purpose.
      if (byteRate) out.seconds = Math.min(size, fileSize - at - 8) / byteRate;
      return out;
    }
    at += 8 + size + (size & 1);
  }
  return out;
}

/** @param {Uint8Array} b @param {DataView} v */
function sniffAiff(b, v) {
  let at = 12;
  while (at + 8 <= b.length) {
    const size = v.getUint32(at + 4);
    if (hasAscii(b, at, 'COMM') && at + 26 <= b.length) {
      const sampleRate = Math.round(readExtended(v, at + 16));
      return { container: 'aiff', channels: v.getUint16(at + 8), sampleRate, seconds: v.getUint32(at + 10) / sampleRate };
    }
    at += 8 + size + (size & 1);
  }
  return { container: 'aiff', sampleRate: null, channels: null };
}

/** @param {Uint8Array} b */
function sniffFlac(b) {
  // 'fLaC', then the STREAMINFO block header (4 bytes); sample rate is 20 bits at byte 18.
  if (b.length < 22 || (b[4] & 0x7f) !== 0) return { container: 'flac', sampleRate: null, channels: null };
  return {
    container: 'flac',
    sampleRate: (b[18] << 12) | (b[19] << 4) | (b[20] >> 4),
    channels: ((b[20] >> 1) & 7) + 1,
  };
}

/** @param {Uint8Array} b @param {DataView} v */
function sniffOgg(b, v) {
  if (b.length < 28) return { container: 'ogg', sampleRate: null, channels: null };
  const payload = 27 + b[26];
  if (hasAscii(b, payload, 'OpusHead') && payload + 10 <= b.length) {
    return { container: 'ogg', sampleRate: 48000, channels: b[payload + 9] }; // Opus always decodes at 48 kHz
  }
  if (b[payload] === 1 && hasAscii(b, payload + 1, 'vorbis') && payload + 16 <= b.length) {
    return { container: 'ogg', channels: b[payload + 11], sampleRate: v.getUint32(payload + 12, true) };
  }
  return { container: 'ogg', sampleRate: null, channels: null };
}

/**
 * Walk MP4 boxes for the first sound track's `mdhd` timescale (= its sample rate), its length there and `mp4a` channels.
 * @param {Uint8Array} b @param {DataView} v
 */
function sniffMp4(b, v) {
  /** @type {Sniffed} */
  const out = { container: 'mp4', sampleRate: null, channels: null };
  const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl']);
  /** @param {number} from @param {number} to @param {{ sound: boolean, rate: number|null, ch: number|null, seconds?: number }} track */
  const walk = (from, to, track) => {
    let at = from;
    while (at + 8 <= to) {
      let size = v.getUint32(at);
      let head = 8;
      if (size === 1 && at + 16 <= to) {
        size = v.getUint32(at + 8) * 2 ** 32 + v.getUint32(at + 12);
        head = 16;
      } else if (size === 0) size = to - at;
      if (size < head) return;
      const type = String.fromCharCode(b[at + 4], b[at + 5], b[at + 6], b[at + 7]);
      const end = Math.min(to, at + size);
      const p = at + head;
      if (type === 'trak') {
        const t = { sound: false, rate: null, ch: null, seconds: undefined };
        walk(p, end, t);
        if (t.sound && out.sampleRate === null) {
          out.sampleRate = t.rate;
          out.channels = t.ch;
          out.seconds = t.seconds;
        }
      } else if (CONTAINERS.has(type)) walk(p, end, track);
      else if (type === 'hdlr' && p + 12 <= end) track.sound = hasAscii(b, p + 8, 'soun');
      else if (type === 'mdhd' && p + 24 <= end) {
        const v1 = b[p] === 1;
        track.rate = v.getUint32(p + (v1 ? 20 : 12));
        const length = v1 ? Number(v.getBigUint64(p + 24)) : v.getUint32(p + 16);
        if (length < 0xffffffff) track.seconds = length / track.rate; // all ones: unknown
      }
      else if (type === 'stsd' && p + 16 <= end) walk(p + 8, end, track);
      else if ((type === 'mp4a' || type === 'alac' || type === 'Opus' || type === 'fLaC') && p + 18 <= end) track.ch = v.getUint16(p + 16);
      at += size;
    }
  };
  walk(0, b.length, { sound: false, rate: null, ch: null });
  return out;
}

/** Where the frames of an MP3 or AAC file begin: after its ID3 tag. @param {Uint8Array} b */
function framesAt(b) {
  if (!hasAscii(b, 0, 'ID3') || b.length < 10) return 0;
  const size = ((b[6] & 0x7f) << 21) | ((b[7] & 0x7f) << 14) | ((b[8] & 0x7f) << 7) | (b[9] & 0x7f);
  return 10 + size + (b[5] & 0x10 ? 10 : 0);
}

/** @param {Uint8Array} b */
function sniffMpegAudio(b) {
  const at = framesAt(b);
  const end = Math.min(b.length - 4, at + 64 * 1024);
  for (let i = at; i < end; i++) {
    if (b[i] !== 0xff) continue;
    const b1 = b[i + 1];
    const b2 = b[i + 2];
    if ((b1 & 0xf6) === 0xf0) { // ADTS AAC: 12-bit sync, layer 00
      const sr = ADTS_RATES[(b2 >> 2) & 0xf];
      if (sr) return { container: 'adts', sampleRate: sr, channels: ((b2 & 1) << 2) | (b[i + 3] >> 6) || null };
    }
    if ((b1 & 0xe0) !== 0xe0) continue;
    const version = (b1 >> 3) & 3;
    const layer = (b1 >> 1) & 3;
    const rateIdx = (b2 >> 2) & 3;
    const brIdx = b2 >> 4;
    if (version === 1 || layer === 0 || rateIdx === 3 || brIdx === 15) continue;
    return { container: 'mp3', sampleRate: MP3_RATES[version][rateIdx], channels: (b[i + 3] >> 6) === 3 ? 1 : 2 };
  }
  return { container: null, sampleRate: null, channels: null };
}

/** @typedef {{ container: string|null, sampleRate: number|null, channels: number|null, seconds?: number }} Sniffed */

/**
 * The container and native sample rate/channels from a file's first bytes (WAV/RF64, AIFF, FLAC,
 * Ogg Opus/Vorbis, MP4/M4A, ADTS AAC, MP3). Unknown values are null. `seconds`: WAV, AIFF and MP4 only. Pure.
 * @param {ArrayBuffer|Uint8Array} bytes
 * @param {number} [fileSize] when `bytes` is only the start of the file
 * @returns {Sniffed}
 */
export function sniffSource(bytes, fileSize = bytes.byteLength) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  try {
    if ((hasAscii(b, 0, 'RIFF') || hasAscii(b, 0, 'RF64')) && hasAscii(b, 8, 'WAVE')) return sniffRiff(b, v, fileSize);
    if (hasAscii(b, 0, 'FORM') && (hasAscii(b, 8, 'AIFF') || hasAscii(b, 8, 'AIFC'))) return sniffAiff(b, v);
    if (hasAscii(b, 0, 'fLaC')) return sniffFlac(b);
    if (hasAscii(b, 0, 'OggS')) return sniffOgg(b, v);
    if (hasAscii(b, 4, 'ftyp')) return sniffMp4(b, v);
    return sniffMpegAudio(b);
  } catch {
    return { container: null, sampleRate: null, channels: null };
  }
}

// ---------------------------------------------------------------------------------------------
// Quantisation
// ---------------------------------------------------------------------------------------------

/**
 * Quantise `src` to the `.s16` grid (§2.9: `round(clamp(s / PCM_SCALE, −32768, 32767))`), writing the
 * int16 values into `plane` and `int16 × PCM_SCALE` into `dst`. Returns the number of samples that
 * clipped. Pure.
 * @param {Float32Array} src
 * @param {Float32Array|null} dst may be a view on a SharedArrayBuffer
 * @param {Int16Array} plane
 * @returns {number}
 */
export function quantizeInto(src, dst, plane) {
  const n = src.length;
  let clipped = 0;
  for (let i = 0; i < n; i++) {
    const q = quantizeS16(src[i]);
    if (q === 32767 || q === -32768) clipped++;
    plane[i] = q;
    if (dst) dst[i] = q * PCM_SCALE;
  }
  return clipped;
}

/**
 * A Pcm (SharedArrayBuffers) from the bytes of a `.s16` file (planar little-endian int16, §4.3), with
 * the same `int16 × PCM_SCALE` values the workers read. Pure.
 * @param {ArrayBuffer} buf
 * @param {number} frames
 * @param {number} [channels]
 * @returns {Pcm}
 */
export function pcmFromS16(buf, frames, channels = 2) {
  const need = s16Bytes(frames, channels);
  if (buf.byteLength < need) throw new RangeError(`the mix file has ${buf.byteLength} bytes; ${frames} frames need ${need}`);
  const pcm = createPcm(frames, channels, SAMPLE_RATE);
  const views = pcmViews(pcm);
  const all = new Int16Array(buf, 0, frames * channels);
  if (!LITTLE_ENDIAN) {
    const dv = new DataView(buf);
    for (let c = 0; c < channels; c++) for (let i = 0; i < frames; i++) views[c][i] = dv.getInt16(2 * (c * frames + i), true) * PCM_SCALE;
    return pcm;
  }
  for (let c = 0; c < channels; c++) {
    const src = all.subarray(c * frames, (c + 1) * frames);
    const dst = views[c];
    for (let i = 0; i < frames; i++) dst[i] = src[i] * PCM_SCALE;
  }
  return pcm;
}

// ---------------------------------------------------------------------------------------------
// decodeFile (main thread)
// ---------------------------------------------------------------------------------------------

/**
 * Down-mix an AudioBuffer with more than two channels to stereo with the Web Audio speaker rules.
 * @param {AudioBuffer} buf
 * @returns {Promise<AudioBuffer>}
 */
async function downmixToStereo(buf) {
  const off = new OfflineAudioContext({ numberOfChannels: 2, length: buf.length, sampleRate: buf.sampleRate });
  const src = new AudioBufferSourceNode(off, { buffer: buf });
  const mix = new GainNode(off, { channelCount: 2, channelCountMode: 'explicit', channelInterpretation: 'speakers' });
  src.connect(mix).connect(off.destination);
  src.start();
  return off.startRendering();
}

/**
 * Whether the browser can know the length of a file. For an MP3 or AAC file without a tag about it the browser guesses from
 * the bit rate of the first frame, which gives several times too much when a variable bit rate begins in silence.
 * @param {Blob} file @param {Uint8Array} head its first bytes @param {string|null} container
 */
async function statesLength(file, head, container) {
  if (container !== 'mp3' && container !== 'adts' && !hasAscii(head, 0, 'ID3')) return true;
  const at = framesAt(head);
  return /Xing|Info|VBRI/.test(new TextDecoder('latin1').decode(await file.slice(at, at + 2048).arrayBuffer()));
}

/** An <audio> element's estimate of a file's length, or null when it cannot read the format or does not say in time. @param {Blob} file */
function mediaSeconds(file) {
  if (typeof Audio === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    const audio = new Audio();
    const url = URL.createObjectURL(file);
    const finish = (/** @type {number|null} */ seconds) => {
      clearTimeout(timer);
      audio.onloadedmetadata = audio.onerror = null;
      audio.removeAttribute('src'); // releases the element's decoder
      audio.load();
      URL.revokeObjectURL(url);
      resolve(seconds);
    };
    const timer = setTimeout(() => finish(null), METADATA_TIMEOUT_MS);
    audio.onloadedmetadata = () => finish(Number.isFinite(audio.duration) ? audio.duration : null);
    audio.onerror = () => finish(null);
    audio.preload = 'metadata';
    audio.src = url;
  });
}

/**
 * Refuse a song that is too long before it is read as a whole. The exact check comes after the decode, and a desktop has
 * the memory to wait for it.
 * @param {Blob & { name?: string }} file
 * @param {(file: Blob) => Promise<number|null>} [estimate]
 * @returns {Promise<number|null>} the length in seconds as far as it can be told
 */
export async function checkLength(file, estimate = mediaSeconds) {
  const head = new Uint8Array(await file.slice(0, 1 << 16).arrayBuffer());
  const { container, seconds } = sniffSource(head, file.size);
  const exact = (container === 'wav' || container === 'aiff') && seconds !== undefined;
  if (!exact && (getDevice().tier === 'desktop' || !(await statesLength(file, head, container)))) return null;
  const length = exact ? seconds : await estimate(file);
  if (length !== null && length > (exact ? 1 : 2) * MAX_SONG_SECONDS) throw new SongTooLongError(length, file.name);
  return length;
}

/** @param {string} name @param {any} e @param {string|null} container what decodeAudioData threw for the file */
function decodeError(name, e, container) {
  if (e?.name === 'EncodingError' && getDevice().ios && (container === 'mp4' || container === 'adts')) {
    return new DecodeError('This iPhone or iPad could not read the file. Update iOS, or choose an MP3 or WAV file.', e);
  }
  return new DecodeError(`“${name}” could not be decoded as audio${e?.name === 'EncodingError' ? '' : ` (${e?.name ?? 'error'})`}.`, e);
}

/**
 * Decode a song file into the quantised 44.1 kHz stereo mix (main thread only, §2.9).
 *
 * Returns the Pcm (planar float32 SharedArrayBuffers), the int16 planes, and `s16`: one ArrayBuffer
 * holding both planes back to back, which is exactly the content of `mix.s16` (§4.3). `bytes` lets the
 * caller pass the file content it has already read (for hashing) in an array that this function empties: the file must
 * not stay in memory beside the decoded song.
 * @param {Blob & { name?: string }} file
 * @param {{ bytes?: ArrayBuffer[], float?: boolean, signal?: AbortSignal }} [opts] float: false leaves out `pcm`
 * @returns {Promise<{ pcm: Pcm|null, planes: Int16Array[], s16: ArrayBuffer, frames: number, durationS: number,
 *   sourceRate: number, sourceChannels: number, container: string|null, clipped: number, ms: number }>}
 */
export async function decodeFile(file, { bytes = [], float = true, signal } = {}) {
  const t0 = performance.now();
  signal?.throwIfAborted();
  if (!bytes.length) bytes.push(await file.arrayBuffer());
  signal?.throwIfAborted();
  const name = file.name ?? 'This file';
  const sniff = sniffSource(bytes[0]); // synchronous, before decodeAudioData detaches the bytes
  let buf;
  try {
    const decoding = new OfflineAudioContext(2, 1, SAMPLE_RATE).decodeAudioData(bytes[0]);
    bytes.length = 0; // WebKit works on a copy and detaches nothing
    buf = await decoding;
  } catch (e) {
    throw decodeError(name, e, sniff.container);
  }
  signal?.throwIfAborted();
  if (!buf.length) throw new DecodeError(`“${name}” holds no audio.`);
  const durationS = buf.length / SAMPLE_RATE;
  if (sniff.container === 'mp4' && getDevice().webkit && durationS < (sniff.seconds ?? 0) - 1) {
    throw new DecodeError('Safari read only part of this file. Convert it to WAV or FLAC first.');
  }
  if (durationS > MAX_SONG_SECONDS) throw new SongTooLongError(durationS, file.name);
  const sourceChannels = buf.numberOfChannels;
  if (sourceChannels > 2) {
    buf = await downmixToStereo(buf);
    signal?.throwIfAborted();
  }
  const frames = buf.length;
  const pcm = float ? createPcm(frames, 2, SAMPLE_RATE) : null;
  const views = pcm && pcmViews(pcm);
  const s16 = new Int16Array(2 * frames);
  const planes = [s16.subarray(0, frames), s16.subarray(frames)];
  let clipped = 0;
  for (let c = 0; c < 2; c++) {
    // getChannelData reads (never copyFromChannel into a shared view, §0.2); mono is duplicated.
    const src = buf.getChannelData(Math.min(c, buf.numberOfChannels - 1));
    clipped += quantizeInto(src, views && views[c], planes[c]);
  }
  if (clipped) console.warn(`decode: ${clipped} samples clipped at the .s16 headroom (+6 dBFS)`);
  return {
    pcm,
    planes,
    s16: LITTLE_ENDIAN ? s16.buffer : encodeS16(planes, frames), // .s16 is little-endian
    frames,
    durationS,
    sourceRate: sniff.sampleRate ?? SAMPLE_RATE,
    sourceChannels,
    container: sniff.container,
    clipped,
    ms: performance.now() - t0,
  };
}
