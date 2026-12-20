// The playback planner (ARCHITECTURE.md §7.4): source-time arrangement logic, pure and
// deterministic. It turns transport calls, tempo, a follow-mode rate source, jump edges and the
// section loop into TimeSegments (input = virtual source position v, output = context time t) and
// writes them into the TimeMap. The engine sends what `tick()` returns to every Signalsmith node.
//
// Invariants:
// - tC = now + L_sched. Segments with output < tC are already sent and never modified (`#put` throws).
// - Committed edges are final: new edges are planned only after the last committed one ("the open
//   stretch"), and rate changes wait until no committed edge is pending (commit … tOut).
// - Jumps enter and leave a pre-rendered clip where clip and song hold identical audio (§7.3):
//     enter at tIn  (x reaches cutX − X − J)  →  v = vXfStart − J
//     leave at tOut = tIn + (X + 2J)/rate     →  v = landX + J
//     tBar = tIn + (X + J)/rate (landX is emitted), aCut = a(tIn) + X + J
//
// Pure module: no window, document, navigator or Web Audio. Clips come from an injected, synchronous
// `clipProvider` (the engine builds them and posts them to the nodes before any segment uses them).

import { TIMING } from '../contracts/constants.js';
import { EDGE_KINDS, EDGE_REASON, NAV_EDGE_KINDS } from '../contracts/events.js';

/** @typedef {import('../contracts/types.js').JumpEdge} JumpEdge */
/** @typedef {import('../contracts/types.js').TimeSegment} TimeSegment */
/** @typedef {import('../contracts/types.js').TickCtx} TickCtx */
/** @typedef {import('../contracts/types.js').StemName} StemName */
/** @typedef {import('../contracts/grid.js').Grid} Grid */
/** @typedef {import('./timemap.js').TimeMap} TimeMap */
/** @typedef {import('./timemap.js').ClipGeometry} ClipGeometry */

/** Manual rate limits [min, max] (§7.4). */
export const RATE_LIMITS = Object.freeze([0.5, 1.5]);
/** A new segment is emitted only when the rate changes by more than this. */
export const RATE_EPS = 1e-4;
/** An edge is accepted only if its clip entry tIn ≥ tC + this (§7.3 "cue lead time"). */
export const REQUEST_MARGIN_S = 0.03;
/** J = latencyS + this; P = max(clipGuardS, J + latencyS + this) (§7.3). */
export const ENTRY_MARGIN_S = 0.02;
/** Master fade before a pause, stop or the song end (§7.2). */
export const PAUSE_FADE_S = 0.015;
/** Fade-in of the master at a new run. */
export const START_FADE_S = 0.005;
/** `bar-ahead` fires when a bar line is at most this far ahead (§7.8: 0.5–0.6 s). */
export const BAR_AHEAD_S = 0.6;
/** Rate slew after the rate source is removed (GF's S_max). */
export const SLEW_PER_S = 0.2;
/** Seek clip crossfade (§7.4). */
export const SEEK_XFADE_S = 0.03;
/** Duck policy timings (§7.3). */
export const DUCK = Object.freeze({ minRampS: 0.03, abruptRampS: 0.005, upS: 0.005, marginS: 0.01 });
/** Every reason the planner uses (equal to F1's EDGE_REASON, which also lists the four below). */
export const CANCEL_REASON = Object.freeze({
  ...EDGE_REASON,
  STOPPED: 'stopped',       // pause, stop, song load
  LOOP_OFF: 'loop-off',     // the section loop was switched off or changed
  CANCELLED: 'cancelled',   // cancelEdges() without a reason
  OUT_OF_RANGE: 'out-of-range',
});
/** Final (passed or cancelled) edges kept in `edges`. */
const EDGE_HISTORY = 64;
const EPS = 1e-6;
/** Positions closer than this (0.1 ms, a few frames) are the same cut point. */
const X_TOL = 1e-4;

/**
 * Planner constants for a stretcher latency (§7.3, §7.4).
 * @param {number} latencyS
 * @returns {{ lSched: number, J: number, P: number }}
 */
export function planConstants(latencyS) {
  const lSched = latencyS + TIMING.commitMarginS;
  const J = latencyS + ENTRY_MARGIN_S;
  const P = Math.max(TIMING.clipGuardS, J + latencyS + ENTRY_MARGIN_S);
  return { lSched, J, P };
}

/**
 * Follow-mode rate limits relative to the manual tempo κ_ref (§7.4, §8.5).
 * @param {number} kappaRef
 * @returns {[number, number]}
 */
export function followRateLimits(kappaRef) {
  const r = (/** @type {number} */ v) => Math.round(v * 1e9) / 1e9; // 1.5 × 0.6 → 0.9, not 0.8999…
  return [Math.max(RATE_LIMITS[0], r(0.75 * kappaRef)), Math.min(RATE_LIMITS[1], r(1.5 * kappaRef))];
}

/** @param {number} v @param {number} lo @param {number} hi */
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

/**
 * Snap a song position to the grid.
 * @param {Grid} grid
 * @param {number} x
 * @param {'none'|'beat'|'bar'} quantize
 */
export function snapToGrid(grid, x, quantize) {
  if (quantize === 'none') return x;
  if (quantize === 'bar') {
    const { bar, frac } = grid.barAt(x);
    if (bar < 0) return frac < 0.5 ? 0 : grid.barStart(0);
    return frac < 0.5 ? grid.barStart(bar) : grid.barEnd(bar);
  }
  const { beat, frac } = grid.beatAt(x);
  if (beat < 0) return frac < 0.5 ? 0 : grid.beatTime(0);
  return frac < 0.5 ? grid.beatTime(beat) : grid.beatTime(Math.min(beat + 1, grid.nBeats));
}

/** @param {JumpEdge} e @returns {JumpEdge} */
const snap = (e) => ({ ...e, stemPolicy: { ...e.stemPolicy } });

/**
 * @typedef {{ kind: string, cutX: number, landX: number, xfadeS: number, guardS: number, seek: boolean }} ClipRequest
 * @typedef {(req: ClipRequest) => (ClipGeometry|null)} ClipProvider  synchronous; null = budget spent
 * @typedef {(ctx: TickCtx) => ({ rate: number, seek?: { deltaS: number, quantize?: 'beat'|'bar' } | null } | null | undefined)} RateSource
 * @typedef {{ t0: number, t1: number, v0: number, a0: number, rate: number, active: boolean, kind: string, clipId?: string }} Piece
 * @typedef {{ pieces: Piece[], xStart: number, xEnd: number, tStart: number, tEnd: number }} Stretch
 * @typedef {{ stem: StemName, edgeId: string, tCut: number, downS: number, tRestore: number, upS: number, abrupt: boolean }} Duck
 * @typedef {{ t: number, toGain: number, s: number }} Fade
 * @typedef {{ status: 'ok'|'superseded'|'blocked'|'missed'|'closed'|'none', t: number, rate: number, a: number }} Location
 * @typedef {{ segments: TimeSegment[], commits: JumpEdge[], passed: JumpEdge[], cancelled: JumpEdge[],
 *             requested: JumpEdge[], clicks: { t: number, accent: boolean }[], seek: { deltaS: number, quantize: 'beat'|'bar' } | null,
 *             ducks: Duck[], fades: Fade[], barsAhead: { bar: number, tBar: number, x: number }[],
 *             transport: string|null, runStart: { runId: number, x0: number, a0: number, tStart: number } | null,
 *             rate: number|null, budget: boolean, tStop: number|null }} PlanResult
 */

/** @returns {PlanResult} */
function emptyResult() {
  return {
    segments: [], commits: [], passed: [], cancelled: [], requested: [], clicks: [], seek: null, ducks: [], fades: [],
    barsAhead: [], transport: null, runStart: null, rate: null, budget: false, tStop: null,
  };
}

export class Planner {
  /** @type {Grid} */ #grid;
  /** @type {TimeMap} */ #tm;
  #duration = 0;
  #latencyS = 0;
  #lSched = 0;
  #J = 0;
  #P = 0;
  /** @type {ClipProvider|null} */ #provider = null;
  #xfadeS = TIMING.defaultXfadeMs / 1000;
  #kappaRef = 1;
  /** @type {RateSource|null} */ #rateSource = null;
  #slewing = false;
  /** @type {'stopped'|'count-in'|'playing'|'paused'} */ #state = 'stopped';
  /** @type {{ runId: number, x0: number, a0: number, tStart: number, tPlay: number } | null} */ #run = null;
  #runSeq = 0;
  #resumeX = 0;
  /** @type {JumpEdge[]} */ #edges = [];
  #edgeSeq = 0;
  /** @type {{ fromBar: number, toBar: number, fromX: number, toX: number } | null} */ #loop = null;
  #aBarAhead = -Infinity;
  #dirtyFrom = Infinity;
  #tCFloor = -Infinity;
  #lastTickNow = NaN;

  /**
   * @param {{ grid: Grid, timeMap: TimeMap, latencyS: number, durationS?: number,
   *           settings?: { defaultXfadeMs?: number }, clipProvider?: ClipProvider, runId0?: number }} o
   */
  constructor({ grid, timeMap, latencyS, durationS, settings = {}, clipProvider = null, runId0 = 0 }) {
    if (!timeMap) throw new TypeError('Planner: timeMap required');
    this.#tm = timeMap;
    this.#runSeq = runId0;
    this.#provider = clipProvider;
    if (Number.isFinite(settings.defaultXfadeMs) && settings.defaultXfadeMs > 0) this.#xfadeS = settings.defaultXfadeMs / 1000;
    this.setLatency(latencyS);
    if (grid) this.load({ grid, durationS });
  }

  // ------------------------------------------------------------------ configuration

  /**
   * Start over with a new song (or the same song after a bank reset): stopped, x0 = 0, no edges,
   * no loop. The run counter and the time map history are kept.
   * @param {{ grid: Grid, durationS?: number }} o
   * @returns {JumpEdge[]} edges cancelled by the load
   */
  load({ grid, durationS }) {
    const cancelled = [];
    for (const e of this.#edges) if (e.status === 'requested' || e.status === 'ready' || e.status === 'committed') cancelled.push(this.#cancel(e, CANCEL_REASON.STOPPED));
    this.#grid = grid;
    this.#duration = durationS ?? grid.duration;
    if (!(this.#duration > 0)) throw new RangeError('Planner.load: durationS must be > 0');
    this.#edges = [];
    this.#loop = null;
    this.#state = 'stopped';
    this.#resumeX = 0;
    this.#run = null;
    return cancelled;
  }

  /** @param {number} latencyS stretcher latency (max over nodes, read after configure) */
  setLatency(latencyS) {
    if (!(latencyS >= 0) || !Number.isFinite(latencyS)) throw new RangeError(`Planner.setLatency: bad latency ${latencyS}`);
    if (this.#state === 'playing' || this.#state === 'count-in') throw new Error('Planner.setLatency: not while playing');
    this.#latencyS = latencyS;
    ({ lSched: this.#lSched, J: this.#J, P: this.#P } = planConstants(latencyS));
  }

  /** @param {ClipProvider|null} fn */
  setClipProvider(fn) { this.#provider = fn; }

  /** @param {number} ms default crossfade for loop edges and requests without xfadeS */
  setDefaultXfadeMs(ms) {
    if (!(ms > 0)) throw new RangeError(`Planner.setDefaultXfadeMs: bad value ${ms}`);
    this.#xfadeS = ms / 1000;
  }

  /**
   * Manual tempo κ_ref (tempoPct / 100), clamped to [0.5, 1.5]; applied at the next tick's tC.
   * @param {number} kappaRef
   */
  setTempo(kappaRef) {
    if (!Number.isFinite(kappaRef)) throw new TypeError(`Planner.setTempo: bad value ${kappaRef}`);
    this.#kappaRef = clamp(kappaRef, RATE_LIMITS[0], RATE_LIMITS[1]);
    this.#slewing = false;
  }

  /**
   * Follow-mode rate source, called synchronously every tick with a TickCtx. Removing it makes the
   * rate slew back to κ_ref at SLEW_PER_S.
   * @param {RateSource|null} fn
   */
  setRateSource(fn) {
    if (fn !== null && typeof fn !== 'function') throw new TypeError('Planner.setRateSource: function or null');
    if (!fn && this.#rateSource) this.#slewing = true;
    this.#rateSource = fn;
  }

  /**
   * Phase 1 section loop: while the playhead is inside [barStart(fromBar), barStart(toBar)), one
   * `loop` edge from the loop end back to its start is kept requested.
   * @param {{ fromBar: number, toBar: number } | null} range
   * @returns {JumpEdge[]} loop edges cancelled by the change
   */
  setLoop(range) {
    const cancelled = [];
    for (const e of this.#edges) {
      if (e.kind === 'loop' && (e.status === 'requested' || e.status === 'ready')) cancelled.push(this.#cancel(e, CANCEL_REASON.LOOP_OFF));
    }
    if (!range) {
      this.#loop = null;
      return cancelled;
    }
    const { fromBar, toBar } = range;
    if (!Number.isInteger(fromBar) || !Number.isInteger(toBar) || fromBar < 0 || toBar <= fromBar || toBar > this.#grid.nBars) {
      throw new RangeError(`Planner.setLoop: bad range ${fromBar}..${toBar}`);
    }
    this.#loop = { fromBar, toBar, fromX: this.#grid.barStart(fromBar), toX: this.#grid.barStart(toBar) };
    return cancelled;
  }

  // ------------------------------------------------------------------ getters

  get state() { return this.#state; }
  get grid() { return this.#grid; }
  get durationS() { return this.#duration; }
  get latencyS() { return this.#latencyS; }
  /** L_sched = latencyS + commitMarginS. */
  get lSched() { return this.#lSched; }
  /** Clip entry margin J. */
  get J() { return this.#J; }
  /** Clip pre/post roll P. */
  get P() { return this.#P; }
  get kappaRef() { return this.#kappaRef; }
  get hasRateSource() { return this.#rateSource !== null; }
  get loop() { return this.#loop ? { ...this.#loop } : null; }
  /** The current (or last) run. */
  get run() { return this.#run ? { ...this.#run } : null; }
  /** Song position the next `play()` starts from. */
  get resumeX() { return this.#resumeX; }
  set resumeX(x) {
    if (!Number.isFinite(x)) throw new TypeError(`Planner.resumeX: bad value ${x}`);
    this.#resumeX = clamp(x, 0, this.#duration);
  }
  /** Snapshots of the known edges (active ones and recent final ones). @returns {JumpEdge[]} */
  get edges() { return this.#edges.map(snap); }
  /** @param {string} id */
  edge(id) {
    const e = this.#edges.find((x) => x.id === id);
    return e ? snap(e) : null;
  }

  /** True while a navigation edge is requested, ready or committed and not yet passed (§7.4). */
  get navPending() {
    return this.#edges.some((e) => NAV_EDGE_KINDS.includes(e.kind)
      && (e.status === 'requested' || e.status === 'ready' || e.status === 'committed'));
  }

  /**
   * True while a committed edge has not finished at tC: rate changes are deferred until its tOut.
   * @param {number} now
   */
  clipActive(now) {
    const tC = now + this.#lSched;
    return this.#edges.some((e) => e.status === 'committed' && e.tOut !== undefined && e.tOut > tC);
  }

  /**
   * The context passed to the rate source (§2.3 TickCtx).
   * @param {number} now
   * @returns {TickCtx}
   */
  tickCtx(now) {
    const tC = now + this.#lSched;
    const run = this.#run;
    const p = this.#tm.at(run ? Math.max(tC, run.tStart) : tC);
    const runId = run?.runId;
    return {
      now,
      tS: tC,
      aPlan: (t) => this.#tm.at(t).a,
      beatLenAtA: (a) => {
        const t = runId === undefined ? null : this.#tm.tForA(a, runId);
        const x = t === null ? (run ? run.x0 : 0) : this.#tm.at(t).x;
        return this.#grid.beatLenAt(clamp(x, 0, this.#duration));
      },
      kappaRef: this.#kappaRef,
      rPrev: p.seg ? p.rate : this.#kappaRef,
      rateLimits: this.#rateSource ? followRateLimits(this.#kappaRef) : [RATE_LIMITS[0], RATE_LIMITS[1]],
      clipActive: this.clipActive(now),
      navPending: this.navPending,
    };
  }

  // ------------------------------------------------------------------ transport

  /**
   * Start a run (§7.4 step 5). `tStart` defaults to tC + count-in; the count-in clicks continue the
   * song's beat grid so the last click is one beat before the next beat at or after x0 is heard.
   * @param {{ now: number, x0?: number, tStart?: number, countInBars?: number }} o
   * @returns {PlanResult}
   */
  play({ now, x0, tStart, countInBars = 0 }) {
    if (this.#state === 'playing' || this.#state === 'count-in') throw new Error('Planner.play: already playing');
    if (!this.#grid) throw new Error('Planner.play: no song loaded');
    const res = emptyResult();
    const tC = this.#enter(now);
    const D = this.#duration;
    let x = clamp(x0 ?? this.#resumeX, 0, D);
    if (x >= D - EPS) x = 0;
    const rate = this.#kappaRef;
    this.#slewing = false;
    const grid = this.#grid;
    const meter = grid.meter;
    const nClicks = Math.max(0, Math.round(countInBars)) * meter;
    const beatS = grid.beatLenAt(x) / rate;
    const tS = tStart ?? tC + nClicks * beatS;
    if (!(tS >= tC - EPS)) throw new RangeError(`Planner.play: tStart ${tS} is before tC ${tC}`);

    if (nClicks > 0) {
      // Continue the song's beat grid: tb = when the beat at or after x0 is heard.
      const jb = grid.nextBeat(x - 1e-6);
      let tb = tS;
      let b0 = 0;
      if (jb < grid.nBeats) {
        const xb = grid.beatTime(jb);
        if (xb - x < grid.beatLenAt(x) - 1e-6) {
          tb = tS + (xb - x) / rate;
          b0 = grid.musicalPos(xb).beat;
        }
      }
      for (let k = nClicks; k >= 1; k--) {
        const bib = (((b0 - k) % meter) + meter) % meter;
        res.clicks.push({ t: tb - k * beatS, accent: bib === 0 });
      }
    }

    const runId = ++this.#runSeq;
    if (tS > tC + EPS) this.#put({ output: tC, input: x, rate, active: false, a0: x, kind: 'silent', runId });
    this.#put({ output: tS, input: x, rate, active: true, a0: x, kind: 'song', runId });
    this.#run = { runId, x0: x, a0: x, tStart: tS, tPlay: now };
    this.#aBarAhead = -Infinity;
    this.#state = res.clicks.length ? 'count-in' : 'playing';
    res.transport = this.#state;
    res.runStart = { runId, x0: x, a0: x, tStart: tS };
    res.fades.push({ t: tC - START_FADE_S, toGain: 1, s: START_FADE_S });
    res.segments = this.#takeChanges();
    res.rate = rate;
    return res;
  }

  /**
   * Pause: an inactive segment at tC after a 15 ms master fade (§7.4 step 7). Pending and
   * not-yet-landed committed edges are cancelled with reason `stopped`.
   * @param {number} now
   * @param {{ toStart?: boolean }} [o] stop: the next play starts at x = 0 and the state is `stopped`
   * @returns {PlanResult}
   */
  pause(now, { toStart = false } = {}) {
    const res = emptyResult();
    const run = this.#run;
    if (!run || (this.#state !== 'playing' && this.#state !== 'count-in')) {
      if (toStart) this.#resumeX = 0;
      if (toStart && this.#state === 'paused') {
        this.#state = 'stopped';
        res.transport = 'stopped';
      }
      return res;
    }
    const tC = this.#enter(now);
    const p = this.#tm.at(tC);
    /** @type {TimeSegment} */
    const seg = { output: tC, input: p.v, rate: p.rate || this.#kappaRef, active: false, a0: p.a, kind: 'silent', runId: run.runId };
    if (p.seg?.clipId) seg.clipId = p.seg.clipId;
    this.#put(seg);
    const x = clamp(p.x, 0, this.#duration);
    this.#resumeX = toStart || x >= this.#duration - EPS ? 0 : x;
    for (const e of this.#edges) {
      if (e.status === 'requested' || e.status === 'ready') res.cancelled.push(this.#cancel(e, CANCEL_REASON.STOPPED));
      else if (e.status === 'committed') {
        if (e.tBar !== undefined && e.tBar <= tC) {
          e.status = 'passed';
          res.passed.push(snap(e));
        } else res.cancelled.push(this.#cancel(e, CANCEL_REASON.STOPPED));
      }
    }
    this.#state = toStart ? 'stopped' : 'paused';
    res.transport = this.#state;
    res.tStop = tC;
    res.fades.push({ t: tC - PAUSE_FADE_S, toGain: 0, s: PAUSE_FADE_S });
    res.segments = this.#takeChanges();
    return res;
  }

  /** Stop = pause and return to the start. @param {number} now */
  stop(now) { return this.pause(now, { toStart: true }); }

  // ------------------------------------------------------------------ edges

  /**
   * Request a jump edge (§7.4) in bar form `{kind, cutBar, landBar, …}` or seconds form
   * `{kind, cutX, landX, …}`. Refused with `too-late` (+ earliestBar) when the clip entry would be
   * earlier than tC + 0.03 s or not on the open stretch, `superseded` when a committed edge skips
   * it, `budget` when the clip budget is spent, `stopped` when not playing.
   * Kind `end` stops at cutX with a master fade of `xfadeS` song seconds (no clip).
   * @param {import('../contracts/types.js').EdgeRequest} req
   * @param {number} now
   * @returns {{ ok: true, edge: JumpEdge } | { ok: false, reason: string, earliestBar?: number }}
   */
  requestEdge(req, now) {
    if (!this.#run || (this.#state !== 'playing' && this.#state !== 'count-in')) return { ok: false, reason: CANCEL_REASON.STOPPED };
    const n = this.#normalize(req);
    const tC = this.#enter(now);
    const run = this.#run;
    const xE = n.kind === 'end' ? n.cutX : n.cutX - n.xfadeS - this.#J;
    const loc = this.#locate(xE, tC);
    if (loc.status !== 'ok' || loc.t < tC + REQUEST_MARGIN_S) {
      const reason = loc.status === 'superseded' ? CANCEL_REASON.SUPERSEDED : CANCEL_REASON.TOO_LATE;
      return { ok: false, reason, earliestBar: this.earliestCutBar({ xfadeS: n.xfadeS }, now) };
    }
    /** @type {JumpEdge} */
    const edge = {
      id: `e${++this.#edgeSeq}`, kind: n.kind, cutX: n.cutX, landX: n.landX, xfadeS: n.xfadeS, quality: n.quality,
      stemPolicy: n.stemPolicy, status: 'ready', runId: run.runId,
    };
    if (n.kind !== 'end') {
      if (!this.#provider) throw new Error('Planner.requestEdge: no clip provider');
      const clip = this.#provider({ kind: n.kind, cutX: n.cutX, landX: n.landX, xfadeS: n.xfadeS, guardS: this.#P, seek: n.kind === 'seek' });
      if (!clip) return { ok: false, reason: CANCEL_REASON.BUDGET };
      this.#tm.registerClip(clip);
      edge.clipId = clip.id;
      edge.xfadeS = clip.xfadeS;
    }
    this.#edges.push(edge);
    return { ok: true, edge: snap(edge) };
  }

  /**
   * Cancel requested or ready edges matching `pred` (committed edges are final).
   * @param {(e: JumpEdge) => boolean} pred
   * @param {string} [reason]
   * @returns {JumpEdge[]}
   */
  cancelEdges(pred, reason = CANCEL_REASON.CANCELLED) {
    const out = [];
    for (const e of this.#edges) {
      if ((e.status === 'requested' || e.status === 'ready') && pred(snap(e))) out.push(this.#cancel(e, reason));
    }
    return out;
  }

  /**
   * The first bar line whose clip entry (for crossfade `xfadeS`) is still at least tC + 0.03 s
   * away on the open stretch; `nBars` when none is.
   * @param {{ xfadeS?: number }} [o]
   * @param {number} now
   */
  earliestCutBar({ xfadeS } = {}, now) {
    const grid = this.#grid;
    if (!grid) return 0;
    const X = xfadeS ?? this.#xfadeS;
    const tC = now + this.#lSched;
    const { stretches, open } = this.#stretches(tC);
    if (!open) return grid.nBars;
    const st = stretches[stretches.length - 1];
    const xMin = this.#stretchXAt(st, Math.max(tC + REQUEST_MARGIN_S, st.tStart));
    for (let b = grid.nextBarLine(xMin + X + this.#J - 1e-9); b <= grid.nBars; b++) {
      const loc = this.#locate(grid.barStart(b) - X - this.#J, tC);
      if (loc.status === 'ok' && loc.t >= tC + REQUEST_MARGIN_S) return b;
      if (loc.status === 'closed' || loc.status === 'none') break;
    }
    return grid.nBars;
  }

  /**
   * The first beat (or downbeat) whose seek clip entry is still reachable (§7.4 requestSeek).
   * @param {number} now
   * @param {{ quantize?: 'beat'|'bar' }} [o]
   * @returns {{ tJump: number, cutX: number } | null} tJump = when the cut point would be emitted
   */
  seekTarget(now, { quantize = 'beat' } = {}) {
    const grid = this.#grid;
    if (!grid || !this.#run) return null;
    const X = SEEK_XFADE_S;
    const tC = now + this.#lSched;
    const { stretches, open } = this.#stretches(tC);
    if (!open) return null;
    const st = stretches[stretches.length - 1];
    const xMin = this.#stretchXAt(st, Math.max(tC + REQUEST_MARGIN_S, st.tStart)) + X + this.#J - 1e-9;
    const bars = quantize === 'bar';
    let i = bars ? grid.nextBarLine(xMin) : grid.nextBeat(xMin);
    const n = bars ? grid.nBars : grid.nBeats;
    for (let k = 0; k < 64 && i < n; k++, i++) {
      const cutX = bars ? grid.barStart(i) : grid.beatTime(i);
      if (cutX >= this.#duration - this.#P) break;
      const loc = this.#locate(cutX - X - this.#J, tC);
      if (loc.status === 'ok' && loc.t >= tC + REQUEST_MARGIN_S) return { tJump: loc.t + (X + this.#J) / loc.rate, cutX };
      if (loc.status === 'closed' || loc.status === 'none') break;
    }
    return null;
  }

  /**
   * Follow-mode seek (§7.4): cut at the first reachable beat (downbeat), land `deltaS` later (not
   * snapped), 30 ms crossfade, drums ducked, uncached clip. Refused with `nav-pending` while a
   * navigation edge is pending.
   * @param {{ deltaS: number, quantize?: 'beat'|'bar' }} o
   * @param {number} now
   */
  requestSeek({ deltaS, quantize = 'beat' }, now) {
    if (!Number.isFinite(deltaS)) throw new TypeError(`Planner.requestSeek: bad deltaS ${deltaS}`);
    if (this.navPending) return { ok: false, reason: CANCEL_REASON.NAV_PENDING };
    if (!this.#run || (this.#state !== 'playing' && this.#state !== 'count-in')) return { ok: false, reason: CANCEL_REASON.STOPPED };
    const tgt = this.seekTarget(now, { quantize });
    if (!tgt) return { ok: false, reason: CANCEL_REASON.TOO_LATE };
    const landX = tgt.cutX + deltaS;
    if (landX < 0 || landX >= this.#duration - this.#P) return { ok: false, reason: CANCEL_REASON.OUT_OF_RANGE };
    return this.requestEdge({ kind: 'seek', cutX: tgt.cutX, landX, xfadeS: SEEK_XFADE_S, quality: 1, stemPolicy: { drums: 'duck' } }, now);
  }

  /**
   * User scrub (§7.8 `seek`). Stopped or paused: moves the start position. Playing: cancels pending
   * edges and requests a `seek` edge that cuts at the next reachable beat (bar, or any position for
   * `none`) and lands on x snapped to the grid.
   * @param {number} x
   * @param {{ quantize?: 'none'|'beat'|'bar' }} o
   * @param {number} now
   * @returns {{ ok: true, edge?: JumpEdge, moved?: boolean, cancelled: JumpEdge[] } | { ok: false, reason: string, cancelled: JumpEdge[] }}
   */
  seekTo(x, { quantize = 'beat' } = {}, now) {
    if (!Number.isFinite(x)) throw new TypeError(`Planner.seekTo: bad x ${x}`);
    const grid = this.#grid;
    const D = this.#duration;
    const landX = clamp(snapToGrid(grid, clamp(x, 0, D), quantize), 0, Math.max(0, D - this.#P - 0.01));
    if (!this.#run || (this.#state !== 'playing' && this.#state !== 'count-in')) {
      this.#resumeX = landX;
      return { ok: true, moved: true, cancelled: [] };
    }
    const cancelled = this.cancelEdges(() => true, CANCEL_REASON.SUPERSEDED);
    let cutX;
    if (quantize === 'none') {
      const tC = now + this.#lSched;
      const { stretches, open } = this.#stretches(tC);
      if (!open) return { ok: false, reason: CANCEL_REASON.TOO_LATE, cancelled };
      const st = stretches[stretches.length - 1];
      cutX = this.#stretchXAt(st, Math.max(tC + REQUEST_MARGIN_S + 0.005, st.tStart)) + SEEK_XFADE_S + this.#J;
    } else {
      const tgt = this.seekTarget(now, { quantize });
      if (!tgt) return { ok: false, reason: CANCEL_REASON.TOO_LATE, cancelled };
      cutX = tgt.cutX;
    }
    const r = this.requestEdge({ kind: 'seek', cutX, landX, xfadeS: SEEK_XFADE_S, quality: 1, stemPolicy: {} }, now);
    return r.ok ? { ok: true, edge: r.edge, cancelled } : { ok: false, reason: r.reason, cancelled };
  }

  // ------------------------------------------------------------------ the tick

  /**
   * One scheduler tick (§7.4 steps 1–8).
   * @param {number} now context time
   * @returns {PlanResult}
   */
  tick(now) {
    const res = emptyResult();
    const tC = this.#enter(now);
    const prevNow = this.#lastTickNow;
    this.#lastTickNow = now;

    for (const e of this.#edges) {
      if (e.status === 'committed' && e.tOut !== undefined && e.tOut <= now) {
        e.status = 'passed';
        res.passed.push(snap(e));
      }
    }
    const run = this.#run;
    if (!run || (this.#state !== 'playing' && this.#state !== 'count-in')) {
      this.#trim();
      return res;
    }
    if (this.#state === 'count-in' && now >= run.tStart) {
      this.#state = 'playing';
      res.transport = 'playing';
    }
    if (this.#edges.some((e) => e.kind === 'end' && e.runId === run.runId && e.status === 'passed')) {
      this.#state = 'stopped';
      this.#resumeX = 0;
      res.transport = 'stopped';
      this.#trim();
      return res;
    }

    // Rate (step 2).
    const ctx = this.tickCtx(now);
    let rate;
    if (this.#rateSource) {
      const cmd = this.#rateSource(ctx);
      rate = clamp(Number.isFinite(cmd?.rate) ? /** @type {number} */ (cmd?.rate) : ctx.rPrev, ctx.rateLimits[0], ctx.rateLimits[1]);
      if (cmd?.seek && Number.isFinite(cmd.seek.deltaS)) res.seek = { deltaS: cmd.seek.deltaS, quantize: cmd.seek.quantize === 'bar' ? 'bar' : 'beat' };
    } else if (this.#slewing) {
      const dt = Number.isFinite(prevNow) ? clamp(now - prevNow, 0, 0.1) : TIMING.tickMs / 1000;
      const step = SLEW_PER_S * dt;
      rate = ctx.rPrev + clamp(this.#kappaRef - ctx.rPrev, -step, step);
      if (Math.abs(rate - this.#kappaRef) <= RATE_EPS) {
        rate = this.#kappaRef;
        this.#slewing = false;
      }
    } else {
      rate = this.#kappaRef;
    }
    res.rate = rate;
    if (Math.abs(rate - ctx.rPrev) > RATE_EPS && !ctx.clipActive) {
      if (tC < run.tStart) {
        this.#put({ output: run.tStart, input: run.x0, rate, active: true, a0: run.a0, kind: 'song', runId: run.runId });
      } else {
        const p = this.#tm.at(tC);
        if (p.active && p.seg?.kind === 'song' && p.runId === run.runId) {
          this.#put({ output: tC, input: p.v, rate, active: true, a0: p.a, kind: 'song', runId: run.runId });
        }
      }
    }

    this.#loopTick(now, res);
    this.#commitTick(now, tC, res);
    this.#barAheadTick(now, tC, res);
    res.segments = this.#takeChanges();
    this.#trim();
    return res;
  }

  // ------------------------------------------------------------------ internals

  /** Start an operation at `now`: returns tC and raises the immutability floor. @param {number} now */
  #enter(now) {
    if (!Number.isFinite(now)) throw new TypeError(`Planner: bad time ${now}`);
    const tC = now + this.#lSched;
    if (tC > this.#tCFloor) this.#tCFloor = tC;
    return tC;
  }

  /** @param {TimeSegment} seg */
  #put(seg) {
    if (seg.output < this.#tCFloor - 1e-9) {
      throw new Error(`Planner: segment at ${seg.output} is before tC ${this.#tCFloor} (already sent)`);
    }
    this.#tm.put(seg);
    if (seg.output < this.#dirtyFrom) this.#dirtyFrom = seg.output;
  }

  /** Segments to (re-)send: every segment from the first changed one onward. */
  #takeChanges() {
    if (this.#dirtyFrom === Infinity) return [];
    const segs = this.#tm.segmentsFrom(this.#dirtyFrom).map((s) => ({ ...s }));
    this.#dirtyFrom = Infinity;
    return segs;
  }

  /** @param {JumpEdge} e @param {string} reason */
  #cancel(e, reason) {
    e.status = 'cancelled';
    e.reason = reason;
    return snap(e);
  }

  #trim() {
    let final = 0;
    for (let i = this.#edges.length - 1; i >= 0; i--) {
      const s = this.#edges[i].status;
      if (s === 'passed' || s === 'cancelled') {
        if (++final > EDGE_HISTORY) this.#edges.splice(i, 1);
      }
    }
  }

  /**
   * @param {import('../contracts/types.js').EdgeRequest} req
   * @returns {{ kind: string, cutX: number, landX: number, xfadeS: number, quality: number, stemPolicy: object }}
   */
  #normalize(req) {
    if (!req || typeof req !== 'object') throw new TypeError('requestEdge: request object required');
    const { kind } = req;
    if (!EDGE_KINDS.includes(kind)) throw new TypeError(`requestEdge: unknown kind ${kind}`);
    const grid = this.#grid;
    let { cutX, landX } = req;
    if (req.cutBar !== undefined) {
      cutX = grid.barStart(req.cutBar);
      landX = kind === 'end' ? cutX : grid.barStart(/** @type {number} */ (req.landBar));
    }
    if (kind === 'end' && landX === undefined) landX = cutX;
    if (!Number.isFinite(cutX) || !Number.isFinite(landX)) throw new TypeError('requestEdge: cutBar/landBar or cutX/landX required');
    const D = this.#duration;
    const xfadeS = req.xfadeS ?? (kind === 'end' ? 0 : this.#xfadeS);
    if (!Number.isFinite(xfadeS) || xfadeS < 0 || xfadeS > 4 || (kind !== 'end' && xfadeS <= 0)) throw new RangeError(`requestEdge: bad xfadeS ${xfadeS}`);
    if (cutX <= 0 || cutX > D + EPS) throw new RangeError(`requestEdge: cutX ${cutX} outside (0, ${D}]`);
    if (kind !== 'end' && (landX < 0 || landX >= D)) throw new RangeError(`requestEdge: landX ${landX} outside [0, ${D})`);
    const quality = req.quality ?? 1;
    if (typeof quality !== 'number' || Number.isNaN(quality) || quality < 0) throw new RangeError(`requestEdge: bad quality ${quality}`);
    const stemPolicy = { ...(req.stemPolicy ?? {}) };
    return { kind, cutX: /** @type {number} */ (cutX), landX: /** @type {number} */ (landX), xfadeS, quality, stemPolicy };
  }

  /**
   * The current run's planned path from tFrom, as song stretches separated by clip pieces.
   * Leading inactive pieces (count-in) are skipped; an inactive piece after audio ends the path.
   * @param {number} tFrom
   * @returns {{ stretches: Stretch[], open: boolean }}
   */
  #stretches(tFrom) {
    const run = this.#run;
    if (!run) return { stretches: [], open: false };
    const segs = this.#tm.segmentsSince(tFrom);
    /** @type {Stretch[]} */
    const stretches = [];
    /** @type {Stretch|null} */
    let cur = null;
    let started = false;
    let ended = false;
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      if (s.runId !== run.runId) continue;
      const end = i + 1 < segs.length ? segs[i + 1].output : Infinity;
      const t0 = Math.max(s.output, tFrom);
      if (!(end > t0)) continue;
      if (!s.active) {
        if (started) {
          ended = true;
          break;
        }
        continue;
      }
      started = true;
      if (s.kind === 'clip') {
        if (cur) stretches.push(cur);
        cur = null;
        continue;
      }
      const dt = t0 - s.output;
      /** @type {Piece} */
      const p = { t0, t1: end, v0: s.input + dt * s.rate, a0: s.a0 + dt * s.rate, rate: s.rate, active: true, kind: s.kind };
      if (!cur) cur = { pieces: [], xStart: p.v0, xEnd: Infinity, tStart: t0, tEnd: Infinity };
      cur.pieces.push(p);
    }
    if (cur) stretches.push(cur);
    for (const st of stretches) {
      const last = st.pieces[st.pieces.length - 1];
      st.tEnd = last.t1;
      st.xEnd = last.t1 === Infinity ? Infinity : last.v0 + (last.t1 - last.t0) * last.rate;
    }
    const open = !ended && stretches.length > 0 && stretches[stretches.length - 1].tEnd === Infinity;
    return { stretches, open };
  }

  /** @param {Stretch} st @param {number} t */
  #stretchXAt(st, t) {
    for (const p of st.pieces) if (t < p.t1) return p.v0 + Math.max(0, t - p.t0) * p.rate;
    return st.xEnd;
  }

  /**
   * Where song position xE is reached on the planned path from tC.
   *  - ok: on the open (last) stretch at time t with rate and arrangement position a
   *  - superseded: a committed edge jumps over it (no later stretch reaches it)
   *  - blocked: reached before a committed edge (that edge cannot be moved)
   *  - missed: behind the playhead on the open stretch
   *  - closed: the path ends (pause, song end) before an open stretch
   *  - none: no audio planned
   * @param {number} xE
   * @param {number} tC
   * @returns {Location}
   */
  #locate(xE, tC) {
    const fail = (/** @type {any} */ status) => ({ status, t: NaN, rate: NaN, a: NaN });
    const { stretches, open } = this.#stretches(tC);
    if (!stretches.length) return fail('none');
    const k = stretches.length - 1;
    for (let j = 0; j < stretches.length; j++) {
      const st = stretches[j];
      if (open && j === k) break;
      const lastClosed = !open && j === k;
      if (xE < st.xStart - EPS) continue;
      // The committed edge ending this stretch cuts right there: that occurrence is taken, a later
      // stretch may reach the position again (the next pass of a loop or vamp).
      if (!lastClosed && Math.abs(xE - st.xEnd) <= X_TOL) continue;
      // Past this stretch's end: skipped only if no later stretch reaches it. A backward jump (loop, vamp,
      // again) replays the song up to and past its cut; a forward jump may land before it.
      // PATCH(N2): before, any position past a closed stretch's end was "superseded" (§9.1 vamp coexistence).
      if (xE > st.xEnd && !lastClosed && stretches.slice(j + 1).some((s) => xE >= s.xStart - EPS && xE <= s.xEnd + X_TOL)) continue;
      if (xE > st.xEnd) return fail(lastClosed ? 'closed' : 'superseded');
      return fail('blocked');
    }
    if (!open) return fail('closed');
    const st = stretches[k];
    for (const p of st.pieces) {
      const xEnd = p.t1 === Infinity ? Infinity : p.v0 + (p.t1 - p.t0) * p.rate;
      if (xE >= p.v0 - 1e-9 && xE < xEnd) {
        const t = p.t0 + Math.max(0, xE - p.v0) / p.rate;
        return { status: 'ok', t, rate: p.rate, a: p.a0 + (t - p.t0) * p.rate };
      }
    }
    return fail('missed');
  }

  /** @param {number} now @param {PlanResult} res */
  #loopTick(now, res) {
    const L = this.#loop;
    const run = this.#run;
    if (!L || !run) return;
    if (this.#edges.some((e) => e.kind === 'loop' && e.runId === run.runId && (e.status === 'requested' || e.status === 'ready'))) return;
    const tC = now + this.#lSched;
    const { stretches, open } = this.#stretches(tC);
    if (!open) return;
    const x = stretches[stretches.length - 1].xStart;
    if (x < L.fromX - EPS || x >= L.toX - EPS) return;
    const r = this.requestEdge({ kind: 'loop', cutX: L.toX, landX: L.fromX, xfadeS: this.#xfadeS, quality: 1, stemPolicy: {} }, now);
    if (r.ok) res.requested.push(r.edge);
    else if (r.reason === CANCEL_REASON.BUDGET) res.budget = true;
  }

  /** @param {number} now @param {number} tC @param {PlanResult} res */
  #commitTick(now, tC, res) {
    const run = /** @type {NonNullable<typeof this.run>} */ (this.#run);
    const horizon = now + TIMING.horizonS;
    for (let guard = 0; guard < 64; guard++) {
      /** @type {{ e: JumpEdge, loc: Location } | null} */
      let best = null;
      for (const e of this.#edges) {
        if (e.status !== 'ready' || e.runId !== run.runId) continue;
        let xE;
        if (e.kind === 'end') xE = e.cutX;
        else {
          const clip = this.#tm.clip(/** @type {string} */ (e.clipId));
          if (!clip) {
            res.cancelled.push(this.#cancel(e, CANCEL_REASON.CANCELLED));
            continue;
          }
          xE = clip.cutX - clip.xfadeS - this.#J;
        }
        const loc = this.#locate(xE, tC);
        if (loc.status !== 'ok') {
          res.cancelled.push(this.#cancel(e, loc.status === 'superseded' ? CANCEL_REASON.SUPERSEDED : CANCEL_REASON.TOO_LATE));
          continue;
        }
        if (!best || loc.t < best.loc.t) best = { e, loc };
      }
      // The natural end of the song (§7.4 step 6).
      let natural = null;
      if (!this.#edges.some((e) => e.kind === 'end' && e.runId === run.runId && (e.status === 'committed' || e.status === 'passed'))) {
        const { stretches, open } = this.#stretches(tC);
        if (open) {
          const st = stretches[stretches.length - 1];
          if (st.xStart >= this.#duration - EPS) {
            natural = { status: 'ok', t: st.tStart, rate: st.pieces[0].rate, a: st.pieces[0].a0 };
          } else {
            const loc = this.#locate(this.#duration, tC);
            if (loc.status === 'ok') natural = loc;
          }
        }
      }
      if (natural && (!best || natural.t < best.loc.t)) {
        if (natural.t > horizon) return;
        this.#commitEnd(null, natural, res);
        continue;
      }
      if (!best || best.loc.t > horizon) return;
      if (best.e.kind === 'end') this.#commitEnd(best.e, best.loc, res);
      else this.#commitEdge(best.e, best.loc, tC, res);
    }
  }

  /**
   * @param {JumpEdge} e
   * @param {{ t: number, rate: number, a: number }} loc
   * @param {number} tC
   * @param {PlanResult} res
   */
  #commitEdge(e, loc, tC, res) {
    const run = /** @type {NonNullable<typeof this.run>} */ (this.#run);
    const clip = /** @type {ClipGeometry} */ (this.#tm.clip(/** @type {string} */ (e.clipId)));
    const r = loc.rate;
    const X = clip.xfadeS;
    const J = this.#J;
    const tIn = loc.t;
    const tBar = tIn + (X + J) / r;
    const tOut = tIn + (X + 2 * J) / r;
    this.#put({ output: tIn, input: clip.vXfStart - J, rate: r, active: true, a0: loc.a, kind: 'clip', clipId: clip.id, runId: run.runId });
    this.#put({ output: tOut, input: clip.landX + J, rate: r, active: true, a0: loc.a + X + 2 * J, kind: 'song', runId: run.runId });
    e.status = 'committed';
    e.tIn = tIn;
    e.tOut = tOut;
    e.tBar = tBar;
    e.aCut = loc.a + X + J;
    res.commits.push(snap(e));

    // Duck policy (§7.3): ramp down over min(1 beat, tIn − tC − 0.01 s) ending at the crossfade
    // start, stay down through it, ramp up over 5 ms at the next downbeat at or after landX.
    const ducked = /** @type {StemName[]} */ (Object.keys(e.stemPolicy).filter((s) => e.stemPolicy[s] === 'duck'));
    if (ducked.length) {
      const grid = this.#grid;
      const tCut = tIn + J / r;
      const lead = tIn - tC - DUCK.marginS;
      const beatS = grid.beatLenAt(clamp(clip.cutX, 0, this.#duration)) / r;
      let downS = Math.min(beatS, lead);
      const abrupt = downS < DUCK.minRampS;
      if (abrupt) downS = DUCK.abruptRampS;
      const b = grid.nextBarLine(clip.landX - 1e-6);
      const xb = b >= grid.nBars ? this.#duration : grid.barStart(b);
      const tRestore = tBar + Math.max(0, xb - clip.landX) / r;
      for (const stem of ducked) res.ducks.push({ stem, edgeId: e.id, tCut, downS, tRestore, upS: DUCK.upS, abrupt });
    }
  }

  /**
   * Commit an `end` edge (requested, or the natural song end when `e` is null): an inactive segment
   * at tOut with a master fade before it.
   * @param {JumpEdge|null} e
   * @param {{ t: number, rate: number, a: number }} loc
   * @param {PlanResult} res
   */
  #commitEnd(e, loc, res) {
    const run = /** @type {NonNullable<typeof this.run>} */ (this.#run);
    const r = loc.rate;
    const tIn = loc.t;
    const natural = e === null;
    const fadeSongS = natural ? 0 : e.xfadeS;
    const tOut = tIn + fadeSongS / r;
    const p = this.#tm.at(tOut);
    this.#put({ output: tOut, input: p.v, rate: r, active: false, a0: p.a, kind: 'silent', runId: run.runId });
    /** @type {JumpEdge} */
    const edge = e ?? {
      id: `e${++this.#edgeSeq}`, kind: 'end', cutX: this.#duration, landX: this.#duration, xfadeS: 0, quality: 1,
      stemPolicy: {}, status: 'ready', runId: run.runId,
    };
    if (natural) this.#edges.push(edge);
    edge.status = 'committed';
    edge.tIn = tIn;
    edge.tBar = tIn;
    edge.tOut = tOut;
    edge.aCut = loc.a;
    res.commits.push(snap(edge));
    const fadeS = Math.max(PAUSE_FADE_S, tOut - tIn);
    res.fades.push({ t: tOut - fadeS, toGain: 0, s: fadeS });
  }

  /** @param {number} now @param {number} tC @param {PlanResult} res */
  #barAheadTick(now, tC, res) {
    const run = /** @type {NonNullable<typeof this.run>} */ (this.#run);
    const grid = this.#grid;
    const hi = now + BAR_AHEAD_S;
    for (const s of this.#tm.toXSegments(now, hi, { runId: run.runId })) {
      if (!s.active) continue;
      const xHi = s.x0 + (s.t1 - s.t0) * s.rate;
      for (let b = grid.nextBarLine(s.x0 - 1e-9); b < grid.nBars; b++) {
        const xb = grid.barStart(b);
        if (xb >= xHi) break;
        const t = s.t0 + (xb - s.x0) / s.rate;
        const a = s.a0 + (t - s.t0) * s.rate;
        if (a <= this.#aBarAhead + 1e-9) continue;
        if (t > hi) break;
        this.#aBarAhead = a;
        if (t >= tC) res.barsAhead.push({ bar: b, tBar: t, x: xb });
      }
    }
  }
}
