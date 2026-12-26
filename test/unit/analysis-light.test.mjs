// The analysis on phones and tablets (ARCHITECTURE.md §6.5, §15.4): LinkSeg in windows of beats, the order of the
// fall-backs, a pause between runs, the ops that need no runtime, and `.s16` files read in blocks. The models are
// stand-ins; test/browser/analysis-a.html and analysis-b.html run the real ones with the profile 'light'.
// Run: node --test test/unit/analysis-light.test.mjs

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  linksegWindows, runLinkSegWindows, runLinkSegSong, LS_LIMITS, LS_CLASSES,
} from '../../js/analysis/linkseg.js';
import { analyseFromLogits } from '../../js/analysis/stage-a.js';
import { runFollowerRef } from '../../js/analysis/stage-b.js';
import { runChordMini, CHORDMINI } from '../../js/analysis/chords.js';
import { ModelFetchError } from '../../js/storage/model-cache.js';
import { validateAnalysis } from '../../js/contracts/schema.js';
import { followerRefFile } from '../../js/contracts/instruments.js';
import { MODELS, modelOpfsPath } from '../../js/contracts/models.js';
import { decodeRef } from '../../js/follow/reference.js';
import { OP } from '../../js/contracts/messages.js';
import { encodeS16, decodeS16 } from '../../js/storage/pcm-file.js';
import { importOrt } from '../../js/util/ort.js';
import { LIMITS } from '../../shared/device.js';

const MEL = 64 * 64;
const ort = { Tensor: class { constructor(type, data, dims) { Object.assign(this, { type, data, dims }); } } };

/** Mel images that carry their beat's number, so that a stand-in model knows which beats a run holds. */
const numbered = (N) => {
  const data = new Float32Array(N * MEL);
  for (let i = 0; i < N; i++) data[i * MEL] = i;
  return { data, N };
};
const boundOf = (i) => Math.sin(i / 7);
const labelOf = (i, c) => Math.cos(i / 11 + c);
const linkOf = (i, j, c) => Math.sin((i * 3 + j) / 50 + c);

/** A LinkSeg whose answer depends on the beats alone; it runs out of memory above `max` beats. */
function fakeLinkSeg(max = Infinity) {
  const runs = [];
  return {
    runs,
    async run({ mel }) {
      const N = mel.dims[0];
      runs.push(N);
      if (N > max) throw new Error('std::bad_alloc');
      const at = Array.from({ length: N }, (_, i) => mel.data[i * MEL]);
      return {
        bound: { data: Float32Array.from({ length: N - 1 }, (_, i) => boundOf(at[i])) },
        label: { data: Float32Array.from({ length: N * LS_CLASSES }, (_, k) => labelOf(at[Math.floor(k / LS_CLASSES)], k % LS_CLASSES)) },
        apred: { data: Float32Array.from({ length: N * N * 3 }, (_, k) => linkOf(at[Math.floor(k / (3 * N))], at[Math.floor(k / 3) % N], k % 3)) },
      };
    },
  };
}

describe('LinkSeg in windows of beats', () => {
  test('the plan: a window every `hop` beats, the last one ends with the song', () => {
    assert.deepEqual(linksegWindows(256, 256, 128), [0]);
    assert.deepEqual(linksegWindows(300, 256, 128), [0, 44]);
    assert.deepEqual(linksegWindows(600, 256, 128), [0, 128, 256, 344]);
    assert.deepEqual(linksegWindows(768, 384, 192), [0, 192, 384]);
    for (const [window, hop] of [[256, 128], [384, 192]]) {
      for (let N = window; N <= 1500; N += 37) {
        const starts = linksegWindows(N, window, hop);
        assert.equal(starts.at(-1) + window, N);
        assert.ok(starts.every((s, i) => i === 0 || (s > starts[i - 1] && s - starts[i - 1] <= hop)), `${N} beats`);
      }
    }
  });

  test('the join gives every beat and every pair of beats, also a pair that no window holds', async () => {
    for (const N of [64, 65, 100, 200, 223]) {
      const session = fakeLinkSeg(64);
      const progress = [];
      const out = await runLinkSegWindows(session, numbered(N), ort, { window: 64, hop: 32 }, { onRun: (...a) => progress.push(a) });
      assert.equal(out.N, N);
      assert.ok(out.bound.length === N - 1 && out.label.length === N * LS_CLASSES && out.apred.length === N * N * 3);
      const near = (v, want, what) => assert.ok(Math.abs(v - want) < 1e-5, `${N} beats, ${what}: ${v}, expected ${want}`);
      out.bound.forEach((v, i) => near(v, boundOf(i), `boundary ${i}`));
      out.label.forEach((v, k) => near(v, labelOf(Math.floor(k / LS_CLASSES), k % LS_CLASSES), `label ${k}`));
      for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) for (let c = 0; c < 3; c++) near(out.apred[3 * (i * N + j) + c], linkOf(i, j, c), `pair ${i}, ${j}`);
      assert.deepEqual(progress, session.runs.map((_, k) => [k + 1, session.runs.length]));
    }
    // 200 beats: windows at 0, 32, 64, 96, 128, 136; blocks of 32 at 0 … 160, 168, of which 15 pairs share no window
    const session = fakeLinkSeg();
    await runLinkSegWindows(session, numbered(200), ort, { window: 64, hop: 32 });
    assert.equal(session.runs.length, 6 + 15);
  });

  test('where windows overlap, the beats in the middle of a window count more than those at its edge', async () => {
    const N = 96;
    const session = {
      async run({ mel }) {
        const n = mel.dims[0];
        const edge = (i) => (Math.min(i, n - 1 - i) < 8 ? 1 : 0); // wrong near the edges of a run, 0 elsewhere
        return {
          bound: { data: Float32Array.from({ length: n - 1 }, (_, i) => edge(i)) },
          label: { data: Float32Array.from({ length: n * LS_CLASSES }, (_, k) => edge(Math.floor(k / LS_CLASSES))) },
          apred: { data: new Float32Array(n * n * 3) },
        };
      },
    };
    const { bound, label } = await runLinkSegWindows(session, numbered(N), ort, { window: 64, hop: 32 });
    for (let i = 32; i < 64; i++) assert.ok(bound[i] < 0.25 && label[i * LS_CLASSES] < 0.25, `beat ${i}: ${bound[i]}, a plain mean gives 0.5`);
    assert.equal(bound[0], 1, 'the song\'s first beat is in one window only');
  });

  test('runLinkSegSong: one run where it is allowed and works, else windows; the defaults are the desktop\'s', async () => {
    const limits = { whole: 100, window: 64, hop: 32 };
    const go = async (N, max, ...l) => {
      const session = fakeLinkSeg(max);
      const { windows } = await runLinkSegSong(session, numbered(N), ort, ...(l.length ? l : [limits]));
      return { windows, runs: session.runs };
    };
    assert.deepEqual(await go(100), { windows: false, runs: [100] });
    const over = await go(101);
    assert.ok(over.windows && over.runs.every((n) => n === 64), 'above `whole` the one run is never tried');
    const warn = console.warn;
    console.warn = () => {};
    try {
      const failed = await go(90, 64);
      assert.deepEqual([failed.windows, failed.runs[0], Math.max(...failed.runs.slice(1))], [true, 90, 64]);
      await assert.rejects(go(60, 50), /bad_alloc/, 'windows are no help for a song that fits in one');
      assert.equal(LS_LIMITS, LIMITS.desktop.linkseg);
      assert.deepEqual(await go(500, Infinity, undefined), { windows: false, runs: [500] });
    } finally {
      console.warn = warn;
    }
  });
});

describe('sections: LinkSeg, then windows, then Foote', () => {
  // 40 beats at 120 BPM over noise
  const duration = 20;
  const T = duration * 50 + 1;
  const beatL = new Float32Array(T).fill(-8);
  const downL = new Float32Array(T).fill(-8);
  for (let b = 0; b < 40; b++) {
    beatL[b * 25 + 5] = 6;
    if (b % 4 === 0) downL[b * 25 + 5] = 6;
  }
  const mix22k = new Float32Array(duration * 22050);
  for (let i = 0; i < mix22k.length; i++) mix22k[i] = ((Math.imul(i + 1, 1103515245) >>> 0) / 2 ** 32 - 0.5) * 0.2;
  const small = { whole: 1000, window: 16, hop: 8 };

  /** `analyseFromLogits` with a stand-in LinkSeg; what it did is in `log`. */
  async function analyse(session, over = {}) {
    const log = [];
    const warn = console.warn;
    console.warn = () => {};
    try {
      const res = await analyseFromLogits({
        ort, songId: 'x', mix22k, beatL, downL, duration, linkseg: small,
        getSession: async (id) => {
          log.push(`open ${id}`);
          if (session instanceof Error) throw session;
          return session;
        },
        endSession: async (id) => { log.push(`end ${id}`); },
        ...over,
      });
      assert.deepEqual(validateAnalysis(res.analysis), []);
      return { a: res.analysis, log };
    } catch (e) {
      return { e, log };
    } finally {
      console.warn = warn;
    }
  }

  test('one run over the song leaves no `info` in the analysis', async () => {
    const session = fakeLinkSeg();
    const { a, log } = await analyse(session);
    assert.equal(session.runs.length, 1);
    assert.ok(session.runs[0] >= 40);
    assert.equal(a.sectionsSource, 'linkseg');
    assert.equal(a.inputs.models.linkseg, MODELS.linkseg.sha256);
    assert.equal('info' in a, false);
    assert.deepEqual(log, ['open linkseg', 'end linkseg']);
    assert.equal('info' in (await analyse(fakeLinkSeg(), { linkseg: undefined })).a, false, 'the desktop, which sends no limits');
  });

  test('a run that fails is repeated in windows, and only then come Foote\'s sections', async () => {
    const windows = await analyse(fakeLinkSeg(16));
    assert.equal(windows.a.sectionsSource, 'linkseg');
    assert.equal(windows.a.inputs.models.linkseg, MODELS.linkseg.sha256);
    assert.deepEqual(windows.a.info, { sections: 'linkseg-windows' });
    const session = fakeLinkSeg(8);
    const foote = await analyse(session);
    assert.deepEqual(session.runs.slice(1), [16], 'the first window failed as well');
    assert.equal(foote.a.sectionsSource, 'foote');
    assert.equal(foote.a.inputs.models.linkseg, null);
    assert.deepEqual(foote.a.info, { sections: 'foote', reason: 'std::bad_alloc' });
    assert.deepEqual(foote.log, ['open linkseg', 'end linkseg'], 'the session ends after a failure too');
    const long = fakeLinkSeg(16);
    assert.deepEqual((await analyse(long, { linkseg: { whole: 16, window: 16, hop: 8 } })).a.info, { sections: 'linkseg-windows' });
    assert.equal(Math.max(...long.runs), 16);
  });

  test('limits of 0 beats switch LinkSeg off: Foote\'s sections, and no model is loaded', async () => {
    const { a, log } = await analyse(fakeLinkSeg(), { linkseg: { whole: 0, window: 0, hop: 0 } });
    assert.deepEqual(a.info, { sections: 'foote', reason: 'LinkSeg is switched off' });
    assert.deepEqual(log, ['end linkseg']);
  });

  test('a LinkSeg file that did not arrive ends the job on a phone or tablet; a desktop takes Foote\'s sections', async () => {
    const noFile = new ModelFetchError('model linkseg: download failed after 5 retries', { modelId: 'linkseg' });
    assert.equal((await analyse(noFile, { light: true })).e, noFile);
    assert.equal((await analyse(new DOMException('full', 'QuotaExceededError'), { light: true })).e.name, 'QuotaExceededError');
    assert.deepEqual((await analyse(noFile)).a.info, { sections: 'foote', reason: noFile.message });
    assert.equal((await analyse(fakeLinkSeg(8), { light: true })).a.sectionsSource, 'foote', 'a run that failed is no download');
  });

  test('a pause holds before every run, and a cancel ends the analysis there', async () => {
    const session = fakeLinkSeg(16);
    const ran = [];
    await analyse(session, { waitIfPaused: async () => { ran.push(session.runs.length); } });
    assert.deepEqual(ran, session.runs.map((_, i) => i));
    const ctrl = new AbortController();
    const stopped = fakeLinkSeg(16);
    const { e } = await analyse(stopped, {
      signal: ctrl.signal,
      waitIfPaused: async () => {
        if (stopped.runs.length < 2) return;
        ctrl.abort();
        ctrl.signal.throwIfAborted();
      },
    });
    assert.equal(e.name, 'AbortError');
    assert.equal(stopped.runs.length, 2);
  });
});

test('runChordMini waits before every run', async () => {
  const { seqLen, batch, bins, classes } = CHORDMINI;
  let runs = 0;
  const waited = [];
  const session = { inputNames: ['features'], outputNames: ['logits'], async run() { runs++; return { logits: { data: new Float32Array(batch * seqLen * classes) } }; } };
  const frames = 2 * batch * seqLen + 1;
  await runChordMini(session, new Float32Array(frames * bins), frames, ort, { waitIfPaused: async () => { waited.push(runs); } });
  assert.deepEqual(waited, [0, 1, 2]);
});

describe('the ops (workers/analysis-ops.js)', () => {
  /** @type {Map<string, Uint8Array>} */
  const files = new Map();
  const saved = ['navigator', 'fetch'].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]);
  const Memory = WebAssembly.Memory;
  const asked = [];
  /** @type {any} */ let ops;
  const ctx = { emit() {}, signal: new AbortController().signal };

  before(async () => {
    const fileHandle = (/** @type {string} */ key) => ({
      kind: 'file',
      getFile: async () => ({ size: files.get(key).length, arrayBuffer: async () => files.get(key).slice().buffer }),
      createWritable: async () => ({
        write: async (/** @type {any} */ d) => { files.set(key, typeof d === 'string' ? new TextEncoder().encode(d) : new Uint8Array(d.slice(0))); },
        close: async () => {}, abort: async () => {},
      }),
      createSyncAccessHandle: async () => ({
        getSize: () => files.get(key).length, close() {},
        read(/** @type {Uint8Array} */ buf, { at = 0 } = {}) {
          const part = files.get(key).subarray(at, at + buf.length);
          buf.set(part);
          return part.length;
        },
      }),
    });
    const dirHandle = (/** @type {string} */ path) => ({
      kind: 'directory',
      getDirectoryHandle: async (/** @type {string} */ name) => dirHandle(`${path}/${name}`),
      getFileHandle: async (/** @type {string} */ name, { create = false } = {}) => {
        if (!files.has(`${path}/${name}`) && !create) throw new DOMException(name, 'NotFoundError');
        return fileHandle(`${path}/${name}`);
      },
    });
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { storage: { getDirectory: async () => dirHandle('') } } });
    globalThis.fetch = async (url) => { asked.push(String(url)); throw new TypeError('no network in this test'); };
    ({ AN_OPS: ops } = await import('../../workers/analysis-ops.js'));
  });
  after(() => {
    for (const [k, d] of saved) if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k];
    WebAssembly.Memory = Memory;
  });

  test('the reference needs no runtime, is not held by a pause, and reads its stem in blocks', async () => {
    const frames = 3 * 65536 + 1001; // more than three blocks, and an odd rest
    const tone = (f, a) => Float32Array.from({ length: frames }, (_, i) => a * Math.sin((2 * Math.PI * f * i) / 44100) * (i % 22050 < 11025 ? 1 : 0.05));
    const stem = encodeS16([tone(196, 0.3), tone(247, 0.2)]);
    const songId = 'a'.repeat(64);
    const dir = ['songs', songId, 'analysis', 'a1'];
    const beats = Array.from({ length: 9 }, (_, i) => i * 0.5);
    const analysis = { beats, bars: [0, 4].map((b) => ({ start: b / 2, end: b / 2 + 2, beat0: b, n: 4 })), beatInBar: beats.map((_, i) => (i % 4) + 1), meter: 4, durationS: frames / 44100, intensity: null };
    files.set('/session/v1/songs/x/guitar.s16', new Uint8Array(stem));
    files.set(`/session/v1/${dir.join('/')}/analysis.json`, new TextEncoder().encode(JSON.stringify(analysis)));
    const args = { songId, modelId: 'htdemucs6s', stem: 'guitar', stemPaths: { guitar: ['songs', 'x', 'guitar.s16'] }, frames, sr: 44100, dir };

    assert.deepEqual(await ops[OP.AN_THROTTLE]({ paused: true }, ctx), {});
    const res = await ops[OP.AN_FOLLOWER_REF](args, ctx);
    assert.deepEqual(await ops[OP.AN_THROTTLE]({ paused: false }, ctx), {});
    assert.deepEqual(asked, []);

    // the same reference from the stem's two float channels, read at once
    /** @type {any} */ let whole = null;
    const ref = (/** @type {Uint8Array} */ bytes) => {
      const r = decodeRef(bytes);
      delete r.meta.createdAt;
      return r;
    };
    const want = await runFollowerRef(/** @type {any} */ ({
      ...args, analysisA: analysis, readStem: () => decodeS16(stem, frames), writeFile: async (_, data) => { whole = data; },
    }));
    assert.deepEqual(res, want);
    const written = files.get(`/session/v1/${dir.join('/')}/${followerRefFile(44100, 'htdemucs6s', 'guitar')}`);
    assert.deepEqual(ref(written.slice().buffer), ref(whole));

    files.set('/session/v1/songs/x/guitar.s16', new Uint8Array(stem).subarray(0, 1000));
    await assert.rejects(ops[OP.AN_FOLLOWER_REF](args, ctx), /has 1000 bytes/);
  });

  test('a pause and a cancel reach an analysis while its models run', async () => {
    const seconds = 16;
    const mixPath = ['songs', 'x', 'mix.s16'];
    files.set(`/session/v1/${mixPath.join('/')}`, new Uint8Array(encodeS16([0, 1].map(() => new Float32Array(seconds * 44100)))));
    for (const { bytes, sha256, id } of [MODELS.beatthis, MODELS.linkseg]) {
      const path = `/session/v1/${modelOpfsPath(id).join('/')}`;
      files.set(path, new Uint8Array(bytes));
      files.set(`${path}.json`, new TextEncoder().encode(JSON.stringify({ sha256, bytes })));
    }
    // Models that answer at once, as a run of the plain build does: only microtasks lie between two runs. `after` tells
    // the event loop about a run, so what it starts arrives like a message to the worker.
    /** @type {string[]} */ let runs = [];
    let after = (/** @type {string} */ _) => {};
    const ran = (/** @type {string} */ id) => {
      runs.push(id);
      setImmediate(after, id);
    };
    const linkseg = fakeLinkSeg();
    const sessions = {
      beatthis: {
        async run(/** @type {any} */ { spect }) {
          ran('beatthis');
          const beat = Float32Array.from({ length: spect.dims[1] }, (_, i) => (i % 25 === 5 ? 6 : -8)); // 120 BPM
          return { beat: { data: beat }, downbeat: { data: Float32Array.from(beat, (v, i) => (i % 100 === 5 ? v : -8)) } };
        },
      },
      linkseg: { run: (/** @type {any} */ feeds) => { ran('linkseg'); return linkseg.run(feeds); } },
    };
    const { fetch } = globalThis;
    globalThis.fetch = /** @type {any} */ (async () => new Response('x'));
    const real = await importOrt({ build: 'wasm' });
    globalThis.fetch = fetch;
    const { create } = real.InferenceSession;
    real.InferenceSession.create = async (/** @type {Uint8Array} */ { length }) => {
      real.env.wasm.numThreads = 1; // what ORT does where threads do not work
      return length === MODELS.beatthis.bytes ? sessions.beatthis : sessions.linkseg;
    };
    const { debug } = console;
    console.debug = () => {};
    const quiet = () => new Promise((go) => setTimeout(go, 50));
    try {
      // windows of 112 frames, 100 apart, so that the beats of all windows agree
      await ops[OP.AN_INIT]({ profile: 'light', beatFrames: 112, linkseg: { whole: 8, window: 8, hop: 4 } }, ctx);
      const args = { songId: 'a'.repeat(64), mixPath, frames: seconds * 44100, dir: ['songs', 'x', 'analysis', 'a1'] };
      /** @type {any} */ let info = null;
      const stageA = (/** @type {AbortSignal} */ signal) => ops[OP.AN_STAGE_A](args, { emit(/** @type {string} */ _, /** @type {any} */ d) { info = d.info; }, signal });

      for (const id of ['beatthis', 'linkseg']) {
        runs = [];
        /** @type {(v?: any) => void} */ let paused = () => {};
        const held = new Promise((go) => { paused = go; });
        after = (last) => {
          if (last !== id) return;
          after = () => {};
          ops[OP.AN_THROTTLE]({ paused: true }, ctx).then(paused);
        };
        const job = stageA(ctx.signal);
        await held;
        await quiet();
        const n = runs.length;
        assert.ok(runs.filter((x) => x === id).length <= 2, `${id}: held after ${runs}`);
        await quiet();
        assert.equal(runs.length, n, `${id}: a run during the pause`);
        await ops[OP.AN_THROTTLE]({ paused: false }, ctx);
        await job;
        assert.ok(runs.length > n + 2, `${id}: it goes on afterwards`);
        assert.equal(info.threads, 1, 'the threads that ORT runs, not those that were asked for');

        runs = [];
        const ctrl = new AbortController();
        after = (last) => { if (last === id) ctrl.abort(); };
        await assert.rejects(stageA(ctrl.signal), { name: 'AbortError' });
        assert.ok(runs.filter((x) => x === id).length <= 2, `${id}: cancelled after ${runs}`);
      }
    } finally {
      real.InferenceSession.create = create;
      console.debug = debug;
    }
  });
});
