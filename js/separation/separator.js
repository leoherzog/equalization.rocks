// Segment loop, overlap-add, resume, parity and spot check for both separation models
// (ARCHITECTURE.md §2.7, §5.2, §5.3). The ORT module and sessions are passed in, so the loop runs
// against fake sessions in Node; the worker supplies the OPFS side (writers, progress.json).
// Pure module: no browser globals at import time (`performance.now` is read inside functions only).

import { getModel } from '../contracts/models.js';
import { stemsForModel } from '../contracts/stems.js';
import { SAMPLE_RATE } from '../contracts/constants.js';
import {
  htdemucsSchedule, htdemucsWeight, scnetSchedule, scnetWeight, finalFrontier, SlidingAccumulator,
} from './ola.js';
import { HT, HT_IO, HtIstft, trackStats, segmentInput, stemsFromFull, stemSnrDb } from './htdemucs.js';
import { SC, SC_IO, segmentInputScnet, stftSegment, istftSources, istftSourcesAsync, releaseScratch } from './scnet.js';
import {
  PARITY_GPU_RUNS, PARITY_MIN_SNR_DB, PARITY_REPEAT_MIN_SNR_DB, SPOT_CHECK_MIN_SNR_DB, STEM_SNR_FLOOR_DB,
} from './policy.js';

/** @typedef {import('../contracts/types.js').StemName} StemName */
/** @typedef {import('../contracts/types.js').SeparationModelId} SeparationModelId */
/** @typedef {import('../contracts/types.js').Progress} Progress */
/** @typedef {import('./mix-file.js').MixFile} MixFile */

/** Thrown when the per-song spot check finds the GPU disagreeing with itself (§5.2). */
export class GpuMismatchError extends Error {
  /** @param {string} message @param {{snrDb?: number}} [info] */
  constructor(message, info = {}) {
    super(message);
    this.name = 'GpuMismatchError';
    this.reason = 'gpu-mismatch';
    this.snrDb = info.snrDb ?? null;
  }
}

/** Thrown when a model output contains NaN or ±Infinity (§5.3 "Output check"). */
export class SeparationNaNError extends Error {
  constructor() {
    super('The stem splitter returned invalid audio, so separation stopped. Choose SCNet under Settings, Stem separation, '
      + 'and import the song again.');
    this.name = 'SeparationNaNError';
    this.reason = 'nan';
  }
}

/**
 * Thrown on the light profile when the memory of the device or the heap of the worker is full: `afterLowMemory()` (policy.js)
 * tells what comes next. ORT keeps the memory of a failed run even after `session.release()`, so the worker is spent then.
 */
export class LowMemoryError extends Error {
  /**
   * @param {import('../contracts/types.js').SepRung} rung the way that needed too much
   * @param {boolean} [workerSpent] false when the runtime had no part in it (`sep/fetch`)
   */
  constructor(rung, workerSpent = true) {
    super('This device ran out of memory while splitting the song.');
    this.name = 'LowMemoryError';
    this.reason = 'low-memory';
    this.rung = rung;
    this.workerSpent = workerSpent;
  }
}

/**
 * Whether an error says that memory ran out. ORT wraps the C++ or JavaScript error into the text of a plain Error, and
 * WebKit and V8 have their own words for an array or a WebAssembly memory that they cannot make. A RuntimeError is a trap in
 * the WebAssembly code. ORT writes an input to address 0 when the heap has no room for it, which ends in one, and after any
 * trap the heap is of no use.
 * @param {unknown} e
 * @returns {boolean}
 */
export const isOutOfMemory = (e) => /** @type {any} */ (e)?.name === 'RuntimeError'
  || /bad_alloc|allocation failed|(?:failed to|could not) allocate|out of memory/i.test(String(/** @type {any} */ (e)?.message ?? e));

/**
 * @typedef {{ kind: 'core'|'full'|'scnet', modelId: SeparationModelId, stems: readonly StemName[],
 *             S: number, L: number, hop: number, starts: number[], total: number, border: number,
 *             padded: boolean, frames: number, sched: any }} Plan
 *  `starts`, `total` and every frontier are in schedule coordinates (SCNet: the reflect-padded track);
 *  output frame `i` is schedule frame `i + border`.
 */

/**
 * The segment plan of a model for a track of `frames` frames.
 * @param {SeparationModelId} modelId
 * @param {number} frames
 * @returns {Plan}
 */
export function planFor(modelId, frames) {
  const spec = getModel(modelId);
  if (spec.kind !== 'separation') throw new TypeError(`not a separation model: ${modelId}`);
  const stems = stemsForModel(/** @type {SeparationModelId} */ (modelId));
  if (spec.io === 'scnet') {
    const sc = scnetSchedule(frames);
    return {
      kind: 'scnet', modelId: /** @type {SeparationModelId} */ (modelId), stems, S: SC.S, L: sc.L, hop: sc.step,
      starts: sc.starts, total: sc.M, border: sc.border, padded: sc.padded, frames, sched: sc,
    };
  }
  if (spec.io !== 'core' && spec.io !== 'full') throw new TypeError(`unknown separation io '${spec.io}' for ${modelId}`);
  const ht = htdemucsSchedule(frames);
  return {
    kind: spec.io, modelId: /** @type {SeparationModelId} */ (modelId), stems, S: HT.S, L: ht.L, hop: ht.stride,
    starts: ht.starts, total: frames, border: 0, padded: false, frames, sched: ht,
  };
}

/**
 * Throw a SeparationNaNError if `data` holds a non-finite value.
 * @param {ArrayLike<number>} data
 * @param {string} what
 */
export function assertFinite(data, what) {
  for (let i = 0; i < data.length; i++) {
    const v = data[i];
    if (!(v - v === 0)) {
      console.warn(`separation: ${what} contains ${Number.isNaN(v) ? 'NaN' : v} at index ${i}`);
      throw new SeparationNaNError();
    }
  }
}

/**
 * The stem-energy floor for a segment: its (normalised) input energy over the first `n` samples,
 * `STEM_SNR_FLOOR_DB` lower.
 * @param {number} mixEnergy
 * @returns {number}
 */
export function stemFloor(mixEnergy) {
  return mixEnergy * 10 ** (-STEM_SNR_FLOOR_DB / 10);
}

/** @type {HtIstft|null} */
let sharedIstft = null;

/** Let go of the work arrays of both models, which stay from one segment to the next. */
export function releaseBuffers() {
  sharedIstft = null;
  releaseScratch();
}

/**
 * The frames of the track that segment k reads, with the reflection at both ends of an SCNet track.
 * @param {Plan} plan
 * @param {number} k
 * @returns {{ from: number, to: number }}
 */
export function segmentRange({ starts, L, total, border, frames }, k) {
  const a = starts[k] - border;
  const b = Math.min(starts[k] + L, total) - border - 1;
  return { from: Math.max(0, Math.min(a, 2 * (frames - 1) - b)), to: Math.min(frames, Math.max(b, -a) + 1) };
}

/**
 * Give the event loop a turn (a macrotask), so that an ORT WebGPU run in flight on this thread, whose
 * continuations are promise callbacks, can submit work and read back results while the JS iSTFT of the
 * previous segment runs. Without it the two do not overlap (measured: no gain from pipelining).
 * @returns {Promise<void>}
 */
export function yieldToEventLoop() {
  return new Promise((r) => setTimeout(r, 0));
}

/**
 * Builds model inputs and decodes model outputs of one plan, for one session.
 */
export class SegmentRunner {
  /**
   * @param {{ ort: any, session: any, plan: Plan, x: ArrayLike<number>[]|MixFile, stats: {mu: number, sigma: number} }} o
   *  `x`: with a MixFile only `run()` and the decoding work
   */
  constructor({ ort, session, plan, x, stats }) {
    this.ort = ort;
    this.session = session;
    this.plan = plan;
    this.x = x;
    this.stats = stats;
    const names = session.outputNames ?? [];
    if (plan.kind === 'core') {
      for (const n of [HT_IO.spec, HT_IO.time]) {
        if (names.length && !names.includes(n)) throw new Error(`HTDemucs core graph has no output ${n} (outputs: ${names.join(', ')})`);
      }
    } else if (plan.kind === 'full') {
      if (names.length && !names.includes(HT_IO.stems)) throw new Error(`HTDemucs full graph has no output ${HT_IO.stems}`);
    } else if (names.length && !names.includes(SC_IO.output)) {
      throw new Error(`SCNet graph has no output ${SC_IO.output}`);
    }
  }

  /**
   * Frames of segment k that lie inside the schedule (`len ≤ L`).
   * @param {number} k
   */
  len(k) {
    return Math.min(this.plan.L, this.plan.total - this.plan.starts[k]);
  }

  /**
   * Overlap-add weights of segment k (length L).
   * @param {number} k
   * @returns {Float64Array}
   */
  weight(k) {
    const { plan } = this;
    return plan.kind === 'scnet' ? scnetWeight(k, plan.starts.length - 1, plan.L, plan.sched.fade) : htdemucsWeight(plan.L);
  }

  /**
   * Energy of segment k's model input (time domain, normalised, both channels) over its first `n`
   * samples: the "mix" that the stem-SNR floor refers to.
   * @param {number} k
   * @param {number} [n]
   * @returns {number}
   */
  inputEnergy(k, n = this.plan.L) {
    const { plan, x, stats } = this;
    const chans = plan.kind === 'scnet'
      ? segmentInputScnet(x, plan.starts[k], plan.sched, stats, undefined, plan.frames)
      : (() => { const m = segmentInput(x, plan.starts[k], plan.L, stats, undefined, plan.frames); return [m.subarray(0, plan.L), m.subarray(plan.L)]; })();
    let e = 0;
    for (const ch of chans) for (let i = 0; i < n; i++) e += ch[i] * ch[i];
    return e;
  }

  /**
   * The ORT feeds of segment k.
   * @param {number} k
   * @param {ArrayLike<number>[]} [x] the track, or its part that `segmentRange()` names
   * @param {number} [from] the first frame of that part
   */
  feeds(k, x = /** @type {ArrayLike<number>[]} */ (this.x), from = 0) {
    const { ort, plan, stats } = this;
    const start = plan.starts[k];
    if (plan.kind === 'scnet') {
      const seg = segmentInputScnet(x, start, plan.sched, stats, undefined, plan.frames, from);
      return { [SC_IO.input]: new ort.Tensor('float32', stftSegment(seg), [1, 4, SC.NB, SC.NT]) };
    }
    const mix = segmentInput(x, start - from, plan.L, stats, undefined, plan.frames - from);
    return { [HT_IO.input]: new ort.Tensor('float32', mix, [1, 2, plan.L]) };
  }

  /**
   * Start `session.run` for segment k (the caller keeps at most one in flight).
   * @param {number} k
   * @returns {Promise<Record<string, {data: Float32Array, dims?: readonly number[], dispose?: () => void}>>}
   */
  run(k) {
    const { x } = this;
    if (Array.isArray(x)) return this.session.run(this.feeds(k));
    const { from, to } = segmentRange(this.plan, k);
    return x.read(from, to).then((part) => this.session.run(this.feeds(k, part, from)));
  }

  /**
   * Check and turn one segment's outputs into `stems[s][c]` (L samples each, normalised domain).
   * @param {Record<string, {data: Float32Array, dims?: readonly number[], dispose?: () => void}>} out
   * @param {number} k segment index (for messages)
   * @param {boolean} [reuse] write into this runner's own buffers (valid until the next reusing call)
   * @returns {Float32Array[][]}
   */
  decode(out, k, reuse = false) {
    const { plan } = this;
    const dst = reuse ? (this.buf ??= Array.from({ length: plan.S }, () => [new Float32Array(plan.L), new Float32Array(plan.L)])) : undefined;
    try {
      if (plan.kind === 'core') {
        const Z = out[HT_IO.spec]?.data;
        const XT = out[HT_IO.time]?.data;
        if (!Z || !XT) throw new Error(`segment ${k}: missing model outputs`);
        assertFinite(Z, `segment ${k} output ${HT_IO.spec}`);
        assertFinite(XT, `segment ${k} output ${HT_IO.time}`);
        sharedIstft ??= new HtIstft();
        return sharedIstft.run(Z, XT, dst);
      }
      if (plan.kind === 'full') {
        const st = out[HT_IO.stems]?.data;
        if (!st) throw new Error(`segment ${k}: missing model output ${HT_IO.stems}`);
        assertFinite(st, `segment ${k} output ${HT_IO.stems}`);
        return stemsFromFull(st, dst);
      }
      const Y = out[SC_IO.output]?.data;
      if (!Y) throw new Error(`segment ${k}: missing model output ${SC_IO.output}`);
      assertFinite(Y, `segment ${k} output ${SC_IO.output}`);
      return istftSources(Y, dst);
    } finally {
      for (const t of Object.values(out)) t?.dispose?.();
    }
  }

  /**
   * `decode` in slices (one source at a time), awaiting `pause()` between them; used while the next
   * segment's run is in flight (§5.3 "Pipelining").
   * @param {Record<string, {data: Float32Array, dims?: readonly number[], dispose?: () => void}>} out
   * @param {number} k
   * @param {boolean} [reuse]
   * @param {() => Promise<unknown>} [pause]
   * @returns {Promise<Float32Array[][]>}
   */
  async decodeAsync(out, k, reuse = false, pause = yieldToEventLoop) {
    const { plan } = this;
    if (plan.kind === 'full') return this.decode(out, k, reuse);
    const dst = reuse ? (this.buf ??= Array.from({ length: plan.S }, () => [new Float32Array(plan.L), new Float32Array(plan.L)])) : undefined;
    try {
      if (plan.kind === 'core') {
        const Z = out[HT_IO.spec]?.data;
        const XT = out[HT_IO.time]?.data;
        if (!Z || !XT) throw new Error(`segment ${k}: missing model outputs`);
        assertFinite(XT, `segment ${k} output ${HT_IO.time}`);
        await pause();
        assertFinite(Z, `segment ${k} output ${HT_IO.spec}`);
        sharedIstft ??= new HtIstft();
        return await sharedIstft.runAsync(Z, XT, dst, pause);
      }
      const Y = out[SC_IO.output]?.data;
      if (!Y) throw new Error(`segment ${k}: missing model output ${SC_IO.output}`);
      assertFinite(Y, `segment ${k} output ${SC_IO.output}`);
      return await istftSourcesAsync(Y, dst, plan.S, pause);
    } finally {
      for (const t of Object.values(out)) t?.dispose?.();
    }
  }

  /**
   * Run and decode one segment, with timings.
   * @param {number} k
   * @returns {Promise<{stems: Float32Array[][], len: number, msInput: number, msRun: number, msDsp: number}>}
   */
  async once(k) {
    const t0 = performance.now();
    const feeds = this.feeds(k);
    const t1 = performance.now();
    const out = await this.session.run(feeds);
    const t2 = performance.now();
    const stems = this.decode(out, k);
    const t3 = performance.now();
    return { stems, len: this.len(k), msInput: t1 - t0, msRun: t2 - t1, msDsp: t3 - t2 };
  }
}

/**
 * Run and decode one segment (used by the parity check, the self-tests and the benchmark).
 * @param {{ ort: any, session: any, modelId: SeparationModelId, x: ArrayLike<number>[], frames: number,
 *           k: number, stats?: {mu: number, sigma: number} }} o
 */
export function runOneSegment({ ort, session, modelId, x, frames, k, stats }) {
  const plan = planFor(modelId, frames);
  if (!(k >= 0 && k < plan.starts.length)) throw new RangeError(`segment ${k} of ${plan.starts.length}`);
  const st = stats ?? trackStats(x[0], x[1], frames);
  return new SegmentRunner({ ort, session, plan, x, stats: st }).once(k);
}

/**
 * The Progress record of a plan after `segmentsDone` segments with output final below `finalizedUntil`
 * (schedule coordinates). `padded` is written as 0/1, the `number` that `Progress` (js/contracts/types.js) declares.
 * @param {Plan} plan
 * @param {{mu: number, sigma: number}} stats
 * @param {number} segmentsDone
 * @param {number} finalizedUntil
 * @returns {Progress}
 */
export function progressFor(plan, stats, segmentsDone, finalizedUntil) {
  return {
    segmentsDone, segments: plan.starts.length, starts: plan.starts, finalizedUntil,
    mu: stats.mu, sigma: stats.sigma, border: plan.border, padded: plan.padded ? 1 : 0,
  };
}

/**
 * Whether a saved Progress belongs to this plan (same schedule, border and padding, finite statistics).
 * @param {any} p
 * @param {Plan} plan
 * @returns {p is Progress}
 */
export function progressMatches(p, plan) {
  if (!p || typeof p !== 'object') return false;
  const n = plan.starts.length;
  return Number.isInteger(p.segmentsDone) && p.segmentsDone >= 0 && p.segmentsDone <= n
    && p.segments === n && Array.isArray(p.starts) && p.starts.length === n
    && p.starts.every((s, i) => s === plan.starts[i])
    && p.border === plan.border && p.padded === (plan.padded ? 1 : 0)
    && Number.isFinite(p.mu) && Number.isFinite(p.sigma) && p.sigma > 0
    && Number.isInteger(p.finalizedUntil) && p.finalizedUntil >= 0 && p.finalizedUntil <= plan.total;
}

/**
 * @typedef {{ writeRange(frame0: number, chans: ArrayLike<number>[], n: number): void, flush?(): void }} StemWriter
 *  an S16Writer, or any object with the same writeRange
 */

/** The time left is worked out from this many of the last segments: a phone gets slower as it gets warm. */
const ETA_SEGMENTS = 5;

/**
 * Separate a whole track, streaming finalized ranges into the writers (§2.7, §5.3).
 *
 * - `pcm` holds the int16-quantised mix (§5.1), so fresh and resumed runs see identical input. A MixFile gives the same
 *   numbers segment by segment (not with `spotCheck`).
 * - Whole-track normalisation with `trackStats` (HTDemucs `demucs.api`, SCNet MSST); the output is
 *   `acc/wsum·sigma` (the mean, ≈ 0 for music, is added to no stem, so the stems sum to the mix minus
 *   its DC).
 * - `overlap` (WebGPU): `run(k + 1)` starts before the iSTFT of `k`; never two runs in flight. On the processor a run
 *   blocks this thread, so nothing would overlap, and segment `k` would be saved only after the run of `k + 1`.
 * - Every output is checked for NaN/Infinity.
 * - After each finalize `saveProgress(Progress)`. When `isPaused()` says so, no new run starts, not even the first one; the
 *   segment at hand is decoded and saved first, then `waitIfPaused()` holds the loop.
 * - `resume`: a Progress of an earlier run of the same plan restarts at segment `segmentsDone − 1`
 *   (recomputed into a fresh accumulator, nothing below `finalizedUntil` rewritten). A Progress that
 *   does not match the plan is ignored (fresh run, `console.warn`).
 * - `spotCheck` (WebGPU): after the last segment the first segment of this run is re-run and compared
 *   with its first pass over `[0, hop)`; below SPOT_CHECK_MIN_SNR_DB → GpuMismatchError. With the spot
 *   check on, the job is saved as complete (`segmentsDone = segments`) only once the check has passed
 *   (a cancel during the check leaves `segments − 1`, so a resume re-checks). On a mismatch the
 *   Progress is reset to `segmentsDone = 0` before the error is thrown, so no later resume keeps the
 *   suspect stems.
 *
 * @param {{ ort: any, session: any, modelId: SeparationModelId, pcm: ArrayLike<number>[]|MixFile, frames: number,
 *           writers: Partial<Record<StemName, StemWriter>>, resume?: Progress|null,
 *           onProgress?: (p: object) => void, signal?: AbortSignal, isPaused?: () => boolean,
 *           waitIfPaused?: () => Promise<void>, saveProgress?: (p: Progress) => (void|Promise<void>),
 *           overlap?: boolean, spotCheck?: boolean }} o
 * @returns {Promise<{ segments: number, segmentsRun: number, firstSegment: number, seconds: number,
 *                     rtf: number, spotCheckDb: number|null, mu: number, sigma: number, resumed: boolean }>}
 */
export async function separate({
  ort, session, modelId, pcm, frames, writers, resume = null, onProgress = () => {}, signal,
  isPaused = () => false, waitIfPaused = async () => {}, saveProgress = async () => {}, overlap = true, spotCheck = false,
}) {
  const t0 = performance.now();
  const plan = planFor(modelId, frames);
  const x = pcm;
  if (!x || (Array.isArray(x) && (x.length < 2 || x[0].length < frames || x[1].length < frames))) throw new RangeError(`separate: pcm needs 2 channels of ${frames} frames`);
  const nSeg = plan.starts.length;
  let stats;
  let kStart = 0;
  let skipUntil = 0;
  const resumed = !!resume && progressMatches(resume, plan);
  if (resume && !resumed) console.warn('separate: progress.json does not match this track and model; starting from the first segment');
  if (resumed) {
    stats = { mu: resume.mu, sigma: resume.sigma };
    if (resume.segmentsDone >= nSeg) {
      return { segments: nSeg, segmentsRun: 0, firstSegment: nSeg, seconds: 0, rtf: 0, spotCheckDb: null, mu: stats.mu, sigma: stats.sigma, resumed };
    }
    kStart = Math.max(0, resume.segmentsDone - 1);
    skipUntil = resume.segmentsDone > 0 ? resume.finalizedUntil : 0;
  } else {
    stats = Array.isArray(x) ? trackStats(x[0], x[1], frames) : await x.stats();
  }
  onProgress({ phase: 'prepare', segment: kStart, segments: nSeg });

  const runner = new SegmentRunner({ ort, session, plan, x, stats });
  const acc = new SlidingAccumulator(plan.S * 2, plan.L, plan.hop, plan.starts[kStart]);
  const writerList = plan.stems.map((n) => writers?.[n] ?? null);
  const { border } = plan;
  const outEnd = border + frames;
  /** @type {Float32Array[]} */
  const pair = [];
  const sigma = stats.sigma;
  const write = (/** @type {number} */ stream, /** @type {number} */ frame0, /** @type {Float32Array} */ data) => {
    const s = stream >> 1;
    const c = stream & 1;
    const w = writerList[s];
    if (!w) return;
    const a = Math.max(frame0, skipUntil, border);
    const b = Math.min(frame0 + data.length, outEnd);
    if (b <= a) return;
    const view = data.subarray(a - frame0, b - frame0);
    for (let i = 0; i < view.length; i++) view[i] *= sigma;
    pair[c] = view;
    if (c === 1) w.writeRange(a - border, pair, b - a);
  };

  const cmpLen = Math.min(plan.hop, runner.len(kStart));
  /** @type {Float32Array[][]|null} */
  let firstPass = null;
  /** @type {Promise<any>|null} */
  let pending = null;
  /** @type {number[]} */
  const recent = [];
  let lastFrontier = 0;
  try {
    for (let k = kStart; k < nSeg; k++) {
      if (!pending) {
        await waitIfPaused();
        signal?.throwIfAborted();
      }
      const tSeg = performance.now();
      const out = await (pending ?? runner.run(k));
      pending = null;
      signal?.throwIfAborted();
      if (overlap && k + 1 < nSeg && !isPaused()) pending = runner.run(k + 1);
      const stems = await runner.decodeAsync(out, k, true);
      const len = runner.len(k);
      if (k === kStart && spotCheck) firstPass = stems.map((ch) => ch.map((a) => a.slice(0, cmpLen)));
      const w = runner.weight(k);
      const start = plan.starts[k];
      acc.addWeight(start, w, len);
      for (let s = 0; s < plan.S; s++) for (let c = 0; c < 2; c++) acc.add(s * 2 + c, start, stems[s][c], w, len);
      const frontier = finalFrontier(plan.starts, k, plan.total);
      acc.finalizeUntil(frontier, write);
      lastFrontier = frontier;
      // With the spot check on, the last segment is saved only after the check has passed (below).
      if (!(spotCheck && k === nSeg - 1)) await saveProgress(progressFor(plan, stats, k + 1, frontier));
      recent.push((performance.now() - tSeg) / 1000);
      if (recent.length > ETA_SEGMENTS) recent.shift();
      const done = k + 1 - kStart;
      const elapsed = (performance.now() - t0) / 1000;
      onProgress({
        phase: 'separate', segment: k + 1, segments: nSeg,
        rtf: elapsed / ((done * plan.hop) / SAMPLE_RATE),
        etaS: (recent.reduce((a, b) => a + b) / recent.length) * (nSeg - k - 1),
      });
    }
  } finally {
    if (pending) await pending.catch(() => {});
  }
  for (const w of writerList) w?.flush?.();

  let spotCheckDb = null;
  if (spotCheck) {
    signal?.throwIfAborted();
    onProgress({ phase: 'spot-check', segment: kStart, segments: nSeg });
    const again = runner.decode(await runner.run(kStart), kStart);
    signal?.throwIfAborted();
    const floor = stemFloor(runner.inputEnergy(kStart, cmpLen));
    spotCheckDb = Infinity;
    for (let s = 0; s < plan.S; s++) spotCheckDb = Math.min(spotCheckDb, stemSnrDb(/** @type {any} */ (firstPass)[s], again[s], cmpLen, floor));
    if (!(spotCheckDb >= SPOT_CHECK_MIN_SNR_DB)) {
      // The stems on disk are suspect: restart from scratch on any later resume.
      try {
        await saveProgress(progressFor(plan, stats, 0, 0));
      } catch (e) {
        console.warn('separate: could not reset progress.json after the failed spot check', e);
      }
      throw new GpuMismatchError(`spot check: re-running segment ${kStart} on the GPU gave ${spotCheckDb.toFixed(1)} dB against its first pass (minimum ${SPOT_CHECK_MIN_SNR_DB} dB)`, { snrDb: spotCheckDb });
    }
    await saveProgress(progressFor(plan, stats, nSeg, lastFrontier));
  }
  const seconds = (performance.now() - t0) / 1000;
  const audioS = (frames - Math.max(0, skipUntil - border)) / SAMPLE_RATE;
  return {
    segments: nSeg, segmentsRun: nSeg - kStart, firstSegment: kStart, seconds,
    rtf: audioS > 0 ? seconds / audioS : 0, spotCheckDb, mu: stats.mu, sigma: stats.sigma, resumed,
  };
}

/**
 * The GPU sanity check of §5.2 step 2 on one track: segment 0 on the GPU session `PARITY_GPU_RUNS`
 * times, segment 1 once, segment 0 once more, then segment 0 once on a temporary WASM session. Passes
 * when every GPU run of segment 0 is ≥ PARITY_MIN_SNR_DB per stem against WASM, the GPU runs agree
 * with the first one at ≥ PARITY_REPEAT_MIN_SNR_DB per stem, and no output is NaN. The per-stem SNRs
 * use the STEM_SNR_FLOOR_DB floor; `perRunRaw` has the plain per-stem SNRs for reporting.
 * `waitIfPaused()` is awaited before every run (GPU and WASM), so `sep/throttle` also holds the parity
 * check between runs (§5.1), at most one run late.
 * @param {{ ort: any, gpuSession: any, createWasmSession: () => Promise<any>, modelId: SeparationModelId,
 *           x: ArrayLike<number>[], frames: number, onProgress?: (p: object) => void, signal?: AbortSignal,
 *           waitIfPaused?: () => Promise<void> }} o
 * @returns {Promise<{ ok: boolean, snrDb: number, repeatDb: number, nan: boolean, error: string|null,
 *                     gpuRuns: number, perRun: number[][], perRunRaw: number[][], repeat: number[][],
 *                     stemDb: number[], msGpu: number[], msWasm: number|null }>}
 *  `perRun[r][s]`: GPU run r of segment 0 vs WASM, stem s; `repeat[r − 1][s]`: GPU run r vs GPU run 0;
 *  `stemDb[s]`: the WASM stem's energy re the segment's mix (dB).
 *  Only GPU-side failures are a verdict (`ok: false`): an error while creating or running the temporary
 *  WASM reference session (for example out of memory) says nothing about the GPU and is rethrown, so the
 *  caller does not cache it as a failed parity.
 */
export async function runParity({
  ort, gpuSession, createWasmSession, modelId, x, frames, onProgress = () => {}, signal, waitIfPaused = async () => {},
}) {
  const plan = planFor(modelId, frames);
  const stats = trackStats(x[0], x[1], frames);
  const gpu = new SegmentRunner({ ort, session: gpuSession, plan, x, stats });
  const k1 = plan.starts.length > 1 ? 1 : 0;
  const order = [...Array(PARITY_GPU_RUNS).fill(0), k1, 0];
  const total = order.length + 1;
  /** @type {Float32Array[][][]} */
  const runs = [];
  const msGpu = [];
  let nan = false;
  let error = null;
  let msWasm = null;
  /** @type {Float32Array[][]|null} */
  let cpu = null;
  let wasmPhase = false;
  try {
    for (let i = 0; i < order.length; i++) {
      signal?.throwIfAborted();
      await waitIfPaused();
      signal?.throwIfAborted();
      onProgress({ phase: 'parity', segment: i, segments: total });
      const r = await gpu.once(order[i]);
      msGpu.push(r.msRun);
      if (i === PARITY_GPU_RUNS) continue; // the segment-1 run only interleaves another input
      runs.push(r.stems);
    }
    signal?.throwIfAborted();
    await waitIfPaused();
    signal?.throwIfAborted();
    onProgress({ phase: 'parity', segment: order.length, segments: total });
    wasmPhase = true;
    const wasm = await createWasmSession();
    try {
      const r = await new SegmentRunner({ ort, session: wasm, plan, x, stats }).once(0);
      cpu = r.stems;
      msWasm = r.msRun;
    } finally {
      await wasm.release?.();
    }
  } catch (e) {
    if (/** @type {any} */ (e)?.name === 'AbortError') throw e;
    if (wasmPhase) throw e;                // the reference failed, not the GPU: no verdict
    nan = e instanceof SeparationNaNError;
    error = `${/** @type {any} */ (e)?.name ?? 'Error'}: ${/** @type {any} */ (e)?.message ?? e}`;
  }
  const perRun = [];
  const perRunRaw = [];
  const repeat = [];
  const stemDb = [];
  let snrDb = -Infinity;
  let repeatDb = -Infinity;
  if (!error && cpu) {
    const ref = cpu;
    const mixE = gpu.inputEnergy(0);
    const floor = stemFloor(mixE);
    for (const st of ref) {
      let e = 0;
      for (const ch of st) for (const v of ch) e += v * v;
      stemDb.push(10 * Math.log10(e / mixE));
    }
    snrDb = Infinity;
    repeatDb = Infinity;
    for (let r = 0; r < runs.length; r++) {
      perRun.push(runs[r].map((st, s) => stemSnrDb(ref[s], st, undefined, floor)));
      perRunRaw.push(runs[r].map((st, s) => stemSnrDb(ref[s], st)));
      if (r > 0) repeat.push(runs[r].map((st, s) => stemSnrDb(runs[0][s], st, undefined, floor)));
    }
    for (const row of perRun) for (const v of row) snrDb = Math.min(snrDb, v);
    for (const row of repeat) for (const v of row) repeatDb = Math.min(repeatDb, v);
  }
  const ok = !error && !nan && snrDb >= PARITY_MIN_SNR_DB && repeatDb >= PARITY_REPEAT_MIN_SNR_DB;
  return { ok, snrDb, repeatDb, nan, error, gpuRuns: order.length, perRun, perRunRaw, repeat, stemDb, msGpu, msWasm };
}
