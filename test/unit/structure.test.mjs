// S4: LinkSeg inputs and decoding, sections, Foote fallback (ARCHITECTURE.md §12 S4, [ANA §3.2–3.5]).
// Run: node --test test/unit/structure.test.mjs

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import {
  linksegInputs, linksegBeatTimes, decodeSegments, psame, LINKSEG_LABELS, LS_MAX_BEATS,
} from '../../js/analysis/linkseg.js';
import { toSections, refineBoundaries, groupLetter, numberNames, SECTION_NAMES, meanBlock, beatRange } from '../../js/analysis/structure.js';
// Fix round 4 additions, imported as namespaces so that the behavioural tests below also run (and fail)
// against the round-3 modules, which lack them.
import * as structure from '../../js/analysis/structure.js';
import * as linkseg from '../../js/analysis/linkseg.js';
import * as timeline from '../../js/ui/timeline-canvas.js';
import * as jumpgraph from '../../js/analysis/jumpgraph.js';
import { footeSections, footeNovelty, footePeaks, beatFeatures, cosineSSM, checkerboardKernel } from '../../js/analysis/foote.js';
import { melFilterbank } from '../../js/dsp/mel.js';
import { decodeWav } from '../../js/dsp/wav.js';
import { decimate2, monoMean } from '../../js/dsp/resample.js';
import { analyseFromLogits } from '../../js/analysis/stage-a.js';
import { beatFMeasure } from '../../js/analysis/grid-build.js';
import { validateAnalysis } from '../../js/contracts/schema.js';
import { songImports, importSkipReason, structureReference } from '../realsongs/songs.mjs';

const FIX = new URL('../fixtures/analysis-a/', import.meta.url);

/** @param {string} name */
function f32(name) {
  const b = readFileSync(new URL(name, FIX));
  return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
}

/** Deterministic PRNG (mulberry32). @param {number} seed */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('LinkSeg decoding [ANA §3.3]', () => {
  const doc = JSON.parse(readFileSync(new URL('linkseg-decode.json', FIX), 'utf8'));

  test('label class order', () => {
    assert.deepEqual([...LINKSEG_LABELS], ['silence', 'verse', 'chorus', 'intro', 'outro', 'inst', 'bridge']);
    assert.deepEqual(doc.labelOrder, [...LINKSEG_LABELS]);
  });

  for (const c of doc.cases) {
    test(`decodeSegments equals the LinkSeg-web decoder: ${c.name}`, () => {
      const bound = c.bound ? f32(c.bound) : Float32Array.from(c.boundInline);
      const label = c.label ? f32(c.label) : Float32Array.from(c.labelInline);
      const r = decodeSegments({ bound, label }, c.bt, c.duration, { peakWindowS: c.peakWindowS, tau: c.tau });
      assert.deepEqual(r.peaks, c.expected.peaks);
      assert.deepEqual(r.labels, c.expected.labels);
      assert.equal(r.boundaries.length, c.expected.times.length);
      r.boundaries.forEach((t, i) => assert.ok(Math.abs(t - c.expected.times[i]) < 1e-12, `boundary ${i}: ${t} vs ${c.expected.times[i]}`));
      // beatLabel carries each segment's label onto its beats
      for (let s = 0; s < r.segIdx.length; s++) {
        const end = s + 1 < r.segIdx.length ? r.segIdx[s + 1] : c.bt.length;
        for (let i = r.segIdx[s]; i < end; i++) assert.equal(LINKSEG_LABELS[r.beatLabel[i]], r.labels[s]);
      }
    });
  }

  test('the scout fixture decodes with the defaults (8 s window, tau 0)', () => {
    const c = doc.cases.find((x) => x.name === 'ls-fixture-win8-tau0');
    const r = decodeSegments({ bound: f32('ls_bound.f32'), label: f32('ls_label.f32') }, c.bt, c.duration);
    assert.deepEqual(r.labels, c.expected.labels);
  });

  test('psame = softmax(apred)[1] + softmax(apred)[2]', () => {
    const N = 3;
    const ap = new Float32Array(N * N * 3);
    const r = rng(2);
    for (let i = 0; i < ap.length; i++) ap[i] = (r() - 0.5) * 20;
    ap.set([1000, 0, 0], 0); // large logits stay finite
    const p = psame(ap, N);
    for (let k = 0; k < N * N; k++) {
      const e = [0, 1, 2].map((c) => Math.exp(ap[3 * k + c] - Math.max(ap[3 * k], ap[3 * k + 1], ap[3 * k + 2])));
      const want = (e[1] + e[2]) / (e[0] + e[1] + e[2]);
      assert.ok(Math.abs(p[k] - want) < 1e-6, `k=${k}`);
    }
    assert.ok(p[0] < 1e-6);
  });
});

describe('LinkSeg inputs [ANA §3.2]', () => {
  test('beat requantisation: floor(t·22050/256) frames, frame 0 added, unique, halved above 1500', () => {
    const bt = linksegBeatTimes([0.51, 1.0, 1.0001, 1.5]); // 0.51 s = frame 43.93 → 43 (floor, not round)
    assert.deepEqual(Array.from(bt), [0, 43, 86, 129].map((f) => (f * 256) / 22050));
    const many = Array.from({ length: 3200 }, (_, i) => 0.3 * (i + 1));
    const b2 = linksegBeatTimes(many);
    assert.ok(b2.length <= LS_MAX_BEATS && b2.length > LS_MAX_BEATS / 2);
    assert.equal(b2[0], 0);
  });

  test('window layout [n·4096 + mel·64 + t]: a 1 kHz tone peaks in the HTK band containing 1 kHz', () => {
    const sr = 22050;
    const x = new Float32Array(4 * sr);
    for (let i = 0; i < x.length; i++) x[i] = 0.3 * Math.sin((2 * Math.PI * 1000 * i) / sr);
    const { data, N, bt } = linksegInputs(x, [1, 2, 3]);
    assert.equal(N, 4);
    assert.equal(bt[0], 0);
    assert.equal(data.length, N * 4096);
    const fb = melFilterbank({ nFreqs: 513, fMin: 0, fMax: 11025, nMels: 64, sampleRate: sr, scale: 'htk', fma: true });
    const bin = Math.round((1000 * 1024) / sr);
    let want = 0;
    for (let m = 1; m < 64; m++) if (fb[bin * 64 + m] > fb[bin * 64 + want]) want = m;
    for (let n = 1; n < N; n++) {
      for (const t of [5, 32, 60]) {
        let best = 0;
        for (let m = 1; m < 64; m++) if (data[n * 4096 + m * 64 + t] > data[n * 4096 + best * 64 + t]) best = m;
        assert.ok(Math.abs(best - want) <= 1, `beat ${n} frame ${t}: band ${best}, expected ${want}`);
      }
    }
    // silence floors at 10·log10(1e-10) = −100 dB
    const z = linksegInputs(new Float32Array(sr), [0.5]);
    assert.ok(z.data.every((v) => v === -100));
  });
});

// ---------------------------------------------------------------- toSections

/**
 * A synthetic 4/4 song at 120 BPM (2 s bars) with the given sections (bar ranges and groups); psame is
 * 0.9 between beats of the same group, 0.1 otherwise.
 * @param {{ from: number, to: number, group: string, label: string }[]} form
 */
function synthSong(form) {
  const nBars = form.at(-1).to;
  const duration = nBars * 2 + 1;
  const beats = [];
  for (let k = 0; k < nBars * 4; k++) beats.push(0.5 * k);
  const bars = [];
  for (let i = 0; i < nBars; i++) bars.push({ i, start: 2 * i, end: i + 1 < nBars ? 2 * i + 2 : duration, firstBeat: 4 * i, beatCount: 4 });
  const bt = linksegBeatTimes(beats);
  const N = bt.length;
  const groupAt = (t) => form.find((s) => t >= 2 * s.from - 0.01 && t < 2 * s.to - 0.01) ?? form.at(-1);
  const ps = new Float32Array(N * N);
  for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) ps[i * N + j] = groupAt(bt[i]).group === groupAt(bt[j]).group ? 0.9 : 0.1;
  const beatLabel = Uint8Array.from(bt, (t) => LINKSEG_LABELS.indexOf(groupAt(t).label));
  return { grid: { bars, duration }, bt, N, ps, beatLabel, nBars, duration };
}

/** LinkSeg-like boundary data at the given times with uniform peak activation. */
function seg(song, times, acts = null) {
  const bound = new Float32Array(song.N - 1).fill(0.05);
  const peaks = times.map((t) => {
    let best = 0;
    for (let i = 0; i < song.N - 1; i++) if (Math.abs((song.bt[i] + song.bt[i + 1]) / 2 - t) < Math.abs((song.bt[best] + song.bt[best + 1]) / 2 - t)) best = i;
    return best;
  });
  peaks.forEach((p, k) => { bound[p] = acts ? acts[k] : 0.9; });
  return { boundaries: [0, ...times, song.duration], peaks, bound, beatLabel: song.beatLabel, psame: song.ps, bt: song.bt };
}

const FORM = [
  { from: 0, to: 4, group: 'i', label: 'intro' },
  { from: 4, to: 12, group: 'v', label: 'verse' },
  { from: 12, to: 20, group: 'c', label: 'chorus' },
  { from: 20, to: 28, group: 'v', label: 'verse' },
  { from: 28, to: 36, group: 'c', label: 'chorus' },
  { from: 36, to: 40, group: 'o', label: 'outro' },
];

describe('toSections [ANA §3.4]', () => {
  test('snaps to the nearest downbeat, groups A/B/C by psame, labels and numbers names', () => {
    const song = synthSong(FORM);
    // LinkSeg boundaries sit at beat midpoints, up to half a bar off the downbeat
    const s = toSections(seg(song, [7.75, 24.3, 39.8, 56.6, 71.7]), song.grid);
    assert.deepEqual(s.map((x) => [x.startBar, x.endBar]), [[0, 4], [4, 12], [12, 20], [20, 28], [28, 36], [36, 40]]);
    assert.deepEqual(s.map((x) => x.group).join(''), 'ABCBCD');
    assert.deepEqual(s.map((x) => x.label), ['intro', 'verse', 'chorus', 'verse', 'chorus', 'outro']);
    assert.deepEqual(s.map((x) => x.name), ['Intro', 'Verse 1', 'Chorus 1', 'Verse 2', 'Chorus 2', 'Outro']);
    s.forEach((x, i) => {
      assert.equal(x.i, i);
      assert.equal(x.start, 2 * x.startBar);
      assert.equal(x.end, x.endBar === 40 ? song.duration : 2 * x.endBar);
    });
  });

  test('the §2.8 minimum input {boundaries, labels, psame, bt} gives the same sections', () => {
    const song = synthSong(FORM);
    const full = seg(song, [7.75, 24.3, 39.8, 56.6, 71.7]);
    const labels = ['intro', 'verse', 'chorus', 'verse', 'chorus', 'outro'];
    const a = toSections(full, song.grid);
    const b = toSections({ boundaries: full.boundaries, labels, psame: full.psame, bt: full.bt }, song.grid);
    assert.deepEqual(b, a);
  });

  test('2-bar minimum: a 1-bar section merges into the neighbour with the higher mean psame', () => {
    const song = synthSong(FORM);
    // a spurious boundary at bar 13 leaves [12, 13) of chorus beats: it joins [13, 20)
    const a = toSections(seg(song, [8, 24, 26, 40, 56, 72]), song.grid);
    assert.deepEqual(a.map((x) => x.startBar), [0, 4, 12, 20, 28, 36]);
    // a spurious boundary at bar 11 leaves [11, 12) of verse beats: it joins [4, 11)
    const b = toSections(seg(song, [8, 22, 24, 40, 56, 72]), song.grid);
    assert.deepEqual(b.map((x) => x.startBar), [0, 4, 12, 20, 28, 36]);
    assert.ok(b.every((x) => x.endBar - x.startBar >= 2));
  });

  test('refineBoundaries merges a short section into the more similar neighbour (no phrase prior involved)', () => {
    const bars = Array.from({ length: 24 }, (_, i) => ({ start: 2 * i }));
    const grid = { bars, duration: 48 };
    // material: bars 0–11 'x', 12–23 'y'; spurious boundaries make [12, 13) and [11, 12) one bar long
    const mat = (b) => (b < 12 ? 'x' : 'y');
    const similarity = (a, b) => (mat(a[0]) === mat(b[0]) ? 0.9 : 0.1);
    const run = (times) => refineBoundaries({ times, acts: times.map(() => 1), grid, similarity, activationAtBar: () => 0 });
    assert.deepEqual(run([8, 24, 26]), [0, 4, 12, 24]); // [12, 13) is 'y' → joins [13, 24)
    assert.deepEqual(run([8, 22, 24]), [0, 4, 12, 24]); // [11, 12) is 'x' → joins [4, 11)
    assert.deepEqual(run([1.9, 8]), [0, 4, 24]); // a boundary at bar 1 → the first section absorbs it
  });

  test('phrase prior: a boundary 1 bar off a 4-bar multiple moves when the activation there is ≥ 0.8 × its peak', () => {
    const form = [
      { from: 0, to: 8, group: 'v', label: 'verse' },
      { from: 8, to: 16, group: 'c', label: 'chorus' },
    ];
    const song = synthSong(form);
    // boundary detected at bar 9 (18 s); bar 8 (16 s) has activation 0.85 vs peak 0.9 → moves to 8
    const d = seg(song, [17.75]);
    const k8 = d.bt.findIndex((t) => Math.abs(t - 16) < 0.02);
    d.bound[k8 - 1] = 0.85;
    let s = toSections(d, song.grid);
    assert.deepEqual(s.map((x) => x.startBar), [0, 8]);
    // activation 0.5 at bar 8 (< 0.8 × 0.9) → stays at bar 9
    d.bound[k8 - 1] = 0.5;
    s = toSections(d, song.grid);
    assert.deepEqual(s.map((x) => x.startBar), [0, 9]);
    // 2 bars off a multiple of 4 is not a phrase-prior case
    const e = seg(song, [19.75]);
    const k10 = e.bt.findIndex((t) => Math.abs(t - 16) < 0.02);
    e.bound[k10 - 1] = 0.9;
    assert.deepEqual(toSections(e, song.grid).map((x) => x.startBar), [0, 10]);
  });

  test('groups need psame > 0.5 and lengths within 25 %', () => {
    const form = [
      { from: 0, to: 8, group: 'v', label: 'verse' },
      { from: 8, to: 16, group: 'c', label: 'chorus' },
      { from: 16, to: 20, group: 'v', label: 'verse' }, // same material, half the length → own letter
      { from: 20, to: 27, group: 'c', label: 'chorus' }, // 7 vs 8 bars (12.5 %) → the chorus letter
    ];
    const song = synthSong(form);
    const s = toSections(seg(song, [16, 32, 40]), song.grid);
    assert.deepEqual(s.map((x) => x.group), ['A', 'B', 'C', 'B']);
    assert.deepEqual(s.map((x) => x.name), ['Verse 1', 'Chorus 1', 'Verse 2', 'Chorus 2']);
  });

  test('helpers: group letters, numbered names, label display names', () => {
    assert.deepEqual([0, 1, 25, 26, 27, 51, 52].map(groupLetter), ['A', 'B', 'Z', 'AA', 'AB', 'AZ', 'BA']);
    assert.deepEqual(numberNames(['Intro', 'Verse', 'Verse', 'Solo / Instrumental']), ['Intro', 'Verse 1', 'Verse 2', 'Solo / Instrumental']);
    assert.equal(SECTION_NAMES.inst, 'Solo / Instrumental');
    const one = refineBoundaries({ times: [], acts: [], grid: { bars: [{ start: 0 }], duration: 3 }, similarity: () => 0, activationAtBar: () => 0 });
    assert.deepEqual(one, [0, 1]);
  });
});

// ---------------------------------------------------------------- weak same-label boundaries (fix round 4)

/**
 * A LinkSeg-like song at `bpm` (4/4) for the §A3.4 step 3b tests. `form` lists the true sections, each
 * its own segment unless `seg` says otherwise. The model outputs mimic what LinkSeg gave on the real song:
 * - `sameSegment` (P(same segment)) is 0.97·exp(−Δt / 40 s) between beats of one segment and 0.04 across
 *   segments, so it falls with distance inside a long passage;
 * - `psame` is 0.9 within a group letter, 0.1 otherwise; every beat carries its section's label;
 * - `decoded` lists the decoder's boundaries as [bar, activation]: each sits at the beat midpoint just
 *   before its bar line, with `bound` 0.002 elsewhere.
 * @param {number} bpm
 * @param {{ from: number, to: number, label: string, group: string, seg?: number }[]} form
 * @param {[number, number][]} decoded
 */
function linksegSong(bpm, form, decoded) {
  const barS = 240 / bpm;
  const nBars = form.at(-1).to;
  const duration = nBars * barS + barS / 2;
  const beats = Array.from({ length: nBars * 4 }, (_, k) => (k * barS) / 4);
  const bars = Array.from({ length: nBars }, (_, i) => ({ i, start: i * barS, end: i + 1 < nBars ? (i + 1) * barS : duration, firstBeat: 4 * i, beatCount: 4 }));
  const bt = linksegBeatTimes(beats);
  const N = bt.length;
  const at = (t) => {
    const k = form.findIndex((s) => t >= s.from * barS - 0.02 && t < s.to * barS - 0.02);
    return k < 0 ? form.length - 1 : k;
  };
  const sec = Array.from(bt, at);
  const segOf = (k) => form[k].seg ?? k;
  const ps = new Float32Array(N * N);
  const same = new Float32Array(N * N);
  for (let i = 0; i < N; i++) {
    for (let j = 0; j < N; j++) {
      ps[i * N + j] = form[sec[i]].group === form[sec[j]].group ? 0.9 : 0.1;
      same[i * N + j] = segOf(sec[i]) === segOf(sec[j]) ? 0.97 * Math.exp(-Math.abs(bt[i] - bt[j]) / 40) : 0.04;
    }
  }
  const beatLabel = Uint8Array.from(sec, (k) => LINKSEG_LABELS.indexOf(form[k].label));
  const mid = Float64Array.from({ length: N - 1 }, (_, i) => (bt[i] + bt[i + 1]) / 2);
  const bound = new Float32Array(N - 1).fill(0.002);
  const peaks = decoded.map(([bar, act]) => {
    const t = bar * barS - barS / 8;
    let best = 0;
    for (let i = 1; i < N - 1; i++) if (Math.abs(mid[i] - t) < Math.abs(mid[best] - t)) best = i;
    bound[best] = act;
    return best;
  });
  const seg = {
    boundaries: [0, ...peaks.map((p) => mid[p]), duration], peaks, bound, beatLabel, psame: ps, sameSegment: same, bt,
  };
  return { seg, grid: { bars, duration }, bt, N, barS, same };
}

/** [startBar, endBar, label, name] of each section. */
const shape = (sections) => sections.map((s) => [s.startBar, s.endBar, s.label, s.name]);

// The real song's shape (180 BPM): LinkSeg's ±8 s peak picker cut it into 8-bar blocks. Weak internal
// boundaries: an activation below 0.1 or both sides in one segment; strong ones at the real changes.
const REAL_FORM = [
  { from: 0, to: 16, label: 'intro', group: 'i' },
  { from: 16, to: 32, label: 'verse', group: 'v' },
  { from: 32, to: 48, label: 'verse', group: 'w' }, // same label, a different segment: a real boundary
  { from: 48, to: 56, label: 'chorus', group: 'c' },
  { from: 56, to: 72, label: 'verse', group: 'v' },
  { from: 72, to: 88, label: 'chorus', group: 'c' },
  { from: 88, to: 96, label: 'outro', group: 'o' },
  { from: 96, to: 140, label: 'inst', group: 'h' }, // one 44-bar instrumental passage
  { from: 140, to: 144, label: 'silence', group: 's' },
];
const REAL_DECODED = [
  [8, 0.012], [16, 0.99], [24, 0.3], [32, 0.26], [40, 0.08], [48, 0.77], [56, 0.95], [64, 0.07], [72, 0.6],
  [80, 0.27], [88, 0.26], [96, 0.9], [104, 0.86], [112, 0.6], [120, 0.16], [128, 0.04], [140, 0.18],
];

describe('weak same-label boundaries [ANA §3.4 step 3b, fix round 4]', () => {
  test('a real-song-shaped sequence of 8-bar blocks merges to its sections; the strong boundaries stay', () => {
    const song = linksegSong(180, REAL_FORM, REAL_DECODED);
    const info = {};
    const s = toSections(song.seg, song.grid, { info });
    assert.deepEqual(shape(s), [
      [0, 16, 'intro', 'Intro'],
      [16, 32, 'verse', 'Verse 1'],
      [32, 48, 'verse', 'Verse 2'],
      [48, 56, 'chorus', 'Chorus 1'],
      [56, 72, 'verse', 'Verse 3'],
      [72, 88, 'chorus', 'Chorus 2'],
      [88, 96, 'outro', 'Outro'],
      [96, 140, 'inst', 'Solo / Instrumental'],
      [140, 144, 'silence', 'Silence'],
    ]);
    // the 17 decoded blocks became 9 sections; what went, and why
    assert.deepEqual(info.merged.map((m) => m.bar).sort((a, b) => a - b), [8, 24, 40, 64, 80, 104, 112, 120, 128]);
    for (const m of info.merged) assert.ok(structure.isWeakBoundary(m.act, m.sameSegment), JSON.stringify(m));
    // the strong same-label boundary at bar 32 (activation 0.26, two segments) is kept, and the inst passage
    // keeps none of its internal boundaries although bar 104 has activation 0.86
    assert.ok(s.some((x) => x.startBar === 32) && !s.some((x) => x.startBar === 104));
    // every label stays in LinkSeg's vocabulary
    assert.ok(s.every((x) => LINKSEG_LABELS.includes(x.label)));
    // info.boundaries: one per remaining boundary; the same-label ones (bar 32 only) are not weak
    assert.deepEqual(info.boundaries.map((b) => b.bar), s.slice(1).map((x) => x.startBar));
    assert.deepEqual(info.boundaries.filter((b) => b.sameLabel).map((b) => b.bar), [32]);
    for (const b of info.boundaries.filter((x) => x.sameLabel)) assert.ok(!structure.isWeakBoundary(b.act, b.sameSegment), JSON.stringify(b));
    // P(same segment) inside the 44-bar passage: high next to each boundary, low between whole blocks.
    // A whole-block test would leave the passage in pieces; the 8-bar window does not.
    const lines = song.grid.bars.map((b) => b.start);
    const r = (a, b) => beatRange(song.bt, lines[a] - 0.012, lines[b] - 0.012);
    const sym = (a, b) => 0.5 * (meanBlock(song.same, song.N, a, b) + meanBlock(song.same, song.N, b, a));
    assert.ok(sym(r(96, 104), r(104, 112)) >= 0.5);
    assert.ok(sym(r(96, 104), r(104, 140)) < 0.5);
    assert.equal(structure.SAME_SEGMENT_BARS, 8);
  });

  test('boundaries the link head separates are never merged away, even with a weak peak; weak ones inside a segment always are (60 random songs)', () => {
    const rnd = rng(31);
    const labels = ['verse', 'chorus', 'inst', 'bridge'];
    for (let n = 0; n < 60; n++) {
      const bpm = 120 + Math.floor(rnd() * 60);
      const form = [];
      const decoded = [];
      let bar = 0;
      const nSeg = 3 + Math.floor(rnd() * 5);
      for (let k = 0; k < nSeg; k++) {
        const len = 8 * (1 + Math.floor(rnd() * 4));
        // runs of the same label are common: half of the segments repeat the previous label
        const label = k > 0 && rnd() < 0.5 ? form[k - 1].label : labels[Math.floor(rnd() * labels.length)];
        form.push({ from: bar, to: bar + len, label, group: `g${k}` });
        // a real change: two segments (P(same segment) 0.04), a quarter of them with a weak peak (< 0.1)
        if (k > 0) decoded.push([bar, rnd() < 0.25 ? 0.02 + 0.075 * rnd() : 0.1 + 0.9 * rnd()]);
        for (let b = bar + 8; b < bar + len; b += 8) decoded.push([b, rnd() < 0.5 ? 0.09 * rnd() : 0.1 + 0.9 * rnd()]); // inside one segment
        bar += len;
      }
      const song = linksegSong(bpm, form, decoded);
      const s = toSections(song.seg, song.grid);
      assert.deepEqual(s.map((x) => x.startBar), form.map((f) => f.from), `song ${n} at ${bpm} BPM: ${JSON.stringify(decoded)}`);
      assert.deepEqual(s.map((x) => x.label), form.map((f) => f.label));
    }
  });

  test('mergeWeakBoundaries: same label only, weak by P(same segment) or by activation, weakest first', () => {
    // isWeakBoundary: P(same segment) ≥ 0.5, or activation < 0.1 with P ≥ 0.4 (or P unknown)
    assert.equal(structure.WEAK_ACT_SAME_SEGMENT_P, 0.4);
    const weak = structure.isWeakBoundary;
    assert.deepEqual([weak(0.9, 0.5), weak(0.9, 0.49), weak(0.05, 0.45), weak(0.099, 0.4), weak(0.05, 0.39), weak(0.12, 0.33), weak(0.05, null), weak(0.1, null)],
      [true, false, true, true, false, false, true, false]);
    const labelOf = (r) => (r[0] < 16 ? 'verse' : 'chorus');
    const sameSegment = (a, b) => (b[0] === 24 ? 0.8 : b[0] === 8 ? 0.45 : 0.1);
    // bar 8: activation 0.05, P 0.45 (weak); bar 16: weak, but the label changes; bar 24: activation 0.3 and
    // P(same segment) 0.8 (weak); bar 28: activation 0.4, P 0.1 (strong)
    const r = structure.mergeWeakBoundaries({ edges: [0, 8, 16, 24, 28, 32], acts: [0, 0.05, 0.02, 0.3, 0.4, 0], labelOf, sameSegment });
    assert.deepEqual(r.edges, [0, 16, 28, 32]);
    assert.deepEqual(r.acts, [0, 0.02, 0.4, 0]);
    assert.deepEqual(r.merged.map((m) => m.bar), [24, 8], '(0.8 − 0.5)/0.5 = 0.6 beats (0.1 − 0.05)/0.1 = 0.5');
    // a weak peak between two sides the link head clearly separates (P 0.1 < 0.4) stays
    const sep = structure.mergeWeakBoundaries({ edges: [0, 8, 16, 24, 28, 32], acts: [0, 0.05, 0.02, 0.3, 0.4, 0], labelOf, sameSegment: (a, b) => (b[0] === 24 ? 0.8 : 0.1) });
    assert.deepEqual(sep.edges, [0, 8, 16, 28, 32]);
    // without P(same segment) only the activation counts
    const a = structure.mergeWeakBoundaries({ edges: [0, 8, 16, 24, 28, 32], acts: [0, 0.05, 0.02, 0.3, 0.4, 0], labelOf });
    assert.deepEqual(a.edges, [0, 16, 24, 28, 32]);
    // nothing to merge: the input comes back unchanged (and is not modified)
    const edges = [0, 16, 32];
    const same = structure.mergeWeakBoundaries({ edges, acts: [0, 0.9, 0], labelOf, sameSegment });
    assert.deepEqual(same.edges, [0, 16, 32]);
    assert.deepEqual(same.merged, []);
    assert.deepEqual(edges, [0, 16, 32]);
  });

  test('short sections: under 3.5 s (2 bars at 180 BPM) they merge; 2 bars at 120 BPM (4 s) stay', () => {
    const form = [
      { from: 0, to: 16, label: 'verse', group: 'v' },
      { from: 16, to: 32, label: 'chorus', group: 'c' },
    ];
    // a spurious peak two bars before the chorus leaves [14, 16): 2.67 s at 180 BPM
    const fast = linksegSong(180, form, [[14, 0.5], [16, 0.9]]);
    assert.deepEqual(shape(toSections(fast.seg, fast.grid)), [[0, 16, 'verse', 'Verse'], [16, 32, 'chorus', 'Chorus']]);
    // three bars at 180 BPM (4 s) are long enough
    const three = linksegSong(180, [
      { from: 0, to: 3, label: 'intro', group: 'i' }, ...form.map((f) => ({ ...f, from: f.from ? f.from + 3 : 3, to: f.to + 3 })),
    ], [[3, 0.9], [19, 0.9]]);
    assert.deepEqual(toSections(three.seg, three.grid).map((x) => x.startBar), [0, 3, 19]);
    // at 120 BPM a 2-bar intro is 4 s and stays, as before
    const slow = linksegSong(120, [{ from: 0, to: 2, label: 'intro', group: 'i' }, { from: 2, to: 10, label: 'verse', group: 'v' }], [[2, 0.9]]);
    assert.deepEqual(shape(toSections(slow.seg, slow.grid)), [[0, 2, 'intro', 'Intro'], [2, 10, 'verse', 'Verse']]);
    assert.equal(structure.MIN_SECTION_S, 3.5);
  });

  test('silence: a silent tail stays its own section; split silence and a one-bar stop inside a chorus merge', () => {
    // inst passage, then a silent tail that LinkSeg split in two
    const tail = linksegSong(180, [
      { from: 0, to: 24, label: 'inst', group: 'h' },
      { from: 24, to: 28, label: 'silence', group: 's', seg: 1 },
      { from: 28, to: 34, label: 'silence', group: 's', seg: 1 },
    ], [[8, 0.7], [16, 0.5], [24, 0.18], [28, 0.3]]);
    assert.deepEqual(shape(toSections(tail.seg, tail.grid)), [[0, 24, 'inst', 'Solo / Instrumental'], [24, 34, 'silence', 'Silence']]);
    // a one-bar stop (silence) in the middle of one chorus: the bar joins a neighbour (2-bar minimum),
    // and the two chorus halves, one segment, join again
    const stop = linksegSong(120, [
      { from: 0, to: 8, label: 'verse', group: 'v' },
      { from: 8, to: 16, label: 'chorus', group: 'c', seg: 1 },
      { from: 16, to: 17, label: 'silence', group: 's', seg: 1 },
      { from: 17, to: 24, label: 'chorus', group: 'c', seg: 1 },
    ], [[8, 0.9], [16, 0.5], [17, 0.5]]);
    assert.deepEqual(shape(toSections(stop.seg, stop.grid)), [[0, 8, 'verse', 'Verse'], [8, 24, 'chorus', 'Chorus']]);
  });

  test('without sameSegment (the §2.8 minimum input) only the activation test applies', () => {
    const song = linksegSong(180, REAL_FORM, REAL_DECODED);
    const s = toSections({ ...song.seg, sameSegment: undefined }, song.grid);
    // merged: the blocks whose boundary activation is below 0.1 (bars 8, 40, 64, 128)
    assert.deepEqual(s.map((x) => x.startBar), [0, 16, 24, 32, 48, 56, 72, 80, 88, 96, 104, 112, 120, 140]);
  });
});

describe('LinkSeg P(same segment) [fix round 4]', () => {
  test('sameSegmentProb = softmax(apred)[2]; decodeSegments returns it when apred is given', () => {
    const N = 4;
    const ap = new Float32Array(N * N * 3);
    const r = rng(5);
    for (let i = 0; i < ap.length; i++) ap[i] = (r() - 0.5) * 12;
    const p2 = linkseg.sameSegmentProb(ap, N);
    const ps = psame(ap, N);
    for (let k = 0; k < N * N; k++) {
      const e = [0, 1, 2].map((c) => Math.exp(ap[3 * k + c]));
      assert.ok(Math.abs(p2[k] - e[2] / (e[0] + e[1] + e[2])) < 1e-6);
      assert.ok(p2[k] <= ps[k] + 1e-7);
    }
    const bt = [0, 0.5, 1, 1.5];
    const bound = Float32Array.from([0.1, 0.9, 0.1]);
    const label = new Float32Array(N * 7).fill(0);
    const d = decodeSegments({ bound, label, apred: ap, N }, bt, 2);
    assert.deepEqual(Array.from(d.sameSegment), Array.from(p2));
    assert.equal(decodeSegments({ bound, label }, bt, 2).sameSegment, null);
  });
});

describe('timeline section captions [fix round 4]', () => {
  const SECTIONS = [
    { name: 'Intro', label: 'intro' }, { name: 'Verse 2', label: 'verse' }, { name: 'Chorus 1', label: 'chorus' },
    { name: 'Bridge', label: 'bridge' }, { name: 'Outro', label: 'outro' }, { name: 'Silence', label: 'silence' },
    { name: 'Solo / Instrumental 2', label: 'inst' }, { name: 'Section B 2', label: 'unknown', group: 'B' },
  ];
  test('deliberate short forms keep the number; nothing is cut into a stub', () => {
    assert.deepEqual(SECTIONS.map((s) => timeline.sectionCaptions(s)), [
      ['Intro', 'Int'], ['Verse 2', 'V2'], ['Chorus 1', 'Ch1', 'C1'], ['Bridge', 'Br', 'B'], ['Outro', 'Out'], ['Silence'],
      ['Solo / Instrumental 2', 'Instrumental 2', 'Inst2'], ['Section B 2', 'B2'],
    ]);
    // every section name the analysis can produce starts its caption list
    for (const label of Object.keys(SECTION_NAMES)) assert.equal(timeline.sectionCaptions({ name: `${SECTION_NAMES[label]} 3`, label })[0], `${SECTION_NAMES[label]} 3`);
    const measure = (t) => 7 * t.length; // 7 px per character
    assert.equal(timeline.fitSectionCaption(SECTIONS[2], 60, measure), 'Chorus 1');
    assert.equal(timeline.fitSectionCaption(SECTIONS[2], 30, measure), 'Ch1');
    assert.equal(timeline.fitSectionCaption(SECTIONS[2], 20, measure), 'C1');
    assert.equal(timeline.fitSectionCaption(SECTIONS[2], 13, measure), '');
    assert.equal(timeline.fitSectionCaption(SECTIONS[6], 100, measure), 'Instrumental 2');
    for (const s of SECTIONS) {
      for (let room = 0; room <= 200; room += 3) {
        const c = timeline.fitSectionCaption(s, room, measure);
        assert.ok(c === '' || (timeline.sectionCaptions(s).includes(c) && measure(c) <= room), `${s.name} in ${room}: "${c}"`);
        assert.ok(!c.includes('…'));
      }
    }
    // a name that does not follow the pattern is never abbreviated
    assert.deepEqual(timeline.sectionCaptions({ name: 'My verse', label: 'verse' }), ['My verse']);
  });

  test('one abbreviation level per label across the strip ("C1 … C2 … C3", not "C1 … Ch2 … Chorus 3")', () => {
    const measure = (t) => 7 * t.length;
    const strip = [
      { name: 'Verse 1', label: 'verse' }, { name: 'Chorus 1', label: 'chorus' }, { name: 'Verse 2', label: 'verse' },
      { name: 'Chorus 2', label: 'chorus' }, { name: 'Chorus 3', label: 'chorus' }, { name: 'Outro', label: 'outro' },
    ];
    // Chorus 1 has room for "C1" only, Chorus 2 for "Ch2", Chorus 3 for its full name; the Outro for nothing
    assert.deepEqual(timeline.fitSectionCaptions(strip, [80, 20, 80, 30, 80, 10], measure), ['Verse 1', 'C1', 'Verse 2', 'C2', 'C3', '']);
    // a section with no room even for its shortest form shows nothing and does not shorten the others
    assert.deepEqual(timeline.fitSectionCaptions(strip, [80, 5, 80, 30, 80, 80], measure), ['Verse 1', '', 'Verse 2', 'Ch2', 'Ch3', 'Outro']);
    // labels are independent: a short verse does not shorten the choruses
    assert.deepEqual(timeline.fitSectionCaptions(strip, [20, 80, 80, 80, 80, 80], measure), ['V1', 'Chorus 1', 'V2', 'Chorus 2', 'Chorus 3', 'Outro']);
    // any rooms: every caption is a deliberate form that fits, and one label uses one level
    const r = rng(77);
    const many = [...SECTIONS, ...strip, { name: 'Solo / Instrumental 1', label: 'inst' }, { name: 'Section B 1', label: 'unknown', group: 'B' }];
    for (let n = 0; n < 200; n++) {
      const rooms = many.map(() => r() * 160);
      const caps = timeline.fitSectionCaptions(many, rooms, measure);
      /** @type {Map<string, Set<number>>} */
      const levels = new Map();
      many.forEach((s, i) => {
        const list = timeline.sectionCaptions(s);
        if (caps[i] === '') {
          assert.ok(list.every((c) => measure(c) > rooms[i]), `${s.name} in ${rooms[i]}: nothing drawn although a form fits`);
          return;
        }
        assert.ok(list.includes(caps[i]) && measure(caps[i]) <= rooms[i], `${s.name} in ${rooms[i]}: "${caps[i]}"`);
        if (!levels.has(s.label)) levels.set(s.label, new Set());
        levels.get(s.label).add(list.indexOf(caps[i]));
      });
      for (const [label, set] of levels) assert.equal(set.size, 1, `${label}: levels ${[...set]}`);
    }
  });
});

// ---------------------------------------------------------------- real song (SESSION_REALSONGS, fix round 4)

// Licensed real-song material is never copied into the repository, and no fact about it is written here
// (integration round 4). The imports come from test/realsongs/songs.mjs `songImports`: SESSION_REALSONGS_IMPORT
// (import directories, separated by the path delimiter), else the newest imports the real-song suite wrote
// (tools/run-realsong-tests.mjs). Each holds the app's analysis.json and LinkSeg's raw outputs on its beats (run
// in the page: WASM EP, 4 threads, as the analysis worker) in `linkseg/` (bt.f64, bound.f32, label.f32,
// apred.f32, meta.json {N}). Its song is the SESSION_REALSONGS directory whose truth.json has analysis.json's
// songId (an excerpt's truth has `excerpt`); the song's optional structure-reference.json gives the first
// chorus (`firstChorusS`), the arrangement changes measured on the multitrack (`arrangementChanges: [{t}]`,
// `toleranceS`) and the accepted sections (`expectedSections: [{startS, label}]`). The sections are rebuilt
// with the current code exactly as stage A builds them.

describe('real song: LinkSeg outputs to sections [ANA §3.4 step 3b, fix round 4] (SESSION_REALSONGS)', () => {
  const EVIDENCE = ['meta.json', 'bt.f64', 'bound.f32', 'label.f32', 'apred.f32'];
  /** The LinkSeg evidence directory of an import (`linkseg/`, or the import itself). @param {string} dir */
  const evidenceOf = (dir) => (existsSync(path.join(dir, 'linkseg', 'meta.json')) ? path.join(dir, 'linkseg') : dir);
  const imports = songImports().filter((x) => EVIDENCE.every((f) => existsSync(path.join(evidenceOf(x.dir), f))));
  const full = imports.find((x) => x.song.tier === 'full') ?? null;
  const excerpt = imports.find((x) => x.song.tier === 'excerpt') ?? null;
  const NEED = ['analysis.json', 'linkseg/'];
  const refOf = (/** @type {typeof full} */ x) => (x ? structureReference(x.song) : null);
  const fullRef = refOf(full);
  const why = (/** @type {'full'|'excerpt'} */ tier) => importSkipReason(tier, NEED);
  const noRef = (/** @type {string} */ key) => (full ? `no ${key} in the song's structure-reference.json` : why('full'));

  /** Sections from the stored outputs, built as stage A builds them. @param {string} dir */
  function rebuild(dir) {
    const ev = evidenceOf(dir);
    const rd = (/** @type {string} */ n, /** @type {any} */ T) => {
      const b = readFileSync(path.join(ev, n));
      return new T(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
    };
    const analysis = JSON.parse(readFileSync(path.join(dir, 'analysis.json'), 'utf8'));
    const { N } = JSON.parse(readFileSync(path.join(ev, 'meta.json'), 'utf8'));
    const bt = rd('bt.f64', Float64Array);
    const out = { bound: rd('bound.f32', Float32Array), label: rd('label.f32', Float32Array), apred: rd('apred.f32', Float32Array), N };
    assert.equal(bt.length, N);
    const dec = decodeSegments(out, bt, analysis.durationS);
    /** @type {any} */
    const info = {};
    const grid = { beats: analysis.beats, bars: analysis.bars, duration: analysis.durationS };
    const sections = toSections({ ...dec, bound: out.bound, psame: psame(out.apred, N), bt }, grid, { info });
    return { analysis, sections, info, decoded: dec.boundaries.length - 1 };
  }
  /** Same-label neighbours must be separated by a boundary that is not weak (step 3b). @param {any} info */
  function assertNoWeakSameLabel(info) {
    for (const b of info.boundaries.filter((/** @type {any} */ x) => x.sameLabel)) {
      assert.ok(!structure.isWeakBoundary(b.act, b.sameSegment), `weak boundary between two same-label sections at ${b.t.toFixed(2)} s: ${JSON.stringify(b)}`);
    }
  }
  /** Diagnostics: the sections and the margins of the step 3b decisions. @param {any} t @param {ReturnType<typeof rebuild>} r */
  function report(t, r) {
    t.diagnostic(`${r.decoded} decoded segments → ${r.sections.length} sections: ${r.sections.map((s) => `${s.name} ${s.start.toFixed(2)}`).join(', ')}`);
    t.diagnostic(`same-label boundaries kept (act, P): ${r.info.boundaries.filter((b) => b.sameLabel).map((b) => `${b.t.toFixed(2)} (${b.act.toFixed(3)}, ${b.sameSegment?.toFixed(3)})`).join('; ') || 'none'}`);
    t.diagnostic(`merged (act, P): ${r.info.merged.map((m) => `bar ${m.bar} (${m.act.toFixed(3)}, ${m.sameSegment?.toFixed(3)})`).join('; ') || 'none'}`);
    const same = JSON.stringify(r.sections.map((s) => [s.startBar, s.endBar, s.label, s.name])) === JSON.stringify(r.analysis.sections.map((s) => [s.startBar, s.endBar, s.label, s.name]));
    t.diagnostic(`equal to the sections the import stored: ${same}`);
  }

  test('full song: at most 12 sections, no weak same-label neighbours, one instrumental passage', { skip: full ? false : why('full') }, (t) => {
    const r = rebuild(/** @type {any} */ (full).dir);
    report(t, r);
    assert.ok(r.sections.length <= 12, `${r.sections.length} sections`);
    assert.ok(r.sections.every((s) => LINKSEG_LABELS.includes(s.label)));
    assertNoWeakSameLabel(r.info);
    // one continuous instrumental passage (the coda) is one section, not numbered pieces
    assert.equal(r.sections.filter((s) => s.label === 'inst').length, 1);
    // Out never targets the silent tail
    assert.notEqual(r.sections[jumpgraph.outroSectionIndex(r.sections)].label, 'silence');
  });

  test('full song: the first chorus within a bar of the reference', { skip: Number.isFinite(Number(fullRef?.firstChorusS)) ? false : noRef('firstChorusS') }, (t) => {
    const r = rebuild(/** @type {any} */ (full).dir);
    const want = Number(fullRef.firstChorusS);
    const chorus = r.sections.find((s) => s.label === 'chorus');
    assert.ok(chorus, 'a chorus');
    const bar = r.analysis.bars[chorus.startBar];
    t.diagnostic(`first chorus at ${chorus.start.toFixed(2)} s, reference ${want.toFixed(2)} s`);
    assert.ok(Math.abs(chorus.start - want) <= bar.end - bar.start + 1e-6, `first chorus at ${chorus.start.toFixed(2)} s`);
  });

  // The accepted sections (integration round 4): a step-3b change that merges more or less than fix round 4
  // (for example joining Verse 1 and Verse 2 through classes 1 + 2 instead of P(same segment)) fails here even
  // when the count, the arrangement share and the optimum below still hold.
  test('full song: the accepted sections (count, labels, every start within a bar)', { skip: Array.isArray(fullRef?.expectedSections) ? false : noRef('expectedSections') }, (t) => {
    const r = rebuild(/** @type {any} */ (full).dir);
    const want = /** @type {{ startS: number, label: string }[]} */ (fullRef.expectedSections);
    t.diagnostic(`expected ${want.map((w) => `${w.label} ${w.startS}`).join(', ')}`);
    assert.equal(r.sections.length, want.length, `${r.sections.length} sections: ${r.sections.map((s) => `${s.name} ${s.start.toFixed(2)}`).join(', ')}`);
    r.sections.forEach((s, i) => {
      const bar = r.analysis.bars[Math.min(s.startBar, r.analysis.bars.length - 1)];
      assert.equal(s.label, want[i].label, `section ${i + 1}: ${s.name}`);
      assert.ok(Math.abs(s.start - want[i].startS) <= bar.end - bar.start + 1e-6, `section ${i + 1} (${s.name}) starts at ${s.start.toFixed(2)} s, expected ${want[i].startS} s`);
    });
  });

  const tolS = Number(fullRef?.toleranceS ?? 0.05);
  test('full song: boundaries near the arrangement changes measured on the multitrack', { skip: Array.isArray(fullRef?.arrangementChanges) ? false : noRef('arrangementChanges') }, (t) => {
    const r = rebuild(/** @type {any} */ (full).dir);
    const changes = /** @type {{ t: number }[]} */ (fullRef.arrangementChanges).map((c) => Number(c.t));
    const starts = r.sections.slice(1).map((s) => s.start);
    // within one bar (+ 50 ms, the multitrack measurement's own tolerance)
    const near = starts.filter((x) => {
      const b = r.analysis.bars[r.sections.find((s) => s.start === x).startBar];
      return changes.some((c) => Math.abs(c - x) <= b.end - b.start + tolS);
    });
    t.diagnostic(`${near.length}/${starts.length} boundaries within one bar of an arrangement change`);
    // round 3 (22 sections): 13/21 = 0.62
    assert.ok(near.length / starts.length >= 0.8, `${near.length}/${starts.length}`);
  });

  // Step 3b only removes same-label boundaries, so the boundaries before it (the kept ones plus info.merged;
  // on this song exactly round 3's) bound what any label-preserving merge can keep: every label change stays,
  // and the remaining budget of (sections − 1) boundaries can hold at most that many same-label ones.
  test('full song: the boundaries kept are the best a label-preserving merge to that many sections can keep', { skip: Array.isArray(fullRef?.arrangementChanges) ? false : noRef('arrangementChanges') }, (t) => {
    const r = rebuild(/** @type {any} */ (full).dir);
    const changes = /** @type {{ t: number }[]} */ (fullRef.arrangementChanges).map((c) => Number(c.t));
    const nearChange = (/** @type {number} */ bar) => {
      const b = r.analysis.bars[bar];
      return changes.some((c) => Math.abs(c - b.start) <= b.end - b.start + tolS);
    };
    const kept = r.info.boundaries.map((/** @type {any} */ b) => ({ bar: b.bar, labelChange: !b.sameLabel }));
    const before = [...kept, ...r.info.merged.map((/** @type {any} */ m) => ({ bar: m.bar, labelChange: false }))];
    const good = before.filter((b) => nearChange(b.bar));
    const keptGood = kept.filter((b) => nearChange(b.bar)).length;
    const labelChanges = before.filter((b) => b.labelChange).length;
    const goodLabelChanges = good.filter((b) => b.labelChange).length;
    /** The most good boundaries any label-preserving merge to `n` sections keeps. @param {number} n */
    const best = (n) => goodLabelChanges + Math.min(Math.max(n - 1 - labelChanges, 0), good.length - goodLabelChanges);
    const share = (/** @type {number} */ k) => `${k}/${good.length} = ${(k / good.length).toFixed(3)}`;
    t.diagnostic(`before step 3b: ${before.length} boundaries, ${good.length} within one bar of an arrangement change; ${labelChanges} label changes (${goodLabelChanges} of them near a change)`);
    t.diagnostic(`kept ${share(keptGood)} with ${r.sections.length} sections; best label-preserving with ${r.sections.length} sections ${share(best(r.sections.length))}; with ≤ 12 sections and any boundaries ${share(Math.min(11, good.length))}`);
    const need90 = Math.ceil(0.9 * good.length - 1e-9);
    t.diagnostic(`keeping 90 % (${need90}) needs ${labelChanges + Math.max(need90 - goodLabelChanges, 0) + 1} sections when every label change stays, and ≥ ${need90 + 1} in any case`);
    assert.equal(before.length, r.sections.length - 1 + r.info.merged.length);
    assert.equal(keptGood, best(r.sections.length), `kept ${keptGood} of the ${good.length} good boundaries`);
  });

  test('excerpt: no weak same-label neighbours; the first chorus is reported', { skip: excerpt ? false : why('excerpt') }, (t) => {
    const r = rebuild(/** @type {any} */ (excerpt).dir);
    report(t, r);
    assert.ok(r.sections.every((s) => LINKSEG_LABELS.includes(s.label)));
    assert.ok(r.sections.length <= r.decoded);
    assertNoWeakSameLabel(r.info);
    // LinkSeg's label head calls the excerpt's second verse "chorus" (context-dependent; T2 handback), so
    // the first chorus is reported, not asserted
    t.diagnostic(`first chorus at ${r.sections.find((s) => s.label === 'chorus')?.start.toFixed(2)} s (reference ${refOf(excerpt)?.firstChorusS ?? 'none'} s)`);
  });
});

// ---------------------------------------------------------------- Foote

describe('Foote fallback [ANA §3.5]', () => {
  /**
   * Beat This!-like features: 50 fps mel rows drawn around one of a few patterns per region.
   * @param {number[]} regionStarts  beat indices where the pattern changes
   * @param {number[]} patterns  pattern id per region
   * @param {number} nBeats
   */
  function synthFeatures(regionStarts, patterns, nBeats, seed = 4) {
    const r = rng(seed);
    const protos = [0, 1, 2].map(() => Float32Array.from({ length: 128 }, () => 1 + 4 * r()));
    const beats = Array.from({ length: nBeats }, (_, k) => 0.5 * k);
    const T = nBeats * 25 + 1;
    const S = new Float32Array(T * 128);
    for (let t = 0; t < T; t++) {
      const beat = Math.floor(t / 25);
      let reg = 0;
      while (reg + 1 < regionStarts.length && beat >= regionStarts[reg + 1]) reg++;
      const p = protos[patterns[reg]];
      for (let m = 0; m < 128; m++) S[t * 128 + m] = p[m] + 0.6 * (r() - 0.5);
    }
    const nBars = nBeats / 4;
    const duration = nBeats * 0.5 + 0.5;
    const bars = [];
    for (let i = 0; i < nBars; i++) bars.push({ i, start: 2 * i, end: i + 1 < nBars ? 2 * i + 2 : duration, firstBeat: 4 * i, beatCount: 4 });
    return { S, T, grid: { beats, bars, duration } };
  }

  test('finds a synthetic boundary within 2 beats; every section is labelled unknown', () => {
    const { S, T, grid } = synthFeatures([0, 64], [0, 1], 128);
    const { X, N, D } = beatFeatures({ S, T }, grid.beats);
    const nc = footeNovelty(cosineSSM(X, N, D), N);
    const peaks = footePeaks(nc);
    assert.ok(peaks.some((p) => Math.abs(p - 64) <= 2), `novelty peaks ${peaks}`);
    const s = footeSections({ S, T }, grid);
    assert.ok(s.some((x) => Math.abs(grid.bars[x.startBar].firstBeat - 64) <= 2 && x.startBar > 0), `sections ${JSON.stringify(s.map((x) => x.startBar))}`);
    assert.ok(s.every((x) => x.label === 'unknown'));
    assert.equal(s[0].startBar, 0);
    assert.equal(s.at(-1).endBar, grid.bars.length);
  });

  test('A B A form: groups by cosine similarity, names "Section A", "Section B", "Section A 2"', () => {
    const { S, T, grid } = synthFeatures([0, 64, 128], [0, 1, 0], 192, 8);
    const s = footeSections({ S, T }, grid);
    assert.deepEqual(s.map((x) => grid.bars[x.startBar].firstBeat), [0, 64, 128]);
    assert.deepEqual(s.map((x) => x.group), ['A', 'B', 'A']);
    assert.deepEqual(s.map((x) => x.name), ['Section A', 'Section B', 'Section A 2']);
  });

  test('checkerboard kernel: msaf shape (std = floor(M/3)), negative off-diagonal quadrants', () => {
    const G = checkerboardKernel(16);
    assert.ok(G[0] > 0 && G[15 * 16 + 15] > 0 && G[15] < 0 && G[15 * 16] < 0);
    assert.ok(Math.abs(G[7 * 16 + 7] - Math.exp(-0.5 * (0.5 / 5) ** 2) ** 2) < 1e-12);
  });
});

describe('stage A without LinkSeg falls back to Foote [§6.5]', () => {
  const songs = process.env.SESSION_TESTSONGS;
  test('basic: golden Beat This! logits, LinkSeg session fails → Foote sections labelled unknown', { skip: songs ? false : 'SESSION_TESTSONGS is not set' }, async () => {
    const truth = JSON.parse(readFileSync(`${songs}/basic/truth.json`, 'utf8'));
    const wav = decodeWav(readFileSync(`${songs}/basic/mix.wav`));
    const mix22k = decimate2(monoMean(wav.channels));
    const inter = f32('dbn-logits-basic.f32');
    const T = inter.length / 2;
    const beatL = Float32Array.from({ length: T }, (_, t) => inter[2 * t]);
    const downL = Float32Array.from({ length: T }, (_, t) => inter[2 * t + 1]);
    const warn = console.warn;
    const warnings = [];
    console.warn = (...a) => warnings.push(a.join(' '));
    let res;
    try {
      res = await analyseFromLogits({
        ort: null,
        getSession: async (id) => { throw new Error(`no ${id} model in this test`); },
        songId: truth.songId, mix22k, beatL, downL, duration: wav.channels[0].length / 44100,
        user: { meter: null, tempoScale: 1, downbeatShift: 0 },
      });
    } finally {
      console.warn = warn;
    }
    const a = res.analysis;
    assert.deepEqual(validateAnalysis(a), []);
    assert.equal(a.sectionsSource, 'foote');
    assert.equal(a.inputs.models.linkseg, null);
    assert.match(res.info.linksegError, /no linkseg model/);
    assert.ok(warnings.some((w) => w.includes('Foote')));
    assert.ok(a.sections.every((s) => s.label === 'unknown' && /^Section [A-Z]+( \d+)?$/.test(s.name)));
    assert.equal(a.meter, 4);
    assert.ok(beatFMeasure(a.beats, truth.beats) >= 0.9);
    const est = a.sections.slice(1).map((s) => s.start);
    const ref = truth.sections.slice(1);
    const hits = ref.filter((s) => est.some((t) => Math.abs(t - s.start) <= 2 + 1e-6)).length;
    console.debug(`Foote on basic: ${a.sections.length} sections (${a.sections.map((s) => `${s.group}${s.startBar}`).join(' ')}), boundary recall ±1 bar ${hits}/${ref.length}`);
  });
});

test('degenerate input (3 s of silence, no beats) still gives a valid, flagged Analysis', async () => {
  const warn = console.warn;
  console.warn = () => {};
  try {
    const T = 151;
    const res = await analyseFromLogits({
      ort: null,
      getSession: async () => { throw new Error('unused'); },
      songId: 'silence', mix22k: new Float32Array(3 * 22050), beatL: new Float32Array(T).fill(-12), downL: new Float32Array(T).fill(-12),
      duration: 3, user: null,
    });
    const a = res.analysis;
    assert.deepEqual(validateAnalysis(a), []);
    assert.equal(a.gridFlags.uncertain, true);
    assert.equal(a.sectionsSource, 'foote');
    assert.equal(a.sections.length, 1);
    assert.ok(a.beats.length >= 2);
  } finally {
    console.warn = warn;
  }
});
