// Follower: the live front end (framing, features, gate, onsets) and the state machine
// IDLE/SEED/TRACK/SETTLE/SILENT/LOST over the fine tier (OLTW) and the coarse tier [GF §4.3, §5, §6]
// with the ARCHITECTURE.md §8.3 edge rules and the §8.4 arrangement mapping.
//
// Fix round 4 (T3, "relock"): an expected position, the least-squares line through the fine tier's recent
// healthy positions, carries the follower through stretches where the live part stops resembling the
// reference (a single part in a break, its own gaps): LOST(b) fires when the fine tier drags (advances at
// under 0.6 of the expected tempo), in LOST the fine tier is re-seeded at the expected position every second
// and the update reports it, a SILENT re-entry without a timemap seeds there, and a TRACK position more than
// two beats from a fresh expected position for 0.5 s drops to LOST (the cross-check). The coarse tier keeps
// relocating real jumps (dense candidates, see coarse.js); inside `inst` sections it needs stronger evidence
// instead of being switched off. A run's onset history is pre-seeded with the reference's own causal history.
//
// Instruments round: the reference header carries the follower profile of its stem (profile.js). The Follower
// applies it to the persistent live front end with setters only (no rebuild: the gate energies keep 2048 points,
// D stays 89), so a reference loaded after another one resets the front end to its own profile; the fine tier
// gets the profile's dead reckoning and the coarse tier its incumbent-hole guard. Snapshots record the profile.
//
// Deterministic: no clocks, no randomness. Every control call (configure, start, timemap, tempo, edge,
// stop) is queued, applied at the next frame boundary and appended to `controlLog` as
// `{frame, op, args}`; `applyAt(frame, op, args)` schedules one for a replay, so a replay of the same
// audio with the same log gives identical updates. `snapshot()`/`restoreSnapshot()` capture the whole
// run state, so a take that starts mid-stream replays exactly too.
//
// Pure module: no window, document, navigator or Web Audio at import time.

import { FeatureExtractor, Framer, frameParams, FPS, ONSET_HISTORY } from './features.js';
import { ActivityGate } from './gate.js';
import { OnsetPicker } from './onsets.js';
import { FineTracker } from './oltw.js';
import { CoarseTier } from './coarse.js';
import { profileOfRef } from './profile.js';
import { Grid } from '../contracts/grid.js';
import { NAV_EDGE_KINDS } from '../contracts/events.js';
import { COARSE_MODES } from '../contracts/messages.js';
import { RunningPercentile, linregSlope } from '../dsp/stats.js';

/** @typedef {import('../contracts/types.js').FollowerUpdate} FollowerUpdate */
/** @typedef {import('../contracts/types.js').XSegment} XSegment */
/** @typedef {import('../contracts/types.js').JumpEdge} JumpEdge */
/** @typedef {import('../contracts/types.js').RefFeatures} RefFeatures */
/** @typedef {import('../contracts/types.js').ControlEntry} ControlEntry */
/** @typedef {import('./gate.js').GateResult} GateResult */

/** Song seconds → reference frames (§8.3: `Math.round(x · 50)`). */
export function frames(x) {
  return Math.round(x * FPS);
}

/**
 * Follower constants [GF §4.3, §5]. `seedCost` is amended from GF's 0.01 to 0.1 per frame of offset
 * from the seed position (with the fine tier's normalised routing, oltw.js): at 0.01 a ±2 s seed
 * column locked one bar ahead after re-entries into strummed material.
 */
export const FOLLOW = Object.freeze({
  seedCost: 0.1,
  seedRS: 2,
  settleS: 1,
  lambda: 0.05,
  sigmaBeats: 0.35,
  lostS: 1,
  lostClearS: 1,
  stallS: 1,
  stallMinS: 0.25,
  lowQ: 0.2,
  lowQS: 2,
  confEmaS: 0.5,
  confMedS: 20,
  confRampS: 2,
  // q = clamp(confQ0 − lEma/lMed, 0, 1). GF §5.3 has 1.5, but lcost is right-skewed, so its EMA sits
  // above its median (lEma/lMed ≈ 1.11 at the median of accurate tracking) and GF's q stayed near 0.4:
  // c ≥ 0.5 on 30 % of accurate TRACK frames. At 1.75, c ≥ 0.5 on 82 % of them (and on 20 % of frames
  // more than a beat off).
  confQ0: 1.75,
  kappaWinS: 4,
  kappaLagS: 0.5,
  kappaMinS: 2,
  kappaMinConf: 0.5,
  tempoWinS: 3,
  suppressBars: 8,
  failsafeBeats: 0.5,
  levelEvery: 5,
  onsetRateS: 2,
  // Fix round 4 (T3). LOST(b): over the last `stallS` (after the last seed) the fine tier advanced less than
  // max(stallMinS·stallS, dragFrac × the expected tempo × stallS). Correct tracking advanced at 0.80–1.17× the
  // true rate over 1 s windows on every take measured (real song whole stem and one part, `parts`); a part the
  // reference no longer resembles drags at 0.44–0.76×.
  dragFrac: 0.6,
  // A TRACK position updates the expected position when the fine tier advanced healthyLo…healthyHi × the
  // expected tempo over the last second and lies within anchorGateBeats of the expected line.
  healthyLo: 0.75,
  healthyHi: 1.35,
  anchorGateBeats: 0.5,
  // The expected line: least squares over the healthy positions of the last anchorWinS (at least anchorMinS of
  // them), slope clamped to [0.75, 1.5]; without enough of them, the last healthy position at κ̂ (fol/tempo),
  // else the silence ratio.
  anchorWinS: 8,
  anchorMinS: 2,
  // A fine tier that keeps a healthy rate away from the line is adopted (the line restarts from it) after
  // reanchorNearS when it is within a beat, reanchorFarS when further (a tempo change, a correct re-entry the
  // extrapolation missed).
  reanchorNearS: 1,
  reanchorFarS: 4,
  // Cross-check: a TRACK position more than xcheckBeats from the expected position for xcheckS, while a healthy
  // position updated the line within xcheckFreshS, is a wrong lock in the making → LOST (cause b).
  xcheckBeats: 2,
  xcheckS: 0.5,
  xcheckFreshS: 2.5,
  // In LOST the fine tier is re-seeded at the expected position every lostReseedS while it is off it (more than
  // a beat away, or dragging); LOST clears only within a beat of it.
  lostReseedS: 1,
});

const NAV = new Set(NAV_EDGE_KINDS);
const CONTROL_OPS = new Set(['configure', 'start', 'timemap', 'tempo', 'edge', 'stop']);

/**
 * @typedef {object} FrontEndFrame
 * @property {number} frame  frame index on the context-frame grid (window start / hop)
 * @property {number} tCap  window start in context seconds
 * @property {number} n  frames since the front end was created (fol/init)
 * @property {Float32Array} F  live features, zeroed when the gate is closed
 * @property {Float32Array} E  live band energies
 * @property {Float32Array} Eback  backing band energies
 * @property {number} levelDb  live input level
 * @property {number} flux  scaled onset strength
 * @property {number} onsetRaw
 * @property {GateResult} gate
 * @property {boolean} onsetPrev  the previous frame was an onset (OnsetPicker lag 1)
 */

/**
 * The reference-independent part of the live path, created once at `fol/init` and fed every captured
 * frame (IDLE included); never reset by a start or a re-seed (§8.3).
 */
export class LiveFrontEnd {
  /** Not run state: the observer hook and a scratch buffer. */
  static SNAP_SKIP = ['observer', 'zeros'];

  /** @param {{sr: number}} opts */
  constructor({ sr }) {
    const { hop, nfft } = frameParams(sr);
    this.sr = sr;
    this.hop = hop;
    this.nfft = nfft;
    this.framer = new Framer({ hop, nfft, channels: 2 });
    this.live = new FeatureExtractor({ sr });
    this.back = new FeatureExtractor({ sr, energyOnly: true });
    this.NB = this.live.NB;
    this.D = this.live.D;
    this.gate = new ActivityGate({ fps: FPS });
    this.picker = new OnsetPicker({ fps: FPS });
    /** Frames processed since creation. */
    this.count = 0;
    /** Onset flags of the last 2 s (ring) and their sum. */
    this.pickRing = new Uint8Array(Math.round(FOLLOW.onsetRateS * FPS));
    this.pickSum = 0;
    /** Latest frame summary for `fol/level`. @type {{tCap: number, levelDb: number, gateDb: number, lp: number, gateOpen: boolean}|null} */
    this.lastLevel = null;
    this.zeros = new Float32Array(0);
    /** Optional per-frame callback after all processing (the worker's level and bleed hooks; not part of snapshots). @type {((r: FrontEndFrame) => void)|null} */
    this.observer = null;
    /** Id of the follower profile last applied (`applyProfile`). */
    this.profileId = 'default';
  }

  /**
   * Apply a follower profile (profile.js) to the live extractor and the gate. Setters only: nothing is rebuilt
   * and the run state carries on, as between any two references. No state of the profile outlasts it: onset
   * power 1 drops F's compressed history, and the gate keeps its playing level without the floor, so after the
   * vocals floor a default profile's level is a default front end's at once. Only the gate's hysteresis (open or
   * closed, with its SILENT counters) carries over, as it does between any two references.
   * @param {import('./profile.js').FollowProfile} p
   */
  applyProfile(p) {
    this.live.setOnsetPow(p.onsetPow);
    this.gate.setProfile({ openDb: p.gateOpenDb, closeDb: p.gateCloseDb, lpFloorDb: p.liveLpFloorDb, holdS: p.gateHoldS });
    this.profileId = p.id;
  }

  /** Context frame of the next expected sample (null before the first push). */
  get expected() {
    return this.framer.expected;
  }

  /**
   * Push captured samples (both channels start at context frame `frame0`).
   * @param {number} frame0
   * @param {Float32Array} live instrument channel
   * @param {Float32Array|null} back backing-tap channel (null = silence)
   * @param {{before?: (frame: number, tCap: number) => void, refActive?: () => (boolean|null),
   *          frame?: (r: FrontEndFrame) => void}} [hooks]
   * @param {number} [n] samples to use
   */
  push(frame0, live, back, hooks = {}, n = live.length) {
    let b = back;
    if (!b) {
      if (this.zeros.length < n) this.zeros = new Float32Array(n);
      b = this.zeros;
    }
    this.framer.push([live, b], frame0, (idx, ws, views) => {
      const tCap = ws / this.sr;
      hooks.before?.(idx, tCap);
      const r = this.processFrame(idx, tCap, views[0], views[1], hooks.refActive ? hooks.refActive() : null);
      hooks.frame?.(r);
      this.observer?.(r);
    }, n);
  }

  /**
   * One frame through extractors, gate and onset picker.
   * @param {number} idx
   * @param {number} tCap
   * @param {Float32Array} fl live window
   * @param {Float32Array} fb backing window
   * @param {boolean|null} refActive
   * @returns {FrontEndFrame}
   */
  processFrame(idx, tCap, fl, fb, refActive) {
    const L = this.live.process(fl);
    const B = this.back.process(fb);
    const gate = this.gate.update(L.E, B.E, { refActive });
    const F = gate.open ? L.F : new Float32Array(L.F.length);
    const onsetPrev = this.picker.push(L.flux, gate.open);
    const slot = this.count % this.pickRing.length;
    this.pickSum += (onsetPrev ? 1 : 0) - this.pickRing[slot];
    this.pickRing[slot] = onsetPrev ? 1 : 0;
    const n = this.count++;
    this.lastLevel = { tCap, levelDb: L.levelDb, gateDb: gate.gateDb, lp: gate.lp, gateOpen: gate.open };
    return { frame: idx, tCap, n, F, E: L.E, Eback: B.E, levelDb: L.levelDb, flux: L.flux, onsetRaw: L.onsetRaw, gate, onsetPrev };
  }

  /**
   * `FollowLevel` for `fol/level` (onsetRate = onsets per second over the last 2 s; onsets are only
   * picked on gate-open frames).
   * @returns {import('../contracts/types.js').FollowLevel|null}
   */
  level() {
    if (!this.lastLevel) return null;
    const win = Math.min(this.count, this.pickRing.length);
    return { ...this.lastLevel, onsetRate: win ? (this.pickSum * FPS) / win : 0 };
  }
}

/**
 * The follower state machine. `push` returns one FollowerUpdate per frame while a run is active (and
 * one IDLE update on the frame a run ends).
 */
export class Follower {
  /** Configuration and caches that snapshots leave out (the profile id travels next to the state). */
  static SNAP_SKIP = ['ref', 'grid', 'sectionStartFrames', 'sectionLabels', 'profile'];

  /**
   * @param {{ref: RefFeatures, grid: Grid|object, sr?: number, frontEnd?: LiveFrontEnd|null}} opts
   *   `grid` = a Grid or the `fol/load` grid shape; `frontEnd` = the worker's persistent live front end
   */
  constructor({ ref, grid, sr = 44100, frontEnd = null }) {
    this.ref = ref;
    this.grid = grid instanceof Grid ? grid : new Grid(/** @type {any} */ (grid));
    this.sr = sr;
    this.frontEnd = frontEnd ?? new LiveFrontEnd({ sr });
    if (this.frontEnd.D !== ref.D) throw new RangeError(`Follower: reference D = ${ref.D}, live D = ${this.frontEnd.D} (sample rate mismatch?)`);
    /** The follower profile the reference was built with (the default for a header without one). */
    this.profile = profileOfRef(ref.meta);
    this.frontEnd.applyProfile(this.profile);
    // The live onsets are scaled with the reference's floor (features.js ONSET_FLOOR_FRAC; SCALE_MIN for
    // references written without one), so both sides scale alike after a tacet; F's compressed onsets likewise.
    this.frontEnd.live.setScaleFloor(/** @type {any} */ (ref.meta)?.onsetScaleFloor);
    this.frontEnd.live.setScaleFloorF(/** @type {any} */ (ref.meta)?.onsetScaleFloorF);
    this.fps = FPS;
    this.hop = this.frontEnd.hop;
    this.N = ref.nRef;
    this.tracker = new FineTracker({ ref: ref.F, nRef: ref.nRef, D: ref.D, fps: FPS, deadReckonOnsetMax: this.profile.deadReckonOnsetMax });
    const secs = this.grid.sections ?? [];
    this.sectionStartFrames = secs.map((s) => Math.min(this.N - 1, frames(s.start)));
    this.sectionLabels = secs.map((s) => s.label);
    const incMinActive = this.profile.coarseIncMinActive;
    this.coarse = new CoarseTier({ refLowres: ref.lowres, nLR: ref.nLR, D: ref.D, candidates: this.sectionStartFrames, fps: FPS, refActive: incMinActive > 0 ? ref.active : null, incMinActive });
    /** A configure message has been applied (the first one takes over the front end's gate). */
    this.configured = false;
    /** Applied configuration. */
    this.config = { rtFrames: 0, bleedG: /** @type {number[]|null} */ (null), noiseFloorDb: /** @type {number|null} */ (null), coarse: 'lost-only', tempoAdapt: false, adaptBleed: false };
    this.rtS = 0;
    /** Control messages waiting for the next frame boundary. @type {{op: string, args: any}[]} */
    this.queue = [];
    /** Replay controls by frame. @type {ControlEntry[]} */
    this.scheduled = [];
    /** Every applied control message. @type {ControlEntry[]} */
    this.controlLog = [];
    /** Diagnostics for `fol/diag` (drained by the caller). @type {object[]} */
    this.diag = [];
    /** Edge applications, for tests and the bench. @type {object[]} */
    this.edgeLog = [];
    /** Coarse relocations in this follower's life. */
    this.relocations = 0;
    this.#resetRun();
    this.state = 'IDLE';
    this.runId = 0;
    this.idleUpdatePending = false;
    /** The last frame processed. */
    this.lastFrame = -1;
  }

  /** Reset everything a run owns. */
  #resetRun() {
    this.x0 = 0;
    this.a0 = 0;
    this.tStart = 0;
    this.epoch = 0;
    this.remapSec = 0;
    this.mapA = 0;
    this.mapX = 0;
    /** Committed edges not yet applied, in arrival order. @type {JumpEdge[]} */
    this.edges = [];
    /** Engine x(t)/a(t) segments for this run. @type {XSegment[]} */
    this.segs = [];
    /** @type {number|null} */
    this.kappaHat = this.kappaHat ?? null;
    /** Prototype tempo ratio measured at the last silence entry (reference frames per live frame). */
    this.ratio = 1;
    this.conflictRun = 0;
    this.clearRun = 0;
    this.lostCause = /** @type {'a'|'b'|'c'|null} */ (null);
    this.lowQRun = 0;
    this.lowQ = false;
    this.lEma = NaN;
    this.lMed = new RunningPercentile({ window: Math.round(FOLLOW.confMedS * FPS) });
    this.histI = new Int32Array(512);
    this.histCur = new Int32Array(512);
    this.histN = 0;
    this.lastOpenFrame = -1;
    this.lastOpenCur = 0;
    this.suppressUntil = -Infinity;
    this.kRing = { t: new Float64Array(256), y: new Float64Array(256), ok: new Uint8Array(256), n: 0 };
    this.lastConf = 0;
    /** The start seed is waiting for the first frame of the run. */
    this.startPending = false;
    /** Expected position (fix round 4): the last healthy TRACK position and the fallback tempo. */
    this.anchorT = 0;
    this.anchorX = 0;
    this.anchorK = NaN;
    /** Healthy (t, x) TRACK samples of the last anchorWinS with the running sums of their LS line. */
    const AW = Math.round(FOLLOW.anchorWinS * FPS);
    this.aRing = { t: new Float64Array(AW), x: new Float64Array(AW), head: 0, n: 0, t0: 0, St: 0, Sx: 0, Stt: 0, Stx: 0 };
    /** Live frame of the last seed or relocation (drag is measured only after it). */
    this.seedFrame = -1;
    /** Live frame of the last seed that was not a LOST re-seed (the coarse tier waits 2 s after it). */
    this.realSeedFrame = -1;
    /** In LOST: the live frame of the next re-seed at the expected position. */
    this.lostReseedAt = 0;
    /** Fine-tier advance over the last stallS per live frame (NaN right after a seed), and whether it dragged. */
    this.lastAdvance = NaN;
    this.lastStalled = false;
    /** Healthy-rate TRACK frames away from the expected line (re-anchoring), and frames of a cross-check conflict. */
    this.divergeRun = 0;
    this.xcheckRun = 0;
  }

  // ---- expected position (fix round 4) -----------------------------------------------------------

  /** LS line through the healthy positions of the last anchorWinS, or null with less than anchorMinS of them. */
  #anchorFit() {
    const R = this.aRing;
    if (R.n < 10) return null;
    const L = R.t.length;
    const span = R.t[(R.head - 1 + L) % L] - R.t[(R.head - R.n + L) % L];
    const den = R.n * R.Stt - R.St * R.St;
    if (!(span >= FOLLOW.anchorMinS) || !(den > 0)) return null;
    const k = Math.min(1.5, Math.max(0.75, (R.n * R.Stx - R.St * R.Sx) / den));
    return { k, tm: R.t0 + R.St / R.n, xm: R.Sx / R.n };
  }

  /** Tempo of the expected position: the line's slope, else κ̂, else the last line's slope or the silence ratio. */
  #anchorKappa() {
    const f = this.#anchorFit();
    if (f) return f.k;
    const k = this.kappaHat ?? (Number.isFinite(this.anchorK) ? this.anchorK : this.ratio);
    return Math.min(1.5, Math.max(0.75, k));
  }

  /**
   * Expected song position (s) at capture time t: the line through the recent healthy positions, else the
   * last healthy position extrapolated.
   * @param {number} t
   */
  expectedX(t) {
    const f = this.#anchorFit();
    if (f) return f.xm + f.k * (t - f.tm);
    return this.anchorX + this.#anchorKappa() * (t - this.anchorT);
  }

  /** @param {number} t @param {number} x */
  #anchorPush(t, x) {
    const R = this.aRing;
    const L = R.t.length;
    if (R.n === 0) R.t0 = t;
    const drop = () => {
      const tail = (R.head - R.n + L) % L;
      const u = R.t[tail] - R.t0;
      const v = R.x[tail];
      R.St -= u;
      R.Sx -= v;
      R.Stt -= u * u;
      R.Stx -= u * v;
      R.n--;
    };
    if (R.n === L) drop();
    const u = t - R.t0;
    R.t[R.head] = t;
    R.x[R.head] = x;
    R.St += u;
    R.Sx += x;
    R.Stt += u * u;
    R.Stx += u * x;
    R.n++;
    R.head = (R.head + 1) % L;
    while (R.n > 0 && t - R.t[(R.head - R.n + L) % L] > FOLLOW.anchorWinS) drop();
    this.anchorT = t;
    this.anchorX = x;
  }

  /**
   * Restart the expected position at (t, x), keeping the current tempo as the fallback.
   * @param {number} t @param {number} x
   */
  #anchorReset(t, x) {
    this.anchorK = this.#anchorKappa();
    const R = this.aRing;
    R.n = 0;
    R.St = 0;
    R.Sx = 0;
    R.Stt = 0;
    R.Stx = 0;
    this.anchorT = t;
    this.anchorX = x;
  }

  /** Move the expected position by dx song seconds (navigation edges). @param {number} dx */
  #anchorShift(dx) {
    const R = this.aRing;
    const L = R.t.length;
    for (let k = 0; k < R.n; k++) R.x[(R.head - 1 - k + L) % L] += dx;
    R.Sx += R.n * dx;
    R.Stx += dx * R.St;
    this.anchorX += dx;
  }

  /**
   * The expected-position bookkeeping of one TRACK frame (gate open) after the fine tier's step: a healthy
   * position updates the line or, kept away from it, is adopted; a position far from a fresh line drops to LOST.
   * @param {FrontEndFrame} r
   * @param {number} cur
   */
  #anchorTrack(r, cur) {
    const y = cur / FPS;
    const ka = this.#anchorKappa();
    const beat = this.grid.beatLenAt(y);
    const xe = this.expectedX(r.tCap);
    const dev = Math.abs(y - xe);
    if (this.lastAdvance >= FOLLOW.healthyLo * ka && this.lastAdvance <= FOLLOW.healthyHi * ka) {
      if (dev <= FOLLOW.anchorGateBeats * beat) {
        this.divergeRun = 0;
        this.#anchorPush(r.tCap, y);
      } else if (++this.divergeRun >= (dev <= beat ? FOLLOW.reanchorNearS : FOLLOW.reanchorFarS) * FPS) {
        this.divergeRun = 0;
        this.#anchorReset(r.tCap, y);
        this.#anchorPush(r.tCap, y);
      }
    }
    const fresh = r.tCap - this.anchorT <= FOLLOW.xcheckFreshS && this.#anchorFit() !== null;
    if (fresh && Math.abs(y - this.expectedX(r.tCap)) > FOLLOW.xcheckBeats * this.grid.beatLenAt(xe)) {
      if (++this.xcheckRun >= FOLLOW.xcheckS * FPS) {
        this.xcheckRun = 0;
        this.#enterLost('b', cur, { reason: 'xcheck', expected: frames(this.expectedX(r.tCap)) });
      }
    } else this.xcheckRun = 0;
  }

  /**
   * Enter LOST (the next frame re-seeds the fine tier at the expected position when it is off it).
   * @param {'a'|'b'} cause
   * @param {number} cur
   * @param {object} [extra] diagnostic fields
   */
  #enterLost(cause, cur, extra = {}) {
    this.state = 'LOST';
    this.lostCause = cause;
    this.lostReseedAt = this.lastFrame + 1;
    this.conflictRun = 0;
    this.clearRun = 0;
    this.diag.push({ kind: 'lost', cause, frame: this.lastFrame, refFrame: cur, ...extra });
  }

  // ---- control (queued, applied at the next frame boundary) ------------------------------------

  /**
   * @param {{rtFrames?: number, bleedG?: ArrayLike<number>|null, noiseFloorDb?: number|null,
   *          coarse?: 'lost-only'|'monitor'|'off', tempoAdapt?: boolean, adaptBleed?: boolean}} args
   */
  configure(args) {
    if (args.tempoAdapt) throw new RangeError('Follower.configure: tempoAdapt (GF §5.2 score alteration) is not implemented; it stays off');
    if (args.coarse !== undefined && !COARSE_MODES.includes(args.coarse)) throw new RangeError(`Follower.configure: coarse must be one of ${COARSE_MODES.join(', ')}`);
    if (args.bleedG && args.bleedG.length !== this.frontEnd.NB) throw new RangeError(`Follower.configure: bleedG needs ${this.frontEnd.NB} bands, got ${args.bleedG.length}`);
    /** @type {Record<string, any>} */
    const a = {};
    for (const k of ['rtFrames', 'bleedG', 'noiseFloorDb', 'coarse', 'tempoAdapt', 'adaptBleed']) {
      const v = /** @type {any} */ (args)[k];
      if (v === undefined) continue;
      a[k] = k === 'bleedG' && v ? Array.from(v) : v;
    }
    this.#enqueue('configure', a);
  }

  /** @param {{runId: number, x0: number, a0: number, tStart: number}} args */
  /** @param {{runId: number, x0: number, a0: number, tStart: number}} args */
  start(args) {
    this.#enqueue('start', { runId: args.runId, x0: args.x0, a0: args.a0, tStart: args.tStart });
  }

  /**
   * Replace the engine's x(t), a(t) from `segs[0].t0` on.
   * @param {XSegment[]|{runId: number, segs: XSegment[]}} segs
   * @param {number} [runId]
   */
  timemap(segs, runId) {
    const args = Array.isArray(segs) ? { runId: runId ?? this.runId, segs } : segs;
    this.#enqueue('timemap', { runId: args.runId, segs: args.segs.map((s) => ({ ...s })) });
  }

  /** @param {number|{kappaHat: number}} kappaHat */
  tempo(kappaHat) {
    this.#enqueue('tempo', { kappaHat: typeof kappaHat === 'number' ? kappaHat : kappaHat.kappaHat });
  }

  /** @param {JumpEdge|{edge: JumpEdge}} e */
  edge(e) {
    const edge = /** @type {any} */ (e).edge && !(/** @type {any} */ (e).kind) ? /** @type {any} */ (e).edge : e;
    this.#enqueue('edge', { edge: structuredClone(edge) });
  }

  stop() {
    this.#enqueue('stop', {});
  }

  /**
   * Schedule a logged control message for a replay: applied just before frame `frame` is processed.
   * @param {number} frame
   * @param {string} op
   * @param {object} args
   */
  applyAt(frame, op, args) {
    if (!CONTROL_OPS.has(op)) throw new RangeError(`Follower.applyAt: unknown op ${op}`);
    const entry = { frame, op: /** @type {any} */ (op), args: structuredClone(args) };
    let k = this.scheduled.length;
    while (k > 0 && this.scheduled[k - 1].frame > frame) k--;
    this.scheduled.splice(k, 0, entry);
  }

  /**
   * @param {string} op
   * @param {object} args
   */
  #enqueue(op, args) {
    this.queue.push({ op, args: structuredClone(args) });
  }

  /** @param {number} frame */
  #applyControls(frame) {
    while (this.scheduled.length && this.scheduled[0].frame <= frame) {
      const e = /** @type {ControlEntry} */ (this.scheduled.shift());
      this.#apply(frame, e.op, e.args);
    }
    while (this.queue.length) {
      const e = /** @type {{op: string, args: any}} */ (this.queue.shift());
      this.#apply(frame, e.op, e.args);
    }
  }

  /**
   * @param {number} frame
   * @param {string} op
   * @param {any} args
   */
  #apply(frame, op, args) {
    this.controlLog.push({ frame, op: /** @type {any} */ (op), args });
    switch (op) {
      case 'configure': this.#applyConfigure(args); break;
      case 'start': this.#applyStart(args); break;
      case 'timemap': this.#applyTimemap(args); break;
      case 'tempo':
        if (Number.isFinite(args.kappaHat) && args.kappaHat > 0) {
          this.kappaHat = args.kappaHat;
          this.tracker.setKappa(this.#kappa());
        }
        break;
      case 'edge':
        if (this.state !== 'IDLE' && args.edge && (args.edge.runId === undefined || args.edge.runId === this.runId)) this.edges.push(args.edge);
        break;
      case 'stop':
        if (this.state !== 'IDLE') {
          this.state = 'IDLE';
          this.idleUpdatePending = true;
          this.edges = [];
        }
        break;
      default: break;
    }
  }

  /**
   * Apply a configure message. The gate's bleed term is replaced only when `bleedG` changes (or on
   * this follower's first configure, which takes over the front end's gate): a configure that only
   * moves `noiseFloorDb`, `coarse` or `adaptBleed` keeps the adapted G and the backing delay line, and
   * a new `rtFrames` alone only re-times the delay line.
   * @param {any} args
   */
  #applyConfigure(args) {
    const c = this.config;
    const prevG = c.bleedG;
    for (const k of ['rtFrames', 'bleedG', 'noiseFloorDb', 'coarse', 'adaptBleed']) if (args[k] !== undefined) /** @type {any} */ (c)[k] = args[k];
    this.rtS = (c.rtFrames || 0) / this.sr;
    const g = this.frontEnd.gate;
    const dRt = Math.round(this.rtS * FPS);
    const newG = args.bleedG !== undefined && !sameValues(args.bleedG, prevG);
    if (newG || !this.configured) g.setBleed(c.bleedG ?? null, dRt);
    else g.setDelay(dRt);
    this.configured = true;
    g.setNoiseFloor(c.noiseFloorDb ?? null);
    g.adaptBleed = Boolean(c.adaptBleed) && c.bleedG !== null;
  }

  /** @param {{runId: number, x0: number, a0: number, tStart: number}} args */
  #applyStart(args) {
    this.#resetRun();
    this.runId = args.runId;
    this.x0 = args.x0;
    this.a0 = args.a0;
    this.tStart = args.tStart;
    this.mapA = args.a0;
    this.mapX = args.x0;
    this.startPending = true;
    this.state = 'SETTLE';
    this.idleUpdatePending = false;
    this.coarse.reset();
  }

  /** @param {{runId: number, segs: XSegment[]}} args */
  #applyTimemap(args) {
    if (args.runId !== this.runId || !args.segs.length) return;
    const t0 = args.segs[0].t0;
    const keep = [];
    for (const s of this.segs) {
      if (s.t0 >= t0) continue;
      keep.push(s.t1 > t0 ? { ...s, t1: t0 } : s);
    }
    this.segs = keep.concat(args.segs);
  }

  // ---- engine time map ---------------------------------------------------------------------------

  /**
   * Engine song position at context time t from the timemap (null when not covered).
   * @param {number} t
   * @returns {number|null}
   */
  xEngine(t) {
    const s = this.segs;
    if (!s.length || t < s[0].t0) return null;
    for (let k = s.length - 1; k >= 0; k--) {
      const g = s[k];
      if (t >= g.t0 && (t < g.t1 || k === s.length - 1)) return g.active ? g.x0 + g.rate * (t - g.t0) : g.x0;
      if (t >= g.t1) return null;
    }
    return null;
  }

  // ---- per-frame processing ----------------------------------------------------------------------

  /**
   * Feed captured samples; returns the updates of the frames completed by this push.
   * @param {number} frame0 context frame of live[0]
   * @param {Float32Array} live
   * @param {Float32Array|null} back
   * @param {number} [n]
   * @returns {FollowerUpdate[]}
   */
  push(frame0, live, back, n = live.length) {
    /** @type {FollowerUpdate[]} */
    const out = [];
    this.frontEnd.push(frame0, live, back, {
      before: (idx) => this.#applyControls(idx),
      refActive: () => this.#refActiveNow(),
      frame: (r) => {
        const u = this.processFrame(r);
        if (u) out.push(u);
      },
    }, n);
    return out;
  }

  /** Reference activity at the position the player should be at (gate bleed adaptation). */
  #refActiveNow() {
    if (this.state === 'IDLE') return null;
    let j;
    if (this.state === 'TRACK' || this.state === 'SETTLE') j = this.tracker.cur;
    else {
      const x = this.xEngine((this.lastFrame + 1) * this.hop / this.sr - this.rtS);
      if (x === null) return null;
      j = frames(x);
    }
    j = Math.max(0, Math.min(this.N - 1, j));
    return this.ref.active[j] === 1;
  }

  /** Tempo used for predictions: κ̂ from fol/tempo, else the ratio measured at the last silence entry. */
  #kappa() {
    return this.kappaHat ?? this.ratio;
  }

  /** @param {number} j reference frame */
  #sigmaFrames(j) {
    return FOLLOW.sigmaBeats * this.grid.beatLenAt(j / FPS) * FPS;
  }

  /** @param {number} j */
  #barFrames(j) {
    return this.grid.barLenAt(j / FPS) * FPS;
  }

  /**
   * Process one front-end frame (exported for drivers that run their own front end).
   * @param {FrontEndFrame} r
   * @returns {FollowerUpdate|null}
   */
  processFrame(r) {
    const i = r.frame;
    this.lastFrame = i;
    const lowresNew = this.coarse.push(r.F, r.n);
    if (this.state === 'IDLE') {
      if (this.idleUpdatePending) {
        this.idleUpdatePending = false;
        return this.#update(r, NaN);
      }
      return null;
    }
    const g = r.gate.open;
    const tr = this.tracker;

    if (this.startPending) {
      this.startPending = false;
      const elapsed = r.tCap - (this.tStart + this.rtS);
      const jp = Math.max(0, Math.min(this.N - 1, frames(this.x0 + Math.max(0, elapsed) * this.#kappa())));
      this.#seed(jp, i);
      this.#preseedOnsets(jp);
      this.#anchorReset(r.tCap, jp / FPS);
    }

    // 1. Edges (position trigger with cur from the previous frame; time triggers at tCap).
    this.#edges(r);
    if (this.state === 'IDLE') {
      this.idleUpdatePending = false;
      return this.#update(r, NaN);
    }

    // 2. LOST conditions (a) and (b) [GF §5.4].
    const tracking = this.state === 'TRACK' || this.state === 'SETTLE' || this.state === 'LOST';
    if (tracking) this.#lostCheck(g);

    // 3. Coarse tier, on every new live low-res frame.
    if (tracking && lowresNew) this.#coarseTier(r);

    // 4. Silence.
    if (this.state !== 'SILENT' && r.gate.silent) {
      this.#enterSilence(i);
    } else if (this.state === 'SILENT' && !r.gate.silent) {
      this.#seed(this.#reentryPosition(r), i);
    }

    // 4b. LOST: the fine tier is re-seeded at the expected position every second while it is off it.
    if (this.state === 'LOST' && i >= this.lostReseedAt) {
      const xe = this.expectedX(r.tCap);
      if (this.lastStalled || Math.abs(tr.cur / FPS - xe) > this.grid.beatLenAt(xe)) {
        const jp = Math.max(0, Math.min(this.N - 1, frames(xe)));
        tr.seed(jp, { lambda: FOLLOW.lambda, sigmaFrames: this.#sigmaFrames(jp), kappa: this.#kappa(), seedCost: FOLLOW.seedCost, settleS: FOLLOW.settleS, R: FOLLOW.seedRS, widthS: FOLLOW.seedRS });
        this.seedFrame = i;
        this.lastStalled = false;
        this.lastAdvance = NaN;
      }
      this.lostReseedAt = i + Math.round(FOLLOW.lostReseedS * FPS);
    }

    // 5. Fine tier (with the profile's dead reckoning: flat frames advance at the expected tempo in TRACK/SETTLE).
    let lcost = NaN;
    if (this.state !== 'SILENT') {
      const adv = this.profile.deadReckonOnsetMax !== null && (this.state === 'TRACK' || this.state === 'SETTLE') ? this.#anchorKappa() : 0;
      const res = tr.step(g ? r.F : null, g, adv);
      lcost = res.lcost;
      this.#histPush(i, res.cur);
      if (g) {
        this.lastOpenFrame = i;
        this.lastOpenCur = res.cur;
      }
      if (this.state === 'SETTLE' && !tr.settling) this.state = 'TRACK';
      if (this.state === 'TRACK' && g) {
        this.lEma = Number.isFinite(this.lEma) ? this.lEma + (1 - Math.exp(-1 / (FOLLOW.confEmaS * FPS))) * (lcost - this.lEma) : lcost;
        this.lMed.push(lcost);
        this.#anchorTrack(r, res.cur);
      }
    }
    return this.#update(r, lcost);
  }

  /**
   * SEED at reference frame jp on live frame i [GF §4.3]: GF's ±2 s seed column with the amended
   * offset cost (FOLLOW.seedCost), for the run start and every re-entry alike (the seed is also the
   * anchor for extrapolating a re-entry when no open frame follows).
   * @param {number} jp
   * @param {number} i
   */
  #seed(jp, i) {
    const k = this.#kappa();
    this.tracker.seed(jp, { lambda: FOLLOW.lambda, sigmaFrames: this.#sigmaFrames(jp), kappa: k, seedCost: FOLLOW.seedCost, settleS: FOLLOW.settleS, R: FOLLOW.seedRS, widthS: FOLLOW.seedRS });
    this.lastOpenFrame = i;
    this.lastOpenCur = jp;
    this.seedFrame = i;
    this.realSeedFrame = i;
    this.lastAdvance = NaN;
    this.lastStalled = false;
    this.xcheckRun = 0;
    this.state = 'SETTLE';
    this.conflictRun = 0;
    this.clearRun = 0;
    this.lostCause = null;
  }

  /**
   * Pre-seed the live onset-scale history at a run start [§8.3]. With a reference that has an onset-scale floor
   * (`meta.onsetScaleFloor`), the history is exactly the reference's own at `jp`: its onsetRaw over the up to
   * 500 frames before `jp`, none padded or borrowed from later (fix round 4). R2 extended the window forward
   * when fewer than 500 frames precede `jp`, which near a song start handed the live side the scale of strums
   * the reference had not reached yet: after `parts`' 4-bar intro at 180 BPM the live onsets were scaled ×1.7
   * smaller than the reference's (floor-limited) ones and the fine tier locked one bar ahead for ≈ 5 s. A
   * reference without a floor keeps the forward extension (with an empty history its scale would be SCALE_MIN).
   * A reference with onset compression (`onsetRawF`) seeds F's compressed history over the same window.
   * @param {number} jp
   */
  #preseedOnsets(jp) {
    const raw = this.ref.onsetRaw;
    const rawF = /** @type {{onsetRawF?: Float32Array}} */ (this.ref).onsetRawF ?? null;
    const live = this.frontEnd.live;
    if (Number.isFinite(/** @type {any} */ (this.ref.meta)?.onsetScaleFloor)) {
      const lo = Math.max(0, Math.min(jp, raw.length) - ONSET_HISTORY);
      const hi = Math.min(jp, raw.length);
      live.seedOnsetHistory(raw.subarray(lo, hi));
      if (rawF) live.seedOnsetHistoryF(rawF.subarray(lo, hi));
      return;
    }
    const n = Math.min(ONSET_HISTORY, raw.length);
    const lo = Math.max(0, Math.min(jp - ONSET_HISTORY, raw.length - n));
    if (n > 0) {
      live.seedOnsetHistory(raw.subarray(lo, lo + n));
      if (rawF) live.seedOnsetHistoryF(rawF.subarray(lo, lo + n));
    }
  }

  /** @param {number} i */
  #enterSilence(i) {
    // The prototype's tempo ratio: endpoint slope of cur over the 3 s before the gate closed.
    const hold = this.frontEnd.gate.silHold;
    const from = i - hold - Math.round(FOLLOW.tempoWinS * FPS);
    const to = i - hold;
    let first = -1;
    let last = -1;
    let cnt = 0;
    const len = Math.min(this.histN, this.histI.length);
    for (let k = this.histN - len; k < this.histN; k++) {
      const s = k % this.histI.length;
      const fi = this.histI[s];
      if (fi < from || fi > to) continue;
      if (first < 0) first = s;
      last = s;
      cnt++;
    }
    if (cnt > 10) {
      const r = (this.histCur[last] - this.histCur[first]) / Math.max(1, this.histI[last] - this.histI[first]);
      this.ratio = Math.min(1.5, Math.max(0.75, r));
    }
    this.state = 'SILENT';
    this.conflictRun = 0;
    this.clearRun = 0;
    this.lostCause = null;
  }

  /**
   * Re-entry seed (§8.3): the position the band was heard at, `frames(x_engine(tCap − RT))`, from the
   * timemap; without one, the expected position (fix round 4; R2 extrapolated the last open position at
   * κ̂ or the silence ratio, which a stall just before the silence biases).
   * @param {FrontEndFrame} r
   */
  #reentryPosition(r) {
    const x = this.xEngine(r.tCap - this.rtS);
    let jp;
    if (x !== null) jp = frames(x);
    else if (this.lastOpenFrame >= 0) jp = frames(this.expectedX(r.tCap));
    else jp = this.tracker.cur + Math.round(this.#kappa() * 1);
    return Math.max(0, Math.min(this.N - 1, jp));
  }

  /**
   * @param {number} i
   * @param {number} cur
   */
  #histPush(i, cur) {
    const s = this.histN % this.histI.length;
    this.histI[s] = i;
    this.histCur[s] = cur;
    this.histN++;
  }

  /**
   * LOST (a) and (b) [GF §5.4] with the fix-round-4 drag rule: over the last stallS after the last seed the fine
   * tier advanced less than max(stallMinS, dragFrac × the expected tempo) per second. LOST clears after
   * lostClearS without a conflict, with the fine tier advancing within a beat of the expected position.
   * @param {boolean} g
   */
  #lostCheck(g) {
    const N = this.histI.length;
    const lag = Math.round(FOLLOW.stallS * FPS);
    let stalled = false;
    this.lastAdvance = NaN;
    if (this.histN > lag && this.histI[(this.histN - lag) % N] >= this.seedFrame) {
      const a = this.histCur[(this.histN - 1) % N];
      const b = this.histCur[(this.histN - lag) % N];
      this.lastAdvance = (a - b) / lag;
      stalled = a - b < Math.max(FOLLOW.stallMinS * FPS, FOLLOW.dragFrac * this.#anchorKappa() * lag);
    }
    this.lastStalled = stalled;
    const cur = Math.min(this.N - 1, this.tracker.cur);
    const refInactive = !this.ref.active[cur];
    const cond = g && (refInactive || stalled);
    if (cond) {
      this.conflictRun++;
      this.clearRun = 0;
    } else {
      this.conflictRun = 0;
      let near = true;
      if (this.state === 'LOST') {
        const xe = this.expectedX(this.lastFrame * this.hop / this.sr);
        near = Number.isFinite(this.lastAdvance) && Math.abs(cur / FPS - xe) < this.grid.beatLenAt(xe);
      }
      this.clearRun = near ? this.clearRun + 1 : 0;
    }
    if (this.state !== 'LOST' && this.conflictRun >= Math.round(FOLLOW.lostS * FPS)) {
      this.#enterLost(refInactive ? 'a' : 'b', cur);
    } else if (this.state === 'LOST' && this.clearRun >= Math.round(FOLLOW.lostClearS * FPS)) {
      this.state = this.tracker.settling ? 'SETTLE' : 'TRACK';
      this.lostCause = null;
    }
  }

  /** Coarse relocations are suppressed for 8 bars after an edge and while an improviser edge is pending. */
  #suppressed() {
    if (this.lastFrame < this.suppressUntil) return true;
    return this.edges.some((e) => e.kind === 'improv');
  }

  /**
   * Inside an `inst` section a relocation needs the dense bar of evidence (COARSE.strictRel, strictNeed). Fix
   * round 4: R2 suppressed relocations there altogether, so a wrong lock inside a long span the section
   * analysis labels `inst` (the real song's 60 s outro) could never be corrected.
   */
  #strict() {
    const si = this.grid.sectionAt(this.tracker.cur / FPS);
    return si >= 0 && this.sectionLabels[si] === 'inst';
  }

  /** @param {FrontEndFrame} r */
  #coarseTier(r) {
    const tr = this.tracker;
    const cur = tr.cur;
    const res = this.coarse.evaluate({
      state: this.state,
      cur,
      kappa: this.#kappa(),
      barFrames: this.#barFrames(cur),
      suppress: this.#suppressed(),
      strict: this.#strict(),
      framesSinceSeed: this.lastFrame + 1 - this.realSeedFrame,
      mode: /** @type {any} */ (this.config.coarse),
    });
    if (res.relocateTo !== null) {
      const to = Math.max(0, Math.min(this.N - 1, res.relocateTo));
      tr.transplant(to - cur, { settle: true, sigmaFrames: this.#sigmaFrames(to), kappa: this.#kappa(), settleS: FOLLOW.settleS });
      this.state = 'SETTLE';
      this.conflictRun = 0;
      this.clearRun = 0;
      this.lostCause = null;
      this.relocations++;
      this.seedFrame = r.frame;
      this.realSeedFrame = r.frame;
      this.lastAdvance = NaN;
      this.lastStalled = false;
      this.#anchorReset(r.tCap, to / FPS);
      this.diag.push({ kind: 'relocate', frame: r.frame, from: cur, to, rel: res.rel });
    } else if (res.suggestion) {
      this.diag.push({ kind: 'suggest', frame: r.frame, from: cur, ...res.suggestion });
    }
  }

  /**
   * Apply queued edges whose trigger has come (§8.3 "Edges").
   * @param {FrontEndFrame} r
   */
  #edges(r) {
    const tr = this.tracker;
    for (let guard = 0; guard < 16 && this.edges.length; guard++) {
      const e = this.edges[0];
      if (NAV.has(e.kind)) {
        const cutF = frames(e.cutX);
        const landF = frames(e.landX);
        const before = tr.cur;
        let mode = null;
        let delta = 0;
        if (before >= cutF) {
          mode = 'position';
          delta = landF - cutF;
        } else if (r.tCap >= (e.tBar ?? Infinity) + this.rtS + FOLLOW.failsafeBeats * this.grid.beatLenAt(e.landX)) {
          mode = 'failsafe';
          const x = this.xEngine(r.tCap - this.rtS);
          delta = x !== null ? Math.max(0, Math.min(this.N - 1, frames(x))) - before : landF - cutF;
        }
        if (!mode) break;
        tr.transplant(delta);
        this.#anchorShift(delta / FPS);
        this.edges.shift();
        this.#advanceEpoch(e, r);
        this.edgeLog.push({ id: e.id, kind: e.kind, mode, frame: r.frame, tCap: r.tCap, curBefore: before, curAfter: tr.cur, delta, cutF, landF, epoch: this.epoch });
      } else if (e.kind === 'seek') {
        if (!(r.tCap >= (e.tBar ?? Infinity) + this.rtS)) break;
        const refSec = (tr.cur * this.hop) / this.sr;
        const oldArr = this.mapA + refSec - this.mapX;
        this.edges.shift();
        this.#advanceEpoch(e, r);
        const step = this.mapA + refSec - this.mapX - oldArr;
        this.remapSec += step;
        this.edgeLog.push({ id: e.id, kind: e.kind, mode: 'remap', frame: r.frame, tCap: r.tCap, curBefore: tr.cur, curAfter: tr.cur, step, remapSec: this.remapSec, epoch: this.epoch });
      } else if (e.kind === 'end') {
        if (!(r.tCap >= (e.tBar ?? Infinity) + this.rtS)) break;
        this.edges = [];
        this.state = 'IDLE';
        this.edgeLog.push({ id: e.id, kind: e.kind, mode: 'end', frame: r.frame, tCap: r.tCap, curBefore: tr.cur, curAfter: tr.cur });
        break;
      } else {
        this.edges.shift();
      }
    }
  }

  /**
   * epoch++, switch the arrangement mapping to the edge's landing (§8.4), suppress coarse relocations for 8 bars.
   * @param {JumpEdge} e
   * @param {FrontEndFrame} r
   */
  #advanceEpoch(e, r) {
    const aCut = typeof e.aCut === 'number' && Number.isFinite(e.aCut) ? e.aCut : this.mapA + e.cutX - this.mapX;
    this.epoch++;
    this.mapA = aCut;
    this.mapX = e.landX;
    this.suppressUntil = r.frame + Math.round(FOLLOW.suppressBars * this.grid.barLenAt(e.landX) * FPS);
  }

  /**
   * Build the update for frame r.
   * @param {FrontEndFrame} r
   * @param {number} lcost
   * @returns {FollowerUpdate}
   */
  #update(r, lcost) {
    const tr = this.tracker;
    // In LOST the update reports the expected position (fix round 4), not the fine tier's stalled one.
    const refFrame = Math.max(0, Math.min(this.N - 1, this.state === 'LOST' ? frames(this.expectedX(r.tCap)) : tr.cur));
    const refSec = (refFrame * this.hop) / this.sr;
    const arrSec = this.mapA + refSec - this.mapX;
    const st = /** @type {FollowerUpdate['state']} */ (this.state);
    // Confidence [GF §5.3].
    const med = this.lMed.filled ? this.lMed.value(0.5) : NaN;
    const q = Number.isFinite(this.lEma) && med > 0 ? Math.min(1, Math.max(0, FOLLOW.confQ0 - this.lEma / med)) : 0;
    let conf = 0;
    if (st === 'SETTLE') conf = 0.5 * q;
    else if (st === 'TRACK') conf = q * Math.min(1, tr.framesSinceSeed / (FOLLOW.confRampS * FPS));
    conf = Math.min(1, Math.max(0, conf));
    // LOST (c): q < 0.2 for ≥ 2 s of TRACK frames, logged only.
    if (st === 'TRACK' && Number.isFinite(lcost)) {
      this.lowQRun = q < FOLLOW.lowQ ? this.lowQRun + 1 : 0;
      const was = this.lowQ;
      this.lowQ = this.lowQRun >= Math.round(FOLLOW.lowQS * FPS);
      if (this.lowQ && !was) this.diag.push({ kind: 'lost', cause: 'c', frame: r.frame, refFrame, logOnly: true });
    } else if (st !== 'TRACK') {
      this.lowQRun = 0;
      this.lowQ = false;
    }
    const lostCause = st === 'LOST' ? this.lostCause : st === 'TRACK' && this.lowQ ? 'c' : null;
    const kappaMeas = this.#kappaMeas(r.tCap, arrSec - this.remapSec, (st === 'TRACK' || st === 'SETTLE') && conf >= FOLLOW.kappaMinConf);
    this.lastConf = conf;
    return {
      frame: r.frame,
      tCap: r.tCap,
      refFrame,
      refSec,
      arrSec,
      epoch: this.epoch,
      remapSec: this.remapSec,
      state: st,
      lostCause,
      conf,
      kappaMeas,
      levelDb: r.levelDb,
      gateOpen: r.gate.open,
      runId: this.runId,
    };
  }

  /**
   * κ_meas: least-squares slope of (tCap, arrSec − remapSec) over TRACK/SETTLE frames with c ≥ 0.5 in
   * [tCap − 4 s, tCap − 0.5 s], given ≥ 2 s of points [GF §4.5, §8.5 item 2]; null otherwise.
   * @param {number} t
   * @param {number} y
   * @param {boolean} ok
   * @returns {number|null}
   */
  #kappaMeas(t, y, ok) {
    const R = this.kRing;
    const L = R.t.length;
    const s = R.n % L;
    R.t[s] = t;
    R.y[s] = y;
    R.ok[s] = ok ? 1 : 0;
    R.n++;
    const xs = [];
    const ys = [];
    const lo = t - FOLLOW.kappaWinS;
    const hi = t - FOLLOW.kappaLagS;
    const len = Math.min(R.n, L);
    for (let k = R.n - len; k < R.n; k++) {
      const q = k % L;
      if (!R.ok[q] || R.t[q] < lo - 1e-9 || R.t[q] > hi + 1e-9) continue;
      xs.push(R.t[q]);
      ys.push(R.y[q]);
    }
    if (xs.length < FOLLOW.kappaMinS * FPS) return null;
    const k = linregSlope(xs, ys);
    return Number.isFinite(k) ? k : null;
  }

  // ---- snapshots ---------------------------------------------------------------------------------

  /**
   * The whole run state (front end included) as structured-clonable plain data, with the follower profile's id.
   * The reference, the grid and pending/queued/logged controls are not part of it.
   * @param {number} [nextFrame0] context frame of the next sample the stream expects (for takes)
   * @returns {object}
   */
  snapshot(nextFrame0) {
    return { version: 1, sr: this.sr, nRef: this.N, D: this.ref.D, profileId: this.profile.id, nextFrame0: nextFrame0 ?? this.frontEnd.expected, state: snapshotState(this) };
  }

  /**
   * Restore a snapshot taken from a follower built on the same reference, grid and sample rate (and so the same
   * follower profile; a snapshot without a profile id was taken with the default one).
   * Queued, scheduled and logged controls are cleared (a replay re-applies them from the take's log).
   * @param {{sr: number, nRef: number, D: number, profileId?: string, state: object}} snap
   */
  restoreSnapshot(snap) {
    if (snap.sr !== this.sr || snap.nRef !== this.N || snap.D !== this.ref.D) {
      throw new RangeError(`Follower.restoreSnapshot: snapshot is for sr ${snap.sr}, nRef ${snap.nRef}, D ${snap.D}`);
    }
    const pid = snap.profileId ?? 'default';
    if (pid !== this.profile.id) throw new RangeError(`Follower.restoreSnapshot: snapshot is for follower profile ${pid}, this follower runs ${this.profile.id}`);
    // A snapshot written before the gate kept its unfloored level leaves it null (= its lp), not this front end's.
    this.frontEnd.gate.lpRaw = null;
    restoreState(this, snap.state);
    this.queue = [];
    this.scheduled = [];
    this.controlLog = [];
    this.diag = [];
    this.edgeLog = [];
  }
}

/**
 * Same numbers in the same order (null and arrays compare as values).
 * @param {ArrayLike<number>|null|undefined} a
 * @param {ArrayLike<number>|null|undefined} b
 */
function sameValues(a, b) {
  if (!a || !b) return !a && !b;
  if (a.length !== b.length) return false;
  for (let k = 0; k < a.length; k++) if (a[k] !== b[k]) return false;
  return true;
}

// ---- generic state snapshots ---------------------------------------------------------------------

/**
 * Plain-data copy of an object tree: typed arrays are copied, class instances become
 * `{$inst: name, f: fields}` (minus their class's static SNAP_SKIP fields), functions are dropped.
 * @param {any} v
 * @returns {any}
 */
export function snapshotState(v) {
  if (v === null || typeof v !== 'object') return v;
  if (ArrayBuffer.isView(v)) return /** @type {any} */ (v).slice();
  if (Array.isArray(v)) return v.map(snapshotState);
  const proto = Object.getPrototypeOf(v);
  const plain = proto === Object.prototype || proto === null;
  /** @type {string[]} */
  const skip = plain ? [] : (v.constructor?.SNAP_SKIP ?? []);
  /** @type {Record<string, any>} */
  const out = {};
  for (const [k, x] of Object.entries(v)) {
    if (skip.includes(k) || typeof x === 'function') continue;
    out[k] = snapshotState(x);
  }
  return plain ? out : { $inst: v.constructor.name, f: out };
}

/**
 * Restore a `snapshotState` tree into an existing object tree of the same shape (instances are
 * updated in place, everything else is replaced by a copy).
 * @param {any} target
 * @param {any} data
 */
export function restoreState(target, data) {
  const fields = data && data.$inst ? data.f : data;
  for (const [k, x] of Object.entries(fields)) {
    const cur = target[k];
    if (x && typeof x === 'object' && x.$inst && cur && typeof cur === 'object' && !ArrayBuffer.isView(cur)) restoreState(cur, x);
    else target[k] = plainCopy(x);
  }
}

/** @param {any} x */
function plainCopy(x) {
  if (x === null || typeof x !== 'object') return x;
  if (ArrayBuffer.isView(x)) return /** @type {any} */ (x).slice();
  if (Array.isArray(x)) return x.map(plainCopy);
  if (x.$inst) throw new TypeError(`restoreState: cannot rebuild an instance of ${x.$inst} without a target`);
  /** @type {Record<string, any>} */
  const o = {};
  for (const [k, v] of Object.entries(x)) o[k] = plainCopy(v);
  return o;
}

const SNAP_MAGIC = 0x31534653; // "SFS1"
const TYPED = { Float32Array, Float64Array, Int8Array, Uint8Array, Int16Array, Uint16Array, Int32Array, Uint32Array };

/**
 * Serialise a snapshot to bytes: u32 magic "SFS1", u32 JSON length, the JSON skeleton (padded to 8),
 * then the typed arrays' bytes (each 8-aligned). Non-finite numbers and −0 survive.
 * @param {any} data
 * @returns {ArrayBuffer}
 */
export function encodeSnapshot(data) {
  /** @type {ArrayBufferView[]} */
  const blobs = [];
  let off = 0;
  const json = JSON.stringify(data, function replacer(_k, v) {
    if (typeof v === 'number') {
      if (Number.isNaN(v)) return { $n: 'NaN' };
      if (v === Infinity) return { $n: 'Inf' };
      if (v === -Infinity) return { $n: '-Inf' };
      if (Object.is(v, -0)) return { $n: '-0' };
      return v;
    }
    if (v && typeof v === 'object' && ArrayBuffer.isView(v)) {
      const name = v.constructor.name;
      if (!(name in TYPED)) throw new TypeError(`encodeSnapshot: unsupported ${name}`);
      const o = off;
      blobs.push(v);
      off += Math.ceil(v.byteLength / 8) * 8;
      return { $ta: name, o, n: /** @type {any} */ (v).length };
    }
    return v;
  });
  const jb = new TextEncoder().encode(json);
  const head = 8 + Math.ceil(jb.length / 8) * 8;
  const buf = new ArrayBuffer(head + off);
  const dv = new DataView(buf);
  dv.setUint32(0, SNAP_MAGIC, true);
  dv.setUint32(4, jb.length, true);
  new Uint8Array(buf, 8, jb.length).set(jb);
  let at = head;
  for (const b of blobs) {
    new Uint8Array(buf, at, b.byteLength).set(new Uint8Array(b.buffer, b.byteOffset, b.byteLength));
    at += Math.ceil(b.byteLength / 8) * 8;
  }
  return buf;
}

/**
 * Inverse of `encodeSnapshot` (little-endian platforms, as every browser and Node on this Mac).
 * @param {ArrayBuffer} buf
 * @returns {any}
 */
export function decodeSnapshot(buf) {
  const dv = new DataView(buf);
  if (dv.getUint32(0, true) !== SNAP_MAGIC) throw new TypeError('decodeSnapshot: not a follower snapshot');
  const jl = dv.getUint32(4, true);
  const head = 8 + Math.ceil(jl / 8) * 8;
  const json = new TextDecoder().decode(new Uint8Array(buf, 8, jl));
  return JSON.parse(json, (_k, v) => {
    if (v && typeof v === 'object') {
      if (typeof v.$n === 'string' && Object.keys(v).length === 1) return { NaN, Inf: Infinity, '-Inf': -Infinity, '-0': -0 }[/** @type {'NaN'} */ (v.$n)];
      if (typeof v.$ta === 'string') {
        const T = /** @type {any} */ (TYPED)[v.$ta];
        return new T(buf.slice(head + v.o, head + v.o + v.n * T.BYTES_PER_ELEMENT));
      }
    }
    return v;
  });
}
