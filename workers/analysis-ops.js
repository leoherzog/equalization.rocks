// The analysis ops (ARCHITECTURE.md §2.8, §3.3, §6), served by workers/analysis-worker.js and
// workers/import-worker.js.
//
//   an/init         {modelSource, numThreads, profile?, maxPages?, beatFrames?, linkseg?, warmup?}
//                     → {numThreads, requested, honoured, pthreads, …}
//   an/stage-a      {songId, pcm | mixPath, frames, dir, user} → AnalysisA & {heapBytes} (writes analysis.json +
//                     beat-logits.f32)
//   an/stage-b      {songId, modelId, stem, stemPaths, frames, dir} → AnalysisB & {followerRef, heapBytes}
//   an/throttle     {paused} → {}
//   an/regrid       {songId, dir, modelId, stem, stemPaths, frames, mixPath, user} → Analysis & {followerRef}
//   an/follower-ref {songId, modelId, stem, stemPaths, frames, sr, dir} → {followerRef, stem, …}
//
// `stem` is the player's instrument stem, resolved by the caller (D28). Stage B validates it
// against the model's stems and builds that stem's follower reference and part rates (js/analysis/stage-b.js).
// Stage B and regrid rewrite the intensity table, so it keeps only that stem's rates; an/follower-ref
// merges one stem's rates into analysis.json and keeps the other stems' parts. With `modelId: 'mix'`, `stem: null` and
// `stemPaths: {mix}` both take the chords and the jump points from the full mix, and analysis.json keeps `stageB:
// 'pending'` for the stage B of the stems.
//
// ORT loads on the first an/init with the caller's numThreads (default 4, D9), with `profile: 'light'` (phones and
// tablets) the plain build with a heap of `maxPages`; later inits keep it. an/follower-ref runs no model and needs no
// an/init. All analysis models run on the WASM EP; sessions are created lazily. They live as long as the worker
// [ANA §0], on the light profile only until their stage is done, so that the next model finds the memory. Jobs run one
// at a time; an/throttle holds the running one between two model runs.

import { OP, EVT, AN_STAGE } from '../js/contracts/messages.js';
import { SAMPLE_RATE, PCM_SCALE } from '../js/contracts/constants.js';
import { importOrt } from '../js/util/ort.js';
import { MODELS } from '../js/contracts/models.js';
import { ensureModel } from '../js/storage/model-cache.js';
import { readJson, writeJson, writeFile, withSync } from '../js/storage/opfs.js';
import { readF32 } from '../js/storage/pcm-file.js';
import { decimate2 } from '../js/dsp/resample.js';
import { runStageA, regridA } from '../js/analysis/stage-a.js';
import { runStageB, runFollowerRef, mergeFollowerRefResult } from '../js/analysis/stage-b.js';

/** ORT WASM threads when the caller does not say (§3.1, D9). */
const DEFAULT_THREADS = 4;

let spawned = 0;
/** @type {WebAssembly.Memory|null} */
let heap = null;
let watched = false;

/**
 * Diagnostics of ORT's Emscripten runtime, which tells neither its thread pool nor its heap: count the workers of this
 * scope, which are its pthreads only, and keep its heap, the only large shared memory. Called before ORT loads: by
 * an/init, and by the import worker, where the separation can load it first.
 */
export function watchRuntime() {
  if (watched) return;
  watched = true;
  const NativeWorker = globalThis.Worker;
  if (typeof NativeWorker === 'function') {
    globalThis.Worker = class CountingWorker extends NativeWorker {
      /** @param {ConstructorParameters<typeof Worker>} args */
      constructor(...args) {
        super(...args);
        spawned += 1;
      }
    };
  }
  WebAssembly.Memory = new Proxy(WebAssembly.Memory, {
    construct(Memory, [d]) {
      const memory = new Memory(d);
      if (d.shared && d.maximum > 1) heap = memory;
      return memory;
    },
  });
}
/** Bytes of ORT's heap, which never shrinks: the most that all runs in this worker needed so far. */
const heapBytes = () => heap?.buffer.byteLength ?? 0;

const st = {
  /** @type {any} */ ort: null,
  /** @type {number|null} */ threads: null,
  /** @type {'hf'|'local'} */ modelSource: 'hf',
  light: false,
  /** @type {number|undefined} */ beatFrames: undefined,
  /** @type {import('../js/analysis/linkseg.js').LinksegLimits|undefined} */ linkseg: undefined,
  /** @type {Map<string, Promise<any>>} */ sessions: new Map(),
  /** @type {PromiseWithResolvers<void>|null} set while an/throttle holds the analysis */ hold: null,
};

/** @param {string[]|string} dir @param {string} name */
const inDir = (dir, name) => (Array.isArray(dir) ? [...dir, name] : `${dir}/${name}`);

/** @param {(evtOp: string, data?: any) => void} emit */
const progressOf = (emit) => (/** @type {string} */ stage, /** @type {number} */ value, /** @type {number} */ max) => emit(EVT.AN_PROGRESS, { stage, value, max });

/**
 * an/init: load ORT once with the requested profile and WASM thread count, and keep the limits of the model runs.
 * @param {{ modelSource?: 'hf'|'local', numThreads?: number, profile?: 'desktop'|'light', maxPages?: number|null,
 *   beatFrames?: number, linkseg?: import('../js/analysis/linkseg.js').LinksegLimits, warmup?: boolean }} [args]
 * @param {{ emit?: (evtOp: string, data?: any) => void, signal?: AbortSignal }} [ctx]
 */
async function init(args = {}, ctx = {}) {
  const { modelSource, numThreads, profile, maxPages, beatFrames, linkseg, warmup = false } = args ?? {};
  if (modelSource === 'hf' || modelSource === 'local') st.modelSource = modelSource;
  const requested = Number.isInteger(numThreads) && /** @type {number} */ (numThreads) > 0 ? /** @type {number} */ (numThreads) : DEFAULT_THREADS;
  let honoured = false;
  if (!st.ort) {
    watchRuntime();
    const light = profile === 'light';
    const ort = await importOrt({ source: st.modelSource, ...(light && { build: 'wasm', maxPages }) });
    // ORT's native warnings arrive as console.error; keep errors only.
    ort.env.logLevel = 'error';
    ort.env.wasm.numThreads = requested;
    st.ort = ort;
    st.threads = requested;
    st.light = light;
    honoured = true;
  }
  st.beatFrames = beatFrames;
  st.linkseg = linkseg;
  if (warmup) await getSession('beatthis', ctx);
  return {
    numThreads: st.ort.env.wasm.numThreads,
    requested,
    honoured,
    pthreads: spawned,
    wasmReady: st.sessions.size > 0,
    ortVersion: st.ort.env.versions?.web ?? st.ort.env.versions?.common ?? null,
    modelSource: st.modelSource,
    crossOriginIsolated: globalThis.crossOriginIsolated === true,
  };
}

async function ensureInit() {
  if (!st.ort) await init({});
}

/** an/throttle: hold the running op before its next model run, or let it go on. Never waits for that op. */
async function throttle(/** @type {{ paused?: boolean }} */ { paused } = {}) {
  if (paused) st.hold ??= Promise.withResolvers();
  else {
    st.hold?.resolve();
    st.hold = null;
  }
  return {};
}

/** Settles when an/throttle lets go; rejects with the signal's reason when the job is cancelled meanwhile. */
async function waitIfPaused(/** @type {AbortSignal|undefined} */ signal) {
  // A run of the plain build is one synchronous call, so without this turn no message arrives before the last run.
  await new Promise((go) => setTimeout(go));
  while (st.hold && !signal?.aborted) {
    const { promise } = st.hold;
    await new Promise((go) => {
      promise.then(go);
      signal?.addEventListener('abort', go, { once: true });
    });
  }
  signal?.throwIfAborted();
}

/**
 * A lazily created WASM session for a registry model (bytes through the OPFS model cache).
 * @param {string} id
 * @param {{ emit?: (evtOp: string, data?: any) => void, signal?: AbortSignal }} [ctx]
 */
function getSession(id, { emit, signal } = {}) {
  let p = st.sessions.get(id);
  if (!p) {
    p = (async () => {
      const bytes = await getModelBytes(id, { emit, signal });
      return st.ort.InferenceSession.create(bytes, {
        executionProviders: ['wasm'],
        graphOptimizationLevel: 'all',
        logSeverityLevel: 3,
      });
    })();
    st.sessions.set(id, p);
    p.catch(() => { if (st.sessions.get(id) === p) st.sessions.delete(id); });
  }
  return p;
}

/** On the light profile: end a model's session, so that the next model finds its memory free. @param {string} id */
async function endSession(id) {
  const p = st.sessions.get(id);
  if (!st.light || !p) return;
  st.sessions.delete(id);
  await p.then((s) => s.release()).catch(() => {}); // a session that was never made has nothing to end
}

/** What both stages need to know about their model runs (js/analysis/stage-a.js RunOptions). @param {any} ctx */
const runOptions = (ctx) => ({
  light: st.light, beatFrames: st.beatFrames, linkseg: st.linkseg, endSession, waitIfPaused: () => waitIfPaused(ctx.signal),
});

/**
 * Verified model bytes from OPFS (downloaded on first use).
 * @param {string} id
 * @param {{ emit?: (evtOp: string, data?: any) => void, signal?: AbortSignal }} [ctx]
 */
function getModelBytes(id, { emit, signal } = {}) {
  if (!Object.hasOwn(MODELS, id)) throw new TypeError(`unknown model id: ${id}`);
  return ensureModel(id, {
    source: st.modelSource,
    signal,
    onProgress: (loaded, total) => emit?.(EVT.AN_PROGRESS, { stage: AN_STAGE.DOWNLOAD, value: loaded, max: total, model: id }),
  });
}

/** The mean of two int16 samples as the float32 channels of a stem give it (js/dsp/resample.js monoMean). */
const stemMean = (/** @type {number} */ l, /** @type {number} */ r) => (Math.fround(l * PCM_SCALE) + Math.fround(r * PCM_SCALE)) * 0.5;
/** The same in one step, for the mix. */
const mixMean = (/** @type {number} */ l, /** @type {number} */ r) => (l * PCM_SCALE + r * PCM_SCALE) * 0.5;

/**
 * The mono of a planar int16 stereo `.s16` file, read in blocks (no full-length stereo copy).
 * @param {string[]|string} path
 * @param {number} frames
 * @param {(l: number, r: number) => number} mean
 */
async function readMono(path, frames, mean) {
  const mono = new Float32Array(frames);
  const CH = 1 << 16;
  const l = new Int16Array(CH);
  const r = new Int16Array(CH);
  await withSync(path, { mode: 'read-only' }, (h) => {
    const need = frames * 4;
    if (h.getSize() < need) throw new RangeError(`${path} has ${h.getSize()} bytes, ${frames} stereo frames need ${need}`);
    for (let f = 0; f < frames; f += CH) {
      const n = Math.min(CH, frames - f);
      const gl = h.read(new Uint8Array(l.buffer, 0, 2 * n), { at: 2 * f });
      const gr = h.read(new Uint8Array(r.buffer, 0, 2 * n), { at: 2 * (frames + f) });
      if (gl !== 2 * n || gr !== 2 * n) throw new Error(`short read of ${path} at frame ${f}`);
      for (let i = 0; i < n; i++) mono[f + i] = mean(l[i], r[i]);
    }
  });
  return mono;
}

/** The 22,050 Hz mono mix from `mix.s16`. @param {string[]|string} path @param {number} frames */
const readMix22k = async (path, frames) => decimate2(await readMono(path, frames, mixMean));

/**
 * Merge a stage-B result into an Analysis (§4.5).
 * @param {any} analysis
 * @param {any} b
 * @param {string} modelId
 */
function mergeStageB(analysis, b, modelId) {
  return {
    ...analysis,
    chords: b.chords ?? null,
    key: b.key ?? null,
    jump: b.jump ?? null,
    intensity: b.intensity ?? null,
    stageB: modelId === 'mix' ? 'pending' : 'done',
    inputs: {
      ...analysis.inputs,
      stemsModelId: modelId,
      models: { ...analysis.inputs.models, chordmini: b.chords ? MODELS.chordmini.sha256 : null },
    },
  };
}

/** The environment of runStageB and runFollowerRef (js/analysis/stage-b.js StageBEnv). */
function stageBEnv(/** @type {any} */ args, /** @type {any} */ ctx) {
  const { stemPaths, frames } = args;
  return {
    ...args,
    ort: st.ort,
    getSession: (/** @type {string} */ id) => getSession(id, ctx),
    getModelBytes: (/** @type {string} */ id) => getModelBytes(id, ctx),
    readStem: async (/** @type {string} */ name) => {
      if (!stemPaths?.[name]) throw new Error(`no stem file for ${name}`);
      return [await readMono(stemPaths[name], frames, stemMean)];
    },
    ...runOptions(ctx),
    onProgress: progressOf(ctx.emit),
    signal: ctx.signal,
  };
}

// ---------------------------------------------------------------- handlers

/** @param {any} args @param {any} ctx */
async function stageA(args, ctx) {
  await ensureInit();
  const { songId, pcm, mixPath, frames, dir, user } = args;
  const t0 = performance.now();
  const res = await runStageA({
    ...runOptions(ctx),
    ort: st.ort,
    getSession: (id) => getSession(id, ctx),
    songId, frames, user,
    ...(pcm ? { pcm } : { mix22k: await readMix22k(mixPath, frames) }),
    signal: ctx.signal,
    onProgress: progressOf(ctx.emit),
  });
  if (dir) {
    await writeFile(inDir(dir, 'beat-logits.f32'), res.logits.buffer);
    await writeJson(inDir(dir, 'analysis.json'), res.analysis);
  }
  const info = { ...res.info, totalMs: performance.now() - t0, threads: st.ort.env.wasm.numThreads, pthreads: spawned };
  ctx.emit(EVT.AN_PROGRESS, { stage: AN_STAGE.SECTIONS, value: 1, max: 1, info });
  console.debug('analysis: stage A done', info);
  return { ...res.analysis, heapBytes: heapBytes() };
}

/** @param {any} args @param {any} ctx */
async function regrid(args, ctx) {
  await ensureInit();
  const { songId, dir, modelId, stem, stemPaths, frames, mixPath, user } = args;
  const t0 = performance.now();
  const logits = await withSync(inDir(dir, 'beat-logits.f32'), { mode: 'read-only' }, (h) => readF32(h));
  const mix22k = await readMix22k(mixPath, frames);
  const res = await regridA({
    ...runOptions(ctx),
    ort: st.ort,
    getSession: (id) => getSession(id, ctx),
    songId, mix22k, logits, duration: frames / SAMPLE_RATE, user,
    signal: ctx.signal,
    onProgress: progressOf(ctx.emit),
  });
  /** @type {any} */
  let analysis = res.analysis;
  let followerRef = null;
  if (modelId && stemPaths) {
    const b = await runStageB(stageBEnv({ songId, modelId, stem, stemPaths, frames, dir, analysisA: analysis }, ctx));
    analysis = mergeStageB(analysis, b, modelId);
    followerRef = b.followerRef ?? null;
  } else {
    // The old stage-B results belong to the old grid; without stems they are dropped.
    analysis = { ...analysis, stageB: 'pending' };
  }
  await writeJson(inDir(dir, 'analysis.json'), analysis);
  const info = { ...res.info, totalMs: performance.now() - t0 };
  ctx.emit(EVT.AN_PROGRESS, { stage: AN_STAGE.SECTIONS, value: 1, max: 1, info });
  return { ...analysis, followerRef };
}

/** @param {any} args @param {any} ctx */
async function stageB(args, ctx) {
  await ensureInit();
  const { modelId, dir } = args;
  const analysisA = await readJson(inDir(dir, 'analysis.json'));
  if (!analysisA) throw new Error('an/stage-b: analysis.json is missing (run an/stage-a first)');
  const b = await runStageB(stageBEnv({ ...args, analysisA }, ctx));
  await writeJson(inDir(dir, 'analysis.json'), mergeStageB(analysisA, b, modelId));
  return { chords: b.chords ?? null, key: b.key ?? null, jump: b.jump ?? null, intensity: b.intensity ?? null, followerRef: b.followerRef ?? null, heapBytes: heapBytes() };
}

/** @param {any} args @param {any} ctx */
async function followerRef(args, ctx) {
  const { dir } = args;
  const res = await runFollowerRef(stageBEnv(args, ctx));
  const analysis = await readJson(inDir(dir, 'analysis.json'));
  if (analysis?.intensity) {
    // The merge lives in stage-b.js, so the Node tests run this very function.
    analysis.intensity = mergeFollowerRefResult(analysis.intensity, res);
    await writeJson(inDir(dir, 'analysis.json'), analysis);
  }
  return res;
}

// One job at a time: the sessions and the WASM heap are shared.
let tail = Promise.resolve();
/** @template A, R @param {(args: A, ctx: any) => Promise<R>} fn */
const exclusive = (fn) => (/** @type {A} */ args, /** @type {any} */ ctx) => {
  const run = tail.then(() => fn(args, ctx));
  tail = run.catch(() => {});
  return run;
};

/** The handlers of the `an/*` ops, for `serveRpc`. */
export const AN_OPS = Object.freeze({
  [OP.AN_INIT]: exclusive(init),
  [OP.AN_STAGE_A]: exclusive(stageA),
  [OP.AN_STAGE_B]: exclusive(stageB),
  [OP.AN_THROTTLE]: throttle,
  [OP.AN_REGRID]: exclusive(regrid),
  [OP.AN_FOLLOWER_REF]: exclusive(followerRef),
});
