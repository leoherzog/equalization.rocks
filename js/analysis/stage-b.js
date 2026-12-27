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
// The instrument stem is the player's part, resolved by the caller (`env.stem`, D28). The seam backing is not:
// backing22k (the jump graph's timbre, loudness and fade bars) is a property of the song, pinned to every stem but
// the model's guitar stem whatever the player's instrument, so jump points never move when the instrument changes.
//
// The follower reference of the instrument stem is computed with js/follow/reference.js, which picks the
// stem's follower profile, and is written next to analysis.json as followerRefFile(sr, modelId, stem). Its per-bar
// onset rate and activity go into intensity.parts[stem]. Stage B rebuilds the table, so it holds only this stem's
// part; `an/follower-ref` adds a part to the table on disk and keeps the others (mergeFollowerRefResult,
// workers/analysis-ops.js).
//
// With `modelId: 'mix'` there are no stems: the chords and the jump points come from the full mix, for a song that is
// played before it is separated. No stem then hides a seam, so the rules find about twice as many jump points, and
// `mixJump` keeps the better half. There is no intensity table and no follower reference.
//
// Pure module: no window, document, navigator or Web Audio at import time (OPFS is touched only
// inside the functions, and the writer/reader are injectable for tests).

import { SAMPLE_RATE, ANALYSIS_VERSION } from '../contracts/constants.js';
import { stemsForModel, harmonicStems, backingStems } from '../contracts/stems.js';
import { checkStem, followerRefFile, followerRefEntry, mergePartRates } from '../contracts/instruments.js';
import { AN_STAGE } from '../contracts/messages.js';
import { monoMean, decimate2 } from '../dsp/resample.js';
import { writeFile as opfsWriteFile, readJson as opfsReadJson } from '../storage/opfs.js';
import { computeReference, encodeRef } from '../follow/reference.js';
import { loadCqtPlan, cqt } from './cqt.js';
import { runChordMini, decodeChords, beatChords } from './chords.js';
import { estimateKey } from './key.js';
import { beatFeatures, jumpDetails, blockReasons, BLOCK, JUMP } from './jumpgraph.js';
import { barLevelsDb, drumOnsets, onsetsPerBeat, INTENSITY } from './intensity.js';

/** Frames per vocals level value: 882 samples at 44.1 kHz = 50 fps. */
const VOCAL_HOP = SAMPLE_RATE / JUMP.vocalFps;

/** The jump points of the mix: the largest q that is kept, of those within JUMP.edgeMaxQ. */
const MIX_MAX_Q = 0.85;

/** @typedef {import('../contracts/types.js').StemName} StemName */
/** @typedef {import('../contracts/types.js').Analysis} Analysis */
/** @typedef {import('../contracts/types.js').AnalysisB} AnalysisB */
/** @typedef {import('../contracts/types.js').FollowerRef} FollowerRef */
/** @typedef {import('../contracts/types.js').Intensity} Intensity */

/**
 * What the analysis worker passes in (its `stageBEnv`), plus optional test hooks.
 * @typedef {object} StageBEnv
 * @property {string} songId
 * @property {string} modelId separation model of the stems, or 'mix'
 * @property {StemName|null} stem the resolved instrument stem: the follower reference and part rates are built from it
 *   (D28); a stem the model lacks throws RangeError. Null with 'mix'.
 * @property {Partial<Record<StemName|'mix', string[]|string>>} stemPaths only the stems listed here are read
 * @property {number} frames stem length in 44.1 kHz frames
 * @property {string[]|string} dir the song's analysis directory (where the follower `.bin` goes)
 * @property {Analysis} [analysisA] the stage-A analysis (grid and sections); `runFollowerRef` reads analysis.json when absent
 * @property {any} [ort] onnxruntime-web module
 * @property {(id: string) => Promise<any>} [getSession] WASM session for a registry model (`chordmini`)
 * @property {(id: string) => Promise<Uint8Array|ArrayBuffer>} [getModelBytes] verified model bytes (`cqtplan`)
 * @property {(name: any) => Promise<Float32Array[]>|Float32Array[]} readStem the stem's channels at 44.1 kHz, or its
 *   mono as the only channel (js/dsp/resample.js monoMean gives the same samples)
 * @property {(stage: string, value: number, max: number) => void} [onProgress]
 * @property {AbortSignal} [signal]
 * @property {(id: string) => Promise<void>} [endSession] called when a model is done
 * @property {() => Promise<void>} [waitIfPaused] awaited before every model run
 * @property {(path: string[]|string, data: ArrayBuffer) => Promise<void>} [writeFile] test hook (default: OPFS)
 * @property {(path: string[]|string) => Promise<any>} [readJson] test hook (default: OPFS)
 * @property {number} [sr] follower reference sample rate (`an/follower-ref`; only 44,100)
 */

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
 * The mono of a stem as `readStem` gave it, `frames` long.
 * @param {Float32Array[]} ch
 * @param {number} frames
 */
function monoOf(ch, frames) {
  const full = ch.map((c) => (c.length === frames ? c : c.subarray(0, frames)));
  return full.length === 1 ? full[0] : monoMean(full);
}

/**
 * A stem as `readStem` gives it, checked for its length, as mono.
 * @param {StageBEnv['readStem']} readStem
 * @param {string} name
 * @param {number} frames
 */
async function readMono(readStem, name, frames) {
  const ch = await readStem(name);
  if (!Array.isArray(ch) || ch.length < 1 || ch.some((c) => c.length < frames)) {
    throw new RangeError(`stage B: stem ${name} has ${ch?.map?.((c) => c.length).join('/')} samples, ${frames} expected`);
  }
  return monoOf(ch, frames);
}

/**
 * What stage B needs of a song without stems: the mix is the harmony and the backing.
 * @param {StageBEnv} env
 */
async function reduceMix({ frames, readStem }) {
  const mix22k = decimate2(await readMono(readStem, 'mix', frames));
  return { names: ['mix'], inst: null, harm22k: mix22k, backing22k: mix22k, instrument44k: null, vocalsRms: null, drumOnsetsPerBeat: null, barDb: {} };
}

/**
 * The jump graph of the mix with a stricter threshold: the same seams, every q larger.
 * @param {import('../contracts/types.js').Jump} jump
 * @returns {import('../contracts/types.js').Jump}
 */
export function mixJump(jump) {
  const q = (/** @type {number|null} */ v) => (v === null ? null : Math.round((v / MIX_MAX_Q) * 1e4) / 1e4);
  return {
    ...jump,
    tau: jump.tau === null ? null : jump.tau * MIX_MAX_Q,
    edges: jump.edges.filter((e) => e.q <= MIX_MAX_Q * JUMP.edgeMaxQ).map((e) => ({ ...e, q: /** @type {number} */ (q(e.q)) })),
    vampQ: /** @type {any} */ (Object.fromEntries(Object.entries(jump.vampQ).map(([n, v]) => [n, v.map(q)]))),
    againQ: jump.againQ.map(q),
    nextQ: jump.nextQ.map(q),
    outQ: jump.outQ.map(q),
  };
}

/**
 * Read the stems one at a time and reduce each at once (§2.8). `instrument44k` is the mono of the resolved
 * instrument stem (`stem`); `backing22k` does not depend on it.
 * @param {StageBEnv & { grid: Analysis }} env
 */
export async function reduceStems({ modelId, stem, stemPaths, frames, readStem, grid, signal, onProgress }) {
  const names = stemsForModel(/** @type {any} */ (modelId)).filter((s) => stemPaths?.[s]);
  const inst = checkStem(/** @type {any} */ (modelId), /** @type {StemName} */ (stem));
  const harm = new Set(harmonicStems(/** @type {any} */ (modelId)));
  // The seam backing is a property of the song, not of the player (D28): every stem but the model's guitar
  // stem, whatever the instrument, so jump points do not change with the instrument.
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
    signal?.throwIfAborted();
    const name = names[i];
    const mono44 = await readMono(readStem, name, frames);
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
 * Compute, encode and write the follower reference of the instrument stem's signal (§8.2, §4.4).
 * @param {StageBEnv} env
 * @param {Float32Array} instrument44k the mono of env.stem
 * @param {Analysis} grid
 * @returns {Promise<{ followerRef: FollowerRef, stem: StemName, instrumentOnsetRate: number[], instrumentActiveFrac: number[], nRef: number }>}
 */
async function followerReference(env, instrument44k, grid) {
  const { songId, modelId, dir } = env;
  const stem = /** @type {StemName} */ (env.stem);
  const sr = env.sr ?? SAMPLE_RATE;
  if (sr !== SAMPLE_RATE) throw new RangeError(`follower reference: sample rate ${sr} is not supported (stems are ${SAMPLE_RATE} Hz)`);
  // reference.js picks the stem's follower profile and writes it into the header.
  const ref = computeReference(instrument44k, {
    sr,
    grid,
    modelId,
    stem,
    songId,
    onProgress: (/** @type {number} */ v, /** @type {number} */ max) => env.onProgress?.(AN_STAGE.FOLLOWER_REF, v, max),
  });
  const bytes = encodeRef(ref);
  const name = followerRefFile(sr, /** @type {any} */ (modelId), stem);
  await (env.writeFile ?? opfsWriteFile)(inDir(dir, name), bytes);
  return {
    followerRef: followerRefEntry(sr, /** @type {any} */ (modelId), stem, songRelative(dir, songId, name)),
    stem,
    instrumentOnsetRate: /** @type {number[]} */ (ref.instrumentOnsetRate),
    instrumentActiveFrac: /** @type {number[]} */ (ref.instrumentActiveFrac),
    nRef: ref.nRef,
  };
}

/**
 * Run stage B [§6.3]: chords (CQT of harm22k, ChordMini, smoothing, beat chords), key, jump graph
 * (on backing22k), intensity, and the follower reference.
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
  const ofMix = modelId === 'mix';
  const red = ofMix ? await reduceMix(env) : await reduceStems({ ...env, grid });
  lap('stems');
  if (!red.names.length) throw new Error(`stage B: no stem files given for ${modelId}`);

  signal?.throwIfAborted();
  if (!env.getModelBytes || !env.getSession) throw new Error('runStageB: getModelBytes and getSession are required');
  const plan = loadCqtPlan(await env.getModelBytes('cqtplan'));
  const cq = cqt(plan, red.harm22k, { signal });
  lap('cqt');
  const session = await env.getSession('chordmini');
  lap('session');
  const logits = await runChordMini(session, cq.F, cq.frames, ort, { signal, waitIfPaused: env.waitIfPaused })
    .finally(() => env.endSession?.('chordmini'));
  lap('chordmini');
  const { frameIdx, segments } = decodeChords(logits, cq.frames);
  const bc = beatChords(frameIdx, grid);
  const chords = { beatChord: bc.beatChord, beatChordConf: bc.beatChordConf, beatTriad: bc.beatTriad, segments };
  const key = estimateKey(bc, grid);
  lap('decode');
  progress(AN_STAGE.CHORDS, 1, 1);

  signal?.throwIfAborted();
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
  const jump = ofMix ? mixJump(det.jump) : det.jump;
  lap('jump');
  progress(AN_STAGE.JUMP, 1, 1);

  progress(AN_STAGE.INTENSITY, 0, 1);
  /** @type {Intensity|null} */
  let intensity = ofMix ? null : {
    stems: /** @type {StemName[]} */ (red.names),
    barDb: red.names.map((s) => /** @type {number[]} */ (red.barDb[/** @type {StemName} */ (s)])),
    drumOnsetsPerBeat: red.drumOnsetsPerBeat ?? new Array(grid.beats.length).fill(0),
  };
  progress(AN_STAGE.INTENSITY, 1, 1);

  signal?.throwIfAborted();
  /** @type {FollowerRef|null} */
  let followerRef = null;
  if (red.instrument44k) {
    progress(AN_STAGE.FOLLOWER_REF, 0, 1);
    const ref = await followerReference(env, red.instrument44k, grid);
    followerRef = ref.followerRef;
    intensity = mergeFollowerRefResult(intensity, ref);
  }
  lap('followerRef');

  const nBars = det.nBars;
  const info = {
    ms,
    stems: red.names,
    instrument: red.inst, // the resolved instrument stem, null for the mix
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
 * @returns {Promise<{ followerRef: FollowerRef, stem: StemName, instrumentOnsetRate: number[], instrumentActiveFrac: number[] }>}
 */
export async function runFollowerRef(env) {
  const { stemPaths, frames, dir, signal } = env;
  const sr = env.sr ?? SAMPLE_RATE;
  if (sr !== SAMPLE_RATE) throw new RangeError(`an/follower-ref: sample rate ${sr} is not supported (stems are ${SAMPLE_RATE} Hz)`);
  const inst = checkStem(/** @type {any} */ (env.modelId), /** @type {StemName} */ (env.stem));
  const analysis = env.analysisA ?? (await (env.readJson ?? opfsReadJson)(inDir(dir, 'analysis.json')));
  if (!analysis) throw new Error('an/follower-ref: analysis.json is missing (run an/stage-a first)');
  if (!stemPaths?.[inst]) throw new Error(`an/follower-ref: no stem file for the instrument stem ${inst}`);
  signal?.throwIfAborted();
  const ch = await env.readStem(inst);
  if (!Array.isArray(ch) || ch.some((c) => c.length < frames)) throw new RangeError(`an/follower-ref: stem ${inst} is shorter than ${frames} frames`);
  const mono = monoOf(ch, frames);
  const ref = await followerReference({ ...env, sr }, mono, analysis);
  return { followerRef: ref.followerRef, stem: ref.stem, instrumentOnsetRate: ref.instrumentOnsetRate, instrumentActiveFrac: ref.instrumentActiveFrac };
}

/**
 * The intensity table `an/follower-ref` writes into analysis.json for runFollowerRef's result. The worker
 * and the Node tests both call this, so the merge they check is the one the worker runs. The other
 * stems' parts stay.
 * @param {Intensity|null|undefined} intensity the table in analysis.json
 * @param {{ stem: StemName, instrumentOnsetRate: number[], instrumentActiveFrac: number[] }} res
 *   runFollowerRef's result
 * @returns {Intensity|null}
 */
export function mergeFollowerRefResult(intensity, res) {
  return mergePartRates(intensity, res.stem, { onsetRate: res.instrumentOnsetRate, activeFrac: res.instrumentActiveFrac });
}
