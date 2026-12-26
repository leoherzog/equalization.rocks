// The import on phones and tablets (ARCHITECTURE.md §5.1, §5.5): what a file must be, the plan per tier, and the job with
// a stand-in for the import worker: pauses, the heavy lock, kills, a full disk. Run: node --test test/unit/import-plan.test.mjs
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { LIMITS, setDevice } from '../../shared/device.js';
import { MAX_SONG_SECONDS } from '../../js/contracts/constants.js';
import { audioAccept } from '../../shared/accept.js';
import { AUDIO_EXTENSIONS, checkLength, decodeFile, isAudioFile, sniffSource } from '../../js/import/decode.js';

/** A device of a tier, on iOS unless told otherwise. */
function device(tier, over = {}) {
  return Object.freeze({
    tier, ios: tier !== 'desktop', android: false, handheld: tier !== 'desktop', webkit: tier !== 'desktop', phone: tier === 'low', cores: 6,
    beforeSafari273: false, limits: { ...LIMITS[tier], hiddenPauseMs: tier === 'desktop' ? null : 0 }, ...over,
  });
}

/** Bytes from numbers and ASCII strings; `u32le` and `u32` make numbers of four bytes. */
const bytes = (...parts) => new Uint8Array(parts.flatMap((p) => (typeof p === 'string' ? [...p].map((c) => c.charCodeAt(0)) : p)));
const u32 = (n) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const u32le = (n) => u32(n).reverse();
const box = (type, ...parts) => { const body = bytes(...parts); return [...u32(body.length + 8), ...bytes(type), ...body]; };

/** A WAV header that states `seconds` of 44.1 kHz stereo, 16 bit. */
const wavHeader = (seconds) => bytes('RIFF', u32le(0), 'WAVE', 'fmt ', u32le(16), [1, 0, 2, 0], u32le(44100), u32le(176400), [4, 0, 16, 0], 'data', u32le(seconds * 176400));
/** An M4A file with a sound track of `seconds`. */
const m4a = (seconds) => bytes(box('ftyp', 'M4A '), box('moov', box('trak', box('mdia',
  box('mdhd', u32(0), u32(0), u32(0), u32(48000), u32(seconds * 48000), u32(0)), box('hdlr', u32(0), u32(0), 'soun')))));

/** A file that claims to be `size` bytes long. */
const fileOf = (head, { size = head.length, name = 'song.wav', type = '' } = {}) => ({
  name, type, size, slice: (a, b) => new Blob([head]).slice(a, b), arrayBuffer: async () => head.slice().buffer,
});

describe('what a file must be', () => {
  test('the picker and the drop accept the same types', (t) => {
    t.after(() => setDevice(null));
    for (const tier of ['desktop', 'low']) {
      setDevice(device(tier));
      assert.deepEqual(audioAccept().split(',').filter((x) => x.startsWith('.')).map((x) => x.slice(1)).sort(), [...AUDIO_EXTENSIONS].sort());
    }
    assert.ok(isAudioFile({ name: 'Voice.qta', type: '' }));
    assert.ok(!isAudioFile({ name: 'notes.txt', type: 'text/plain' }));
  });

  test('a header states the length', () => {
    assert.equal(sniffSource(wavHeader(200), 200 * 176400 + 44).seconds, 200);
    assert.equal(sniffSource(bytes([...wavHeader(0).subarray(0, 40)], u32le(0xffffffff)), 10 * 176400 + 44).seconds, 10, 'a size that nobody knew when it was written');
    const aiff = bytes('FORM', u32(0), 'AIFF', 'COMM', u32(18), [0, 2], u32(441000), [0, 16], [0x40, 0x0e, 0xac, 0x44, 0, 0, 0, 0, 0, 0]);
    assert.deepEqual(sniffSource(aiff), { container: 'aiff', channels: 2, sampleRate: 44100, seconds: 10 });
    assert.deepEqual([sniffSource(m4a(63)).sampleRate, sniffSource(m4a(63)).seconds], [48000, 63]);
  });

  test('too long: exactly from a WAV header, from an estimate only above twice the limit', async () => {
    const long = (s) => fileOf(wavHeader(s), { size: s * 176400 + 44 });
    assert.equal(await checkLength(long(MAX_SONG_SECONDS)), MAX_SONG_SECONDS);
    await assert.rejects(checkLength(long(MAX_SONG_SECONDS + 1)), { name: 'SongTooLongError' });
    const mp3 = fileOf(bytes('ID3'), { name: 'a.mp3' });
    assert.equal(await checkLength(mp3, async () => 2 * MAX_SONG_SECONDS), 2 * MAX_SONG_SECONDS);
    assert.equal(await checkLength(mp3, async () => null), null);
    await assert.rejects(checkLength(mp3, async () => 2 * MAX_SONG_SECONDS + 1), { name: 'SongTooLongError' });
  });

  test('files that Safari cannot read', async (t) => {
    t.after(() => { setDevice(null); delete globalThis.OfflineAudioContext; });
    let answer;
    globalThis.OfflineAudioContext = class { decodeAudioData() { return answer(); } };
    const song = (seconds) => async () => ({ length: seconds * 44100, numberOfChannels: 1, getChannelData: () => new Float32Array(seconds * 44100) });
    const file = () => fileOf(m4a(12), { name: 'a.m4a' });
    const fails = async () => { throw Object.assign(new Error('no'), { name: 'EncodingError' }); };
    setDevice(device('low'));
    answer = fails;
    await assert.rejects(decodeFile(file()), { message: 'This iPhone or iPad could not read the file. Update iOS, or choose an MP3 or WAV file.' });
    await assert.rejects(decodeFile(fileOf(bytes('OggS'), { name: 'a.ogg' })), { message: '“a.ogg” could not be decoded as audio.' });
    answer = song(10);
    await assert.rejects(decodeFile(file()), { message: 'Safari read only part of this file. Convert it to WAV or FLAC first.' });
    answer = song(11);
    const held = [m4a(12).buffer];
    const { pcm, frames, s16 } = await decodeFile(file(), { bytes: held, float: false });
    assert.deepEqual([pcm, frames, s16.byteLength, held.length], [null, 11 * 44100, 11 * 44100 * 4, 0], 'no float copy, and the file is let go');
    setDevice(device('desktop'));
    answer = song(10);
    assert.equal((await decodeFile(file())).frames, 441000);
    answer = fails;
    await assert.rejects(decodeFile(file()), { message: '“a.m4a” could not be decoded as audio.' });
  });
});
