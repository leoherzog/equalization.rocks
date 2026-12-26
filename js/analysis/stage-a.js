// Analysis stage A (§6.2): mix22k → Beat This! → DBN + minimal peaks → grid → LinkSeg (or Foote) →
// sections. Runs in the analysis worker, in parallel with separation (ANA §7).
// Pure module: no browser globals at import time; ORT and the sessions are passed in.

import { ANALYSIS_VERSION, SAMPLE_RATE } from '../contracts/constants.js';
import { MODELS } from '../contracts/models.js';
import { AN_STAGE } from '../contracts/messages.js';
import { decimate2, monoMean } from '../dsp/resample.js';
import { logMelSpect, runBeatThis, minimalPeaks, BT_FPS } from './beatthis.js';
import { dbnDownbeats } from './dbn.js';
import { buildGrid, gridFlags, refineBeats } from './grid-build.js';
import { linksegInputs, runLinkSegSong, decodeSegments, psame, LS_MIN_BEATS, LS_LIMITS } from './linkseg.js';
import { toSections } from './structure.js';
import { footeSections } from './foote.js';
import { LIMITS } from '../../shared/device.js';

/** @typedef {import('../contracts/types.js').AnalysisA} AnalysisA */
/** @typedef {import('../contracts/types.js').GridUser} GridUser */
/** @typedef {import('../contracts/types.js').Pcm} Pcm */
/** @typedef {(id: 'beatthis'|'linkseg') => Promise<any>} GetSession */
/** @typedef {(stage: string, value: number, max: number) => void} StageProgress */
/**
 * What `an/init` and `an/throttle` say about the runs of both stages.
 * @typedef {object} RunOptions
 * @property {number} [beatFrames] frames per window of Beat This!
 * @property {import('./linkseg.js').LinksegLimits} [linkseg]
 * @property {boolean} [light] a phone or tablet: a LinkSeg file that could not be downloaded ends the job, so that it
 *   can be resumed, where a desktop goes on with Foote's sections
 * @property {(id: string) => Promise<void>} [endSession] called when a model is done
 * @property {() => Promise<void>} [waitIfPaused] awaited before every model run
 */

/**
 * Mono 22,050 Hz analysis buffer of a Pcm [§6.1]: `decimate2(monoMean(channels))`.
 * @param {Pcm | { channels: (SharedArrayBuffer|ArrayBufferLike|Float32Array)[] }} pcm
 * @param {number} frames
 * @returns {Float32Array}
 */
export function mix22kOf(pcm, frames) {
  const views = pcm.channels.map((c) => (c instanceof Float32Array ? c : new Float32Array(c)).subarray(0, frames));
  return decimate2(monoMean(views));
}

/**
 * Interleave beat and downbeat logits as stored in `beat-logits.f32` (§4.2): `[beat, down] × T`.
 * @param {Float32Array} beatL
 * @param {Float32Array} downL
 * @returns {Float32Array}
 */
export function interleaveLogits(beatL, downL) {
  const T = beatL.length;
  const out = new Float32Array(2 * T);
  for (let t = 0; t < T; t++) {
    out[2 * t] = beatL[t];
    out[2 * t + 1] = downL[t];
  }
  return out;
}

/**
 * Inverse of `interleaveLogits`.
 * @param {Float32Array} inter
 * @returns {{ beatL: Float32Array, downL: Float32Array }}
 */
export function deinterleaveLogits(inter) {
  const T = inter.length >> 1;
  const beatL = new Float32Array(T);
  const downL = new Float32Array(T);
  for (let t = 0; t < T; t++) {
    beatL[t] = inter[2 * t];
    downL[t] = inter[2 * t + 1];
  }
  return { beatL, downL };
}

/** @param {Partial<GridUser>|null|undefined} user @returns {GridUser} */
export function normalizeUser(user) {
  return {
    meter: user?.meter === 3 || user?.meter === 4 ? user.meter : null,
    tempoScale: user?.tempoScale === 2 || user?.tempoScale === 0.5 ? user.tempoScale : 1,
    downbeatShift: Number.isInteger(user?.downbeatShift) ? /** @type {number} */ (user?.downbeatShift) : 0,
  };
}

function isAbort(/** @type {any} */ e) {
  return e?.name === 'AbortError';
}

/** The model file did not arrive (js/storage/model-cache.js), or there is no room for it. */
function isNoFile(/** @type {any} */ e) {
  return ['ModelFetchError', 'ModelIntegrityError', 'QuotaExceededError'].includes(e?.name);
}

/**
 * The beat grid from the beat logits [§6.2 steps 2–3]: DBN (meters 3 and 4, or the user's meter) and
 * minimal peaks for the sanity flags, the DBN beats refined to sub-frame times (`refineBeats`),
 * then `buildGrid` with the user's overrides. Shared by stage A, `an/regrid` and the tests.
 * @param {{ beatL: Float32Array, downL: Float32Array, duration: number, user?: Partial<GridUser>|null,
 *   signal?: AbortSignal }} p
 * @returns {{ dbn: import('./dbn.js').DbnResult, minimal: { beats: Float64Array, downbeats: Float64Array },
 *   flags: { uncertain: boolean, fMeasure: number, nearBound: boolean }, grid: ReturnType<typeof buildGrid> }}
 */
export function beatGridFromLogits({ beatL, downL, duration, user, signal }) {
  const u = normalizeUser(user);
  const dbn = dbnDownbeats(beatL, downL, { meters: u.meter ? [u.meter] : [3, 4], signal });
  const minimal = minimalPeaks(beatL, downL, BT_FPS);
  const flags = gridFlags(dbn, minimal);
  const beats = refineBeats(dbn.beats, beatL, { fps: BT_FPS });
  const grid = buildGrid({ beats, beatInBar: dbn.beatInBar, meter: dbn.meter, beatL, duration, fps: BT_FPS }, u);
  return { dbn, minimal, flags, grid };
}

/**
 * Everything after the beat logits: DBN (+ minimal peaks), grid with the user's overrides, LinkSeg on
 * the grid's beats (Foote when LinkSeg is unavailable, fails, is switched off or sees fewer than 4 beats), sections.
 * `analysis.info.sections` says when they are not from one LinkSeg run over the song.
 * Shared by stage A and `an/regrid`.
 * @param {{ ort: any, getSession: GetSession, songId: string, mix22k: Float32Array, S?: Float32Array|null,
 *   T?: number, beatL: Float32Array, downL: Float32Array, duration: number, user?: Partial<GridUser>|null,
 *   onProgress?: StageProgress, signal?: AbortSignal } & RunOptions} p
 * @returns {Promise<{ analysis: AnalysisA, info: { sectionsSource: string, linksegError: string|null, dbnMeter: number,
 *   logProbs: Record<number, number>, minimalBeats: number, linksegBeats: number, ms: Record<string, number> } }>}
 */
export async function analyseFromLogits(p) {
  const { ort, getSession, songId, mix22k, beatL, downL, duration, onProgress, signal, waitIfPaused } = p;
  const limits = p.linkseg ?? LS_LIMITS;
  const user = normalizeUser(p.user);
  const ms = {};
  let t0 = performance.now();
  onProgress?.(AN_STAGE.DBN, 0, 1);
  const { dbn, minimal, flags, grid } = beatGridFromLogits({ beatL, downL, duration, user, signal });
  onProgress?.(AN_STAGE.DBN, 1, 1);
  ms.dbn = performance.now() - t0;

  // Sections.
  t0 = performance.now();
  onProgress?.(AN_STAGE.SECTIONS, 0, 2);
  const gridLike = { beats: grid.beats, bars: grid.bars, duration };
  /** @type {import('../contracts/types.js').Section[]|null} */
  let sections = null;
  let sectionsSource = 'linkseg';
  /** @type {{ sections: string, reason?: string }|null} `analysis.info`: null after one LinkSeg run over the song */
  let method = null;
  let linksegError = null;
  let linksegBeats = 0;
  try {
    const inputs = linksegInputs(mix22k, grid.beats, { signal });
    linksegBeats = inputs.N;
    if (inputs.N < LS_MIN_BEATS) throw new Error(`LinkSeg needs ≥ ${LS_MIN_BEATS} beats, got ${inputs.N}`);
    if (inputs.N > limits.whole && limits.window < LS_MIN_BEATS) throw new Error('LinkSeg is switched off');
    const session = await getSession('linkseg');
    signal?.throwIfAborted();
    const { out, windows } = await runLinkSegSong(session, inputs, ort, limits, {
      signal, waitIfPaused, onRun: (done, runs) => onProgress?.(AN_STAGE.SECTIONS, done, runs + 1),
    });
    if (windows) method = { sections: 'linkseg-windows' };
    const dec = decodeSegments(out, inputs.bt, duration);
    sections = toSections({ ...dec, bound: out.bound, psame: psame(out.apred, out.N), bt: inputs.bt }, gridLike);
  } catch (e) {
    if (isAbort(e) || signal?.aborted || (p.light && isNoFile(e))) throw e;
    linksegError = /** @type {any} */ (e)?.message ?? String(e);
    console.warn(`analysis: LinkSeg unavailable (${linksegError}); using Foote sections`);
    sectionsSource = 'foote';
    method = { sections: 'foote', reason: linksegError };
    let S = p.S ?? null;
    let T = p.T ?? 0;
    if (!S) ({ S, T } = logMelSpect(mix22k));
    sections = footeSections({ S, T, mix22k }, gridLike);
  } finally {
    await p.endSession?.('linkseg');
  }
  onProgress?.(AN_STAGE.SECTIONS, 2, 2);
  ms.sections = performance.now() - t0;

  /** @type {AnalysisA} */
  const analysis = {
    schema: 1,
    version: ANALYSIS_VERSION,
    songId,
    durationS: duration,
    inputs: {
      stemsModelId: null,
      models: { beatthis: MODELS.beatthis.sha256, linkseg: sectionsSource === 'linkseg' ? MODELS.linkseg.sha256 : null, chordmini: null },
    },
    beats: grid.beats,
    beatInBar: grid.beatInBar,
    beatConf: grid.beatConf,
    meter: grid.meter,
    pickupBeats: grid.pickupBeats,
    bars: grid.bars,
    tempo: grid.tempo,
    gridFlags: { uncertain: flags.uncertain || grid.fallback, fMeasure: flags.fMeasure, nearBound: flags.nearBound, user: grid.user },
    sections: /** @type {any} */ (sections),
    sectionsSource: /** @type {'linkseg'|'foote'} */ (sectionsSource),
    stageB: 'pending',
    chords: null,
    key: null,
    jump: null,
    intensity: null,
    ...(method && { info: method }),
  };
  return {
    analysis,
    info: { sectionsSource, linksegError, dbnMeter: dbn.meter, logProbs: dbn.logProbs, minimalBeats: minimal.beats.length, linksegBeats, ms },
  };
}

/**
 * Run stage A on a song's mix [§6.2], given as the decoded song or as its `mix22k`.
 * @param {{ ort: any, getSession: GetSession, songId: string, pcm?: Pcm, mix22k?: Float32Array, frames: number,
 *   user?: Partial<GridUser>|null, onProgress?: StageProgress, signal?: AbortSignal } & RunOptions} p
 * @returns {Promise<{ analysis: AnalysisA, logits: Float32Array, info: object }>}
 *   `logits` = interleaved `[beat, down] × T` for `beat-logits.f32` (the worker writes both files)
 */
export async function runStageA(p) {
  const { ort, getSession, pcm, frames, beatFrames = LIMITS.desktop.beatFrames, onProgress, signal, waitIfPaused } = p;
  const ms = {};
  let t0 = performance.now();
  const duration = frames / (pcm?.sampleRate || SAMPLE_RATE);
  const mix22k = p.mix22k ?? mix22kOf(/** @type {Pcm} */ (pcm), frames);
  const { S, T } = logMelSpect(mix22k);
  ms.frontEnd = performance.now() - t0;
  signal?.throwIfAborted();
  t0 = performance.now();
  const session = await getSession('beatthis');
  ms.session = performance.now() - t0;
  t0 = performance.now();
  onProgress?.(AN_STAGE.BEATS, 0, 1);
  const { beatL, downL } = await runBeatThis(session, S, T, ort, {
    chunk: beatFrames, signal, waitIfPaused,
    onProgress: (done, total) => onProgress?.(AN_STAGE.BEATS, done, total),
  }).finally(() => p.endSession?.('beatthis'));
  ms.beatThis = performance.now() - t0;
  const res = await analyseFromLogits({ ...p, mix22k, S, T, beatL, downL, duration });
  return { analysis: res.analysis, logits: interleaveLogits(beatL, downL), info: { ...res.info, T, ms: { ...ms, ...res.info.ms } } };
}

/**
 * Rebuild the grid from cached logits with new user overrides and re-run LinkSeg on the new beats
 * (`an/regrid`, §3.3) [ANA §2.5].
 * @param {{ ort: any, getSession: GetSession, songId: string, mix22k: Float32Array, logits: Float32Array,
 *   duration: number, user?: Partial<GridUser>|null, onProgress?: StageProgress, signal?: AbortSignal } & RunOptions} p
 * @returns {Promise<{ analysis: AnalysisA, info: object }>}
 */
export async function regridA({ logits, ...p }) {
  return analyseFromLogits({ ...p, ...deinterleaveLogits(logits) });
}
