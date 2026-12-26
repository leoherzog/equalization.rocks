// Unit tests for separation on a phone or tablet: the ladder of ways (js/separation/policy.js) and the light profile of the
// separation ops (workers/separation-ops.js; ARCHITECTURE.md §5.3, §5.4, §15.3), with a stand-in for ONNX Runtime and an
// OPFS in memory. Also the worker of the GPU parity check (§5.2).
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

import { OP } from '../../js/contracts/messages.js';
import { createPcm, pcmFromChannels } from '../../js/contracts/sab-layouts.js';
import { STEMS_4, STEMS_6 } from '../../js/contracts/stems.js';
import { HT, HT_IO } from '../../js/separation/htdemucs.js';
import { SC, SC_IO } from '../../js/separation/scnet.js';
import { LowMemoryError, isOutOfMemory, planFor } from '../../js/separation/separator.js';
import { LADDER, afterLowMemory, modelForRung, startRung } from '../../js/separation/policy.js';
import { beginAttempt, clearKills, lastKill } from '../../shared/attempts.js';
import { encodeS16 } from '../../js/storage/pcm-file.js';

// =============================================================================================
describe('startRung', () => {
  const kill = (step, rung) => ({ step, rung, at: 1, count: 1 });
  const table = (rows) => {
    for (const [o, want] of rows) assert.equal(startRung(o), want, JSON.stringify(o));
  };

  test('the device and the instrument', () => {
    assert.deepEqual(LADDER, ['cpu6', 'cpu4']);
    table([
      [{ tier: 'desktop', instrument: 'guitar' }, null],
      [{ tier: 'desktop', policy: 'scnet4', choice: 'cpu4' }, null],
      ...['guitar', 'bass', 'keys', 'vocals', 'drums'].map((instrument) => [{ tier: 'mid', instrument }, 'cpu6']),
      ...['guitar', 'keys', undefined].map((instrument) => [{ tier: 'low', instrument }, 'cpu6']),
      ...['bass', 'vocals', 'drums'].map((instrument) => [{ tier: 'low', instrument }, 'cpu4']),
      [{ tier: 'mini', instrument: 'guitar' }, null],
      [{ tier: 'mini', instrument: 'bass' }, null],
    ]);
  });

  test('the setting and the stored choice win over the instrument; the lighter one of them counts', () => {
    table([
      [{ tier: 'low', instrument: 'bass', policy: 'auto', choice: 'cpu6' }, 'cpu6'],
      [{ tier: 'low', instrument: 'guitar', choice: 'cpu4' }, 'cpu4'],
      [{ tier: 'mid', instrument: 'guitar', choice: 'cpu4' }, 'cpu4'],
      [{ tier: 'low', instrument: 'bass', policy: 'htdemucs6s' }, 'cpu6'],
      [{ tier: 'mid', instrument: 'guitar', policy: 'scnet4' }, 'cpu4'],
      [{ tier: 'mid', policy: 'scnet4', choice: 'cpu6' }, 'cpu4'],
      [{ tier: 'mid', policy: 'htdemucs6s', choice: 'cpu4' }, 'cpu4'],
      [{ tier: 'mid', choice: 'something else' }, 'cpu6'],
      [{ tier: 'mini', choice: 'cpu4' }, 'cpu4'],
      [{ tier: 'mini', choice: 'cpu6' }, 'cpu4'],
      [{ tier: 'mini', policy: 'scnet4' }, 'cpu4'],
    ]);
  });

  test('only a kill in the separation takes a rung away, and it wins over every wish', () => {
    for (const step of ['decode', 'analysis']) {
      table([
        [{ tier: 'mid', kill: kill(step, 'cpu6') }, 'cpu6'],
        [{ tier: 'low', instrument: 'guitar', kill: kill(step, null) }, 'cpu6'],
        [{ tier: 'low', instrument: 'bass', kill: kill(step, 'cpu4') }, 'cpu4'],
        [{ tier: 'mini', choice: 'cpu4', kill: kill(step, 'cpu4') }, 'cpu4'],
      ]);
    }
    table([
      [{ tier: 'mid', kill: kill('separation', 'cpu6') }, 'cpu4'],
      [{ tier: 'low', instrument: 'guitar', kill: kill('separation', 'cpu6') }, 'cpu4'],
      [{ tier: 'low', instrument: 'bass', kill: kill('separation', 'cpu6') }, 'cpu4'],
      [{ tier: 'mid', choice: 'cpu6', policy: 'htdemucs6s', kill: kill('separation', 'cpu6') }, 'cpu4'],
      [{ tier: 'mid', kill: kill('separation', 'cpu4') }, null],
      [{ tier: 'mid', choice: 'cpu6', kill: kill('separation', 'cpu4') }, null],
      [{ tier: 'mini', choice: 'cpu4', kill: kill('separation', 'cpu4') }, null],
      [{ tier: 'mini', kill: kill('separation', 'cpu6') }, null],
    ]);
  });

  test('with the records that a killed page leaves behind', (t) => {
    // What the page before this one wrote: shared/attempts.js reads it once, at its first use.
    const stored = new Map([['equalization.attempts', JSON.stringify({
      running: {
        import: { step: 'separation', rung: 'cpu6', at: 1, hidden: false },
        split: { step: 'analysis', rung: null, at: 2, hidden: false },
      },
    })]]);
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true, value: { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => { stored.set(k, v); } },
    });
    t.after(() => { delete globalThis.localStorage; });
    assert.equal(startRung({ tier: 'mid', kill: lastKill('import') }), 'cpu4', 'died in the separation at cpu6');
    assert.equal(startRung({ tier: 'mid', kill: lastKill('split') }), 'cpu6', 'died in the analysis');
    const attempt = beginAttempt('import', { step: 'separation', rung: 'cpu4' });
    attempt.end();
    assert.equal(startRung({ tier: 'mid', kill: lastKill('import') }), 'cpu4', 'a good end keeps the lighter way');
    clearKills('import');
    assert.equal(startRung({ tier: 'mid', kill: lastKill('import') }), 'cpu6', 'the user wants to try again');
  });

  test('after a LowMemoryError: the next rung in a new worker, or in a new page before Safari 27.3', () => {
    assert.deepEqual(afterLowMemory('cpu6', { beforeSafari273: false }), { rung: 'cpu4', needs: 'worker' });
    assert.deepEqual(afterLowMemory('cpu6', { beforeSafari273: true }), { rung: 'cpu4', needs: 'page' });
    assert.deepEqual(afterLowMemory('cpu4', { beforeSafari273: false }), { rung: null, needs: 'worker' });
    const { rung } = afterLowMemory('cpu6', { beforeSafari273: true });
    assert.equal(startRung({ tier: 'low', instrument: 'guitar', policy: 'htdemucs6s', choice: rung }), 'cpu4', 'the next page starts with it');
  });

  test('modelForRung', () => {
    assert.deepEqual(LADDER.map(modelForRung), ['htdemucs6s', 'scnet4']);
    assert.throws(() => modelForRung('gpu'), TypeError);
  });
});

test('isOutOfMemory knows the words of ORT, V8 and WebKit, and takes no other error for one', () => {
  for (const message of [
    'failed to call OrtRun(). ERROR_CODE: 6, ERROR_MESSAGE: std::bad_alloc',
    "Can't create a session. ERROR_CODE: 6, ERROR_MESSAGE: std::bad_alloc",
    "Can't create a session. failed to allocate a buffer of size 791463.",
    'no available backend found. ERR: [wasm] RangeError: WebAssembly.Memory(): could not allocate memory',
    'no available backend found. ERR: [wasm] RangeError: Out of memory',
  ]) assert.ok(isOutOfMemory(new Error(message)), message);
  for (const message of ['Array buffer allocation failed', 'Out of memory']) assert.ok(isOutOfMemory(new RangeError(message)), message);
  assert.ok(isOutOfMemory(new WebAssembly.RuntimeError('memory access out of bounds')), 'an input that found no room in the heap');
  for (const e of [
    new RangeError('sep/separate: bad frames 0'), new RangeError('Maximum call stack size exceeded'), new DOMException('Aborted', 'AbortError'),
    new DOMException('The quota has been exceeded.', 'QuotaExceededError'), new Error('unexpected graph: 3 Reshape nodes'), null,
  ]) assert.ok(!isOutOfMemory(e), String(e));
});

// =============================================================================================
// The ops. The runtime and the model cache are stand-ins; the segment loop, the files and the errors are the real ones.

/** @type {{ files: Map<string, Uint8Array>, open: string[], calls: any[], run: ((k: number) => void)|null, status: string, ensure: (() => void)|null, gpu: boolean }} */
const world = { files: new Map(), open: [], calls: [], run: null, status: 'ready', ensure: null, gpu: false };
globalThis.__SPLIT_WORLD__ = world;

/** Every stem is a fixed part of the mix, so the sum of the stems is the mix. */
world.session = (modelId) => {
  let runs = 0;
  return {
    async run(feeds) {
      const k = runs++;
      world.run?.(k);
      if (modelId === 'scnet4') {
        const x = feeds[SC_IO.input].data;
        const y = new Float32Array(4 * x.length);
        for (let s = 0; s < 4; s++) for (let i = 0; i < x.length; i++) y[s * x.length + i] = x[i] / 4;
        return { [SC_IO.output]: { data: y } };
      }
      const x = feeds[HT_IO.input].data;
      const time = new Float32Array(6 * x.length);
      for (let s = 0; s < 6; s++) for (let i = 0; i < x.length; i++) time[s * x.length + i] = x[i] / 6;
      return { [HT_IO.spec]: { data: new Float32Array(24 * HT.NB * HT.NT) }, [HT_IO.time]: { data: time } };
    },
    async release() { world.calls.push(['release', modelId]); },
  };
};
world.handle = (path) => {
  const key = path.join('/');
  // As on iOS: a file has one handle at a time.
  if (world.open.includes(key)) throw new DOMException(`${key} is open`, 'NoModificationAllowedError');
  if (!world.files.has(key)) world.files.set(key, new Uint8Array(0));
  world.open.push(key);
  return {
    getSize: () => world.files.get(key).length,
    truncate(n) { const next = new Uint8Array(n); next.set(world.files.get(key).subarray(0, n)); world.files.set(key, next); },
    read(target, { at }) { const part = world.files.get(key).subarray(at, at + target.length); target.set(part); return part.length; },
    write(source, { at }) { world.files.get(key).set(source, at); return source.length; },
    flush() {},
    close() { world.open.splice(world.open.indexOf(key), 1); },
  };
};

const STAND_INS = {
  '/js/separation/backend.js': `
    const w = globalThis.__SPLIT_WORLD__;
    export const loadOrt = async (o) => { w.calls.push(['loadOrt', o]); return { Tensor: class { constructor(type, data, dims) { Object.assign(this, { data, dims }); } }, env: { wasm: { numThreads: o.numThreads } } }; };
    export const createLightSession = async (ort, bytes, modelId) => { w.calls.push(['light', modelId, bytes.length]); return w.session(modelId); };
    export const createSession = async (ort, bytes, { ep, opt }) => { w.calls.push(['desktop', ep, opt]); return w.session('htdemucs6s'); };
    export const probeWebGpu = async () => { w.calls.push(['probe']); return w.gpu ? { ok: true, reason: 'ok', adapterInfo: {}, limits: null } : { ok: false, reason: 'no-webgpu', adapterInfo: null, limits: null }; };
    export const deviceLimits = async () => null, deviceLimitsOk = () => true, runtimeInfo = async () => ({}), parityKey = () => 'key';`,
  '/js/storage/opfs.js': `
    const w = globalThis.__SPLIT_WORLD__, text = new TextDecoder(), bytes = new TextEncoder();
    export const openSync = async (path) => w.handle(path);
    export const onDisk = (fn) => fn();
    export const withSync = async (path, o, fn) => { const h = w.handle(path); try { return await fn(h); } finally { h.close(); } };
    export const readJson = async (path) => { const b = w.files.get(path.join('/')); return b ? JSON.parse(text.decode(b)) : null; };
    export const writeJson = async (path, v) => { w.files.set(path.join('/'), bytes.encode(JSON.stringify(v))); };`,
  '/js/storage/model-cache.js': `
    const w = globalThis.__SPLIT_WORLD__;
    export const modelStatus = async () => w.status;
    export const ensureModel = async (id, { source, onProgress, signal }) => { signal?.throwIfAborted(); w.calls.push(['ensure', id, source]); w.ensure?.(); onProgress?.(5, 10); return new Uint8Array(10); };`,
};
registerHooks({
  load(url, context, next) {
    const name = Object.keys(STAND_INS).find((file) => url.endsWith(`${file}?split`));
    return name ? { format: 'module', source: STAND_INS[name], shortCircuit: true } : next(url, context);
  },
  resolve(specifier, context, next) {
    const r = next(specifier, context);
    const mine = /[?]split/.test(context.parentURL ?? '');
    return mine && r.url.startsWith('file:') ? { ...r, url: `${r.url}?split` } : r;
  },
});

/** The ops of a fresh worker. */
let workers = 0;
async function freshOps() {
  const { SEP_OPS } = await import(`../../workers/separation-ops.js?split${workers++}`);
  return (op, args, { signal, onEvent } = {}) => SEP_OPS[op](args, { signal, emit: (_, data) => onEvent?.(data) });
}

describe('the light profile of the ops', () => {
  const N = 900_000;
  const mix = [0, 1].map((c) => Float32Array.from({ length: N }, (_, i) => Math.round(8000 * Math.sin((i * (c + 1)) / 30)) / 16384));
  const light = (rung) => ({ profile: 'light', rung, modelSource: 'local', numThreads: 2, maxPages: 16384 });
  const song = (modelId, extra) => ({
    songId: 's', modelId, frames: N, mixPath: ['mix.s16'], resume: true,
    paths: { stems: Object.fromEntries(planFor(modelId, N).stems.map((s) => [s, [modelId, s]])), progress: [modelId, 'progress.json'] }, ...extra,
  });
  const stems = (modelId) => planFor(modelId, N).stems.map((s) => Buffer.from(world.files.get(`${modelId}/${s}`)));

  beforeEach(() => {
    Object.assign(world, { files: new Map([['mix.s16', new Uint8Array(encodeS16(mix))]]), open: [], calls: [], run: null, status: 'ready', ensure: null, gpu: false });
  });

  test('sep/init takes the plain runtime and the rung, without a look at WebGPU', async () => {
    const call = await freshOps();
    const r = await call(OP.SEP_INIT, light('cpu6'));
    assert.deepEqual([r.rung, r.modelId, r.backend, r.adapter, r.parity], ['cpu6', 'htdemucs6s', 'wasm', null, null]);
    assert.deepEqual(world.calls, [
      ['loadOrt', { numThreads: 2, source: 'local', build: 'wasm', maxPages: 16384 }], ['ensure', 'htdemucs6s', 'local'], ['light', 'htdemucs6s', 10],
    ]);
    world.calls = [];
    assert.equal((await call(OP.SEP_INIT, light('cpu4'))).modelId, 'scnet4');
    assert.deepEqual(world.calls, [['release', 'htdemucs6s'], ['ensure', 'scnet4', 'local'], ['light', 'scnet4', 10]], 'one session at a time, one runtime');
    await assert.rejects(call(OP.SEP_INIT, {}), /does not run the profile desktop/);
    await assert.rejects(call(OP.SEP_INIT, { profile: 'light' }), /unknown rung: undefined/);
  });

  test('without a profile sep/init and sep/separate go the way of a computer', async () => {
    const call = await freshOps();
    const r = await call(OP.SEP_INIT, { modelSource: 'local' });
    assert.ok(!('rung' in r));
    assert.deepEqual(world.calls.map((c) => c.slice(0, 2)), [['loadOrt', { numThreads: 4, source: 'local' }], ['probe'], ['ensure', 'htdemucs6s'], ['desktop', 'wasm']]);
    await assert.rejects(call(OP.SEP_SEPARATE, song('htdemucs6s')), /mixPath needs the light profile/);
    await assert.rejects(call(OP.SEP_INIT, light('cpu6')), /does not run the profile light/);
    world.run = () => { throw new Error('failed to call OrtRun(). ERROR_CODE: 6, ERROR_MESSAGE: std::bad_alloc'); };
    await assert.rejects(call(OP.SEP_SEPARATE, song('htdemucs6s', { mixPath: undefined, pcm: createPcm(N) })), { name: 'Error', message: /bad_alloc/ });
  });

  test('sep/fetch downloads a model that is missing, and needs no runtime', async () => {
    const call = await freshOps();
    assert.deepEqual(await call(OP.SEP_FETCH, { rung: 'cpu4', modelSource: 'local' }), {});
    assert.deepEqual(world.calls, [], 'already there');
    world.status = 'missing';
    const events = [];
    await call(OP.SEP_FETCH, { rung: 'cpu4', modelSource: 'local' }, { onEvent: (e) => events.push(e) });
    assert.deepEqual(world.calls, [['ensure', 'scnet4', 'local']]);
    assert.deepEqual(events, [{ phase: 'download', loaded: 5, total: 10, modelId: 'scnet4' }]);
    await assert.rejects(call(OP.SEP_FETCH, { rung: 'gpu' }), /unknown rung/);
    await assert.rejects(call(OP.SEP_FETCH, { rung: 'cpu6' }, { signal: AbortSignal.abort() }), { name: 'AbortError' });
  });

  test('sep/fetch without memory for the file: a LowMemoryError, and the worker can do the next rung', async () => {
    const call = await freshOps();
    world.status = 'missing';
    world.ensure = () => { throw new RangeError('Array buffer allocation failed'); };
    await assert.rejects(call(OP.SEP_FETCH, { rung: 'cpu6' }), { name: 'LowMemoryError', reason: 'low-memory', rung: 'cpu6', workerSpent: false });
    world.ensure = () => { throw new Error('HTTP 404'); };
    await assert.rejects(call(OP.SEP_FETCH, { rung: 'cpu6' }), { name: 'Error', message: 'HTTP 404' });
    world.ensure = null;
    await call(OP.SEP_FETCH, { rung: 'cpu4' });
    assert.equal((await call(OP.SEP_INIT, light('cpu4'))).modelId, 'scnet4');
  });

  test('the first use of a GPU: the worker of the reference ends before the first segment', async (t) => {
    // workers/parity-worker.js, which answers with the numbers of the stand-in session.
    const reference = world.session('htdemucs6s');
    globalThis.Worker = class extends EventTarget {
      async postMessage({ id, op, args }) {
        world.calls.push([`reference ${op}`]);
        const result = op === 'run' ? await reference.run(Object.fromEntries(args.map((f) => [f.name, f]))) : {};
        this.dispatchEvent(new MessageEvent('message', { data: { kind: 'res', id, ok: true, result } }));
      }
      terminate() { world.calls.push(['reference ends']); }
    };
    t.after(() => { delete globalThis.Worker; });
    world.gpu = true;
    const call = await freshOps();
    assert.equal((await call(OP.SEP_INIT, { modelSource: 'local' })).reason, 'parity-pending');
    const r = await call(OP.SEP_SEPARATE, song('htdemucs6s', { mixPath: undefined, pcm: pcmFromChannels(mix) }), { onEvent: (e) => world.calls.push([e.phase]) });
    assert.deepEqual([r.backend, r.parity.ok], ['webgpu', true]);
    const log = world.calls.flat();
    assert.deepEqual(log.slice(log.indexOf('reference open'), log.indexOf('separate')), ['reference open', 'reference run', 'reference ends', 'prepare']);
  });

  for (const [rung, modelId, names] of [['cpu6', 'htdemucs6s', STEMS_6], ['cpu4', 'scnet4', STEMS_4]]) {
    test(`${rung}: a pause saves the segment at hand; sep/release and a second sep/separate go on from there`, async () => {
      const call = await freshOps();
      await call(OP.SEP_INIT, light(rung));
      const whole = await call(OP.SEP_SEPARATE, song(modelId));
      assert.ok(whole.segments >= 4 && whole.spotCheckDb === null && whole.parity === null);
      const want = stems(modelId);
      assert.equal(want.length, names.length);
      for (const key of [...world.files.keys()]) if (key !== 'mix.s16') world.files.delete(key);
      world.calls = [];

      // Playing begins while segment 1 runs: it is saved, the loop waits, and the job is ended there.
      world.run = (k) => { if (k === whole.segments + 1) call(OP.SEP_THROTTLE, { paused: true, reason: 'playing' }); };
      const ctrl = new AbortController();
      const phases = [];
      const job = call(OP.SEP_SEPARATE, song(modelId), {
        signal: ctrl.signal,
        onEvent: (e) => {
          phases.push(`${e.phase} ${e.segment ?? ''}`.trim());
          if (e.phase === 'paused') {
            assert.ok(!world.open.includes('mix.s16'), 'the song can be opened while the splitter waits');
            ctrl.abort();
          }
        },
      });
      await assert.rejects(job, { name: 'AbortError' });
      assert.deepEqual(phases, ['prepare 0', 'separate 1', 'separate 2', 'paused']);
      assert.deepEqual(world.open, [], 'every file is closed');
      assert.deepEqual(await call(OP.SEP_RELEASE, {}), {});
      assert.deepEqual(world.calls, [['release', modelId]]);

      world.run = null;
      await call(OP.SEP_THROTTLE, { paused: false, reason: 'playing' });
      const rest = await call(OP.SEP_SEPARATE, song(modelId));
      assert.deepEqual([rest.resumed, rest.firstSegment, rest.segmentsRun], [true, 1, whole.segments - 1], 'one segment runs twice');
      assert.deepEqual(world.calls.slice(1), [['ensure', modelId, 'local'], ['light', modelId, 10]], 'a new session on the old runtime');
      const off = stems(modelId).map((b, s) => {
        const [x, y] = [b, want[s]].map((bytes) => new Int16Array(bytes.buffer, bytes.byteOffset, bytes.length / 2));
        return x.reduce((m, v, i) => Math.max(m, Math.abs(v - y[i])), 0);
      });
      assert.ok(Math.max(...off) <= 1, `at most one step of the file off (${off})`);
    });
  }

  test('while it waits every file is closed, and it goes on with them; one that another tab has open is named', async () => {
    const call = await freshOps();
    await call(OP.SEP_INIT, light('cpu4'));
    const whole = await call(OP.SEP_SEPARATE, song('scnet4'));
    const want = stems('scnet4');
    for (const key of [...world.files.keys()]) if (key !== 'mix.s16') world.files.delete(key);
    /** Pause after the second segment; `during` runs in the pause. */
    const paused = (/** @type {() => void} */ during) => {
      let runs = 0;
      world.run = () => { if (++runs === 2) call(OP.SEP_THROTTLE, { paused: true, reason: 'hidden' }); };
      return call(OP.SEP_SEPARATE, song('scnet4', { resume: false }), {
        onEvent: (e) => {
          if (e.phase !== 'paused') return;
          assert.deepEqual(world.open, []);
          during();
          setImmediate(call, OP.SEP_THROTTLE, { paused: false, reason: 'hidden' });
        },
      });
    };
    const r = await paused(() => {});
    assert.equal(r.segmentsRun, whole.segments, 'no segment twice');
    assert.ok(stems('scnet4').every((b, i) => b.equals(want[i])));
    const busy = { message: 'Another tab still has this song open. Close it, then press Resume.' };
    await assert.rejects(paused(() => { world.handle(['scnet4', STEMS_4[1]]); }), busy);
    assert.deepEqual(world.open, [`scnet4/${STEMS_4[1]}`], 'its own files are closed again');
    world.run = null;
    await assert.rejects(call(OP.SEP_SEPARATE, song('scnet4')), busy);
  });

  test('memory that ran out: a LowMemoryError with the rung, at once for every later call; a new worker does the next rung', async (t) => {
    t.mock.method(console, 'warn', () => {});
    const call = await freshOps();
    await call(OP.SEP_INIT, light('cpu6'));
    world.run = (k) => { if (k === 2) throw new Error('failed to call OrtRun(). ERROR_CODE: 6, ERROR_MESSAGE: std::bad_alloc'); };
    const spent = { name: 'LowMemoryError', reason: 'low-memory', rung: 'cpu6', workerSpent: true };
    await assert.rejects(call(OP.SEP_SEPARATE, song('htdemucs6s')), spent);
    assert.equal(JSON.parse(new TextDecoder().decode(world.files.get('htdemucs6s/progress.json'))).segmentsDone, 2, 'the finished segments stay');
    assert.deepEqual(world.open, []);
    world.run = null;
    world.calls = [];
    await assert.rejects(call(OP.SEP_SEPARATE, song('htdemucs6s')), spent);
    await assert.rejects(call(OP.SEP_INIT, light('cpu4')), spent);
    assert.deepEqual(world.calls, [], 'it does not try');
    assert.deepEqual(await call(OP.SEP_FETCH, { rung: 'cpu4' }), {}, 'a download still works');
    assert.deepEqual(await call(OP.SEP_RELEASE, {}), {});
    const next = await freshOps();
    await next(OP.SEP_INIT, light('cpu4'));
    assert.equal((await next(OP.SEP_SEPARATE, song('scnet4'))).modelId, 'scnet4');
    assert.ok(new LowMemoryError('cpu6') instanceof Error);
  });

  test('an error that has nothing to do with memory stays as it is', async () => {
    const call = await freshOps();
    await call(OP.SEP_INIT, light('cpu6'));
    world.run = () => { throw new RangeError('some other fault'); };
    await assert.rejects(call(OP.SEP_SEPARATE, song('htdemucs6s')), { name: 'RangeError', message: 'some other fault' });
    world.run = null;
    assert.equal((await call(OP.SEP_SEPARATE, song('htdemucs6s'))).modelId, 'htdemucs6s');
    await assert.rejects(call(OP.SEP_SEPARATE, song('htdemucs6s', { frames: 0 })), /bad frames 0/);
  });
});

test('the worker of the parity check: the rewritten graph, or the mirror as it is; the outputs go back as plain arrays', async (t) => {
  const posted = [];
  let listener;
  globalThis.self = { addEventListener: (type, fn) => { if (type === 'message') listener = fn; }, postMessage: (m, transfer) => posted.push({ ...m, transfer }) };
  t.after(() => { delete globalThis.self; });
  await import('../../workers/parity-worker.js?split');
  const call = async (op, args) => {
    await listener({ data: { kind: 'req', id: 1, op, args } });
    return posted.pop();
  };
  world.calls = [];
  world.run = null;
  const open = { bytes: new Uint8Array(10), numThreads: 4, source: 'local' };
  assert.ok((await call('open', { ...open, modelId: 'htdemucs6s_full' })).ok);
  assert.ok((await call('open', { ...open, modelId: 'htdemucs6s' })).ok);
  assert.deepEqual(world.calls, [
    ['loadOrt', { numThreads: 4, source: 'local' }], ['desktop', 'wasm', 'all'],
    ['loadOrt', { numThreads: 4, source: 'local' }], ['light', 'htdemucs6s', 10],
  ]);
  const { ok, result, transfer } = await call('run', [{ name: HT_IO.input, data: new Float32Array(2 * HT.L).fill(0.6), dims: [1, 2, HT.L] }]);
  assert.ok(ok);
  assert.deepEqual(Object.keys(result), [HT_IO.spec, HT_IO.time]);
  assert.equal(result[HT_IO.time].data.length, 12 * HT.L);
  assert.equal(result[HT_IO.time].data[7], Math.fround(Math.fround(0.6) / 6));
  assert.deepEqual(transfer, [result[HT_IO.spec].data.buffer, result[HT_IO.time].data.buffer]);
});
