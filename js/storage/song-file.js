// A finished song as one file (ARCHITECTURE.md §15.13): a ZIP whose entries are stored, never compressed.
//
//   song.json                {format, manifest, analysis, files: [{name, bytes, crc32}]}, always first
//   stems/<stem>.wav         16-bit stereo; the numbers are those of the `.s16` file, so all stems play 6 dB quieter
//   mix.s16.bin              `mix.s16` as it is
//   beat-logits.f32.bin      `beat-logits.f32` as it is, for the grid tools; a song without it is a song all the same
//   references/<name>.bin    the follower references
//
// Writer and reader know the names from the manifest (`songParts`). A file from elsewhere can be anything: no name in it
// becomes a path, and what does not match in every point is refused with one sentence (SongFileError).
// Pure module: works on Blobs and on a FileSystemSyncAccessHandle; workers/song-file-worker.js has the paths.

import { ANALYSIS_VERSION, MANIFEST_SCHEMA, SAMPLE_RATE } from '../contracts/constants.js';
import { validateAnalysis, validateManifest } from '../contracts/schema.js';
import { stemsForModel } from '../contracts/stems.js';
import { encodeWav } from '../dsp/wav.js';
import { frameParams } from '../follow/features.js';
import { decodeRef } from '../follow/reference.js';
import { onDisk } from './opfs.js';
import { s16Bytes } from './pcm-file.js';
import { analysisProblems } from './song-store.js';

/** @typedef {import('../contracts/types.js').SongManifest} SongManifest */
/** @typedef {import('../contracts/types.js').Analysis} Analysis */
/** @typedef {import('./opfs.js').SyncHandle} SyncHandle */
/** @typedef {{ signal?: AbortSignal, onBytes?: (bytes: number) => void }} CopyOptions */
/** @typedef {{ name: string, file: string, bytes: number, crc: number, at: number }} Part  an entry of the ZIP; file = the song's file, relative to its folder; at = where its bytes begin */

const FORMAT = 1;
const JSON_NAME = 'song.json';
/** Bytes per read and write. A multiple of a stereo frame. */
const BLOCK = 1 << 20;
/** song.json and the references are read whole, so a larger one is refused. Those of the longest song stay below it. */
const MAX_WHOLE = 1 << 25;
/** The end of what a ZIP without Zip64 can address. */
const MAX_FILE = 0xffffffff;

const NO_SONG = 'This ZIP is not a Session Musician song. The Mixer opens track ZIPs.';
const PACKED_AGAIN = 'This song was unpacked and packed again, so it cannot be opened: use the file as it was saved.';
const DAMAGED = 'This file is incomplete, or it was changed after it was saved.';
const OTHER_VERSION = 'This file comes from another version of Session Musician.';
const INCOMPLETE = 'This song cannot be saved because a part of it is missing: play it once, then try again.';
const CHANGED = 'This song was changed or deleted while it was being saved.';
const TOO_LARGE = 'This song is too large for one file.';

/** What is wrong with a file or a song, as a sentence for the user. */
export class SongFileError extends Error {
  /** @param {string} message @param {unknown} [cause] */
  constructor(message, cause) {
    super(message, { cause });
    this.name = 'SongFileError';
  }
}

// ---- the parts of a song ------------------------------------------------------------------------------------

/**
 * What the file of a song holds beside song.json, in this order. Null when the manifest is not that of a finished song, with
 * its stems and chords, or the analysis is not its own; paths that differ from those of js/storage/song-store.js count as such.
 * @param {any} manifest @param {any} analysis
 * @returns {{ name: string, file: string, bytes: number|null, optional?: true }[]|null} bytes: null for a reference, whose
 *  header tells
 */
export function songParts(manifest, analysis) {
  if (validateManifest(manifest).length || validateAnalysis(analysis).length || analysis.songId !== manifest.songId) return null;
  const { separation, frames, mix, followerRefs } = /** @type {SongManifest} */ (manifest);
  if (separation.status !== 'done' || manifest.analysis.status !== 'done' || mix.file !== 'mix.s16') return null;
  const { modelId, stems } = /** @type {any} */ (separation);
  const names = stemsForModel(modelId);
  const file = (/** @type {string} */ stem) => `stems/${modelId}/${stem}.s16`;
  if (stems.length !== names.length || !names.every((n) => stems.some((/** @type {any} */ s) => s.name === n && s.file === file(n)))) return null;

  const bytes = s16Bytes(frames);
  const parts = [
    ...names.map((stem) => ({ name: `stems/${stem}.wav`, file: file(stem), bytes: WAV_HEADER + bytes })),
    { name: 'mix.s16.bin', file: 'mix.s16', bytes },
    // two values for each step of js/analysis/beatthis.js
    { name: 'beat-logits.f32.bin', file: `${manifest.analysis.dir}/beat-logits.f32`, bytes: 8 * (1 + Math.floor(Math.ceil(frames / 2) / 441)), optional: true },
  ];
  /** @type {{ name: string, file: string, bytes: number|null }[]} */
  const refs = followerRefs.map((r) => {
    const name = `follower-${r.sr}-f${r.featureVersion}-${r.modelId}-${r.stem}.bin`;
    return { name: `references/${name}`, file: `${manifest.analysis.dir}/${name}`, bytes: null };
  });
  if (refs.some((r, i) => r.file !== followerRefs[i].file || refs.findIndex((x) => x.name === r.name) !== i)) return null;
  return [...parts, ...refs];
}

/** The name under which a song is saved. @param {string} title */
export const songFileName = (title) => `${title.replace(/[\\/:*?"<>|\p{Cc}]/gu, '-').trim() || 'Song'}.session.zip`;

// ---- CRC-32, WAV ------------------------------------------------------------------------------------------------

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});

/** CRC-32 of a ZIP. @param {Uint8Array} bytes @param {number} [crc] of what came before @returns {number} */
export function crc32(bytes, crc = 0) {
  let c = ~crc;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

/** @param {number} crc */
const hex = (crc) => crc.toString(16).padStart(8, '0');

const WAV_HEADER = 44;

/** The header of a stereo WAV file with `bytes` of 16-bit samples. @param {number} bytes */
function wavHeader(bytes) {
  const h = new Uint8Array(encodeWav([[], []], SAMPLE_RATE));
  const v = new DataView(h.buffer);
  v.setUint32(4, WAV_HEADER - 8 + bytes, true);
  v.setUint32(WAV_HEADER - 4, bytes, true);
  return h;
}

/** @param {string} name */
const isWav = (name) => name.endsWith('.wav');

/** @param {Blob} blob @param {number} from @param {number} to */
const read = async (blob, from, to) => new Uint8Array(await blob.slice(from, to).arrayBuffer());

/** Give the memory of an array back now: left to the garbage collector, a song took 80 MB. @param {ArrayBufferView} view */
const free = (view) => void /** @type {any} */ (view.buffer).transfer(0);

/** The blocks of a file. Each is gone when the next one is asked for. @param {Blob} blob @param {number} [from] @param {number} [to] */
async function* blocks(blob, from = 0, to = blob.size) {
  for (let at = from; at < to; at += BLOCK) {
    const block = await read(blob, at, Math.min(to, at + BLOCK));
    yield block;
    free(block);
  }
}

/** A `.s16` file as the blocks of a WAV file: first all of the left channel, then the right one, become pairs. @param {Blob} s16 */
async function* wavBlocks(s16) {
  yield wavHeader(s16.size);
  const pairs = new Int16Array(BLOCK / 2);
  const half = s16.size / 2;
  for (let at = 0; at < half; at += BLOCK / 2) {
    const to = Math.min(half, at + BLOCK / 2);
    const [left, right] = (await Promise.all([read(s16, at, to), read(s16, half + at, half + to)])).map((b) => new Int16Array(b.buffer));
    for (let i = 0; i < left.length; i++) {
      pairs[2 * i] = left[i];
      pairs[2 * i + 1] = right[i];
    }
    yield new Uint8Array(pairs.buffer, 0, 4 * left.length);
    free(left);
    free(right);
  }
}

// ---- ZIP records --------------------------------------------------------------------------------------------------

const LOCAL = 0x04034b50;
const LOCAL_BYTES = 30;
const CENTRAL = 0x02014b50;
const CENTRAL_BYTES = 46;
const END = 0x06054b50;
const END_BYTES = 22;
/** Version 1.0: a reader needs neither Zip64 nor a decompressor. */
const ZIP_VERSION = 10;

const ascii = (/** @type {string} */ s) => new TextEncoder().encode(s);

/** @param {{ name: string, bytes: number, crc: number }} e @param {Date} date */
function localHeader({ name, bytes, crc }, date) {
  const h = new Uint8Array(LOCAL_BYTES + name.length);
  const v = new DataView(h.buffer);
  v.setUint32(0, LOCAL, true);
  v.setUint16(4, ZIP_VERSION, true);
  v.setUint16(10, (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1), true);
  v.setUint16(12, ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(), true);
  v.setUint32(14, crc, true);
  v.setUint32(18, bytes, true);
  v.setUint32(22, bytes, true);
  v.setUint16(26, name.length, true);
  h.set(ascii(name), LOCAL_BYTES);
  return h;
}

/** @param {{ name: string, bytes: number, crc: number, at: number }} e @param {Date} date */
function centralHeader(e, date) {
  const h = new Uint8Array(CENTRAL_BYTES + e.name.length);
  const v = new DataView(h.buffer);
  v.setUint32(0, CENTRAL, true);
  v.setUint16(4, ZIP_VERSION, true);
  h.set(localHeader(e, date).subarray(4, LOCAL_BYTES), 6);
  v.setUint32(42, e.at - LOCAL_BYTES - e.name.length, true);
  h.set(ascii(e.name), CENTRAL_BYTES);
  return h;
}

/** @param {number} entries @param {number} bytes of the directory @param {number} at where it begins */
function endRecord(entries, bytes, at) {
  const h = new Uint8Array(END_BYTES);
  const v = new DataView(h.buffer);
  v.setUint32(0, END, true);
  v.setUint16(8, entries, true);
  v.setUint16(10, entries, true);
  v.setUint32(12, bytes, true);
  v.setUint32(16, at, true);
  return h;
}

// ---- save -------------------------------------------------------------------------------------------------------------

/**
 * Write a song into an open file. The CRCs are known only at the end, so song.json and the headers are written again then,
 * at the same length.
 * @param {{ manifest: any, analysis: any }} song
 * @param {(file: string) => Promise<Blob>} open a file of the song, named relative to its folder
 * @param {SyncHandle} out
 * @param {{ signal?: AbortSignal, onProgress?: (value: number, max: number) => void }} [o] onProgress: before the first byte, then
 *   after each block
 * @returns {Promise<number>} bytes
 */
export async function writeSongFile({ manifest, analysis }, open, out, { signal, onProgress = () => {} } = {}) {
  const parts = songParts(manifest, analysis);
  if (!parts) throw new SongFileError(INCOMPLETE);
  /** @type {Blob[]} */ const sources = [];
  const entries = [];
  for (const { file, bytes, name, optional } of parts) {
    const blob = await open(file).catch((e) => { if (e?.name !== 'NotFoundError') throw e; });
    if (!blob || (bytes !== null && blob.size !== bytes - (isWav(name) ? WAV_HEADER : 0))) {
      if (optional) continue;
      throw new SongFileError(INCOMPLETE);
    }
    sources.push(blob);
    entries.push({ name, bytes: bytes ?? blob.size, crc: 0, at: 0 });
  }
  const songJson = () => ascii(JSON.stringify({
    format: FORMAT, manifest, analysis, files: entries.map(({ name, bytes, crc }) => ({ name, bytes, crc32: hex(crc) })),
  }));
  const json = { name: JSON_NAME, bytes: songJson().length, crc: 0, at: 0 };
  const all = [json, ...entries];
  let at = 0;
  for (const e of all) {
    e.at = at + LOCAL_BYTES + e.name.length;
    at = e.at + e.bytes;
  }
  const total = at + END_BYTES + all.reduce((sum, e) => sum + CENTRAL_BYTES + e.name.length, 0);
  if (total > MAX_FILE) throw new SongFileError(TOO_LARGE);

  const write = (/** @type {Uint8Array} */ bytes, /** @type {number} */ where) => onDisk(() => out.write(bytes, { at: where }), bytes.length);
  onProgress(0, total);
  onDisk(() => out.truncate(0));
  try {
    for (const [i, e] of entries.entries()) {
      let to = e.at;
      for await (const block of isWav(e.name) ? wavBlocks(sources[i]) : blocks(sources[i])) {
        signal?.throwIfAborted();
        write(block, to);
        e.crc = crc32(block, e.crc);
        to += block.length;
        onProgress(to, total);
      }
    }
  } catch (/** @type {any} */ e) {
    throw ['NotFoundError', 'NotReadableError'].includes(e?.name) ? new SongFileError(CHANGED, e) : e;
  }
  const text = songJson();
  const date = new Date();
  json.crc = crc32(text);
  write(text, json.at);
  for (const e of all) write(localHeader(e, date), e.at - LOCAL_BYTES - e.name.length);
  const directory = at;
  for (const e of all) {
    const h = centralHeader(e, date);
    write(h, at);
    at += h.length;
  }
  write(endRecord(all.length, at - directory, directory), at);
  onDisk(() => out.flush());
  return total;
}

// ---- open -------------------------------------------------------------------------------------------------------------

/**
 * The entries of a ZIP as its directory lists them.
 * @param {Blob} file
 * @returns {Promise<{ name: string, flags: number, method: number, crc: number, packed: number, bytes: number, header: number }[]>}
 */
async function directory(file) {
  if (file.size > MAX_FILE) throw new SongFileError(NO_SONG);
  const tail = await read(file, Math.max(0, file.size - END_BYTES - 0xffff), file.size);
  const end = new DataView(tail.buffer);
  let p = tail.length - END_BYTES;
  while (p >= 0 && !(end.getUint32(p, true) === END && p + END_BYTES + end.getUint16(p + 20, true) === tail.length)) p--;
  if (p < 0) throw new SongFileError(DAMAGED);
  const from = end.getUint32(p + 16, true);
  const bytes = end.getUint32(p + 12, true);
  if (bytes > MAX_WHOLE || from + bytes > file.size) throw new SongFileError(DAMAGED);
  const list = await read(file, from, from + bytes);
  const v = new DataView(list.buffer);
  const out = [];
  for (let at = 0; at < bytes;) {
    if (at + CENTRAL_BYTES > bytes || v.getUint32(at, true) !== CENTRAL) throw new SongFileError(DAMAGED);
    const name = at + CENTRAL_BYTES;
    const next = name + v.getUint16(at + 28, true);
    out.push({
      name: new TextDecoder().decode(list.subarray(name, next)),
      flags: v.getUint16(at + 8, true),
      method: v.getUint16(at + 10, true),
      crc: v.getUint32(at + 16, true),
      packed: v.getUint32(at + 20, true),
      bytes: v.getUint32(at + 24, true),
      header: v.getUint32(at + 42, true),
    });
    at = next + v.getUint16(at + 30, true) + v.getUint16(at + 32, true);
  }
  return out;
}

/** Where the bytes of an entry begin. @param {Blob} file @param {{ name: string, bytes: number, header: number }} e */
async function dataStart(file, e) {
  const h = await read(file, e.header, e.header + LOCAL_BYTES + ascii(e.name).length);
  const v = new DataView(h.buffer);
  const ok = h.length >= LOCAL_BYTES && v.getUint32(0, true) === LOCAL
    && new TextDecoder().decode(h.subarray(LOCAL_BYTES, LOCAL_BYTES + v.getUint16(26, true))) === e.name;
  const at = ok ? e.header + h.length + v.getUint16(28, true) : NaN;
  if (!(at + e.bytes <= file.size)) throw new SongFileError(DAMAGED);
  return at;
}

/**
 * Check a file up to the bytes of its parts, which `copyPart` checks.
 * @param {Blob} file
 * @returns {Promise<{ manifest: SongManifest, analysis: Analysis, parts: Part[] }>}
 */
export async function openSongFile(file) {
  const entries = await directory(file);
  const json = entries.find((e) => e.name === JSON_NAME);
  if (!json) throw new SongFileError(entries.some((e) => e.name.endsWith(`/${JSON_NAME}`)) ? PACKED_AGAIN : NO_SONG);
  if (entries.some((e) => e.method !== 0 || e.flags & 1)) throw new SongFileError(PACKED_AGAIN);
  // Entries that share bytes could unpack to more than the file holds.
  if (json.bytes > MAX_WHOLE || entries.reduce((sum, e) => sum + e.bytes, 0) > file.size) throw new SongFileError(DAMAGED);

  const at = await dataStart(file, json);
  const text = await read(file, at, at + json.bytes);
  let song;
  try {
    song = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(text));
  } catch (e) {
    throw new SongFileError(DAMAGED, e);
  }
  const { format, manifest, analysis, files } = song ?? {};
  if (crc32(text) !== json.crc || !Array.isArray(files)) throw new SongFileError(DAMAGED);
  if (format !== FORMAT || manifest?.schema !== MANIFEST_SCHEMA || analysis?.version !== ANALYSIS_VERSION) throw new SongFileError(OTHER_VERSION);
  const known = songParts(manifest, analysis)?.filter((p) => !p.optional || entries.some((e) => e.name === p.name));
  if (!known || entries.length !== known.length + 1 || files.length !== known.length) throw new SongFileError(DAMAGED);
  // For example a newer model of the beats: the library would show the song as damaged.
  if (analysisProblems(analysis, manifest).length) throw new SongFileError(OTHER_VERSION);
  /** @type {Part[]} */ const parts = [];
  for (const { name, file: target, bytes } of known) {
    const e = entries.find((x) => x.name === name);
    const listed = files.find((x) => x?.name === name);
    if (!e || e.packed !== e.bytes || (bytes === null ? e.bytes > MAX_WHOLE : e.bytes !== bytes)
      || listed?.bytes !== e.bytes || listed.crc32 !== hex(e.crc)) throw new SongFileError(DAMAGED);
    parts.push({ name, file: target, bytes: e.bytes, crc: e.crc, at: await dataStart(file, e) });
  }
  delete manifest.analysis.error; // it is about the device that saved the song: this one tries again
  return { manifest, analysis, parts };
}

/**
 * Copy one part into its file. The CRC is known only at the end, so nothing may use the copy before this returns.
 * @param {Blob} file
 * @param {Part} part
 * @param {number} frames of the song
 * @param {SyncHandle} out
 * @param {CopyOptions} [o] onBytes: after each block, how many
 */
export async function copyPart(file, { name, bytes, crc, at }, frames, out, { signal, onBytes = () => {} } = {}) {
  const write = (/** @type {Uint8Array} */ data, /** @type {number} */ where) => onDisk(() => out.write(data, { at: where }), data.length);
  let sum = 0;
  let to = 0;
  const wav = isWav(name);
  if (wav) {
    const header = await read(file, at, at + WAV_HEADER);
    const want = wavHeader(bytes - WAV_HEADER);
    if (header.some((b, i) => b !== want[i])) throw new SongFileError(DAMAGED);
    sum = crc32(header);
  }
  onDisk(() => out.truncate(bytes - (wav ? WAV_HEADER : 0)));
  const [left, right] = [new Int16Array(BLOCK / 4), new Int16Array(BLOCK / 4)];
  for await (const block of blocks(file, wav ? at + WAV_HEADER : at, at + bytes)) {
    signal?.throwIfAborted();
    sum = crc32(block, sum);
    if (wav) {
      const pairs = new Int16Array(block.buffer);
      for (let i = 0; i < pairs.length / 2; i++) {
        left[i] = pairs[2 * i];
        right[i] = pairs[2 * i + 1];
      }
      write(new Uint8Array(left.buffer, 0, pairs.length), to);
      write(new Uint8Array(right.buffer, 0, pairs.length), s16Bytes(frames) / 2 + to);
      to += pairs.length;
    } else {
      write(block, to);
      to += block.length;
    }
    onBytes(block.length);
  }
  if (sum !== crc) throw new SongFileError(DAMAGED);
  if (name.startsWith('references/')) checkReference(await read(file, at, at + bytes), frames);
  onDisk(() => out.flush());
}

/** @param {Uint8Array} bytes @param {number} frames */
function checkReference(bytes, frames) {
  let ref;
  try {
    ref = decodeRef(bytes);
  } catch (e) {
    throw new SongFileError(DAMAGED, e);
  }
  free(ref.F);
  free(bytes);
  if (ref.nRef !== Math.max(1, Math.ceil(frames / frameParams(SAMPLE_RATE).hop))) throw new SongFileError(DAMAGED);
}
