// The import on phones and tablets (ARCHITECTURE.md §5.1, §5.5): what a file must be, the plan per tier, and the job with
// a stand-in for the import worker: pauses, the heavy lock, kills, a full disk. Run: node --test test/unit/import-plan.test.mjs
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { LIMITS, setDevice } from '../../shared/device.js';
import { heapOwner, holdPlaying, setHeapOwner, withHeavyLock } from '../../shared/heavy-lock.js';
import { LS, MAX_SONG_SECONDS } from '../../js/contracts/constants.js';
import { OP } from '../../js/contracts/messages.js';
import { modelOpfsPath, MODELS } from '../../js/contracts/models.js';
import { stemsForModel } from '../../js/contracts/stems.js';
import { audioAccept } from '../../shared/accept.js';
import { createStore } from '../../js/state/store.js';
import { SongStore } from '../../js/storage/song-store.js';
import { checkLength, decodeFile, isAudioFile, sniffSource } from '../../js/import/decode.js';
import { downloadQuestion, importPlan, ImportPipeline } from '../../js/import/pipeline.js';
import { Lifecycle } from '../../js/import/lifecycle.js';
import { NO_ANALYSIS } from '../../js/storage/song-store.js';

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
      const accepted = audioAccept().split(',');
      assert.equal(accepted[0] === 'audio/*', tier === 'desktop');
      for (const ext of accepted.filter((x) => x !== 'audio/*')) assert.ok(isAudioFile({ name: `a${ext}`, type: '' }), ext);
    }
    assert.ok(isAudioFile({ name: 'Voice.qta', type: '' }));
    assert.ok(!isAudioFile({ name: 'notes.txt', type: 'text/plain' }));
  });

  test('a header states the length', () => {
    assert.equal(sniffSource(wavHeader(200), 200 * 176400 + 44).seconds, 200);
    assert.equal(sniffSource(bytes([...wavHeader(0).subarray(0, 40)], u32le(0xffffffff)), 10 * 176400 + 44).seconds, 10, 'a size that nobody knew when it was written');
    assert.equal(sniffSource(wavHeader(0), 700 * 176400 + 44).seconds, 700, 'a recording that was not finished');
    const wrongRate = wavHeader(200);
    wrongRate.set(u32le(44100), 28);
    assert.equal(sniffSource(wrongRate, 200 * 176400 + 44).seconds, 200, 'no browser reads the byte rate');
    wrongRate.set([2, 0], 20);
    assert.equal(sniffSource(wrongRate, 200 * 176400 + 44).seconds, 800, 'but that of a compressed WAV counts');
    const aiff = bytes('FORM', u32(0), 'AIFF', 'COMM', u32(18), [0, 2], u32(441000), [0, 16], [0x40, 0x0e, 0xac, 0x44, 0, 0, 0, 0, 0, 0]);
    assert.deepEqual(sniffSource(aiff), { container: 'aiff', channels: 2, sampleRate: 44100, seconds: 10 });
    assert.deepEqual([sniffSource(m4a(63)).sampleRate, sniffSource(m4a(63)).seconds], [48000, 63]);
  });

  test('too long: exactly from a WAV header, on a phone by the frames of an MP3 or AAC file, else from an estimate above twice the limit', async (t) => {
    t.after(() => setDevice(null));
    setDevice(device('low'));
    const long = (s) => fileOf(wavHeader(s), { size: s * 176400 + 44 });
    assert.equal(await checkLength(long(MAX_SONG_SECONDS)), MAX_SONG_SECONDS);
    await assert.rejects(checkLength(long(MAX_SONG_SECONDS + 1)), { name: 'SongTooLongError' });
    /** A file of frames that together last `seconds`. @param {(k: number) => ArrayLike<number>} frame @param {number} samples in each */
    const framed = (frame, samples, seconds, { before = new Uint8Array(0), between = new Uint8Array(0) } = {}) => {
      const n = Math.ceil(seconds * 44100 / samples);
      const parts = [before, ...Array.from({ length: n }, (_, k) => frame(k))];
      parts.splice(n >> 1, 0, between);
      return new File(parts, 'a.mp3');
    };
    /** 32 kbit/s for a second, as a variable bit rate that begins in silence, then 64. */
    const mp3 = (k) => { const b = new Uint8Array(k < 40 ? 104 : 208 + (k & 1)); b.set([0xff, 0xfb, k < 40 ? 0x10 : 0x50 | (k & 1) << 1, 0x64]); return b; };
    const aac = () => { const b = new Uint8Array(100); b.set([0xff, 0xf1, 0x50, 0x80, 100 >> 3, (100 & 7) << 5, 0]); return b; };
    const id3 = new Uint8Array(100_010).fill(0xff);
    id3.set(bytes('ID3', [4, 0, 0, 0, 6, 0x0d, 0x20]));
    const files = [
      (s) => framed(mp3, 1152, s), (s) => framed(mp3, 1152, s, { before: id3 }), (s) => framed(mp3, 1152, s, { between: new Uint8Array(5000).fill(0xff) }), (s) => framed(aac, 1024, s),
    ];
    const guess = async () => assert.fail('the browser would guess');
    for (const [i, file] of files.entries()) {
      assert.equal(await checkLength(file(MAX_SONG_SECONDS), guess), MAX_SONG_SECONDS, `file ${i}`);
      await assert.rejects(checkLength(file(MAX_SONG_SECONDS + 1), guess), { name: 'SongTooLongError' }, `file ${i}`);
    }
    assert.equal(await checkLength(fileOf(id3), guess), null, 'no frames: the decode tells');
    const estimate = (seconds) => async () => seconds;
    assert.equal(await checkLength(fileOf(m4a(10)), estimate(2 * MAX_SONG_SECONDS)), 2 * MAX_SONG_SECONDS);
    assert.equal(await checkLength(fileOf(m4a(10)), estimate(null)), null);
    await assert.rejects(checkLength(fileOf(m4a(10)), estimate(2 * MAX_SONG_SECONDS + 1)), { name: 'SongTooLongError' });
    setDevice(device('desktop'));
    assert.equal(await checkLength(files[0](MAX_SONG_SECONDS + 1), estimate(3 * MAX_SONG_SECONDS)), null, 'a desktop decodes it to know');
    await assert.rejects(checkLength(long(MAX_SONG_SECONDS + 1)), { name: 'SongTooLongError' });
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

// ------------------------------------------------------------------------------------------------
// The plan and the question
// ------------------------------------------------------------------------------------------------

/** A stand-in for js/separation/policy.js, whose own rules test/unit/split-ladder.test.mjs checks. */
const policy = {
  modelForRung: (rung) => ({ cpu6: 'htdemucs6s', cpu4: 'scnet4' })[rung],
  startRung: ({ tier, kill, choice }) => {
    const first = choice ?? (tier === 'mini' ? null : 'cpu6');
    if (kill?.step !== 'separation') return first;
    return kill.rung === 'cpu6' ? 'cpu4' : null;
  },
  afterLowMemory: (rung, { beforeSafari273 }) => ({ rung: rung === 'cpu6' ? 'cpu4' : null, needs: beforeSafari273 ? 'page' : 'worker' }),
};

describe('importPlan and downloadQuestion', () => {
  test('a desktop works side by side, a phone or tablet one after the other', () => {
    const plan = (tier, needSep, needA) => importPlan({ tier, needSep, needA }).join(' ');
    assert.equal(plan('desktop', true, true), 'decode model analysis-worker separate+stage-a stage-b');
    assert.equal(plan('desktop', true, false), 'decode model analysis-worker separate stage-b');
    assert.equal(plan('desktop', false, true), 'decode analysis-worker stage-a stage-b');
    assert.equal(plan('desktop', false, false), 'decode analysis-worker stage-b');
    for (const tier of ['mid', 'low', 'mini']) {
      assert.equal(plan(tier, true, true), 'decode ask-download fetch+stage-a mix-chords separate stage-b');
      assert.equal(plan(tier, true, false), 'decode ask-download mix-chords separate stage-b');
      assert.equal(plan(tier, false, true), 'decode ask-download stage-a stage-b');
      assert.equal(plan(tier, false, false), 'decode ask-download stage-b');
    }
  });

  test('each answer names the size of its own missing files', () => {
    const size = (...ids) => `${Math.round(ids.reduce((sum, id) => sum + MODELS[id].bytes, 0) / 1e6)}`;
    const analysis = ['beatthis', 'linkseg', 'chordmini', 'cqtplan'];
    const ask = (missing, rung = 'cpu6', ways = rung ? ['cpu6', 'cpu4'] : [null]) => downloadQuestion({ missing, rung, ways, modelForRung: policy.modelForRung });
    const labels = (...o) => ask(...o)?.map((way) => way.label.replace(/[.]\d+/, ''));
    assert.deepEqual(labels([...analysis, 'htdemucs6s', 'scnet4']),
      [`Six stems (${size(...analysis, 'htdemucs6s')} MB)`, `Four stems (${Math.floor(Number(size(...analysis, 'scnet4')))} MB)`]);
    assert.deepEqual(ask(['scnet4'], 'cpu4').map((o) => [o.rung, o.label, o.hint]),
      [['cpu6', 'Six stems', undefined], ['cpu4', 'Four stems (13 MB)', 'Guitar and piano stay together in Other.']]);
    assert.deepEqual(labels([], 'cpu6', ['cpu4']), ['Four stems'], 'no space for six');
    assert.equal(labels(['scnet4']), undefined, 'the model of this way is there');
    assert.equal(labels(analysis, null).length, 1, 'nothing is separated: one way');
    assert.equal(labels([]), undefined);
  });
});

// ------------------------------------------------------------------------------------------------
// The job
// ------------------------------------------------------------------------------------------------

const SEGMENTS = 6;
const RUNS = 3;
const pause = (ms = 0) => new Promise((go) => { setTimeout(go, ms); });
const abortError = () => Object.assign(new Error('aborted'), { name: 'AbortError' });
const until = async (what, ok) => {
  for (let i = 0; i < 1500; i++) {
    if (await ok()) return;
    await pause(2);
  }
  assert.fail(`timed out: ${what}`);
};

/** The functions of js/storage/opfs.js that an import uses, in memory. Large files come only through `write`. */
function memoryOpfs(files) {
  const key = (p) => (Array.isArray(p) ? p.join('/') : String(p));
  const sizeOf = (v) => (typeof v === 'string' ? v.length : v.size);
  return {
    async readJson(p) { const v = files.get(key(p)); return v === undefined ? null : JSON.parse(v); },
    async writeJson(p, value) { files.set(key(p), JSON.stringify(value)); },
    async exists(p) { const k = key(p); return [...files.keys()].some((f) => f === k || f.startsWith(`${k}/`)); },
    async list(p) {
      const k = `${key(p)}/`;
      const names = new Map();
      for (const f of files.keys()) {
        if (!f.startsWith(k)) continue;
        const [name, ...rest] = f.slice(k.length).split('/');
        names.set(name, rest.length ? 'directory' : 'file');
      }
      return [...names].map(([name, kind]) => ({ name, kind })).sort((a, b) => (a.name < b.name ? -1 : 1));
    },
    async fileSize(p) { const v = files.get(key(p)); return v === undefined ? null : sizeOf(v); },
    async getFile(p) { return files.get(key(p)); },
    async dirSize(p) { return [...files].reduce((sum, [f, v]) => sum + (f.startsWith(`${key(p)}/`) ? sizeOf(v) : 0), 0); },
    async remove(p) { const k = key(p); for (const f of [...files.keys()]) if (f === k || f.startsWith(`${k}/`)) files.delete(f); return true; },
    async usage() { return { usage: 0, quota: 0 }; },
    async persist() { return true; },
  };
}

/**
 * A page of a phone with what survives it: `files` and `stored` (localStorage). Its import worker is a stand-in that separates
 * in segments and writes what the real one writes.
 */
async function page({ tier = 'low', over = {}, files = new Map(), stored = new Map(), missing = [], quota = 0, quietMs = 5, before = () => {} } = {}) {
  setDevice(device(tier, over));
  const listeners = new EventTarget();
  globalThis.document = Object.assign(listeners, { visibilityState: 'visible' });
  globalThis.localStorage = { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, String(v)), removeItem: (k) => stored.delete(k) };
  globalThis.OfflineAudioContext = class { async decodeAudioData() { return { length: 44100, numberOfChannels: 1, getChannelData: () => new Float32Array(44100) }; } };
  for (const last = Date.now(); Date.now() === last;) await pause(1); // no two attempts begin in the same millisecond
  // A death of the last page counts from the first look of the next one, which a module of its own takes here.
  (await import(`../../shared/attempts.js?page=${Math.random()}`)).lastKill('import');

  /** ops: what the workers were asked; segments: those that ran; made: workers so far; alive: workers now */
  const w = { ops: [], segments: [], runs: 0, made: 0, alive: 0, inits: [], hooks: {}, writes: [], mayWrite: true, closed: 0, alerts: [], done: [] };
  const opfs = { ...memoryOpfs(files), usage: async () => ({ usage: 0, quota }) };
  const songs = new SongStore({ opfs });
  const put = (p, size) => files.set(p.join('/'), new Blob([new Uint8Array(size)]));

  const makeWorker = () => {
    w.made += 1;
    w.alive += 1;
    /** Who has to wait, as in the real worker until a throttle or the end of the worker takes it back. */
    const held = { sep: false, an: false };
    let changed = Promise.withResolvers();
    const throttle = (who, on) => {
      held[who] = on;
      changed.resolve();
      changed = Promise.withResolvers();
    };
    let models = 0;
    const gone = new AbortController();
    const wait = async (who, signal) => {
      while (held[who] && !signal.aborted) await Promise.race([changed.promise, new Promise((go) => { signal.addEventListener('abort', go, { once: true }); })]);
      signal.throwIfAborted();
      if (gone.signal.aborted) await new Promise(() => {});
    };
    /** An analysis runs its models one after the other. After the last run nothing stops it. */
    const analyse = async (hook, signal) => {
      for (let run = 0; run < RUNS; run++) {
        await pause(2);
        await wait('an', signal);
        w.runs += 1;
        await hook?.(signal, run);
      }
    };
    const run = {
      async [OP.SEP_INIT](args) { models = 1; w.inits.push(args); return {}; },
      async [OP.AN_INIT](args) { w.inits.push(args); return {}; },
      async [OP.SEP_FETCH](args, { onEvent }) { w.hooks.fetch?.(args.rung); onEvent({ phase: 'download', loaded: 1, total: 2 }); await pause(2); await w.hooks.fetched?.(); return {}; },
      async [OP.SEP_SEPARATE]({ modelId, paths, frames, mixPath }, { signal, onEvent }) {
        assert.equal((await opfs.fileSize(mixPath)), frames * 4);
        assert.equal(models, 1, 'the model is loaded');
        for (let k = (await opfs.readJson(paths.progress))?.done ?? 0; k < SEGMENTS; k++) {
          await pause(4);
          if (gone.signal.aborted) return new Promise(() => {});
          signal.throwIfAborted();
          await w.hooks.segment?.(k, modelId);
          w.segments.push(k);
          await opfs.writeJson(paths.progress, { done: k + 1 });
          onEvent({ phase: 'separate', segment: k + 1, segments: SEGMENTS });
          if (k + 1 === SEGMENTS) break; // no pause after the last one
          if (held.sep) onEvent({ phase: 'paused', segment: k + 1, segments: SEGMENTS });
          await wait('sep', signal);
        }
        for (const name of stemsForModel(modelId)) put(paths.stems[name], frames * 4);
        return { modelId, backend: 'wasm', segments: SEGMENTS, rtf: 1, seconds: 1 };
      },
      async [OP.SEP_THROTTLE]({ paused }) { throttle('sep', paused); },
      async [OP.SEP_RELEASE]() { models = 0; return {}; },
      async [OP.AN_THROTTLE]({ paused }) { throttle('an', paused); },
      async [OP.AN_STAGE_A]({ songId, dir, mixPath, frames }, { signal }) {
        assert.equal((await opfs.fileSize(mixPath)), frames * 4);
        await analyse(w.hooks.stageA, signal);
        await opfs.writeJson([...dir, 'analysis.json'], analysis(songId, 'pending'));
        put(songs.paths(songId).beatLogits, 8);
        return { tempo: { songBpm: 120 }, sections: [], beats: [] };
      },
      async [OP.AN_STAGE_B]({ songId, dir, modelId }, { signal }) {
        await analyse(w.hooks.stageB, signal);
        await opfs.writeJson([...dir, 'analysis.json'], analysis(songId, modelId === 'mix' ? 'pending' : 'done', modelId));
        return { followerRef: null };
      },
      async [OP.AN_REGRID]({ songId, dir, modelId, stem }) {
        assert.ok(modelId !== 'mix' || stem === null);
        const a = analysis(songId, modelId === 'mix' ? 'pending' : 'done', modelId);
        await opfs.writeJson([...dir, 'analysis.json'], a);
        return { ...a, followerRef: null };
      },
      async [OP.AN_FOLLOWER_REF]({ stem, modelId }) { w.hooks.followerRef?.(); return { followerRef: { sr: 44100, featureVersion: 1, modelId, stem, file: 'x' } }; },
    };
    const client = {
      closed: false,
      call(op, args, { signal = new AbortController().signal, onEvent = () => {} } = {}) {
        w.ops.push(op);
        if (signal.aborted) return Promise.reject(abortError());
        const end = new Promise((_, no) => { gone.signal.addEventListener('abort', () => no(abortError()), { once: true }); });
        return Promise.race([run[op](args, { signal, onEvent }).catch((e) => { throw signal.aborted ? abortError() : e; }), end]);
      },
      terminate() { gone.abort(); this.closed = true; w.alive -= 1; w.ops.push('end'); },
    };
    return client;
  };
  let worker = null;
  const end = () => { if (worker && !worker.closed) worker.terminate(); };

  const store = createStore({ transport: { state: 'stopped' }, imports: {}, library: [], song: null });
  const bus = new EventTarget();
  bus.addEventListener('error', (e) => w.alerts.push(e.detail.message));
  const settings = { instrument: 'guitar', modelPolicy: 'auto' };
  const heard = new Map();
  const ctx = {
    store, bus, announce: (text) => { (w.said ??= []).push(text); }, settings: { get: (k) => settings[k], subscribe: (k, fn) => heard.set(k, fn) },
    services: { songs, session: { close: async () => { w.closed += 1; w.letGo?.(); store.set('song', null); store.set('transport', { state: 'stopped' }); } } },
  };
  await before({ songs, opfs, put });
  const importer = new ImportPipeline(ctx, {
    opfs, policy, quietMs, mayWrite: () => w.mayWrite, missing: async (ids) => ids.filter((id) => missing.includes(id)),
    write: async (path, data) => {
      w.writes.push(path.join('/'));
      if (w.hooks.write) await w.hooks.write(path);
      files.set(path.join('/'), data instanceof Blob ? data : new Blob([data]));
    },
    workers: { freshWorker: (name) => { assert.equal(name, 'import'); end(); worker = makeWorker(); return worker; }, terminateWorker: () => { end(); worker = null; } },
  });
  await importer.recover();
  await importer.refreshLibrary();
  return {
    w, importer, store, songs, files, stored,
    set: (key, value) => { settings[key] = value; heard.get(key)?.(value); },
    kill: () => { end(); },
    job: () => Object.values(store.get('imports') ?? {})[0],
    label: () => { const j = Object.values(store.get('imports') ?? {})[0]; return j ? j.stages[j.stage].label : ''; },
    show: (state) => { document.visibilityState = state; listeners.dispatchEvent(new Event('visibilitychange')); },
    row: () => store.get('library')[0],
    locked: async () => (await navigator.locks.query()).held.some((l) => l.name === 'equalization-heavy-work'),
    attempt: () => JSON.parse(stored.get('equalization.attempts') ?? '{}').running?.import,
    killed: () => JSON.parse(stored.get('equalization.attempts') ?? '{}').kills?.import,
  };
}

const FIXTURE = JSON.parse(readFileSync(new URL('../fixtures/analysis-basic.json', import.meta.url), 'utf8'));
/** An analysis that the song store takes. */
const analysis = (songId, stageB, modelId = null) => ({
  ...FIXTURE, songId, stageB, inputs: { ...FIXTURE.inputs, stemsModelId: modelId }, ...(!modelId && { chords: null, key: null, jump: null }),
  ...(stageB === 'pending' && { intensity: null }),
});
const song = (name = 'a.wav', salt = 1) => new File([wavHeader(1), new Uint8Array(400).fill(salt)], name, { type: 'audio/wav' });
const inbox = (files) => [...files.keys()].filter((f) => f.startsWith('inbox/'));

describe('an import on a phone', { concurrency: false }, () => {
  /** Import `file` to the end. */
  const finish = async (p, file = song()) => {
    p.importer.importFile(file);
    await pause();
    await p.importer.whenIdle();
  };
  const ALL = ['htdemucs6s', 'scnet4', 'beatthis', 'linkseg', 'chordmini', 'cqtplan'];

  test('one thing after the other in one worker, from the mix on the disk; the file stays in the inbox until the song exists', async () => {
    const p = await page();
    let kept;
    p.w.hooks.write = async (path) => { if (path.at(-1) === 'mix.s16') kept = inbox(p.files).length; };
    await finish(p);
    assert.deepEqual(p.w.alerts, []);
    assert.deepEqual(p.w.ops, ['sep/fetch', 'an/throttle', 'an/init', 'an/stage-a', 'an/throttle', 'an/init', 'an/stage-b',
      'sep/throttle', 'sep/init', 'sep/separate', 'an/throttle', 'an/init', 'an/stage-b', 'end']);
    assert.equal(p.w.made, 1);
    assert.deepEqual([kept, inbox(p.files).length], [2, 0], 'the file and its JSON, then neither');
    assert.deepEqual(p.w.writes.map((f) => f.split('/').at(0)), ['inbox', 'songs']);
    assert.equal(p.row().status, 'ready');
    assert.equal(p.attempt(), undefined);
    assert.equal(await p.locked(), false);
    const { profile, rung, numThreads, maxPages } = p.w.inits[2];
    assert.deepEqual({ profile, rung, numThreads, maxPages }, { profile: 'light', rung: 'cpu6', numThreads: 2, maxPages: 16384 });
    assert.deepEqual(p.w.inits[0], { modelSource: p.w.inits[0].modelSource, numThreads: 2, profile: 'light', maxPages: 16384, beatFrames: 750, linkseg: LIMITS.low.linkseg });
    // The same file again finds everything done.
    await finish(p);
    assert.deepEqual([p.w.made, inbox(p.files).length], [1, 0]);
  });

  test('nothing is downloaded before the answer, which is kept for the next song', async () => {
    const p = await page({ missing: ALL });
    p.importer.importFile(song());
    await until('the question', () => p.job()?.question);
    assert.deepEqual([p.w.ops, p.attempt()], [[], undefined], 'the decode is over: a page that ends here did not die in it');
    const { options, text } = p.job().question;
    assert.deepEqual([options.map((o) => o.rung), text], [['cpu6', 'cpu4', null], 'Session Musician has to download its models once.']);
    assert.equal(p.job().status, 'paused', 'the screen may go off');
    p.importer.answer(p.job().jobId, 'cpu4');
    await p.importer.whenIdle();
    assert.equal(p.stored.get(LS.rung), 'cpu4');
    assert.equal((await p.songs.get(p.row().songId)).separation.modelId, 'scnet4');
    const ops = p.w.ops.length;
    await finish(p, song('b.wav', 2));
    assert.ok(p.w.ops.length > ops, 'no question for the second song');
    // Another model in Settings counts more than the old answer.
    p.set('modelPolicy', 'htdemucs6s');
    assert.equal(p.stored.get(LS.rung), undefined);
    p.importer.importFile(song('c.wav', 3));
    await until('the question', () => p.job()?.question);
    p.importer.answer(p.job().jobId, 'cpu6');
    await p.importer.whenIdle();
    assert.equal(p.w.inits.findLast((a) => a.rung).rung, 'cpu6');
  });

  test('a computer for which the user chose "Phone" or "Tablet" shows the question too', async () => {
    for (const tier of ['low', 'mid']) {
      const p = await page({ tier, over: { ios: false, webkit: false, handheld: false, phone: false }, missing: ALL });
      p.importer.importFile(song());
      await until('the question', () => p.job()?.question);
      p.importer.answer(p.job().jobId, 'cpu6');
      await p.importer.whenIdle();
      assert.equal(p.row().status, 'ready');
    }
  });

  test('Cancel at the question keeps the decoded song', async () => {
    const p = await page({ missing: ALL });
    p.importer.importFile(song());
    await until('the question', () => p.job()?.question);
    await p.importer.cancel(p.job().jobId);
    assert.deepEqual([p.w.ops, inbox(p.files).length, p.row().status], [[], 0, 'incomplete']);
    assert.deepEqual(p.importer.resumable().map((r) => [r.songId, r.killed]), [[p.row().songId, null]]);
  });

  test('Cancel just before the question: it is not asked', async () => {
    const looked = Promise.withResolvers();
    const p = await page({ missing: ALL, before: ({ opfs }) => { opfs.usage = () => looked.promise; } });
    p.importer.importFile(song());
    await until('the decode', () => p.job()?.stages.decode.state === 'done');
    await pause(5);
    const ended = p.importer.cancel(p.job().jobId).then(() => 'ended');
    looked.resolve({ usage: 0, quota: 0 });
    assert.deepEqual([await Promise.race([ended, pause(500)]), p.job()], ['ended', undefined]);
  });

  test('a device that cannot split still analyses, and says so', async () => {
    const p = await page({ tier: 'mini', missing: ALL });
    p.importer.importFile(song());
    await until('the question', () => p.job()?.question);
    const { options, text } = p.job().question;
    assert.deepEqual([options.map((o) => o.label), text],
      [['Continue (29 MB)'], 'This device does not separate songs by itself. Session Musician has to download its models once.']);
    p.importer.answer(p.job().jobId, null);
    await p.importer.whenIdle();
    const { songId, status, mixReady, skipped } = p.row();
    assert.deepEqual([status, mixReady, skipped, p.importer.canSplit, p.importer.resumable()], ['incomplete', true, true, false, []]);
    assert.equal((await p.songs.loadAnalysis(songId)).inputs.stemsModelId, 'mix');
    assert.equal(p.w.said.at(-1), 'Ready to play: “a” (full mix only).');
    assert.ok(!p.w.ops.includes('sep/fetch') && !p.w.ops.includes('sep/init'));
  });

  test('"Full mix only": the song is not separated, until the user wants it', async () => {
    const missing = [...ALL];
    const p = await page({ missing });
    p.importer.importFile(song());
    await until('the question', () => p.job()?.question);
    assert.equal(p.job().question.options.at(-1).label, 'Full mix only (29 MB)');
    p.importer.answer(p.job().jobId, null);
    await p.importer.whenIdle();
    const { songId } = p.row();
    const { separation, analysis: a } = await p.songs.get(songId);
    assert.deepEqual([separation.status, a.status, a.stageB, p.row().mixReady, p.importer.canSplit], ['skipped', 'stage-a', 'pending', true, true]);
    assert.equal(p.stored.get(LS.rung), undefined, 'the next song is asked for again');
    // "Separate anyway": the open mix stays open.
    missing.length = 0;
    p.store.set('song', { songId, mixOnly: true });
    const ops = p.w.ops.length;
    await p.importer.continueJob(songId);
    await p.importer.whenIdle();
    assert.deepEqual([p.row().status, p.row().skipped, p.w.closed], ['ready', false, 0]);
    assert.deepEqual(p.w.ops.slice(ops).filter((op) => /stage|separate/.test(op)), ['sep/separate', 'an/stage-b']);
    assert.equal((await p.songs.loadAnalysis(songId)).inputs.stemsModelId, 'htdemucs6s');
  });

  test('"Separate anyway" on a device that cannot split: Resume goes on with it after a closed page and a failed download', async () => {
    const p = await page({ tier: 'mini' });
    await finish(p);
    const { songId } = p.row();
    p.w.hooks.fetch = () => { throw new Error('offline'); };
    await p.importer.continueJob(songId);
    await until('the end', () => p.job()?.status === 'failed');
    assert.deepEqual([p.row().status, p.row().skipped], ['failed', false]);
    p.w.hooks.fetch = null;
    await p.importer.continueJob(songId);
    await until('segment 3', () => p.w.segments.length === 3);
    const { files } = await die(p); // closed, which is no death: nothing of it is stored
    const next = await page({ tier: 'mini', files });
    assert.deepEqual([next.row().status, next.killed()], ['incomplete', undefined]);
    await next.importer.continueJob(songId);
    await next.importer.whenIdle();
    assert.deepEqual([next.row().status, next.w.segments[0], (await next.songs.get(songId)).separation.modelId], ['ready', 3, 'scnet4']);
  });

  test('the full mix can be played before the separation, and its beat grid rebuilt while the import waits', async () => {
    const p = await page();
    p.w.hooks.segment = () => pause(15);
    p.importer.importFile(song());
    await until('segment 1', () => p.w.segments.length === 1);
    assert.deepEqual([p.row().status, p.row().mixReady], ['importing', true]);
    assert.ok(p.w.said.includes('“a” can be played now, as the full mix.'));
    const { songId } = p.row();
    const letGo = holdPlaying('session', 42 * 2 ** 20);
    await until('segment 3', () => p.w.segments.length === 3); // a small song that is open stops nothing
    assert.equal(p.w.alive, 1);
    const r = await p.importer.regrid(songId, { stem: null });
    assert.deepEqual([r.stageB, (await p.songs.get(songId)).analysis.stageB], ['pending', 'pending']);
    assert.deepEqual(await p.songs.delete(songId), { ok: false, reason: 'busy' }, 'the import still holds the song');
    await p.importer.whenIdle();
    letGo();
    assert.deepEqual([p.w.segments, p.row().status, (await p.songs.get(songId)).analysis.stageB], [[0, 1, 2, 3, 4, 5], 'ready', 'done']);
  });

  test('a grid edit has to find the beats again and fails: the song stays as it was', async () => {
    const p = await page();
    await finish(p);
    const { songId } = p.row();
    p.files.delete(p.songs.paths(songId).beatLogits.join('/'));
    const { analysis } = await p.songs.get(songId);
    p.w.hooks.stageA = () => { throw new Error('offline'); };
    await assert.rejects(p.importer.regrid(songId), /offline/);
    assert.deepEqual([(await p.songs.get(songId)).analysis, p.row().status], [analysis, 'ready']);
    p.w.hooks.stageA = null;
    await p.importer.regrid(songId);
    assert.equal(p.row().status, 'ready');
  });

  test('the full mix gives no chords: the separation goes on; without it the import fails with the reason', async () => {
    const fail = async (o) => {
      const p = await page(o);
      p.w.hooks.stageB = () => { p.w.hooks.stageB = null; throw new Error('x'); };
      p.importer.importFile(song());
      await until('the end', () => p.w.ops.length && (!p.job() || p.job().status === 'failed'));
      return p;
    };
    const low = await fail();
    assert.deepEqual([low.row().status, (await low.songs.get(low.row().songId)).analysis.stageB, low.w.alerts], ['ready', 'done', []]);
    const mini = await fail({ tier: 'mini' });
    assert.deepEqual([mini.job().error, mini.row().status, mini.row().mixReady], ['x', 'incomplete', false], 'no separation has failed');
    mini.importer.resume(mini.row().songId);
    await until('the song', () => mini.row().skipped);
    assert.equal(mini.row().mixReady, true);
  });

  test('only the download is left: the memory of the analysis goes, and the download goes on in a new worker', async () => {
    for (const [over, ops] of [[{}, ['sep/release', 'end', 'sep/fetch']], [{ beforeSafari273: true, limits: { ...LIMITS.low, hiddenPauseMs: 0, whilePlaying: 'release' } }, ['sep/release']]]) {
      const p = await page({ over });
      const arrived = Promise.withResolvers();
      p.w.hooks.fetched = () => arrived.promise;
      p.importer.importFile(song());
      await until('the end of the analysis', () => p.w.ops.includes('sep/release') && p.w.ops.at(-1) === ops.at(-1));
      assert.deepEqual(p.w.ops.slice(p.w.ops.indexOf('sep/release')), ops);
      assert.deepEqual([p.row().mixReady, p.w.alive, p.job().stage], [true, 1, 'model']);
      arrived.resolve();
      await p.importer.whenIdle();
      assert.equal(p.row().status, 'ready');
    }
  });

  test('a hidden page saves its segment and lets the lock go; shown again, the same worker goes on', async () => {
    const p = await page();
    p.importer.importFile(song());
    await until('segment 2', () => p.w.segments.length === 2);
    assert.equal(p.attempt().step, 'separation');
    p.show('hidden');
    await until('the pause', () => p.label() === 'Paused in the background');
    const ran = p.w.segments.length;
    assert.deepEqual([await p.locked(), p.attempt()], [false, undefined]);
    await pause(30);
    assert.equal(p.w.segments.length, ran);
    p.show('visible');
    await p.importer.whenIdle();
    assert.deepEqual(p.w.segments, [0, 1, 2, 3, 4, 5]);
    assert.deepEqual([p.w.made, p.row().status], [1, 'ready']);
  });

  test('playing ends the worker after its segment and before the lock goes; quiet starts another one', async () => {
    const p = await page();
    p.importer.importFile(song());
    await until('segment 2', () => p.w.segments.length === 2);
    p.store.set('transport', { state: 'playing' });
    await until('the pause', () => p.label() === 'Paused while you play');
    assert.equal(p.w.alive, 0);
    assert.deepEqual(p.w.ops.slice(-3), ['sep/throttle', 'sep/release', 'end']);
    assert.equal(p.job().status, 'paused', 'the screen may go off');
    p.store.set('transport', { state: 'stopped' });
    await p.importer.whenIdle();
    assert.deepEqual(p.w.segments, [0, 1, 2, 3, 4, 5], 'no segment twice');
    assert.deepEqual([p.w.made, p.row().status], [2, 'ready']);
  });

  test('Safari before 27.3: one worker for the whole page, with playing in between and two imports', async () => {
    const p = await page({ over: { beforeSafari273: true, limits: { ...LIMITS.low, hiddenPauseMs: 0, whilePlaying: 'release' } } });
    for (const [i, file] of [song(), song('b.wav', 2)].entries()) {
      p.importer.importFile(file);
      await until('segment 2', () => p.w.segments.length === 6 * i + 2);
      p.store.set('transport', { state: 'playing' });
      await until('the pause', () => p.label() === 'Paused while you play');
      assert.equal(p.w.ops.filter((op) => op === 'sep/release').length, 2 * i + 1);
      p.store.set('transport', { state: 'stopped' });
      await p.importer.whenIdle();
    }
    assert.deepEqual([p.w.made, p.w.alive, p.store.get('library').map((r) => r.status)], [1, 1, ['ready', 'ready']]);
    assert.deepEqual(p.w.segments, [0, 1, 2, 3, 4, 5, 0, 1, 2, 3, 4, 5]);
  });

  test('a hidden page also stops the analysis, between two runs of a model', async () => {
    const p = await page();
    p.w.hooks.stageA = (_, run) => { if (run === 0) p.show('hidden'); };
    p.importer.importFile(song());
    await until('the pause', () => p.label() === 'Paused in the background');
    await pause(30);
    assert.deepEqual([p.w.runs, p.w.segments.length, await p.locked()], [1, 0, false]);
    p.show('visible');
    await p.importer.whenIdle();
    assert.deepEqual([p.w.runs, p.w.made, p.row().status], [3 * RUNS, 1, 'ready'], 'no run twice');
  });

  for (const [name, over] of [['', {}], [', Safari before 27.3', { beforeSafari273: true, limits: { ...LIMITS.low, hiddenPauseMs: 0, whilePlaying: 'release' } }]]) {
    test(`Play in the last moment of stage A${name}: its result counts, the worker makes room, and stage B runs later`, async () => {
      const p = await page({ over });
      p.w.hooks.stageA = async (_, run) => {
        if (run < RUNS - 1) return;
        p.store.set('transport', { state: 'playing' });
        await pause(10);
      };
      p.importer.importFile(song());
      await until('the pause', () => p.label() === 'Paused while you play');
      assert.deepEqual([p.w.alive, p.w.ops.at(-1), p.w.runs], over.beforeSafari273 ? [1, 'sep/release', RUNS] : [0, 'end', RUNS]);
      p.store.set('transport', { state: 'stopped' });
      await p.importer.whenIdle();
      assert.deepEqual([p.w.runs, p.row().status], [3 * RUNS, 'ready']);
    });
  }

  test('Play in the last segment: the worker does not stay while the song plays', async () => {
    const p = await page();
    p.w.hooks.segment = async (k) => {
      if (k < SEGMENTS - 1) return;
      p.store.set('transport', { state: 'playing' });
      await pause(10);
    };
    p.importer.importFile(song());
    await until('the pause', () => p.job()?.stage === 'analyze-b' && p.label() === 'Paused while you play');
    assert.equal(p.w.alive, 0);
    p.store.set('transport', { state: 'stopped' });
    await p.importer.whenIdle();
    assert.deepEqual([p.w.segments, p.row().status], [[0, 1, 2, 3, 4, 5], 'ready']);
  });

  test('Safari before 27.3: a pause of one import does not stay for the next', async (t) => {
    const over = { beforeSafari273: true, phone: false, limits: { ...LIMITS.mid, hiddenPauseMs: 0 } };
    const other = async (p) => {
      t.after(() => p.importer.cancelAll());
      p.importer.importFile(song('b.wav', 2));
      await until('the second song', () => p.store.get('library').some((r) => r.title === 'b' && r.status === 'ready'));
      assert.equal(p.w.made, 1);
    };
    /** Cancel while a song plays, and import another one after it. */
    const cancelled = async (hooks) => {
      const p = await page({ tier: 'mid', over });
      const play = () => p.store.set('transport', { state: 'playing' });
      Object.assign(p.w.hooks, hooks(play));
      p.importer.importFile(song());
      await until('the pause', () => p.label() === 'Paused while you play');
      await p.importer.cancel(p.job().jobId);
      p.w.hooks = {};
      p.store.set('transport', { state: 'stopped' });
      await other(p);
    };
    await cancelled((play) => ({ stageA: (_, run) => { if (run === 0) play(); } }));
    await cancelled((play) => ({ segment: (k) => { if (k === 1) play(); } }));
    // Hidden during the last segment, after which the worker waits for nothing.
    const p = await page({ tier: 'mid', over });
    p.w.hooks.segment = async (k) => { if (k === SEGMENTS - 1) p.show('hidden'); };
    p.importer.importFile(song());
    await until('the pause', () => p.label() === 'Paused in the background');
    p.w.hooks = {};
    p.show('visible');
    await p.importer.whenIdle();
    await other(p);
  });

  test('a large tablet only waits while a song plays, and may keep that song open', async () => {
    const p = await page({ tier: 'mid', over: { phone: false } });
    p.importer.importFile(song());
    await until('segment 2', () => p.w.segments.length === 2);
    const letGo = holdPlaying('session', 200 * 2 ** 20);
    p.store.set('transport', { state: 'playing' });
    await until('the pause', () => p.label() === 'Paused while you play');
    assert.deepEqual([p.w.alive, p.w.ops.includes('sep/release')], [1, false]);
    p.store.set('transport', { state: 'stopped' });
    await p.importer.whenIdle();
    letGo();
    assert.deepEqual([p.w.made, p.w.closed, p.row().status], [1, 0, 'ready']);
  });

  test('a large open song keeps the import waiting until the user goes on, which closes it', async () => {
    const p = await page();
    p.importer.importFile(song());
    await until('segment 1', () => p.w.segments.length === 1);
    p.store.set('song', { songId: 'other' });
    p.w.letGo = holdPlaying('session', 200 * 2 ** 20);
    await until('the offer', () => p.job()?.songOpen);
    assert.equal(p.w.alive, 0);
    await p.importer.continueJob(p.job().jobId);
    await p.importer.whenIdle();
    assert.deepEqual([p.w.closed, p.row().status], [1, 'ready']);
  });

  test('a new import closes the open song first on a phone', async () => {
    const p = await page();
    p.store.set('song', { songId: 'other' });
    await finish(p);
    assert.equal(p.w.closed, 1);
  });

  test('Android: a hidden import goes on for 45 s before it pauses, and a short look at another app does not count', async (t) => {
    const limits = { ...LIMITS.low, hiddenPauseMs: 45000 };
    setDevice(device('low', { ios: false, android: true, webkit: false, limits }));
    globalThis.document = Object.assign(new EventTarget(), { visibilityState: 'visible' });
    const show = (state) => { document.visibilityState = state; document.dispatchEvent(new Event('visibilitychange')); };
    const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((go) => { setImmediate(go); }); };
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const life = new Lifecycle({ store: createStore({ transport: { state: 'stopped' } }), limits });
    const log = [];
    const { promise, resolve } = Promise.withResolvers();
    const work = life.heavy({ kind: 'separation', start: () => promise, hold: async (paused, why) => { log.push(paused && why); } }, { signal: new AbortController().signal });
    await settle();
    show('hidden');
    t.mock.timers.tick(44999);
    show('visible');
    show('hidden');
    t.mock.timers.tick(44999);
    await settle();
    assert.deepEqual(log, []);
    t.mock.timers.tick(1);
    await settle();
    assert.deepEqual(log, ['hidden']);
    show('visible');
    await settle();
    assert.deepEqual(log, ['hidden', false]);
    resolve('ok');
    assert.equal(await work, 'ok');
  });

  test('the Mixer gets the lock after the segment, and the import waits for it', async () => {
    const p = await page();
    p.importer.importFile(song());
    await until('segment 1', () => p.w.segments.length === 1);
    const load = Promise.withResolvers();
    let at = null;
    const mixer = withHeavyLock('mixer-load', () => { at = p.w.segments.length; return load.promise; });
    await until('the Mixer loads', () => at !== null);
    assert.ok(at <= 3, `after ${at} segments`);
    await until('the label', () => p.label() === 'Waiting for the Mixer');
    assert.equal(p.w.alive, 0, 'the model made room');
    await pause(20);
    assert.equal(p.w.segments.length, at);
    load.resolve();
    await mixer;
    await p.importer.whenIdle();
    assert.deepEqual(p.w.segments, [0, 1, 2, 3, 4, 5]);
  });

  test('another tab has the lock: the import says what to do, and the screen may go off', async () => {
    const p = await page();
    const tab = Promise.withResolvers();
    void navigator.locks.request('equalization-heavy-work', () => tab.promise);
    p.importer.importFile(song());
    await until('the wait', () => p.label() === 'Waiting for another tab. Close it to go on here.');
    assert.equal(p.job().status, 'paused');
    tab.resolve();
    await p.importer.whenIdle();
    assert.equal(p.row().status, 'ready');
  });

  test('the card says when the full mix can be played, also after Resume', async () => {
    let left;
    for (const when of ['at first', 'after Resume']) {
      const p = await page(left);
      p.w.hooks.segment = () => new Promise(() => {});
      if (left) await p.importer.continueJob(p.row().songId);
      else p.importer.importFile(song());
      await until('the separation', () => p.w.ops.includes('sep/separate'));
      assert.deepEqual([when, p.row().mixReady, p.job().note], [when, true, 'You can play the full mix now: press Play beside the song.']);
      left = await die(p);
    }
  });

  test('the time to stop after a cancel counts only while the page runs', async (t) => {
    t.after(() => setHeapOwner(null));
    const p = await page({ over: { beforeSafari273: true } });
    p.w.hooks.segment = () => new Promise(() => {});
    p.importer.importFile(song());
    await until('the separation', () => p.w.ops.includes('sep/separate'));
    await pause(10);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const now = Date.now();
    const time = t.mock.method(Date, 'now', () => now);
    p.importer.cancel(p.job().jobId);
    time.mock.mockImplementation(() => now + 300000); // the phone stopped the page for some minutes
    t.mock.timers.tick(120000);
    assert.equal(p.w.alive, 1);
    time.mock.mockImplementation(() => now + 420000);
    t.mock.timers.tick(120000);
    assert.equal(p.w.alive, 0);
  });

  test('the Mixer takes the lock when nobody has it: the model of the import makes room all the same', async () => {
    const until1 = (p) => until('segment 1', () => p.w.segments.length === 1);
    const cases = [
      ['between two steps', async (p) => {
        const free = Promise.withResolvers();
        const off = p.store.subscribe('imports', () => { if (p.job()?.stages['analyze-a'].state === 'done') free.resolve(); });
        p.importer.importFile(song());
        await free.promise;
        off();
      }, 0],
      ['while the page is hidden', async (p) => {
        p.importer.importFile(song());
        await until1(p);
        p.show('hidden');
        await until('the pause', async () => p.label() === 'Paused in the background' && !await p.locked());
      }, 0],
      ['on a tablet with room for both', async (p) => {
        p.importer.importFile(song());
        await until1(p);
        p.show('hidden');
        await until('the pause', async () => p.label() === 'Paused in the background' && !await p.locked());
      }, 1, 'mid'],
    ];
    for (const [name, toFree, alive, tier = 'low'] of cases) {
      const p = await page({ tier });
      await toFree(p);
      const split = Promise.withResolvers();
      const mixer = withHeavyLock('mixer-split', () => split.promise);
      p.show('visible');
      await until(`${name}: the label`, () => p.label() === 'Waiting for the Mixer');
      await pause(20);
      assert.equal(p.w.alive, alive, name);
      split.resolve();
      await mixer;
      await p.importer.whenIdle();
      assert.deepEqual([p.w.segments, p.row().status], [[0, 1, 2, 3, 4, 5], 'ready'], name);
    }
  });

  test('the Mixer splits: a repair says what it waits for', async () => {
    const p = await page();
    await finish(p);
    const { songId } = p.row();
    await p.songs.patch(songId, { analysis: { stageB: 'failed' } });
    const split = Promise.withResolvers();
    const mixer = withHeavyLock('mixer-split', () => split.promise);
    const told = [];
    const repair = p.importer.repair(songId, { onWait: (why) => told.push(why) });
    await until('the wait', () => told.length);
    split.resolve();
    await mixer;
    assert.equal((await repair).stageB, 'done');
    assert.deepEqual(told, ['Waiting for the Mixer', null]);
  });

  test('a self-test waits for the Mixer too', async () => {
    const p = await page();
    const load = Promise.withResolvers();
    const mixer = withHeavyLock('mixer-load', () => load.promise);
    let locked = null;
    const run = p.importer.exclusive('Self-test', async () => { locked = await p.locked(); return 'done'; });
    await pause(20);
    const early = locked;
    load.resolve();
    await mixer;
    assert.deepEqual([early, await run, locked, await p.locked()], [null, 'done', true, false]);
  });

  test('an import that comes while the Mixer works says so before it decodes', async () => {
    const p = await page();
    const load = Promise.withResolvers();
    const mixer = withHeavyLock('mixer-split', () => load.promise);
    p.importer.importFile(song());
    await until('the label', () => p.label() === 'Waiting for the Mixer');
    assert.deepEqual([p.job().stage, p.store.get('library').length], ['decode', 0]);
    load.resolve();
    await mixer;
    await p.importer.whenIdle();
    assert.equal(p.row().status, 'ready');
  });

  test('cancelling a paused import ends it at once and keeps its segments', async () => {
    const p = await page();
    p.importer.importFile(song());
    await until('segment 2', () => p.w.segments.length === 2);
    p.show('hidden');
    await until('the pause', () => p.label() === 'Paused in the background');
    await p.importer.cancel(p.job().jobId);
    assert.deepEqual([p.w.alive, p.row().status, p.job()], [0, 'cancelled', undefined]);
    p.show('visible');
    p.importer.resume(p.row().songId);
    await pause();
    await p.importer.whenIdle();
    assert.deepEqual(p.w.segments, [0, 1, 2, 3, 4, 5]);
  });

  test('the analysis of the open song goes first, in the import worker', async () => {
    const p = await page({ tier: 'mid', over: { phone: false } });
    await finish(p);
    const first = p.row().songId;
    p.importer.importFile(song('b.wav', 2));
    await until('segment 2', () => p.w.segments.length === 8);
    const ran = p.w.segments.length;
    const { ran: did } = await p.importer.repair(first, { stem: 'bass' });
    assert.deepEqual(did, ['follower-ref']);
    assert.ok(p.w.segments.length <= ran + 1);
    await p.importer.whenIdle();
    assert.deepEqual(p.w.segments.slice(6), [0, 1, 2, 3, 4, 5]);
    assert.deepEqual(p.store.get('library').map((r) => r.status), ['ready', 'ready']);
  });

  test('Cancel of an import that waits for that analysis does not end it, however long it takes', async (t) => {
    const p = await page();
    await finish(p);
    const { songId } = p.row();
    await p.songs.patch(songId, { analysis: { stageB: 'failed' } });
    p.importer.importFile(song('b.wav', 2));
    await until('segment 2', () => p.w.segments.length === SEGMENTS + 2);
    p.w.hooks.stageB = () => pause(20);
    const repair = p.importer.repair(songId);
    const b = Object.values(p.store.get('imports')).find((j) => j.title === 'b');
    await until('the pause', () => p.store.get(`imports.${b.jobId}`).stages.separate.label === 'Paused for the open song');
    // The grace of a cancelled job, 20 s, passes at once.
    const { setTimeout: real } = globalThis;
    t.after(() => { globalThis.setTimeout = real; });
    globalThis.setTimeout = (fn, ms) => real(fn, ms === 20000 ? 5 : ms);
    await p.importer.cancel(b.jobId);
    await repair;
    assert.deepEqual([p.w.alerts, (await p.songs.get(songId)).analysis.stageB], [[], 'done']);
  });

  test('Safari before 27.3: Cancel gives the only worker 120 s for its segment', async (t) => {
    const p = await page({ over: { beforeSafari273: true } });
    p.w.hooks.segment = (k) => (k === 1 ? pause(40) : undefined);
    p.importer.importFile(song());
    await until('segment 1', () => p.w.segments.length === 1);
    await pause(6);
    const { setTimeout: real } = globalThis;
    t.after(() => { globalThis.setTimeout = real; });
    globalThis.setTimeout = (fn, ms) => real(fn, ms === 20000 ? 5 : ms === 120000 ? 30 : ms);
    const slow = p.importer.cancel(p.job().jobId);
    await pause(15);
    assert.equal(p.w.alive, 1, 'still there when others are ended');
    await slow;
    assert.equal(p.w.alive, 0, 'one that does not answer goes in the end');
  });

  test('a song that opens waits until the segment is saved and the model is gone', async () => {
    const p = await page();
    assert.equal(await p.importer.makeRoom(), undefined, 'no import');
    p.importer.importFile(song());
    await until('segment 1', () => p.w.segments.length === 1);
    const letGo = holdPlaying('session', 200 * 2 ** 20);
    await p.importer.makeRoom();
    assert.deepEqual([p.w.alive, p.w.ops.slice(-2)], [0, ['sep/release', 'end']]);
    letGo();
    await p.importer.whenIdle();
    // A small song, and any song on a large tablet, stays beside the import.
    for (const [tier, mb] of [['low', 20], ['mid', 200]]) {
      const q = await page({ tier, over: { phone: false } });
      q.importer.importFile(song());
      await until('segment 1', () => q.w.segments.length === 1);
      const go = holdPlaying('session', mb * 2 ** 20);
      await q.importer.makeRoom();
      assert.ok(q.w.segments.length < SEGMENTS && q.w.alive === 1, tier);
      await q.importer.whenIdle();
      go();
    }
  });

  test('a song that opens between two steps: the model of the first one makes room too', async () => {
    const p = await page();
    let letGo;
    p.store.subscribe('imports', () => {
      if (p.job()?.stages.separate.state === 'done') letGo ??= holdPlaying('session', 200 * 2 ** 20);
    });
    p.importer.importFile(song());
    await until('the pause', () => p.job()?.stage === 'analyze-b' && p.label() === 'Paused while a song is open');
    await until('the end of the worker', () => p.w.alive === 0);
    letGo();
    await p.importer.whenIdle();
    assert.deepEqual([p.w.segments, p.row().status], [[0, 1, 2, 3, 4, 5], 'ready']);
  });

  test('the lock is taken away while the Mixer waits: the next import does not wait for the Mixer', async () => {
    const p = await page();
    let mixer;
    p.w.hooks.segment = (k) => {
      if (k !== 1) return;
      mixer = withHeavyLock('mixer-load', () => 'loaded');
      void navigator.locks.request('equalization-heavy-work', { steal: true }, () => {});
    };
    p.importer.importFile(song());
    await until('the end', () => p.job()?.status === 'failed');
    assert.equal(await mixer, 'loaded');
    p.w.hooks = {};
    p.importer.resume(p.row().songId);
    await until('the song', () => p.row().status === 'ready');
  });

  test('models that are gone are asked for before the analysis of the open song too', async () => {
    const missing = [];
    const p = await page({ missing });
    await finish(p);
    const { songId } = p.row();
    await p.songs.patch(songId, { analysis: { stageB: 'failed' } });
    missing.push('chordmini');
    const ops = p.w.ops.length;
    const repair = p.importer.repair(songId);
    await until('the question', () => p.job()?.question);
    assert.deepEqual(p.job().question.options.map((o) => o.label), ['Continue (17 MB)']);
    assert.deepEqual(p.w.alerts, ['The analysis of “a” needs a download. Go on with it in Songs.']);
    assert.equal(p.w.ops.length, ops);
    p.importer.answer(p.job().jobId, null);
    assert.deepEqual((await repair).ran, ['stage-b']);
  });

  test('the chord models do not arrive: Songs offers Resume, which gets them', async () => {
    const p = await page();
    p.w.hooks.stageB = () => { throw Object.assign(new Error('the download stopped'), { name: 'ModelFetchError' }); };
    p.importer.importFile(song());
    await until('the end', () => p.job()?.status === 'failed');
    assert.deepEqual([p.job().error, p.row().status], ['the download stopped', 'incomplete']);
    p.w.hooks = {};
    p.importer.resume(p.row().songId);
    await until('the song', () => p.row().status === 'ready');
    assert.deepEqual([p.w.segments.length, (await p.songs.get(p.row().songId)).analysis.stageB], [SEGMENTS, 'done']);
    // Any other fault leaves a song that plays without chords.
    p.w.hooks.stageB = () => { throw new Error('x'); };
    await finish(p, song('b.wav', 2));
    const b = p.store.get('library').find((r) => r.title === 'b');
    assert.deepEqual([b.status, (await p.songs.get(b.songId)).analysis.stageB], ['ready', 'failed']);
  });

  test('memory runs out: at once the lighter model in a new worker, and it is remembered', async () => {
    const p = await page();
    p.w.hooks.segment = (k, modelId) => { if (k === 2 && modelId === 'htdemucs6s') throw Object.assign(new Error('low'), { name: 'LowMemoryError' }); };
    p.importer.importFile(song());
    await until('the note', () => p.job().note === 'This device ran out of memory while splitting. It goes on with the lighter model.');
    await p.importer.whenIdle();
    const m = await p.songs.get(p.row().songId);
    assert.deepEqual([m.separation.modelId, p.w.made, p.stored.get(LS.rung)], ['scnet4', 2, 'cpu4']);
    assert.ok(![...p.files.keys()].some((f) => f.includes('htdemucs6s')), 'the files of the first model are gone');
  });

  test('the memory does not take the download: the lighter model in the same worker', async () => {
    for (const beforeSafari273 of [false, true]) {
      const p = await page({ over: { beforeSafari273 } });
      p.w.hooks.fetch = (rung) => { if (rung === 'cpu6') throw Object.assign(new Error('low'), { name: 'LowMemoryError', workerSpent: false }); };
      await finish(p);
      assert.deepEqual([(await p.songs.get(p.row().songId)).separation.modelId, p.w.made, p.stored.get(LS.rung)], ['scnet4', 1, 'cpu4']);
    }
  });

  test('memory runs out in Safari before 27.3: a reload would not help, a new tab does', async () => {
    const p = await page({ over: { beforeSafari273: true } });
    p.w.hooks.segment = () => { throw Object.assign(new Error('low'), { name: 'LowMemoryError' }); };
    p.importer.importFile(song());
    await until('the end', () => p.job()?.status === 'failed');
    const full = 'This device ran out of memory while splitting. Close this tab and open the site again, then press Resume.';
    assert.equal(p.job().error, `${full} It goes on with the lighter model.`);
    assert.deepEqual([p.w.made, p.stored.get(LS.rung)], [1, 'cpu4']);
    // Without a lighter model the song stays one full mix, and a later import does not promise one.
    const last = await page({ over: { beforeSafari273: true }, stored: new Map([[LS.rung, 'cpu4']]) });
    last.w.hooks.segment = p.w.hooks.segment;
    await finish(last);
    assert.deepEqual([last.row().skipped, last.row().mixReady], [true, true]);
    last.importer.importFile(song('b.wav', 2));
    await until('the end', () => last.job()?.status === 'failed');
    assert.equal(last.job().error, full);
    const next = await page({ over: { beforeSafari273: true }, files: p.files, stored: p.stored });
    next.importer.resume(p.row().songId);
    await pause();
    await next.importer.whenIdle();
    assert.equal((await next.songs.get(p.row().songId)).separation.modelId, 'scnet4');
  });

  test('in Safari before 27.3 only one of the import and the Mixer gives a model its memory in a page', async (t) => {
    const p = await page({ over: { beforeSafari273: true } });
    t.after(() => { setDevice(device('low', { beforeSafari273: true })); setHeapOwner(null); setDevice(null); });
    setHeapOwner('mixer');
    p.importer.importFile(song());
    await until('the end', () => p.job()?.status === 'failed');
    assert.equal(p.job().error, 'Close this tab and open the site again, then press Resume.');
    assert.deepEqual([p.w.inits, heapOwner()], [[], 'mixer']);
    setHeapOwner(null);
    await p.importer.continueJob(p.row().songId);
    await p.importer.whenIdle();
    assert.deepEqual([p.row().status, heapOwner()], ['ready', 'import']);
  });

  /** Let the page die: what is stored stays as it is now. */
  const die = async (p) => {
    const files = new Map(p.files);
    const stored = new Map(p.stored);
    const gone = p.importer.cancelAll();
    p.kill();
    await gone;
    return { files, stored };
  };

  test('the page dies in the decode: the file is offered no more, only its length is told', async () => {
    const p = await page();
    const held = Promise.withResolvers();
    globalThis.OfflineAudioContext = class { decodeAudioData() { return held.promise; } };
    p.importer.importFile(song());
    await until('the decode', () => p.attempt()?.step === 'decode' && [...p.files.values()].some((f) => typeof f === 'string' && f.includes('"decoding":true')));
    const left = { files: new Map(p.files), stored: new Map(p.stored) };
    held.resolve({ length: 1, numberOfChannels: 1, getChannelData: () => new Float32Array(1) });
    await p.importer.whenIdle();
    const next = await page(left);
    const [row] = next.importer.resumable();
    assert.deepEqual([row.title, row.killed, typeof row.seconds], ['a', 'decode', 'number']);
    await next.importer.continueJob(row.inboxId);
    assert.deepEqual([next.job(), next.killed()], [undefined, undefined]);
    await next.importer.discard(row.inboxId);
    assert.equal(inbox(next.files).length, 0);
  });

  test('a page that is closed before the song exists offers the file again', async () => {
    const p = await page();
    const load = Promise.withResolvers();
    const mixer = withHeavyLock('mixer-load', () => load.promise);
    p.importer.importFile(song('Tune.wav'));
    await until('the wait', () => p.label() === 'Waiting for the Mixer');
    const left = await die(p);
    load.resolve();
    await mixer;
    const next = await page(left);
    const [row] = next.importer.resumable();
    assert.deepEqual([row.title, row.killed, row.songId], ['Tune', null, null]);
    await next.importer.continueJob(row.inboxId);
    assert.deepEqual(next.importer.resumable(), []);
    await next.importer.whenIdle();
    assert.deepEqual([next.row().status, next.row().title, inbox(next.files).length], ['ready', 'Tune', 0]);
  });

  test('the page dies in the separation: one tap goes on with the lighter model, without another decode', async () => {
    const p = await page();
    p.importer.importFile(song());
    await until('segment 3', () => p.w.segments.length === 3);
    assert.deepEqual([p.attempt().step, p.attempt().rung], ['separation', 'cpu6']);
    const next = await page(await die(p));
    assert.equal(next.killed().step, 'separation');
    const [row] = next.importer.resumable();
    assert.deepEqual([row.killed, row.lighter], ['separation', true]);
    globalThis.OfflineAudioContext = undefined;
    await next.importer.continueJob(row.songId);
    await next.importer.whenIdle();
    assert.equal((await next.songs.get(row.songId)).separation.modelId, 'scnet4');
    assert.deepEqual([next.row().status, next.killed(), next.stored.get(LS.rung)], ['ready', undefined, 'cpu4']);
    assert.ok(!next.w.ops.includes('an/stage-a'), 'stage A was done');
  });

  test('six stems in Settings after a death with them: they are tried again, at once and for good', async () => {
    const p = await page();
    p.importer.importFile(song());
    await until('segment 1', () => p.w.segments.length === 1);
    const next = await page(await die(p));
    const { songId } = next.row();
    next.set('modelPolicy', 'htdemucs6s');
    await next.importer.refreshLibrary();
    assert.deepEqual([next.killed(), next.importer.resumable()[0].killed], [undefined, null]);
    await next.importer.continueJob(songId);
    await next.importer.whenIdle();
    assert.deepEqual([(await next.songs.get(songId)).separation.modelId, next.stored.get(LS.rung)], ['htdemucs6s', undefined]);
  });

  test('the page dies in the last way to separate: the song stays one full mix, and so does the next one', async () => {
    const p = await page({ stored: new Map([[LS.rung, 'cpu4']]) });
    p.importer.importFile(song());
    await until('segment 1', () => p.w.segments.length === 1);
    assert.equal(p.attempt().rung, 'cpu4');
    const next = await page(await die(p));
    assert.deepEqual([next.row().skipped, next.row().mixReady, next.importer.canSplit, next.importer.resumable()], [true, true, false, []]);
    await finish(next, song('b.wav', 2));
    assert.deepEqual([next.w.segments, next.store.get('library').map((r) => r.skipped), next.killed()?.rung], [[], [true, true], 'cpu4']);
    // "Separate anyway"
    await next.importer.continueJob(next.row().songId);
    await next.importer.whenIdle();
    assert.deepEqual([next.row().status, next.killed(), next.importer.canSplit], ['ready', undefined, true]);
  });

  test('the page dies in the last way to separate: Resume of another song that was cancelled does not take it', async () => {
    const p = await page({ stored: new Map([[LS.rung, 'cpu4']]) });
    p.importer.importFile(song());
    await until('segment 1', () => p.w.segments.length === 1);
    const { songId } = p.row();
    await p.importer.cancelSong(songId);
    await p.importer.whenIdle();
    const n = p.w.segments.length;
    p.importer.importFile(song('b.wav', 2));
    await until('segment 1 of the other song', () => p.w.segments.length === n + 1);
    const next = await page(await die(p));
    assert.deepEqual([next.row().songId, next.row().status, next.row().skipped, next.importer.canSplit], [songId, 'cancelled', false, false]);
    await next.importer.continueJob(songId);
    await next.importer.whenIdle();
    assert.deepEqual([next.w.segments, next.row().skipped, next.row().mixReady, next.killed()?.rung], [[], true, true, 'cpu4']);
  });

  test('the page dies in the analysis: once more with less, then the song stays without', async () => {
    const p = await page();
    const hang = () => new Promise(() => {});
    p.w.hooks.stageA = hang;
    p.importer.importFile(song());
    await until('stage A', () => p.attempt()?.step === 'analysis' && p.w.ops.includes('an/stage-a'));
    let next = await page(await die(p));
    const { songId } = next.row();
    next.w.hooks.stageA = hang;
    await next.importer.continueJob(songId);
    await until('stage A again', () => next.w.ops.includes('an/stage-a'));
    const careful = next.w.inits.find((a) => a.linkseg);
    assert.deepEqual([careful.numThreads, careful.linkseg.whole, careful.linkseg.window], [1, 0, 0]);
    next = await page(await die(next));
    assert.equal(next.killed().count, 2);
    assert.equal(next.row().error, NO_ANALYSIS);
    // The stems do not need it.
    await next.importer.continueJob(songId);
    await next.importer.whenIdle();
    let m = await next.songs.get(songId);
    assert.deepEqual([m.separation.status, m.analysis.error, next.w.ops.includes('an/stage-a')], ['done', NO_ANALYSIS, false]);
    assert.equal(next.w.said.at(-1), 'The stems of “a” are ready, but this device could not find its bars and chords.');
    await assert.rejects(next.importer.repair(songId), { message: NO_ANALYSIS });
    // "Try again"
    assert.deepEqual(next.importer.resumable().map((r) => r.songId), [songId]);
    const inits = next.w.inits.length;
    await next.importer.continueJob(songId);
    await next.importer.whenIdle();
    assert.equal(next.w.inits[inits].numThreads, 1, 'still the careful way');
    m = await next.songs.get(songId);
    assert.deepEqual([m.analysis.status, m.analysis.stageB, next.row().status, next.killed()], ['done', 'done', 'ready', undefined]);
  });

  test('without bars and not separated: "Try again" is for the bars alone, in the careful way', async () => {
    for (const [tier, missing] of [['mini', []], ['low', ALL]]) {
      const p = await page({ tier, missing: [...missing] });
      const answer = async (on) => {
        await until('the question or the end', () => on.job()?.question || !on.job());
        if (on.job()) on.importer.answer(on.job().jobId, null);
      };
      const hang = () => new Promise(() => {});
      p.w.hooks.stageA = hang;
      p.importer.importFile(song());
      if (missing.length) await answer(p);
      await until('stage A', () => p.w.ops.includes('an/stage-a'));
      let next = await page({ tier, ...await die(p) });
      const { songId } = next.row();
      next.w.hooks.stageA = hang;
      await next.importer.continueJob(songId);
      await until('stage A again', () => next.w.ops.includes('an/stage-a'));
      next = await page({ tier, missing: [...missing], ...await die(next) });
      await next.importer.continueJob(songId);
      if (missing.length) await answer(next);
      await next.importer.whenIdle();
      assert.deepEqual([next.row().skipped, next.row().mixReady, next.row().error, next.w.ops.includes('an/stage-a')], [true, true, NO_ANALYSIS, false], tier);
      // "Try again", while the song is open
      next.store.set('song', { songId, mixOnly: true });
      const inits = next.w.inits.length;
      await next.importer.continueJob(songId);
      if (missing.length) {
        await until('the question', () => next.job()?.question);
        assert.deepEqual([next.job().question.options.map((o) => o.rung), next.job().question.text], [[null], 'Session Musician has to download its models once.']);
        next.importer.answer(next.job().jobId, null);
      }
      await next.importer.whenIdle();
      assert.deepEqual([next.w.inits[inits].numThreads, next.w.closed, next.w.segments], [1, 1, []], `${tier}: careful, without the open song, and no separation`);
      assert.deepEqual([next.row().skipped, next.row().mixReady, next.row().error, next.killed()], [true, true, undefined, undefined], tier);
      assert.ok((await next.songs.loadAnalysis(songId)).chords);
      // "Separate anyway" comes after it.
      await next.importer.continueJob(songId);
      if (missing.length) {
        await until('the question', () => next.job()?.question);
        next.importer.answer(next.job().jobId, 'cpu4');
      }
      await next.importer.whenIdle();
      assert.deepEqual([next.row().status, next.row().modelId], ['ready', 'scnet4'], tier);
    }
  });

  test('"Try again" that is cancelled or fails leaves the full mix, and a page closed in it still goes the careful way', async () => {
    const hang = () => new Promise(() => {});
    let p = await page({ tier: 'mini' });
    p.importer.importFile(song());
    p.w.hooks.stageA = hang;
    for (let deaths = 0; deaths < 2; deaths++) {
      await until('stage A', () => p.w.ops.includes('an/stage-a'));
      p = await page({ tier: 'mini', ...await die(p) });
      p.w.hooks.stageA = hang;
      await p.importer.continueJob(p.row().songId);
    }
    await p.importer.whenIdle();
    const { songId } = p.row();
    const state = () => [p.row().skipped, p.row().mixReady, p.row().error, p.killed().count];
    const wait = (signal) => new Promise((_, no) => { signal.addEventListener('abort', () => no(abortError())); });
    for (const end of [wait, () => { throw new Error('x'); }]) {
      p.w.hooks.stageA = end;
      const ops = p.w.ops.length;
      await p.importer.continueJob(songId);
      await until('stage A', () => p.w.ops.slice(ops).includes('an/stage-a'));
      if (p.job()) await p.importer.cancel(p.job().jobId);
      await until('the end', () => !p.job() || p.job().status === 'failed');
      await p.importer.whenIdle();
      assert.deepEqual(state(), [true, true, NO_ANALYSIS, 2]);
    }
    p.w.hooks.stageA = wait;
    p.importer.importFile(song('b.wav', 2));
    await p.importer.continueJob(songId);
    await p.importer.cancelSong(songId); // before its turn
    await p.importer.cancelAll();
    assert.deepEqual(state(), [true, true, NO_ANALYSIS, 2]);
    p.w.hooks.stageA = hang;
    const ops = p.w.ops.length;
    await p.importer.continueJob(songId);
    await until('stage A', () => p.w.ops.slice(ops).includes('an/stage-a'));
    const { files, stored } = await die(p);
    const { kills } = JSON.parse(stored.get('equalization.attempts'));
    stored.set('equalization.attempts', JSON.stringify({ running: {}, kills })); // closed, which is no death
    p = await page({ tier: 'mini', files, stored });
    await p.importer.continueJob(songId);
    await p.importer.whenIdle();
    assert.equal(p.w.inits[0].numThreads, 1);
    assert.deepEqual([p.row().skipped, p.row().mixReady, p.row().error, p.killed()], [true, true, undefined, undefined]);
  });

  test('a page closed in "Try again" leaves what plays without its bars playable, wherever it was', async () => {
    const hang = () => new Promise(() => {});
    for (const [tier, status] of [['mini', 'incomplete'], ['low', 'ready']]) {
      let p = await page({ tier });
      p.w.hooks.stageA = hang;
      p.importer.importFile(song());
      for (let deaths = 0; deaths < 2; deaths++) {
        await until('stage A', () => p.w.ops.includes('an/stage-a'));
        p = await page({ tier, ...await die(p) });
        p.w.hooks.stageA = hang;
        await p.importer.continueJob(p.row().songId);
      }
      await p.importer.whenIdle();
      const { songId } = p.row();
      const plays = (when) => assert.deepEqual([p.row().skipped, p.row().mixReady, p.row().error], [tier === 'mini', true, NO_ANALYSIS], `${tier}, ${when}`);
      plays('at first');
      const load = Promise.withResolvers();
      const mixer = withHeavyLock('mixer-load', () => load.promise);
      await p.importer.continueJob(songId);
      await until('the wait', () => p.label() === 'Waiting for the Mixer');
      let left = await die(p);
      load.resolve();
      await mixer;
      p = await page({ tier, ...left });
      plays('closed before its turn');
      p.w.hooks.stageA = hang;
      await p.importer.continueJob(songId);
      await until('stage A', () => p.w.ops.includes('an/stage-a'));
      p.importer.importFile(song('waits.wav', 2));
      await until('the inbox', () => inbox(p.files).length > 1);
      left = await die(p);
      left.stored.delete('equalization.attempts'); // another song went well since the page died
      const full = async () => { throw new DOMException('full', 'QuotaExceededError'); };
      p = await page({ tier, files: new Map(left.files), stored: new Map(left.stored), before: ({ songs }) => { songs.patch = full; } });
      assert.deepEqual(p.importer.resumable().map((r) => r.title), ['waits', 'a'], `${tier}, on a full disk`);
      p = await page({ tier, ...left });
      plays('closed in it');
      p.w.hooks.stageB = hang;
      await p.importer.continueJob(songId);
      await until('stage B', () => p.w.ops.includes('an/stage-b'));
      p = await page({ tier, ...await die(p) });
      plays('closed after its bars were found');
      await p.importer.continueJob(songId);
      await p.importer.whenIdle();
      assert.deepEqual([p.row().status, p.row().mixReady, p.row().error], [status, true, undefined], tier);
    }
  });

  test('a page closed in any other analysis of a separated song leaves it to do', async () => {
    const hang = () => new Promise(() => {});
    const closed = async (p) => {
      const left = await die(p);
      left.stored.delete('equalization.attempts');
      const next = await page(left);
      assert.deepEqual([next.row().status, next.row().error], ['incomplete', undefined]);
      return (await next.importer.repair(next.row().songId)).ran;
    };
    let p = await page();
    let runs = 0;
    p.w.hooks.stageB = () => { if (!runs++) throw new Error('x'); return hang(); };
    p.importer.importFile(song());
    await until('stage B after none from the full mix', () => runs === 2);
    assert.deepEqual(await closed(p), ['stage-b']);
    p = await page();
    await finish(p);
    const { songId } = p.row();
    p.files.delete(p.songs.paths(songId).analysis.join('/')); // or one of an earlier version
    p.w.hooks.stageA = hang;
    const ops = p.w.ops.length;
    p.importer.repair(songId).catch(() => {});
    await until('stage A', () => p.w.ops.slice(ops).includes('an/stage-a'));
    assert.deepEqual(await closed(p), ['stage-a', 'stage-b']);
  });

  test('the page dies in the separation of one song: the analysis of another one does not forget that', async () => {
    const p = await page();
    await finish(p);
    const { songId } = p.row();
    p.importer.importFile(song('b.wav', 2));
    await until('segment 1', () => p.w.segments.length === SEGMENTS + 1);
    const next = await page(await die(p));
    await next.importer.repair(songId, { stem: 'bass' });
    assert.equal(next.killed()?.step, 'separation');
  });

  test('the careful analysis goes well: the separation gets its threads back in a new worker', async () => {
    const p = await page();
    p.w.hooks.stageA = () => new Promise(() => {});
    p.importer.importFile(song());
    await until('stage A', () => p.w.ops.includes('an/stage-a'));
    const next = await page(await die(p));
    await next.importer.continueJob(next.row().songId);
    await next.importer.whenIdle();
    assert.deepEqual(next.w.inits.map((a) => a.numThreads), [1, 2, 2, 2]);
    assert.deepEqual([next.w.made, next.w.alive, next.row().status], [2, 0, 'ready']);
  });

  test('a full disk is tried once and named the same everywhere', async () => {
    const full = () => { throw Object.assign(new Error('x'), { name: 'QuotaExceededError' }); };
    const p = await page();
    p.w.hooks.write = (path) => { if (path.at(-1) === 'mix.s16') full(); };
    p.importer.importFile(song());
    await until('the end', () => p.job()?.status === 'failed');
    assert.equal(p.job().error, 'Not enough storage. Delete a song and press Continue.');
    assert.deepEqual(p.w.writes.map((f) => f.split('/').at(-1)).filter((f) => f === 'mix.s16').length, 1);
    p.w.hooks.write = null;
    await p.importer.continueJob(p.importer.resumable()[0].inboxId);
    await p.importer.whenIdle();
    assert.equal(p.row().status, 'ready');
    // Not even the file fits.
    p.w.hooks.write = full;
    p.importer.importFile(song('b.wav', 2));
    await until('the end', () => p.job()?.status === 'failed');
    assert.equal(p.job().error, 'Not enough storage. Delete a song and choose the file again.');
  });

  test('a disk that fills during the download: the next try asks again, and what is left of the large one goes', async () => {
    const p = await page({ missing: ALL });
    const part = modelOpfsPath(MODELS.htdemucs6s).join('/');
    p.w.hooks.fetch = (rung) => {
      if (rung !== 'cpu6') return;
      p.files.set(part, new Blob(['part']));
      throw Object.assign(new Error('x'), { name: 'QuotaExceededError' });
    };
    p.importer.importFile(song());
    for (const way of ['cpu6', 'cpu6', 'cpu4']) {
      await until(`the question before ${way}`, () => p.job()?.question);
      p.importer.answer(p.job().jobId, way);
      if (way === 'cpu4') break;
      await until('the end', () => p.job()?.status === 'failed');
      assert.equal(p.job().error, 'Not enough storage. Delete a song, or press Resume and choose a smaller download.');
      p.importer.resume(p.row().songId);
    }
    await p.importer.whenIdle();
    assert.deepEqual([p.row().status, p.row().modelId, p.files.has(part)], ['ready', 'scnet4', false]);
  });

  test('a full disk in the analysis of a song that is ready: the text names no button that is not there', async () => {
    const p = await page();
    await finish(p);
    p.w.hooks.followerRef = () => { throw Object.assign(new Error('x'), { name: 'QuotaExceededError' }); };
    await assert.rejects(p.importer.repair(p.row().songId, { stem: 'bass' }));
    assert.equal(p.job().error, 'Not enough storage. Delete a song and open this one again.');
    p.stored.set('equalization.mix', '{}');
    await assert.rejects(p.importer.repair(p.row().songId, { stem: 'bass' }));
    assert.match(p.job().error, /again\. The last mix in the Mixer takes space too\. After a reload, “Remove” there deletes it\.$/);
  });

  test('only what fits is offered, and too little space is told before the question; not in WebKit, which only guesses it', async () => {
    const asked = async (o) => {
      const p = await page({ missing: ALL, ...o });
      p.importer.importFile(song());
      await until('the question or the end', () => p.job()?.question || p.job()?.status === 'failed');
      const { question, error } = p.job();
      const options = question?.options.map((way) => way.rung);
      assert.deepEqual(p.w.ops, []);
      return { p, error, options, text: question?.text };
    };
    const over = { webkit: false };
    const all = 'Session Musician has to download its models once.';
    // Six stems of a second need 247 MB, four 43 MB.
    const { p, ...four } = await asked({ over, quota: 150e6 });
    assert.deepEqual(four, { error: undefined, options: ['cpu4', null], text: `There is not enough storage for six stems. ${all}` });
    p.importer.answer(p.job().jobId, 'cpu4');
    await p.importer.whenIdle();
    assert.deepEqual([(await p.songs.get(p.row().songId)).separation.modelId, p.stored.get(LS.rung)], ['scnet4', undefined], 'no choice to keep');
    const six = new Map([[LS.rung, 'cpu6']]);
    assert.deepEqual((await asked({ over, quota: 150e6, stored: six })).options, ['cpu4', null], 'also with an older answer');
    assert.deepEqual((await asked({ over, quota: 300e6 })).options, ['cpu6', 'cpu4', null]);
    const mix = await asked({ over, quota: 35e6 });
    assert.deepEqual([mix.options, mix.text], [[null], `There is not enough storage for the stems. ${all}`]);
    assert.deepEqual((await asked({ over, quota: 20e6 })).error,
      'Not enough storage: this song needs 29 MB, and 20 MB are free. Delete a song and press Resume.');
    const safari = await asked({ quota: 20e6 });
    assert.deepEqual([safari.options, safari.text], [['cpu6', 'cpu4', null], all]);
  });

  test('another tab takes over: the segment is saved, and nothing of the import is removed', async () => {
    const p = await page();
    p.importer.importFile(song());
    p.importer.importFile(song('b.wav', 2));
    await until('segment 2', () => p.w.segments.length === 2);
    await p.importer.save();
    const ran = p.w.segments.length;
    assert.ok(ran < SEGMENTS, `${ran} segments before the other tab had it`);
    p.w.mayWrite = false;
    await p.importer.cancelAll();
    const next = await page({ files: p.files, stored: p.stored });
    assert.deepEqual(next.importer.resumable().map((r) => [r.title, Boolean(r.inboxId)]), [['b', true], ['a', false]]);
    await next.importer.continueJob(next.row().songId);
    await next.importer.whenIdle();
    assert.deepEqual([...p.w.segments, ...next.w.segments], [0, 1, 2, 3, 4, 5], `${ran} before, the rest after`);
  });

  test('a page that may not write writes nothing', async () => {
    const p = await page();
    p.w.mayWrite = false;
    p.importer.importFile(song());
    await until('the end', async () => !p.job() || p.job().status === 'failed');
    assert.equal(p.files.size, 0);
  });

  test('other features take their kind of file', async () => {
    const p = await page();
    const got = [];
    p.importer.registerFileHandler({ accepts: (f) => f.name.endsWith('.zip'), handle: (f) => got.push(f.name) });
    const input = Object.assign(new EventTarget(), { files: [new File([], 'x.zip')], setAttribute() {}, removeAttribute() {}, showPicker() {} });
    p.importer.attach({ getElementById: (id) => (id === 'song-file' ? input : null) });
    assert.equal(input.accept, audioAccept());
    input.dispatchEvent(new Event('change'));
    await pause();
    assert.deepEqual([got, p.job()], [['x.zip'], undefined]);
    // A picker that the browser refuses keeps no screen on.
    let locks = 0;
    Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: { request: async () => { locks += 1; return Object.assign(new EventTarget(), { release: async () => { locks -= 1; } }); } } });
    Object.assign(input, { focus() {}, showPicker() { throw new DOMException('no tap', 'NotAllowedError'); } });
    p.importer.askForFile('a song');
    await pause();
    assert.equal(locks, 0);
    input.showPicker = () => {};
    p.importer.askForFile('a song');
    await pause();
    assert.equal(locks, 1);
    delete navigator.wakeLock;
    // Also while Resume waits for the original file of a song.
    p.importer.askForFile('a song');
    input.dispatchEvent(new Event('change'));
    await pause();
    assert.deepEqual(got, ['x.zip', 'x.zip']);
  });
});

describe('an import on a desktop', () => {
  test('another tab takes over while the separation waits for the song that plays: nothing is left to save', async (t) => {
    t.after(() => setDevice(null));
    setDevice(device('desktop'));
    globalThis.OfflineAudioContext = class { async decodeAudioData() { return { length: 44100, numberOfChannels: 1, getChannelData: () => new Float32Array(44100) }; } };
    const throttled = [];
    let paused = false;
    /** One segment after the other; it tells of a pause once, when that begins. */
    const separate = async ({ signal, onEvent }) => {
      for (let k = 1; ; k++) {
        await pause(2);
        onEvent({ phase: 'separate', segment: k, segments: 1000 });
        if (paused) onEvent({ phase: 'paused', segment: k, segments: 1000 });
        while (paused && !signal.aborted) await pause(1);
        if (signal.aborted) throw abortError();
      }
    };
    const worker = {
      closed: false,
      async call(op, args, o) {
        if (op === OP.SEP_THROTTLE) throttled.push(paused = args.paused);
        return op === OP.SEP_INIT ? { modelId: 'htdemucs6s', backend: 'webgpu' } : op === OP.SEP_SEPARATE ? separate(o) : { tempo: { songBpm: 120 }, sections: [] };
      },
      terminate() {},
    };
    const store = createStore({ transport: { state: 'stopped' }, imports: {}, library: [], song: null });
    const files = new Map();
    const opfs = memoryOpfs(files);
    const importer = new ImportPipeline({
      store, bus: new EventTarget(), announce() {}, settings: { get: (k) => (k === 'instrument' ? 'guitar' : undefined) }, services: { songs: new SongStore({ opfs }) },
    }, {
      opfs, mayWrite: () => true, workers: { freshWorker: () => worker, terminateWorker() {} },
      write: async (path, data) => { files.set(path.join('/'), new Blob([data])); },
    });
    const state = () => Object.values(store.get('imports'))[0]?.stages.separate.state;
    const saved = () => Promise.race([importer.save().then(() => 'saved'), pause(500)]);
    t.after(() => importer.cancelAll());
    importer.importFile(song());
    await until('the separation', () => state() === 'running');
    store.set('transport', { state: 'playing' });
    await until('the pause', () => state() === 'paused');
    assert.equal(await saved(), 'saved');
    store.set('transport', { state: 'stopped' }); // the page stops its features when the lock goes
    await pause(10);
    assert.deepEqual([throttled, state()], [[true], 'paused'], 'it does not go on for a moment');
  });
});
