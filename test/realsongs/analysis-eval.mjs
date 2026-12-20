// Real-song suite (fix round 4, T5): the app's analysis.json against a song with a click track.
//
// A Node port of the parts of the round-3 real-song evaluation script (`ana_eval.py`) that the suite asserts,
// plus the section checks of fix round 4 (T2):
// - beats against the click (F-measure, ±70 ms, greedy nearest matching, over the click span: from 1 s after
//   the first click to the last click; beats after the music stops would otherwise count as false positives);
// - the song tempo against the click tempo;
// - downbeats: the share of downbeats (beatInBar 1) that fall on one click phase (click index mod meter);
// - sections: the count, same-label neighbours across a weak boundary (judged on LinkSeg's raw outputs on
//   the import's own beats with the current §A3.4 step 3b rule), boundaries near arrangement changes and the
//   first chorus against an optional structure reference.
// The judges here are restated independently of the code under test, except the step 3b rule itself
// (`isWeakBoundary`), which is the definition the check enforces.

import { decodeSegments, linksegBeatTimes, psame, sameSegmentProb, LINKSEG_LABELS } from '../../js/analysis/linkseg.js';
import { barLines, beatRange, isWeakBoundary, lowerBound, meanBlock, SAME_SEGMENT_BARS, toSections } from '../../js/analysis/structure.js';
import { withDerivedTempo } from '../../js/storage/song-store.js';
import { truthBpm } from './songs.mjs';

/** Beat-matching tolerance (s), as the MIREX beat F-measure. */
export const BEAT_TOL_S = 0.07;
/** A downbeat counts as on a click when it is within this distance of one (s). */
export const DOWNBEAT_CLICK_TOL_S = 0.1;
/** LinkSeg's beat-time quantum (one 256-sample hop at 22,050 Hz), as `toSections` uses it. */
const BT_QUANT_S = 256 / 22050;

/**
 * Beat F-measure with greedy nearest matching (each reference beat used once), as ana_eval.py.
 * @param {ArrayLike<number>} est  sorted
 * @param {ArrayLike<number>} ref  sorted
 * @param {number} [tol]
 * @returns {{ F: number, P: number, R: number, hits: number }}
 */
export function beatF(est, ref, tol = BEAT_TOL_S) {
  if (!est.length || !ref.length) return { F: 0, P: 0, R: 0, hits: 0 };
  const used = new Uint8Array(ref.length);
  let hits = 0;
  for (let q = 0; q < est.length; q++) {
    const t = est[q];
    const k = lowerBound(ref, t);
    let best = -1;
    for (const m of [k - 1, k]) {
      if (m >= 0 && m < ref.length && !used[m] && Math.abs(ref[m] - t) <= tol && (best < 0 || Math.abs(ref[m] - t) < Math.abs(ref[best] - t))) best = m;
    }
    if (best >= 0) {
      used[best] = 1;
      hits++;
    }
  }
  const P = hits / est.length;
  const R = hits / ref.length;
  return { F: P + R ? (2 * P * R) / (P + R) : 0, P, R, hits };
}

/** Index of the reference value nearest to t (ref sorted, non-empty). @param {ArrayLike<number>} ref @param {number} t */
export function nearestIndex(ref, t) {
  const k = Math.min(Math.max(lowerBound(ref, t), 1), ref.length - 1);
  return Math.abs(ref[k] - t) < Math.abs(ref[k - 1] - t) ? k : k - 1;
}

/** @param {number[]} v */
const median = (v) => {
  const s = [...v].sort((a, b) => a - b);
  return s.length ? s[s.length >> 1] : NaN;
};

/**
 * Beats, tempo and downbeats against the truth's click.
 * @param {any} analysis
 * @param {any} truth
 */
export function beatMetrics(analysis, truth) {
  const clicks = /** @type {number[]} */ (truth.beats);
  const beats = /** @type {number[]} */ (analysis.beats);
  const lo = clicks[0] + 1;
  const hi = clicks[clicks.length - 1];
  const inSpan = (/** @type {number} */ t) => t >= lo && t <= hi;
  const est = beats.filter(inSpan);
  const ref = clicks.filter(inSpan);
  const span = beatF(est, ref);
  const whole = beatF(beats, clicks);
  const offs = est.map((t) => 1000 * (t - clicks[nearestIndex(clicks, t)]));
  const bpm = truthBpm(truth);
  const stored = Number(analysis.tempo?.songBpm);
  const derived = Number(withDerivedTempo(structuredClone(analysis)).tempo?.songBpm);
  // downbeats
  const meter = Number(analysis.meter) || 4;
  const phases = new Array(meter).fill(0);
  let onClick = 0;
  let nDown = 0;
  for (let j = 0; j < beats.length; j++) {
    if (analysis.beatInBar[j] !== 1 || !inSpan(beats[j])) continue;
    nDown++;
    const k = nearestIndex(clicks, beats[j]);
    if (Math.abs(clicks[k] - beats[j]) >= DOWNBEAT_CLICK_TOL_S) continue;
    onClick++;
    phases[k % meter]++;
  }
  const modal = Math.max(...phases);
  return {
    clickBpm: bpm,
    beatsInSpan: est.length,
    clicksInSpan: ref.length,
    beatF: span.F, beatP: span.P, beatR: span.R,
    beatFWholeSong: whole.F,
    medianAbsBeatToClickMs: median(offs.map(Math.abs)),
    medianBeatToClickMs: median(offs),
    songBpm: stored,
    songBpmErrPct: (100 * Math.abs(stored - bpm)) / bpm,
    songBpmOnLoad: derived,
    songBpmOnLoadErrPct: (100 * Math.abs(derived - bpm)) / bpm,
    meter,
    downbeats: nDown,
    downbeatsOnClick: onClick,
    downbeatPhases: phases,
    // share of the downbeats in the click span that lie on the most common click phase (a downbeat off any
    // click counts against it)
    downbeatPhaseShare: nDown ? modal / nDown : 0,
  };
}

/**
 * LinkSeg raw outputs of a dump directory (as the suite writes them: bt.f64, bound.f32, label.f32, apred.f32,
 * meta.json {N}).
 * @typedef {{ bt: Float64Array, bound: Float32Array, label: Float32Array, apred: Float32Array, N: number }} LinkSegDump
 */

/**
 * The step 3b judge for one list of sections: every pair of neighbours with the same label, with its
 * boundary's activation and P(same segment), and whether that boundary is weak (`isWeakBoundary`).
 * The activation of a boundary the current rule keeps or merges is the rule's own (`info`); any other
 * boundary (sections from other code) gets the activation at its bar line.
 * @param {any[]} sections
 * @param {{ beats: number[], bars: any[], duration: number }} grid
 * @param {LinkSegDump} dump
 * @param {{ boundaries: any[], merged: any[] }} info  from `toSections` on the same outputs
 */
export function sameLabelBoundaries(sections, grid, dump, info) {
  const { bt, bound, N } = dump;
  const lines = barLines(grid);
  const nBars = grid.bars.length;
  const same = sameSegmentProb(dump.apred, N);
  /** @param {[number, number]} r */
  const beatsOf = (r) => beatRange(bt, lines[r[0]] - BT_QUANT_S, r[1] >= nBars ? grid.duration + 1 : lines[r[1]] - BT_QUANT_S);
  const actAtBar = (/** @type {number} */ bar) => {
    const t = lines[bar];
    let j = lowerBound(bt, t);
    if (j >= N || (j > 0 && t - bt[j - 1] < bt[j] - t)) j -= 1;
    let a = 0;
    if (j - 1 >= 0 && j - 1 < bound.length) a = Math.max(a, bound[j - 1]);
    if (j >= 0 && j < bound.length) a = Math.max(a, bound[j]);
    return a;
  };
  const known = new Map();
  for (const b of info.boundaries ?? []) known.set(b.bar, { act: b.act, source: 'kept' });
  for (const m of info.merged ?? []) known.set(m.bar, { act: m.act, source: 'merged' });
  const out = [];
  for (let s = 1; s < sections.length; s++) {
    const L = sections[s - 1];
    const R = sections[s];
    if (L.label !== R.label) continue;
    const a = /** @type {[number, number]} */ ([L.startBar, L.endBar]);
    const b = /** @type {[number, number]} */ ([R.startBar, R.endBar]);
    const ra = beatsOf([Math.max(a[0], a[1] - SAME_SEGMENT_BARS), a[1]]);
    const rb = beatsOf([b[0], Math.min(b[1], b[0] + SAME_SEGMENT_BARS)]);
    const P = 0.5 * (meanBlock(same, N, ra, rb) + meanBlock(same, N, rb, ra));
    const k = known.get(R.startBar);
    const act = k ? k.act : actAtBar(R.startBar);
    out.push({ t: R.start, bar: R.startBar, left: L.name, right: R.name, act, sameSegment: P, weak: isWeakBoundary(act, P), actSource: k ? k.source : 'bar line' });
  }
  return out;
}

/**
 * Section checks.
 * @param {any} analysis  the import's analysis.json
 * @param {LinkSegDump|null} dump  LinkSeg's raw outputs on the import's beats (null: only the count and the
 *   reference checks run)
 * @param {any|null} reference  structure-reference.json ({firstChorusS?, arrangementChanges?: [{t}], toleranceS?})
 */
export function sectionMetrics(analysis, dump, reference) {
  const sections = /** @type {any[]} */ (analysis.sections ?? []);
  const grid = { beats: analysis.beats, bars: analysis.bars, duration: analysis.durationS };
  const barLen = (/** @type {number} */ i) => {
    const b = analysis.bars[Math.min(i, analysis.bars.length - 1)];
    return b.end - b.start;
  };
  /** @type {Record<string, any>} */
  const res = {
    source: analysis.sectionsSource,
    count: sections.length,
    list: sections.map((s) => ({ name: s.name, label: s.label, start: +s.start.toFixed(2), bars: s.endBar - s.startBar })),
  };
  if (dump) {
    const bt = linksegBeatTimes(analysis.beats);
    res.dumpMatchesBeats = bt.length === dump.bt.length && bt.every((t, i) => Math.abs(t - dump.bt[i]) < 1e-9);
    const dec = decodeSegments(dump, dump.bt, analysis.durationS);
    /** @type {any} */
    const info = {};
    // as stage A calls it (`dec` carries `sameSegment` because the dump has `apred`)
    const rebuilt = toSections({ ...dec, bound: dump.bound, psame: psame(dump.apred, dump.N), bt: dump.bt }, grid, { info });
    const key = (/** @type {any[]} */ list) => JSON.stringify(list.map((s) => [s.startBar, s.endBar, s.label]));
    res.rebuiltCount = rebuilt.length;
    // the stored sections are exactly what the current rule gives on these outputs
    res.reproducible = res.dumpMatchesBeats && key(rebuilt) === key(sections);
    res.decodedSegments = dec.boundaries.length - 1;
    res.sameLabel = sameLabelBoundaries(sections, grid, dump, info);
    res.weakSameLabel = res.sameLabel.filter((/** @type {any} */ b) => b.weak).length;
    res.stepInfo = info;
  }
  if (reference) {
    const tol = Number(reference.toleranceS ?? 0.05);
    if (Array.isArray(reference.arrangementChanges)) {
      const changes = reference.arrangementChanges.map((/** @type {any} */ c) => Number(c.t));
      const starts = sections.slice(1);
      const near = starts.filter((s) => changes.some((/** @type {number} */ c) => Math.abs(c - s.start) <= barLen(s.startBar) + tol));
      res.boundaries = starts.length;
      res.boundariesNearChange = near.length;
      res.nearChangeShare = starts.length ? near.length / starts.length : 0;
      if (res.stepInfo?.boundaries && res.reproducible) Object.assign(res, labelPreservingOptimum(res.stepInfo, sections.length, (/** @type {number} */ bar) => {
        const b = analysis.bars[Math.min(bar, analysis.bars.length - 1)];
        return changes.some((/** @type {number} */ c) => Math.abs(c - b.start) <= b.end - b.start + tol);
      }));
    }
    if (Number.isFinite(Number(reference.firstChorusS))) {
      const ch = sections.find((s) => s.label === 'chorus');
      res.firstChorusRefS = Number(reference.firstChorusS);
      res.firstChorusS = ch ? ch.start : null;
      res.firstChorusErrS = ch ? Math.abs(ch.start - res.firstChorusRefS) : Infinity;
      res.firstChorusTolS = ch ? barLen(ch.startBar) + 1e-6 : 0;
      res.firstChorusErrBars = ch ? res.firstChorusErrS / barLen(ch.startBar) : Infinity;
    }
  }
  return res;
}

/**
 * The second half of the restated T2 criterion (integration round 4): step 3b only removes same-label
 * boundaries, so the boundaries before it (the kept ones plus `info.merged`) bound what any label-preserving
 * merge can keep. Every label change stays, and the remaining budget of (sections − 1) boundaries holds at most
 * that many same-label ones; the kept good boundaries must reach that optimum. Same rule as the gated
 * structure.test.
 * @param {{ boundaries: { bar: number, sameLabel: boolean }[], merged: { bar: number }[] }} info toSections' diagnostics
 * @param {number} nSections
 * @param {(bar: number) => boolean} nearChange a boundary at this bar is within one bar of an arrangement change
 */
export function labelPreservingOptimum(info, nSections, nearChange) {
  const kept = info.boundaries.map((b) => ({ bar: b.bar, labelChange: !b.sameLabel }));
  const before = [...kept, ...(info.merged ?? []).map((m) => ({ bar: m.bar, labelChange: false }))];
  const good = before.filter((b) => nearChange(b.bar));
  const keptGood = kept.filter((b) => nearChange(b.bar)).length;
  const labelChanges = before.filter((b) => b.labelChange).length;
  const goodLabelChanges = good.filter((b) => b.labelChange).length;
  const optimum = goodLabelChanges + Math.min(Math.max(nSections - 1 - labelChanges, 0), good.length - goodLabelChanges);
  return { goodBefore: good.length, keptGood, optimumGood: optimum, optimumShortfall: optimum - keptGood };
}

/** Label vocabulary the sections must use (LinkSeg's seven classes). */
export const SECTION_LABELS = LINKSEG_LABELS;
