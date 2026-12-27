// Improviser: light, rule-based arrangement changes while the player plays (ARCHITECTURE.md §9.4, §9.5, §2.13).
//
// Off by default ("Improvise", `settings.improvise`). It decides at the engine's `bar-ahead` events (a bar line
// 0.5–0.6 s ahead) and only at section ends (the rules below act there; §9.4 also allows 4-bar phrase
// boundaries, where no rule acts), never while an explicit cue is pending (`store.cues` has entries or a vamp
// is on, or the section loop is on) or within 8 bar lines after an explicit jump landed (or a navigation cue was
// pressed). Every decision is logged (`log`, `onDecision`, for the bench) and its text goes to
// `store.improv.lastDecision`, which the Cues card shows in `#cue-status` when nothing cue-related is shown.
//
// | Rule | When (at the end of the current section, bar line E) | Action |
// | R1 extend the solo | the section is labelled `inst`, or (any label but `unknown`) its mean reference activity is ≥ 0.8 and its mean
//   reference onset rate is in the song's top quartile (≥ its 75th percentile and above its median, over the bars where the
//   reference plays); in its last bar the player is active (≥ 50 % of the follower updates
//   gate-open and not SILENT) with intensity I ≥ 0.7, and the follower is in TRACK, or LOST with lostCause 'a' | `improv` edge
//   E → section start (or → its last 4-bar phrase when the section is longer than 8 bars); ≤ 2 per section occurrence; q ≤ 1 |
// | R2 wait for the player | follow mode on; the next section expects the instrument (activity ≥ 0.5 in its first bar); the
//   reference is active (≥ 0.5) in both last bars E−2 and E−1, and the player has been SILENT through both | vamp E → E−2,
//   re-requested at every pass while the player stays silent (≤ 4 passes); when the gate opens no further pass is requested
//   (an uncommitted pass is cancelled) and playback continues at E, the first bar line where the loop can be left |
// | R3 intensity layering | `settings.intensityFollow` on and follow mode running | per-bar stem gains from the
//   IntensityFollower (§9.5), applied at bar lines with half-bar ramps, never below the floors |
// | R4 variety | always | never the same automatic edge twice in a row (R1's second extension takes another landing: the
//   section's next phrase start closest to its end); prefer section and phrase starts; only q ≤ 1 seams, so never inside
//   a vocal phrase (the graph's hard rule); no automatic move without a jump graph |
//
// Where §9.4 leaves room:
// - An R2 vamp (all its passes) is one decision for R4; R4 compares a new decision's edge with the previous one.
// - R1 counts extensions per occurrence of the section (reset when the played bar leaves it); "intensity ≥ 0.7 in its last
//   bar" is I at the decision (I is an EMA with a 1-bar time constant).
// - "SILENT for the whole of those 2 bars": no confirmed-active follower update (gate open and not SILENT) since the start of
//   bar E−2 as heard (+ the round trip, + 0.1 s), the latest update SILENT, and updates covering the whole window.
// - The player's position for the windows is the engine's bar-line time plus the round trip (`rtS`): a capture at tCap
//   holds what the player played to the band output at tCap − RT (§8.3's failsafe uses the same mapping).
// - Each decision cuts at the bar line whose `bar-ahead` event made it. The planner commits an edge as soon as its clip
//   entry is inside its 0.6 s horizon, i.e. on the next tick, so an improviser edge is cancellable (by a cue, a release,
//   Improvise off) for about 25 ms; after that a cue plans from its landing. The lead also limits the rate: a 30 ms
//   seam needs 0.23 + 0.20/rate s and bar-ahead gives 0.575–0.6 s, so below rate ≈ 0.58 (60 ms seam: ≈ 0.67) the
//   engine refuses `too-late` and the refusal is logged; no late variant is tried.
// - R3 follows its own switch (`intensityFollow`, in the Mixer card) whether or not Improvise is on, and needs follow
//   mode running (the levels come from it); otherwise the gains go back to 0 dB at the next bar line.
//
// Per instrument (D29, D34): the reference activity and onset rates above are the player's stem's (`navRates`; null
// when the part has no rates or is absent from its stem: R1 by label only, R2 off). R1 also depends on the player's
// stem (`R1_POLICY`): off for drums (a drummer's fill is the cue to move on, not to repeat), `inst` sections only for
// vocals (no rate branch, so a singer is never made to repeat lyrics), as above for every other stem. R2, the gains
// and the intensity math are the same for every instrument.
//
// Pure module except `install()`/`mount()`: no window, document, navigator or Web Audio at import time.

import { settingOf } from '../contracts/constants.js';
import { ENGINE_EV, EV, NAV_CUES, NAV_EDGE_KINDS, on } from '../contracts/events.js';
import { navRates } from '../contracts/instruments.js';
import { percentile } from '../dsp/stats.js';
import { NEEDS_STEMS, NO_BARS } from '../play/bare-grid.js';
import { BarGraph, PHRASE_BARS, MIN_JUMP_BARS, xfadeFor } from './bar-graph.js';
import { IntensityFollower } from './intensity-follow.js';

/** @typedef {import('../contracts/types.js').AppContext} AppContext */
/** @typedef {import('../contracts/types.js').JumpEdge} JumpEdge */
/** @typedef {import('../contracts/types.js').EdgeRequest} EdgeRequest */
/** @typedef {import('../contracts/types.js').FollowerUpdate} FollowerUpdate */
/** @typedef {import('../contracts/types.js').FollowLevel} FollowLevel */
/** @typedef {import('../contracts/types.js').StemName} StemName */
/** @typedef {import('./intensity-follow.js').LevelSample} LevelSample */
/** @typedef {import('./intensity-follow.js').BarTargets} BarTargets */
/**
 * @typedef {{ bar: number, tBar: number, x?: number, now: number, followOn?: boolean, cuesPending?: boolean,
 *             loopOn?: boolean, rtS?: number }} BarCtx
 *   one `bar-ahead` event (§7.8: bar line `bar` is heard at context time `tBar`) plus what the rules need: `now` =
 *   the context time of the event, `followOn` = follow mode running, `cuesPending` = an explicit cue is queued or a
 *   vamp is on (`store.cues`), `loopOn` = the section loop is on, `rtS` = the calibrated round trip (s)
 * @typedef {{ t: number, bar: number, rule: 'R1'|'R2'|'R3', action: string, text: string, ok?: boolean,
 *             reason?: string, cutBar?: number, landBar?: number, q?: number, edgeId?: string, level?: string,
 *             intensity: number }} Decision
 *   one log entry; `t` = the bar line's context time (or the time of the event that caused it)
 * @typedef {{ rule: 'R1'|'R2', cutBar: number, landBar: number, cutX: number, landX: number, q: number, text: string,
 *             id: string|null, status: 'requested'|'ready'|'committed' }} OwnEdge
 * @typedef {'off'|'inst'|'inst+rate'} R1Policy
 *   which sections R1 may extend: none, those labelled `inst`, or `inst` plus the busy ones by activity and onset rate
 */

/**
 * R1 per player's stem (D34): drums never, vocals only `inst` sections; any other stem 'inst+rate'.
 * @type {Readonly<Partial<Record<StemName, R1Policy>>>}
 */
export const R1_POLICY = Object.freeze({ drums: 'off', vocals: 'inst' });

/** §9.4 constants (bars, seconds, fractions). */
export const IMPROV = Object.freeze({
  /** no decision until this many bar lines have passed after an explicit jump landed (§9.4) */
  explicitGapBars: 8,
  /** R1: the player's intensity in the section's last bar */
  r1MinIntensity: 0.7,
  /** R1: extensions per section occurrence */
  r1MaxExtensions: 2,
  /** R1: sections longer than this repeat their last phrase instead of the whole section */
  r1LongSectionBars: 8,
  /** R1 (labels other than inst): mean reference activity … */
  r1ActiveFrac: 0.8,
  /** … and the quantile of the song's onset rates the section mean must reach (top quartile) */
  r1RateQuantile: 0.75,
  /** R1: fraction of the last bar's follower updates that must be active */
  r1ActiveUpdates: 0.5,
  /** R2: the next section expects the instrument when its first bar's activity is at least this */
  r2NextActiveFrac: 0.5,
  /** R2: the reference is active in a bar when its activity is at least this */
  r2RefActiveFrac: 0.5,
  /** R2: bars vamped */
  r2Bars: 2,
  /** R2: most passes */
  r2MaxPasses: 4,
  /** R2: an active update this long after the window start (s) still counts as "silent from the start" */
  r2SlackS: 0.1,
  /** automatic edges need q ≤ this (§9.2) */
  qMax: 1,
  /** follower updates older than this (s) are stale */
  staleS: 0.5,
  /** a gap in the update stream longer than this (s) starts a new coverage window */
  coverGapS: 0.5,
  /** log entries kept */
  logMax: 500,
});

/** Display text of a bar range (1-based, like the position readout). @param {number} from @param {number} to exclusive */
const barsText = (from, to) => (to - from === 1 ? `bar ${from + 1}` : `bars ${from + 1}–${to}`);

/** A follower update that shows the player playing: gate open and not SILENT/IDLE. @param {FollowerUpdate} u */
const isActive = (u) => Boolean(u.gateOpen) && u.state !== 'SILENT' && u.state !== 'IDLE';

/** Text for an intensity level change. */
const LEVEL_TEXT = Object.freeze({
  low: 'Band: playing softer with you',
  mid: 'Band: back to the normal mix',
  high: 'Band: digging in with you',
});

export class Improviser {
  /** @type {any} */ #settings;
  /** @type {(pred: (e: JumpEdge) => boolean, reason: string) => JumpEdge[]} */ #cancel;
  /** @type {(o: { analysis: any, stems: readonly StemName[], instrumentStem: StemName|null }) => IntensityFollower} */ #createIntensity;
  /** @type {BarGraph|null} */ #graph = null;
  /** @type {IntensityFollower|null} */ #intensity = null;
  /** @type {{ qualifies: boolean[], activeFrac: number[]|null }} */ #stats = { qualifies: [], activeFrac: null };
  /** recent bar-line events; startBar = the bar that started at that line (the landing when a jump cut there)
   * @type {{ bar: number, tBar: number, startBar: number }[]} */ #lines = [];
  /** follower update ring: capture times and activity */ #ut = new Float64Array(2048);
  #ua = new Uint8Array(2048);
  #uHead = 0;
  #uCount = 0;
  /** @type {FollowerUpdate|null} */ #latest = null;
  #lastActiveT = -Infinity;
  #coverStart = Infinity;
  /** bar lines seen since the last explicit jump landed (Infinity: none yet) */ #sinceExplicit = Infinity;
  #explicitT = -Infinity;
  /** @type {OwnEdge[]} */ #own = [];
  /** @type {{ cutBar: number, landBar: number }|null} the last automatic edge taken (R4) */ #lastAuto = null;
  /** R1 occurrence of the section being played */ #occ = { section: -1, extensions: 0 };
  /** @type {null | { section: number, cutBar: number, landBar: number, nextName: string, passes: number, released: boolean }} */
  #r2 = null;
  /** @type {Decision[]} */ #log = [];
  #lastDecision = '';
  /** @type {Set<(d: Decision) => void>} */ #listeners = new Set();
  /** R3: zero gains are in place (intensity follow off) */ #neutral = true;

  /**
   * @param {{ settings?: any, graph?: BarGraph|null, stems?: readonly StemName[], instrumentStem?: StemName|null,
   *           cancel?: (pred: (e: JumpEdge) => boolean, reason: string) => JumpEdge[],
   *           createIntensity?: (o: { analysis: any, stems: readonly StemName[], instrumentStem: StemName|null }) => IntensityFollower }} [o]
   *   settings: `improvise`, `intensityFollow` (a Settings service or a plain object); cancel: cancels the engine's
   *   uncommitted edges that match (only `improv` edges are ever passed in); createIntensity: builds the song's
   *   IntensityFollower (tests replace it)
   */
  constructor({ settings = null, graph = null, stems = [], instrumentStem = null, cancel = () => [], createIntensity } = {}) {
    this.#settings = settings;
    this.#cancel = cancel;
    this.#createIntensity = createIntensity ?? ((o) => new IntensityFollower(o));
    if (graph) this.setGraph(graph, { stems, instrumentStem });
  }

  /** The jump graph in use (null without a song). */
  get graph() { return this.#graph; }
  /** The IntensityFollower of the current song (null without a song or without stems). */
  get intensityFollower() { return this.#intensity; }
  /** The player's intensity I (0.5 without data). */
  get intensity() { return this.#intensity?.intensity ?? 0.5; }
  /** The band's intensity level. */
  get level() { return this.#intensity?.level ?? 'mid'; }
  /** Every decision so far (newest last, at most IMPROV.logMax). */
  get log() { return this.#log; }
  /** The text of the latest decision ('' when none). */
  get lastDecision() { return this.#lastDecision; }
  /** True while an R2 vamp is waiting for the player. */
  get waiting() { return Boolean(this.#r2 && !this.#r2.released); }
  /** True when "Improvise" is on. */
  get enabled() { return settingOf(this.#settings, 'improvise') === true; }
  /** The improviser's own edges that are requested, ready or committed and not passed. */
  get pending() { return this.#own.map((o) => ({ ...o })); }

  /** Clear `lastDecision` (the wiring does it a while after each decision). */
  clearDecision() { this.#lastDecision = ''; }

  /** @param {(d: Decision) => void} fn @returns {() => void} */
  onDecision(fn) {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  /**
   * A new song (or a new analysis): forget everything about the old one. `instrumentStem` is the player's stem:
   * its part rates are the reference, the IntensityFollower never touches it, and it picks R1's policy (`R1_POLICY`).
   * Without one the song plays as one full mix, whose level stays as it is: there is no IntensityFollower.
   * @param {BarGraph|null} graph
   * @param {{ stems?: readonly StemName[], instrumentStem?: StemName|null }} [o]
   */
  setGraph(graph, { stems = [], instrumentStem = null } = {}) {
    this.#graph = graph;
    this.#intensity = graph && instrumentStem ? this.#createIntensity({ analysis: graph.analysis, stems, instrumentStem }) : null;
    const r1 = instrumentStem && Object.hasOwn(R1_POLICY, instrumentStem) ? /** @type {R1Policy} */ (R1_POLICY[instrumentStem]) : 'inst+rate';
    this.#stats = graph ? sectionStats(graph, { r1, rates: navRates(graph.analysis?.intensity, instrumentStem) }) : { qualifies: [], activeFrac: null };
    this.#resetRun();
    this.#lastAuto = null;
    this.#neutral = true;
  }

  #resetRun() {
    this.#lines = [];
    this.#own = [];
    this.#occ = { section: -1, extensions: 0 };
    this.#r2 = null;
    this.#sinceExplicit = Infinity;
    this.#explicitT = -Infinity;
    this.#lastDecision = '';
  }

  // ------------------------------------------------------------------ inputs

  /** A FollowLevel (10 Hz) with the player's position (`x` or `bar`, see IntensityFollower). @param {LevelSample} s */
  onLevel(s) {
    this.#intensity?.onLevel(s);
  }

  /** A FollowerUpdate (50 Hz). @param {FollowerUpdate} u */
  onUpdate(u) {
    if (!u || !Number.isFinite(u.tCap)) return;
    const prev = this.#latest;
    if (!prev || u.tCap - prev.tCap > IMPROV.coverGapS || u.tCap < prev.tCap) {
      this.#coverStart = u.tCap;
      this.#uCount = 0;
      this.#lastActiveT = -Infinity;
    }
    this.#latest = u;
    const active = isActive(u);
    const n = this.#ut.length;
    this.#ut[this.#uHead] = u.tCap;
    this.#ua[this.#uHead] = active ? 1 : 0;
    this.#uHead = (this.#uHead + 1) % n;
    this.#uCount = Math.min(n, this.#uCount + 1);
    if (active) {
      this.#lastActiveT = u.tCap;
      const r2 = this.#r2;
      if (r2 && !r2.released) {
        // R2: the gate opened → no further pass; an uncommitted one is cancelled.
        r2.released = true;
        this.#cancelOwn((o) => o.rule === 'R2', 'player-back');
        this.#decide({ t: u.tCap, bar: r2.cutBar, rule: 'R2', action: 'release', text: `Band: going on to ${r2.nextName}`, ok: true });
      }
    }
  }

  /**
   * An engine edge event (any owner).
   * @param {'committed'|'passed'|'cancelled'} type
   * @param {JumpEdge} edge
   */
  onEdge(type, edge) {
    if (!edge || !this.#graph) return;
    if (edge.kind === 'improv') {
      const o = this.#own.find((r) => r.id === edge.id)
        ?? this.#own.find((r) => r.id === null && Math.abs(r.cutX - edge.cutX) < 1e-3 && Math.abs(r.landX - edge.landX) < 1e-3);
      if (type === 'committed') {
        this.#patchLine(edge);
        this.#lastAuto = { cutBar: this.#barOfX(edge.cutX), landBar: this.#barOfX(edge.landX) };
        if (!o) return;
        if (o.id === null) o.id = edge.id;
        if (o.status !== 'committed') {
          o.status = 'committed';
          if (o.rule === 'R1') this.#occ.extensions++;
          if (o.rule === 'R2' && this.#r2) this.#r2.passes++;
        }
      } else if (o) {
        this.#own.splice(this.#own.indexOf(o), 1);
        if (type === 'cancelled' && o.rule === 'R2' && this.#r2 && this.#r2.passes === 0) this.#r2 = null;
      }
      return;
    }
    if (type !== 'committed') return;
    this.#patchLine(edge);
    if (NAV_EDGE_KINDS.includes(/** @type {any} */ (edge.kind))) {
      // An explicit jump (a cue, the section loop): no decision within 8 bar lines after it lands.
      this.#markExplicit(Number.isFinite(edge.tBar) ? /** @type {number} */ (edge.tBar) : -Infinity);
      this.#endR2('cue');
    }
  }

  /** The engine's transport changed. @param {string} state */
  onTransport(state) {
    if (state === 'paused' || state === 'stopped') {
      this.#resetRun();
      this.#intensity?.reset();
      this.#latest = null;
      this.#uCount = 0;
      this.#coverStart = Infinity;
      this.#lastActiveT = -Infinity;
    }
  }

  /**
   * A navigation cue was pressed: explicit cues always win. Cancels the improviser's uncommitted edges, ends an R2
   * vamp and restarts the 8-bar gap.
   * @param {string} cue
   */
  onCue(cue) {
    if (!NAV_CUES.includes(/** @type {any} */ (cue))) return;
    this.#sinceExplicit = 0;
    this.#cancelOwn(() => true, 'cue');
    this.#endR2('cue');
  }

  /**
   * Cancel the improviser's uncommitted edges and stop an R2 vamp (Improvise switched off, song closed).
   * @param {string} [reason]
   */
  cancelPending(reason = 'off') {
    this.#cancelOwn(() => true, reason);
    this.#endR2(reason);
  }

  /**
   * The engine's answer to a request returned by `onBar`.
   * @param {EdgeRequest} req
   * @param {{ ok: boolean, edge?: JumpEdge, reason?: string }} r
   */
  onRequestResult(req, r) {
    const o = this.#own.find((x) => x.status === 'requested' && x.cutBar === req.cutBar && x.landBar === req.landBar)
      ?? this.#own.find((x) => r?.ok && x.id === r.edge?.id);
    if (!o) {
      // The decision was withdrawn while its request resolved (a cue, Improvise off): cancel the edge it produced.
      const id = r?.ok ? r.edge?.id : undefined;
      if (id !== undefined) {
        try {
          this.#cancel((e) => e.id === id, 'withdrawn');
        } catch (err) {
          console.warn('improviser: cancelling an edge failed', err);
        }
      }
      return;
    }
    const t = this.#lines.at(-1)?.tBar ?? 0;
    if (r?.ok && r.edge) {
      if (o.id === null) o.id = r.edge.id;
      if (o.status === 'requested') o.status = 'ready';
      this.#decide({ t, bar: o.cutBar, rule: o.rule, action: o.rule === 'R1' ? 'extend' : 'vamp', text: o.text, ok: true,
        cutBar: o.cutBar, landBar: o.landBar, q: o.q, edgeId: r.edge.id });
      return;
    }
    this.#own.splice(this.#own.indexOf(o), 1);
    const reason = r?.reason ?? 'refused';
    this.#decide({ t, bar: o.cutBar, rule: o.rule, action: 'refused', text: '', ok: false, reason, cutBar: o.cutBar, landBar: o.landBar, q: o.q });
    if (o.rule === 'R2' && this.#r2) {
      if (this.#r2.passes === 0) this.#r2 = null;
      else this.#r2.released = true;
    }
  }

  // ------------------------------------------------------------------ decisions

  /**
   * A `bar-ahead` event: the improviser's decision for cutting at this bar line (R1, R2), or null.
   * @param {BarCtx} c
   * @returns {EdgeRequest|null}
   */
  onBar(c) {
    const g = this.#graph;
    if (!g || !c || !Number.isInteger(c.bar)) return null;
    const prev = this.#lines.at(-1) ?? null;
    this.#lines.push({ bar: c.bar, tBar: c.tBar, startBar: c.bar });
    if (this.#lines.length > 16) this.#lines.shift();
    // The bar that just ended at this line was played straight through when it started at the previous line.
    const contiguous = prev !== null && prev.startBar === c.bar - 1;

    if (c.cuesPending || c.loopOn) this.#markExplicit(c.tBar);
    else if (c.tBar > this.#explicitT + 1e-3 && this.#sinceExplicit !== Infinity) this.#sinceExplicit++;

    if (contiguous) {
      const s = g.sectionOfBar(c.bar - 1);
      if (s !== this.#occ.section) this.#occ = { section: s, extensions: 0 };
    }

    if (this.#r2) {
      const r = this.#r2Continue(c, contiguous);
      if (r !== undefined) return r;
    }
    if (!this.enabled) return null;
    if (c.cuesPending || c.loopOn || this.#sinceExplicit < IMPROV.explicitGapBars) return null;
    if (this.#own.length) return null;
    if (!contiguous || !g.hasJump || !g.hasSections) return null;
    const si = g.sectionOfBar(c.bar - 1);
    if (c.bar !== g.section(si).endBar) return null;
    return this.#r1(c, si) ?? this.#r2Start(c, si);
  }

  /**
   * R3: the band's intensity targets for this bar line, or null when nothing changes. With intensity follow off
   * (or follow mode not running) the targets go back to 0 dB once.
   * @param {BarCtx} c
   * @returns {(BarTargets & { gainsDb: Partial<Record<StemName, number>> })|null}
   */
  intensityTargets(c) {
    const f = this.#intensity;
    if (!f || !c) return null;
    const on = settingOf(this.#settings, 'intensityFollow') === true && Boolean(c.followOn);
    if (!on) {
      if (this.#neutral) return null;
      this.#neutral = true;
      f.resetLevel();
      this.#decide({ t: c.tBar, bar: c.bar, rule: 'R3', action: 'level', text: '', ok: true, level: 'mid' });
      return { intensity: f.intensity, level: 'mid', gainsDb: f.gainsFor('mid'), changed: true, target: 'mid' };
    }
    this.#neutral = false;
    const t = f.targetsForBar(c.bar, { tBar: c.tBar });
    if (!t.changed) return null;
    this.#decide({ t: c.tBar, bar: c.bar, rule: 'R3', action: 'level', text: LEVEL_TEXT[t.level], ok: true, level: t.level });
    return t;
  }

  /** @param {BarCtx} c @param {boolean} contiguous @returns {EdgeRequest|null|undefined} undefined = not an R2 matter */
  #r2Continue(c, contiguous) {
    const r2 = /** @type {NonNullable<typeof this.#r2>} */ (this.#r2);
    if (c.bar < r2.landBar || c.bar > r2.cutBar) {
      this.#r2 = null; // playback has left the vamp
      return undefined;
    }
    if (c.bar !== r2.cutBar || !contiguous) return undefined;
    const g = /** @type {BarGraph} */ (this.#graph);
    if (r2.released) {
      this.#r2 = null;
      return null;
    }
    const ownBusy = this.#own.some((o) => o.status !== 'committed' || o.rule !== 'R2');
    if (!this.enabled || c.cuesPending || c.loopOn || ownBusy) {
      this.#endR2(this.enabled ? 'cue' : 'off');
      return null;
    }
    const u = this.#latest;
    const fresh = u !== null && c.now - u.tCap <= IMPROV.staleS;
    if (!c.followOn || !fresh || u.state !== 'SILENT') {
      r2.released = true;
      this.#r2 = null;
      this.#decide({ t: c.tBar, bar: c.bar, rule: 'R2', action: 'release', text: `Band: going on to ${r2.nextName}`, ok: true });
      return null;
    }
    const committed = r2.passes;
    if (committed >= IMPROV.r2MaxPasses) {
      this.#r2 = null;
      this.#decide({ t: c.tBar, bar: c.bar, rule: 'R2', action: 'give-up', text: 'Band: going on without you', ok: true });
      return null;
    }
    const q = g.quality(r2.cutBar, r2.landBar);
    if (!(q <= IMPROV.qMax)) {
      this.#r2 = null;
      return null;
    }
    return this.#request('R2', r2.cutBar, r2.landBar, q, `Band: waiting for you (looping ${barsText(r2.landBar, r2.cutBar)}, pass ${committed + 1})`);
  }

  /** R1 at the end of section `si`. @param {BarCtx} c @param {number} si @returns {EdgeRequest|null} */
  #r1(c, si) {
    const g = /** @type {BarGraph} */ (this.#graph);
    const s = g.section(si);
    if (!this.#stats.qualifies[si]) return null;
    if (this.#occ.section !== si || this.#occ.extensions >= IMPROV.r1MaxExtensions) return null;
    const last = this.#lines.at(-2);
    if (!last || last.startBar !== s.endBar - 1) return null;
    const u = this.#latest;
    if (!u || c.now - u.tCap > IMPROV.staleS) return null;
    if (!(u.state === 'TRACK' || (u.state === 'LOST' && u.lostCause === 'a'))) return null;
    const t0 = last.tBar + (c.rtS ?? 0);
    const frac = this.#activeFraction(t0, Math.max(c.now, t0));
    if (!(frac >= IMPROV.r1ActiveUpdates)) return null;
    if (!(this.intensity >= IMPROV.r1MinIntensity)) return null;
    for (const land of r1Landings(s)) {
      const q = g.quality(s.endBar, land);
      if (!(q <= IMPROV.qMax)) continue;
      if (this.#lastAuto && this.#lastAuto.cutBar === s.endBar && this.#lastAuto.landBar === land) continue; // R4
      const whole = land === s.startBar;
      const what = s.label === 'inst' ? 'the solo section' : s.name;
      const text = whole ? `Band: repeating ${what}` : `Band: repeating the last ${s.endBar - land} bars of ${what}`;
      return this.#request('R1', s.endBar, land, q, text);
    }
    return null;
  }

  /** R2 at the end of section `si`. @param {BarCtx} c @param {number} si @returns {EdgeRequest|null} */
  #r2Start(c, si) {
    const g = /** @type {BarGraph} */ (this.#graph);
    const act = this.#stats.activeFrac;
    if (!c.followOn || !act) return null;
    const s = g.section(si);
    const E = s.endBar;
    const n = IMPROV.r2Bars;
    if (si + 1 >= g.sections.length || E - s.startBar < n) return null;
    const next = g.section(si + 1);
    if (!(act[next.startBar] >= IMPROV.r2NextActiveFrac)) return null;
    for (let b = E - n; b < E; b++) if (!(act[b] >= IMPROV.r2RefActiveFrac)) return null; // a tacet there is normal
    // The player has been SILENT for the whole of those bars (as heard: line time + round trip).
    const first = this.#lines.at(-1 - n);
    if (!first || first.startBar !== E - n) return null;
    for (let k = 1; k < n; k++) if (this.#lines.at(-1 - n + k)?.startBar !== E - n + k) return null;
    const t0 = first.tBar + (c.rtS ?? 0);
    const u = this.#latest;
    if (!u || c.now - u.tCap > IMPROV.staleS || u.state !== 'SILENT') return null;
    if (this.#coverStart > t0 || this.#lastActiveT > t0 + IMPROV.r2SlackS) return null;
    const q = g.quality(E, E - n);
    if (!(q <= IMPROV.qMax)) return null;
    if (this.#lastAuto && this.#lastAuto.cutBar === E && this.#lastAuto.landBar === E - n) return null; // R4
    this.#r2 = { section: si, cutBar: E, landBar: E - n, nextName: next.name, passes: 0, released: false };
    return this.#request('R2', E, E - n, q, `Band: waiting for you (looping ${barsText(E - n, E)})`);
  }

  /**
   * @param {'R1'|'R2'} rule @param {number} cutBar @param {number} landBar @param {number} q @param {string} text
   * @returns {EdgeRequest}
   */
  #request(rule, cutBar, landBar, q, text) {
    const g = /** @type {BarGraph} */ (this.#graph);
    const xf = xfadeFor(q);
    this.#own.push({ rule, cutBar, landBar, cutX: g.grid.barStart(cutBar), landX: g.grid.barStart(landBar), q, text, id: null, status: 'requested' });
    return { kind: 'improv', cutBar, landBar, quality: q, xfadeS: xf.xfadeS, stemPolicy: xf.stemPolicy };
  }

  // ------------------------------------------------------------------ helpers

  /** @param {number} t */
  #markExplicit(t) {
    this.#explicitT = Math.max(this.#explicitT, t);
    this.#sinceExplicit = 0;
  }

  /** @param {string} reason */
  #endR2(reason) {
    const r2 = this.#r2;
    if (!r2) return;
    this.#r2 = null;
    this.#cancelOwn((o) => o.rule === 'R2', reason);
    if (!r2.released) this.#decide({ t: this.#lines.at(-1)?.tBar ?? 0, bar: r2.cutBar, rule: 'R2', action: 'stop', text: '', ok: true, reason });
  }

  /** Cancel own uncommitted edges matching `pred`. @param {(o: OwnEdge) => boolean} pred @param {string} reason */
  #cancelOwn(pred, reason) {
    const ids = new Set(this.#own.filter((o) => o.status !== 'committed' && pred(o) && o.id !== null).map((o) => /** @type {string} */ (o.id)));
    // Requests still resolving are dropped here; `onRequestResult` cancels their edges when they come back.
    this.#own = this.#own.filter((o) => !(o.status === 'requested' && pred(o)));
    if (!ids.size) return;
    let out = [];
    try {
      out = this.#cancel((e) => ids.has(e.id), reason) ?? [];
    } catch (err) {
      console.warn('improviser: cancelling an edge failed', err);
    }
    const gone = new Set(out.map((e) => e.id));
    this.#own = this.#own.filter((o) => !(o.id !== null && gone.has(o.id)));
  }

  /** Mark the bar-line event at an edge's cut: the bar that started there is the landing bar. @param {JumpEdge} edge */
  #patchLine(edge) {
    if (!Number.isFinite(edge.tBar)) return;
    const g = /** @type {BarGraph} */ (this.#graph);
    for (let i = this.#lines.length - 1; i >= 0; i--) {
      const l = this.#lines[i];
      if (Math.abs(l.tBar - /** @type {number} */ (edge.tBar)) < 0.05 && Math.abs(g.grid.barStart(l.bar) - edge.cutX) < 0.01) {
        l.startBar = this.#barOfX(edge.landX);
        return;
      }
    }
  }

  /** Bar line nearest to song second x. @param {number} x */
  #barOfX(x) {
    const grid = /** @type {BarGraph} */ (this.#graph).grid;
    const { bar, frac } = grid.barAt(x + 1e-6);
    return frac > 0.5 ? bar + 1 : Math.max(0, bar);
  }

  /** Fraction of follower updates in [t0, t1] that show the player active (NaN with fewer than 5). @param {number} t0 @param {number} t1 */
  #activeFraction(t0, t1) {
    const n = this.#ut.length;
    let total = 0;
    let act = 0;
    for (let k = 1; k <= this.#uCount; k++) {
      const i = (this.#uHead - k + n) % n;
      const t = this.#ut[i];
      if (t < t0) break;
      if (t > t1) continue;
      total++;
      act += this.#ua[i];
    }
    return total >= 5 ? act / total : NaN;
  }

  /** @param {Omit<Decision, 'intensity'>} d */
  #decide(d) {
    const entry = /** @type {Decision} */ ({ ...d, intensity: this.intensity });
    this.#log.push(entry);
    if (this.#log.length > IMPROV.logMax) this.#log.splice(0, this.#log.length - IMPROV.logMax);
    if (entry.text) this.#lastDecision = entry.text;
    console.debug('improviser:', entry.rule, entry.action, entry.text || entry.reason || '');
    for (const fn of this.#listeners) {
      try {
        fn(entry);
      } catch (err) {
        console.warn('improviser: a decision listener failed', err);
      }
    }
  }
}

/**
 * R1's landings for a section, best first: its start (≤ 8 bars) or its last 4-bar phrase (> 8 bars: the last
 * phrase start, counted from the section start, with at least 4 bars left), then the other phrase starts of the
 * section closest to its end first: those with a whole phrase left, then those with at least 2 bars left. R4 makes
 * the second extension take the next landing, so a 12-bar solo repeats its last 4 bars, then its last 8.
 * @param {{ startBar: number, endBar: number }} s
 * @returns {number[]}
 */
export function r1Landings(s) {
  const len = s.endBar - s.startBar;
  /** @type {number[]} */
  const starts = [];
  for (let p = s.startBar; s.endBar - p >= MIN_JUMP_BARS; p += PHRASE_BARS) starts.push(p);
  const full = starts.filter((p) => s.endBar - p >= PHRASE_BARS).reverse();
  const tails = starts.filter((p) => s.endBar - p < PHRASE_BARS);
  const primary = len > IMPROV.r1LongSectionBars && full.length ? full[0] : s.startBar;
  const out = [primary];
  for (const p of [...full, ...tails]) if (!out.includes(p)) out.push(p);
  return out;
}

/**
 * Per-section facts R1 and R2 need: whether R1 may act on each section, and the per-bar reference activity. `r1`
 * is the player's stem's policy (`R1_POLICY`): 'off' → no section, 'inst' → only sections labelled `inst`,
 * 'inst+rate' → `inst` sections and, any label but `unknown`, the busy ones (activity and top-quartile onset rate).
 * The activity R2 reads is the same for every policy. `rates` are the player's stem's (`navRates`).
 * @param {BarGraph} g
 * @param {{ r1?: R1Policy, rates?: import('../contracts/types.js').PartRates|null }} [o]
 */
export function sectionStats(g, { r1 = 'inst+rate', rates = null } = {}) {
  const act = rates?.activeFrac.map((v) => (Number.isFinite(v) ? Number(v) : NaN)) ?? null;
  const rate = rates?.onsetRate.map((v) => (Number.isFinite(v) ? Number(v) : NaN)) ?? null;
  /** @type {number[]} */
  const playing = [];
  if (rate) for (let b = 0; b < rate.length; b++) if (rate[b] > 0 && (!act || act[b] >= IMPROV.r2RefActiveFrac)) playing.push(rate[b]);
  const q75 = playing.length ? percentile(playing, IMPROV.r1RateQuantile) : NaN;
  const med = playing.length ? percentile(playing, 0.5) : NaN;
  const qualifies = g.hasSections ? g.sections.map((s) => {
    if (r1 === 'off' || s.label === 'unknown') return false;
    if (s.label === 'inst') return true;
    if (r1 === 'inst' || !act || !rate || !Number.isFinite(q75)) return false;
    let a = 0;
    let r = 0;
    let n = 0;
    for (let b = s.startBar; b < s.endBar; b++) {
      a += Number.isFinite(act[b]) ? act[b] : 0;
      r += Number.isFinite(rate[b]) ? rate[b] : 0;
      n++;
    }
    // In the top quartile: at least the 75th percentile and above the median (with equal rates nothing is).
    return n > 0 && a / n >= IMPROV.r1ActiveFrac && r / n >= q75 && r / n > med;
  }) : [];
  return { qualifies, activeFrac: act };
}

// ====================================================================== wiring (browser)

/** How long a decision stays in `store.improv.lastDecision` (ms) unless the band is still waiting. */
export const DECISION_SHOW_MS = 8000;

/**
 * Register `ctx.services.improviser`: drive the Improviser from the engine's `bar-ahead` and edge events and from
 * `ctx.services.follow.onLevel/onUpdate`, request its edges, apply the intensity gains, and write `store.improv`.
 * @param {AppContext} ctx
 */
export function install(ctx) {
  const services = /** @type {any} */ (ctx.services);
  const session = services.session ?? null;
  const { store, settings, bus } = ctx;
  /** @type {any} */
  let engine = null;
  /** @type {(() => void)[]} */
  let unwire = [];
  /** @type {any} */
  let shownTimer = null;

  const improviser = new Improviser({
    settings,
    cancel: (pred, reason) => (engine ? engine.cancelEdges((/** @type {JumpEdge} */ e) => e.kind === 'improv' && pred(e), reason) : []),
  });

  /** The calibrated round trip (s), 0 when unknown. */
  const rtS = () => {
    const cal = services.calibration?.current ?? store.get('calibration');
    const f = Number(cal?.rttFrames);
    const sr = Number(cal?.sampleRate) || 44100;
    return Number.isFinite(f) && f > 0 ? f / sr : 0;
  };
  const followOn = () => Boolean(services.follow?.enabled ?? store.get('follow')?.enabled);

  let published = '';
  const publish = () => {
    const v = {
      enabled: settings.get('improvise') === true,
      intensity: Math.round(improviser.intensity * 1000) / 1000,
      lastDecision: improviser.lastDecision,
      level: improviser.level,
      intensityFollow: settings.get('intensityFollow') === true,
    };
    const key = JSON.stringify(v);
    if (key === published) return;
    published = key;
    store.set('improv', v);
  };

  /** Keep a decision visible for DECISION_SHOW_MS (longer while the band waits), then clear it. */
  const showDecision = () => {
    if (shownTimer !== null) clearTimeout(shownTimer);
    const tick = () => {
      shownTimer = null;
      if (improviser.waiting) {
        shownTimer = setTimeout(tick, DECISION_SHOW_MS);
        return;
      }
      improviser.clearDecision();
      publish();
    };
    shownTimer = setTimeout(tick, DECISION_SHOW_MS);
  };
  improviser.onDecision((d) => {
    if (d.text) showDecision();
    publish();
  });

  /** @param {Partial<Record<StemName, number>>} gainsDb @param {number} t @param {number} rampS */
  const setGains = (gainsDb, t, rampS) => {
    try {
      engine?.setIntensity(gainsDb, t, rampS);
    } catch (err) {
      console.warn('improviser: setting the intensity failed', err);
    }
  };
  /** Back to 0 dB now: at once when stopped, over half a second while playing (a new analysis mid-song). */
  const neutralNow = () => {
    const f = improviser.intensityFollower;
    if (!engine || !f) return;
    setGains(f.gainsFor('mid'), engine.context?.currentTime ?? 0, engine.state === 'playing' ? 0.5 : 0.02);
  };

  /** @param {{ bar: number, tBar: number, x: number }} d */
  const onBarAhead = (d) => {
    if (!engine || !session?.loaded) return;
    const cues = store.get('cues');
    const c = {
      bar: d.bar, tBar: d.tBar, x: d.x, now: engine.context?.currentTime ?? d.tBar - 0.6,
      followOn: followOn(),
      cuesPending: Boolean(cues?.vamping) || (Array.isArray(cues?.pending) && cues.pending.length > 0),
      loopOn: Boolean(store.get('loop')?.enabled),
      rtS: rtS(),
    };
    const req = improviser.onBar(c);
    if (req) {
      const eng = engine;
      queueMicrotask(() => {
        eng.requestEdge(req).then(
          (/** @type {any} */ r) => improviser.onRequestResult(req, r),
          (/** @type {any} */ err) => {
            console.warn('improviser: an edge request failed', err);
            improviser.onRequestResult(req, { ok: false, reason: 'error' });
          },
        );
      });
    }
    const t = improviser.intensityTargets(c);
    if (t) {
      const grid = session.grid;
      const rate = Number(engine.timeMap?.at?.(d.tBar)?.rate) || 1;
      const barLen = grid ? grid.barLenAt(d.x) : 2;
      setGains(t.gainsDb, d.tBar, (0.5 * barLen) / rate);
    }
    publish();
  };

  const detach = () => {
    for (const f of unwire) f();
    unwire = [];
    engine = null;
  };
  /** @param {any} eng */
  const attach = (eng) => {
    if (eng === engine) return;
    detach();
    engine = eng;
    if (!eng) return;
    /** @type {[string, (e: Event) => void][]} */
    const handlers = [
      [ENGINE_EV.BAR_AHEAD, (e) => onBarAhead(/** @type {CustomEvent} */ (e).detail)],
      [ENGINE_EV.EDGE_COMMITTED, (e) => improviser.onEdge('committed', /** @type {CustomEvent} */ (e).detail?.edge)],
      [ENGINE_EV.EDGE_PASSED, (e) => improviser.onEdge('passed', /** @type {CustomEvent} */ (e).detail?.edge)],
      [ENGINE_EV.EDGE_CANCELLED, (e) => improviser.onEdge('cancelled', /** @type {CustomEvent} */ (e).detail?.edge)],
      [ENGINE_EV.TRANSPORT, (e) => {
        const state = /** @type {CustomEvent} */ (e).detail?.state;
        improviser.onTransport(state);
        if (state === 'paused' || state === 'stopped') neutralNow();
        publish();
      }],
    ];
    for (const [name, fn] of handlers) eng.addEventListener(name, fn);
    unwire.push(() => { for (const [name, fn] of handlers) eng.removeEventListener(name, fn); });
  };

  const songChanged = () => {
    improviser.cancelPending('song');
    neutralNow();
    const grid = session?.loaded ? session.grid : null;
    const analysis = session?.loaded ? session.analysis : null;
    const graph = grid && analysis ? new BarGraph(analysis, grid) : null;
    improviser.setGraph(graph, { stems: session?.stems ?? [], instrumentStem: session?.instrumentStem ?? null });
    attach(graph ? session.engine : null);
    publish();
  };

  on(bus, EV.SONG_OPENED, songChanged);
  on(bus, EV.SONG_CLOSED, songChanged);
  // Stage B finishing (a repair) or a regrid replaces the analysis: new graph, intensity data and section stats.
  session?.addEventListener?.('analysis', songChanged);
  on(bus, EV.CUE, (/** @type {any} */ d) => {
    if (d && NAV_CUES.includes(d.cue) && d.phase !== 'hold-end') improviser.onCue(d.cue);
  });

  const follow = services.follow ?? null;
  follow?.onUpdate?.((/** @type {FollowerUpdate} */ u) => improviser.onUpdate(u));
  follow?.onLevel?.((/** @type {FollowLevel} */ l) => {
    if (!engine || !session?.loaded || engine.state !== 'playing' || !l || !Number.isFinite(l.tCap)) return;
    const at = engine.timeMap?.at?.(l.tCap - rtS());
    if (!at?.active || !Number.isFinite(at.x)) return;
    const grid = session.grid;
    const rate = Number(at.rate) || 1;
    improviser.onLevel({ ...l, x: at.x, rate, barS: grid ? grid.barLenAt(at.x) / rate : undefined });
    publish();
  });

  settings.subscribe?.('improvise', (/** @type {boolean} */ v) => {
    if (!v) improviser.cancelPending('off');
    publish();
  });
  settings.subscribe?.('intensityFollow', (/** @type {boolean} */ v) => {
    if (!v && engine?.state !== 'playing') neutralNow();
    publish();
  });

  services.improviser = {
    improviser,
    /** Every decision so far (bench log). */
    get log() { return improviser.log; },
    /** The player's intensity I and the band's level. */
    get intensity() { return improviser.intensity; },
    get level() { return improviser.level; },
    /** @param {(d: Decision) => void} fn @returns {() => void} */
    onDecision: (fn) => improviser.onDecision(fn),
  };
  publish();
}

/**
 * Bind and un-hide `#improvise` (↔ settings.improvise) and `#intensity-follow` (↔ settings.intensityFollow), both
 * wa-switch, and show the band's level I from `store.improv.intensity` in the `#band-intensity` meter.
 * The Stems footer is shown here, not in the markup: `#mixer-footer` only gets `slot="footer"` when it is un-hidden,
 * because a wa-card draws its footer bar for any slotted footer child, hidden or not.
 * @param {AppContext} ctx
 */
export function mount(ctx) {
  const doc = globalThis.document;
  if (!doc) return;
  const { settings, store } = ctx;
  for (const [id, key] of /** @type {[string, string][]} */ ([['improvise', 'improvise'], ['intensity-follow', 'intensityFollow']])) {
    // A wa-switch keeps its state in `checked` (its `value` is always 'on') and fires `change` after it updates.
    const el = /** @type {any} */ (doc.getElementById(id));
    if (!el) continue;
    el.checked = settings.get(/** @type {any} */ (key)) === true;
    el.addEventListener('change', () => settings.set(/** @type {any} */ (key), el.checked === true));
    settings.subscribe?.(/** @type {any} */ (key), (/** @type {boolean} */ v) => { el.checked = v === true; });
    el.hidden = false;
  }
  const intensity = /** @type {any} */ (doc.getElementById('intensity-follow'));
  const improvise = /** @type {any} */ (doc.getElementById('improvise'));
  const row = doc.getElementById('band-intensity-row');
  const onSong = (/** @type {any} */ song) => {
    const noStems = song?.mixOnly === true;
    const noBars = /** @type {any} */ (ctx.services).session?.noBars === true;
    for (const [el, why] of [[improvise, noBars ? NO_BARS : ''], [intensity, noStems ? NEEDS_STEMS : '']]) {
      if (el) Object.assign(el, { disabled: Boolean(why), hint: why });
    }
    // The meter sits in a class-less wrapper with its label; the wrapper is what hides.
    if (row) row.hidden = noStems;
  };
  store.subscribe('song', onSong);
  onSong(store.get('song'));
  const footer = doc.getElementById('mixer-footer');
  if (footer) {
    // Slot and hidden change together (a hidden wrapper must also lose the slot again, or the bar comes back).
    footer.slot = 'footer';
    footer.hidden = false;
  }
  const meter = /** @type {HTMLMeterElement|null} */ (doc.getElementById('band-intensity'));
  if (meter) {
    const render = () => {
      const v = Number(store.get('improv')?.intensity);
      const value = Number.isFinite(v) ? v : 0;
      if (meter.value !== value) meter.value = value;
    };
    store.subscribe('improv', render);
    render();
  }
}
