// A finished song as one file (js/storage/song-file.js, ARCHITECTURE.md §15.13). Run: node --test test/unit/song-file.test.mjs
// The ZIP reader and writer here share nothing with the module: the reader goes from header to header, and the CRC is Node's.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { crc32 as nodeCrc32 } from 'node:zlib';

import { FEATURE_VERSION, MAX_SONG_SECONDS, SAMPLE_RATE } from '../../js/contracts/constants.js';
import { encodeWav, decodeWav } from '../../js/dsp/wav.js';
import { encodeRef } from '../../js/follow/reference.js';
import { copyPart, crc32, openSongFile, songFileName, songParts, writeSongFile } from '../../js/storage/song-file.js';
import { SongStore } from '../../js/storage/song-store.js';
import { makeSeed } from '../browser/seed.js';

const NO_SONG = 'This ZIP is not a Session Musician song. The Mixer opens track ZIPs.';
const PACKED_AGAIN = 'This song was unpacked and packed again, so it cannot be opened: use the file as it was saved.';
const DAMAGED = 'This file is incomplete, or it was changed after it was saved.';
const OTHER_VERSION = 'This file comes from another version of Session Musician.';
const INCOMPLETE = 'This song cannot be saved because a part of it is missing: play it once, then try again.';
const CHANGED = 'This song was changed or deleted while it was being saved.';

/** A FileSystemSyncAccessHandle in memory. */
class Handle {
  bytes = new Uint8Array(0);
  size = 0;
  getSize() { return this.size; }
  truncate(n) {
    if (n > this.bytes.length) {
      const more = new Uint8Array(Math.max(n, 2 * this.bytes.length));
      more.set(this.bytes.subarray(0, this.size));
      this.bytes = more;
    }
    this.size = n;
  }
  write(data, { at }) {
    if (at + data.length > this.size) this.truncate(at + data.length);
    this.bytes.set(data, at);
    return data.length;
  }
  flush() {}
  get data() { return this.bytes.subarray(0, this.size); }
}

/** Noise, different in every file and channel, with the ends of the scale in it. */
function noise(seed, bytes) {
  const out = new Int16Array(bytes / 2);
  let x = seed;
  for (let i = 0; i < out.length; i++) {
    x = (x * 48271) % 2147483647;
    out[i] = x;
  }
  out.set([-32768, 32767, 0, -1]);
  return new Uint8Array(out.buffer);
}

const LOGITS = 'analysis/a1/beat-logits.f32';

/** A song of 32 s as it lies in OPFS: {manifest, analysis, files: Map of the path below the song's folder → bytes}. */
const song = await (async () => {
  const { init, analysis, files } = await makeSeed({ title: 'Größe / “Zwei”: 100%?' });
  const opfs = { exists: async () => false, writeJson: async () => {} };
  const manifest = await new SongStore({ opfs }).create(init);
  const map = new Map();
  for (const [i, [path, data]] of files.entries()) {
    const file = path.slice(2).join('/');
    map.set(file, file.endsWith('.bin') ? new Uint8Array(data) : noise(i + 1, data.size));
  }
  map.set(LOGITS, noise(20, 8 * 1601)); // [beat, down] at 0, 0.02 … 32 s
  return { manifest, analysis, files: map };
})();
const REF = `follower-44100-f${FEATURE_VERSION}-htdemucs6s-guitar.bin`;

const opener = (files) => async (file) => {
  if (!files.has(file)) throw new DOMException(file, 'NotFoundError');
  return new Blob([files.get(file)]);
};

async function save({ manifest = song.manifest, analysis = song.analysis, files = song.files } = {}, o) {
  const out = new Handle();
  const bytes = await writeSongFile({ manifest, analysis }, opener(files), out, o);
  assert.equal(bytes, out.size);
  return out.data;
}

/** Read a ZIP from its first header on, without its directory. @returns {Map<string, { data: Uint8Array, crc: number }>} */
function unzip(zip) {
  const b = Buffer.from(zip.buffer, zip.byteOffset, zip.byteLength);
  const out = new Map();
  let at = 0;
  while (b.toString('latin1', at, at + 4) === 'PK\x03\x04') {
    assert.equal(b.readUInt16LE(at + 6), 0, 'no flags');
    assert.equal(b.readUInt16LE(at + 8), 0, 'stored');
    const [crc, packed, bytes] = [14, 18, 22].map((o) => b.readUInt32LE(at + o));
    assert.equal(packed, bytes);
    const from = at + 30 + b.readUInt16LE(at + 26) + b.readUInt16LE(at + 28);
    const name = b.toString('utf8', at + 30, at + 30 + b.readUInt16LE(at + 26));
    out.set(name, { data: zip.subarray(from, from + bytes), crc });
    at = from + bytes;
  }
  assert.equal(b.toString('latin1', at, at + 4), 'PK\x01\x02', 'the directory follows the last entry');
  const end = b.length - 22;
  assert.equal(b.toString('latin1', end, end + 4), 'PK\x05\x06');
  assert.equal(b.readUInt16LE(end + 10), out.size);
  assert.equal(b.readUInt32LE(end + 16), at);
  assert.equal(b.readUInt32LE(end + 12), end - at);
  return out;
}

/**
 * Pack entries. An entry may lie: `method`, `flags`, `crc`, `packed`, `bytes`, `localName` and `header` replace the truth.
 * @param {{ name: string, data: Uint8Array }[]} entries
 */
function zip(entries, { comment = '' } = {}) {
  const parts = [];
  const directory = [];
  let at = 0;
  for (const e of entries) {
    const [name, localName] = [e.name, e.localName ?? e.name].map((n) => Buffer.from(n));
    const { method = 0, flags = 0, crc = nodeCrc32(e.data), packed = e.data.length, bytes = e.data.length, header = at } = e;
    const both = Buffer.alloc(26);
    both.writeUInt16LE(20, 0);
    both.writeUInt16LE(flags, 2);
    both.writeUInt16LE(method, 4);
    both.writeUInt32LE(crc, 10);
    both.writeUInt32LE(packed, 14);
    both.writeUInt32LE(bytes, 18);
    both.writeUInt16LE(localName.length, 22);
    const extra = Buffer.from(e.extra ?? '');
    both.writeUInt16LE(extra.length, 24);
    const local = Buffer.concat([Buffer.from('PK\x03\x04'), both, localName, extra]);
    parts.push(local, e.data);
    at += local.length + e.data.length;
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(header, 10);
    both.writeUInt16LE(name.length, 22);
    both.writeUInt16LE(0, 24);
    directory.push(Buffer.from('PK\x01\x02\x14\x03'), both, tail, name);
  }
  const list = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 'latin1');
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(list.length, 12);
  end.writeUInt32LE(at, 16);
  end.writeUInt16LE(comment.length, 20);
  return Buffer.concat([...parts, list, end, Buffer.from(comment)]);
}

/** What the app does with a file: check it, then copy every part. @returns {Promise<Map<string, Uint8Array>>} */
async function unpack(bytes) {
  const file = new Blob([bytes]);
  const { manifest, analysis, parts } = await openSongFile(file);
  const files = new Map();
  for (const part of parts) {
    const out = new Handle();
    let copied = 0;
    await copyPart(file, part, manifest.frames, out, { onBytes: (n) => { copied += n; } });
    assert.equal(copied, part.bytes - (part.name.endsWith('.wav') ? 44 : 0));
    files.set(part.file, out.data);
  }
  return Object.assign(files, { manifest, analysis });
}

const refused = (bytes, message) => assert.rejects(unpack(bytes), { name: 'SongFileError', message });

const saved = await save();
const entries = [...unzip(saved)].map(([name, { data }]) => ({ name, data }));
const json = JSON.parse(Buffer.from(entries[0].data).toString());
const encode = (v) => new TextEncoder().encode(typeof v === 'string' ? v : JSON.stringify(v));

/** The saved file with other entries: `change` by name, `more` at the end, and song.json fitting them unless `keep`. */
function forged({ change = {}, more = [], edit = () => {}, keep = false } = {}) {
  const all = [...entries.slice(1).map((e) => ({ ...e, ...change[e.name] })), ...more];
  const text = structuredClone(json);
  if (!keep) text.files = all.map((e) => ({ name: e.name, bytes: e.bytes ?? e.data.length, crc32: (e.crc ?? nodeCrc32(e.data)).toString(16).padStart(8, '0') }));
  edit(text);
  return zip([{ name: 'song.json', data: encode(text), ...change['song.json'] }, ...all]);
}

describe('saving', () => {
  test('CRC-32', () => {
    const bytes = noise(7, 100_000);
    assert.equal(crc32(encode('123456789')), 0xcbf43926);
    assert.equal(crc32(bytes), nodeCrc32(bytes));
    assert.equal(crc32(bytes.subarray(33), crc32(bytes.subarray(0, 33))), nodeCrc32(bytes), 'in blocks');
  });

  test('another reader finds song.json first and every part with its CRC', () => {
    const found = unzip(saved);
    assert.deepEqual([...found.keys()], ['song.json', ...['drums', 'bass', 'other', 'vocals', 'guitar', 'piano'].map((s) => `stems/${s}.wav`),
      'mix.s16.bin', 'beat-logits.f32.bin', `references/${REF}`]);
    for (const [name, { data, crc }] of found) assert.equal(crc, nodeCrc32(data), name);
    assert.deepEqual(json, {
      format: 1, manifest: song.manifest, analysis: song.analysis,
      files: [...found].slice(1).map(([name, { data, crc }]) => ({ name, bytes: data.length, crc32: crc.toString(16).padStart(8, '0') })),
    });
    assert.deepEqual(found.get('mix.s16.bin').data, song.files.get('mix.s16'));
    assert.deepEqual(found.get('beat-logits.f32.bin').data, song.files.get(LOGITS));
    assert.deepEqual(found.get(`references/${REF}`).data, song.files.get(`analysis/a1/${REF}`));
  });

  test('a stem is a plain WAV file with both channels in place', () => {
    const wav = unzip(saved).get('stems/bass.wav').data.slice();
    const s16 = new Int16Array(song.files.get('stems/htdemucs6s/bass.s16').buffer);
    const { sampleRate, channels } = decodeWav(wav.buffer);
    const frames = channels[0].length;
    assert.deepEqual([sampleRate, frames], [SAMPLE_RATE, song.manifest.frames]);
    const float = (v) => Math.fround(v < 0 ? v / 32768 : v / 32767);
    for (const [c, y] of channels.entries()) {
      for (const i of [0, 1, 2, 262_143, 262_144, 700_000, frames - 1]) assert.equal(y[i], float(s16[c * frames + i]), `channel ${c}, frame ${i}`);
    }
    assert.deepEqual(wav.subarray(0, 44), new Uint8Array(encodeWav([new Float32Array(frames), new Float32Array(frames)], SAMPLE_RATE), 0, 44));
  });

  test('progress ends near the total, and a cancel ends the work', async () => {
    const seen = [];
    await save({}, { onProgress: (value, max) => seen.push([value, max]) });
    assert.ok(seen.length > 40 && seen.every(([, max]) => max === saved.length));
    assert.ok(seen.every(([value], i) => i === 0 || value > seen[i - 1][0]) && seen.at(-1)[0] > 0.99 * saved.length);
    const stop = new AbortController();
    await assert.rejects(save({}, { signal: stop.signal, onProgress: () => stop.abort() }), { name: 'AbortError' });
  });

  test('a song with a part missing, too short or not its own is not saved', async () => {
    const without = new Map(song.files);
    without.delete('stems/htdemucs6s/bass.s16');
    await assert.rejects(save({ files: without }), { name: 'SongFileError', message: INCOMPLETE });
    await assert.rejects(save({ files: new Map(song.files).set('mix.s16', new Uint8Array(4)) }), { message: INCOMPLETE });
    await assert.rejects(save({ analysis: null }), { message: INCOMPLETE });
    await assert.rejects(save({ manifest: { ...song.manifest, separation: { ...song.manifest.separation, status: 'cancelled' } } }), { message: INCOMPLETE });
    // An import that was cancelled while it looked for the chords.
    await assert.rejects(save({ manifest: { ...song.manifest, analysis: { ...song.manifest.analysis, status: 'stage-a', stageB: 'pending' } } }), { message: INCOMPLETE });
  });

  test('a song whose files go while they are copied is not saved', async () => {
    for (const name of ['NotFoundError', 'NotReadableError']) {
      const open = async (file) => {
        const blob = await opener(song.files)(file);
        const gone = { arrayBuffer: async () => { throw new DOMException('technical', name); } };
        return { size: blob.size, slice: (from, to) => (from < 2 ** 21 ? blob.slice(from, to) : gone) };
      };
      await assert.rejects(writeSongFile(song, open, new Handle()), { name: 'SongFileError', message: CHANGED });
    }
  });

  test('more than 4 GB is refused before a byte is written', async () => {
    const out = new Handle();
    const open = async (file) => (file.endsWith('.bin') ? { size: 2 ** 32 } : opener(song.files)(file));
    await assert.rejects(writeSongFile(song, open, out), { name: 'SongFileError', message: 'This song is too large for one file.' });
    assert.equal(out.size, 0);
  });

  test('a full disk is a QuotaExceededError, and the size is known by then', async () => {
    const out = new Handle();
    const seen = [];
    out.write = () => 0;
    await assert.rejects(writeSongFile(song, opener(song.files), out, { onProgress: (...p) => seen.push(p) }), { name: 'QuotaExceededError' });
    assert.deepEqual(seen, [[0, saved.length]]);
  });

  test('the name of the file', () => {
    assert.equal(songFileName(song.manifest.title), 'Größe - “Zwei”- 100%-.session.zip');
    assert.equal(songFileName('Black Dog'), 'Black Dog.session.zip');
    assert.equal(songFileName('  '), 'Song.session.zip');
  });
});

describe('opening', () => {
  test('gives back every byte, the manifest and the analysis', async () => {
    const files = await unpack(saved);
    assert.deepEqual(files.manifest, song.manifest);
    assert.deepEqual(files.analysis, song.analysis);
    assert.deepEqual([...files.keys()].sort(), [...song.files.keys()].sort());
    for (const [file, bytes] of song.files) assert.ok(Buffer.compare(files.get(file), bytes) === 0, file);
  });

  test('a song without the values of its beats is a song all the same', async () => {
    const without = new Map(song.files);
    without.delete(LOGITS);
    for (const files of [without, new Map(song.files).set(LOGITS, new Uint8Array(8))]) {
      const zipped = await save({ files });
      assert.ok(!unzip(zipped).has('beat-logits.f32.bin'));
      assert.deepEqual([...(await unpack(zipped)).keys()].sort(), [...without.keys()].sort());
    }
  });

  test('what failed on the device that saved the song is tried again', async () => {
    const analysis = { ...song.manifest.analysis, stageB: 'failed', error: 'This device could not find the bars and chords of this song.' };
    const { manifest } = await unpack(await save({ manifest: { ...song.manifest, analysis } }));
    assert.deepEqual(manifest.analysis, { ...song.manifest.analysis, stageB: 'failed' });
  });

  test('takes a file with the same entries from another ZIP writer', async () => {
    assert.equal((await unpack(forged())).size, song.files.size);
    assert.equal((await unpack(zip([...entries].reverse().map((e) => ({ ...e, extra: 'more' })), { comment: 'by hand' }))).size, song.files.size);
  });

  test('a cancel ends the work', async () => {
    const file = new Blob([saved]);
    const { parts, manifest } = await openSongFile(file);
    await assert.rejects(copyPart(file, parts[0], manifest.frames, new Handle(), { signal: AbortSignal.abort() }), { name: 'AbortError' });
  });

  test('the longest song stays below the limit for what is read whole', () => {
    const nRef = MAX_SONG_SECONDS * 50;
    const [D, nLR] = [89, nRef];
    const rates = Array(900).fill(0.123456789);
    const bytes = encodeRef({
      nRef, nLR, D, F: new Float32Array(nRef * D), active: new Uint8Array(nRef), lowres: new Float32Array(nLR * D), onsetRaw: new Float32Array(nRef),
      instrumentOnsetRate: rates, instrumentActiveFrac: rates, meta: {},
    }).byteLength;
    assert.ok(bytes < 2 ** 25, `${bytes}`);
  });
});

describe('a file from elsewhere is refused with one sentence', () => {
  const other = () => new Uint8Array(100);

  test('no song', async () => {
    await refused(zip([{ name: 'Drums.wav', data: other() }]), NO_SONG);
    await refused(zip([]), NO_SONG);
    await refused(encode('no ZIP at all'), DAMAGED);
    await refused(new Uint8Array(0), DAMAGED);
  });

  test('cut, or with bytes changed', async () => {
    for (const n of [saved.length - 1, saved.length - 1000, saved.length >> 1, 10]) await refused(saved.subarray(0, n), DAMAGED);
    await refused(Buffer.concat([saved.subarray(0, 1e6), saved.subarray(2e6)]), DAMAGED);
    for (const at of [100, 3e6, 37e6, saved.length - 300_000]) {
      const bytes = saved.slice();
      bytes[at] ^= 1;
      await refused(bytes, DAMAGED);
    }
    const title = Buffer.from(saved);
    title[title.indexOf('Größe')] = 'g'.charCodeAt(0);
    await refused(title, DAMAGED);
  });

  test('packed again', async () => {
    await refused(forged({ change: { 'stems/bass.wav': { method: 8 } } }), PACKED_AGAIN);
    await refused(forged({ change: { 'song.json': { method: 8 } } }), PACKED_AGAIN);
    await refused(forged({ change: { 'stems/bass.wav': { flags: 1 } } }), PACKED_AGAIN);
    await refused(zip(entries.map((e) => ({ ...e, name: `Black Dog.session/${e.name}` }))), PACKED_AGAIN);
  });

  test('names that are not on the list', async () => {
    for (const name of ['../evil', '/etc/evil', 'stems/../../evil.wav', 'stems\\bass.wav', 'manifest.json', 'stems/cowbell.wav', 'stems/bass.wav', 'song.json', '']) {
      await refused(forged({ more: [{ name, data: other() }] }), DAMAGED);
    }
    await refused(forged({ change: { 'stems/bass.wav': { name: 'stems/../bass.wav' } } }), DAMAGED);
    await refused(forged({ change: { 'stems/bass.wav': { localName: 'stems/evil.wav' } } }), DAMAGED);
    await refused(zip(entries.filter((e) => e.name !== 'mix.s16.bin')), DAMAGED);
  });

  test('wrong sizes', async () => {
    const wav = entries.find((e) => e.name === 'stems/bass.wav').data;
    await refused(forged({ change: { 'stems/bass.wav': { data: wav.subarray(0, -4) } } }), DAMAGED);
    await refused(forged({ change: { 'stems/bass.wav': { bytes: wav.length - 4 } } }), DAMAGED);
    await refused(forged({ change: { 'stems/bass.wav': { packed: 4 } } }), DAMAGED);
    await refused(forged({ change: { 'stems/bass.wav': { bytes: 0xffffffff, packed: 0xffffffff } } }), DAMAGED);
    await refused(forged({ change: { [`references/${REF}`]: { data: other() } } }), DAMAGED);
    await refused(forged({ change: { 'beat-logits.f32.bin': { data: other() } } }), DAMAGED);
    const longer = Buffer.concat([wav.subarray(0, 40), Buffer.from([0xff, 0xff, 0xff, 0x7f]), wav.subarray(44)]);
    await refused(forged({ change: { 'stems/bass.wav': { data: longer } } }), DAMAGED);
  });

  test('entries that share their bytes', async () => {
    const first = entries.find((e) => e.name === 'stems/drums.wav');
    const at = 30 + 'song.json'.length + entries[0].data.length;
    const lying = { name: 'stems/bass.wav', localName: first.name, data: new Uint8Array(0), bytes: first.data.length, packed: first.data.length, crc: nodeCrc32(first.data), header: at };
    await refused(zip(entries.map((e) => (e.name === lying.name ? lying : e))), DAMAGED);
  });

  test('song.json that does not fit', async () => {
    const edits = {
      'no files': (s) => { delete s.files; },
      'another CRC': (s) => { s.files[0].crc32 = '00000000'; },
      'another size': (s) => { s.files[0].bytes += 1; },
      'a manifest that is not valid': (s) => { s.manifest.frames = 0; },
      'a song id that is a path': (s) => { s.manifest.songId = '../../songs'; s.analysis.songId = '../../songs'; },
      'an analysis that is not valid': (s) => { s.analysis.beats[1] = -1; },
      'the analysis of another song': (s) => { s.analysis.songId = '0'.repeat(64); },
      'a song that is not separated': (s) => { s.manifest.separation.status = 'running'; },
      'a song without its chords': (s) => { s.manifest.analysis.status = 'stage-a'; },
      'a stem that leaves its folder': (s) => { s.manifest.separation.stems[1].file = '../../../inbox/bass.s16'; },
      'a mix that leaves its folder': (s) => { s.manifest.mix.file = '../x'; },
      'a reference that leaves its folder': (s) => { s.manifest.followerRefs[0].file = '../../x.bin'; },
      'a reference twice': (s) => { s.manifest.followerRefs.push(s.manifest.followerRefs[0]); },
      'a stem too few': (s) => { s.manifest.separation.stems.pop(); },
      'another length': (s) => { s.manifest.frames += 44; s.manifest.durationS = s.manifest.frames / SAMPLE_RATE; },
    };
    for (const [what, edit] of Object.entries(edits)) await assert.rejects(unpack(forged({ edit })), { name: 'SongFileError', message: DAMAGED }, what);
    for (const text of ['', 'null', '[]', '{', '{"format": 1}']) await refused(zip([{ name: 'song.json', data: encode(text) }, ...entries.slice(1)]), DAMAGED);
  });

  test('a reference of a song with another length', async () => {
    const bytes = song.files.get(`analysis/a1/${REF}`);
    const text = Buffer.from(bytes).toString('latin1');
    const nRef = Number(/"nRef":(\d+)/.exec(text)[1]);
    assert.equal(nRef, Math.ceil(song.manifest.frames / 882));
    const D = 89;
    const ref = encodeRef({ nRef: 10, nLR: 1, D, F: new Float32Array(10 * D), active: new Uint8Array(10), lowres: new Float32Array(D), onsetRaw: new Float32Array(10), meta: {} });
    await refused(forged({ change: { [`references/${REF}`]: { data: new Uint8Array(ref) } } }), DAMAGED);
  });

  test('another version', async () => {
    for (const edit of [
      (s) => { s.format = 2; }, (s) => { s.manifest.schema = 99; }, (s) => { s.analysis.version = 99; },
      (s) => { s.analysis.inputs.models.beatthis = '0'.repeat(64); }, (s) => { s.analysis.inputs.stemsModelId = 'scnet4'; },
    ]) {
      await refused(forged({ edit }), OTHER_VERSION);
    }
  });
});

test('the parts follow from the manifest alone, also with four stems and references of an older version', () => {
  const m = structuredClone(song.manifest);
  const a = structuredClone(song.analysis);
  const names = ['drums', 'bass', 'other', 'vocals'];
  m.separation.modelId = 'scnet4';
  m.separation.stems = names.map((name) => ({ name, file: `stems/scnet4/${name}.s16` }));
  m.followerRefs.push({ sr: SAMPLE_RATE, featureVersion: 1, modelId: 'scnet4', stem: 'other', file: 'analysis/a1/follower-44100-f1-scnet4-other.bin' });
  assert.deepEqual(songParts(m, a).map((p) => p.file), [...names.map((n) => `stems/scnet4/${n}.s16`), 'mix.s16', LOGITS, `analysis/a1/${REF}`, 'analysis/a1/follower-44100-f1-scnet4-other.bin']);
});
