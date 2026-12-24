// Analysis worker (ARCHITECTURE.md §2.8, §3.3, §6): one instance per job (an import, a repair, a regrid),
// created with getWorker('analysis') and terminated by the job owner, because ORT fixes its WASM thread
// count once per worker and WebAssembly memory never shrinks (§2.2, D18).
//
//   an/init         {modelSource, numThreads, warmup?} → {numThreads, requested, honoured, pthreads, …}
//   an/stage-a      {songId, pcm, frames, dir, user} → AnalysisA (writes analysis.json + beat-logits.f32)
//   an/stage-b      {songId, modelId, stem?, stemPaths, frames, dir} → AnalysisB & {followerRef}
//   an/regrid       {songId, dir, modelId, stem?, stemPaths, frames, mixPath, user} → Analysis & {followerRef}
//   an/follower-ref {songId, modelId, stem?, stemPaths, frames, sr, dir} → {followerRef, stem, …}
//
// `stem` is the player's instrument stem, resolved by the caller (D28); absent means the legacy stem
// (guitar on 6-stem models, other on 4-stem), so old callers behave as before. Stage B validates it
// against the model's stems and builds that stem's follower reference and part rates (js/analysis/stage-b.js).
// Stage B and regrid rewrite the intensity table, so it keeps only that stem's rates; an/follower-ref
// merges one stem's rates into analysis.json and keeps the other stems' parts.
//
// ORT loads on the first an/init with the caller's numThreads (default 4, D9); later inits keep it. All
// analysis models run on the WASM EP; sessions are created lazily and live as long as the worker
// [ANA §0]. Jobs run one at a time.

import { serveRpc } from '../js/util/rpc.js';
import { OP, EVT, AN_STAGE } from '../js/contracts/messages.js';
import { SAMPLE_RATE, PCM_SCALE } from '../js/contracts/constants.js';
import { importOrt } from '../js/util/ort.js';
import { MODELS } from '../js/contracts/models.js';
import { ensureModel } from '../js/storage/model-cache.js';
import { readJson, writeJson, writeFile, withSync } from '../js/storage/opfs.js';
import { readS16Into, readF32 } from '../js/storage/pcm-file.js';
import { decimate2 } from '../js/dsp/resample.js';
import { runStageA, regridA } from '../js/analysis/stage-a.js';
import { runStageB, runFollowerRef, mergeFollowerRefResult } from '../js/analysis/stage-b.js';

/** ORT WASM threads when the caller does not say (§3.1, D9). */
const DEFAULT_THREADS = 4;

// Diagnostics for an/init: count the workers this scope starts. The only ones are the pthreads of ORT's
// Emscripten runtime, so the count shows the thread pool ORT really built.
let spawned = 0;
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

const st = {
  /** @type {any} */ ort: null,
  /** @type {number|null} */ threads: null,
  /** @type {'hf'|'local'} */ modelSource: 'hf',
  /** @type {Map<string, Promise<any>>} */ sessions: new Map(),
};

/** @param {string[]|string} dir @param {string} name */
const inDir = (dir, name) => (Array.isArray(dir) ? [...dir, name] : `${dir}/${name}`);

/** @param {(evtOp: string, data?: any) => void} emit */
const progressOf = (emit) => (/** @type {string} */ stage, /** @type {number} */ value, /** @type {number} */ max) => emit(EVT.AN_PROGRESS, { stage, value, max });

/**
 * an/init: load ORT once with the requested WASM thread count.
 * @param {{ modelSource?: 'hf'|'local', numThreads?: number, warmup?: boolean }} [args]
 * @param {{ emit?: (evtOp: string, data?: any) => void, signal?: AbortSignal }} [ctx]
 */
async function init(args = {}, ctx = {}) {
  const { modelSource, numThreads, warmup = false } = args ?? {};
  if (modelSource === 'hf' || modelSource === 'local') st.modelSource = modelSource;
  const requested = Number.isInteger(numThreads) && /** @type {number} */ (numThreads) > 0 ? /** @type {number} */ (numThreads) : DEFAULT_THREADS;
  let honoured = false;
  if (!st.ort) {
    const ort = await importOrt({ source: st.modelSource });
    // ORT's native warnings arrive as console.error; keep errors only (F3 gotcha 1).
    ort.env.logLevel = 'error';
    ort.env.wasm.numThreads = requested;
    st.ort = ort;
    st.threads = requested;
    honoured = true;
  }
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

/**
 * Read a planar int16 stereo `.s16` file as two float channels.
 * @param {string[]|string} path
 * @param {number} frames
 * @returns {Promise<[Float32Array, Float32Array]>}
 */
async function readStereoS16(path, frames) {
  const L = new Float32Array(frames);
  const R = new Float32Array(frames);
  await withSync(path, { mode: 'read-only' }, (h) => readS16Into(h, frames, [L, R]));
  return [L, R];
}

/**
 * The 22,050 Hz mono mix from `mix.s16`, read in chunks (no full-length stereo copy).
 * @param {string[]|string} path
 * @param {number} frames
 */
async function readMix22k(path, frames) {
  const mono = new Float32Array(frames);
  const CH = 1 << 16;
  const l = new Int16Array(CH);
  const r = new Int16Array(CH);
  await withSync(path, { mode: 'read-only' }, (h) => {
    const need = frames * 4;
    if (h.getSize() < need) throw new RangeError(`mix file has ${h.getSize()} bytes, ${frames} stereo frames need ${need}`);
    for (let f = 0; f < frames; f += CH) {
      const n = Math.min(CH, frames - f);
      const gl = h.read(new Uint8Array(l.buffer, 0, 2 * n), { at: 2 * f });
      const gr = h.read(new Uint8Array(r.buffer, 0, 2 * n), { at: 2 * (frames + f) });
      if (gl !== 2 * n || gr !== 2 * n) throw new Error(`short read of the mix at frame ${f}`);
      for (let i = 0; i < n; i++) mono[f + i] = (l[i] * PCM_SCALE + r[i] * PCM_SCALE) * 0.5;
    }
  });
  return decimate2(mono);
}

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
    stageB: 'done',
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
    readStem: (/** @type {string} */ name) => {
      if (!stemPaths?.[name]) throw new Error(`no stem file for ${name}`);
      return readStereoS16(stemPaths[name], frames);
    },
    onProgress: progressOf(ctx.emit),
    signal: ctx.signal,
  };
}

// ---------------------------------------------------------------- handlers

/** @param {any} args @param {any} ctx */
async function stageA(args, ctx) {
  await ensureInit();
  const { songId, pcm, frames, dir, user } = args;
  const t0 = performance.now();
  const res = await runStageA({
    ort: st.ort,
    getSession: (id) => getSession(id, ctx),
    songId, pcm, frames, user,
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
  return res.analysis;
}

/** @param {any} args @param {any} ctx */
async function regrid(args, ctx) {
  await ensureInit();
  const { songId, dir, modelId, stem, stemPaths, frames, mixPath, user } = args;
  const t0 = performance.now();
  const logits = await withSync(inDir(dir, 'beat-logits.f32'), { mode: 'read-only' }, (h) => readF32(h));
  const mix22k = await readMix22k(mixPath, frames);
  const res = await regridA({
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
  return { chords: b.chords ?? null, key: b.key ?? null, jump: b.jump ?? null, intensity: b.intensity ?? null, followerRef: b.followerRef ?? null };
}

/** @param {any} args @param {any} ctx */
async function followerRef(args, ctx) {
  await ensureInit();
  const { dir } = args;
  const res = await runFollowerRef(stageBEnv(args, ctx));
  const analysis = await readJson(inDir(dir, 'analysis.json'));
  if (analysis?.intensity) {
    // One stem's rates (runFollowerRef validated the stem against the model): the legacy stem's replace the
    // pair exactly as before this round, any other stem's go into intensity.parts and the other parts stay.
    // The merge lives in stage-b.js, so the Node tests run this very function.
    analysis.intensity = mergeFollowerRefResult(analysis.intensity, res, args);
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

serveRpc(self, {
  [OP.AN_INIT]: exclusive(init),
  [OP.AN_STAGE_A]: exclusive(stageA),
  [OP.AN_STAGE_B]: exclusive(stageB),
  [OP.AN_REGRID]: exclusive(regrid),
  [OP.AN_FOLLOWER_REF]: exclusive(followerRef),
});
