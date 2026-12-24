// S5: jump graph, vocal phrases, intensity and stage B orchestration
// (ARCHITECTURE.md §12 S5, §2.8, §6.3, [ANA §5]); stage B, an/follower-ref and the import pipeline's job
// stem per instrument stem (instruments round, D27-D29).
// Run: node --test test/unit/jumpgraph.test.mjs

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import {
  JUMP, BLOCK, beatFeatures, beatDistance, barDistances, vocalPhrases, jumpDetails, buildJumpGraph, blockReasons,
  beatIntervals, fadeOutBars,
} from '../../js/analysis/jumpgraph.js';
import { barLevelsDb, drumOnsets, onsetsPerBeat, stemIntensity, spectralFlux, fluxPeaks } from '../../js/analysis/intensity.js';
import {
  runStageB, runFollowerRef, reduceStems, followerRefName, songRelative, levelEnvelopeDb, resolveStem, mergeFollowerRefResult,
} from '../../js/analysis/stage-b.js';
import { monoMean, decimate2 } from '../../js/dsp/resample.js';
import { validateAnalysis } from '../../js/contracts/schema.js';
import { FEATURE_VERSION } from '../../js/contracts/constants.js';
import { followerRefEntry, resolveRefStem, INSTRUMENTS } from '../../js/contracts/instruments.js';
import { decodeRef } from '../../js/follow/reference.js';
import { OP } from '../../js/contracts/messages.js';
import { MODELS } from '../../js/contracts/models.js';
import { stemsForModel, STEM_NAMES } from '../../js/contracts/stems.js';
import { EV } from '../../js/contracts/events.js';
import { repairNeeds } from '../../js/play/session.js';
import { createStore } from '../../js/state/store.js';
import { SongStore } from '../../js/storage/song-store.js';
import { ImportPipeline, wasReported } from '../../js/import/pipeline.js';
import { percentile, median, mad } from '../../js/dsp/stats.js';

const FIXTURE = JSON.parse(readFileSync(new URL('../fixtures/analysis-basic.json', import.meta.url), 'utf8'));

/** Seeded uniform PRNG in [0, 1). */
function prng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
}

/** A grid of bars with the given beat counts at a steady tempo. */
function makeGrid(beatCounts, bpm = 120) {
  const L = 60 / bpm;
  const beats = [];
  const bars = [];
  const beatInBar = [];
  let t = 0;
  let j = 0;
  beatCounts.forEach((n, i) => {
    bars.push({ i, start: t, end: t + n * L, firstBeat: j, beatCount: n });
    for (let k = 0; k < n; k++) {
      beats.push(t + k * L);
      beatInBar.push(k + 1);
    }
    t += n * L;
    j += n;
  });
  return { beats, beatInBar, bars, durationS: t };
}

/**
 * Synthetic beat features: every bar plays a pattern (an integer); beats of equal (pattern, beat)
 * share a base vector, plus a small per-beat perturbation so equal bars are close but not identical.
 */
function makeFeatures(grid, patternOfBar, { jitter = 0.01, seed = 1, loudOfBar } = {}) {
  const nBeats = grid.beats.length;
  const nMels = 20;
  const timbre = new Float32Array(nBeats * nMels);
  const chroma = new Float32Array(nBeats * 12);
  const loud = new Float32Array(nBeats);
  const conf = new Float32Array(nBeats).fill(1);
  const rnd = prng(seed);
  grid.bars.forEach((bar, b) => {
    const p = patternOfBar[b];
    for (let k = 0; k < bar.beatCount; k++) {
      const j = bar.firstBeat + k;
      const base = prng(1000 + 97 * p + k);
      for (let m = 0; m < nMels; m++) timbre[j * nMels + m] = 3 * (base() - 0.5) + jitter * (rnd() - 0.5);
      const pc = (5 * p + 2 * k) % 12;
      const c = new Float64Array(12);
      c[pc] = 1;
      c[(pc + 4) % 12] = 0.7;
      c[(pc + 7) % 12] = 0.5;
      for (let q = 0; q < 12; q++) c[q] += 0.02 + jitter * rnd();
      const norm = Math.hypot(...c);
      for (let q = 0; q < 12; q++) chroma[j * 12 + q] = c[q] / norm;
      loud[j] = (loudOfBar ? loudOfBar[b] : -20 - (p % 3)) + jitter * (rnd() - 0.5);
    }
  });
  return { timbre, chroma, loud, conf, nBeats, nMels };
}

/** Sections from [startBar, endBar, label] triples. */
const secs = (list) => list.map(([startBar, endBar, label = 'verse'], i) => ({ i, startBar, endBar, label }));

/** Song A(0–8) B(8–16) A(16–24) B(24–32): bars 16 apart are identical. */
function periodicSong() {
  const grid = makeGrid(new Array(32).fill(4));
  const pat = Array.from({ length: 32 }, (_, b) => b % 16);
  const features = makeFeatures(grid, pat);
  const sections = secs([[0, 8, 'verse'], [8, 16, 'chorus'], [16, 24, 'verse'], [24, 32, 'chorus']]);
  return { grid, pat, features, sections };
}

describe('jump graph distances', () => {
  test('Dbeat follows §A5.2: chroma cosine, timbre and loudness terms with their caps', () => {
    const f = {
      nBeats: 2, nMels: 20,
      chroma: new Float32Array(24), timbre: new Float32Array(40), loud: Float32Array.from([-20, -23]), conf: new Float32Array(2),
    };
    f.chroma[0] = 1; f.chroma[12 + 0] = Math.SQRT1_2; f.chroma[12 + 1] = Math.SQRT1_2; // cos = 0.7071
    for (let m = 0; m < 20; m++) f.timbre[20 + m] = 1; // mean |Δ| = 1
    const want = 0.5 * (1 - Math.SQRT1_2) + 0.35 * (1 / 2) + 0.15 * (3 / 6);
    assert.ok(Math.abs(beatDistance(f, 0, 1) - want) < 1e-6);
    f.loud[1] = -60;
    for (let m = 0; m < 20; m++) f.timbre[20 + m] = 9;
    assert.ok(Math.abs(beatDistance(f, 0, 1) - (0.5 * (1 - Math.SQRT1_2) + 0.35 + 0.15)) < 1e-6, 'capped terms');
    assert.equal(beatDistance(f, 0, 0), 0);
  });

  test('Dbar is ∞ for different beat counts and the mean of aligned beats otherwise', () => {
    const grid = makeGrid([4, 4, 3, 4]);
    const f = makeFeatures(grid, [0, 1, 2, 0]);
    const D = barDistances(f, grid);
    assert.equal(D[0 * 4 + 2], Infinity);
    assert.equal(D[2 * 4 + 3], Infinity);
    let want = 0;
    for (let k = 0; k < 4; k++) want += beatDistance(f, k, 4 + k);
    assert.ok(Math.abs(D[0 * 4 + 1] - want / 4) < 1e-12);
    assert.ok(D[0 * 4 + 3] < 0.01, 'equal patterns are close');
  });
});

describe('jump graph rules', () => {
  test('identical bars give q ≤ 0.5 (seamless) and are listed as edges', () => {
    const { grid, features, sections } = periodicSong();
    const det = jumpDetails({ features, grid, sections });
    for (let c = 16; c <= 32; c++) {
      const q = det.q(c, c - 16);
      assert.ok(q <= 0.5, `q(${c} → ${c - 16}) = ${q}`);
      assert.ok(det.jump.edges.some((e) => e.from === c && e.to === c - 16), `edge ${c} → ${c - 16} listed`);
    }
    for (let c = 0; c < 16; c++) assert.ok(det.q(c, c + 16) <= 0.5, `q(${c} → ${c + 16})`);
    assert.ok(det.q(10, 3) > 1, `a seam between different bars is not good: ${det.q(10, 3)}`);
  });

  test('|c − l| < 2 is never present, even when every bar is identical', () => {
    const grid = makeGrid(new Array(16).fill(4));
    const features = makeFeatures(grid, new Array(16).fill(0));
    const sections = secs([[0, 4], [4, 8], [8, 12], [12, 16]]);
    const det = jumpDetails({ features, grid, sections });
    assert.ok(det.jump.edges.length > 0);
    for (const e of det.jump.edges) assert.ok(Math.abs(e.from - e.to) >= 2, `edge ${e.from} → ${e.to}`);
    assert.ok(det.jump.vampQ[1].every((v) => v === null), 'a 1-bar vamp is |c − l| = 1');
    for (let c = 0; c <= 16; c++) {
      for (let l = 0; l < 16; l++) if (Math.abs(c - l) < 2) assert.equal(det.q(c, l), Infinity);
    }
    det.jump.nextQ.forEach((v, b) => {
      const next = sections.find((s) => s.startBar > b)?.startBar;
      if (v !== null) assert.ok(next !== undefined && Math.abs(next - b) >= 2);
      else assert.ok(next === undefined || Math.abs(next - b) < 2, `nextQ[${b}] is null`);
    });
  });

  test('meter mismatch is never present', () => {
    const counts = new Array(24).fill(4);
    counts[5] = 3;
    counts[13] = 3;
    counts[20] = 2;
    const grid = makeGrid(counts);
    const features = makeFeatures(grid, Array.from({ length: 24 }, (_, b) => b % 8));
    const det = jumpDetails({ features, grid, sections: secs([[0, 8], [8, 16], [16, 24]]) });
    assert.ok(det.jump.edges.length > 0);
    for (const e of det.jump.edges) {
      if (e.from >= 1 && e.to >= 1) assert.equal(counts[e.from - 1], counts[e.to - 1], `edge ${e.from} → ${e.to}: bars before`);
      if (e.from < 24) assert.equal(counts[e.from], counts[e.to], `edge ${e.from} → ${e.to}: bars after`);
    }
    // Bars 5 and 13 are equal 3-beat bars: the seam 14 → 6 compares them and is allowed.
    assert.equal(det.mask[14 * 24 + 6], 0);
    assert.ok(det.q(14, 6) <= 1, `q(14 → 6) = ${det.q(14, 6)}`);
    assert.ok(det.mask[13 * 24 + 4] & BLOCK.meter, 'seam 13 → 4 compares a 3-beat with a 4-beat bar');
  });

  test('vocal mask: no seam more than 0.15 s inside a vocal phrase (strict) and only boundary seams inside (default)', () => {
    const { grid, features, sections } = periodicSong(); // bars of 2 s
    const fps = 50;
    const env = new Float32Array(Math.ceil(grid.durationS * fps)).fill(-80);
    // One phrase from 7.9 s to 30.1 s: bar lines 8.0 and 30.0 are 0.1 s inside (allowed), 10 … 28 are not.
    for (let i = Math.round(7.9 * fps); i < Math.round(30.1 * fps); i++) env[i] = -20;
    const phrases = vocalPhrases(env);
    assert.deepEqual(phrases, [[7.9, 30.1]]);
    const inside = (x) => x > 7.9 + 0.15 && x < 30.1 - 0.15;
    const lineX = (c) => (c < grid.bars.length ? grid.bars[c].start : grid.durationS);
    const strict = jumpDetails({ features, grid, sections, vocalsRms: env, boundaryExempt: false });
    assert.ok(strict.jump.edges.length > 0, 'edges remain outside the phrase');
    for (const e of strict.jump.edges) assert.ok(!inside(lineX(e.from)) && !inside(grid.bars[e.to].start), `strict edge ${e.from} → ${e.to}`);
    for (let c = 0; c <= 32; c++) {
      for (let l = 0; l < 32; l++) {
        if (inside(lineX(c)) || inside(grid.bars[l].start)) assert.equal(strict.q(c, l), Infinity, `strict q(${c} → ${l})`);
      }
    }
    assert.ok(strict.q(20, 4) <= 0.5, `bar line 40 s is outside and 8.0 s only 0.1 s inside: q(20 → 4) = ${strict.q(20, 4)}`);
    // 8.0 s (bar 4) and 30.0 s (bar 15) are within 0.15 s of the phrase edges → not blocked by the vocals.
    assert.equal(strict.mask[20 * 32 + 4] & BLOCK.vocal, 0, 'bar line 8.0 s is only 0.1 s inside');
    assert.equal(strict.mask[15 * 32 + 31] & BLOCK.vocal, 0, 'bar line 30.0 s is only 0.1 s inside');
    assert.ok(strict.mask[12 * 32 + 28] & BLOCK.vocal, 'bar line 24 s is inside');
    const starts = new Set(sections.map((s) => s.startBar));
    const def = jumpDetails({ features, grid, sections, vocalsRms: env });
    for (const e of def.jump.edges) {
      if (inside(lineX(e.from)) || inside(grid.bars[e.to].start)) {
        assert.ok((e.from === 32 || starts.has(e.from)) && starts.has(e.to), `default edge ${e.from} → ${e.to} inside the phrase is a boundary seam`);
      }
    }
    assert.ok(def.q(8, 24) <= 0.5, 'section start 8 → section start 24 (identical) is exempt');
    assert.equal(def.q(10, 26), Infinity, 'a mid-section seam inside the phrase stays blocked');
  });

  test('chord rule: different first-beat triads block a seam only when both confidences are ≥ 0.6', () => {
    const grid = makeGrid(new Array(16).fill(4));
    const features = makeFeatures(grid, new Array(16).fill(0));
    const sections = secs([[0, 16]]);
    const tri = (b) => (b % 2 ? { root: 7, q: 'maj' } : { root: 0, q: 'maj' });
    const beatTriad = grid.beats.map((_, j) => tri(Math.floor(j / 4)));
    const hi = new Array(grid.beats.length).fill(0.9);
    const det = jumpDetails({ features, grid, sections, beatTriad, beatChordConf: hi });
    assert.ok(det.jump.edges.length > 0);
    for (const e of det.jump.edges) {
      if (e.from < 16) assert.equal(e.from % 2, e.to % 2, `edge ${e.from} → ${e.to} changes the chord`);
    }
    assert.ok(det.mask[5 * 16 + 2] & BLOCK.chord);
    assert.equal(det.mask[6 * 16 + 2] & BLOCK.chord, 0);
    const lo = hi.map((v, j) => (Math.floor(j / 4) === 5 ? 0.5 : v));
    const det2 = jumpDetails({ features, grid, sections, beatTriad, beatChordConf: lo });
    assert.equal(det2.mask[5 * 16 + 2] & BLOCK.chord, 0, 'bar 5 is not confident');
    // A section-boundary seam with different chords: blocked in the strict reading, exempt by default.
    const two = secs([[0, 8, 'verse'], [8, 16, 'chorus']]);
    const triB = grid.beats.map((_, j) => (Math.floor(j / 4) < 8 ? { root: 0, q: 'maj' } : { root: 5, q: 'maj' }));
    const strict = jumpDetails({ features, grid, sections: two, beatTriad: triB, beatChordConf: hi, boundaryExempt: false });
    const def = jumpDetails({ features, grid, sections: two, beatTriad: triB, beatChordConf: hi });
    assert.ok(strict.mask[8 * 16 + 0] & BLOCK.chord, 'chorus start (F) → verse start (C), strict');
    assert.equal(def.mask[8 * 16 + 0], 0, 'boundary seam exempt by default');
    assert.ok(Number.isFinite(def.q(8, 0)));
    assert.ok(strict.mask[10 * 16 + 2] & BLOCK.chord && def.mask[10 * 16 + 2] & BLOCK.chord, 'mid-section seams keep the rule');
    assert.equal(strict.mask[16 * 16 + 8] & BLOCK.chord, 0, 'the song-end bar line has no following bar: no chord rule');
  });

  test('fade-out bars: no cut out of them and no landing on them', () => {
    const counts = new Array(16).fill(4);
    const grid = makeGrid(counts);
    const loudOfBar = Array.from({ length: 16 }, (_, b) => (b >= 14 ? -40 : -20));
    const features = makeFeatures(grid, Array.from({ length: 16 }, (_, b) => b % 4), { loudOfBar });
    const sections = secs([[0, 8], [8, 12], [12, 16, 'outro']]);
    const det = jumpDetails({ features, grid, sections });
    assert.deepEqual(Array.from(det.fade).flatMap((v, i) => (v ? [i] : [])), [14, 15]);
    for (const e of det.jump.edges) {
      assert.ok(!(e.from >= 1 && det.fade[e.from - 1]), `cut at ${e.from} leaves a fade-out bar`);
      assert.ok(!det.fade[e.to], `landing on fade-out bar ${e.to}`);
    }
    assert.equal(det.q(16, 12), Infinity, 'again on the outro cuts out of its fade');
    assert.equal(det.mask[14 * 16 + 10] & BLOCK.fade, 0);
    assert.deepEqual([...fadeOutBars([-20, -20, -35, -20], [{ startBar: 0, endBar: 2 }, { startBar: 2, endBar: 4 }])], [0, 0, 1, 0]);
  });

  test('τ rule: at least ceil(nBars/4) cut bar lines have an edge; τ = clamp(k-th per-cut minimum, p10, p50)', () => {
    const { grid, features, sections } = periodicSong();
    const det = jumpDetails({ features, grid, sections });
    const nBars = 32;
    const need = Math.ceil(nBars / 4);
    const cuts = new Set(det.jump.edges.map((e) => e.from));
    assert.ok(cuts.size >= need, `${cuts.size} cut bar lines with an edge < ${need}`);
    // Independent τ from the seam matrix.
    const finite = [];
    const mins = [];
    for (let c = 0; c <= nBars; c++) {
      let m = Infinity;
      for (let l = 0; l < nBars; l++) {
        if (det.mask[c * nBars + l] === 0) {
          finite.push(det.dseam[c * nBars + l]);
          m = Math.min(m, det.dseam[c * nBars + l]);
        }
      }
      if (Number.isFinite(m)) mins.push(m);
    }
    mins.sort((a, b) => a - b);
    const tau = Math.min(percentile(finite, 0.5), Math.max(percentile(finite, 0.1), mins[need - 1]));
    assert.ok(Math.abs(det.tau - tau) < 1e-12, `τ ${det.tau} vs ${tau}`);
    assert.equal(det.jump.tau, Math.round(tau * 1e4) / 1e4);
    // Every cut whose best seam is ≤ τ has an edge (its q ≤ 1 / factor ≤ 1).
    for (let c = 0; c <= nBars; c++) {
      let best = Infinity;
      for (let l = 0; l < nBars; l++) if (det.mask[c * nBars + l] === 0) best = Math.min(best, det.dseam[c * nBars + l]);
      if (best <= det.tau) assert.ok(cuts.has(c), `cut ${c} (best Dseam ${best} ≤ τ) has no edge`);
    }
  });

  test('edges: ≤ 4 per cut, best first, q ≤ 1; soft preference for section and phrase starts', () => {
    const { grid, features, sections } = periodicSong();
    const det = jumpDetails({ features, grid, sections });
    const byCut = new Map();
    for (const e of det.jump.edges) {
      assert.ok(e.q <= 1 && e.q >= 0);
      const list = byCut.get(e.from) ?? [];
      if (list.length) assert.ok(list[list.length - 1].q <= e.q, 'ascending q');
      list.push(e);
      byCut.set(e.from, list);
    }
    for (const list of byCut.values()) assert.ok(list.length <= 4);
    assert.equal(det.factor[16], 0.8, 'section start');
    assert.equal(det.factor[20], 0.9, '4-bar phrase start inside its section');
    assert.equal(det.factor[21], 1);
    const c = 22;
    assert.ok(Math.abs(det.q(c, 6) - (det.dseam[c * 32 + 6] / det.tau) * 1) < 1e-12);
  });
});

describe('cue tables and JSON', () => {
  test('againQ / nextQ / outQ / vampQ follow §A5.4 and the result validates against the analysis schema', () => {
    const a = structuredClone(FIXTURE);
    const grid = a;
    const patternOfSection = { A: [0, 1], B: [2, 3, 4, 5], C: [6, 7, 8, 9], D: [10, 11] };
    const pat = [];
    for (const s of a.sections) for (let b = s.startBar; b < s.endBar; b++) pat[b] = patternOfSection[s.group][b - s.startBar];
    const features = makeFeatures(grid, pat);
    const det = jumpDetails({ features, grid, sections: a.sections });
    const j = det.jump;
    const nBars = a.bars.length;
    assert.equal(j.againQ.length, a.sections.length);
    for (const k of ['nextQ', 'outQ']) assert.equal(j[k].length, nBars);
    for (const n of [1, 2, 4]) assert.equal(j.vampQ[n].length, nBars);
    const r4 = (v) => (Number.isFinite(v) ? Math.round(v * 1e4) / 1e4 : null);
    a.sections.forEach((s, i) => assert.equal(j.againQ[i], r4(det.q(s.endBar, s.startBar)), `againQ[${i}]`));
    for (let b = 0; b < nBars; b++) {
      const si = a.sections.findIndex((s) => b >= s.startBar && b < s.endBar);
      const next = a.sections[si + 1];
      assert.equal(j.nextQ[b], next ? r4(det.q(b, next.startBar)) : null, `nextQ[${b}]`);
      assert.equal(j.outQ[b], r4(det.q(b, 14)), `outQ[${b}] (outro starts at bar 14)`);
      for (const n of [1, 2, 4]) {
        const s = a.sections[si];
        const aligned = (b - s.startBar) % n === 0 && b + n <= s.endBar;
        assert.equal(j.vampQ[n][b], aligned ? r4(det.q(b + n, b)) : null, `vampQ[${n}][${b}]`);
      }
    }
    assert.equal(j.vampQ[4][2], r4(det.q(6, 2)), 'verse 2–6 holds one aligned 4-bar group');
    assert.equal(j.vampQ[4][0], null, 'the 2-bar intro holds no 4-bar group');
    assert.ok(j.againQ.every((v) => v === null || v > 0));
    assert.ok(j.againQ[1] !== null && j.againQ[3] !== null, 'verse repeats are finite');
    assert.ok(det.q(10, 2) <= 0.5, 'verse 2 start → verse 1 start is seamless');
    const out = { ...a, jump: JSON.parse(JSON.stringify(j)) };
    assert.deepEqual(validateAnalysis(out), []);
    assert.deepEqual(buildJumpGraph({ features, grid, sections: a.sections }), j);
  });

  test('outQ falls back to the last section when no section is labelled outro', () => {
    const grid = makeGrid(new Array(12).fill(4));
    const features = makeFeatures(grid, Array.from({ length: 12 }, (_, b) => b % 4));
    const det = jumpDetails({ features, grid, sections: secs([[0, 4], [4, 8], [8, 12, 'chorus']]) });
    assert.equal(det.jump.outQ[2], Math.round(det.q(2, 8) * 1e4) / 1e4);
    const none = jumpDetails({ features, grid });
    assert.ok(none.jump.againQ.length === 1 && none.jump.nextQ.every((v) => v === null));
  });

  test('out target (fix round 4): the last outro, else the last section that is not a silent tail; BarGraph agrees', async () => {
    const jg = await import('../../js/analysis/jumpgraph.js');
    const { BarGraph } = await import('../../js/nav/bar-graph.js');
    const grid = makeGrid(new Array(20).fill(4));
    const features = makeFeatures(grid, Array.from({ length: 20 }, (_, b) => b % 4));
    const cases = [
      [[[0, 4, 'intro'], [4, 12, 'verse'], [12, 16, 'chorus'], [16, 20, 'silence']], 2], // silent tail skipped
      [[[0, 4, 'intro'], [4, 12, 'outro'], [12, 16, 'inst'], [16, 20, 'silence']], 1], // an outro wins wherever it is
      [[[0, 8, 'verse'], [8, 12, 'silence'], [12, 16, 'chorus'], [16, 20, 'silence']], 2], // inner silence is not a tail
      [[[0, 8, 'verse'], [8, 16, 'chorus'], [16, 20, 'chorus']], 2], // basic: no outro label, the last section
      [[[0, 20, 'silence']], 0],
    ];
    const a = structuredClone(FIXTURE);
    for (const [list, want] of cases) {
      const sections = secs(list);
      assert.equal(jg.outroSectionIndex(sections), want, JSON.stringify(list));
      const det = jumpDetails({ features, grid, sections });
      const o = sections[want].startBar;
      const r4 = (v) => (Number.isFinite(v) ? Math.round(v * 1e4) / 1e4 : null);
      for (let b = 0; b < 20; b++) assert.equal(det.jump.outQ[b], r4(det.q(b, o)), `outQ[${b}] → bar ${o}`);
      // the cue router's target is the same section
      const bars = grid.bars.map((x) => ({ ...x }));
      const analysis = {
        ...a, durationS: grid.durationS, beats: grid.beats, beatInBar: grid.beatInBar, beatConf: grid.beats.map(() => 1), bars,
        sections: sections.map((s, i) => ({ ...s, start: bars[s.startBar].start, end: s.endBar < 20 ? bars[s.endBar].start : grid.durationS, group: 'A', name: `S${i}` })),
        jump: det.jump,
      };
      const g = new BarGraph(analysis);
      assert.deepEqual(g.outroTarget(), { section: want, startBar: o }, JSON.stringify(list));
    }
    assert.equal(jg.outroSectionIndex([]), -1);
  });

  test('block reasons are named', () => {
    assert.deepEqual(blockReasons(BLOCK.chord | BLOCK.vocal), ['chord', 'vocal']);
    assert.deepEqual(blockReasons(0), []);
  });
});

describe('vocal phrases', () => {
  test('threshold max(p90 − 20 dB, −45 dBFS), gaps < 0.4 s merged, runs < 0.5 s dropped', () => {
    const fps = 50;
    const env = new Float32Array(30 * fps).fill(-90);
    const on = (a, b, v = -10) => { for (let i = Math.round(a * fps); i < Math.round(b * fps); i++) env[i] = v; };
    on(1, 2); on(2.3, 3); // gap 0.3 s → merged
    on(5, 6); on(6.5, 7); // gap 0.5 s → separate
    on(10, 10.4); // 0.4 s → dropped
    on(12, 13, -32); // below p90 − 20 = −30 → not a phrase
    on(20, 22, -25); // above
    assert.equal(percentile(env, 0.9), -10);
    assert.deepEqual(vocalPhrases(env, { fps }), [[1, 3], [5, 6], [6.5, 7], [20, 22]]);
    // Floor: a quiet stem (p90 − 20 below −45) uses −45 dBFS.
    const q = new Float32Array(10 * fps).fill(-100);
    for (let i = 0; i < 2 * fps; i++) q[i] = -50;
    for (let i = 4 * fps; i < 5 * fps; i++) q[i] = -40;
    assert.deepEqual(vocalPhrases(q, { fps }), [[4, 5]]);
    assert.deepEqual(vocalPhrases(null), []);
  });
});

describe('intensity', () => {
  test('per-bar RMS in dBFS (full-scale sine −3.01 dB, silence floored at −100 dB)', () => {
    const grid = makeGrid([4, 4, 4]);
    const sr = 22050;
    const x = new Float32Array(Math.round(grid.durationS * sr));
    for (let i = 0; i < 2 * sr * 2; i++) x[i] = Math.sin((2 * Math.PI * 441 * i) / sr);
    const db = barLevelsDb(x, grid);
    assert.equal(db.length, 3);
    assert.ok(Math.abs(db[0] + 3.01) < 0.02 && Math.abs(db[1] + 3.01) < 0.02, JSON.stringify(db));
    assert.equal(db[2], -100);
  });

  test('flux peak picking: local maxima above median + 3·MAD, ≥ 50 ms apart, the higher one kept', () => {
    const fps = 100;
    const flux = Float32Array.from({ length: 300 }, (_, i) => ((i * 37) % 100) / 50); // baseline in [0, 2)
    const set = { 50: 10, 53: 12, 120: 3, 121: 3, 250: 3.2, 255: 3.1 };
    for (const [i, v] of Object.entries(set)) flux[+i] = v;
    const thr = median(flux) + 3 * mad(flux);
    assert.ok(thr > 2 && thr < 3, `threshold ${thr}`);
    flux[200] = thr - 0.01; // a local maximum just below the threshold
    for (const i of [199, 201]) flux[i] = 0;
    // 50 → 53 (30 ms apart): the higher one stays; 120–121 plateau: its first frame; 250/255: 50 ms apart, both stay.
    const t = Array.from(fluxPeaks(flux, { fps }), (v) => Math.round(v * fps));
    assert.deepEqual(t, [53, 120, 250, 255]);
  });

  test('drum onsets: every hit is found, onsets ≥ 50 ms apart, counted per beat', () => {
    const grid = makeGrid([4, 4, 4, 4]);
    const sr = 22050;
    const x = new Float32Array(Math.round(grid.durationS * sr));
    const hits = [];
    for (let t = 0.0; t < grid.durationS - 0.1; t += 0.25) hits.push(t);
    hits.push(3.03); // 30 ms after the hit at 3.0: merged into one onset
    const rnd = prng(5);
    for (const t of hits) {
      const i0 = Math.round(t * sr);
      for (let i = 0; i < 0.06 * sr && i0 + i < x.length; i++) x[i0 + i] += (rnd() - 0.5) * Math.exp(-i / (0.01 * sr));
    }
    const on = drumOnsets(x);
    for (let k = 1; k < on.length; k++) assert.ok(on[k] - on[k - 1] >= 0.05);
    const per = onsetsPerBeat(on, grid);
    assert.equal(per.length, 16);
    for (const t of hits.slice(0, -1)) assert.ok(Array.from(on).some((o) => Math.abs(o - t) <= 0.025), `hit at ${t}`);
    assert.ok(!Array.from(on).some((o) => o > 3.005 && o < 3.045), 'the hit 30 ms after another is not a separate onset');
    grid.beats.forEach((b, j) => {
      const end = grid.beats[j + 1] ?? grid.durationS;
      assert.equal(per[j], Array.from(on).filter((o) => o >= b && o < end).length, `beat ${j}`);
      assert.ok(per[j] >= 2, `beat ${j} holds two hits`);
    });
    assert.equal(spectralFlux(new Float32Array(0)).length, 0);
    assert.equal(fluxPeaks(new Float32Array(2)).length, 0);
  });

  test('stemIntensity lists stems in model order with one row per stem', () => {
    const grid = makeGrid([4, 4]);
    const n = Math.round(grid.durationS * 22050);
    const r = stemIntensity({ vocals: new Float32Array(n), drums: new Float32Array(n), piano: new Float32Array(n) }, grid);
    assert.deepEqual(r.stems, ['drums', 'vocals', 'piano']);
    assert.equal(r.barDb.length, 3);
    assert.ok(r.barDb.every((row) => row.length === 2 && row.every((v) => v === -100)));
    assert.deepEqual(r.drumOnsetsPerBeat, new Array(8).fill(0));
    assert.deepEqual(stemIntensity({ bass: new Float32Array(n) }, grid).drumOnsetsPerBeat, new Array(8).fill(0));
  });
});

// ------------------------------------------------------------------------------------- stage B

/** A synthetic plan in the cqt-plan.bin layout (two coefficients per bin; see cqt.test.mjs). */
function makePlanBytes() {
  const octaves = 6, bpo = 24, nBins = 144, C = 288, taps = 255, half = 128;
  const gen = new TextEncoder().encode('synthetic test plan');
  const align = (v) => Math.ceil(v / 4) * 4;
  let off = 128;
  const genOff = off; off = align(off + gen.length);
  const octOff = off; off += octaves * 32;
  const rowOff = off; off += (nBins + 1) * 4;
  const binOff = off; off += C * 4;
  const coefOff = off; off += C * 8;
  const lenOff = off; off += nBins * 4;
  const downOff = off; off += half * 4;
  const u8 = new Uint8Array(off);
  const dv = new DataView(u8.buffer);
  dv.setUint32(0, 0x5451434d, true); dv.setUint32(4, 1, true); dv.setUint32(8, 128, true); dv.setUint32(12, 1, true);
  dv.setFloat64(16, 22050, true); dv.setUint32(24, 2048, true); dv.setUint32(28, nBins, true); dv.setUint32(32, bpo, true);
  dv.setUint32(36, 1, true); dv.setFloat64(40, 32.70319566257483, true); dv.setUint32(48, octaves, true);
  dv.setUint32(52, taps, true); dv.setUint32(56, C, true); dv.setUint32(60, off - 128, true);
  dv.setUint32(64, gen.length, true); dv.setUint32(68, genOff, true);
  [octOff, rowOff, binOff, coefOff, lenOff, downOff].forEach((v, i) => dv.setUint32(72 + 4 * i, v, true));
  u8.set(gen, genOff);
  for (let o = 0; o < octaves; o++) {
    const b = octOff + 32 * o;
    dv.setUint32(b, o, true); dv.setFloat64(b + 4, 11025 / 2 ** o, true); dv.setUint32(b + 12, 1024 / 2 ** o, true);
    dv.setUint32(b + 16, 512, true); dv.setUint32(b + 20, 120 - 24 * o, true); dv.setUint32(b + 24, 24, true);
  }
  for (let b = 0; b <= nBins; b++) dv.setUint32(rowOff + 4 * b, 2 * b, true);
  for (let b = 0; b < nBins; b++) {
    dv.setUint32(binOff + 8 * b, 2 + 10 * (b % 24), true); dv.setUint32(binOff + 8 * b + 4, 3 + 10 * (b % 24), true);
    dv.setFloat32(coefOff + 16 * b, 1, true); dv.setFloat32(coefOff + 16 * b + 12, 0.5, true);
  }
  for (let d = 0; d < half; d++) dv.setFloat32(downOff + 4 * d, d === 0 ? 0.35 : 0.1 / d, true);
  u8.set(createHash('sha256').update(u8.subarray(128)).digest(), 96);
  return u8;
}

const fakeOrt = { Tensor: class { constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims; } } };

/** A ChordMini stand-in that votes C major on every frame. */
const fakeChordMini = {
  inputNames: ['features'],
  outputNames: ['logits'],
  runs: 0,
  async run(feeds) {
    this.runs++;
    assert.deepEqual(feeds.features.dims, [16, 108, 144]);
    const out = new Float32Array(16 * 108 * 170);
    for (let i = 0; i < 16 * 108; i++) out[i * 170 + 1] = 5;
    return { logits: { data: out } };
  },
};

/** Six synthetic stereo stems for the 32 s fixture grid (htdemucs6s names). */
function fixtureStems(frames) {
  const sr = 44100;
  const stems = {};
  const mk = (fn) => {
    const L = new Float32Array(frames);
    const R = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
      const v = fn(i / sr);
      L[i] = v;
      R[i] = 0.9 * v;
    }
    return [L, R];
  };
  const rnd = prng(11);
  stems.drums = mk((t) => { const ph = t % 0.5; return ph < 0.04 ? (rnd() - 0.5) * Math.exp(-ph / 0.01) : 0; });
  stems.bass = mk((t) => 0.2 * Math.sin(2 * Math.PI * 65.4 * t));
  stems.other = mk((t) => 0.1 * (Math.sin(2 * Math.PI * 261.6 * t) + Math.sin(2 * Math.PI * 329.6 * t) + Math.sin(2 * Math.PI * 392 * t)));
  stems.vocals = mk((t) => (t >= 4 && t < 20 ? 0.2 * Math.sin(2 * Math.PI * 440 * t) : 0));
  stems.guitar = mk((t) => { if (t < 4) return 0; const ph = t % 0.25; return 0.3 * Math.sin(2 * Math.PI * 196 * t) * Math.exp(-ph / 0.05); });
  stems.piano = [new Float32Array(frames), new Float32Array(frames)];
  return stems;
}

describe('stage B', () => {
  const analysisA = { ...structuredClone(FIXTURE), chords: null, key: null, jump: null, intensity: null, stageB: 'pending' };
  const frames = Math.round(FIXTURE.durationS * 44100);
  const stems = fixtureStems(frames);
  const songId = FIXTURE.songId;
  const dir = ['songs', songId, 'analysis', 'a1'];
  const stemPaths = Object.fromEntries(Object.keys(stems).map((k) => [k, ['songs', songId, 'stems', 'htdemucs6s', `${k}.s16`]]));
  const planBytes = makePlanBytes();

  function env(over = {}) {
    const log = { order: [], outstanding: 0, maxOutstanding: 0, writes: [], progress: [] };
    const e = {
      songId, modelId: 'htdemucs6s', stemPaths, frames, dir, analysisA,
      ort: fakeOrt,
      getSession: async (id) => { assert.equal(id, 'chordmini'); return fakeChordMini; },
      getModelBytes: async (id) => { assert.equal(id, 'cqtplan'); return planBytes; },
      readStem: async (name) => {
        log.outstanding++;
        log.maxOutstanding = Math.max(log.maxOutstanding, log.outstanding);
        log.order.push(name);
        await new Promise((r) => setTimeout(r, 3));
        log.outstanding--;
        return stems[name].map((c) => c.slice());
      },
      writeFile: async (path, data) => { log.writes.push({ path, bytes: data.byteLength, data }); },
      onProgress: (stage, value, max) => log.progress.push(`${stage}:${value}/${max}`),
      ...over,
    };
    return { e, log };
  }

  test('runStageB reads one stem at a time, in model order, and returns chords, key, jump, intensity and the reference', async () => {
    const { e, log } = env();
    const r = await runStageB(e);
    assert.equal(log.maxOutstanding, 1, 'never two stem reads outstanding');
    assert.deepEqual(log.order, ['drums', 'bass', 'other', 'vocals', 'guitar', 'piano']);
    assert.deepEqual(r.chords.beatChord, new Array(64).fill(1));
    assert.deepEqual(r.key, { tonic: 0, mode: 'major', conf: r.key.conf, alt: r.key.alt });
    assert.equal(r.jump.version, 1);
    assert.equal(r.intensity.barDb.length, 6);
    assert.ok(r.intensity.barDb.every((row) => row.length === 16));
    assert.deepEqual(r.intensity.stems, ['drums', 'bass', 'other', 'vocals', 'guitar', 'piano']);
    assert.ok(r.intensity.barDb[5].every((v) => v === -100), 'silent piano');
    assert.equal(r.intensity.drumOnsetsPerBeat.length, 64);
    assert.equal(r.intensity.instrumentOnsetRate.length, 16);
    assert.equal(r.intensity.instrumentActiveFrac.length, 16);
    assert.ok(r.intensity.instrumentActiveFrac[0] < 0.1 && r.intensity.instrumentActiveFrac[5] > 0.5, JSON.stringify(r.intensity.instrumentActiveFrac));
    assert.ok(r.intensity.instrumentOnsetRate[0] === 0 && r.intensity.instrumentOnsetRate[5] > 2, JSON.stringify(r.intensity.instrumentOnsetRate));
    const name = followerRefName(44100, 'htdemucs6s');
    assert.equal(name, `follower-44100-f${FEATURE_VERSION}-htdemucs6s.bin`);
    assert.deepEqual(r.followerRef, { sr: 44100, featureVersion: FEATURE_VERSION, modelId: 'htdemucs6s', file: `analysis/a1/${name}` });
    assert.equal(log.writes.length, 1);
    assert.deepEqual(log.writes[0].path, [...dir, name]);
    const { decodeRef } = await import('../../js/follow/reference.js');
    const ref = decodeRef(log.writes[0].data);
    assert.equal(ref.nRef, Math.ceil(frames / 882));
    assert.equal(ref.meta.modelId, 'htdemucs6s');
    assert.equal(ref.meta.stem, 'guitar');
    assert.deepEqual(ref.instrumentOnsetRate, r.intensity.instrumentOnsetRate);
    for (const s of ['chords', 'jump', 'intensity', 'follower-ref']) assert.ok(log.progress.some((p) => p.startsWith(`${s}:`)), `progress ${s}`);
    const merged = { ...analysisA, chords: r.chords, key: r.key, jump: r.jump, intensity: r.intensity, stageB: 'done' };
    assert.deepEqual(validateAnalysis(JSON.parse(JSON.stringify(merged))), []);
    assert.ok(r.info.vocalPhrases.length === 1 && Math.abs(r.info.vocalPhrases[0][0] - 4) < 0.05, JSON.stringify(r.info.vocalPhrases));
  });

  test('stems that are not in stemPaths are not read; a short stem is an error', async () => {
    const { e, log } = env({ stemPaths: { drums: stemPaths.drums, guitar: stemPaths.guitar, bass: stemPaths.bass } });
    const r = await runStageB(e);
    assert.deepEqual(log.order, ['drums', 'bass', 'guitar']);
    assert.deepEqual(r.intensity.stems, ['drums', 'bass', 'guitar']);
    const { e: bad } = env({ readStem: async (n) => stems[n].map((c) => c.subarray(0, 1000)) });
    await assert.rejects(runStageB(bad), /stem drums has/);
  });

  test('an aborted signal stops stage B with AbortError before the next stem is read', async () => {
    const ac = new AbortController();
    const read = [];
    const { e } = env({ signal: ac.signal, readStem: async (n) => { read.push(n); ac.abort(); return stems[n]; } });
    await assert.rejects(runStageB(e), { name: 'AbortError' });
    assert.deepEqual(read, ['drums']);
  });

  test('reduceStems: harm22k = harmonic stems, backing22k = every stem but the instrument (§6.1)', async () => {
    const n = 44100;
    const tone = (f, a) => [0, 1].map((c) => Float32Array.from({ length: n }, (_, i) => a * (c ? 0.8 : 1) * Math.sin((2 * Math.PI * f * i) / 44100)));
    const st = { drums: tone(100, 0.1), bass: tone(55, 0.2), other: tone(330, 0.1), vocals: tone(440, 0.1), guitar: tone(196, 0.3), piano: tone(262, 0.05) };
    const g = makeGrid([4, 4]);
    const r = await reduceStems({ modelId: 'htdemucs6s', stemPaths: Object.fromEntries(Object.keys(st).map((k) => [k, k])), frames: n, readStem: async (k) => st[k], grid: { ...g, durationS: 1 } });
    const sum = (names) => {
      const L = new Float32Array(n);
      const R = new Float32Array(n);
      for (const k of names) for (let i = 0; i < n; i++) { L[i] += st[k][0][i]; R[i] += st[k][1][i]; }
      return decimate2(monoMean([L, R]));
    };
    const close = (a, b) => a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) < 1e-5);
    assert.ok(close(r.harm22k, sum(['bass', 'other', 'guitar', 'piano'])), 'harm22k');
    assert.ok(close(r.backing22k, sum(['drums', 'bass', 'other', 'vocals', 'piano'])), 'backing22k');
    assert.equal(r.inst, 'guitar');
    assert.ok(close(r.instrument44k, monoMean(st.guitar)), 'instrument44k');
    assert.equal(r.vocalsRms.length, 50);
    const four = await reduceStems({ modelId: 'scnet4', stemPaths: { drums: 1, bass: 1, other: 1, vocals: 1 }, frames: n, readStem: async (k) => st[k], grid: { ...g, durationS: 1 } });
    assert.equal(four.inst, 'other');
    assert.ok(close(four.harm22k, sum(['bass', 'other'])) && close(four.backing22k, sum(['drums', 'bass', 'vocals'])), '4-stem model');
  });

  test('runFollowerRef reads only the instrument stem and returns the per-bar values', async () => {
    const { e, log } = env({ analysisA: undefined, readJson: async (path) => { assert.deepEqual(path, [...dir, 'analysis.json']); return analysisA; }, sr: 44100 });
    const r = await runFollowerRef(e);
    assert.deepEqual(log.order, ['guitar']);
    assert.equal(r.instrumentOnsetRate.length, 16);
    assert.equal(r.followerRef.file, `analysis/a1/follower-44100-f${FEATURE_VERSION}-htdemucs6s.bin`);
    assert.equal(log.writes.length, 1);
    const { e: e48 } = env({ sr: 48000 });
    await assert.rejects(runFollowerRef(e48), /48000/);
  });

  test('helpers: song-relative paths and the 50 fps level envelope', () => {
    assert.equal(songRelative(['songs', 'abc', 'analysis', 'a1'], 'abc', 'f.bin'), 'analysis/a1/f.bin');
    assert.equal(songRelative('songs/abc/analysis/a1', 'abc', 'f.bin'), 'analysis/a1/f.bin');
    const x = new Float32Array(44100);
    for (let i = 0; i < 22050; i++) x[i] = Math.sin((2 * Math.PI * 1000 * i) / 44100);
    const env50 = levelEnvelopeDb(x);
    assert.equal(env50.length, 50);
    assert.ok(Math.abs(env50[10] + 3.01) < 0.05);
    assert.equal(env50[40], JUMP.floorDb);
  });

  // ---- per instrument stem (instruments round, D27-D29) ----

  /** One default-stem (guitar) stage B, shared by the per-stem tests below. */
  let guitarRun = null;
  const guitarStageB = () => (guitarRun ??= runStageB(env().e));
  const refName = (modelId, stem) => `follower-44100-f${FEATURE_VERSION}-${modelId}${stem ? `-${stem}` : ''}.bin`;

  test('resolveStem and followerRefName: the legacy stem by default; a stem the model lacks throws', () => {
    assert.equal(resolveStem({ modelId: 'htdemucs6s' }), 'guitar');
    assert.equal(resolveStem({ modelId: 'htdemucs6s', stem: null }), 'guitar');
    assert.equal(resolveStem({ modelId: 'htdemucs6s_full' }), 'guitar');
    assert.equal(resolveStem({ modelId: 'scnet4' }), 'other');
    assert.equal(resolveStem({ modelId: 'htdemucs6s', stem: 'bass' }), 'bass');
    assert.equal(resolveStem({ modelId: 'scnet4', stem: 'vocals' }), 'vocals');
    assert.throws(() => resolveStem({ modelId: 'scnet4', stem: 'piano' }), RangeError);
    assert.throws(() => resolveStem({ modelId: 'scnet4', stem: 'guitar' }), RangeError);
    assert.throws(() => resolveStem({ modelId: 'htdemucs6s', stem: 'keys' }), RangeError, 'an instrument id is not a stem');
    assert.throws(() => resolveStem({ modelId: 'beatthis' }), TypeError, 'not a separation model');
    assert.equal(followerRefName(44100, 'htdemucs6s'), refName('htdemucs6s'));
    assert.equal(followerRefName(44100, 'htdemucs6s', 'guitar'), refName('htdemucs6s'));
    assert.equal(followerRefName(44100, 'htdemucs6s', 'bass'), refName('htdemucs6s', 'bass'));
    assert.equal(followerRefName(44100, 'scnet4', 'other'), refName('scnet4'));
    assert.equal(followerRefName(44100, 'scnet4', 'vocals'), refName('scnet4', 'vocals'));
  });

  test('resolveStem is resolveRefStem, with stage B\'s prefix on a RangeError: one rule, so the job stem cannot drift from its file and entry', () => {
    /** @param {() => any} f */
    const outcome = (f) => {
      try {
        return { value: f() };
      } catch (e) {
        return { error: e };
      }
    };
    const models = ['htdemucs6s', 'htdemucs6s_full', 'scnet4', 'beatthis', 'bogus'];
    const stems = [undefined, null, '', 'bogus', ...STEM_NAMES, ...INSTRUMENTS];
    for (const m of models) {
      for (const s of stems) {
        const at = `${m} ${String(s)}`;
        const ref = outcome(() => resolveRefStem(/** @type {any} */ (m), /** @type {any} */ (s)));
        const job = outcome(() => resolveStem({ modelId: m, stem: /** @type {any} */ (s) }));
        if (!ref.error) {
          assert.equal(job.error, undefined, at);
          assert.equal(job.value, ref.value, at);
        } else if (ref.error instanceof RangeError) {
          assert.ok(job.error instanceof RangeError, at);
          assert.equal(job.error.message, `stage B: ${ref.error.message}`, at);
        } else {
          assert.equal(job.error?.constructor, ref.error.constructor, at);
          assert.equal(job.error.message, ref.error.message, at);
        }
      }
    }
  });

  test('the default stem keeps the legacy intensity: the pair in its place, no parts (same JSON as before this round)', async () => {
    const g = await guitarStageB();
    assert.deepEqual(Object.keys(g.intensity), ['stems', 'barDb', 'drumOnsetsPerBeat', 'instrumentOnsetRate', 'instrumentActiveFrac']);
    assert.equal(g.info.instrument, 'guitar');
    assert.equal(JSON.stringify(g.followerRef), JSON.stringify({ sr: 44100, featureVersion: FEATURE_VERSION, modelId: 'htdemucs6s', file: `analysis/a1/${refName('htdemucs6s')}` }));
    // An explicit legacy stem is the same job as no stem.
    const { e, log } = env({ stem: 'guitar' });
    const r = await runStageB(e);
    assert.equal(JSON.stringify(r.intensity), JSON.stringify(g.intensity));
    assert.equal(JSON.stringify(r.followerRef), JSON.stringify(g.followerRef));
    assert.deepEqual(log.writes[0].path, [...dir, refName('htdemucs6s')]);
  });

  test('runStageB with stem bass: the -bass reference, its entry, intensity.parts.bass per bar; jump, chords and key are the guitar run\'s', async () => {
    const g = await guitarStageB();
    const { e, log } = env({ stem: 'bass' });
    const r = await runStageB(e);
    assert.equal(log.maxOutstanding, 1);
    assert.deepEqual(log.order, ['drums', 'bass', 'other', 'vocals', 'guitar', 'piano']);
    const name = refName('htdemucs6s', 'bass');
    assert.equal(name, 'follower-44100-f2-htdemucs6s-bass.bin');
    assert.equal(log.writes.length, 1);
    assert.deepEqual(log.writes[0].path, [...dir, name]);
    assert.equal(JSON.stringify(r.followerRef), JSON.stringify({ sr: 44100, featureVersion: FEATURE_VERSION, modelId: 'htdemucs6s', file: `analysis/a1/${name}`, stem: 'bass' }));
    const ref = decodeRef(log.writes[0].data);
    assert.equal(ref.meta.stem, 'bass');
    assert.equal(ref.meta.modelId, 'htdemucs6s');
    assert.equal(ref.meta.profile?.id, 'bass');
    assert.equal(ref.meta.onsetRawF, true);
    assert.ok(ref.onsetRawF instanceof Float32Array && ref.onsetRawF.length === ref.nRef, 'onsetRawF array of nRef values');
    // Rates: the part's, per bar; the legacy pair stays null.
    assert.deepEqual(Object.keys(r.intensity), ['stems', 'barDb', 'drumOnsetsPerBeat', 'instrumentOnsetRate', 'instrumentActiveFrac', 'parts']);
    assert.equal(r.intensity.instrumentOnsetRate, null);
    assert.equal(r.intensity.instrumentActiveFrac, null);
    assert.deepEqual(Object.keys(r.intensity.parts), ['bass']);
    const { onsetRate, activeFrac } = r.intensity.parts.bass;
    assert.equal(onsetRate.length, 16);
    assert.equal(activeFrac.length, 16);
    assert.deepEqual(onsetRate, ref.instrumentOnsetRate);
    assert.deepEqual(activeFrac, ref.instrumentActiveFrac);
    assert.ok(activeFrac.every((v) => v > 0.5), `the fixture bass plays every bar: ${JSON.stringify(activeFrac)}`);
    assert.notDeepEqual(activeFrac, g.intensity.instrumentActiveFrac, 'not the guitar rates (tacet intro)');
    assert.equal(r.info.instrument, 'bass');
    // The seam backing is every stem but guitar whatever the instrument (D28): the song analysis is unchanged.
    assert.deepEqual(r.jump, g.jump);
    assert.deepEqual(r.chords, g.chords);
    assert.deepEqual(r.key, g.key);
    assert.deepEqual(r.info.fadeBars, g.info.fadeBars);
    assert.equal(r.info.tau, g.info.tau);
    const { parts, ...rest } = r.intensity;
    assert.equal(JSON.stringify(rest), JSON.stringify({ ...g.intensity, instrumentOnsetRate: null, instrumentActiveFrac: null }));
    const merged = { ...analysisA, chords: r.chords, key: r.key, jump: r.jump, intensity: r.intensity, stageB: 'done' };
    assert.deepEqual(validateAnalysis(JSON.parse(JSON.stringify(merged))), []);
  });

  test('runStageB with stem vocals on scnet4: the -vocals reference with the vocals profile and intensity.parts.vocals', async () => {
    const four = { drums: stemPaths.drums, bass: stemPaths.bass, other: stemPaths.other, vocals: stemPaths.vocals };
    const { e, log } = env({ modelId: 'scnet4', stem: 'vocals', stemPaths: four });
    const r = await runStageB(e);
    assert.deepEqual(log.order, ['drums', 'bass', 'other', 'vocals']);
    const name = refName('scnet4', 'vocals');
    assert.deepEqual(log.writes.map((w) => w.path), [[...dir, name]]);
    assert.equal(JSON.stringify(r.followerRef), JSON.stringify({ sr: 44100, featureVersion: FEATURE_VERSION, modelId: 'scnet4', file: `analysis/a1/${name}`, stem: 'vocals' }));
    const ref = decodeRef(log.writes[0].data);
    assert.equal(ref.meta.stem, 'vocals');
    assert.equal(ref.meta.profile?.id, 'vocals');
    assert.equal(ref.onsetRawF, undefined, 'only bass carries onsetRawF');
    assert.deepEqual(r.intensity.stems, ['drums', 'bass', 'other', 'vocals']);
    assert.equal(r.intensity.instrumentOnsetRate, null);
    assert.equal(r.intensity.instrumentActiveFrac, null);
    assert.deepEqual(Object.keys(r.intensity.parts), ['vocals']);
    const a = r.intensity.parts.vocals.activeFrac;
    assert.equal(a.length, 16);
    assert.equal(r.intensity.parts.vocals.onsetRate.length, 16);
    // The fixture sings from 4 s to 20 s: bars 2-9 of the 2 s bars.
    assert.ok(a[0] < 0.1 && a[5] > 0.5 && a[12] < 0.1, JSON.stringify(a));
    assert.equal(r.info.instrument, 'vocals');
    const merged = { ...analysisA, chords: r.chords, key: r.key, jump: r.jump, intensity: r.intensity, stageB: 'done' };
    assert.deepEqual(validateAnalysis(JSON.parse(JSON.stringify(merged))), []);
    // The legacy stem of scnet4 (other) keeps the legacy name and entry.
    const { e: eo, log: lo } = env({ modelId: 'scnet4', stemPaths: four });
    const ro = await runStageB(eo);
    assert.deepEqual(lo.writes.map((w) => w.path), [[...dir, refName('scnet4')]]);
    assert.equal(JSON.stringify(ro.followerRef), JSON.stringify({ sr: 44100, featureVersion: FEATURE_VERSION, modelId: 'scnet4', file: `analysis/a1/${refName('scnet4')}` }));
    assert.equal(ro.intensity.parts, undefined);
    assert.equal(ro.intensity.instrumentActiveFrac.length, 16);
  });

  test('a stem the model lacks throws before any stem is read (stage B, reduceStems)', async () => {
    for (const [modelId, stem] of [['scnet4', 'piano'], ['scnet4', 'guitar'], ['htdemucs6s', 'keys'], ['htdemucs6s', 'banjo']]) {
      const { e, log } = env({ modelId, stem });
      await assert.rejects(runStageB(e), RangeError, `${modelId}/${stem}`);
      assert.deepEqual(log.order, [], `${modelId}/${stem}: nothing read`);
      assert.equal(log.writes.length, 0);
    }
  });

  test('reduceStems with stem bass (htdemucs6s) or vocals (scnet4): instrument44k is that stem, backing22k still excludes only guitar', async () => {
    const n = 44100;
    const tone = (f, a) => [0, 1].map((c) => Float32Array.from({ length: n }, (_, i) => a * (c ? 0.8 : 1) * Math.sin((2 * Math.PI * f * i) / 44100)));
    const st = { drums: tone(100, 0.1), bass: tone(55, 0.2), other: tone(330, 0.1), vocals: tone(440, 0.1), guitar: tone(196, 0.3), piano: tone(262, 0.05) };
    const g = makeGrid([4, 4]);
    const sum = (names) => {
      const L = new Float32Array(n);
      const R = new Float32Array(n);
      for (const k of names) for (let i = 0; i < n; i++) { L[i] += st[k][0][i]; R[i] += st[k][1][i]; }
      return decimate2(monoMean([L, R]));
    };
    const close = (a, b) => a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) < 1e-5);
    const six = { stemPaths: Object.fromEntries(Object.keys(st).map((k) => [k, k])), frames: n, readStem: async (k) => st[k], grid: { ...g, durationS: 1 } };
    const r = await reduceStems({ modelId: 'htdemucs6s', stem: 'bass', ...six });
    assert.equal(r.inst, 'bass');
    assert.ok(close(r.instrument44k, monoMean(st.bass)), 'instrument44k is the bass');
    assert.ok(close(r.backing22k, sum(['drums', 'bass', 'other', 'vocals', 'piano'])), 'backing22k: every stem but guitar');
    assert.ok(close(r.harm22k, sum(['bass', 'other', 'guitar', 'piano'])), 'harm22k');
    const four = await reduceStems({ modelId: 'scnet4', stem: 'vocals', stemPaths: { drums: 1, bass: 1, other: 1, vocals: 1 }, frames: n, readStem: async (k) => st[k], grid: { ...g, durationS: 1 } });
    assert.equal(four.inst, 'vocals');
    assert.ok(close(four.instrument44k, monoMean(st.vocals)), 'instrument44k is the vocals');
    assert.ok(close(four.backing22k, sum(['drums', 'bass', 'vocals'])), 'backing22k on scnet4: every stem but other');
    let reads = 0;
    await assert.rejects(reduceStems({ modelId: 'scnet4', stem: 'piano', ...six, readStem: async (k) => { reads++; return st[k]; } }), RangeError);
    assert.equal(reads, 0);
  });

  test('runFollowerRef with stem bass reads only the bass stem; without its stem file, or for a stem the model lacks, it throws', async () => {
    const { e, log } = env({ stem: 'bass', analysisA: undefined, readJson: async () => analysisA, sr: 44100 });
    const r = await runFollowerRef(e);
    assert.deepEqual(log.order, ['bass']);
    assert.equal(r.stem, 'bass');
    const name = refName('htdemucs6s', 'bass');
    assert.equal(JSON.stringify(r.followerRef), JSON.stringify({ sr: 44100, featureVersion: FEATURE_VERSION, modelId: 'htdemucs6s', file: `analysis/a1/${name}`, stem: 'bass' }));
    assert.deepEqual(log.writes.map((w) => w.path), [[...dir, name]]);
    const ref = decodeRef(log.writes[0].data);
    assert.equal(ref.meta.stem, 'bass');
    assert.equal(ref.meta.profile?.id, 'bass');
    assert.ok(ref.onsetRawF?.length === ref.nRef, 'onsetRawF');
    assert.equal(r.instrumentOnsetRate.length, 16);
    assert.equal(r.instrumentActiveFrac.length, 16);
    assert.deepEqual(r.instrumentOnsetRate, ref.instrumentOnsetRate);
    // The default stem: result stem guitar, entry without stem.
    const { e: eg } = env({ sr: 44100 });
    const rg = await runFollowerRef(eg);
    assert.equal(rg.stem, 'guitar');
    assert.equal(JSON.stringify(rg.followerRef), JSON.stringify({ sr: 44100, featureVersion: FEATURE_VERSION, modelId: 'htdemucs6s', file: `analysis/a1/${refName('htdemucs6s')}` }));
    // Errors: no stem file for the stem, a stem the model lacks, an instrument id.
    const { e: noFile, log: l2 } = env({ stem: 'bass', stemPaths: { guitar: stemPaths.guitar } });
    await assert.rejects(runFollowerRef(noFile), /no stem file for the instrument stem bass/);
    assert.deepEqual(l2.order, []);
    assert.equal(l2.writes.length, 0);
    for (const [modelId, stem] of [['scnet4', 'piano'], ['htdemucs6s', 'keys']]) {
      const { e: bad, log: lb } = env({ modelId, stem });
      await assert.rejects(runFollowerRef(bad), RangeError, `${modelId}/${stem}`);
      assert.deepEqual(lb.order, []);
    }
  });

  test('an/follower-ref merge (mergeFollowerRefResult, the worker\'s merge): a stem is added, the other parts and the legacy pair are kept', async () => {
    const g = await guitarStageB();
    const modelId = 'htdemucs6s';
    const follow = async (stem) => runFollowerRef(env({ stem, sr: 44100 }).e);
    const pair = JSON.stringify([g.intensity.instrumentOnsetRate, g.intensity.instrumentActiveFrac]);

    const rv = await follow('vocals');
    const t1 = mergeFollowerRefResult(g.intensity, rv, { modelId });
    assert.equal(JSON.stringify([t1.instrumentOnsetRate, t1.instrumentActiveFrac]), pair, 'legacy pair untouched');
    assert.deepEqual(t1.parts, { vocals: { onsetRate: rv.instrumentOnsetRate, activeFrac: rv.instrumentActiveFrac } });
    const rb = await follow('bass');
    const t2 = mergeFollowerRefResult(t1, rb, { modelId });
    assert.deepEqual(Object.keys(t2.parts), ['vocals', 'bass']);
    assert.deepEqual(t2.parts.vocals, t1.parts.vocals, 'the vocals part is kept');
    assert.deepEqual(t2.parts.bass, { onsetRate: rb.instrumentOnsetRate, activeFrac: rb.instrumentActiveFrac });
    assert.equal(JSON.stringify([t2.instrumentOnsetRate, t2.instrumentActiveFrac]), pair, 'legacy pair still untouched');
    // The legacy stem (no stem in the args, as before this round) writes the pair exactly as the old worker line did.
    const rg = await follow(undefined);
    const old = (intensity, res) => ({ ...intensity, instrumentOnsetRate: res.instrumentOnsetRate ?? null, instrumentActiveFrac: res.instrumentActiveFrac ?? null });
    assert.equal(JSON.stringify(mergeFollowerRefResult(g.intensity, rg, { modelId })), JSON.stringify(old(g.intensity, rg)));
    assert.equal(JSON.stringify(mergeFollowerRefResult(t2, rg, { modelId })), JSON.stringify(old(t2, rg)), 'parts kept');
    assert.equal(mergeFollowerRefResult(null, rb, { modelId }), null, 'no table, nothing to merge');
    const merged = { ...analysisA, chords: g.chords, key: g.key, jump: g.jump, intensity: t2, stageB: 'done' };
    assert.deepEqual(validateAnalysis(JSON.parse(JSON.stringify(merged))), []);
    // The worker cannot run in Node (it serves `self`); its source shows that followerRef() writes exactly this merge.
    const src = readFileSync(new URL('../../workers/analysis-worker.js', import.meta.url), 'utf8');
    const at = src.indexOf('async function followerRef(');
    assert.ok(at > 0);
    const body = src.slice(at, src.indexOf('\n}\n', at));
    assert.match(body, /\n {4}analysis\.intensity = mergeFollowerRefResult\(analysis\.intensity, res, args\);\n {4}await writeJson\(inDir\(dir, 'analysis\.json'\), analysis\);\n/);
    assert.equal(body.match(/analysis\.intensity =/g)?.length, 1, 'no other write of the intensity table');
    assert.doesNotMatch(src, /mergePartRates|instrumentOnsetRate:/, 'no merge of its own');
  });

  // ---- the import pipeline's job stem (js/import/pipeline.js, D28) ----
  // A real SongStore on an in-memory OPFS and a fake analysis worker that runs the real stage-b.js on the
  // fixture stems and writes analysis.json the way workers/analysis-worker.js does.

  /** A minimal in-memory OPFS with the functions SongStore and the pipeline use. */
  function memoryOpfs() {
    const files = new Map();
    const key = (p) => (Array.isArray(p) ? p.join('/') : String(p));
    return {
      files,
      async readJson(p) { const v = files.get(key(p)); return v === undefined ? null : JSON.parse(v); },
      async writeJson(p, obj) { files.set(key(p), JSON.stringify(obj)); },
      async exists(p) { const k = key(p); return files.has(k) || [...files.keys()].some((f) => f.startsWith(`${k}/`)); },
      async list(p) {
        const k = `${key(p)}/`;
        const names = new Map();
        for (const f of files.keys()) {
          if (!f.startsWith(k)) continue;
          const rest = f.slice(k.length).split('/');
          names.set(rest[0], rest.length > 1 ? 'directory' : 'file');
        }
        return [...names].map(([name, kind]) => ({ name, kind }));
      },
      async dirSize() { return 0; },
      async remove(p) { const k = key(p); for (const f of [...files.keys()]) if (f === k || f.startsWith(`${k}/`)) files.delete(f); return true; },
      async usage() { return { usage: 0, quota: 0 }; },
      // The pipeline checks the mix, the stems and the cached beat logits by size only.
      async fileSize(p) { const k = key(p); return k.endsWith('.s16') ? frames * 4 : k.endsWith('beat-logits.f32') ? 4 : null; },
    };
  }

  /**
   * The fake analysis worker: records every call (and calls `hooks.onCall` with it); stage B and an/follower-ref
   * run the real stage-b.js.
   */
  function fakeWorker(opfs, calls, hooks = {}) {
    const readA = (dir) => opfs.readJson([...dir, 'analysis.json']);
    return {
      async call(op, args) {
        calls.push({ op, stem: args?.stem });
        await hooks.onCall?.(op, args);
        if (op === OP.AN_INIT) return { numThreads: 4 };
        if (op === OP.AN_FOLLOWER_REF) {
          const res = await runFollowerRef(env({ ...args, analysisA: undefined, readJson: opfs.readJson }).e);
          const a = await readA(args.dir);
          if (a?.intensity) {
            a.intensity = mergeFollowerRefResult(a.intensity, res, args);
            await opfs.writeJson([...args.dir, 'analysis.json'], a);
          }
          return res;
        }
        if (op === OP.AN_STAGE_B || op === OP.AN_REGRID) {
          const a = await readA(args.dir);
          const b = await runStageB(env({ ...args, analysisA: a }).e);
          const out = { ...a, chords: b.chords, key: b.key, jump: b.jump, intensity: b.intensity, stageB: 'done' };
          await opfs.writeJson([...args.dir, 'analysis.json'], out);
          return op === OP.AN_STAGE_B ? { chords: b.chords, key: b.key, jump: b.jump, intensity: b.intensity, followerRef: b.followerRef } : { ...out, followerRef: b.followerRef };
        }
        throw new Error(`unexpected op ${op}`);
      },
    };
  }

  /**
   * A separated htdemucs6s song with the fixture analysis and the given instrument setting.
   * @param {{ stageB?: 'done'|'pending', refs?: any[], instrument?: string }} o
   */
  async function pipelineSong({ stageB = 'done', refs = [followerRefEntry(44100, 'htdemucs6s', null, `analysis/a1/${followerRefName(44100, 'htdemucs6s')}`)], instrument = 'guitar' } = {}) {
    const opfs = memoryOpfs();
    const songs = new SongStore({ opfs });
    const modelId = 'htdemucs6s';
    await songs.create({
      songId, fileName: 'basic.wav', fileSize: 10, fileType: 'audio/wav', frames,
      source: { sampleRate: 44100, channels: 2 }, analysis: { status: 'done', stageB },
      separation: { status: 'done', modelId, modelSha256: MODELS[modelId].sha256, backend: 'wasm',
        stems: stemsForModel(modelId).map((name) => ({ name, file: `stems/${modelId}/${name}.s16` })), segmentsDone: 1, segments: 1, seconds: 1, rtf: 0.1 },
    });
    if (refs.length) await songs.patch(songId, { followerRefs: refs });
    const a = stageB === 'done' ? structuredClone(FIXTURE) : structuredClone(analysisA);
    await opfs.writeJson(songs.paths(songId).analysis, a);
    const settings = { instrument };
    const calls = [];
    const hooks = {};
    const ctx = {
      store: createStore({ transport: { state: 'stopped' } }), bus: new EventTarget(), announce: () => {},
      settings: { get: (k) => settings[k], subscribe: () => () => {} },
      services: { songs },
    };
    const pipeline = new ImportPipeline(ctx, { opfs, workers: { freshWorker: () => fakeWorker(opfs, calls, hooks), terminateWorker: () => {} } });
    const ops = () => calls.filter((c) => c.op !== OP.AN_INIT).map((c) => `${c.op}:${c.stem}`);
    return { ctx, opfs, songs, settings, calls, hooks, ops, pipeline, analysis: () => songs.loadAnalysis(songId), refs: async () => (await songs.get(songId)).followerRefs };
  }

  test('pipeline repair with stem bass: only an/follower-ref for bass, the entry merged next to guitar\'s; repeated repairs run nothing', async () => {
    const t = await pipelineSong();
    const legacy = (await t.refs())[0];
    const r = await t.pipeline.repair(songId, { stem: 'bass' });
    assert.deepEqual(t.ops(), ['an/follower-ref:bass'], 'no stage B for an instrument change');
    assert.deepEqual(r.ran, ['follower-ref']);
    assert.equal(r.stageB, 'done');
    const bass = { sr: 44100, featureVersion: FEATURE_VERSION, modelId: 'htdemucs6s', file: `analysis/a1/${refName('htdemucs6s', 'bass')}`, stem: 'bass' };
    assert.equal(JSON.stringify(r.followerRef), JSON.stringify(bass));
    assert.equal(JSON.stringify(await t.refs()), JSON.stringify([legacy, bass]), 'mergeFollowerRefs keeps the guitar entry');
    const a = await t.analysis();
    assert.equal(a.intensity.parts.bass.activeFrac.length, 16);
    assert.deepEqual(a.intensity.instrumentActiveFrac, FIXTURE.intensity.instrumentActiveFrac, 'the legacy pair is kept');
    t.calls.length = 0;
    assert.deepEqual((await t.pipeline.repair(songId, { stem: 'bass' })).ran, []);
    assert.deepEqual((await t.pipeline.repair(songId, { stem: 'guitar' })).ran, []);
    assert.deepEqual((await t.pipeline.repair(songId)).ran, [], 'the setting (guitar) has its reference');
    assert.deepEqual(t.ops(), []);
  });

  test('pipeline repair without a stem, or with one the model lacks, uses the instrument setting; missing rates count as missing', async () => {
    const t = await pipelineSong({ instrument: 'vocals' });
    assert.deepEqual((await t.pipeline.repair(songId)).ran, ['follower-ref']);
    t.settings.instrument = 'drums';
    assert.deepEqual((await t.pipeline.repair(songId, { stem: 'keys' })).ran, ['follower-ref'], 'keys is an instrument, not a stem');
    t.settings.instrument = 'keys';
    assert.deepEqual((await t.pipeline.repair(songId, { stem: 'other' })).ran, ['follower-ref'], 'other is a stem of the model');
    assert.deepEqual(t.ops(), ['an/follower-ref:vocals', 'an/follower-ref:drums', 'an/follower-ref:other']);
    assert.deepEqual((await t.refs()).map((e) => e.stem ?? null), [null, 'vocals', 'drums', 'other']);
    // An entry whose per-bar rates are missing from the analysis is rebuilt.
    const a = await t.opfs.readJson(t.songs.paths(songId).analysis);
    delete a.intensity.parts.vocals;
    await t.opfs.writeJson(t.songs.paths(songId).analysis, a);
    t.calls.length = 0;
    assert.deepEqual((await t.pipeline.repair(songId, { stem: 'vocals' })).ran, ['follower-ref']);
    assert.deepEqual(t.ops(), ['an/follower-ref:vocals']);
    assert.deepEqual((await t.refs()).map((e) => e.stem ?? null), [null, 'drums', 'other', 'vocals'], 'one entry per stem');
  });

  test('pipeline stage B and regrid send the job stem; stage B then needs no follower-ref', async () => {
    const t = await pipelineSong({ stageB: 'pending', refs: [], instrument: 'bass' });
    const r = await t.pipeline.repair(songId);
    assert.deepEqual(r.ran, ['stage-b']);
    assert.deepEqual(t.ops(), ['an/stage-b:bass']);
    assert.equal(JSON.stringify(await t.refs()), JSON.stringify([{ sr: 44100, featureVersion: FEATURE_VERSION, modelId: 'htdemucs6s', file: `analysis/a1/${refName('htdemucs6s', 'bass')}`, stem: 'bass' }]));
    const a = await t.analysis();
    assert.equal(a.intensity.instrumentActiveFrac, null);
    assert.equal(a.intensity.parts.bass.activeFrac.length, 16);
    t.calls.length = 0;
    t.settings.instrument = 'guitar';
    const g = await t.pipeline.regrid(songId, { stem: 'vocals' });
    assert.deepEqual(t.ops(), ['an/regrid:vocals']);
    assert.equal(g.followerRef.stem, 'vocals');
    assert.deepEqual((await t.refs()).map((e) => e.stem), ['bass', 'vocals']);
    t.calls.length = 0;
    await t.pipeline.regrid(songId);
    assert.deepEqual(t.ops(), ['an/regrid:guitar'], 'without a stem: the setting');
    assert.deepEqual((await t.refs()).map((e) => e.stem ?? null), ['bass', 'vocals', null]);
  });

  test('pipeline: the job stem is resolved once per job; a setting change while the job runs does not reach it', async () => {
    const t = await pipelineSong({ stageB: 'pending', refs: [], instrument: 'bass' });
    // Every read of Settings → Your instrument (the ctx's settings.get reads this property).
    let instrument = 'bass';
    const reads = [];
    Object.defineProperty(t.settings, 'instrument', { get: () => { reads.push(instrument); return instrument; }, set: (v) => { instrument = v; } });
    // The player switches to vocals while the job's first analysis op, an/stage-b, runs.
    t.hooks.onCall = (op) => { if (op === OP.AN_STAGE_B) t.settings.instrument = 'vocals'; };
    const r = await t.pipeline.repair(songId);
    assert.deepEqual(t.ops(), ['an/stage-b:bass']);
    assert.deepEqual(r.ran, ['stage-b']);
    assert.equal(r.followerRef.stem, 'bass');
    // After stage B the repair looks the stem up again (the follower-reference check): it gets the job's stem
    // from the job and never reads the changed setting.
    assert.deepEqual(reads, ['bass'], 'the setting is read once per job');
    // The next job reads the setting again; a job given a stem of the model does not read it at all.
    t.hooks.onCall = null;
    reads.length = 0;
    t.calls.length = 0;
    assert.deepEqual((await t.pipeline.repair(songId)).ran, ['follower-ref']);
    assert.deepEqual(t.ops(), ['an/follower-ref:vocals']);
    assert.deepEqual(reads, ['vocals']);
    reads.length = 0;
    assert.deepEqual((await t.pipeline.repair(songId, { stem: 'bass' })).ran, []);
    assert.deepEqual(reads, []);
  });

  /** The page after a reload: a new store and pipeline on the same files. */
  function reload({ opfs, ctx }) {
    const songs = new SongStore({ opfs });
    const calls = [];
    const pipeline = new ImportPipeline({ ...ctx, store: createStore({ transport: { state: 'stopped' } }), services: { songs } },
      { opfs, workers: { freshWorker: () => fakeWorker(opfs, calls), terminateWorker: () => {} } });
    return { songs, calls, pipeline, status: async () => (await songs.list())[0].status };
  }

  test('a page that closes during a regrid leaves the song playable, with its grid edits stored', async () => {
    const t = await pipelineSong();
    await t.songs.patch(songId, { user: { tempoScale: 2 } });
    const started = new Promise((resolve) => {
      t.hooks.onCall = (op) => { if (op === OP.AN_REGRID) { resolve(); return new Promise(() => {}); } };
    });
    t.pipeline.regrid(songId);
    await started;
    const after = reload(t);
    assert.equal(await after.status(), 'ready');
    assert.deepEqual(validateAnalysis(await after.songs.loadAnalysis(songId)), []);
    const m = await after.songs.get(songId);
    assert.equal(m.user.tempoScale, 2);
    assert.equal(repairNeeds(m, { ...await after.songs.loadAnalysis(songId), sectionsSource: 'linkseg', inputs: null }).reanalyse, true, 'opening the song applies the edit');
  });

  test('Resume repairs a manifest that an interrupted or failed analysis job left behind a valid analysis', async () => {
    for (const status of ['running', 'none', 'failed']) {
      for (const stageB of ['done', 'pending']) {
        const t = await pipelineSong({ stageB });
        await t.songs.patch(songId, { analysis: { status, stageB: 'running', error: 'x' } });
        const before = JSON.stringify(await t.analysis());
        const after = reload(t);
        assert.notEqual(await after.status(), 'ready', status);
        after.pipeline.resume(songId);
        await after.pipeline.whenIdle();
        assert.equal(await after.status(), 'ready', status);
        const { analysis: a } = await after.songs.get(songId);
        assert.deepEqual([a.status, a.stageB, a.error], [stageB === 'done' ? 'done' : 'stage-a', stageB, undefined], status);
        assert.equal(JSON.stringify(await after.songs.loadAnalysis(songId)), before, 'the analysis is not rewritten');
        assert.deepEqual(after.calls, [], 'no worker runs');
      }
    }
  });

  test('a cancelled or failed regrid keeps the song ready, is reported once, and leaves one card until the next job', async () => {
    const t = await pipelineSong();
    const alerts = [];
    t.ctx.bus.addEventListener(EV.ERROR, (e) => alerts.push(e.detail.message));
    const status = async () => (await t.songs.list())[0].status;
    // Cancelled while it runs, and while it waits in the queue.
    let hang = true;
    t.hooks.onCall = async (op) => {
      if (op !== OP.AN_REGRID) return;
      if (!hang) throw new Error('spec failure');
      const [running, queued] = t.pipeline.jobs();
      t.pipeline.cancel(queued.jobId);
      t.pipeline.cancel(running.jobId);
      throw new DOMException('Cancelled', 'AbortError');
    };
    const errors = await Promise.all([t.pipeline.regrid(songId), t.pipeline.regrid(songId)].map((p) => p.catch((e) => e)));
    for (const e of errors) assert.ok(e.name === 'AbortError' && wasReported(e), String(e));
    assert.deepEqual(alerts, []);
    assert.equal(await status(), 'ready');
    hang = false;
    for (let i = 1; i <= 2; i++) {
      const e = await t.pipeline.regrid(songId).catch((err) => err);
      assert.ok(/spec failure/.test(e.message) && wasReported(e));
      assert.equal(alerts.length, i, 'one alert per failure');
      assert.deepEqual(t.pipeline.jobs().map((j) => j.status), ['failed'], 'one card per song');
      assert.equal(await status(), 'ready');
    }
    t.hooks.onCall = null;
    await t.pipeline.regrid(songId);
    assert.deepEqual(t.pipeline.jobs(), []);
    assert.equal(wasReported(new DOMException('Aborted', 'AbortError')), false, 'only job errors are marked');
    const taskError = await t.pipeline.exclusive('spec', async () => { throw new Error('task'); }).catch((e) => e);
    assert.equal(wasReported(taskError), false, 'the caller of a task reports its failure');
  });
});

test('beat intervals: each beat to the next, the last one beat long or to the end', () => {
  const g = makeGrid([4, 4]);
  const { t0, t1 } = beatIntervals({ ...g, durationS: 4.2 });
  assert.equal(t1[0], 0.5);
  assert.equal(t1[7], 4.0);
  const { t1: e } = beatIntervals({ ...g, durationS: 3.7 });
  assert.equal(e[7], 3.7);
  assert.equal(t0.length, 8);
  // beatFeatures on a short signal: shapes and finite values.
  const f = beatFeatures(new Float32Array(Math.round(4 * 22050)), { F: new Float32Array(44 * 144).fill(Math.log(1e-6)), frames: 44 }, g, new Array(8).fill(0.8));
  assert.equal(f.timbre.length, 8 * 20);
  assert.equal(f.chroma.length, 8 * 12);
  assert.ok(f.loud.every((v) => v === JUMP.floorDb));
  assert.ok(f.conf.every((v) => Math.abs(v - 0.8) < 1e-6));
  assert.ok([...f.timbre].every(Number.isFinite));
});
