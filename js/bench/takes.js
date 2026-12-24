// Bench takes (ARCHITECTURE.md §10.2, [GF §9.1]): `ctx.services.takes` records a take into OPFS and scores it.
//
// A take stores everything needed to re-score it with newer follower code, in `takes/<takeId>/` (§4.2):
//   mic.f32, back.f32        mono float32 at the context rate, written by the follower worker from the capture
//                            SlotRing (`fol/record`); gaps are zeros, so sample n is context frame firstFrame + n
//   follower-state.bin       the follower's state when recording started (R2), so a replay is exact
//   meta.json                TakeMeta (§2.3) plus the follower grid and reference it ran against
//   engine.json              the engine's segments, edges, clicks, clips and resets during the take (engine.log),
//                            the XSegments it published (x(t), a(t)) and its run starts
//   follower.json            every FollowerUpdate of the take, in order
//   control.json             every control message the follower applied, `{frame, op, args}` (fol/record's log),
//                            with repeated time-map pieces packed (`packControl`/`unpackControl`, lossless)
//   controller.json          every controller tick (follow mode; empty in fixed mode, where no controller runs)
//   cues.json                cue events during the take, `{tCtx, cue, edgeId}`
//   score.json               the GF §9.3 metrics (js/bench/metrics.js)
//
// Modes: `fixed` (follow off, the engine at rate0 × 100 %, the default bench mode, which has exact ground truth
// g(tCap) = a_engine(tCap − RT)) and `follow` (closed loop through R3's follow mode; scored against the offline
// "silver" DTW truth). In fixed mode this service runs the follower itself: input chain → capture worklet
// (instrument, backing tap) → follower worker `fol/init`, `fol/load`, `fol/configure`, `fol/tempo {rate0}`, and
// forwards the engine's runs, time maps and committed edges like the follow service does, without a controller.
// In follow mode it records through the follower worker the follow service already runs (no `fol/init`).
//
// Instruments round (D35): a take follows the player's part, the session's instrument stem. It refuses a non-legacy
// stem that holds almost none of the part ('part-missing', `partMissing`), needs that stem's reference
// (`findFollowerRef`; both in `partOfSession`, which the in-app Tier B shares) and configures the follower with
// the instrument's calibration slot (`followConfigureArgs`). The meta's settings name the instrument the take ran
// with, and it records `refStem` only for a stem other than the legacy one, so every take recorded before
// (`refModelId` only) still finds its reference through `refStemOf`; the silver truth computes the live features
// with the reference's follower profile, so a bass or drums take is compared like with like. Guitar takes and
// texts are unchanged.
//
// JSON files keep ±Infinity and NaN as the strings "Infinity", "-Infinity" and "NaN" (`encodeJson`/`decodeJson`).
//
// Browser only at run time; importing it touches no browser global.

import { EV, ENGINE_EV, on } from '../contracts/events.js';
import { OP, EVT, FOL_DIAG } from '../contracts/messages.js';
import { SAMPLE_RATE, FEATURE_VERSION, ANALYSIS_VERSION } from '../contracts/constants.js';
import { Grid } from '../contracts/grid.js';
import {
  INSTRUMENT_LABELS, PART_NOUNS, findFollowerRef, legacyRefStem, normalizeInstrument, partMissing,
} from '../contracts/instruments.js';
import { getWorker } from '../util/worker-pool.js';
import { createCapture } from '../follow/capture.js';
import { TimemapTrimmer } from '../follow/follow-service.js';
import { decodeRef } from '../follow/reference.js';
import { profileOfRef } from '../follow/profile.js';
import { followConfigureArgs } from '../audio/calibrate.js';
import * as realOpfs from '../storage/opfs.js';
import { songPaths } from '../storage/song-store.js';
import { fixedRateGt, silverGt, liveFeatures, liveOnsets, mergeXSegments } from './ground-truth.js';
import { scoreTake, alignmentSeries } from './metrics.js';

/** @typedef {import('../contracts/types.js').AppContext} AppContext */
/** @typedef {import('../contracts/types.js').FollowerUpdate} FollowerUpdate */
/** @typedef {import('../contracts/types.js').TakeMeta} TakeMeta */
/** @typedef {import('../contracts/types.js').StemName} StemName */

/** Take files besides the follower worker's (§4.2). */
export const TAKE_FILES = Object.freeze({
  meta: 'meta.json', mic: 'mic.f32', back: 'back.f32', engine: 'engine.json', follower: 'follower.json',
  control: 'control.json', controller: 'controller.json', cues: 'cues.json', score: 'score.json', state: 'follower-state.bin',
});

/** Recorded with every take, so a later re-score knows which code produced it. */
export const APP_VERSION = `session-prototype; follower features f${FEATURE_VERSION}; analysis a${ANALYSIS_VERSION}; take format 1`;

/** Seconds of engine history kept before the take starts (the run's segments in effect then). */
const PRE_S = 5;
/** After the song ends, the take keeps recording this long beyond the round trip, then stops. */
const END_TAIL_S = 0.3;
/** Points kept in a score's error series for plotting. */
const PLOT_POINTS = 1500;

/**
 * User-facing reasons a take cannot start. Typographic apostrophes as in all UI copy. The texts that name the
 * player's part are the guitar ones here ('part-missing' the keys one); `takeText` gives every instrument's.
 */
export const TAKE_TEXT = Object.freeze({
  busy: 'A take is already recording.',
  'no-song': 'Choose a song first.',
  'no-session': 'Playback is not available in this version of Session Musician.',
  'no-reference': 'This song’s guitar reference is not ready yet. Open the song and wait until it has finished preparing.',
  'no-input': 'Allow audio input first: a take records your instrument.',
  'no-calibration': 'Measure the latency first: a take needs the round trip of this input and output.',
  'follow-on': 'Switch Follow mode off for a fixed-rate take, or choose the Follow mode take.',
  'follow-off': 'Follow mode could not start, so this take cannot follow you.',
  'no-follow': 'Follow mode is not available in this version of Session Musician.',
  'not-recording': 'No take is recording.',
  cancelled: 'Take cancelled.',
  'part-missing': 'This song’s separated Keys stem holds almost none of your part, so the follower has nothing to follow. Choose another instrument in Settings.',
});

/**
 * A TAKE_TEXT entry for the player's instrument (anything that is not one counts as guitar): 'no-reference' names
 * the part's reference (byte-identical to TAKE_TEXT for guitar), 'part-missing' the instrument's stem. Every other
 * code is TAKE_TEXT's; null for an unknown code.
 * @param {string} code
 * @param {unknown} [instrument] an Instrument; 'piano' is keys, anything else guitar
 * @returns {string|null}
 */
export function takeText(code, instrument = 'guitar') {
  const id = normalizeInstrument(instrument) ?? 'guitar';
  switch (code) {
    case 'no-reference':
      return `This song’s ${PART_NOUNS[id]} reference is not ready yet. Open the song and wait until it has finished preparing.`;
    case 'part-missing':
      return `This song’s separated ${INSTRUMENT_LABELS[id]} stem holds almost none of your part, so the follower has nothing to follow. Choose another instrument in Settings.`;
    default:
      return Object.hasOwn(TAKE_TEXT, code) ? TAKE_TEXT[/** @type {keyof typeof TAKE_TEXT} */ (code)] : null;
  }
}

/**
 * The stem of the reference a take ran against: `meta.refStem`, which is written only for a stem other than the
 * legacy one, else the legacy stem of `meta.refModelId` (every take recorded before the instruments round).
 * @param {{ refModelId: any, refStem?: StemName|null }} meta
 * @returns {StemName}
 */
export function refStemOf(meta) {
  return meta.refStem ?? legacyRefStem(meta.refModelId);
}

/**
 * The player's part in an open song, as a take and the in-app Tier B follow it: the instrument and stem the song
 * was opened with (as Follow mode reads them; the model's legacy stem when the session names none), and why it
 * cannot be followed. 'part-missing': a stem other than the legacy one holds almost none of the part (D31; the
 * legacy stem is exempt, so guitar, and keys on a 4-stem model, behave as before). 'no-reference': the song has no
 * follower reference for that stem (a reference for another stem of the model does not count).
 * @param {any} session the session service (manifest, instrument, instrumentStem, analysis)
 * @returns {{ instrument: import('../contracts/types.js').Instrument, modelId: any, stem: StemName|undefined,
 *             legacy: StemName|undefined, refusal: 'part-missing'|'no-reference'|null }}
 */
export function partOfSession(session) {
  const m = session?.manifest;
  const modelId = m?.separation?.modelId;
  const instrument = normalizeInstrument(session?.instrument) ?? 'guitar';
  /** @type {StemName|undefined} */
  let legacy;
  try {
    legacy = legacyRefStem(modelId);
  } catch { /* not a separation model: no reference matches (below) */ }
  const stem = session?.instrumentStem ?? legacy;
  /** @type {'part-missing'|'no-reference'|null} */
  let refusal = null;
  // The D31 rule lives in partMissing only, so a per-song stem override (§14.4 item 2) changes one function.
  if (partMissing(session?.analysis?.intensity, stem, modelId)) refusal = 'part-missing';
  else if (!findFollowerRef(m?.followerRefs, modelId, stem)) refusal = 'no-reference';
  return { instrument, modelId, stem, legacy, refusal };
}

/** An Error whose `code` is a TAKE_TEXT key. */
export class TakeError extends Error {
  /** @param {keyof typeof TAKE_TEXT} code @param {string} [message] */
  constructor(code, message) {
    super(message ?? TAKE_TEXT[code]);
    this.name = 'TakeError';
    this.code = code;
  }
}

/**
 * JSON with ±Infinity and NaN kept (as strings), for take files.
 * @param {any} obj
 * @returns {string}
 */
export function encodeJson(obj) {
  return JSON.stringify(obj, (_k, v) => (typeof v === 'number' && !Number.isFinite(v) ? String(v) : v));
}

/**
 * Inverse of encodeJson.
 * @param {string} text
 * @returns {any}
 */
export function decodeJson(text) {
  return JSON.parse(text, (_k, v) => (typeof v === 'string' && /^(-?Infinity|NaN)$/.test(v) ? Number(v) : v));
}

/** A new take id: `t<UTC yyyymmdd-hhmmss>-<4 hex>`, sortable by time. */
export function newTakeId() {
  const d = new Date();
  const p = (/** @type {number} */ n, w = 2) => String(n).padStart(w, '0');
  const stamp = `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
  const rnd = Math.floor(Math.random() * 0x10000).toString(16).padStart(4, '0');
  return `t${stamp}-${rnd}`;
}

/** OPFS directory of a take. @param {string} takeId */
export function takeDir(takeId) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(takeId)) throw new TypeError(`not a take id: ${String(takeId)}`);
  return ['takes', takeId];
}

/**
 * Read one JSON file of a take (null when it does not exist).
 * @param {string} takeId @param {string} name @param {typeof realOpfs} [opfs]
 */
export async function readTakeJson(takeId, name, opfs = realOpfs) {
  try {
    const buf = await opfs.readFile([...takeDir(takeId), name]);
    return decodeJson(new TextDecoder().decode(buf));
  } catch (e) {
    if (/** @type {any} */ (e)?.name === 'NotFoundError') return null;
    throw e;
  }
}

/**
 * Write one JSON file of a take.
 * @param {string} takeId @param {string} name @param {any} obj @param {typeof realOpfs} [opfs]
 */
export function writeTakeJson(takeId, name, obj, opfs = realOpfs) {
  return opfs.writeFile([...takeDir(takeId), name], encodeJson(obj));
}

/**
 * Every JSON part of a take (not the audio).
 * @param {string} takeId @param {typeof realOpfs} [opfs]
 */
export async function readTake(takeId, opfs = realOpfs) {
  const [meta, engine, follower, control, controller, cues, score] = await Promise.all(
    ['meta', 'engine', 'follower', 'control', 'controller', 'cues', 'score'].map((k) => readTakeJson(takeId, /** @type {any} */ (TAKE_FILES)[k], opfs)),
  );
  return { meta, engine, follower, control, controller, cues, score };
}

/** Round trip plus engine offset of a calibration (s): what the ground truth subtracts. @param {any} cal */
export function truthDelayS(cal) {
  if (!cal) return 0;
  const sr = Number(cal.sampleRate) || SAMPLE_RATE;
  return (Number(cal.rttFrames) || 0) / sr + (Number(cal.engineOffsetMs) || 0) / 1000;
}

/**
 * Score a take's parts: the ground truth for its mode (fixed: a_engine(tCap − RT); follow: the silver DTW truth from
 * mic.f32 against the reference), then js/bench/metrics.js `scoreTake`. Also returns the error series for a plot.
 * @param {{ meta: any, engine: any, follower: FollowerUpdate[], controller?: any[], cues?: any[] }} parts
 * @param {{ opfs?: typeof realOpfs, updates?: FollowerUpdate[], relocations?: number }} [o] `updates` replaces
 *   follower.json (a replay's), `relocations` the recorded count
 */
export async function scoreParts(parts, { opfs = realOpfs, updates, relocations } = {}) {
  const { meta, engine } = parts;
  const ups = updates ?? parts.follower ?? [];
  const grid = new Grid(meta.followerGrid);
  const beatLen = (/** @type {number} */ x) => grid.beatLenAt(Math.max(0, Math.min(x, grid.duration - 1e-3)));
  const rtS = truthDelayS(meta.calibration);
  /** @type {any} */
  let gt;
  let gtSource;
  /** @type {number[]|null} */
  let onsets = null;
  if (meta.mode === 'fixed') {
    gt = fixedRateGt(engine, rtS);
    gtSource = 'fixed';
  } else {
    const buf = await opfs.readFile([...takeDir(meta.takeId), TAKE_FILES.mic]);
    const mic = new Float32Array(buf);
    const sr = meta.sampleRate || SAMPLE_RATE;
    const ref = decodeRef(await opfs.readFile(songPaths(meta.songId).followerRef(SAMPLE_RATE, meta.refModelId, refStemOf(meta))));
    // The mic's features with the reference's own profile (onset compression, gate), as the follower computed them.
    const profile = profileOfRef(ref.meta);
    const f = liveFeatures(mic, { sr, frame0: meta.firstFrame, profile });
    gt = silverGt(f.F, ref.F, { D: f.D, firstIdx: f.firstIdx, hop: f.hop, sr });
    gtSource = 'silver';
    onsets = liveOnsets(mic, sr, { frame0: meta.firstFrame, profile });
  }
  const take = {
    meta, engine, updates: ups, controller: parts.controller ?? [], cues: parts.cues ?? [],
    relocations: relocations ?? meta.follower?.relocations ?? 0, audio: meta.audio ?? null,
  };
  const score = scoreTake(take, { gt, gtSource, beatLen, onsets, rtS, grid });
  const series = alignmentSeries(ups, gt, { beatLen });
  const step = Math.max(1, Math.ceil(series.n / PLOT_POINTS));
  const plot = { t: [], e: [], beat: [] };
  for (let i = 0; i < series.n; i += step) {
    plot.t.push(series.times[i]);
    plot.e.push(series.errs[i]);
    plot.beat.push(series.beats[i]);
  }
  return { score, plot };
}

/** @param {any} p @param {any} q */
const samePiece = (p, q) => p.t0 === q.t0 && p.t1 === q.t1 && p.x0 === q.x0 && p.a0 === q.a0 && p.rate === q.rate && p.active === q.active;

/**
 * Pack a follower control log for control.json (take format 1, §10.2), losslessly. The engine publishes its time
 * map from now − 5 s on after every schedule, so in follow mode (a rate change on most ticks) each `timemap`
 * message repeats almost every piece of the previous one, and a minute of log reaches tens of megabytes. A packed
 * `timemap` entry carries `args.packed` instead of `args.segs`: a list whose items are either a piece (a literal
 * XSegment) or `{r, n}`, the n pieces from index r of the previous `timemap` message of the same run (unpacked).
 * `unpackControl` restores every message exactly; every other entry is unchanged.
 * @param {{frame: number, op: string, args: any}[]} control
 * @returns {{ control: {frame: number, op: string, args: any}[], literal: number, referenced: number }}
 */
export function packControl(control) {
  /** @type {Map<any, any[]>} the previous time map of each run */
  const prev = new Map();
  let literal = 0;
  let referenced = 0;
  const out = control.map((e) => {
    if (e.op !== 'timemap' || !Array.isArray(e.args?.segs)) return e;
    const M = e.args.segs;
    const P = prev.get(e.args.runId) ?? [];
    prev.set(e.args.runId, M);
    /** @type {Map<number, number>} t0 → index in P */
    const at = new Map();
    P.forEach((p, i) => { if (!at.has(p.t0)) at.set(p.t0, i); });
    const packed = [];
    for (let i = 0; i < M.length;) {
      const j = at.get(M[i].t0);
      if (j !== undefined && samePiece(P[j], M[i])) {
        let n = 1;
        while (i + n < M.length && j + n < P.length && samePiece(P[j + n], M[i + n])) n++;
        packed.push({ r: j, n });
        referenced += n;
        i += n;
      } else {
        packed.push(M[i]);
        literal++;
        i++;
      }
    }
    const { segs: _segs, ...rest } = e.args;
    return { frame: e.frame, op: e.op, args: { ...rest, packed } };
  });
  return { control: out, literal, referenced };
}

/**
 * Inverse of packControl: every `timemap` entry gets its full `args.segs` back (entries without `packed` pass
 * through), so the log can go to `fol/replay`.
 * @param {{frame: number, op: string, args: any}[]} control
 * @returns {{frame: number, op: string, args: any}[]}
 */
export function unpackControl(control) {
  /** @type {Map<any, any[]>} */
  const prev = new Map();
  return control.map((e) => {
    if (e.op !== 'timemap') return e;
    if (!Array.isArray(e.args?.packed)) {
      if (Array.isArray(e.args?.segs)) prev.set(e.args.runId, e.args.segs);
      return e;
    }
    const P = prev.get(e.args.runId) ?? [];
    const segs = [];
    for (const item of e.args.packed) {
      if (item && typeof item.r === 'number' && typeof item.n === 'number' && !('t0' in item)) {
        if (item.r < 0 || item.r + item.n > P.length) throw new RangeError(`unpackControl: reference ${item.r}+${item.n} outside the previous time map (${P.length} pieces)`);
        for (let k = 0; k < item.n; k++) segs.push({ ...P[item.r + k] });
      } else {
        segs.push({ ...item });
      }
    }
    prev.set(e.args.runId, segs);
    const { packed: _packed, ...rest } = e.args;
    return { frame: e.frame, op: e.op, args: { ...rest, segs } };
  });
}

/**
 * Register `ctx.services.takes`.
 * @param {AppContext} ctx
 */
export function install(ctx) {
  /** @type {any} */ (ctx.services).takes = createTakesService(ctx);
}

/**
 * The takes service (install() uses this).
 * @param {AppContext} ctx
 * @param {{ getWorker?: (name: string) => any, createCapture?: typeof createCapture, opfs?: typeof realOpfs }} [deps]
 */
export function createTakesService(ctx, deps = {}) {
  const worker = () => (deps.getWorker ?? getWorker)('follower');
  const capture = deps.createCapture ?? createCapture;
  const opfs = deps.opfs ?? realOpfs;
  const { store, bus, settings } = ctx;
  const services = /** @type {any} */ (ctx.services);

  /** The take being recorded. @type {any} */
  let rec = null;
  /** A start or stop in progress. */
  let busy = false;
  /** The take being started: cancel() aborts it, and record() checks it after every await of the start. */
  /** @type {{ abort: AbortController, settled: Promise<unknown> }|null} */
  let starting = null;
  /** @type {Set<(s: any) => void>} */
  const changeFns = new Set();

  const changed = () => {
    const s = svc.status;
    for (const fn of changeFns) {
      try { fn(s); } catch (e) { console.warn('takes: listener failed', e); }
    }
  };

  /** Playback stats of a context (Chrome's AudioContext.playbackStats), or null. @param {any} ac */
  const playbackStats = (ac) => {
    try {
      const s = ac?.playbackStats;
      return s && typeof s.toJSON === 'function' ? s.toJSON() : s ? { underrunEvents: s.underrunEvents, underrunDuration: s.underrunDuration } : null;
    } catch {
      return null;
    }
  };

  /**
   * Open the song in the session if needed and check the preconditions.
   * @param {string} songId @param {'fixed'|'follow'} mode
   */
  async function prepare(songId, mode) {
    const session = services.session;
    if (!session) throw new TakeError('no-session');
    if (!songId) throw new TakeError('no-song');
    if (session.songId !== songId || !session.loaded) await session.open(songId);
    if (session.songId !== songId || !session.loaded || !session.engine?.song) throw new TakeError('no-song', 'The song could not be opened.');
    const m = session.manifest;
    // The player's part: the instrument and stem the song was opened with, and whether it can be followed.
    const { instrument, modelId, stem, legacy, refusal } = partOfSession(session);
    if (refusal === 'part-missing') throw new TakeError('part-missing', takeText('part-missing', instrument) ?? undefined);
    if (refusal === 'no-reference' || !session.grid) throw new TakeError('no-reference', takeText('no-reference', instrument) ?? undefined);
    if (!store.get('input')?.granted) throw new TakeError('no-input');
    const cal = services.calibration?.current ?? store.get('calibration') ?? null;
    if (!cal) throw new TakeError('no-calibration');
    const follow = services.follow ?? null;
    if (mode === 'fixed' && follow?.enabled) throw new TakeError('follow-on');
    if (mode === 'follow') {
      if (!follow) throw new TakeError('no-follow');
      if (!follow.enabled && !(await follow.enable())) throw new TakeError('follow-off', follow.status?.reason ? `${TAKE_TEXT['follow-off']} ${follow.status.reason}` : undefined);
    }
    return { session, engine: session.engine, manifest: m, modelId, cal, follow, instrument, stem, legacy };
  }

  /**
   * Record a take. Resolves once recording runs (and playback was started, unless `play: false`).
   * @param {{ songId: string, mode?: 'fixed'|'follow', rate0?: number, x0?: number|null, fromBar?: number|null,
   *           play?: boolean, countIn?: boolean }} o
   *   x0/fromBar: where playback starts (fixed mode, from a stop or pause; default: the current position);
   *   play (default true): start playback if it is not running
   * @returns {Promise<{ takeId: string }>}
   */
  async function record({ songId, mode = 'fixed', rate0 = 1, x0 = null, fromBar = null, play = true, countIn }) {
    if (rec || busy) throw new TakeError('busy');
    if (mode !== 'fixed' && mode !== 'follow') throw new TypeError(`takes.record: mode must be fixed or follow, got ${String(mode)}`);
    if (mode === 'fixed' && !(rate0 >= 0.5 && rate0 <= 1.5)) throw new RangeError(`takes.record: rate0 must be within 0.5–1.5, got ${rate0}`);
    busy = true;
    changed();
    const abort = new AbortController();
    /** @type {(v?: unknown) => void} */ let settle = () => {};
    starting = { abort, settled: new Promise((res) => { settle = res; }) };
    /** Await a step of the start; a cancel() meanwhile (leaving the tab) ends the start before anything plays. */
    const step = async (/** @type {any} */ p) => {
      const v = await p;
      if (abort.signal.aborted) throw new TakeError('cancelled');
      return v;
    };
    /** @type {any} */
    let r = null;
    try {
      const p = await step(prepare(songId, mode));
      const { session, engine, manifest, modelId, cal, instrument, stem, legacy } = p;
      const ac = engine.context;
      if (ac.state === 'suspended') await step(ac.resume().catch(() => {}));
      const takeId = newTakeId();
      const dir = takeDir(takeId);
      const client = worker();
      const followerGrid = session.grid.toFollowerGrid();
      const headphones = Boolean(settings.get('headphones'));
      r = {
        takeId, songId, mode, rate0: mode === 'fixed' ? rate0 : (engine.tempoPct || 100) / 100, dir, client, engine, ac, session,
        manifest, modelId, cal, headphones, followerGrid, title: manifest.title ?? '',
        updates: /** @type {FollowerUpdate[]} */ ([]), controller: /** @type {any[]} */ ([]), cues: /** @type {any[]} */ ([]),
        xsegs: /** @type {any[]} */ ([]), runs: /** @type {any[]} */ ([]), diag: { relocate: 0, gap: 0, overflow: 0, suggest: 0, lost: 0, bleed: 0 },
        dropped: 0, unsubs: /** @type {(() => void)[]} */ ([]), recordSent: false, recording: false, chain: null, cap: null, prevTempo: null,
        runId: /** @type {number|null} */ (null), tStartCtx: 0, stopping: false, endTimer: /** @type {any} */ (null),
        statsStart: null, createdAt: new Date().toISOString(), lastUpdate: /** @type {FollowerUpdate|null} */ (null),
        trimmer: new TimemapTrimmer(), instrument, instrumentStem: stem, legacyStem: legacy,
      };
      const refPath = songPaths(songId).followerRef(SAMPLE_RATE, modelId, stem);
      if (mode === 'fixed') {
        // The follower without a controller: our own capture and run forwarding (§10.2 fixed rate).
        r.prevTempo = engine.tempoPct;
        const pct = Math.round(rate0 * 100);
        if (pct !== engine.tempoPct) session.setTempo(pct);
        // Each resource is kept on `r` before the step's cancel check, so the teardown below releases it.
        r.chain = await services.input.openChain(ac);
        await step(null);
        r.cap = await capture(ac, { instrument: r.chain.mono, backingTap: engine.backingTap });
        await step(client.call(OP.FOL_INIT, { ring: r.cap.ring, sampleRate: ac.sampleRate }));
        r.cap.start();
        await step(client.call(OP.FOL_LOAD, { refPath, grid: followerGrid }));
        await step(client.call(OP.FOL_CONFIGURE, followConfigureArgs(cal, headphones, { instrument, channel: store.get('input')?.channel ?? null })));
        await step(client.call(OP.FOL_TEMPO, { kappaHat: rate0 }));
        wireFollower(r);
      }
      wireCommon(r);
      // The run in effect now (a take that starts while playing): its recent time map.
      const run = engine.planner?.run;
      const now = ac.currentTime;
      if (run) mergeXSegments(r.xsegs, engine.timeMap.toXSegments(now - PRE_S, Infinity, { runId: run.runId }));
      if (mode === 'fixed' && run && (engine.state === 'playing' || engine.state === 'count-in')) {
        // Recording joins a running run: a synthetic start at the engine's position (§8.6), then its time map.
        const st = engine.state === 'count-in' ? { x0: run.x0, a0: run.a0, tStart: run.tStart } : { x0: engine.xAtT(now), a0: engine.aPlanAt(now), tStart: now };
        r.runId = run.runId;
        r.runs.push({ runId: run.runId, ...st, synthetic: true });
        r.trimmer.reset();
        client.call(OP.FOL_START, { runId: run.runId, ...st }).catch((/** @type {unknown} */ e) => console.warn('takes: fol/start failed', e));
        sendTimemap(r, run.runId, engine.timeMap.toXSegments(now - PRE_S, Infinity, { runId: run.runId }));
      }
      r.statsStart = playbackStats(ac);
      r.tStartCtx = ac.currentTime;
      rec = r;
      // meta.json first (incomplete), so deleting the song removes the take even if the page goes away mid-take.
      await step(writeTakeJson(takeId, TAKE_FILES.meta, metaOf(r, null), opfs));
      r.recordSent = true; // the worker may be recording from here on, even if a cancel() ends this step
      await step(client.call(OP.FOL_RECORD, { takeId, paths: { dir } }));
      r.recording = true;
      busy = false;
      starting = null;
      settle();
      changed();
      if (play && !(engine.state === 'playing' || engine.state === 'count-in')) {
        let startX = x0;
        if (startX === null && fromBar !== null && fromBar !== undefined) startX = session.grid.barStart(fromBar);
        if (startX !== null && startX !== undefined) await session.seek(startX, { quantize: 'none' });
        if (rec !== r) throw new TakeError('cancelled'); // cancel() ran during the seek: nothing may start playing
        await session.play(countIn === undefined ? {} : { countIn });
      }
      ctx.announce?.('Recording a take.');
      return { takeId };
    } catch (e) {
      busy = false;
      if (r && !r.recording) {
        if (rec === r) rec = null;
        await teardown(r, { aborted: true });
      } else if (r && rec === r) {
        // The start of playback failed after recording began: the same teardown as before.
        await teardown(r, { aborted: true });
        rec = null;
      }
      if (starting?.abort === abort) starting = null;
      settle();
      changed();
      throw e;
    }
  }

  /**
   * Send the changed part of a time map to the fixed-mode follower (fix round 4: `TimemapTrimmer`, as the follow
   * service does; the take's control log then holds only new pieces).
   * @param {any} r @param {number} runId @param {any[]} segs
   */
  function sendTimemap(r, runId, segs) {
    const out = r.trimmer.trim(runId, segs);
    if (!out) return;
    r.client.call(OP.FOL_TIMEMAP, { runId, segs: out }).catch(() => r.trimmer.reset());
  }

  /** Forward the engine's runs, time maps, edges and stops to the follower (fixed mode). @param {any} r */
  function wireFollower(r) {
    const { engine, client } = r;
    /** @param {string} name @param {(d: any) => void} fn */
    const listen = (name, fn) => {
      const h = (/** @type {Event} */ e) => fn(/** @type {CustomEvent} */ (e).detail);
      engine.addEventListener(name, h);
      r.unsubs.push(() => engine.removeEventListener(name, h));
    };
    listen(ENGINE_EV.RUN_START, (d) => {
      r.runId = d.runId;
      r.trimmer.reset(); // fol/start clears the follower's time map
      client.call(OP.FOL_START, { runId: d.runId, x0: d.x0, a0: d.a0, tStart: d.tStart }).catch((/** @type {unknown} */ e) => console.warn('takes: fol/start failed', e));
    });
    listen(ENGINE_EV.TIMEMAP, (d) => {
      if (r.runId === null || d.runId !== r.runId) return;
      sendTimemap(r, d.runId, d.segs);
    });
    listen(ENGINE_EV.EDGE_COMMITTED, (d) => {
      const edge = d.edge;
      if (r.runId === null || (edge.runId !== undefined && edge.runId !== r.runId)) return;
      // No controller runs in fixed mode: a seek is the user's scrub, which the player follows (transplant).
      const fwd = edge.kind === 'seek' ? { ...edge, kind: 'next', reason: 'user-seek' } : edge;
      client.call(OP.FOL_EDGE, { edge: fwd }).catch((/** @type {unknown} */ e) => console.warn('takes: fol/edge failed', e));
    });
    listen(ENGINE_EV.TRANSPORT, (d) => {
      if ((d.state === 'paused' || d.state === 'stopped') && r.runId !== null) {
        client.call(OP.FOL_STOP, {}).catch(() => {});
        r.runId = null;
      }
    });
  }

  /** Collect updates, diagnostics, the engine log, controller ticks and cues (both modes). @param {any} r */
  function wireCommon(r) {
    const { engine, client } = r;
    r.unsubs.push(client.on(EVT.FOL_UPDATE, (/** @type {FollowerUpdate} */ u) => {
      if (!r.recording) return;
      r.updates.push(u);
      r.lastUpdate = u;
    }));
    r.unsubs.push(client.on(EVT.FOL_DIAG, (/** @type {any} */ d) => {
      if (!r.recording || !d) return;
      if (d.kind in r.diag) r.diag[d.kind]++;
      if (d.kind === FOL_DIAG.OVERFLOW) r.dropped += Number(d.newly) || 0;
    }));
    /** @param {string} name @param {(d: any) => void} fn */
    const listen = (name, fn) => {
      const h = (/** @type {Event} */ e) => fn(/** @type {CustomEvent} */ (e).detail);
      engine.addEventListener(name, h);
      r.unsubs.push(() => engine.removeEventListener(name, h));
    };
    listen(ENGINE_EV.RUN_START, (d) => r.runs.push({ ...d }));
    listen(ENGINE_EV.TIMEMAP, (d) => mergeXSegments(r.xsegs, d.segs));
    listen(ENGINE_EV.TRANSPORT, (d) => {
      // The song ended (or Stop): finish the take once the last sound has come back through the round trip.
      if (d.state === 'stopped' && r.recording && !r.endTimer) {
        r.endTimer = setTimeout(() => { if (rec === r) svc.stop().catch((/** @type {unknown} */ e) => console.warn('takes: auto-stop failed', e)); }, (truthDelayS(r.cal) + END_TAIL_S + engine.latencyS) * 1000);
      }
    });
    if (r.mode === 'follow' && services.follow?.onControl) {
      r.unsubs.push(services.follow.onControl((/** @type {any} */ d) => {
        if (!r.recording) return;
        r.controller.push({
          t: d.t, kappaHat: d.kappaHat, e: d.e, b: d.b, r: d.rate, rate: d.rate, rCmd: d.rCmd, c: d.c, mode: d.mode, seek: d.seek ?? null, bandLeads: d.bandLeads,
          // The ticks on which a guard fired (fix round 4: the latency guard sets both).
          ...(d.spiral ? { spiral: true } : {}), ...(d.latency ? { latency: true } : {}),
        });
      }));
      // Follow mode switched off (by the user, a song change, the output): the take ends.
      r.unsubs.push(store.subscribe('follow', (/** @type {any} */ f) => {
        if (r.recording && !f?.enabled && rec === r) svc.stop().catch((/** @type {unknown} */ e) => console.warn('takes: stop after follow off failed', e));
      }));
    }
    r.unsubs.push(on(bus, EV.CUE, (/** @type {any} */ c) => {
      if (!r.recording || !c) return;
      r.cues.push({ tCtx: typeof c.time === 'number' ? engine.contextTimeAt(c.time) : r.ac.currentTime, cue: c.cue, phase: c.phase, source: c.source, edgeId: null });
    }));
    r.unsubs.push(on(bus, EV.CUE_QUEUED, (/** @type {any} */ q) => {
      if (!r.recording || !q) return;
      for (let i = r.cues.length - 1; i >= 0; i--) {
        if (r.cues[i].cue === q.cue && r.cues[i].edgeId === null) { r.cues[i].edgeId = q.edgeId ?? null; r.cues[i].atBar = q.atBar; return; }
      }
      r.cues.push({ tCtx: r.ac.currentTime, cue: q.cue, edgeId: q.edgeId ?? null, atBar: q.atBar });
    }));
    r.unsubs.push(on(bus, EV.CUE_REJECTED, (/** @type {any} */ q) => {
      if (r.recording && q) r.cues.push({ tCtx: r.ac.currentTime, cue: q.cue, edgeId: null, rejected: q.reason ?? true });
    }));
  }

  /**
   * The Settings snapshot for a take's meta, naming the instrument the take runs with. A guitar ↔ keys switch on a
   * 4-stem model keeps the same "Other" stem, so the session does not reopen the song: a fixed-rate take carries on
   * with the part it started with while the setting names the other one, and a Follow take ends there, because
   * Follow mode switches off and the take's `store.follow` subscription calls svc.stop(). Either way the meta
   * written again at the stop names the take's own part. The snapshot is unchanged whenever the two agree, so a
   * guitar take's settings are as before.
   * @param {any} r
   */
  function settingsOf(r) {
    const s = settings.snapshot ? settings.snapshot() : {};
    return (normalizeInstrument(s.instrument) ?? 'guitar') === r.instrument ? s : { ...s, instrument: r.instrument };
  }

  /**
   * TakeMeta for a recording (§10.2), with the additive fields a re-score needs.
   * @param {any} r @param {any} res the fol/record stop result (null while recording)
   * @returns {TakeMeta & Record<string, any>}
   */
  function metaOf(r, res) {
    return {
      takeId: r.takeId,
      songId: r.songId,
      createdAt: r.createdAt,
      mode: r.mode,
      rate0: r.rate0,
      calibration: r.cal,
      sampleRate: r.ac.sampleRate,
      firstFrame: res?.firstFrame ?? 0,
      frames: res?.frames ?? 0,
      gaps: res?.gaps ?? [],
      settings: settingsOf(r),
      appVersion: APP_VERSION,
      complete: Boolean(res),
      title: r.title,
      refModelId: r.modelId,
      // Only for a non-legacy stem, so a guitar take's meta is as before (refStemOf reads the legacy stem then).
      ...(r.instrumentStem !== r.legacyStem ? { refStem: r.instrumentStem } : {}),
      featureVersion: FEATURE_VERSION,
      followerGrid: r.followerGrid,
      headphones: r.headphones,
      stateFile: res?.stateFile ?? null,
      context: { startT: r.tStartCtx, stopT: r.stopCtx ?? null, renderQuantumSize: r.ac.renderQuantumSize ?? 128, baseLatency: r.ac.baseLatency ?? null, outputLatency: r.ac.outputLatency ?? null },
      follower: { relocations: r.diag.relocate, diag: { ...r.diag } },
      audio: r.audio ?? null,
    };
  }

  /**
   * Undo what record() set up (listeners, the fixed-mode capture and follower run, the tempo).
   * @param {any} r @param {{ aborted?: boolean }} [o]
   */
  async function teardown(r, { aborted = false } = {}) {
    clearTimeout(r.endTimer);
    for (const u of r.unsubs.splice(0)) {
      try { u(); } catch { /* gone */ }
    }
    if (aborted && r.recordSent) await r.client.call(OP.FOL_RECORD, { takeId: null }).catch(() => {});
    if (r.mode === 'fixed') {
      if (r.client) await r.client.call(OP.FOL_STOP, {}).catch(() => {});
      try { r.cap?.dispose(); } catch { /* gone */ }
      try { r.chain?.close(); } catch { /* gone */ }
      if (r.prevTempo !== null && r.session?.engine === r.engine && r.prevTempo !== r.engine.tempoPct) r.session.setTempo(r.prevTempo);
    }
    if (aborted) await opfs.remove(r.dir, { recursive: true }).catch(() => {});
  }

  /** The part of the engine log that covers [t0, t1] (§10.2 engine.json). @param {any} r @param {number} t0 @param {number} t1 */
  function engineLog(r, t0, t1) {
    const log = r.engine.log ?? { segments: [], edges: [], clicks: [], clips: [], resets: [] };
    const segments = log.segments.filter((/** @type {any} */ s) => s.sentAt >= t0 - PRE_S && s.sentAt <= t1);
    const clipIds = new Set(segments.map((/** @type {any} */ s) => s.clipId).filter(Boolean));
    return {
      latencyS: r.engine.latencyS,
      tempoPct: r.engine.tempoPct,
      window: { t0, t1 },
      runs: r.runs,
      xsegs: r.xsegs.filter((/** @type {any} */ s) => s.t1 >= t0 - PRE_S),
      segments,
      edges: log.edges.filter((/** @type {any} */ e) => e.at >= t0 - PRE_S && e.at <= t1),
      clicks: log.clicks.filter((/** @type {any} */ c) => c.t >= t0 - PRE_S && c.t <= t1),
      clips: log.clips.filter((/** @type {any} */ c) => clipIds.has(c.id)),
      resets: log.resets.filter((/** @type {number} */ t) => t >= t0 - PRE_S && t <= t1),
    };
  }

  /**
   * Stop the take: end `fol/record`, pause a fixed-rate take's playback, write every file and the score.
   * @param {{ pause?: boolean }} [o] pause (default true in fixed mode): pause playback if it runs
   * @returns {Promise<{ takeId: string, meta: any, score: any, files: Record<string, number|null> }>}
   */
  async function stop({ pause } = {}) {
    const r = rec;
    if (!r || !r.recording) throw new TakeError('not-recording');
    if (r.stopping) return r.stopping;
    r.stopping = (async () => {
      clearTimeout(r.endTimer);
      const res = await r.client.call(OP.FOL_RECORD, { takeId: null });
      r.recording = false;
      r.stopCtx = r.ac.currentTime;
      const statsEnd = playbackStats(r.ac);
      const wantPause = pause ?? r.mode === 'fixed';
      if (wantPause) r.session.pause(); // cancels a playback start in progress too
      let capDropped = null;
      try { capDropped = r.cap ? r.cap.status().dropped : null; } catch { /* disposed */ }
      r.audio = {
        underrunEvents: statsEnd && r.statsStart ? statsEnd.underrunEvents - r.statsStart.underrunEvents : null,
        underrunDurationS: statsEnd && r.statsStart ? statsEnd.underrunDuration - r.statsStart.underrunDuration : null,
        droppedSlots: capDropped ?? r.dropped,
        droppedReported: r.dropped,
        gaps: res.gaps.length,
        gapFrames: res.gaps.reduce((/** @type {number} */ s, /** @type {number[]} */ g) => s + g[1], 0),
        processorErrors: r.engine.processorErrors ?? 0,
      };
      await teardown(r);
      rec = null;
      changed();
      const meta = metaOf(r, res);
      const engine = engineLog(r, r.tStartCtx, r.stopCtx);
      await writeTakeJson(r.takeId, TAKE_FILES.meta, meta, opfs);
      await writeTakeJson(r.takeId, TAKE_FILES.engine, engine, opfs);
      await writeTakeJson(r.takeId, TAKE_FILES.follower, r.updates, opfs);
      const packed = packControl(res.control);
      // What the follower worker held in memory for this take (fix round 4): the unpacked log's JSON size, per minute.
      const bytes = encodeJson(res.control).length;
      const minutes = meta.frames / (meta.sampleRate || SAMPLE_RATE) / 60;
      const timemapPieces = res.control.reduce((n, /** @type {any} */ c) => n + (c.op === 'timemap' && Array.isArray(c.args?.segs) ? c.args.segs.length : 0), 0);
      meta.controlLog = {
        entries: res.control.length, packing: 'timemap-pieces-v1', literalPieces: packed.literal, referencedPieces: packed.referenced,
        bytes, bytesPerMinute: minutes > 0 ? Math.round(bytes / minutes) : null, timemapPieces,
      };
      await writeTakeJson(r.takeId, TAKE_FILES.meta, meta, opfs);
      await writeTakeJson(r.takeId, TAKE_FILES.control, packed.control, opfs);
      await writeTakeJson(r.takeId, TAKE_FILES.controller, r.controller, opfs);
      await writeTakeJson(r.takeId, TAKE_FILES.cues, r.cues, opfs);
      let score = null;
      try {
        ({ score } = await scoreParts({ meta, engine, follower: r.updates, controller: r.controller, cues: r.cues }, { opfs }));
        await writeTakeJson(r.takeId, TAKE_FILES.score, score, opfs);
      } catch (e) {
        console.warn('takes: scoring failed', e);
        score = { error: String(/** @type {any} */ (e)?.message ?? e) };
        await writeTakeJson(r.takeId, TAKE_FILES.score, score, opfs);
      }
      /** @type {Record<string, number|null>} */
      const files = {};
      for (const name of Object.values(TAKE_FILES)) files[name] = await opfs.fileSize([...r.dir, name]);
      ctx.announce?.('Take saved.');
      changed();
      return { takeId: r.takeId, meta, score, files };
    })();
    try {
      return await r.stopping;
    } catch (e) {
      // The worker refused or a write failed: release everything anyway.
      if (rec === r) {
        await teardown(r);
        rec = null;
        changed();
      }
      throw e;
    }
  }

  /**
   * Cancel the take being recorded: recording stops and the unfinished take is discarded, with no score and no
   * files kept (the same teardown as a start that failed). Leaving the Session Musician tab calls it, so a take
   * never keeps the microphone open behind another tab. A take that is still starting is aborted at its next step,
   * before playback starts (its record() rejects with TakeError 'cancelled' and tears down what it opened); this
   * resolves once that teardown is done. A take that is already stopping is left alone: its stop() finishes it.
   * @returns {Promise<boolean>} true when a recording or starting take was cancelled
   */
  async function cancel() {
    if (starting && !starting.abort.signal.aborted) {
      const { abort, settled } = starting;
      abort.abort();
      await settled;
      return true;
    }
    const r = rec;
    if (!r || !r.recording || r.stopping) return false;
    // Released first, so stop(), the end timer and live() see no take while the teardown awaits the worker.
    rec = null;
    await teardown(r, { aborted: true });
    r.recording = false;
    changed();
    ctx.announce?.('Take cancelled.');
    return true;
  }

  /**
   * Stored takes, newest first: `{takeId, songId, title, instrument, createdAt, mode, rate0, durationS, complete,
   * score}`. `instrument` is the id of the instrument the take ran with (its meta's settings: a stored 'piano' is
   * 'keys'; 'guitar' for takes from before the setting existed or an unknown value), like every other `instrument`;
   * the Results table shows its label (bench-view's songCell).
   * @returns {Promise<any[]>}
   */
  async function list() {
    const rows = [];
    const library = store.get('library') ?? [];
    for (const e of await opfs.list(['takes'])) {
      if (e.kind !== 'directory') continue;
      let meta = null;
      let score = null;
      try {
        meta = await readTakeJson(e.name, TAKE_FILES.meta, opfs);
        score = await readTakeJson(e.name, TAKE_FILES.score, opfs);
      } catch (err) {
        console.warn(`takes: unreadable take ${e.name}`, err);
      }
      const lib = library.find((/** @type {any} */ s) => s.songId === meta?.songId);
      rows.push({
        takeId: e.name, songId: meta?.songId ?? null, title: lib?.title ?? meta?.title ?? '',
        instrument: normalizeInstrument(meta?.settings?.instrument) ?? 'guitar', createdAt: meta?.createdAt ?? null,
        mode: meta?.mode ?? null, rate0: meta?.rate0 ?? null, durationS: meta ? (meta.frames || 0) / (meta.sampleRate || SAMPLE_RATE) : null,
        complete: Boolean(meta?.complete), recording: rec?.takeId === e.name, score,
      });
    }
    rows.sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')) || (a.takeId < b.takeId ? 1 : -1));
    return rows;
  }

  const svc = {
    record,
    stop,
    cancel,
    list,
    /** Every JSON part of a take: `{meta, engine, follower, control, controller, cues, score}`. @param {string} takeId */
    load: (takeId) => readTake(takeId, opfs),
    /**
     * Delete a take (not while it records). @param {string} takeId @returns {Promise<boolean>}
     */
    async delete(takeId) {
      if (rec?.takeId === takeId) throw new TakeError('busy', 'Stop the take first.');
      const ok = await opfs.remove(takeDir(takeId), { recursive: true });
      changed();
      return ok;
    },
    /**
     * One JSON document of a take's parts (not the audio), for download: `{name, text}`.
     * @param {string} takeId
     */
    async exportJson(takeId) {
      const parts = await readTake(takeId, opfs);
      if (!parts.meta) throw new Error(`no take ${takeId}`);
      return { name: `session-take-${takeId}.json`, text: encodeJson({ format: 'session-take', version: 1, ...parts }) };
    },
    /**
     * Re-score a stored take (after a code change, or to plot it). Writes score.json unless `write: false`.
     * @param {string} takeId @param {{ write?: boolean }} [o]
     */
    async score(takeId, { write = true } = {}) {
      const parts = await readTake(takeId, opfs);
      if (!parts.meta) throw new Error(`no take ${takeId}`);
      const out = await scoreParts(parts, { opfs });
      if (write) await writeTakeJson(takeId, TAKE_FILES.score, out.score, opfs);
      return out;
    },
    /** `{recording, busy, takeId, songId, mode, rate0, startT}` */
    get status() {
      return {
        recording: Boolean(rec?.recording), busy, takeId: rec?.takeId ?? null, songId: rec?.songId ?? null,
        mode: rec?.mode ?? null, rate0: rec?.rate0 ?? null, startT: rec?.tStartCtx ?? null,
      };
    },
    /**
     * Live readout of the recording take (null when none): elapsed seconds, the engine's position, updates so far,
     * the last update and, in fixed mode, its error against the ground truth.
     */
    live() {
      const r = rec;
      if (!r?.recording) return null;
      const t = r.ac.currentTime;
      const u = r.lastUpdate;
      let errS = null;
      if (u && r.mode === 'fixed' && u.state !== 'IDLE') {
        const a = r.engine.aPlanAt(u.tCap - truthDelayS(r.cal));
        const run = r.engine.planner?.run;
        if (run && u.tCap - truthDelayS(r.cal) >= run.tStart) errS = u.arrSec - a;
      }
      return { takeId: r.takeId, mode: r.mode, elapsedS: t - r.tStartCtx, x: r.engine.xAtT(t), durationS: r.engine.song?.durationS ?? null, updates: r.updates.length, last: u, errS };
    },
    /** @param {(s: any) => void} fn @returns {() => void} */
    onChange(fn) { changeFns.add(fn); return () => changeFns.delete(fn); },
  };
  return svc;
}
