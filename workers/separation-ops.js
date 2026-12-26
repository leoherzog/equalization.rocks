// The separation ops (ARCHITECTURE.md §2.7, §3.3, §5.2–5.4): ORT separation and stem files. Served by
// workers/separation-worker.js and workers/import-worker.js; ORT fixes its WASM thread count once per worker.
//
//   sep/init       {policy, modelSource, numThreads, backend?} → {backend, modelId, adapter, parity, reason, …}
//                  {profile: 'light', rung, modelSource, numThreads, maxPages} → the same and {rung}
//   sep/fetch      {rung, modelSource} → {}  (downloads and checks the model; needs no sep/init)
//   sep/separate   {songId, modelId, frames, pcm | mixPath, paths: {stems, progress}, resume} → {modelId, backend, segments, …}
//   sep/throttle   {paused, reason?} → {}   (handled concurrently with sep/separate; holds both the
//                                           parity runs and the segment loop, between runs)
//   sep/release    {} → {}                  (drops the sessions, keeps the worker, its runtime and its heap)
//   sep/selftest   {tests, pcm} → {results}
//   sep/benchmark  {models, backends, segments, pcm?} → {rows}
//
// init, separate, release, selftest and benchmark run one at a time (they share the ORT sessions: never two
// `run()` calls in flight on one session). At most one session per (model, EP) is kept.
//
// The first sep/init decides the profile of the worker. 'light' (phones and tablets, §5.4) runs the rewritten model of a
// rung on the plain runtime, without WebGPU, parity check, mirror or spot check. When memory runs out there, sep/init or
// sep/separate throws a LowMemoryError, and so does each later call of the two, since ORT never gives that memory back.
// sep/fetch, which needs an array of the size of the model, throws one too, and the worker stays good.

import { EVT, OP, SEP_PHASE, SEP_POLICIES, SEP_SELFTEST } from '../js/contracts/messages.js';
import { MODELS } from '../js/contracts/models.js';
import { SAMPLE_RATE } from '../js/contracts/constants.js';
import { pcmViews } from '../js/contracts/sab-layouts.js';
import { median } from '../js/dsp/stats.js';
import { ensureModel, modelStatus } from '../js/storage/model-cache.js';
import { openSync, readJson, writeJson } from '../js/storage/opfs.js';
import { S16Writer } from '../js/storage/pcm-file.js';
import { createRpcClient } from '../js/util/rpc.js';
import {
  loadOrt, probeWebGpu, deviceLimits, deviceLimitsOk, createSession, createLightSession, runtimeInfo, parityKey,
} from '../js/separation/backend.js';
import { MixFile } from '../js/separation/mix-file.js';
import { modelForPolicy, modelForRung, optFor, ORT_THREADS } from '../js/separation/policy.js';
import {
  separate, runParity, planFor, SegmentRunner, GpuMismatchError, LowMemoryError, isOutOfMemory, releaseBuffers,
} from '../js/separation/separator.js';
import { HT, HtIstft, specForSelfTest, segmentInput, stemSnrDb, trackStats } from '../js/separation/htdemucs.js';

/** @typedef {import('../js/contracts/types.js').RpcHandlerContext} Ctx */
/** @typedef {'webgpu'|'wasm'} Ep */

/** OPFS path of the per-device GPU parity verdicts (§4.2). */
const PARITY_PATH = ['selftest', 'gpu-parity.json'];

const state = {
  /** @type {any} */ ort: null,
  /** @type {number|null} */ threads: null,
  /** @type {import('../js/contracts/types.js').SepRung|null} the way of the light profile; null on 'desktop' */ rung: null,
  /** @type {LowMemoryError|null} the answer to every call after memory ran out */ spent: null,
  /** @type {'hf'|'local'} */ modelSource: 'hf',
  /** @type {Awaited<ReturnType<typeof probeWebGpu>>|null} */ probe: null,
  /** @type {Awaited<ReturnType<typeof runtimeInfo>>|null} */ runtime: null,
  /** @type {string|null} */ key: null,
  /** @type {Ep|null} */ backend: null,
  /** @type {string|null} */ modelId: null,
  reason: '',
  /** @type {{maxStorageBufferBindingSize: number, maxBufferSize: number}|null} */ deviceLimits: null,
  /** @type {Map<string, any>} `${modelId}|${ep}` → InferenceSession */ sessions: new Map(),
  paused: false,
  /** @type {(() => void)[]} */ resumeWaiters: [],
};

// ---- one job at a time ------------------------------------------------------------------------

/** @type {Promise<unknown>} */
let queue = Promise.resolve();
/**
 * @template A, R
 * @param {(args: A, ctx: Ctx) => Promise<R>} fn
 * @returns {(args: A, ctx: Ctx) => Promise<R>}
 */
const exclusive = (fn) => (args, ctx) => {
  const run = queue.then(() => fn(args, ctx));
  queue = run.catch(() => {});
  return run;
};

/**
 * Turn an error of a full heap into a LowMemoryError on the light profile (§5.4).
 * @template A, R
 * @param {(args: A, ctx: Ctx) => Promise<R>} fn
 * @returns {(args: A, ctx: Ctx) => Promise<R>}
 */
const watchMemory = (fn) => async (args, ctx) => {
  if (state.spent) throw state.spent;
  try {
    return await fn(args, ctx);
  } catch (e) {
    if (!state.rung || !isOutOfMemory(e)) throw e;
    console.warn(`separation: out of memory at ${state.rung}`, e);
    state.spent = new LowMemoryError(state.rung);
    throw state.spent;
  }
};

// ---- models and sessions ------------------------------------------------------------------------

/**
 * @param {string} modelId
 * @param {Partial<Ctx>} ctx
 * @param {'hf'|'local'} [source]
 * @returns {Promise<Uint8Array>}
 */
function modelBytes(modelId, { emit, signal } = {}, source = state.modelSource) {
  return ensureModel(modelId, {
    source,
    signal,
    onProgress: (loaded, total) => emit?.(EVT.SEP_PROGRESS, { phase: SEP_PHASE.DOWNLOAD, loaded, total, modelId }),
  });
}

/**
 * The cached session of (model, EP), or a new one. If the model cannot be fetched or verified and the
 * registry names a mirror, the mirror is used instead [SEP §1] (the effective id is returned), except on the
 * light profile, whose rewrite knows only the two pinned graphs.
 * @param {string} modelId
 * @param {Ep} ep
 * @param {Partial<Ctx>} ctx
 * @returns {Promise<{ modelId: string, session: any, msCreate: number }>}
 */
async function openSession(modelId, ep, ctx = {}) {
  const cached = state.sessions.get(`${modelId}|${ep}`);
  if (cached) return { modelId, session: cached, msCreate: 0 };
  let id = modelId;
  let bytes;
  try {
    bytes = await modelBytes(id, ctx);
  } catch (e) {
    const mirror = state.rung ? undefined : /** @type {any} */ (MODELS)[id]?.mirror;
    const name = /** @type {any} */ (e)?.name;
    if (!mirror || name === 'AbortError' || !(name === 'ModelFetchError' || name === 'ModelIntegrityError')) throw e;
    console.warn(`separation: ${id} unavailable (${/** @type {any} */ (e)?.message}); using the mirror ${mirror}`);
    id = mirror;
    const m = state.sessions.get(`${id}|${ep}`);
    if (m) return { modelId: id, session: m, msCreate: 0 };
    bytes = await modelBytes(id, ctx);
  }
  const t0 = performance.now();
  const session = await (state.rung
    ? createLightSession(state.ort, bytes, /** @type {any} */ (id))
    : createSession(state.ort, bytes, { ep, opt: /** @type {any} */ (optFor(/** @type {any} */ (id), ep)) }));
  const msCreate = performance.now() - t0;
  state.sessions.set(`${id}|${ep}`, session);
  return { modelId: id, session, msCreate };
}

/** @param {string} modelId @param {Ep} ep */
async function releaseSession(modelId, ep) {
  const key = `${modelId}|${ep}`;
  const s = state.sessions.get(key);
  if (!s) return;
  state.sessions.delete(key);
  await s.release();
}

/**
 * The processor's side of the parity check: a session of `modelId` in a worker of its own (parity-worker.js), whose
 * `release()` ends that worker and with it its heap.
 * @param {string} modelId
 * @param {Partial<Ctx>} ctx
 */
async function referenceSession(modelId, ctx) {
  const bytes = await modelBytes(modelId, ctx);
  const worker = createRpcClient(new Worker(new URL('./parity-worker.js', import.meta.url), { type: 'module', name: 'parity' }));
  try {
    await worker.call('open', { bytes, modelId, numThreads: state.threads, source: state.modelSource }, { transfer: [bytes.buffer] });
  } catch (e) {
    worker.terminate();
    throw e;
  }
  return {
    run: (/** @type {Record<string, any>} */ feeds) => worker.call('run', Object.entries(feeds).map(([name, { data, dims }]) => ({ name, data, dims }))),
    release: async () => worker.terminate(),
  };
}

// ---- JSON with non-finite numbers ---------------------------------------------------------------

/** JSON.stringify replacer that keeps ±Infinity and NaN as the strings "Infinity", "-Infinity", "NaN". */
const keepNonFinite = (_k, v) => (typeof v === 'number' && !Number.isFinite(v) ? String(v) : v);

/** @param {unknown} v a number or one of those strings @returns {number|null} */
const num = (v) => (typeof v === 'number' ? v : typeof v === 'string' && /^(-?Infinity|NaN)$/.test(v) ? Number(v) : null);

// ---- parity cache (selftest/gpu-parity.json) ----------------------------------------------------

async function readParityCache() {
  try {
    const c = await readJson(PARITY_PATH);
    return c && typeof c === 'object' && !Array.isArray(c) ? c : {};
  } catch (e) {
    console.warn('separation: unreadable gpu-parity.json, ignoring it', e);
    return {};
  }
}

/** @param {string} key @param {object|null} entry null deletes */
async function writeParityEntry(key, entry) {
  const c = await readParityCache();
  if (entry) c[key] = JSON.parse(JSON.stringify(entry, keepNonFinite));
  else delete c[key];
  await writeJson(PARITY_PATH, c);
}

// ---- pause (sep/throttle) -----------------------------------------------------------------------

/**
 * Resolve at once unless paused; while paused emit a `paused` progress event and wait for
 * `sep/throttle {paused: false}` (or an abort).
 * @param {(p: object) => void} progress
 * @param {AbortSignal|undefined} signal
 */
function waitIfPaused(progress, signal) {
  if (!state.paused) return Promise.resolve();
  progress({ phase: SEP_PHASE.PAUSED });
  return new Promise((resolve, reject) => {
    const wake = () => {
      signal?.removeEventListener('abort', onAbort);
      resolve(undefined);
    };
    const onAbort = () => {
      state.resumeWaiters = state.resumeWaiters.filter((w) => w !== wake);
      reject(signal?.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'));
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    state.resumeWaiters.push(wake);
  });
}

// ---- ops -----------------------------------------------------------------------------------------

/**
 * Load the runtime once per worker: the first call decides about its build, its threads and its heap.
 * @param {number} numThreads
 * @param {{ build?: 'wasm', maxPages?: number|null }} [opts]
 */
async function startOrt(numThreads, opts) {
  if (!state.ort) {
    state.ort = await loadOrt({ numThreads, source: state.modelSource, ...opts });
    state.threads = numThreads;
  } else if (numThreads !== state.threads) {
    console.debug(`sep/init: ORT already runs ${state.threads} threads in this worker; numThreads ${numThreads} ignored`);
  }
}

/**
 * sep/init with `profile: 'light'`: the plain runtime and the light model of the rung (§5.4).
 * @param {{ rung: import('../js/contracts/types.js').SepRung, numThreads: number, maxPages?: number|null }} args
 * @param {Ctx} ctx
 */
async function initLight({ rung, numThreads, maxPages }, ctx) {
  const modelId = modelForRung(rung);
  if (rung !== state.rung) await release();
  state.rung = rung;
  await startOrt(numThreads, { build: 'wasm', maxPages });
  const { msCreate } = await openSession(modelId, 'wasm', ctx);
  state.backend = 'wasm';
  state.modelId = modelId;
  state.reason = 'light';
  return {
    backend: state.backend, modelId, rung, reason: state.reason, adapter: null, parity: null,
    threads: state.threads, ortThreads: state.ort.env.wasm.numThreads, msSessionCreate: msCreate,
  };
}

/**
 * sep/init: load ORT (thread count honoured only on the first init of this worker), probe WebGPU,
 * choose backend and model (§5.2), download the model and create its session.
 * `backend: 'wasm'` (optional, additive) forces the WASM path, e.g. after a gpu-mismatch.
 * @param {{ policy?: 'auto'|'htdemucs6s'|'scnet4', modelSource?: 'hf'|'local', numThreads?: number, backend?: Ep,
 *           profile?: 'desktop'|'light', rung?: any, maxPages?: number|null }} args
 * @param {Ctx} ctx
 */
async function init({
  policy = 'auto', modelSource = 'hf', numThreads = ORT_THREADS, backend: force, profile = 'desktop', rung, maxPages = null,
} = {}, ctx) {
  if (!SEP_POLICIES.includes(policy)) throw new TypeError(`sep/init: unknown policy ${String(policy)}`);
  if (modelSource !== 'hf' && modelSource !== 'local') throw new TypeError(`sep/init: unknown modelSource ${String(modelSource)}`);
  if (state.ort && (state.rung !== null) !== (profile === 'light')) throw new Error(`sep/init: this worker does not run the profile ${profile}`);
  state.modelSource = modelSource;
  if (profile === 'light') return initLight({ rung, numThreads, maxPages }, ctx);
  state.rung = null;
  await startOrt(numThreads);
  state.probe ??= await probeWebGpu();
  state.runtime ??= await runtimeInfo(state.ort);
  const probe = state.probe;
  state.key = probe.adapterInfo ? parityKey(probe.adapterInfo, state.runtime) : null;
  const cached = state.key ? (await readParityCache())[state.key] ?? null : null;

  /** @type {Ep} */
  let backend;
  let reason;
  if (policy === 'scnet4') [backend, reason] = ['wasm', 'policy'];
  else if (force === 'wasm') [backend, reason] = ['wasm', 'forced'];
  else if (!probe.ok) [backend, reason] = ['wasm', probe.reason];
  else if (cached && cached.ok === false) [backend, reason] = ['wasm', 'parity-failed'];
  else [backend, reason] = ['webgpu', cached ? 'parity-ok' : 'parity-pending'];
  // Candidates in order (§5.2 step 3): the chosen backend; WASM if the WebGPU session fails; SCNet (auto
  // only) if the 6-stem WASM session fails (memory).
  /** @type {[string, Ep, string][]} */
  const candidates = [[modelForPolicy(policy, backend), backend, reason]];
  if (backend === 'webgpu') candidates.push([modelForPolicy(policy, 'wasm'), 'wasm', 'webgpu-session-failed']);
  if (policy === 'auto' && candidates.at(-1)?.[0] !== 'scnet4') candidates.push(['scnet4', 'wasm', 'wasm-6stem-failed']);
  let opened = null;
  let modelId = '';
  for (const [i, [id, ep, why]] of candidates.entries()) {
    try {
      opened = await openSession(id, ep, ctx);
      [backend, reason] = [ep, why];
      break;
    } catch (e) {
      if (/** @type {any} */ (e)?.name === 'AbortError' || i === candidates.length - 1) throw e;
      console.warn(`sep/init: the ${id} session on ${ep} failed, trying ${candidates[i + 1][0]} on ${candidates[i + 1][1]}`, e);
    }
  }
  if (!opened) throw new Error('sep/init: no separation session could be created');
  modelId = opened.modelId;
  state.deviceLimits = null;
  if (backend === 'webgpu') {
    state.deviceLimits = await deviceLimits(state.ort);
    if (!deviceLimitsOk(state.deviceLimits)) {
      console.warn('sep/init: the WebGPU device ORT uses has too small buffer limits, using WASM', state.deviceLimits);
      await releaseSession(modelId, 'webgpu');
      [backend, reason] = ['wasm', 'device-limits'];
      modelId = (await openSession(modelForPolicy(policy, 'wasm'), 'wasm', ctx)).modelId;
    }
  }
  state.backend = backend;
  state.modelId = modelId;
  state.reason = reason;
  return {
    backend, modelId, reason,
    adapter: probe.adapterInfo,
    parity: cached ? { ok: !!cached.ok, snrDb: num(cached.snrDb), cached: true } : null,
    threads: state.threads,
    ortThreads: state.ort.env.wasm.numThreads,
    adapterLimits: probe.limits,
    deviceLimits: state.deviceLimits,
    msSessionCreate: opened.msCreate,
    parityKey: state.key,
  };
}

/**
 * sep/fetch: get the model of a rung into the OPFS and check it. It does not wait for the other ops, so a download can run
 * beside stage A.
 * @param {{ rung: import('../js/contracts/types.js').SepRung, modelSource?: 'hf'|'local' }} args
 * @param {Ctx} ctx
 */
async function fetchModel({ rung, modelSource }, ctx) {
  const id = modelForRung(rung);
  try {
    if (await modelStatus(id) !== 'ready') await modelBytes(id, ctx, modelSource);
  } catch (e) {
    throw isOutOfMemory(e) ? new LowMemoryError(rung, false) : e;
  }
  return {};
}

/**
 * sep/separate: GPU parity on the first use of this device, then the segment loop streaming into the
 * stem files, progress.json after each finalize, the per-song spot check on WebGPU.
 * @param {{ songId?: string, modelId?: string, frames: number, pcm?: import('../js/contracts/types.js').Pcm,
 *           mixPath?: string[], paths: { stems: Record<string, string[]>, progress: string[] }, resume?: boolean }} args
 * @param {Ctx} ctx
 */
async function separateOp({ modelId, frames, pcm, mixPath, paths, resume = false }, ctx) {
  const { emit, signal } = ctx;
  signal?.throwIfAborted(); // cancelled while waiting for an earlier op of this worker
  if (!state.ort || !state.modelId || !state.backend) throw new Error('sep/separate: call sep/init first');
  if (modelId && modelId !== state.modelId) throw new Error(`sep/separate: this worker was initialised for ${state.modelId}, not ${modelId}`);
  if (mixPath && !state.rung) throw new TypeError('sep/separate: mixPath needs the light profile');
  if (!Number.isInteger(frames) || frames < 1 || !(mixPath || pcm?.frames >= frames)) throw new RangeError(`sep/separate: bad frames ${frames}`);
  if (!paths?.stems || !paths?.progress) throw new TypeError('sep/separate: paths.stems and paths.progress are required');
  const id = state.modelId;
  const x = mixPath ? new MixFile(mixPath, frames) : pcmViews(/** @type {any} */ (pcm));
  /** @param {object} p */
  const progress = (p) => emit(EVT.SEP_PROGRESS, p);
  let backend = state.backend;

  /** @type {any} */
  let parity = null;
  if (backend === 'webgpu' && state.key) {
    const entry = (await readParityCache())[state.key];
    if (entry) {
      parity = { ok: !!entry.ok, snrDb: num(entry.snrDb), repeatDb: num(entry.repeatDb), cached: true };
    } else {
      const gpu = await openSession(id, 'webgpu', ctx);
      signal?.throwIfAborted();
      const r = await runParity({
        ort: state.ort, gpuSession: gpu.session, createWasmSession: () => referenceSession(id, ctx),
        modelId: /** @type {any} */ (id), x: /** @type {any} */ (x), frames, onProgress: progress, signal,
        waitIfPaused: () => waitIfPaused(progress, signal), // sep/throttle holds the parity runs too (§5.1)
      });
      const rt = /** @type {NonNullable<typeof state.runtime>} */ (state.runtime);
      await writeParityEntry(state.key, {
        ok: r.ok, snrDb: r.snrDb, repeatDb: r.repeatDb, ortVersion: rt.ortVersion, browser: rt.browser,
        date: new Date().toISOString(), ...(r.error ? { error: r.error } : {}),
      });
      parity = {
        ok: r.ok, snrDb: r.snrDb, repeatDb: r.repeatDb, cached: false, perRun: r.perRun, perRunRaw: r.perRunRaw,
        stemDb: r.stemDb, repeat: r.repeat, nan: r.nan, error: r.error,
      };
      if (!r.ok) {
        console.warn('sep/separate: GPU parity failed; this song and later ones use the WASM path', r);
        await releaseSession(id, 'webgpu');
        backend = 'wasm';
        state.backend = 'wasm';
        state.reason = 'parity-failed';
      }
    }
  }

  const { session } = await openSession(id, backend, ctx);
  const saved = resume ? await readJson(paths.progress) : null;
  /** @type {FileSystemSyncAccessHandle[]} */
  const handles = [];
  /** @type {Record<string, S16Writer>} */
  const writers = {};
  const openStems = async () => {
    for (const [stem, path] of Object.entries(paths.stems)) {
      const h = await openStem(path);
      handles.push(h);
      if (writers[stem]) writers[stem].handle = h;
      else writers[stem] = new S16Writer(h, frames, 2);
    }
  };
  const closeStems = () => {
    for (const h of handles.splice(0)) {
      try {
        h.close();
      } catch (err) {
        console.warn('separation: closing a stem file failed', err);
      }
    }
  };
  /** The files are closed meanwhile: a phone may stop the page in a pause, and another tab goes on with the song. */
  const pause = async () => {
    if (!state.paused) return;
    closeStems();
    await waitIfPaused(progress, signal);
    await openStems();
  };
  try {
    await openStems();
    const r = await separate({
      ort: state.ort, session, modelId: /** @type {any} */ (id), pcm: x, frames, writers, resume: saved,
      onProgress: progress, signal, isPaused: () => state.paused, waitIfPaused: pause,
      saveProgress: (p) => writeJson(paths.progress, p), overlap: backend === 'webgpu', spotCheck: backend === 'webgpu',
    });
    progress({ phase: SEP_PHASE.FINALIZE, segment: r.segments, segments: r.segments });
    return {
      modelId: id, backend, segments: r.segments, seconds: r.seconds, rtf: r.rtf, parity,
      spotCheckDb: r.spotCheckDb, segmentsRun: r.segmentsRun, firstSegment: r.firstSegment, resumed: r.resumed,
    };
  } catch (e) {
    // On a gpu-mismatch `separate` has already reset progress.json to segmentsDone 0 (the stems on disk
    // are suspect); here the device's parity verdict is dropped so the next song checks it again.
    if (e instanceof GpuMismatchError && state.key) {
      await writeParityEntry(state.key, null).catch((err) => console.warn('separation: could not clear the parity entry', err));
    }
    throw e;
  } finally {
    closeStems();
  }
}

/** Open a stem file for writing. @param {string[]} path */
async function openStem(path) {
  try {
    return await openSync(path, { create: true });
  } catch (e) {
    if (!['NoModificationAllowedError', 'InvalidStateError'].includes(/** @type {any} */ (e)?.name)) throw e;
    throw new Error('Another tab still has this song open. Close it, then press Resume.', { cause: e });
  }
}

/**
 * sep/throttle: pause or resume between segments (not serialized with the other ops). The segment at hand is saved before
 * the `paused` event, so its job may be ended from then on.
 * @param {{ paused: boolean }} args
 */
async function throttle({ paused }) {
  state.paused = !!paused;
  if (!state.paused) for (const wake of state.resumeWaiters.splice(0)) wake();
  return {};
}

/**
 * sep/release: drop every model session and the work arrays. The next op makes what it needs again. It waits for a running
 * op, so a caller that needs the memory now cancels `sep/separate` first.
 */
async function release() {
  for (const key of [...state.sessions.keys()]) {
    const [modelId, ep] = key.split('|');
    await releaseSession(modelId, /** @type {Ep} */ (ep));
  }
  releaseBuffers();
  return {};
}

/**
 * A deterministic band-limited test signal (when a self-test or benchmark gets no audio).
 * @param {number} frames
 * @returns {Float32Array[]}
 */
function syntheticMix(frames) {
  const out = [new Float32Array(frames), new Float32Array(frames)];
  for (let c = 0; c < 2; c++) {
    for (let k = 1; k <= 24; k++) {
      const w = (2 * Math.PI * (55 * k * (1 + 0.01 * c))) / SAMPLE_RATE;
      const a = 0.2 / k;
      for (let i = 0; i < frames; i++) out[c][i] += a * Math.sin(w * i + k);
    }
  }
  return out;
}

/**
 * sep/selftest: `istft` (JS _spec → JS iSTFT on segment 0), `gpu-vs-cpu` (the §5.2 parity procedure,
 * not cached), `full-parity` (core graph + JS iSTFT vs kramp's full graph on segment 0).
 * @param {{ tests: string[], pcm?: import('../js/contracts/types.js').Pcm }} args
 * @param {Ctx} ctx
 */
async function selftest({ tests, pcm }, ctx) {
  const { emit, signal } = ctx;
  signal?.throwIfAborted();
  if (!state.ort) throw new Error('sep/selftest: call sep/init first');
  const frames = pcm ? pcm.frames : 2 * HT.L;
  const x = pcm ? pcmViews(pcm) : syntheticMix(frames);
  const results = [];
  for (const name of tests ?? []) {
    signal?.throwIfAborted();
    emit(EVT.SEP_PROGRESS, { phase: SEP_PHASE.PREPARE, test: name });
    if (name === SEP_SELFTEST.ISTFT) {
      const seg = segmentInput(x, 0, HT.L, trackStats(x[0], x[1], frames), undefined, frames);
      const chans = [seg.subarray(0, HT.L), seg.subarray(HT.L)];
      const ist = new HtIstft({ sources: 1 });
      const err = (keepNyquist) => {
        const out = ist.run(specForSelfTest(chans, { keepNyquist }), null);
        let m = 0;
        for (let c = 0; c < 2; c++) for (let i = 1536; i < 342528; i++) m = Math.max(m, Math.abs(out[0][c][i] - chans[c][i]));
        return m;
      };
      const kept = err(true);
      const dropped = err(false);
      results.push({
        name, ok: kept < 1e-5, metric: kept, unit: 'max |Δ|',
        detail: JSON.stringify({ range: [1536, 342528], nyquistKept: kept, nyquistDropped: dropped }, keepNonFinite),
      });
    } else if (name === SEP_SELFTEST.GPU_VS_CPU) {
      if (!state.probe?.ok) {
        results.push({ name, ok: false, metric: NaN, unit: 'dB', detail: `no usable WebGPU adapter (${state.probe?.reason})` });
        continue;
      }
      const gpu = await openSession('htdemucs6s', 'webgpu', ctx);
      const dl = await deviceLimits(state.ort);
      const r = await runParity({
        ort: state.ort, gpuSession: gpu.session, createWasmSession: () => referenceSession(gpu.modelId, ctx),
        modelId: /** @type {any} */ (gpu.modelId), x, frames, signal,
        onProgress: (p) => emit(EVT.SEP_PROGRESS, p),
      });
      results.push({
        name, ok: r.ok, metric: r.snrDb, unit: 'dB',
        detail: JSON.stringify({
          repeatDb: r.repeatDb, perRun: r.perRun, perRunRaw: r.perRunRaw, stemDb: r.stemDb, repeat: r.repeat,
          nan: r.nan, error: r.error, gpuRuns: r.gpuRuns,
          msGpu: r.msGpu, msWasm: r.msWasm, adapter: state.probe.adapterInfo, adapterLimits: state.probe.limits,
          deviceLimits: dl, parityKey: state.key,
        }, keepNonFinite),
      });
    } else if (name === SEP_SELFTEST.FULL_PARITY) {
      const ep = state.probe?.ok ? 'webgpu' : 'wasm';
      const core = await openSession('htdemucs6s', ep, ctx);
      const full = await openSession('htdemucs6s_full', ep, ctx);
      try {
        const stats = trackStats(x[0], x[1], frames);
        const a = await new SegmentRunner({ ort: state.ort, session: core.session, plan: planFor('htdemucs6s', frames), x, stats }).once(0);
        const b = await new SegmentRunner({ ort: state.ort, session: full.session, plan: planFor('htdemucs6s_full', frames), x, stats }).once(0);
        const perStem = a.stems.map((st, s) => stemSnrDb(b.stems[s], st));
        const min = Math.min(...perStem);
        results.push({ name, ok: min >= 60, metric: min, unit: 'dB', detail: JSON.stringify({ ep, perStem, msCore: a.msRun, msFull: b.msRun }, keepNonFinite) });
      } finally {
        await releaseSession('htdemucs6s_full', ep);
      }
    } else {
      results.push({ name, ok: false, metric: NaN, unit: '', detail: `unknown self-test ${name}` });
    }
  }
  return { results };
}

/**
 * sep/benchmark: for every model × backend, create a fresh session (timed) and time `segments`
 * segments (input, run, JS DSP) at this worker's thread count; one call = one thread count.
 * @param {{ models: string[], backends: Ep[], segments?: number, pcm?: import('../js/contracts/types.js').Pcm }} args
 * @param {Ctx} ctx
 */
async function benchmark({ models, backends, segments = 3, pcm }, ctx) {
  const { emit, signal } = ctx;
  signal?.throwIfAborted();
  if (!state.ort) throw new Error('sep/benchmark: call sep/init first');
  const rows = [];
  for (const modelId of models ?? []) {
    for (const ep of backends ?? []) {
      signal?.throwIfAborted();
      const threads = state.ort.env.wasm.numThreads;
      if (ep === 'webgpu' && !state.probe?.ok) {
        rows.push({ modelId, backend: ep, threads, msPerSegment: NaN, rtf: NaN, msSessionCreate: NaN, error: `no usable WebGPU (${state.probe?.reason})` });
        continue;
      }
      const L = /** @type {any} */ (MODELS)[modelId].segment;
      const frames = pcm ? pcm.frames : L * (segments + 1);
      const x = pcm ? pcmViews(pcm) : syntheticMix(frames);
      const plan = planFor(/** @type {any} */ (modelId), frames);
      const n = Math.min(segments, plan.starts.length);
      await releaseSession(modelId, ep); // at most one session per (model, EP); time a fresh one
      const bytes = await modelBytes(modelId, ctx);
      const t0 = performance.now();
      const session = await createSession(state.ort, bytes, { ep, opt: /** @type {any} */ (optFor(/** @type {any} */ (modelId), ep)) });
      const msSessionCreate = performance.now() - t0;
      try {
        const runner = new SegmentRunner({ ort: state.ort, session, plan, x, stats: trackStats(x[0], x[1], frames) });
        const total = [];
        const run = [];
        const dsp = [];
        const input = [];
        for (let k = 0; k < n; k++) {
          signal?.throwIfAborted();
          emit(EVT.SEP_PROGRESS, { phase: SEP_PHASE.SEPARATE, segment: k, segments: n, modelId, backend: ep });
          const r = await runner.once(k);
          total.push(r.msInput + r.msRun + r.msDsp);
          run.push(r.msRun);
          dsp.push(r.msDsp);
          input.push(r.msInput);
        }
        const msPerSegment = median(total);
        rows.push({
          modelId, backend: ep, threads, msPerSegment, rtf: msPerSegment / 1000 / (plan.hop / SAMPLE_RATE),
          msSessionCreate, segments: n, msFirst: total[0], msSegments: total, msRun: median(run), msDsp: median(dsp),
          msInput: median(input), hopS: plan.hop / SAMPLE_RATE,
        });
      } finally {
        await session.release();
      }
    }
  }
  return { rows };
}

/** The handlers of the `sep/*` ops, for `serveRpc`. */
export const SEP_OPS = Object.freeze({
  [OP.SEP_INIT]: exclusive(watchMemory(init)),
  [OP.SEP_FETCH]: fetchModel,
  [OP.SEP_SEPARATE]: exclusive(watchMemory(separateOp)),
  [OP.SEP_THROTTLE]: throttle,
  [OP.SEP_RELEASE]: exclusive(release),
  [OP.SEP_SELFTEST]: exclusive(selftest),
  [OP.SEP_BENCHMARK]: exclusive(benchmark),
});
