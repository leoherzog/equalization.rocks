// Sections from decoded LinkSeg segments [ANA §3.4 (design)].
//
// 1. Snap each boundary to the nearest downbeat; drop duplicates.
// 2. Merge any section shorter than 2 bars or 3.5 s into the neighbour with the higher mean psame to it.
// 3. Phrase prior: a boundary within ±1 bar of a multiple of 4 bars from the previous boundary moves
//    onto it, if the boundary activation there is at least 0.8 × the original peak. (Step 2 runs again
//    afterwards, because a moved boundary can leave a 1-bar section.)
// 3b. Weak same-label boundaries (fix round 4): two neighbouring sections with the same label merge when
//    the boundary between them is weak, i.e. LinkSeg's link head puts both sides in one segment (mean
//    P(same segment) across the boundary ≥ 0.5), or its boundary activation is below 0.1 and the link head
//    does not clearly separate the sides (P(same segment) ≥ 0.4). The weakest boundary goes first, and the
//    test is repeated on the merged sections. LinkSeg's ±8 s peak picker cuts long passages into 8-bar
//    blocks; this joins them again (one instrumental passage stays one section) and never removes a
//    boundary that the link head separates.
// 4. Groups: two sections share a group when the mean psame over their beat pairs is > 0.5 and their
//    lengths differ by ≤ 25 %; letters A, B, C … in order of first appearance.
// 5. Label: the mode of the decoded labels over the section's beats; names "Intro", "Verse 2",
//    "Solo / Instrumental" (inst), numbered when the label occurs more than once.
// Steps 1–3 are shared with the Foote fallback (js/analysis/foote.js) through `refineBoundaries`; step 3b
// needs LinkSeg's outputs and is LinkSeg only.
// Pure module: no browser globals.

import { LINKSEG_LABELS } from './linkseg.js';

/** @typedef {import('../contracts/types.js').Section} Section */
/** @typedef {import('../contracts/types.js').SectionLabel} SectionLabel */
/** @typedef {{ i?: number, start: number, end?: number, firstBeat?: number, beatCount?: number }} BarLike */
/** @typedef {{ bars: BarLike[], duration: number }} GridLike */

export const MIN_SECTION_BARS = 2;
/**
 * A section is also at least this long in seconds (step 2): at fast tempi 2 bars are under 3 s, too short
 * to loop, repeat or name usefully. 2 bars at 120 BPM (4 s) still pass.
 */
export const MIN_SECTION_S = 3.5;
export const PHRASE_BARS = 4;
export const PHRASE_ACT_RATIO = 0.8;
export const GROUP_PSAME = 0.5;
export const GROUP_LEN_TOL = 0.25;
/**
 * Step 3b: a boundary whose LinkSeg activation (the decoded peak of `bound`, a sigmoid) is below this is
 * a wobble, weak unless the link head separates its sides (`WEAK_ACT_SAME_SEGMENT_P`). Measured: such
 * peaks are local wobbles in long passages (real song: 0.008–0.085); the synthetic songs' boundaries are
 * 0.12–0.997, the lowest a real same-label boundary (waltz's outro, 0.120 with sub-frame beats).
 */
export const WEAK_BOUNDARY_ACT = 0.1;
/**
 * Step 3b: a boundary is weak when the mean P(same segment) of LinkSeg's link head across it (beat pairs
 * with one beat on each side) is at least this: the model itself puts both sides in one segment.
 */
export const SAME_SEGMENT_P = 0.5;
/**
 * Step 3b: a low activation (< `WEAK_BOUNDARY_ACT`) makes a boundary weak only when P(same segment) across
 * it is at least this, so a weak peak between two sides the link head clearly separates stays (fix round 4,
 * verification round 1). Measured on same-label boundaries: real separations 0.23–0.43, the wobble the
 * activation test merges on the real excerpt 0.454. Without P(same segment) the activation decides alone.
 */
export const WEAK_ACT_SAME_SEGMENT_P = 0.4;
/**
 * Step 3b measures P(same segment) between the last this-many bars before a boundary and the first ones
 * after it (each clipped to its section). The link head's P(same segment) falls with distance even inside
 * one long segment (real song: 0.75 between neighbouring 8-bar blocks of a 44-bar instrumental passage,
 * 0.33 between 8 and 21 bars of it), so a fixed local window keeps the test independent of section length
 * and of the order of the merges.
 */
export const SAME_SEGMENT_BARS = 8;
/** LinkSeg's beat times are DBN beats floored to 256-sample frames, up to this much early (s). */
const BT_QUANT_S = 256 / 22050;

/** Display names per label [ANA §3.4 item 5]. */
export const SECTION_NAMES = Object.freeze({
  intro: 'Intro',
  verse: 'Verse',
  chorus: 'Chorus',
  bridge: 'Bridge',
  outro: 'Outro',
  silence: 'Silence',
  inst: 'Solo / Instrumental',
  unknown: 'Section',
});

/**
 * Group letter for an index: A … Z, then AA, AB, ….
 * @param {number} k
 */
export function groupLetter(k) {
  let s = '';
  let n = k;
  do {
    s = String.fromCharCode(65 + (n % 26)) + s;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return s;
}

/**
 * First index i with arr[i] ≥ x (arr ascending).
 * @param {ArrayLike<number>} arr
 * @param {number} x
 */
export function lowerBound(arr, x) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const m = (lo + hi) >>> 1;
    if (arr[m] < x) lo = m + 1;
    else hi = m;
  }
  return lo;
}

/**
 * Bar start times plus the song end (index nBars).
 * @param {GridLike} grid
 * @returns {Float64Array}
 */
export function barLines(grid) {
  const n = grid.bars.length;
  const out = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) out[i] = grid.bars[i].start;
  out[n] = grid.duration;
  return out;
}

/**
 * Index of the bar line (0 … nBars) nearest to t; the earlier one on a tie.
 * @param {Float64Array} lines
 * @param {number} t
 */
export function nearestBarLine(lines, t) {
  const j = lowerBound(lines, t);
  if (j <= 0) return 0;
  if (j >= lines.length) return lines.length - 1;
  return t - lines[j - 1] <= lines[j] - t ? j - 1 : j;
}

/**
 * Boundary refinement shared by LinkSeg and Foote sections, §A3.4 steps 1–3.
 * @param {{ times: number[], acts: number[], grid: GridLike,
 *   similarity: (a: [number, number], b: [number, number]) => number,
 *   activationAtBar: (bar: number) => number }} p
 *   `times` = interior boundary times; `acts` = their peak activations; `similarity(a, b)` = how alike
 *   two bar ranges [startBar, endBar) are (mean psame for LinkSeg); `activationAtBar(bar)` = the
 *   boundary activation at the start of that bar.
 * @returns {number[]}  section edges in bars: [0, …, nBars]
 */
export function refineBoundaries(p) {
  return refineBoundaryEdges(p).edges;
}

/**
 * `refineBoundaries` that also returns each edge's boundary activation: the strongest peak snapped to it,
 * or the activation at the bar line the phrase prior moved it to (`acts[0]` and `acts[last]`, the song
 * edges, are 0).
 * @param {Parameters<typeof refineBoundaries>[0]} p
 * @returns {{ edges: number[], acts: number[] }}
 */
export function refineBoundaryEdges({ times, acts, grid, similarity, activationAtBar }) {
  const nBars = grid.bars.length;
  const lines = barLines(grid);
  /** Length of the bar range [a, b) in seconds (the last bar runs to the song end). */
  const seconds = (/** @type {number} */ a, /** @type {number} */ b) => lines[b] - lines[a];
  // 1. snap and dedupe (keep the strongest activation per bar line)
  /** @type {Map<number, number>} */
  const snapped = new Map();
  for (let k = 0; k < times.length; k++) {
    const bar = nearestBarLine(lines, times[k]);
    if (bar <= 0 || bar >= nBars) continue;
    const a = acts[k] ?? 1;
    snapped.set(bar, Math.max(snapped.get(bar) ?? -Infinity, a));
  }
  const inner = [...snapped.keys()].sort((a, b) => a - b);
  let edges = [0, ...inner, nBars];
  let act = [0, ...inner.map((b) => /** @type {number} */ (snapped.get(b))), 0];

  // 2. merge sections shorter than two bars or MIN_SECTION_S, the shortest first
  const mergeShort = () => {
    for (;;) {
      if (edges.length <= 2) return;
      let k = -1;
      let kLen = Infinity;
      for (let s = 0; s < edges.length - 1; s++) {
        const len = seconds(edges[s], edges[s + 1]);
        if ((edges[s + 1] - edges[s] < MIN_SECTION_BARS || len < MIN_SECTION_S) && len < kLen) {
          k = s;
          kLen = len;
        }
      }
      if (k < 0) return;
      const self = /** @type {[number, number]} */ ([edges[k], edges[k + 1]]);
      const hasLeft = k > 0;
      const hasRight = k + 1 < edges.length - 1;
      let left = hasLeft;
      if (hasLeft && hasRight) {
        const sl = similarity(self, [edges[k - 1], edges[k]]);
        const sr = similarity(self, [edges[k + 1], edges[k + 2]]);
        left = !(sr > sl);
      }
      // merging into the left neighbour removes edge k; into the right one, edge k + 1
      const drop = left ? k : k + 1;
      edges = edges.filter((_, i) => i !== drop);
      act = act.filter((_, i) => i !== drop);
    }
  };
  mergeShort();

  // 3. phrase prior
  for (let k = 1; k < edges.length - 1; k++) {
    const prev = edges[k - 1];
    const d = edges[k] - prev;
    const r = PHRASE_BARS * Math.round(d / PHRASE_BARS);
    if (r < PHRASE_BARS || Math.abs(d - r) !== 1) continue;
    const c = prev + r;
    if (c <= prev || c >= edges[k + 1] || c >= nBars) continue;
    const ac = activationAtBar(c);
    if (ac >= PHRASE_ACT_RATIO * act[k]) {
      edges[k] = c;
      act[k] = ac;
    }
  }
  mergeShort();
  return { edges, acts: act };
}

/**
 * Whether a boundary is weak (§A3.4 step 3b): P(same segment) across it ≥ `sameSegP`, or its activation
 * < `weakAct` while P(same segment) ≥ `actSegP` (with `sameSegment` null: the activation alone).
 * @param {number} act  the boundary's activation
 * @param {number|null} sameSegment  mean P(same segment) across it, or null when unknown
 * @param {{ weakAct?: number, sameSegP?: number, actSegP?: number }} [o]
 */
export function isWeakBoundary(act, sameSegment, { weakAct = WEAK_BOUNDARY_ACT, sameSegP = SAME_SEGMENT_P, actSegP = WEAK_ACT_SAME_SEGMENT_P } = {}) {
  if (sameSegment !== null && sameSegment >= sameSegP) return true;
  return act < weakAct && (sameSegment === null || sameSegment >= actSegP);
}

/**
 * §A3.4 step 3b: merge neighbouring sections that carry the same label across a weak boundary
 * (`isWeakBoundary`), the weakest first, re-testing the merged sections each time. Boundaries between
 * different labels are never touched, and neither is a boundary that is not weak.
 * @param {{ edges: number[], acts: number[], labelOf: (r: [number, number]) => string,
 *   sameSegment?: ((a: [number, number], b: [number, number]) => number) | null,
 *   weakAct?: number, sameSegP?: number, actSegP?: number }} p
 *   `edges` [0, …, nBars] and `acts` (one per edge) from `refineBoundaryEdges`; `labelOf(range)` = the
 *   label of a bar range; `sameSegment(a, b)` = mean P(same segment) between the beats of two ranges
 *   (null: only the activation test applies)
 * @returns {{ edges: number[], acts: number[], merged: { bar: number, act: number, sameSegment: number|null }[] }}
 *   `merged` lists the removed boundaries in the order they were removed
 */
export function mergeWeakBoundaries({ edges, acts, labelOf, sameSegment = null, weakAct = WEAK_BOUNDARY_ACT, sameSegP = SAME_SEGMENT_P, actSegP = WEAK_ACT_SAME_SEGMENT_P }) {
  let e = edges.slice();
  let a = acts.slice();
  /** @type {{ bar: number, act: number, sameSegment: number|null }[]} */
  const merged = [];
  for (;;) {
    let best = -1;
    let bestKey = -Infinity;
    let bestSeg = /** @type {number|null} */ (null);
    for (let k = 1; k < e.length - 1; k++) {
      const left = /** @type {[number, number]} */ ([e[k - 1], e[k]]);
      const right = /** @type {[number, number]} */ ([e[k], e[k + 1]]);
      if (labelOf(left) !== labelOf(right)) continue;
      const seg = sameSegment ? sameSegment(left, right) : null;
      if (!isWeakBoundary(a[k], seg, { weakAct, sameSegP, actSegP })) continue;
      const weakByAct = a[k] < weakAct && (seg === null || seg >= actSegP);
      // weakest first: the larger of "how far below the activation bar" and "how far above the segment bar"
      const key = Math.max(weakByAct && weakAct > 0 ? (weakAct - a[k]) / weakAct : -Infinity, seg === null ? -Infinity : (seg - sameSegP) / (1 - sameSegP));
      if (key > bestKey) {
        bestKey = key;
        best = k;
        bestSeg = seg;
      }
    }
    if (best < 0) return { edges: e, acts: a, merged };
    merged.push({ bar: e[best], act: a[best], sameSegment: bestSeg });
    e = e.filter((_, i) => i !== best);
    a = a.filter((_, i) => i !== best);
  }
}

/**
 * Indices [lo, hi) of the beats in `bt` that fall inside [t0, t1).
 * @param {ArrayLike<number>} bt
 * @param {number} t0
 * @param {number} t1
 * @returns {[number, number]}
 */
export function beatRange(bt, t0, t1) {
  return [lowerBound(bt, t0), lowerBound(bt, t1)];
}

/**
 * Mean of `m[i·N + j]` over i ∈ [a0, a1), j ∈ [b0, b1).
 * @param {ArrayLike<number>} m
 * @param {number} N
 * @param {[number, number]} a
 * @param {[number, number]} b
 */
export function meanBlock(m, N, a, b) {
  let s = 0;
  let c = 0;
  for (let i = a[0]; i < a[1]; i++) {
    for (let j = b[0]; j < b[1]; j++) {
      s += m[i * N + j];
      c++;
    }
  }
  return c ? s / c : 0;
}

/**
 * Number repeated names: "Verse 1", "Verse 2" when a key occurs more than once [ANA §3.4 item 5].
 * @param {string[]} bases
 * @returns {string[]}
 */
export function numberNames(bases) {
  /** @type {Map<string, number>} */
  const total = new Map();
  for (const b of bases) total.set(b, (total.get(b) ?? 0) + 1);
  /** @type {Map<string, number>} */
  const seen = new Map();
  return bases.map((b) => {
    const k = (seen.get(b) ?? 0) + 1;
    seen.set(b, k);
    return /** @type {number} */ (total.get(b)) > 1 ? `${b} ${k}` : b;
  });
}

/**
 * Build Section objects from bar edges.
 * @param {number[]} edges
 * @param {GridLike} grid
 * @param {(s: number, range: [number, number]) => { label: SectionLabel, group: string }} describe
 * @param {(sections: { label: SectionLabel, group: string }[]) => string[]} name
 * @returns {Section[]}
 */
export function sectionsFromEdges(edges, grid, describe, name) {
  const lines = barLines(grid);
  const base = [];
  for (let s = 0; s < edges.length - 1; s++) base.push(describe(s, [edges[s], edges[s + 1]]));
  const names = name(base);
  return base.map((d, s) => ({
    i: s,
    startBar: edges[s],
    endBar: edges[s + 1],
    start: lines[edges[s]],
    end: edges[s + 1] >= grid.bars.length ? grid.duration : lines[edges[s + 1]],
    label: d.label,
    group: d.group,
    name: names[s],
  }));
}

/**
 * Sections from LinkSeg [ANA §3.4].
 * @param {{ boundaries: number[], labels?: string[], peaks?: number[], bound?: ArrayLike<number>|null,
 *   beatLabel?: ArrayLike<number>, psame: ArrayLike<number>, sameSegment?: ArrayLike<number>|null,
 *   bt: ArrayLike<number> }} seg
 *   `boundaries`, `labels`, `peaks`, `beatLabel`, `sameSegment` from `decodeSegments` (`beatLabel` is
 *   derived from `boundaries`/`labels` when absent; without `peaks`/`bound` every boundary counts as a
 *   full-strength peak and the phrase prior sees no activation; without `sameSegment` step 3b uses the
 *   activation test only); `bound` the model's boundary activations (N − 1, at the midpoints of `bt`);
 *   `psame` N × N; `sameSegment` N × N P(same segment); `bt` the beat times LinkSeg saw
 * @param {GridLike} grid  `{bars, duration}` from `buildGrid`
 * @param {{ info?: { merged?: { bar: number, act: number, sameSegment: number|null }[],
 *   boundaries?: { bar: number, t: number, act: number, sameSegment: number|null, sameLabel: boolean }[] } }} [opts]
 *   diagnostics: `info.merged` receives the boundaries step 3b removed; `info.boundaries` every boundary
 *   that stays (one per section after the first), with its activation, the step 3b P(same segment) across
 *   it (null without `sameSegment`) and whether both sides carry the same label
 * @returns {Section[]}
 */
export function toSections(seg, grid, opts = {}) {
  const { boundaries, peaks = [], bound = null, psame, bt } = seg;
  const sameSeg = seg.sameSegment && seg.sameSegment.length === bt.length * bt.length ? seg.sameSegment : null;
  const N = bt.length;
  // Without `beatLabel`, each beat takes the label of the decoded segment that contains it.
  const beatLabel = seg.beatLabel ?? Uint8Array.from(bt, (t) => {
    let s = 0;
    while (s + 2 < boundaries.length && t >= boundaries[s + 1]) s++;
    return Math.max(0, LINKSEG_LABELS.indexOf(/** @type {any} */ (seg.labels?.[s])));
  });
  const lines = barLines(grid);
  const nBars = grid.bars.length;
  const times = boundaries.slice(1, -1);
  const acts = times.map((_, k) => (bound && peaks[k] != null ? bound[peaks[k]] : 1));
  /** @param {[number, number]} r */
  const beatsOf = (r) => beatRange(bt, lines[r[0]] - BT_QUANT_S, r[1] >= nBars ? grid.duration + 1 : lines[r[1]] - BT_QUANT_S);
  const similarity = (/** @type {[number, number]} */ a, /** @type {[number, number]} */ b) => meanBlock(psame, N, beatsOf(a), beatsOf(b));
  const activationAtBar = (/** @type {number} */ bar) => {
    if (!bound || !bound.length) return 0;
    // the boundary activations next to the beat nearest the bar line (at mid[j − 1] and mid[j])
    const t = lines[bar];
    let j = lowerBound(bt, t);
    if (j >= N || (j > 0 && t - bt[j - 1] < bt[j] - t)) j -= 1;
    let a = 0;
    if (j - 1 >= 0 && j - 1 < bound.length) a = Math.max(a, bound[j - 1]);
    if (j >= 0 && j < bound.length) a = Math.max(a, bound[j]);
    return a;
  };
  /** Label class of a bar range: the mode of the beat labels (smallest class on ties). @param {[number, number]} r */
  const labelClassOf = (r) => {
    const [b0, b1] = beatsOf(r);
    /** @type {number[]} */
    const counts = new Array(LINKSEG_LABELS.length).fill(0);
    for (let i = b0; i < b1; i++) counts[beatLabel[i]]++;
    let cls = 0;
    if (b1 > b0) {
      for (let c = 1; c < counts.length; c++) if (counts[c] > counts[cls]) cls = c;
    } else {
      const mid = 0.5 * (lines[r[0]] + (r[1] >= nBars ? grid.duration : lines[r[1]]));
      let j = lowerBound(bt, mid) - 1;
      if (j < 0) j = 0;
      cls = beatLabel[Math.min(j, N - 1)] ?? 0;
    }
    return cls;
  };
  const refined = refineBoundaryEdges({ times, acts, grid, similarity, activationAtBar });
  // 3b. weak boundaries between sections with the same label; P(same segment) between the last
  // SAME_SEGMENT_BARS bars before the boundary and the first ones after it (each inside its section)
  const sameSegment = sameSeg
    ? (/** @type {[number, number]} */ a, /** @type {[number, number]} */ b) => {
      const ra = beatsOf([Math.max(a[0], a[1] - SAME_SEGMENT_BARS), a[1]]);
      const rb = beatsOf([b[0], Math.min(b[1], b[0] + SAME_SEGMENT_BARS)]);
      return 0.5 * (meanBlock(sameSeg, N, ra, rb) + meanBlock(sameSeg, N, rb, ra));
    }
    : null;
  const weak = mergeWeakBoundaries({ edges: refined.edges, acts: refined.acts, labelOf: (r) => LINKSEG_LABELS[labelClassOf(r)], sameSegment });
  const edges = weak.edges;
  if (opts.info) {
    opts.info.merged = weak.merged;
    opts.info.boundaries = [];
    for (let k = 1; k < edges.length - 1; k++) {
      const left = /** @type {[number, number]} */ ([edges[k - 1], edges[k]]);
      const right = /** @type {[number, number]} */ ([edges[k], edges[k + 1]]);
      opts.info.boundaries.push({
        bar: edges[k], t: lines[edges[k]], act: weak.acts[k], sameSegment: sameSegment ? sameSegment(left, right) : null,
        sameLabel: labelClassOf(left) === labelClassOf(right),
      });
    }
  }

  // groups
  const ranges = [];
  for (let s = 0; s < edges.length - 1; s++) ranges.push(/** @type {[number, number]} */ ([edges[s], edges[s + 1]]));
  /** @type {number[]} */
  const groupOf = [];
  let nGroups = 0;
  for (let s = 0; s < ranges.length; s++) {
    const len = ranges[s][1] - ranges[s][0];
    let best = -1;
    let bestSim = GROUP_PSAME;
    for (let p = 0; p < s; p++) {
      const lp = ranges[p][1] - ranges[p][0];
      if (Math.abs(len - lp) > GROUP_LEN_TOL * Math.max(len, lp)) continue;
      const sim = similarity(ranges[s], ranges[p]);
      if (sim > bestSim) {
        bestSim = sim;
        best = p;
      }
    }
    groupOf.push(best >= 0 ? groupOf[best] : nGroups++);
  }

  const describe = (/** @type {number} */ s, /** @type {[number, number]} */ r) => (
    { label: /** @type {SectionLabel} */ (LINKSEG_LABELS[labelClassOf(r)]), group: groupLetter(groupOf[s]) }
  );
  const name = (/** @type {{label: SectionLabel}[]} */ base) => numberNames(base.map((d) => SECTION_NAMES[d.label]));
  return sectionsFromEdges(edges, grid, describe, name);
}
