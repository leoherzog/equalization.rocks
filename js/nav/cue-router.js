// CueRouter: navigation cues → engine jump edges (ARCHITECTURE.md §2.13, §9.1–9.2, §7.3–7.4).
//
// Handles only `again`, `next`, `previous`, `vamp` and `out`; the transport cues (`start-stop`, `count-in`,
// `tap-tempo`) belong to S8's SongSession and are ignored here (§9.1).
//
// Where a cue cuts and lands:
// - The press position is the song position the player heard when pressing: `CueEvent.time`
//   (performance.now() base) → `engine.contextTimeAt()` [IN §10] → `engine.xAtT()` through the TimeMap. While
//   a committed (final) navigation edge has not been heard yet, the cue applies after its landing.
// - "Next bar line" is the engine's reachable one, `engine.earliestCutBar({xfadeS})`, for the crossfade the
//   edge will use (§9.2 tiers from `BarGraph.xfadeFor`; the plan is re-checked when a poorer seam needs a
//   longer crossfade).
// - Late-cue policy (`again`, `next`, `out`): the intended bar line is the first one after the press (or the
//   section end for `again`, the phrase boundary in phrase mode). When it is no longer reachable and the
//   press came less than one beat before it, the edge cuts at the next reachable bar line and lands
//   (cut − intended) bars into the target, where a player who changed on time already is. An earlier press
//   that cannot be served (a delayed cue) moves to the reachable bar line and lands on the target start;
//   an engine refusal `too-late` re-plans at the `earliestBar` it reports.
// - A new navigation cue cancels the earlier queued (uncommitted) navigation edges and announces each one
//   ("Next was replaced by Again"); `vamp` coexists with them only when its loop ends before their cut: such
//   an edge stays queued in the engine while the vamp loops and fires after the release (the planner keeps a
//   ready edge that a backward committed jump replays). An edge the planner cancels `superseded` (another
//   owner's committed jump skips it) is announced as replaced by that jump.
// - `again`: extra taps queue more passes (at most AGAIN_MAX), each requested when the previous one commits.
//   `vamp`: hold-start/hold-end, or a tap that toggles; the loop edge is re-requested every pass; when it
//   ends, the current pass finishes and playback continues.
//
// State for the UI goes out as a 'change' event with `snapshot()` = `store.cues`
// `{pending: [{cue, edgeId, label, atBar, section, landBar, status}], vamping, status}` (atBar = the cut bar line,
// section = the target section index, status text for `#cue-status`). Announcements go through `announce`;
// `EV.CUE_QUEUED`/`EV.CUE_REJECTED` go on the bus when one is given.
//
// Pure module except `install()`: no window, document, navigator or Web Audio at import time.

import { DEFAULT_SETTINGS } from '../contracts/constants.js';
import { ENGINE_EV, EV, NAV_CUES, NAV_EDGE_KINDS, emit, on } from '../contracts/events.js';
import { BarGraph, XFADE_S, xfadeFor } from './bar-graph.js';

/** @typedef {import('../contracts/types.js').JumpEdge} JumpEdge */
/** @typedef {import('../contracts/types.js').CueEvent} CueEvent */
/** @typedef {import('../contracts/types.js').AppContext} AppContext */
/** @typedef {import('./bar-graph.js').StemPolicy} StemPolicy */
/**
 * @typedef {{ kind: 'edge', cue: string, cutBar: number, landBar: number, q: number, xfadeS: number,
 *             stemPolicy: StemPolicy, tier: string, from: number, to: number, intended: number, late: number }} EdgePlan
 *   late = bars landed into the target by the late-cue policy (0 = on the target start)
 * @typedef {{ kind: 'end', cue: 'out', cutBar: number, xfadeS: number, from: number }} EndPlan  `out` inside the outro
 * @typedef {{ kind: 'already', cue: string, cutBar: number, from: number, to: number }} AlreadyPlan  cutBar = the boundary the song reaches anyway
 * @typedef {{ kind: 'none', cue: string, reason: 'last-section'|'song-end', from: number }} NonePlan
 * @typedef {EdgePlan|EndPlan|AlreadyPlan|NonePlan} Plan
 * @typedef {{ id: string, cue: string, kind: string, cutBar: number, landBar: number, section: number, label: string,
 *             status: 'ready'|'committed', edge: JumpEdge, replaced?: boolean }} Item
 * @typedef {{ cue: string, edgeId: string, label: string, atBar: number, section: number, landBar: number,
 *             status: 'requested'|'ready'|'committed' }} PendingEntry
 * @typedef {{ pending: PendingEntry[], vamping: boolean, status: string }} CuesSnapshot
 */

/** Most passes `again` can queue (§9.1). */
export const AGAIN_MAX = 4;
/** A cue whose heard time is older than this is mapped to the current position instead. */
export const PRESS_MAX_AGE_S = 2;
/** Re-plans after an engine `too-late` refusal. */
export const REQUEST_RETRIES = 2;
/** Beats of master fade for `out` inside the outro ("end now", §9.1). */
export const END_FADE_BEATS = 2;
/** A message in `#cue-status` (a refusal, "Already going to …", "Vamp off") is cleared after this long. */
export const NOTE_MS = 5000;
/** Display names of the navigation cues. */
export const CUE_NAMES = Object.freeze({ again: 'Again', next: 'Next', previous: 'Previous', vamp: 'Vamp', out: 'Out' });
/** Names of the other edge kinds, for "Next was replaced by …" when another owner's jump skips a cue. */
const EDGE_NAMES = Object.freeze({ loop: 'the section loop', improv: 'an improvised jump', seek: 'a seek', end: 'the ending' });

/** @param {number} v @param {number} lo @param {number} hi */
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
/** @param {string} cue */
const nameOf = (cue) => /** @type {Record<string, string>} */ (CUE_NAMES)[cue] ?? cue;
/** @param {JumpEdge} e */
const edgeName = (e) => /** @type {Record<string, string>} */ (CUE_NAMES)[e.kind] ?? /** @type {Record<string, string>} */ (EDGE_NAMES)[e.kind] ?? 'another jump';

/**
 * @param {any} settings a Settings service (`get(key)`), a plain values object, or undefined
 * @param {string} key
 */
function settingOf(settings, key) {
  if (settings && typeof settings.get === 'function') {
    const v = settings.get(key);
    if (v !== undefined) return v;
  } else if (settings && key in settings) return settings[key];
  return /** @type {any} */ (DEFAULT_SETTINGS)[key];
}

/**
 * Plan an `again`, `next`, `previous` or `out` cue (pure).
 * @param {'again'|'next'|'previous'|'out'} cue
 * @param {{ graph: BarGraph, x: number, lateOk?: boolean, quantize?: 'bar'|'phrase',
 *           earliestCutBar: (xfadeS: number) => number }} o
 *   x = the heard song position of the press; lateOk = the late-cue policy may apply; earliestCutBar = the
 *   first reachable bar line for a crossfade (the engine's)
 * @returns {Plan}
 */
export function planNav(cue, { graph, x, lateOk = true, quantize = 'bar', earliestCutBar }) {
  const grid = graph.grid;
  const nBars = grid.nBars;
  const xp = clamp(Number.isFinite(x) ? x : 0, 0, grid.duration);
  const line = grid.nextBarLine(xp);
  const pressBar = Math.max(0, grid.barAt(xp).bar);
  const beatS = grid.beatLenAt(xp);
  /** The press came less than one beat before bar line I (§9.1 late-cue policy). @param {number} I */
  const late = (I) => lateOk && I <= nBars && grid.barStart(I) - xp < beatS;
  const from = graph.sectionOfBar(pressBar);
  /** @returns {EdgePlan|NonePlan} */
  const edge = (/** @type {number} */ cutBar, /** @type {number} */ landBar, /** @type {number} */ to, /** @type {number} */ intended) => {
    if (cutBar > nBars || landBar >= nBars || landBar < 0 || cutBar < 1) return { kind: 'none', cue, reason: 'song-end', from };
    const q = graph.quality(cutBar, landBar);
    const xf = xfadeFor(q);
    return {
      kind: 'edge', cue, cutBar, landBar, q, xfadeS: xf.xfadeS, stemPolicy: xf.stemPolicy, tier: xf.tier, from, to, intended,
      late: Math.max(0, cutBar - intended),
    };
  };

  /** The plan when bar line `e` is the first reachable one. @param {number} e @returns {Plan} */
  const at = (e) => {
    switch (cue) {
      case 'again': {
        const t = graph.againTarget(pressBar);
        const I = t.cutBar;
        if (I >= e) return edge(I, t.landBar, t.to, I);
        // Late: land as far into the section as the cut is past its end. Otherwise the section end is
        // already committed: jump at the next bar line back to the start of the section that just ended.
        const p = edge(e, t.landBar + (late(I) ? e - I : 0), t.to, I);
        if (p.kind === 'edge' && !late(I)) p.late = 0;
        return p;
      }
      case 'next': {
        const t = graph.nextTarget(line, quantize);
        if (!t) return { kind: 'none', cue, reason: 'last-section', from };
        const S = graph.section(t.from);
        const already = { kind: /** @type {'already'} */ ('already'), cue, cutBar: S.endBar, from: t.from, to: t.to };
        if ('already' in t) return already;
        const I = t.cutBar;
        if (I >= e) return edge(I, t.landBar, t.to, I);
        if (late(I)) return edge(e, t.landBar + (e - I), t.to, I);
        if (e >= S.endBar) return already;
        const cut = quantize === 'phrase' ? graph.phraseLineAtOrAfter(e) : e;
        if (cut >= S.endBar) return already;
        return edge(cut, t.landBar, t.to, cut);
      }
      case 'out': {
        const t = graph.outTarget(line, quantize);
        if ('end' in t) {
          if (e >= nBars) return { kind: 'none', cue, reason: 'song-end', from };
          const fade = END_FADE_BEATS * grid.beatLenAt(grid.barStart(e));
          return { kind: 'end', cue: 'out', cutBar: e, xfadeS: clamp(fade, 0.05, 4), from: t.from };
        }
        const already = { kind: /** @type {'already'} */ ('already'), cue, cutBar: t.cutBar, from: t.from, to: t.to };
        if ('already' in t) return already;
        const I = t.cutBar;
        const o = t.landBar;
        already.cutBar = o;
        if (I >= e) return edge(I, o, t.to, I);
        if (late(I)) return edge(e, o + (e - I), t.to, I);
        if (e >= o) return already;
        const cut = quantize === 'phrase' ? graph.phraseLineAtOrAfter(e) : e;
        if (cut >= o) return already;
        return edge(cut, o, t.to, cut);
      }
      case 'previous': {
        if (e >= nBars) return { kind: 'none', cue, reason: 'song-end', from };
        const t = graph.previousTarget(e);
        return edge(e, t.landBar, t.to, e);
      }
      default:
        throw new TypeError(`planNav: not a navigation cue: ${cue}`);
    }
  };

  // The reachable bar line depends on the crossfade, which depends on the seam: start with the shortest and
  // re-plan while the chosen seam needs a longer one (at most three tiers).
  let X = XFADE_S.seamless;
  /** @type {Plan} */
  let plan = at(earliestCutBar(X));
  for (let i = 0; i < 3 && plan.kind === 'edge' && plan.xfadeS > X + 1e-9; i++) {
    X = plan.xfadeS;
    plan = at(earliestCutBar(X));
  }
  return plan;
}

/**
 * Plan a vamp (pure): the bar group of `n` bars around the press, aligned to its section start; when its end
 * is no longer reachable, the next group (vamp has no late variant, §9.1).
 * @param {{ graph: BarGraph, x: number, n: number, earliestCutBar: (xfadeS: number) => number }} o
 * @returns {EdgePlan|NonePlan}
 */
export function planVamp({ graph, x, n, earliestCutBar }) {
  const grid = graph.grid;
  const nBars = grid.nBars;
  const xp = clamp(Number.isFinite(x) ? x : 0, 0, grid.duration);
  const bar = Math.max(0, grid.barAt(xp).bar);
  const from = graph.sectionOfBar(bar);
  /** @param {number} e @returns {EdgePlan|NonePlan} */
  const at = (e) => {
    let t = graph.vampRange(bar, n);
    while (t.cutBar < e) {
      if (t.cutBar >= nBars) return { kind: 'none', cue: 'vamp', reason: 'song-end', from };
      t = graph.vampRange(t.cutBar, n);
    }
    const xf = xfadeFor(t.q);
    return {
      kind: 'edge', cue: 'vamp', cutBar: t.cutBar, landBar: t.landBar, q: t.q, xfadeS: xf.xfadeS, stemPolicy: xf.stemPolicy,
      tier: xf.tier, from: t.from, to: t.to, intended: t.cutBar, late: 0,
    };
  };
  let X = XFADE_S.seamless;
  let plan = at(earliestCutBar(X));
  for (let i = 0; i < 3 && plan.kind === 'edge' && plan.xfadeS > X + 1e-9; i++) {
    X = plan.xfadeS;
    plan = at(earliestCutBar(X));
  }
  return plan;
}

export class CueRouter extends EventTarget {
  /** @type {any} */ #session;
  /** @type {BarGraph|null} */ #graph;
  /** @type {any} */ #settings;
  /** @type {(msg: string) => void} */ #announce;
  /** @type {EventTarget|null} */ #bus;
  /** @type {any} */ #engine = null;
  /** @type {(() => void)|null} */ #unwire = null;
  /** router edges that are ready or committed, by id @type {Map<string, Item>} */ #items = new Map();
  /** recent engine edge events, for edges whose request is still resolving @type {Map<string, { type: string, edge: JumpEdge }>} */
  #seen = new Map();
  /** committed navigation edges of any owner that have not passed @type {Map<string, JumpEdge>} */ #committed = new Map();
  /** the last few committed edges of any kind (what superseded a cue) @type {JumpEdge[]} */ #recent = [];
  /** @type {null | { on: boolean, n: number, cutBar: number, landBar: number, section: number, q: number, xfadeS: number,
   *                  stemPolicy: StemPolicy, id: string|null }} */ #vamp = null;
  /**
   * Queued passes of `again`: `left` = jumps not committed yet, `inFlight` = committed and not passed,
   * `readyId` = the requested pass, `ids` = every edge of these repeats.
   * @type {null | { section: number, cutBar: number, landBar: number, label: string, left: number, inFlight: number,
   *                 readyId: string|null, ids: Set<string> }}
   */
  #again = null;
  /** @type {PendingEntry|null} a request in flight */ #provisional = null;
  #note = '';
  /** @type {any} */ #noteTimer = null;
  /** @type {{ setTimeout: (fn: () => void, ms: number) => any, clearTimeout: (id: any) => void } | null} */ #timers;
  #gen = 0;
  /** @type {Promise<unknown>} */ #queue = Promise.resolve();

  /**
   * @param {{ session?: any, graph?: BarGraph|null, settings?: any, announce?: (msg: string) => void, bus?: EventTarget|null,
   *           timers?: { setTimeout: (fn: () => void, ms: number) => any, clearTimeout: (id: any) => void } | null }} o
   *   session: `{engine, grid, analysis, loaded}` (S8's SongSession); graph: built from the session's analysis
   *   when null or stale; settings: `vampBars`, `nextQuantize`; timers: for clearing messages (default: globalThis)
   */
  constructor({ session = null, graph = null, settings = null, announce = () => {}, bus = null, timers } = {}) {
    super();
    this.#timers = timers === undefined ? globalThis : timers;
    this.#session = session;
    this.#graph = graph;
    this.#settings = settings;
    this.#announce = announce;
    this.#bus = bus;
  }

  /** The current jump graph (null without a loaded song). */
  get graph() { return this.#graphFor(); }
  /** True while a vamp is on (held or toggled). */
  get vamping() { return Boolean(this.#vamp?.on); }
  /** The text for `#cue-status`. */
  get status() { return this.#statusText(); }
  /** Resolves once every cue handled so far (and every pass request) is done. */
  idle() { return this.#queue.then(() => {}, () => {}); }

  /** `store.cues`. @returns {CuesSnapshot} */
  snapshot() {
    /** @type {PendingEntry[]} */
    const pending = [...this.#items.values()]
      .filter((it) => !(it.cue === 'vamp' && it.status === 'ready' && !this.#vamp?.on))
      .map((it) => ({ cue: it.cue, edgeId: it.id, label: it.label, atBar: it.cutBar, section: it.section, landBar: it.landBar, status: it.status }));
    if (this.#provisional) pending.push({ ...this.#provisional });
    pending.sort((a, b) => a.atBar - b.atBar);
    return { pending, vamping: this.vamping, status: this.#statusText() };
  }

  // ------------------------------------------------------------------ wiring

  /**
   * Follow an engine's edge and transport events (S6 `PlaybackEngine`, §7.8). Idempotent.
   * @param {EventTarget|null} engine
   */
  attachEngine(engine) {
    if (engine === this.#engine) return;
    this.#unwire?.();
    this.#unwire = null;
    this.#engine = engine;
    if (!engine) return;
    /** @type {[string, (e: Event) => void][]} */
    const handlers = [
      [ENGINE_EV.EDGE_COMMITTED, (e) => this.#onEdge('committed', /** @type {CustomEvent} */ (e).detail?.edge)],
      [ENGINE_EV.EDGE_PASSED, (e) => this.#onEdge('passed', /** @type {CustomEvent} */ (e).detail?.edge)],
      [ENGINE_EV.EDGE_CANCELLED, (e) => this.#onEdge('cancelled', /** @type {CustomEvent} */ (e).detail?.edge)],
      [ENGINE_EV.TRANSPORT, (e) => this.#onTransport(/** @type {CustomEvent} */ (e).detail?.state)],
    ];
    for (const [name, fn] of handlers) engine.addEventListener(name, fn);
    this.#unwire = () => { for (const [name, fn] of handlers) engine.removeEventListener(name, fn); };
  }

  /** Use this graph (or rebuild from the session when null). @param {BarGraph|null} graph */
  setGraph(graph) { this.#graph = graph; }

  /** A song was opened or closed: forget every cue, re-attach the engine, rebuild the graph lazily. */
  songChanged() {
    this.#reset();
    this.#graph = null;
    const engine = this.#session?.engine ?? null;
    if (engine) this.attachEngine(engine);
    this.#publish();
  }

  /**
   * Cancel every queued (uncommitted) router edge, stop vamping and forget queued repeats.
   * @param {string} [reason]
   */
  cancelAll(reason = 'cancelled') {
    const ids = new Set([...this.#items.values()].filter((it) => it.status === 'ready').map((it) => it.id));
    for (const id of ids) /** @type {Item} */ (this.#items.get(id)).replaced = true;
    if (ids.size && this.#engine) this.#engine.cancelEdges((/** @type {JumpEdge} */ e) => ids.has(e.id), reason);
    for (const id of ids) this.#items.delete(id);
    this.#vamp = null;
    this.#again = null;
    this.#provisional = null;
    this.#setNote('');
    this.#gen++;
    this.#publish();
  }

  // ------------------------------------------------------------------ cues

  /**
   * Handle a CueEvent. Transport cues are ignored. Cues are processed one at a time, in order.
   * @param {CueEvent} e
   * @returns {Promise<{ ok: boolean, ignored?: boolean, reason?: string, message?: string, edge?: JumpEdge, plan?: Plan }>}
   */
  handle(e) {
    if (!e || !NAV_CUES.includes(/** @type {any} */ (e.cue))) return Promise.resolve({ ok: false, ignored: true, reason: 'not-navigation' });
    if (e.phase === 'hold-end' && e.cue !== 'vamp') return Promise.resolve({ ok: false, ignored: true, reason: 'hold-end' });
    return this.#enqueue(() => this.#handle(e));
  }

  /**
   * @template T
   * @param {() => Promise<T>|T} fn
   * @returns {Promise<T>}
   */
  #enqueue(fn) {
    const p = this.#queue.then(fn);
    this.#queue = p.catch(() => {});
    return p;
  }

  /** @returns {BarGraph|null} */
  #graphFor() {
    const s = this.#session;
    const grid = s?.grid ?? null;
    const analysis = s?.analysis ?? null;
    if (this.#graph && (!grid || (this.#graph.grid === grid && this.#graph.analysis === analysis))) return this.#graph;
    if (!grid || !analysis) return this.#graph;
    this.#graph = new BarGraph(analysis, grid);
    return this.#graph;
  }

  /** @returns {{ ok: true, engine: any, graph: BarGraph } | { ok: false, reason: string, message: string }} */
  #env() {
    const s = this.#session;
    const engine = s?.engine ?? null;
    if (engine) this.attachEngine(engine);
    const graph = s?.loaded === false ? null : this.#graphFor();
    if (!engine || !graph) return { ok: false, reason: 'no-song', message: 'No song is open.' };
    const st = engine.state;
    if (st !== 'playing' && st !== 'count-in') return { ok: false, reason: 'stopped', message: 'Cues work while the song plays.' };
    return { ok: true, engine, graph };
  }

  /**
   * The heard song position of a press; while a committed navigation edge has not been heard yet, its landing.
   * @param {CueEvent} e @param {any} engine @param {BarGraph} graph
   */
  #pressRef(e, engine, graph) {
    const tNow = engine.audibleTime();
    let t = Number.isFinite(e.time) ? engine.contextTimeAt(e.time) : NaN;
    let x = NaN;
    if (Number.isFinite(t) && t <= tNow + 0.05 && t >= tNow - PRESS_MAX_AGE_S) x = engine.xAtT(t);
    if (!Number.isFinite(x)) {
      t = tNow;
      x = engine.audibleState().x;
    }
    let lateOk = true;
    /** @type {JumpEdge|null} */
    let ahead = null;
    for (const c of this.#committed.values()) {
      if (c.tBar !== undefined && c.tBar > t + 1e-6 && (!ahead || /** @type {number} */ (c.tBar) > /** @type {number} */ (ahead.tBar))) ahead = c;
    }
    if (ahead) {
      x = ahead.landX;
      lateOk = false;
    }
    return { x: clamp(x, 0, graph.grid.duration), t, lateOk };
  }

  /** @param {CueEvent} e */
  async #handle(e) {
    const env = this.#env();
    if (!env.ok) {
      if (e.cue === 'vamp' && e.phase !== 'hold-start' && this.#vamp) return this.#vampOff();
      if (env.reason === 'no-song') {
        // Like S8's commands without a song: nothing happens and nothing is announced (the Cues card is hidden).
        if (this.#bus) emit(this.#bus, EV.CUE_REJECTED, { cue: e.cue, reason: env.reason, message: env.message });
        return { ok: false, reason: env.reason, message: env.message };
      }
      return this.#reject(e.cue, env.reason, env.message);
    }
    const { engine, graph } = env;
    try {
      if (e.cue === 'vamp') {
        if (e.phase === 'hold-end') return this.#vampOff();
        if (e.phase === 'tap' && this.#vamp?.on) return this.#vampOff();
        if (this.#vamp?.on) return { ok: true, reason: 'already-vamping' };
        return await this.#vampOn(this.#pressRef(e, engine, graph), engine, graph);
      }
      const ref = this.#pressRef(e, engine, graph);
      if (e.cue === 'again' && this.#again) {
        const bar = Math.max(0, graph.grid.barAt(ref.x).bar);
        if (graph.sectionOfBar(bar) === this.#again.section) return await this.#againMore(engine);
      }
      return await this.#nav(/** @type {any} */ (e.cue), ref, engine, graph);
    } catch (err) {
      console.warn(`cues: the ${e.cue} cue failed`, err);
      return this.#reject(e.cue, 'error', `${nameOf(e.cue)} failed: ${/** @type {any} */ (err)?.message ?? err}`);
    }
  }

  /**
   * @param {'again'|'next'|'previous'|'out'} cue
   * @param {{ x: number, lateOk: boolean }} ref
   * @param {any} engine
   * @param {BarGraph} graph
   */
  async #nav(cue, ref, engine, graph) {
    const quantize = settingOf(this.#settings, 'nextQuantize') === 'phrase' ? 'phrase' : 'bar';
    let floor = 0;
    /** @type {string[]} */
    let replaced = [];
    let superseded = false;
    for (let attempt = 0; attempt <= REQUEST_RETRIES; attempt++) {
      const gen = this.#gen;
      const plan = planNav(cue, {
        graph, x: ref.x, lateOk: ref.lateOk, quantize,
        earliestCutBar: (X) => Math.max(floor, engine.earliestCutBar({ xfadeS: X })),
      });
      if (plan.kind === 'already' || plan.kind === 'none') {
        // The newest cue wins: earlier queued navigation (which would change the course) is dropped.
        if (plan.kind === 'already' && !superseded) replaced = this.#supersede(cue, plan.cutBar);
        const msg = plan.kind === 'already'
          ? `Already going to ${this.#placeLabel(graph, plan.to, graph.hasSections ? graph.section(plan.to).startBar : plan.cutBar)}`
          : plan.reason !== 'last-section' ? 'Too late: the song is ending'
            : graph.hasSections ? `Nothing after ${graph.section(plan.from).name}` : 'Nothing to skip to: the song has no sections';
        return this.#reject(cue, plan.kind, this.#replacedText(replaced, cue) + msg, plan);
      }
      // The same jump is already queued: keep it.
      const same = plan.kind === 'edge' && [...this.#items.values()].find((it) => it.status === 'ready' && it.cue === cue
        && it.cutBar === plan.cutBar && it.landBar === plan.landBar);
      if (same) {
        this.#say(`${nameOf(cue)}: ${same.label} at bar ${same.cutBar + 1}`);
        this.#publish();
        return { ok: true, reason: 'already-queued', edge: same.edge, plan };
      }
      if (!superseded) {
        replaced = this.#supersede(cue, plan.cutBar);
        superseded = true;
      }
      const label = plan.kind === 'end' ? 'End' : this.#targetLabel(graph, plan);
      const section = plan.kind === 'end' ? plan.from : plan.to;
      const landBar = plan.kind === 'end' ? plan.cutBar : plan.landBar;
      const req = plan.kind === 'end'
        ? { kind: 'end', cutBar: plan.cutBar, xfadeS: plan.xfadeS, quality: 1 }
        : { kind: cue, cutBar: plan.cutBar, landBar: plan.landBar, quality: plan.q, xfadeS: plan.xfadeS, stemPolicy: plan.stemPolicy };
      const r = await this.#request(cue, req, { label, section, landBar, atBar: plan.cutBar });
      if (gen !== this.#gen) return { ok: false, reason: 'stopped', plan };
      if (r.ok) {
        if (cue === 'again' && plan.kind === 'edge') {
          const s = graph.section(plan.from);
          this.#again = {
            section: plan.from, cutBar: s.endBar, landBar: s.startBar, label: s.name, left: 1, inFlight: 0, readyId: r.edge.id,
            ids: new Set([r.edge.id]),
          };
        }
        this.#reconcile(r.edge.id);
        const what = plan.kind === 'end' ? `${nameOf(cue)}: ending at bar ${plan.cutBar + 1}` : `${nameOf(cue)}: ${label} at bar ${plan.cutBar + 1}`;
        this.#setNote('');
        this.#say(this.#replacedText(replaced, cue) + what);
        if (this.#bus) emit(this.#bus, EV.CUE_QUEUED, { cue, edgeId: r.edge.id, label, atBar: plan.cutBar, section, landBar });
        this.#publish();
        return { ok: true, edge: r.edge, plan };
      }
      if (r.reason === 'too-late' && Number.isInteger(r.earliestBar) && /** @type {number} */ (r.earliestBar) > floor) {
        floor = /** @type {number} */ (r.earliestBar);
        continue;
      }
      return this.#reject(cue, r.reason, this.#replacedText(replaced, cue) + this.#refusalText(cue, r.reason), plan);
    }
    return this.#reject(cue, 'too-late', `${nameOf(cue)} missed its bar line.`);
  }

  /** "Chorus 2" or, for a late landing, "Chorus 2, bar 2". @param {BarGraph} graph @param {EdgePlan} plan */
  #targetLabel(graph, plan) {
    return this.#placeLabel(graph, plan.to, plan.landBar);
  }

  /**
   * Where a jump lands, for messages: the section name ("Chorus 2"; "Chorus 2, bar 2" inside it). Without
   * sections (the single synthetic "Song" section): "the start", "the last 2 bars" or "bar N".
   * @param {BarGraph} graph @param {number} section @param {number} landBar
   */
  #placeLabel(graph, section, landBar) {
    if (!graph.hasSections) {
      if (landBar <= 0) return 'the start';
      const o = graph.outroTarget().startBar;
      const n = graph.nBars - o;
      if (landBar === o) return n === 1 ? 'the last bar' : `the last ${n} bars`;
      return `bar ${landBar + 1}`;
    }
    let s = graph.section(section);
    // A late landing can run past a short target section: name the section it lands in.
    if (!s || landBar < s.startBar || landBar >= s.endBar) s = graph.section(graph.sectionOfBar(landBar));
    const into = landBar - s.startBar;
    return into > 0 ? `${s.name}, bar ${into + 1}` : s.name;
  }

  /**
   * Cancel the queued navigation edges a new cue replaces, and the vamp unless its loop ends before `cutBar`.
   * @param {string} cue the new cue
   * @param {number} cutBar its cut bar line (Infinity: everything)
   * @returns {string[]} names of the replaced cues
   */
  #supersede(cue, cutBar) {
    /** @type {string[]} */
    const names = [];
    const ids = new Set();
    for (const it of this.#items.values()) {
      if (it.status !== 'ready' || it.cue === 'vamp') continue;
      if (cue === 'vamp' && it.cutBar > cutBar) continue;        // the vamp loop ends before their cut
      ids.add(it.id);
      it.replaced = true;
      if (!names.includes(nameOf(it.cue))) names.push(nameOf(it.cue));
      if (it.cue === 'again' && this.#again?.readyId === it.id) {
        this.#again.readyId = null;
        this.#again.left = 0;
      }
    }
    if (this.#again && (this.#again.left > 0) && cue !== 'vamp') {
      if (!names.includes('Again')) names.push('Again');
      this.#again.left = 0;
    }
    if (cue !== 'vamp' && this.#vamp?.on && !(this.#vamp.cutBar < cutBar)) {
      names.push('Vamp');
      const id = this.#vamp.id;
      if (id) {
        const it = this.#items.get(id);
        if (it) it.replaced = true;
        ids.add(id);
      }
      this.#vamp = null;
    }
    if (ids.size && this.#engine) this.#engine.cancelEdges((/** @type {JumpEdge} */ e) => ids.has(e.id), 'superseded');
    for (const id of ids) {
      const it = this.#items.get(id);
      if (it && it.status === 'ready') this.#items.delete(id);
    }
    if (this.#again && this.#again.left === 0 && this.#again.inFlight === 0) this.#again = null;
    return names;
  }

  /** @param {string[]} names @param {string} cue */
  #replacedText(names, cue) {
    return names.map((n) => `${n} was replaced by ${nameOf(cue)}. `).join('');
  }

  /** @param {string} cue @param {string} reason */
  #refusalText(cue, reason) {
    switch (reason) {
      case 'budget': return `${nameOf(cue)} refused: too many jumps in one run. Pause to reset.`;
      case 'stopped': return 'Cues work while the song plays.';
      case 'too-late':
      case 'superseded': return `${nameOf(cue)} missed its bar line.`;
      default: return `${nameOf(cue)} refused (${reason}).`;
    }
  }

  /**
   * Request an edge from the engine, showing it as pending while the request resolves.
   * @param {string} cue
   * @param {object} req
   * @param {{ label: string, section: number, landBar: number, atBar: number }} show
   * @returns {Promise<{ ok: true, edge: JumpEdge } | { ok: false, reason: string, earliestBar?: number }>}
   */
  async #request(cue, req, { label, section, landBar, atBar }) {
    const engine = this.#engine;
    const gen = this.#gen;
    this.#provisional = { cue, edgeId: '', label, atBar, section, landBar, status: 'requested' };
    this.#publish();
    /** @type {any} */
    let r;
    try {
      r = await engine.requestEdge(req);
    } finally {
      if (gen === this.#gen) this.#provisional = null;
    }
    if (gen !== this.#gen) {
      // Stopped (or a song change) while the request resolved: the planner has dropped it or will.
      if (r.ok) engine.cancelEdges((/** @type {JumpEdge} */ e) => e.id === r.edge.id, 'stopped');
      return { ok: false, reason: 'stopped' };
    }
    if (r.ok) {
      const edge = r.edge;
      /** @type {Item} */
      const item = { id: edge.id, cue, kind: edge.kind, cutBar: atBar, landBar, section, label, status: 'ready', edge };
      this.#items.set(edge.id, item);
      // The caller records its own state first, then calls #reconcile for events that came in meanwhile.
    } else this.#publish();
    return r;
  }

  /** Apply engine events that arrived while the request was resolving. @param {string} id */
  #reconcile(id) {
    const seen = this.#seen.get(id);
    const item = this.#items.get(id);
    if (!seen || !item) return;
    if (seen.type === 'committed') this.#apply(item, 'committed', seen.edge);
    else {
      if (item.status === 'ready' && seen.type === 'passed') this.#apply(item, 'committed', seen.edge);
      this.#apply(item, seen.type, seen.edge);
    }
  }

  // ------------------------------------------------------------------ again

  /** An extra `again` tap: one more pass of the section (§9.1). @param {any} engine */
  async #againMore(engine) {
    const a = /** @type {NonNullable<typeof this.#again>} */ (this.#again);
    const total = a.left + a.inFlight;
    if (total >= AGAIN_MAX) {
      this.#say(`Again: ${AGAIN_MAX} repeats are queued already`);
      this.#publish();
      return { ok: false, reason: 'max', message: `Again: ${AGAIN_MAX} repeats are queued already` };
    }
    // A newer cue replaces queued navigation except this section's repeats.
    const names = this.#supersedeOthers();
    a.left++;
    if (!a.readyId) {
      const r = await this.#againPass(engine);
      if (!r.ok) return r;
    }
    const msg = `${this.#replacedText(names, 'again')}Again ×${a.left + a.inFlight}: ${a.label}`;
    this.#setNote('');
    this.#say(msg);
    this.#publish();
    return { ok: true, reason: 'repeat', message: msg };
  }

  /** Cancel queued navigation other than `again` (an extra again tap). @returns {string[]} */
  #supersedeOthers() {
    /** @type {string[]} */
    const names = [];
    const ids = new Set();
    for (const it of this.#items.values()) {
      if (it.status !== 'ready' || it.cue === 'again' || it.cue === 'vamp') continue;
      ids.add(it.id);
      it.replaced = true;
      if (!names.includes(nameOf(it.cue))) names.push(nameOf(it.cue));
    }
    if (ids.size && this.#engine) this.#engine.cancelEdges((/** @type {JumpEdge} */ e) => ids.has(e.id), 'superseded');
    for (const id of ids) this.#items.delete(id);
    return names;
  }

  /** Request the next pass of the queued repeats. @param {any} [engine] */
  async #againPass(engine = this.#engine) {
    const a = this.#again;
    if (!a || a.left <= 0 || a.readyId || !engine) return { ok: true };
    const gen = this.#gen;
    const q = this.#graphFor()?.quality(a.cutBar, a.landBar) ?? 1;
    const xf = xfadeFor(q);
    const r = await this.#request('again', { kind: 'again', cutBar: a.cutBar, landBar: a.landBar, quality: q, xfadeS: xf.xfadeS, stemPolicy: xf.stemPolicy },
      { label: a.label, section: a.section, landBar: a.landBar, atBar: a.cutBar });
    if (gen !== this.#gen || this.#again !== a) return { ok: false, reason: 'stopped' };
    if (r.ok) {
      a.readyId = r.edge.id;
      a.ids.add(r.edge.id);
      this.#reconcile(r.edge.id);
      this.#publish();
      return r;
    }
    a.left = 0;
    if (a.inFlight === 0) this.#again = null;
    return this.#reject('again', r.reason, this.#refusalText('again', r.reason));
  }

  // ------------------------------------------------------------------ vamp

  /**
   * @param {{ x: number }} ref @param {any} engine @param {BarGraph} graph
   */
  async #vampOn(ref, engine, graph) {
    const n = Number(settingOf(this.#settings, 'vampBars')) || 2;
    const plan = planVamp({ graph, x: ref.x, n, earliestCutBar: (X) => engine.earliestCutBar({ xfadeS: X }) });
    if (plan.kind !== 'edge') return this.#reject('vamp', plan.kind, 'Too late: the song is ending');
    const names = this.#supersede('vamp', plan.cutBar);
    this.#vamp = {
      on: true, n, cutBar: plan.cutBar, landBar: plan.landBar, section: plan.from, q: plan.q, xfadeS: plan.xfadeS,
      stemPolicy: plan.stemPolicy, id: null,
    };
    this.#setNote('');
    this.#publish();
    const r = await this.#vampRequest();
    if (!r.ok) {
      if (r.reason !== 'stopped' || this.#vamp) this.#vamp = null;
      return this.#reject('vamp', r.reason, this.#replacedText(names, 'vamp') + this.#refusalText('vamp', r.reason));
    }
    const msg = `${this.#replacedText(names, 'vamp')}Vamp: looping ${this.#barsText(plan.landBar, plan.cutBar)}`;
    this.#say(msg);
    if (this.#bus) emit(this.#bus, EV.CUE_QUEUED, { cue: 'vamp', edgeId: r.edge.id, label: this.#vampLabel(), atBar: plan.cutBar, section: plan.from, landBar: plan.landBar });
    this.#publish();
    return { ok: true, edge: r.edge, plan };
  }

  /** "bars 7–8" (1-based, as the position readout) @param {number} g @param {number} end exclusive */
  #barsText(g, end) {
    return end - g > 1 ? `bars ${g + 1}–${end}` : `bar ${g + 1}`;
  }

  #vampLabel() {
    const v = /** @type {NonNullable<typeof this.#vamp>} */ (this.#vamp);
    const t = this.#barsText(v.landBar, v.cutBar);
    return t[0].toUpperCase() + t.slice(1);
  }

  /** Request one loop pass of the current vamp. Re-plans from the position when its group is out of reach. */
  async #vampRequest() {
    const v = this.#vamp;
    const engine = this.#engine;
    if (!v || !v.on || !engine) return { ok: false, reason: 'stopped' };
    const gen = this.#gen;
    const req = () => ({ kind: 'vamp', cutBar: v.cutBar, landBar: v.landBar, quality: v.q, xfadeS: v.xfadeS, stemPolicy: v.stemPolicy });
    const show = () => ({ label: this.#vampLabel(), section: v.section, landBar: v.landBar, atBar: v.cutBar });
    let r = await this.#request('vamp', req(), show());
    if (!r.ok && r.reason === 'too-late' && gen === this.#gen && this.#vamp === v && v.on) {
      // The group end slipped out of reach (a stall): loop the group being played from now on.
      const graph = this.#graphFor();
      if (graph) {
        const plan = planVamp({ graph, x: engine.audibleState().x, n: v.n, earliestCutBar: (X) => engine.earliestCutBar({ xfadeS: X }) });
        if (plan.kind === 'edge') {
          Object.assign(v, { cutBar: plan.cutBar, landBar: plan.landBar, section: plan.from, q: plan.q, xfadeS: plan.xfadeS, stemPolicy: plan.stemPolicy });
          r = await this.#request('vamp', req(), show());
        }
      }
    }
    if (gen !== this.#gen || this.#vamp !== v || !v.on) {
      // Turned off (or stopped) while the request resolved: drop the new pass.
      if (r.ok && engine) {
        const it = this.#items.get(r.edge.id);
        if (it && it.status === 'ready') {
          it.replaced = true;
          engine.cancelEdges((/** @type {JumpEdge} */ e) => e.id === r.edge.id, 'cancelled');
          this.#items.delete(r.edge.id);
        }
      }
      this.#publish();
      return { ok: false, reason: 'stopped' };
    }
    if (r.ok) {
      v.id = r.edge.id;
      this.#reconcile(r.edge.id);
    }
    this.#publish();
    return r;
  }

  /** Request the next loop pass; when the engine refuses it (clip budget, …) the vamp ends. */
  async #vampNextPass() {
    const v = this.#vamp;
    if (!v || !v.on) return;
    const r = await this.#vampRequest();
    if (r.ok || r.reason === 'stopped' || this.#vamp !== v) return;
    this.#vamp = null;
    this.#reject('vamp', r.reason, r.reason === 'budget' ? 'Vamp stopped: too many jumps in one run. Pause to reset.' : `Vamp stopped (${r.reason}).`);
  }

  /** Vamp off (release or second tap): the current pass finishes, the next one is cancelled. */
  #vampOff() {
    const v = this.#vamp;
    if (!v) return { ok: true, reason: 'not-vamping' };
    this.#vamp = null;
    if (v.id && this.#engine) {
      const it = this.#items.get(v.id);
      if (it && it.status === 'ready') {
        it.replaced = true;
        this.#engine.cancelEdges((/** @type {JumpEdge} */ e) => e.id === v.id, 'cancelled');
        this.#items.delete(v.id);
      }
    }
    this.#setNote('Vamp off');
    this.#say(`Vamp off: playback continues after ${this.#barsText(v.landBar, v.cutBar)}`);
    this.#publish();
    return { ok: true, reason: 'vamp-off' };
  }

  // ------------------------------------------------------------------ engine events

  /** @param {string} type @param {JumpEdge|undefined} edge */
  #onEdge(type, edge) {
    if (!edge?.id) return;
    this.#seen.set(edge.id, { type, edge });
    if (this.#seen.size > 256) this.#seen.delete(/** @type {string} */ (this.#seen.keys().next().value));
    if (NAV_EDGE_KINDS.includes(/** @type {any} */ (edge.kind))) {
      if (type === 'committed') this.#committed.set(edge.id, edge);
      else this.#committed.delete(edge.id);
    }
    if (type === 'committed') {
      this.#recent.push(edge);
      if (this.#recent.length > 8) this.#recent.shift();
    }
    const item = this.#items.get(edge.id);
    if (item) this.#apply(item, type, edge);
  }

  /**
   * @param {Item} item
   * @param {string} type 'committed' | 'passed' | 'cancelled'
   * @param {JumpEdge} edge
   */
  #apply(item, type, edge) {
    if (type === 'committed') {
      if (item.status === 'committed') return;
      item.status = 'committed';
      item.edge = edge;
      if (item.cue === 'vamp' && this.#vamp?.on && this.#vamp.id === item.id) {
        this.#vamp.id = null;
        this.#enqueue(() => this.#vampNextPass());
      } else if (item.cue === 'again' && this.#again?.readyId === item.id) {
        const a = this.#again;
        a.readyId = null;
        a.left = Math.max(0, a.left - 1);
        a.inFlight++;
        if (a.left > 0) this.#enqueue(() => this.#againPass());
      }
      this.#publish();
      return;
    }
    this.#items.delete(item.id);
    if (type === 'passed') {
      if (item.cue === 'again' && this.#again?.ids.has(item.id) && item.status === 'committed') {
        this.#again.inFlight = Math.max(0, this.#again.inFlight - 1);
        if (this.#again.left === 0 && this.#again.inFlight === 0 && !this.#again.readyId) this.#again = null;
      }
      // "Vamp off" describes the pass that is finishing; other messages expire after NOTE_MS.
      if (item.cue === 'vamp' && !this.#vamp?.on && this.#note === 'Vamp off') this.#setNote('');
      this.#publish();
      return;
    }
    // Cancelled.
    if (item.replaced) {
      this.#publish();
      return;
    }
    const reason = edge.reason ?? 'cancelled';
    if (reason === 'stopped') {
      this.#reset();
      this.#publish();
      return;
    }
    if (item.cue === 'vamp') {
      if (this.#vamp?.id === item.id) {
        this.#vamp.id = null;
        if (reason === 'too-late' && this.#vamp.on) {
          this.#enqueue(() => this.#vampNextPass());
          this.#publish();
          return;
        }
        this.#vamp = null;
        const msg = reason === 'superseded' ? `Vamp was replaced by ${this.#supersededBy(item)}.` : 'Vamp stopped';
        this.#say(msg);
        this.#reportCancel('vamp', reason, msg);
      }
      this.#publish();
      return;
    }
    if (item.cue === 'again' && this.#again?.readyId === item.id) {
      this.#again.readyId = null;
      if (reason !== 'too-late') {
        this.#again.left = 0;
        if (this.#again.inFlight === 0) this.#again = null;
      }
    }
    if (reason === 'too-late') {
      this.#enqueue(() => this.#retryMissed(item));
      this.#publish();
      return;
    }
    // §7.4: a cue superseded by another jump is announced as replaced ("Next was replaced by Again").
    const msg = reason === 'superseded' ? `${nameOf(item.cue)} was replaced by ${this.#supersededBy(item)}.` : `${nameOf(item.cue)} was cancelled.`;
    this.#say(msg);
    this.#reportCancel(item.cue, reason, msg);
    this.#publish();
  }

  /**
   * The name of the committed jump that skipped a router edge: the latest commit that cuts before it (the
   * engine reports a tick's commits before its cancellations).
   * @param {Item} item
   */
  #supersededBy(item) {
    const cut = item.edge?.cutX ?? Infinity;
    for (let i = this.#recent.length - 1; i >= 0; i--) {
      const c = this.#recent[i];
      if (c.id !== item.id && Number.isFinite(c.cutX) && c.cutX <= cut + 1e-6) return edgeName(c);
    }
    return 'another jump';
  }

  /** @param {string} cue @param {string} reason @param {string} message */
  #reportCancel(cue, reason, message) {
    this.#setNote(message);
    if (this.#bus) emit(this.#bus, EV.CUE_REJECTED, { cue, reason, message });
  }

  /**
   * The planner dropped a queued edge that missed its bar line (a stall or a rate change): queue it at the
   * reachable bar line, landing as far into the target as the cut moved (§9.1 late-cue policy).
   * @param {Item} item
   */
  async #retryMissed(item) {
    const engine = this.#engine;
    const graph = this.#graphFor();
    if (!engine || !graph || (engine.state !== 'playing' && engine.state !== 'count-in')) return;
    if (item.cue === 'again' && this.#again && this.#again.readyId === null && this.#again.left > 0) {
      await this.#againPass(engine);
      return;
    }
    const nBars = graph.nBars;
    if (item.kind === 'end') {
      const e = engine.earliestCutBar({ xfadeS: XFADE_S.seamless });
      if (e >= nBars) return;
      const r = await this.#request(item.cue, { kind: 'end', cutBar: e, xfadeS: item.edge.xfadeS, quality: 1 },
        { label: item.label, section: item.section, landBar: e, atBar: e });
      if (r.ok) this.#reconcile(r.edge.id);
      else this.#reject(item.cue, r.reason, `${nameOf(item.cue)} missed its bar line.`);
      this.#publish();
      return;
    }
    let X = item.edge.xfadeS;
    for (let i = 0; i < 3; i++) {
      const e = engine.earliestCutBar({ xfadeS: X });
      const land = item.landBar + Math.max(0, e - item.cutBar);
      if (e > nBars || land >= nBars) break;
      const q = graph.quality(e, land);
      const xf = xfadeFor(q);
      if (xf.xfadeS > X + 1e-9) {
        X = xf.xfadeS;
        continue;
      }
      const label = this.#placeLabel(graph, item.section, land);
      const r = await this.#request(item.cue, { kind: item.kind, cutBar: e, landBar: land, quality: q, xfadeS: xf.xfadeS, stemPolicy: xf.stemPolicy },
        { label, section: item.section, landBar: land, atBar: e });
      if (r.ok) {
        this.#reconcile(r.edge.id);
        this.#say(`${nameOf(item.cue)} moved: ${label} at bar ${e + 1}`);
        this.#publish();
        return;
      }
      break;
    }
    this.#reject(item.cue, 'too-late', `${nameOf(item.cue)} missed its bar line.`);
  }

  /** @param {string|undefined} state */
  #onTransport(state) {
    if (state === 'paused' || state === 'stopped') {
      if (!this.#items.size && !this.#vamp && !this.#again && !this.#provisional) return;
      this.#reset();
      this.#publish();
    }
  }

  // ------------------------------------------------------------------ state out

  #reset() {
    this.#items.clear();
    this.#committed.clear();
    this.#recent.length = 0;
    this.#vamp = null;
    this.#again = null;
    this.#provisional = null;
    this.#setNote('');
    this.#gen++;
  }

  /**
   * @param {string} cue @param {string} reason @param {string} message @param {Plan} [plan]
   * @returns {{ ok: false, reason: string, message: string, plan?: Plan }}
   */
  #reject(cue, reason, message, plan) {
    this.#setNote(message);
    this.#say(message);
    if (this.#bus) emit(this.#bus, EV.CUE_REJECTED, { cue, reason, message });
    this.#publish();
    return { ok: false, reason, message, plan };
  }

  /** Set the message shown when nothing is pending; it is cleared after NOTE_MS. @param {string} text */
  #setNote(text) {
    this.#note = text;
    if (this.#noteTimer !== null) this.#timers?.clearTimeout(this.#noteTimer);
    this.#noteTimer = null;
    if (!text || !this.#timers) return;
    const id = this.#timers.setTimeout(() => {
      if (this.#noteTimer !== id) return;
      this.#noteTimer = null;
      this.#note = '';
      this.#publish();
    }, NOTE_MS);
    /** @type {any} */ (id)?.unref?.();
    this.#noteTimer = id;
  }

  /** @param {string} msg */
  #say(msg) {
    try {
      this.#announce(msg);
    } catch (e) {
      console.warn('cues: announce failed', e);
    }
  }

  #statusText() {
    /** @type {string[]} */
    const lines = [];
    if (this.#vamp?.on) lines.push(`Vamp: looping ${this.#barsText(this.#vamp.landBar, this.#vamp.cutBar)}`);
    const entries = [...this.#items.values()].filter((it) => it.cue !== 'vamp')
      .map((it) => ({ cue: it.cue, label: it.label, atBar: it.cutBar, kind: it.kind }));
    if (this.#provisional && this.#provisional.cue !== 'vamp') entries.push({ ...this.#provisional, kind: this.#provisional.cue });
    entries.sort((a, b) => a.atBar - b.atBar);
    let againShown = false;
    for (const it of entries) {
      if (it.cue === 'again') {
        if (againShown) continue;
        againShown = true;
        const n = this.#again ? this.#again.left + this.#again.inFlight : 1;
        lines.push(`Again${n > 1 ? ` ×${n}` : ''}: ${it.label}, lands at bar ${it.atBar + 1}`);
      } else if (it.kind === 'end') {
        lines.push(`${nameOf(it.cue)}: ending at bar ${it.atBar + 1}`);
      } else {
        lines.push(`${nameOf(it.cue)}: ${it.label}, lands at bar ${it.atBar + 1}`);
      }
    }
    return lines.length ? lines.join(' · ') : this.#note;
  }

  #publish() {
    this.dispatchEvent(new CustomEvent('change', { detail: this.snapshot() }));
  }
}

/**
 * Register `ctx.services.cues = {router, graph}`: route `EV.CUE` to the router, rebuild on song changes and
 * new analyses, and mirror the router's state into `store.cues` (§2.13).
 * @param {AppContext} ctx
 */
export function install(ctx) {
  const session = /** @type {any} */ (ctx.services).session ?? null;
  const router = new CueRouter({
    session, settings: ctx.settings, announce: (m) => ctx.announce(m), bus: ctx.bus,
  });
  /** @type {any} */ (ctx.services).cues = {
    router,
    /** @returns {BarGraph|null} */
    get graph() { return router.graph; },
  };
  router.addEventListener('change', (e) => ctx.store.set('cues', /** @type {CustomEvent} */ (e).detail));
  on(ctx.bus, EV.CUE, (d) => {
    router.handle(/** @type {CueEvent} */ (d)).catch((err) => console.warn('cues: a cue failed', err));
  });
  on(ctx.bus, EV.SONG_OPENED, () => router.songChanged());
  on(ctx.bus, EV.SONG_CLOSED, () => router.songChanged());
  // Stage B finishing (repair) or a regrid replaces the analysis: the graph is rebuilt on the next cue.
  session?.addEventListener?.('analysis', () => router.setGraph(null));
  ctx.store.set('cues', router.snapshot());
}
