// S4: DBN downbeat tracker and grid building (ARCHITECTURE.md §12 S4, [ANA §2.4–2.5]).
// Run: node --test test/unit/dbn.test.mjs

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  dbnDownbeats, beatIntervals, transitionMatrix, pairwiseSum, roundHalfEven, dbnObservations, DBN_DEFAULTS,
} from '../../js/analysis/dbn.js';
import { buildGrid, applyTempoScale, gridFlags, beatFMeasure, sanitizeNumbers, refineBeats, songBpmOf } from '../../js/analysis/grid-build.js';
import { beatGridFromLogits } from '../../js/analysis/stage-a.js';
import { validateAnalysis } from '../../js/contracts/schema.js';
import { ANALYSIS_VERSION } from '../../js/contracts/constants.js';

const FIX = new URL('../fixtures/analysis-a/', import.meta.url);
const FPS = 50;

/** @param {string} name */
function logits(name) {
  const b = readFileSync(new URL(name, FIX));
  const inter = new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
  const T = inter.length / 2;
  const beat = new Float32Array(T);
  const down = new Float32Array(T);
  for (let t = 0; t < T; t++) {
    beat[t] = inter[2 * t];
    down[t] = inter[2 * t + 1];
  }
  return { beat, down };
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

/**
 * Logit curves with Gaussian bumps (σ = 1 frame) at the beats on a −8 baseline plus noise.
 * @param {number} T
 * @param {number[]} beats  seconds
 * @param {number[]} downs  seconds
 * @param {number} seed
 */
function synthLogits(T, beats, downs, seed = 1) {
  const r = rng(seed);
  const beat = new Float32Array(T);
  const down = new Float32Array(T);
  for (let t = 0; t < T; t++) {
    beat[t] = -8 + (r() - 0.5);
    down[t] = -9 + (r() - 0.5);
  }
  const bump = (arr, at) => {
    for (let t = Math.max(0, Math.floor(at * FPS) - 6); t < Math.min(T, Math.ceil(at * FPS) + 7); t++) arr[t] += 13 * Math.exp(-0.5 * (t - at * FPS) ** 2);
  };
  for (const b of beats) bump(beat, b);
  for (const d of downs) bump(down, d);
  return { beat, down };
}

describe('state space and transitions', () => {
  test('integer beat intervals 14 … 55 at 50 fps (num_tempi 60 > 42 keeps the linear spacing)', () => {
    const iv = beatIntervals(DBN_DEFAULTS);
    assert.equal(iv.length, 42);
    assert.equal(iv[0], 14);
    assert.equal(iv[41], 55);
    // fewer tempi switch to madmom's log spacing
    const lg = beatIntervals({ ...DBN_DEFAULTS, numTempi: 20 });
    assert.ok(lg.length >= 20 && lg[0] === 14 && lg[lg.length - 1] === 55);
    assert.deepEqual([...lg].sort((a, b) => a - b), lg);
  });

  test('roundHalfEven and numpy pairwise summation', () => {
    assert.deepEqual([0.5, 1.5, 2.5, -0.5, 13.953, 54.545].map(roundHalfEven), [0, 2, 2, 0, 14, 55]);
    const r = rng(3);
    for (const n of [1, 5, 8, 9, 42, 128, 129, 300]) {
      const a = Float64Array.from({ length: n }, () => r() * 10);
      let seq = 0;
      for (const v of a) seq += v;
      assert.ok(Math.abs(pairwiseSum(a) - seq) <= 1e-12 * n * 10, `n=${n}`);
    }
    // 8 accumulators combine as ((r0+r1)+(r2+r3))+((r4+r5)+(r6+r7)), then the tail
    const a = [1e16, 1, -1e16, 1, 1, 1, 1, 1, 1];
    assert.equal(pairwiseSum(a), ((1e16 + 1) + (-1e16 + 1)) + ((1 + 1) + (1 + 1)) + 1);
  });

  test('transition rows: exp(−100·|to/from − 1|), ≤ 2^−52 zeroed, rows sum to 1', () => {
    const iv = beatIntervals(DBN_DEFAULTS);
    const m = transitionMatrix(iv, 100);
    for (const row of m) {
      assert.ok(Math.abs(row.reduce((s, v) => s + v, 0) - 1) < 1e-12);
      assert.ok(row.every((v) => v === 0 || v > 2 ** -52 / 2));
    }
    assert.equal(m[0][iv.indexOf(20)], 0); // 20/14 − 1 = 0.43 → exp(−43) < 2^−52
    assert.ok(m[0][1] > 0);
  });

  test('observations: clamped sigmoid, [max(p_b − p_d, ε/2), p_d], decoded range by threshold', () => {
    const b = new Float32Array([-20, -20, 3, -20, 5, -20, -20]);
    const d = new Float32Array([-20, -20, -20, -20, 4, -20, -20]);
    const o = dbnObservations(b, d);
    assert.equal(o.first, 2);
    assert.equal(o.frames, 3);
    assert.ok(o.values[1] < 1e-5 && o.values[0] > 0.9);
    // madmom quirk: only frame 0 above the threshold → nothing decoded
    assert.equal(dbnObservations(new Float32Array([5, -20, -20]), new Float32Array([-20, -20, -20])), null);
    assert.equal(dbnDownbeats(new Float32Array(500).fill(-20), new Float32Array(500).fill(-20)).beats.length, 0);
  });
});

describe('dbnDownbeats on synthetic logits', () => {
  test('120 BPM, every 4th beat a downbeat → beats every 0.5 s ± 20 ms, meter 4, correct downbeats', () => {
    const beats = [];
    for (let t = 1.0; t < 59; t += 0.5) beats.push(t);
    const downs = beats.filter((_, i) => i % 4 === 0);
    const T = 60 * FPS;
    const { beat, down } = synthLogits(T, beats, downs, 11);
    const r = dbnDownbeats(beat, down);
    assert.equal(r.meter, 4);
    assert.equal(r.beats.length, beats.length);
    for (let i = 0; i < beats.length; i++) assert.ok(Math.abs(r.beats[i] - beats[i]) <= 0.02, `beat ${i}: ${r.beats[i]} vs ${beats[i]}`);
    for (let i = 1; i < r.beats.length; i++) assert.ok(Math.abs(r.beats[i] - r.beats[i - 1] - 0.5) <= 0.02);
    assert.equal(r.downbeats.length, downs.length);
    for (let i = 0; i < downs.length; i++) assert.ok(Math.abs(r.downbeats[i] - downs[i]) <= 0.02);
    r.beatInBar.forEach((v, i) => assert.equal(v, (i % 4) + 1));
    assert.ok(r.logProbs[4] > r.logProbs[3]);
  });

  test('3/4 at 120 BPM → meter 3 with the right downbeats; a single-meter run keeps its meter', () => {
    const beats = [];
    for (let t = 0.7; t < 50; t += 0.5) beats.push(t);
    const downs = beats.filter((_, i) => i % 3 === 1); // one pickup beat
    const { beat, down } = synthLogits(51 * FPS, beats, downs, 5);
    const r = dbnDownbeats(beat, down);
    assert.equal(r.meter, 3);
    assert.equal(r.beats.length, beats.length);
    r.beatInBar.forEach((v, i) => assert.equal(v, ((i + 2) % 3) + 1, `beat ${i}`));
    for (let i = 0; i < downs.length; i++) assert.ok(Math.abs(r.downbeats[i] - downs[i]) <= 0.02);
    const only4 = dbnDownbeats(beat, down, { meters: [4] });
    assert.equal(only4.meter, 4);
    assert.deepEqual(Object.keys(only4.logProbs), ['4']);
  });
});

test('beat correction picks the first frame of an activation plateau (np.argmax)', () => {
  const T = 1600;
  const beat = new Float32Array(T).fill(-8);
  const down = new Float32Array(T).fill(-9);
  const starts = [];
  for (let f = 40, k = 0; f < T - 30; f += 25, k++) {
    starts.push(f);
    beat[f] = 6;
    beat[f + 1] = 6; // exact tie
    if (k % 4 === 0) { down[f] = 5; down[f + 1] = 5; }
  }
  const r = dbnDownbeats(beat, down);
  assert.equal(r.beats.length, starts.length);
  r.beats.forEach((b, i) => assert.equal(Math.round(b * FPS), starts[i], `beat ${i}`));
});

describe('agreement with the openmirlab bar_tracking golden fixture', () => {
  const g = JSON.parse(readFileSync(new URL('dbn-golden.json', FIX), 'utf8'));
  for (const c of g.cases) {
    test(`${c.name}: ≥ 99 % of beats within 1 frame, same meter`, () => {
      const { beat, down } = logits(c.logits);
      assert.equal(beat.length, c.frames);
      const r = dbnDownbeats(beat, down);
      assert.equal(r.meter, c.meter);
      let within = 0;
      let exact = 0;
      let numbers = 0;
      for (let i = 0; i < c.beats.length; i++) {
        let best = Infinity;
        let bi = -1;
        for (let j = 0; j < r.beats.length; j++) {
          const e = Math.abs(r.beats[j] - c.beats[i]);
          if (e < best) { best = e; bi = j; }
        }
        if (best <= 1 / FPS + 1e-9) within++;
        if (best <= 1e-6) {
          exact++;
          if (r.beatInBar[bi] === c.beatInBar[i]) numbers++;
        }
      }
      const frac = within / c.beats.length;
      console.debug(`${c.name}: ${within}/${c.beats.length} within 1 frame, ${exact} exact, ${numbers} same beat number, ${r.beats.length} JS beats`);
      assert.ok(frac >= 0.99, `${c.name}: only ${(100 * frac).toFixed(2)} % of beats within 1 frame`);
      assert.ok(Math.abs(r.beats.length - c.beats.length) <= Math.ceil(0.01 * c.beats.length));
      assert.ok(numbers >= 0.99 * exact, `${c.name}: beat numbers differ`);
      for (const m of Object.keys(c.logProb)) {
        assert.ok(Math.abs(r.logProbs[m] - c.logProb[m]) <= 1e-9 * Math.abs(c.logProb[m]), `${c.name}: log P(meter ${m}) ${r.logProbs[m]} vs ${c.logProb[m]}`);
      }
    });
  }
});

test('12,000 frames decode in < 3 s', () => {
  const beats = [];
  for (let t = 0.4, k = 0; t < 239; k++) {
    beats.push(t);
    t += 60 / (100 + 20 * Math.sin(k / 40)); // a wandering 80–120 BPM
  }
  const downs = beats.filter((_, i) => i % 4 === 0);
  const { beat, down } = synthLogits(12000, beats, downs, 9);
  const t0 = performance.now();
  const r = dbnDownbeats(beat, down);
  const ms = performance.now() - t0;
  console.debug(`dbnDownbeats: 12,000 frames, meters 3 and 4, ${ms.toFixed(0)} ms`);
  assert.ok(ms < 3000, `${ms} ms`);
  assert.ok(beatFMeasure(r.beats, beats) > 0.95);
});

describe('grid building [ANA §2.5]', () => {
  /** A full stage-A Analysis around a grid, for validateAnalysis. */
  const asAnalysis = (grid, duration) => ({
    schema: 1, version: ANALYSIS_VERSION, songId: 'grid-test', durationS: duration,
    inputs: { stemsModelId: null, models: { beatthis: 'truth', linkseg: null, chordmini: null } },
    beats: grid.beats, beatInBar: grid.beatInBar, beatConf: grid.beatConf, meter: grid.meter,
    pickupBeats: grid.pickupBeats, bars: grid.bars, tempo: grid.tempo,
    gridFlags: { uncertain: false, fMeasure: 1, nearBound: false, user: grid.user },
    sections: [{ i: 0, startBar: 0, endBar: grid.bars.length, start: grid.bars[0].start, end: duration, label: 'unknown', group: 'A', name: 'Section A' }],
    sectionsSource: 'foote', stageB: 'pending', chords: null, key: null, jump: null, intensity: null,
  });

  const beats = [];
  for (let t = 0.25; t < 20; t += 0.5) beats.push(t);
  const bib = beats.map((_, i) => ((i + 2) % 4) + 1); // pickup of 2 beats: 3, 4, 1, 2, …
  const beatL = new Float32Array(1100).fill(-5);
  for (const b of beats) beatL[Math.round(b * FPS)] = 3;

  test('pickup, bars, beatConf, tempo; valid Analysis', () => {
    const g = buildGrid({ beats, beatInBar: bib, meter: 4, beatL, duration: 21 }, {});
    assert.equal(g.pickupBeats, 2);
    assert.equal(g.bars[0].firstBeat, 2);
    assert.equal(g.bars[0].start, 1.25);
    assert.equal(g.bars.at(-1).end, 21);
    assert.equal(g.tempo.songBpm, 120);
    assert.ok(g.tempo.localBpm.every((v) => v === 120));
    assert.ok(g.beatConf.every((c) => Math.abs(c - 1 / (1 + Math.exp(-3))) < 1e-6));
    assert.deepEqual(validateAnalysis(asAnalysis(g, 21)), []);
  });

  test('tempoScale 2 inserts midpoints (2n − 1 beats), 0.5 keeps every second beat from the first downbeat', () => {
    const x2 = applyTempoScale(beats, bib, 4, 2);
    assert.equal(x2.beats.length, 2 * beats.length - 1);
    assert.equal(x2.beats[1], 0.5);
    assert.equal(x2.beatInBar[4], 1); // old downbeat (index 2) is new index 4
    const h = applyTempoScale(beats, bib, 4, 0.5);
    assert.ok(h.beats.includes(1.25) && h.beats.every((v, i) => i === 0 || Math.abs(v - h.beats[i - 1] - 1) < 1e-9));
    assert.equal(h.beatInBar[h.beats.indexOf(1.25)], 1);
    for (const scale of [2, 0.5]) {
      const g = buildGrid({ beats, beatInBar: bib, meter: 4, beatL, duration: 21 }, { tempoScale: scale });
      assert.deepEqual(validateAnalysis(asAnalysis(g, 21)), [], `scale ${scale}`);
      assert.equal(g.user.tempoScale, scale);
    }
  });

  test('downbeatShift rotates beatInBar; meter override renumbers; invalid numbering is repaired', () => {
    const g0 = buildGrid({ beats, beatInBar: bib, meter: 4, beatL, duration: 21 }, {});
    const g1 = buildGrid({ beats, beatInBar: bib, meter: 4, beatL, duration: 21 }, { downbeatShift: 1 });
    assert.equal(g1.pickupBeats, (g0.pickupBeats + 1) % 4);
    assert.equal(g1.bars[0].start, beats[3]);
    assert.deepEqual(validateAnalysis(asAnalysis(g1, 21)), []);
    // a pickup as long as a bar, a bar of 6 beats, and no downbeat at all
    const odd = sanitizeNumbers(Uint8Array.from([1, 2, 3, 4, 5, 6, 1, 2]), 4);
    assert.deepEqual(Array.from(odd), [1, 2, 3, 4, 1, 2, 1, 2]);
    // beats before the first downbeat are renumbered backwards from it: 4, 1, 2, 3, 4 | 1, 2
    assert.deepEqual(Array.from(sanitizeNumbers(Uint8Array.from([2, 3, 4, 2, 3, 1, 2]), 4)), [4, 1, 2, 3, 4, 1, 2]);
    assert.deepEqual(Array.from(sanitizeNumbers(Uint8Array.from([2, 2, 2, 2, 2]), 3)), [1, 2, 3, 1, 2]);
    const g3 = buildGrid({ beats, beatInBar: bib.map(() => 2), meter: 3, beatL, duration: 21 }, { meter: 3 });
    assert.equal(g3.meter, 3);
    assert.deepEqual(validateAnalysis(asAnalysis(g3, 21)), []);
  });

  test('beats outside the song are dropped; too few beats give a flagged fallback grid', () => {
    const g = buildGrid({ beats: [...beats, 21, 22], beatInBar: [...bib, 1, 2], meter: 4, beatL, duration: 21 }, {});
    assert.equal(g.beats.length, beats.length);
    const f = buildGrid({ beats: [3], beatInBar: [1], meter: 4, beatL: null, duration: 5 }, {});
    assert.equal(f.fallback, true);
    assert.ok(f.beats.length >= 2);
    assert.deepEqual(validateAnalysis(asAnalysis(f, 5)), []);
  });

  test('gridFlags: F-measure against the minimal peaks and the tempo-range bound', () => {
    const ok = gridFlags({ beats }, { beats: beats.map((b) => b + 0.02) });
    assert.equal(ok.fMeasure, 1);
    assert.equal(ok.uncertain, false);
    const off = gridFlags({ beats }, { beats: beats.map((b) => b + 0.25) });
    assert.equal(off.fMeasure, 0);
    assert.equal(off.uncertain, true);
    const slow = [];
    for (let t = 0; t < 30; t += 60 / 56) slow.push(t);
    const nb = gridFlags({ beats: slow }, { beats: slow });
    assert.equal(nb.nearBound, true);
    assert.equal(nb.uncertain, true);
    assert.ok(Math.abs(beatFMeasure([1, 2, 3], [1.05, 2.2, 3]) - 2 / 3) < 1e-12);
  });
});

describe('sub-frame beat refinement and the stage-A grid (fix round 4)', () => {
  test('refineBeats moves frame-grid beats to the activation centroid (within 3 ms of a sub-frame peak)', () => {
    // 180 BPM: beats every 16.67 frames, so the true peaks fall between frames; the DBN reports frames.
    const truth = [];
    for (let t = 0.513; t < 40; t += 1 / 3) truth.push(t);
    const { beat, down } = synthLogits(41 * FPS, truth, truth.filter((_, i) => i % 4 === 0), 3);
    const framed = truth.map((t) => Math.round(t * FPS) / FPS);
    const refined = refineBeats(framed, beat, { fps: FPS });
    const errF = framed.map((t, j) => Math.abs(t - truth[j]));
    const errR = Array.from(refined, (t, j) => Math.abs(t - truth[j]));
    const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
    console.debug(`refineBeats: mean |error| ${(1000 * mean(errF)).toFixed(2)} ms on frames → ${(1000 * mean(errR)).toFixed(2)} ms refined`);
    assert.ok(Math.max(...errR) < 0.003, `max refined error ${Math.max(...errR)}`);
    assert.ok(mean(errR) < 0.5 * mean(errF));
    // A symmetric peak on a frame stays put; beats at the logits' edges and without activation are kept.
    const flat = new Float32Array(100).fill(-5);
    flat[50] = 3;
    assert.deepEqual(Array.from(refineBeats([1.0, 0, 1.98], flat, { fps: FPS })).map((t) => Math.round(t * 1e9) / 1e9), [1.0, 0, 1.98]);
    assert.deepEqual(Array.from(refineBeats([0.5], new Float32Array(0), { fps: FPS })), [0.5]);
  });

  test('beatGridFromLogits: DBN, refinement and grid; the tempo is not frame-quantised', () => {
    const truth = [];
    for (let t = 0.4; t < 60; t += 1 / 3) truth.push(t);
    const { beat, down } = synthLogits(61 * FPS, truth, truth.filter((_, i) => i % 4 === 0), 9);
    const { dbn, flags, grid } = beatGridFromLogits({ beatL: beat, downL: down, duration: 61, user: null });
    assert.equal(grid.meter, 4);
    assert.ok(dbn.beats.every((t) => Math.abs(t * FPS - Math.round(t * FPS)) < 1e-9), 'the DBN reports frames');
    assert.ok(grid.beats.some((t) => Math.abs(t * FPS - Math.round(t * FPS)) > 0.05), 'the grid holds refined beats');
    assert.ok(beatFMeasure(grid.beats, truth) > 0.99);
    assert.ok(Math.abs(grid.tempo.songBpm - 180) < 0.1, `songBpm ${grid.tempo.songBpm}`);
    assert.ok(grid.tempo.localBpm.every((v) => Math.abs(v / 180 - 1) < 0.005), 'localBpm');
    assert.ok(Math.abs(songBpmOf(dbn.beats) - 180) < 0.2, 'songBpmOf of the frame-grid beats');
    assert.equal(flags.uncertain, false);
    assert.deepEqual(validateAnalysis({
      schema: 1, version: ANALYSIS_VERSION, songId: 'grid-test', durationS: 61,
      inputs: { stemsModelId: null, models: { beatthis: 'truth', linkseg: null, chordmini: null } },
      beats: grid.beats, beatInBar: grid.beatInBar, beatConf: grid.beatConf, meter: grid.meter, pickupBeats: grid.pickupBeats,
      bars: grid.bars, tempo: grid.tempo, gridFlags: { ...flags, user: grid.user },
      sections: [{ i: 0, startBar: 0, endBar: grid.bars.length, start: grid.bars[0].start, end: 61, label: 'unknown', group: 'A', name: 'Section A' }],
      sectionsSource: 'foote', stageB: 'pending', chords: null, key: null, jump: null, intensity: null,
    }), []);
  });
});
