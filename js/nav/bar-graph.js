// BarGraph: bar-line jump qualities and cue targets over an Analysis (ARCHITECTURE.md §2.13, §9.1–9.2;
// the jump graph itself is [ANA §5.3–5.5], built by S5).
//
// - `quality(cutBar, landBar)` is q = Dseam/τ × factor of the seam that cuts at the bar line `cutBar` (the start
//   of that bar; nBars = the song end) and lands on the bar line `landBar`:
//     · the analysis has no jump graph: 1 for every valid pair (§9.2);
//     · a listed edge or a cue table entry (againQ, nextQ, outQ, vampQ) gives its value (null = Infinity);
//     · a hard rule the graph shows directly (fewer than 2 bars apart, different beat counts) gives Infinity;
//     · any other pair is "unlisted": the graph keeps only seams with q ≤ 1 (and at most the best few per cut
//       bar), so an unlisted seam is either above 1 or lost to that cap; its q is unknown either way. It gets
//       Q_UNLISTED, which puts it in the explicit-cue tier (120 ms, drums ducked), and automatic moves (N3,
//       which needs q ≤ 1) never use it.
// - `xfadeFor(q)` is the §9.2 policy: ≤ 0.5 → 30 ms, all stems crossfade; ≤ 1 → 60 ms; above 1 (Infinity
//   included: explicit cues are always allowed) → 120 ms with `drums: 'duck'`. Stems that the policy does not
//   name crossfade (`stemPolicy` is a Partial record).
// - The target helpers return `{cutBar, landBar, q, from, to}` (`from` = the section being left, `to` = the
//   section the jump lands in) or a marker object (`already`, `end`, null) that the cue router turns into a
//   message. They know nothing about time; the router's late-cue policy (§9.1) and the engine's reachable bar
//   line (`earliestCutBar`) decide which bar line is actually used.
//
// Pure module: no window, document, navigator or Web Audio.

import { Grid } from '../contracts/grid.js';

/** @typedef {import('../contracts/types.js').Analysis} Analysis */
/** @typedef {import('../contracts/types.js').Section} Section */
/** @typedef {import('../contracts/types.js').StemName} StemName */
/** @typedef {Partial<Record<StemName, 'xfade'|'duck'>>} StemPolicy */
/** @typedef {'seamless'|'good'|'explicit'|'forbidden'} Tier */
/**
 * @typedef {{ cutBar: number, landBar: number, q: number, from: number, to: number }} Target
 *   `from`/`to`: section indices (the section being left, the section the jump lands in)
 * @typedef {{ already: true, cutBar: number, from: number, to: number }} Already
 *   the cue's bar line is the section end anyway: nothing changes ("Already going to Chorus 2")
 * @typedef {{ end: true, from: number }} EndNow  `out` inside the outro: end the song
 */

/** Crossfade per quality tier (§9.2), seconds. */
export const XFADE_S = Object.freeze({ seamless: 0.03, good: 0.06, explicit: 0.12 });
/** Upper q bound of the seamless and good tiers (§9.2, [ANA §5.3]). */
export const Q_TIER = Object.freeze({ seamless: 0.5, good: 1 });
/** q of a seam the graph does not list and no cue table covers (above 1: the explicit-cue tier). */
export const Q_UNLISTED = 1.5;
/** Bars per phrase for `nextQuantize: 'phrase'` (§9.1, [ANA §5.4]). */
export const PHRASE_BARS = 4;
/** Vamp lengths that have a `vampQ` table ([ANA §5.4]). */
export const VAMP_BARS = Object.freeze([1, 2, 4]);
/** Minimum distance in bars between cut and landing ([ANA §5.3] hard rule). */
export const MIN_JUMP_BARS = 2;

/**
 * The §9.2 transition policy for a quality.
 * @param {number} q
 * @returns {{ xfadeS: number, stemPolicy: StemPolicy, tier: Tier }}
 */
export function xfadeFor(q) {
  const v = typeof q === 'number' && !Number.isNaN(q) ? q : Q_UNLISTED;
  if (v <= Q_TIER.seamless) return { xfadeS: XFADE_S.seamless, stemPolicy: {}, tier: 'seamless' };
  if (v <= Q_TIER.good) return { xfadeS: XFADE_S.good, stemPolicy: {}, tier: 'good' };
  return { xfadeS: XFADE_S.explicit, stemPolicy: { drums: 'duck' }, tier: v === Infinity ? 'forbidden' : 'explicit' };
}

/** @param {unknown} v @returns {number} null/undefined → Infinity */
const qOf = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : Infinity);

export class BarGraph {
  /** @type {Analysis} */ #analysis;
  /** @type {Grid} */ #grid;
  /** @type {readonly Section[]} */ #sections;
  /** @type {any} */ #jump;
  /** @type {Map<string, number>} `${from}>${to}` → q */ #edges = new Map();
  #outro = -1;

  /**
   * @param {Analysis} analysis
   * @param {Grid} [grid] the session's Grid for this analysis (built when omitted)
   */
  constructor(analysis, grid) {
    if (!analysis || typeof analysis !== 'object') throw new TypeError('BarGraph: analysis required');
    this.#analysis = analysis;
    this.#grid = grid ?? new Grid(analysis);
    const nBars = this.#grid.nBars;
    // Without sections the whole song is one section (Grid.phraseBoundaryAfter does the same).
    this.#sections = this.#grid.nSections
      ? this.#grid.sections
      : [/** @type {Section} */ ({ i: 0, startBar: 0, endBar: nBars, start: 0, end: this.#grid.duration, label: 'unknown', group: 'A', name: 'Song' })];
    const jump = analysis.jump;
    this.#jump = jump && typeof jump === 'object' ? jump : null;
    for (const e of this.#jump?.edges ?? []) {
      if (!Number.isInteger(e?.from) || !Number.isInteger(e?.to)) continue;
      this.#edges.set(`${e.from}>${e.to}`, qOf(e.q));
    }
    // Outro target [ANA §5.4]: the last section labelled outro, else the last section that is not silence
    // (fix round 4, the rule of jumpgraph.js `outroSectionIndex`, so outQ and this target agree), else the
    // last section, else the last 2 bars.
    for (let i = this.#sections.length - 1; i >= 0; i--) {
      if (this.#sections[i].label === 'outro') { this.#outro = i; break; }
    }
    for (let i = this.#sections.length - 1; this.#outro < 0 && i >= 0; i--) {
      if (this.#sections[i].label !== 'silence') this.#outro = i;
    }
    if (this.#outro < 0) this.#outro = this.#sections.length - 1;
  }

  /** The analysis this graph was built from. */
  get analysis() { return this.#analysis; }
  /** The grid this graph was built with. */
  get grid() { return this.#grid; }
  /** True when the analysis has a jump graph (stage B done); otherwise every bar-line edge has q = 1. */
  get hasJump() { return this.#jump !== null; }
  get nBars() { return this.#grid.nBars; }
  /** Sections used for targets (a single "Song" section when the analysis has none). */
  get sections() { return this.#sections; }
  /** True when the analysis has sections (false: `sections` is the single synthetic "Song" section). */
  get hasSections() { return this.#grid.nSections > 0; }

  /** @param {number} i */
  section(i) { return this.#sections[i]; }

  /**
   * Index of the section containing bar `bar` (a pickup bar −1 belongs to section 0; bars past the end
   * to the last section).
   * @param {number} bar
   */
  sectionOfBar(bar) {
    if (this.#grid.nSections) return Math.max(0, this.#grid.sectionAtBar(Math.max(0, bar)));
    return 0;
  }

  /** The outro target: `{section, startBar}` (§9.1 `out`, [ANA §5.4]). */
  outroTarget() {
    const s = this.#sections[this.#outro];
    const nBars = this.#grid.nBars;
    if (!this.#grid.nSections) return { section: 0, startBar: Math.max(0, nBars - 2) };
    return { section: this.#outro, startBar: s.startBar };
  }

  /**
   * First phrase boundary at or after bar line `line`, inside the section that bar `line − 1` belongs to
   * (multiples of PHRASE_BARS from its start, capped at its end).
   * @param {number} line
   */
  phraseLineAtOrAfter(line) {
    const s = this.#sections[this.sectionOfBar(line - 1)];
    if (line <= s.startBar) return s.startBar;
    const k = Math.ceil((line - s.startBar) / PHRASE_BARS);
    return Math.min(s.startBar + k * PHRASE_BARS, s.endBar);
  }

  /**
   * Quality q of the seam cutBar → landBar (see the header for the rules).
   * @param {number} cutBar bar line of the cut (1 … nBars)
   * @param {number} landBar bar line of the landing (0 … nBars − 1)
   * @returns {number}
   */
  quality(cutBar, landBar) {
    const nBars = this.#grid.nBars;
    if (!Number.isInteger(cutBar) || !Number.isInteger(landBar) || cutBar < 1 || cutBar > nBars || landBar < 0 || landBar >= nBars) {
      return Infinity;
    }
    if (!this.#jump) return 1;
    const listed = this.#edges.get(`${cutBar}>${landBar}`);
    if (listed !== undefined) return listed;
    const table = this.#tableQ(cutBar, landBar);
    if (table !== undefined) return table;
    if (Math.abs(cutBar - landBar) < MIN_JUMP_BARS) return Infinity;
    // Equal beat counts ([ANA §5.3]): compare the bar after the cut with the landing bar.
    if (cutBar < nBars && this.#grid.bar(cutBar).beatCount !== this.#grid.bar(landBar).beatCount) return Infinity;
    if (cutBar > 0 && landBar > 0 && this.#grid.bar(cutBar - 1).beatCount !== this.#grid.bar(landBar - 1).beatCount) return Infinity;
    return Q_UNLISTED;
  }

  /**
   * The cue-table value of a seam when a table covers it (undefined otherwise; null entries → Infinity).
   * @param {number} c @param {number} l
   * @returns {number|undefined}
   */
  #tableQ(c, l) {
    const j = this.#jump;
    const secs = this.#sections;
    const nBars = this.#grid.nBars;
    if (this.#grid.nSections) {
      // againQ[s]: end of section s → its start.
      if (Array.isArray(j.againQ)) {
        for (let k = 0; k < secs.length; k++) if (secs[k].endBar === c && secs[k].startBar === l) return qOf(j.againQ[k]);
      }
      // nextQ[c]: c → start of the section after the one containing bar c.
      if (c < nBars && Array.isArray(j.nextQ)) {
        const si = this.sectionOfBar(c);
        if (si + 1 < secs.length && secs[si + 1].startBar === l) return qOf(j.nextQ[c]);
      }
    }
    // outQ[c]: c → the outro target.
    if (c < nBars && Array.isArray(j.outQ) && l === this.outroTarget().startBar) return qOf(j.outQ[c]);
    // vampQ[n][l]: l + n → l, for bar groups aligned to their section start that fit in it.
    const n = c - l;
    const table = j.vampQ?.[n];
    if (VAMP_BARS.includes(n) && Array.isArray(table)) {
      const s = secs[this.sectionOfBar(l)];
      if ((l - s.startBar) % n === 0 && l + n <= s.endBar) return qOf(table[l]);
    }
    return undefined;
  }

  /**
   * §9.2 policy for a quality.
   * @param {number} q
   */
  xfadeFor(q) { return xfadeFor(q); }

  /** @param {number} cutBar @param {number} landBar @param {number} from @param {number} to @returns {Target} */
  #target(cutBar, landBar, from, to) {
    return { cutBar, landBar, q: this.quality(cutBar, landBar), from, to };
  }

  /**
   * `again`: repeat the section that contains `bar` (cut at its end, land at its start).
   * @param {number} bar the bar being played
   * @returns {Target}
   */
  againTarget(bar) {
    const si = this.sectionOfBar(bar);
    const s = this.#sections[si];
    return this.#target(s.endBar, s.startBar, si, si);
  }

  /**
   * `next`: leave the section that bar `line − 1` belongs to at bar line `line` (bar mode) or at the first
   * phrase boundary at or after it (phrase mode), landing on the start of the following section.
   * @param {number} line the first bar line after the press (or the reachable one)
   * @param {'bar'|'phrase'} [quantize]
   * @returns {Target|Already|null} null when there is no following section
   */
  nextTarget(line, quantize = 'bar') {
    const si = this.sectionOfBar(line - 1);
    const s = this.#sections[si];
    if (si + 1 >= this.#sections.length) return null;
    const cut = quantize === 'phrase' ? this.phraseLineAtOrAfter(line) : line;
    if (cut >= s.endBar) return { already: true, cutBar: s.endBar, from: si, to: si + 1 };
    return this.#target(cut, this.#sections[si + 1].startBar, si, si + 1);
  }

  /**
   * `previous` at bar line `cutBar`: back to the start of the section being played if more than 2 of its
   * bars will have played by then, else to the start of the section before it (§9.1).
   * @param {number} cutBar
   * @returns {Target}
   */
  previousTarget(cutBar) {
    const si = this.sectionOfBar(cutBar - 1);
    const s = this.#sections[si];
    const played = cutBar - s.startBar;
    const to = played > 2 || si === 0 ? si : si - 1;
    return this.#target(cutBar, this.#sections[to].startBar, si, to);
  }

  /**
   * `vamp`: the bar group of `n` bars that contains `bar`, aligned to the start of its section and cut
   * short at the section end. The loop edge cuts at the group end and lands on its start.
   * @param {number} bar
   * @param {number} n 1, 2 or 4
   * @returns {Target}
   */
  vampRange(bar, n) {
    const len = VAMP_BARS.includes(n) ? n : 2;
    const b = Math.max(0, Math.min(bar, this.#grid.nBars - 1));
    const si = this.sectionOfBar(b);
    const s = this.#sections[si];
    const g = s.startBar + Math.floor((b - s.startBar) / len) * len;
    return this.#target(Math.min(g + len, s.endBar), g, si, si);
  }

  /**
   * `out`: at bar line `line` (or the phrase boundary at or after it) jump to the start of the outro target.
   * @param {number} line the first bar line after the press (or the reachable one)
   * @param {'bar'|'phrase'} [quantize]
   * @returns {Target|Already|EndNow}
   */
  outTarget(line, quantize = 'bar') {
    const { section: oi, startBar: o } = this.outroTarget();
    const si = this.sectionOfBar(line - 1);
    if (line - 1 >= o) return { end: true, from: si };
    const cut = quantize === 'phrase' ? this.phraseLineAtOrAfter(line) : line;
    if (cut >= o) return { already: true, cutBar: o, from: si, to: oi };
    return this.#target(cut, o, si, oi);
  }
}
