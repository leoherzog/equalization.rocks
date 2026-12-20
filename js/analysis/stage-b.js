// Analysis stage B (ARCHITECTURE.md §2.8, §6.3): chords, key, jump graph, stem intensity and the
// follower reference, run in the analysis worker after separation (`an/stage-b`, `an/regrid`,
// `an/follower-ref`).
//
// Stems are read one at a time (never two reads outstanding) and reduced at once: the stereo pair
// becomes a 44.1 kHz mono (kept only for the instrument stem, the follower reference input) and a
// 22,050 Hz mono (decimate2), which is added into harm22k (harmonic stems) and backing22k, measured per
// bar for the intensity table, scanned for drum onsets (drums) and turned into a 50 fps level envelope
// (vocals). decimate2 is linear, so summing decimated stems equals decimating the summed stems (§6.1).
//
// The instrument stem is the player's part, resolved by the caller (`env.stem`, D28); without one it is
// the legacy stem, legacyRefStem(modelId): guitar on 6-stem models, other on 4-stem models. The seam
// backing is not: backing22k (the jump graph's timbre, loudness and fade bars) is a property of the song,
// pinned to every stem but the model's guitar stem whatever the player's instrument, so guitar analyses
// stay identical and jump points never move when the instrument changes.
//
// The follower reference of the instrument stem is computed with js/follow/reference.js (R2) when that
// module exists (dynamic import; skipped without a request when `env.modules` lists the existing modules
// and it is not among them); reference.js picks the stem's follower profile. It is written next to
// analysis.json as followerRefFile(sr, modelId, stem): the legacy stem keeps
// follower-<sr>-f<FEATURE_VERSION>-<modelId>.bin and a manifest entry without `stem`, any other stem gets
// …-<modelId>-<stem>.bin and an entry ending with `stem` (js/contracts/instruments.js). Its per-bar onset
// rate and activity are merged into the intensity table with mergePartRates: the legacy stem's into the
// instrumentOnsetRate / instrumentActiveFrac pair as before, any other stem's into intensity.parts[stem]
// (the pair stays null). Stage B rebuilds the table, so it holds only this stem's part; `an/follower-ref`
// adds a part to the table on disk and keeps the others (mergeFollowerRefResult, workers/analysis-worker.js).
//
// Pure module: no window, document, navigator or Web Audio at import time (OPFS is touched only
// inside the functions, and the writer/reader are injectable for tests).

import { SAMPLE_RATE, ANALYSIS_VERSION } from '../contracts/constants.js';
import { stemsForModel, harmonicStems, backingStems } from '../contracts/stems.js';
import { resolveRefStem, followerRefFile, followerRefEntry, mergePartRates } from '../contracts/instruments.js';
import { AN_STAGE } from '../contracts/messages.js';
import { monoMean, decimate2 } from '../dsp/resample.js';
import { writeFile as opfsWriteFile, readJson as opfsReadJson } from '../storage/opfs.js';
import { loadCqtPlan, cqt } from './cqt.js';
import { runChordMini, decodeChords, beatChords } from './chords.js';
import { estimateKey } from './key.js';
import { beatFeatures, jumpDetails, blockReasons, BLOCK, JUMP } from './jumpgraph.js';
import { barLevelsDb, drumOnsets, onsetsPerBeat, INTENSITY } from './intensity.js';

/** Repo-relative path of the follower reference module (R2). */
export const REFERENCE_MODULE = 'js/follow/reference.js';
/** Frames per vocals level value: 882 samples at 44.1 kHz = 50 fps. */
const VOCAL_HOP = SAMPLE_RATE / JUMP.vocalFps;

/** @typedef {import('../contracts/types.js').StemName} StemName */
/** @typedef {import('../contracts/types.js').Analysis} Analysis */
/** @typedef {import('../contracts/types.js').AnalysisB} AnalysisB */
/** @typedef {import('../contracts/types.js').FollowerRef} FollowerRef */
/** @typedef {import('../contracts/types.js').Intensity} Intensity */

/**
 * What the analysis worker passes in (S4's `stageBEnv`), plus optional test hooks.
 * @typedef {object} StageBEnv
 * @property {string} songId
 * @property {string} modelId separation model of the stems
 * @property {StemName|null} [stem] the resolved instrument stem: the follower reference and part rates are
 *   built from it (D28). Absent or null = legacyRefStem(modelId); a stem the model lacks throws RangeError.
 * @property {Partial<Record<StemName, string[]|string>>} stemPaths only the stems listed here are read
 * @property {number} frames stem length in 44.1 kHz frames
 * @property {string[]|string} dir the song's analysis directory (where the follower `.bin` goes)
 * @property {Analysis} [analysisA] the stage-A analysis (grid and sections); `runFollowerRef` reads analysis.json when absent
 * @property {any} [ort] onnxruntime-web module
 * @property {(id: string) => Promise<any>} [getSession] WASM session for a registry model (`chordmini`)
 * @property {(id: string) => Promise<Uint8Array|ArrayBuffer>} [getModelBytes] verified model bytes (`cqtplan`)
 * @property {(name: StemName) => Promise<Float32Array[]>|Float32Array[]} readStem the stem's stereo channels at 44.1 kHz
 * @property {(stage: string, value: number, max: number) => void} [onProgress]
 * @property {AbortSignal} [signal]
 * @property {string[]|null} [modules] repo-relative modules known to exist (the test runner's list)
 * @property {() => Promise<any>} [loadReference] test hook: returns the reference module or null
 * @property {(path: string[]|string, data: ArrayBuffer) => Promise<void>} [writeFile] test hook (default: OPFS)
 * @property {(path: string[]|string) => Promise<any>} [readJson] test hook (default: OPFS)
 * @property {number} [sr] follower reference sample rate (`an/follower-ref`; only 44,100)
 */

/** @param {AbortSignal|undefined} signal */
function checkAbort(signal) {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
}

/**
 * The instrument stem of a stage-B job: `env.stem`, or the legacy stem when it is absent (old callers and
 * tests). Throws RangeError when the model has no such stem (an instrument id such as 'keys' is not a stem).
 * The rule is resolveRefStem's, delegated to rather than repeated, so the job's stem cannot drift from the
 * stem its file name and manifest entry are resolved with; only the message gains this module's prefix.
 * @param {{ modelId: string, stem?: StemName|null }} env
 * @returns {StemName}
 */
export function resolveStem({ modelId, stem }) {
  try {
    return resolveRefStem(/** @type {any} */ (modelId), stem);
  } catch (e) {
    if (e instanceof RangeError) throw new RangeError(`stage B: ${e.message}`, { cause: e });
    throw e;
  }
}

/**
 * File name of the follower reference (§4.2): followerRefFile, kept under its old name for callers.
 * @param {number} sr
 * @param {string} modelId
 * @param {StemName|null} [stem] undefined or null = the legacy stem (today's name)
 */
export function followerRefName(sr, modelId, stem) {
  return followerRefFile(sr, /** @type {any} */ (modelId), stem);
}

/**
 * A file in `dir`, as a path of the same kind (array or string).
 * @param {string[]|string} dir
 * @param {string} name
 */
function inDir(dir, name) {
  return Array.isArray(dir) ? [...dir, name] : `${dir}/${name}`;
}

/**
 * Path of `name` in `dir` relative to the song directory (manifest `followerRefs[].file`).
 * @param {string[]|string} dir e.g. `['songs', songId, 'analysis', 'a1']`
 * @param {string} songId
 * @param {string} name
 */
export function songRelative(dir, songId, name) {
  const parts = Array.isArray(dir) ? dir.map(String) : String(dir).split('/').filter(Boolean);
  const i = parts.indexOf(songId);
  const rel = i >= 0 ? parts.slice(i + 1) : ['analysis', `a${ANALYSIS_VERSION}`];
  return [...rel, name].join('/');
}

/**
 * 50 fps level envelope (dBFS, floored) of a 44.1 kHz mono signal.
 * @param {Float32Array} x
 * @returns {Float32Array}
 */
export function levelEnvelopeDb(x) {
  const n = Math.ceil(x.length / VOCAL_HOP);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const a = i * VOCAL_HOP;
    const b = Math.min(x.length, a + VOCAL_HOP);
    let s = 0;
    for (let k = a; k < b; k++) s += x[k] * x[k];
    out[i] = s > 0 ? Math.max(JUMP.floorDb, 10 * Math.log10(s / (b - a))) : JUMP.floorDb;
  }
  return out;
}

/**
 * Read the stems one at a time and reduce each at once (§2.8). `instrument44k` is the mono of the resolved
 * instrument stem (resolveStem); `backing22k` does not depend on it.
 * @param {StageBEnv & { grid: Analysis }} env
 */
export async function reduceStems({ modelId, stem, stemPaths, frames, readStem, grid, signal, onProgress }) {
  const names = stemsForModel(/** @type {any} */ (modelId)).filter((s) => stemPaths?.[s]);
  const inst = resolveStem({ modelId, stem });
  const harm = new Set(harmonicStems(/** @type {any} */ (modelId)));
  // The seam backing is a property of the song, not of the player (D28): every stem but the model's guitar
  // stem, whatever the instrument, so jump points and guitar analyses do not change with the instrument.
  const back = new Set(backingStems(/** @type {any} */ (modelId), 'guitar'));
  const n22 = Math.ceil(frames / 2);
  const harm22k = new Float32Array(n22);
  const backing22k = new Float32Array(n22);
  /** @type {Float32Array|null} */ let instrument44k = null;
  /** @type {Float32Array|null} */ let vocalsRms = null;
  /** @type {number[]|null} */ let drumOnsetsPerBeat = null;
  /** @type {Partial<Record<StemName, number[]>>} */
  const barDb = {};
  for (let i = 0; i < names.length; i++) {
    checkAbort(signal);
    const name = names[i];
    const ch = await readStem(name);
    if (!Array.isArray(ch) || ch.length < 1 || ch.some((c) => c.length < frames)) {
      throw new RangeError(`stage B: stem ${name} has ${ch?.map?.((c) => c.length).join('/')} samples, ${frames} expected`);
    }
    const mono44 = monoMean(ch.map((c) => (c.length === frames ? c : c.subarray(0, frames))));
    if (name === inst) instrument44k = mono44;
    if (name === 'vocals') vocalsRms = levelEnvelopeDb(mono44);
    const mono22 = decimate2(mono44);
    if (harm.has(name)) for (let k = 0; k < n22; k++) harm22k[k] += mono22[k];
    if (back.has(name)) for (let k = 0; k < n22; k++) backing22k[k] += mono22[k];
    barDb[name] = barLevelsDb(mono22, grid, { sampleRate: INTENSITY.sampleRate });
    if (name === 'drums') drumOnsetsPerBeat = onsetsPerBeat(drumOnsets(mono22), grid);
    onProgress?.(AN_STAGE.CHORDS, i + 1, names.length + 2);
  }
  return { names, inst, harm22k, backing22k, instrument44k, vocalsRms, drumOnsetsPerBeat, barDb };
}

/**
 * The follower reference module, or null when it does not exist.
 * @param {StageBEnv} env
 */
async function loadReference(env) {
  if (env.loadReference) return env.loadReference();
  if (Array.isArray(env.modules) && !env.modules.includes(REFERENCE_MODULE)) return null;
  try {
    return await import(new URL('../follow/reference.js', import.meta.url).href);
  } catch (e) {
    console.warn('analysis: follower reference module not available', e);
    return null;
  }
}

/**
 * Compute, encode and write the follower reference of the instrument stem's signal (§8.2, §4.4).
 * @param {StageBEnv} env
 * @param {Float32Array} instrument44k the mono of the stem resolveStem(env) names
 * @param {Analysis} grid
 * @returns {Promise<{ followerRef: FollowerRef, stem: StemName, instrumentOnsetRate: number[]|null, instrumentActiveFrac: number[]|null, nRef: number }|null>}
 */
async function followerReference(env, instrument44k, grid) {
  const mod = await loadReference(env);
  if (!mod?.computeReference || !mod?.encodeRef) return null;
  const { songId, modelId, dir } = env;
  const sr = env.sr ?? SAMPLE_RATE;
  if (sr !== SAMPLE_RATE) throw new RangeError(`follower reference: sample rate ${sr} is not supported (stems are ${SAMPLE_RATE} Hz)`);
  const stem = resolveStem(env);
  // reference.js picks the stem's follower profile and writes a named one into the header.
  const ref = mod.computeReference(instrument44k, {
    sr,
    grid,
    modelId,
    stem,
    songId,
    onProgress: (/** @type {number} */ v, /** @type {number} */ max) => env.onProgress?.(AN_STAGE.FOLLOWER_REF, v, max),
  });
  const bytes = mod.encodeRef(ref);
  const name = followerRefFile(sr, /** @type {any} */ (modelId), stem);
  await (env.writeFile ?? opfsWriteFile)(inDir(dir, name), bytes);
  return {
    followerRef: followerRefEntry(sr, /** @type {any} */ (modelId), stem, songRelative(dir, songId, name)),
    stem,
    instrumentOnsetRate: ref.instrumentOnsetRate ?? null,
    instrumentActiveFrac: ref.instrumentActiveFrac ?? null,
    nRef: ref.nRef,
  };
}

/**
 * Run stage B [§6.3]: chords (CQT of harm22k, ChordMini, smoothing, beat chords), key, jump graph
 * (on backing22k), intensity, and the follower reference when js/follow/reference.js exists.
 * @param {StageBEnv} env
 * @returns {Promise<AnalysisB & { followerRef: FollowerRef|null, info: object }>}
 */
export async function runStageB(env) {
  const { modelId, frames, analysisA, ort, signal } = env;
  if (!analysisA) throw new Error('runStageB: analysisA (the stage-A analysis) is required');
  if (!(Number.isInteger(frames) && frames > 0)) throw new RangeError(`runStageB: frames must be a positive integer, got ${frames}`);
  const grid = analysisA;
  const progress = (/** @type {string} */ s, /** @type {number} */ v, /** @type {number} */ m) => env.onProgress?.(s, v, m);
  /** @type {Record<string, number>} */
  const ms = {};
  let t = performance.now();
  const lap = (/** @type {string} */ k) => {
    const now = performance.now();
    ms[k] = Math.round((now - t) * 10) / 10;
    t = now;
  };

  progress(AN_STAGE.CHORDS, 0, 1);
  const red = await reduceStems({ ...env, grid });
  lap('stems');
  if (!red.names.length) throw new Error(`stage B: no stem files given for ${modelId}`);

  checkAbort(signal);
  if (!env.getModelBytes || !env.getSession) throw new Error('runStageB: getModelBytes and getSession are required');
  const plan = loadCqtPlan(await env.getModelBytes('cqtplan'));
  const cq = cqt(plan, red.harm22k, { signal });
  lap('cqt');
  const session = await env.getSession('chordmini');
  lap('session');
  const logits = await runChordMini(session, cq.F, cq.frames, ort, { signal });
  lap('chordmini');
  const { frameIdx, segments } = decodeChords(logits, cq.frames);
  const bc = beatChords(frameIdx, grid);
  const chords = { beatChord: bc.beatChord, beatChordConf: bc.beatChordConf, beatTriad: bc.beatTriad, segments };
  const key = estimateKey(bc, grid);
  lap('decode');
  progress(AN_STAGE.CHORDS, 1, 1);

  checkAbort(signal);
  progress(AN_STAGE.JUMP, 0, 1);
  const features = beatFeatures(red.backing22k, { ...cq, hop: plan.config.hopLength, sampleRate: plan.config.sampleRate, binsPerOctave: plan.config.binsPerOctave }, grid, analysisA.beatConf);
  const det = jumpDetails({
    features,
    grid,
    sections: analysisA.sections,
    beatTriad: bc.beatTriad,
    beatChordConf: bc.beatChordConf,
    vocalsRms: red.vocalsRms,
  });
  const jump = det.jump;
  lap('jump');
  progress(AN_STAGE.JUMP, 1, 1);

  progress(AN_STAGE.INTENSITY, 0, 1);
  // The legacy pair is null until a reference is computed; for any other stem it stays null.
  /** @type {Intensity} */
  let intensity = {
    stems: red.names,
    barDb: red.names.map((s) => /** @type {number[]} */ (red.barDb[s])),
    drumOnsetsPerBeat: red.drumOnsetsPerBeat ?? new Array(grid.beats.length).fill(0),
    instrumentOnsetRate: null,
    instrumentActiveFrac: null,
  };
  progress(AN_STAGE.INTENSITY, 1, 1);

  checkAbort(signal);
  /** @type {FollowerRef|null} */
  let followerRef = null;
  if (red.instrument44k) {
    progress(AN_STAGE.FOLLOWER_REF, 0, 1);
    const ref = await followerReference(env, red.instrument44k, grid);
    if (ref) {
      followerRef = ref.followerRef;
      // Legacy stem: the pair, same JSON and key order as before; any other stem: intensity.parts[stem].
      intensity = /** @type {Intensity} */ (mergePartRates(intensity, ref.stem, /** @type {any} */ (modelId), {
        onsetRate: ref.instrumentOnsetRate,
        activeFrac: ref.instrumentActiveFrac,
      }));
    }
  }
  lap('followerRef');

  const nBars = det.nBars;
  const info = {
    ms,
    stems: red.names,
    instrument: red.inst, // the resolved instrument stem
    cqtFrames: cq.frames,
    tau: det.tau,
    tauInfo: det.tauInfo,
    vocalPhrases: det.phrases,
    fadeBars: Array.from(det.fade).flatMap((v, i) => (v ? [i] : [])),
    edges: jump.edges.length,
    cutsWithEdges: new Set(jump.edges.map((e) => e.from)).size,
    againBlocks: (analysisA.sections ?? []).map((s) => {
      const m = s.endBar <= nBars && s.startBar < nBars ? det.mask[s.endBar * nBars + s.startBar] : BLOCK.edge;
      return blockReasons(m);
    }),
  };
  console.debug('analysis: stage B done', info);
  return { chords, key, jump, intensity, followerRef, info };
}


/**
 * `an/follower-ref`: compute and write only the follower reference of one stem (for songs whose stage B
 * ran before it existed, or that are opened with another instrument) [§4.7]. Reads only that stem. The
 * caller merges the rates into analysis.json with mergeFollowerRefResult.
 * @param {StageBEnv} env
 * @returns {Promise<{ followerRef: FollowerRef, stem: StemName, instrumentOnsetRate: number[]|null, instrumentActiveFrac: number[]|null } | { skipped: true }>}
 */
export async function runFollowerRef(env) {
  const { stemPaths, frames, dir, signal } = env;
  const sr = env.sr ?? SAMPLE_RATE;
  if (sr !== SAMPLE_RATE) throw new RangeError(`an/follower-ref: sample rate ${sr} is not supported (stems are ${SAMPLE_RATE} Hz)`);
  const inst = resolveStem(env);
  const analysis = env.analysisA ?? (await (env.readJson ?? opfsReadJson)(inDir(dir, 'analysis.json')));
  if (!analysis) throw new Error('an/follower-ref: analysis.json is missing (run an/stage-a first)');
  if (!stemPaths?.[inst]) throw new Error(`an/follower-ref: no stem file for the instrument stem ${inst}`);
  checkAbort(signal);
  const ch = await env.readStem(inst);
  if (!Array.isArray(ch) || ch.some((c) => c.length < frames)) throw new RangeError(`an/follower-ref: stem ${inst} is shorter than ${frames} frames`);
  const mono = monoMean(ch.map((c) => (c.length === frames ? c : c.subarray(0, frames))));
  const ref = await followerReference({ ...env, sr, stem: inst }, mono, analysis);
  if (!ref) return { skipped: true };
  return { followerRef: ref.followerRef, stem: ref.stem, instrumentOnsetRate: ref.instrumentOnsetRate, instrumentActiveFrac: ref.instrumentActiveFrac };
}

/**
 * The intensity table `an/follower-ref` writes into analysis.json for runFollowerRef's result. The worker
 * and the Node tests both call this, so the merge they check is the one the worker runs. The legacy stem's
 * rates replace the pair exactly as the worker did before this round; any other stem's go into
 * intensity.parts and the other parts stay (mergePartRates). A skipped result has no stem, so the requested
 * one stands in: a skipped request for another stem leaves the table as it is, and a skipped legacy request
 * nulls the pair, as before.
 * @param {Intensity|null|undefined} intensity the table in analysis.json
 * @param {{ stem?: StemName, instrumentOnsetRate?: number[]|null, instrumentActiveFrac?: number[]|null, skipped?: true }} res
 *   runFollowerRef's result
 * @param {{ modelId: string, stem?: StemName|null }} args the an/follower-ref request
 * @returns {Intensity|null}
 */
export function mergeFollowerRefResult(intensity, res, { modelId, stem }) {
  return mergePartRates(intensity, res.stem ?? stem, /** @type {any} */ (modelId), {
    onsetRate: res.instrumentOnsetRate,
    activeFrac: res.instrumentActiveFrac,
  });
}
