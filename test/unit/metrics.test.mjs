// Bench metrics and ground truth (ARCHITECTURE.md §10.3, §12 B2): js/bench/metrics.js and js/bench/ground-truth.js
// on synthetic error series and synthetic signals with known answers. Instruments round (D35): the bench per part
// (js/bench/takes.js: refStemOf, takeText, partOfSession, the takes service's reference, refusals, meta and list
// row per instrument, the silver truth and onsets with the reference's follower profile; replay.js: the reference
// a replay reads; ground-truth.js: liveFeatures/liveOnsets with a profile; js/ui/bench-view.js: songCell, the
// Results table's song cell).
//
//   node --test test/unit/metrics.test.mjs

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  alignmentSeries, summarize, timeToRecover, tempoError, kappaFromGt, asynchrony,
  controllerHealth, falseRelocationsPerHour, scoreTake, LADDER_MS, BEAT_TOLERANCES,
} from '../../js/bench/metrics.js';
import {
  engineTimeline, fixedRateGt, syntheticGt, formEquivalence, mergeXSegments, silverGt, liveOnsets, liveFeatures,
} from '../../js/bench/ground-truth.js';
import { TimeMap } from '../../js/engine/timemap.js';
import {
  packControl, unpackControl, encodeJson, decodeJson, TAKE_TEXT, TakeError, takeText, refStemOf, createTakesService,
  scoreParts, takeDir, TAKE_FILES, partOfSession,
} from '../../js/bench/takes.js';
import { replayTake } from '../../js/bench/replay.js';
import { songCell } from '../../js/ui/bench-view.js';
import { TimemapTrimmer } from '../../js/follow/follow-service.js';
import { SAMPLE_RATE, FEATURE_VERSION } from '../../js/contracts/constants.js';
import { OP } from '../../js/contracts/messages.js';
import { STEMS_4, STEMS_6, instrumentStem } from '../../js/contracts/stems.js';
import { INSTRUMENTS, INSTRUMENT_LABELS, partMissing } from '../../js/contracts/instruments.js';
import { followConfigureArgs } from '../../js/audio/calibrate.js';
import { songPaths } from '../../js/storage/song-store.js';
import { computeReference, encodeRef } from '../../js/follow/reference.js';
import { FOLLOW_DEFAULTS, profileOfRef } from '../../js/follow/profile.js';
import { pickOnsets } from '../../js/follow/onsets.js';
import { bassPart, drumPart, partGrid } from '../fixtures/band-parts.mjs';

const close = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg ?? ''} |${a} − ${b}| > ${tol}`);

/** A FollowerUpdate with the fields the metrics read. */
function upd(i, { tCap, refSec, arrSec = refSec, state = 'TRACK', gateOpen = true, kappaMeas = null }) {
  return {
    frame: i, tCap, refFrame: Math.round(refSec * 50), refSec, arrSec, epoch: 0, remapSec: 0, state, lostCause: null,
    conf: 1, kappaMeas, levelDb: -20, gateOpen, runId: 1,
  };
}

/** Updates at 50 Hz over [0, T) whose position is truth(t) + err(t). */
function run(T, truth, err, extra = () => ({})) {
  const out = [];
  for (let i = 0; i < Math.round(T * 50); i++) {
    const t = i / 50;
    out.push(upd(i, { tCap: t, refSec: truth(t) + err(t), ...extra(t, i) }));
  }
  return out;
}

// =============================================================================================
describe('summarize (GF §9.3)', () => {
  test('known median, mean, p95, bias and percentages', () => {
    const s = summarize([0.01, -0.02, 0.03, 0.04]);
    close(s.median, 0.025, 1e-12, 'median of |e|');
    close(s.mean, 0.025, 1e-12, 'mean |e|');
    close(s.bias, 0.015, 1e-12, 'signed mean');
    close(s.p95, 0.04, 1e-12, 'p95 (nearest rank)');
    close(s.max, 0.04, 1e-12, 'max');
    assert.equal(s.n, 4);
    assert.equal(s.pct50, 100);
    assert.equal(s.pct100, 100);
    // An odd count: the middle value.
    close(summarize([-0.3, 0.1, 0.2]).median, 0.2, 1e-12, 'odd median');
    // 100 errors 1…100 ms: median 50.5 ms, p95 = the 96th value (96 ms).
    const e = Array.from({ length: 100 }, (_, i) => (i % 2 ? 1 : -1) * (i + 1) / 1000);
    const s2 = summarize(e);
    close(s2.median, 0.0505, 1e-12, 'median 1…100 ms');
    close(s2.p95, 0.096, 1e-12, 'p95 1…100 ms');
    close(s2.pct50, 50, 1e-9, '≤ 50 ms');
    close(s2.pct100, 100, 1e-9, '≤ 100 ms');
    close(s2.bias, 0.0005, 1e-12, 'bias');
  });

  test('ladder 50/100/500/1000/2000 ms and beat tolerances', () => {
    // Ten errors with known positions on the ladder (s): two in each rung and two beyond 2 s.
    const e = [0.02, -0.04, 0.07, 0.09, -0.3, 0.45, 0.8, -0.95, 1.5, 3];
    const s = summarize(e, 0.5);
    assert.deepEqual(Object.keys(s.ladder), LADDER_MS.map(String));
    assert.deepEqual(Object.values(s.ladder), [20, 40, 60, 80, 90]);
    assert.deepEqual(Object.keys(s.beatTol).sort(), BEAT_TOLERANCES.map(String).sort());
    // beat 0.5 s: tolerances 25 ms, 50 ms, 150 ms, 250 ms, 500 ms, 1 s.
    assert.deepEqual(BEAT_TOLERANCES.map((b) => s.beatTol[String(b)]), [10, 20, 40, 40, 60, 80]);
    close(s.pctBeat, 60, 1e-9, '≤ 1 beat');
    // A per-frame beat length: the 0.3 s error falls inside a 0.4 s beat, outside a 0.25 s one.
    const s3 = summarize([0.3, 0.3], [0.4, 0.25]);
    assert.equal(s3.pctBeat, 50);
  });

  test('AAE and MAE exclude |e| > 2 s; lostRate is the excluded share', () => {
    const e = [0.1, -0.2, 0.3, 0.4, 5, -9, 2.5, -0.05];
    const s = summarize(e);
    close(s.aae, (0.1 + 0.2 + 0.3 + 0.4 + 0.05) / 5, 1e-12, 'AAE over |e| ≤ 2 s');
    close(s.mae, 0.2, 1e-12, 'MAE (median) over |e| ≤ 2 s');
    close(s.lostRate, 3 / 8, 1e-12, 'lost rate');
    close(s.mean, (0.1 + 0.2 + 0.3 + 0.4 + 5 + 9 + 2.5 + 0.05) / 8, 1e-12, 'plain mean includes the lost frames');
    // Exactly 2 s is kept (Matchmaker: errors larger than 2 s are excluded).
    assert.equal(summarize([2, 2.0001]).lostRate, 0.5);
    // No errors: NaNs and n = 0, no throw.
    const z = summarize([]);
    assert.equal(z.n, 0);
    assert.ok(Number.isNaN(z.median) && Number.isNaN(z.aae) && Number.isNaN(z.lostRate));
  });
});

// =============================================================================================
/** The signed errors alone. @param {Parameters<typeof alignmentSeries>} args */
const alignmentErrors = (...args) => alignmentSeries(...args).errs;

describe('alignmentSeries', () => {
  test('gate-open, non-IDLE frames only; the last seconds excluded; NaN truth skipped', () => {
    const ups = run(10, (t) => t, () => 0.03, (t) => ({ gateOpen: !(t >= 2 && t < 3), state: t < 1 ? 'IDLE' : 'TRACK' }));
    const gt = Object.assign((/** @type {number} */ t) => (t < 9.5 ? t : NaN), { field: 'refSec' });
    const s = alignmentSeries(ups, gt, { excludeLastS: 4 });
    // tCap ∈ [1, 2) ∪ [3, 5.98]: last update at 9.98 → frames up to 5.98.
    assert.equal(s.n, 50 + 150);
    assert.ok(s.times[0] >= 1 && s.times[s.n - 1] <= 5.98 + 1e-9);
    for (const e of s.errs) close(e, 0.03, 1e-12, 'constant error');
    // activeOnly false keeps the gated frames.
    assert.equal(alignmentErrors(ups, gt, { activeOnly: false, excludeLastS: 4 }).length, 250);
    // The default field: arrSec for a truth without one.
    const a = alignmentSeries([upd(0, { tCap: 1, refSec: 5, arrSec: 7 })], (t) => t + 6);
    assert.equal(a.field, 'arrSec');
    close(a.errs[0], 0, 1e-12, 'arrSec − g');
  });

  test('an error of exactly one repeated section’s length counts as 0 with `equivalent`', () => {
    // A form: intro 4 bars (A), verse 8 (B), chorus 8 (C), verse 8 (B), chorus 8 (C); 2 s bars.
    const bars = Array.from({ length: 36 }, (_, i) => ({ start: 2 * i, end: 2 * i + 2 }));
    const sections = [
      { startBar: 0, endBar: 4, group: 'A' }, { startBar: 4, endBar: 12, group: 'B' }, { startBar: 12, endBar: 20, group: 'C' },
      { startBar: 20, endBar: 28, group: 'B' }, { startBar: 28, endBar: 36, group: 'C' },
    ];
    const eq = formEquivalence(sections, { bars });
    // The follower is in verse 2 while the truth is in verse 1: exactly one verse + chorus (16 bars = 32 s) ahead.
    const ups = run(10, (t) => 8 + t, () => 32);
    const gt = Object.assign((/** @type {number} */ t) => 8 + t, { field: 'refSec' });
    const plain = alignmentErrors(ups, gt);
    for (const e of plain) close(e, 32, 1e-9, 'plain error');
    const eqErrs = alignmentErrors(ups, gt, { equivalent: eq });
    assert.equal(eqErrs.length, plain.length);
    for (const e of eqErrs) close(e, 0, 1e-9, 'equivalence-aware error');
    assert.equal(summarize(eqErrs).median, 0);
    // Also through the truth's own `equivalent` (as syntheticGt attaches it).
    const sg = syntheticGt([{ t0: 0, t1: 100, x0: 8, rate: 1 }], { equivalence: eq });
    for (const e of alignmentErrors(ups, sg)) close(e, 0, 1e-9, 'syntheticGt equivalence');
    // 31.5 s off (not a section length) stays an error of 0.5 s (to the nearest equivalent position).
    const off = alignmentErrors(run(4, (t) => 8 + t, () => 31.5), gt, { equivalent: eq });
    for (const e of off) close(Math.abs(e), 0.5, 1e-9, 'non-equivalent offset');
    // A position in a group that occurs once (the intro) has no equivalent.
    assert.deepEqual(eq(3), [3]);
    // periods: verse bars r ≡ r ± 4.
    const eq4 = formEquivalence(sections, { bars, periods: { B: 4 } });
    const c = eq4(9).sort((p, q) => p - q);
    assert.deepEqual(c, [9, 17, 41, 49]);
  });
});

// =============================================================================================
describe('timeToRecover (GF §9.3)', () => {
  test('recovery to 1 beat and to 100 ms after a jump; landing error at the first downbeat', () => {
    // A jump at t = 10 s: the error is 3 s until 12 s, then 0.3 s until 14 s, then 0.05 s.
    const times = [];
    const errs = [];
    for (let i = 0; i < 1500; i++) {
      const t = i / 50;
      times.push(t);
      errs.push(t < 10 ? 0.01 : t < 12 ? 3 : t < 14 ? 0.3 : 0.05);
    }
    const r = timeToRecover(errs, times, [{ t: 10, tDownbeat: 11 }], 0.5);
    close(r.events[0].recoverS, 2, 1e-9, '≤ 1 beat from 12 s');
    close(r.events[0].recover100S, 4, 1e-9, '≤ 100 ms from 14 s');
    assert.equal(r.events[0].landingErr, 3);
    close(r.medianRecoverS, 2, 1e-9, 'median');
    close(r.maxRecoverS, 2, 1e-9, 'max');
    // A short excursion inside the hold window restarts it: a 1 s spike at 15–16 s moves the 100 ms recovery to 16 s.
    const errs2 = errs.map((e, i) => (times[i] >= 15 && times[i] < 16 ? 0.4 : e));
    const r2 = timeToRecover(errs2, times, [10], 0.5);
    close(r2.events[0].recoverS, 2, 1e-9, 'the spike stays within a beat');
    close(r2.events[0].recover100S, 6, 1e-9, '≤ 100 ms only from 16 s');
    // Never recovered: Infinity; and a recovery the series cannot confirm for 2 s does not count.
    const r3 = timeToRecover(errs.map((e, i) => (times[i] >= 10 ? 3 : e)), times, [10], 0.5);
    assert.equal(r3.events[0].recoverS, Infinity);
    const r4 = timeToRecover(errs.map((e, i) => (times[i] >= 10 && times[i] < 29 ? 3 : e)), times, [10], 0.5);
    assert.equal(r4.events[0].recoverS, Infinity, 'only 1 s of good frames before the end');
    // Two events: median and max over both.
    const r5 = timeToRecover(errs, times, [10, 13], 0.5);
    close(r5.events[1].recoverS, 0.02, 1e-9, 'second event already within a beat: its first frame');
    close(r5.medianRecoverS, 1.01, 1e-9, 'median of 2 s and 0.02 s');
  });

  test('false relocations per hour', () => {
    assert.equal(falseRelocationsPerHour(2, 1800), 4);
    assert.ok(Number.isNaN(falseRelocationsPerHour(1, 0)));
  });
});

// =============================================================================================
describe('tempoError (GF §9.3)', () => {
  const kGt = (/** @type {number} */ t) => 1 + 0.05 * Math.sin((2 * Math.PI * t) / 20);
  const series = (/** @type {(t: number) => number} */ f, T = 120) => {
    const t = [];
    const k = [];
    for (let s = 0; s <= T; s += 0.02) { t.push(s); k.push(f(s)); }
    return { t, k };
  };

  test('the lag of a shifted curve', () => {
    for (const lag of [1.5, -2, 0]) {
      const r = tempoError(series((t) => kGt(t - lag)), kGt, { from: 10, to: 110 });
      close(/** @type {number} */ (r.lagS), lag, 1e-9, `lag ${lag}`);
    }
    // Median |κ̂/κ − 1| of a 1.5 s lag on a ±5 % sine with a 20 s period: |0.05·(sin(ωt − ωL) − sin ωt)| / κ.
    const r = tempoError(series((t) => kGt(t - 1.5)), kGt, { from: 10, to: 110 });
    assert.ok(r.medianPct > 1 && r.medianPct < 2.5, `median ${r.medianPct} %`);
    assert.ok(r.rmsPct >= r.medianPct * 0.8);
  });

  test('settling time after a tempo step, median and RMS of a constant offset', () => {
    // κ_gt steps 1 → 1.15 at 30 s; κ̂ follows with a first-order lag of τ = 4 s.
    const gt = (/** @type {number} */ t) => (t < 30 ? 1 : 1.15);
    const hat = (/** @type {number} */ t) => (t < 30 ? 1 : 1.15 - 0.15 * Math.exp(-(t - 30) / 4));
    const r = tempoError(series(hat, 80), gt, { dt: 0.05 });
    assert.equal(r.settling.length, 1);
    close(r.settling[0].t, 29.5, 0.06, 'the step was detected at 30 s (window start)');
    // |κ̂/1.15 − 1| ≤ 2 % ⇔ 0.15·e^(−u/4) ≤ 0.023 ⇔ u ≥ 4·ln(0.15/0.023) = 7.50 s after the step.
    close(r.settling[0].t + r.settling[0].settleS, 30 + 4 * Math.log(0.15 / 0.023), 0.06, 'settled');
    // Explicit steps; a constant 3 % offset: median and RMS 3 %, lag undefined (κ_gt has no variance).
    const c = tempoError(series(() => 1.03, 60), () => 1, { steps: [] });
    close(c.medianPct, 3, 1e-6, 'median 3 %');
    close(c.rmsPct, 3, 1e-6, 'RMS 3 %');
    assert.equal(c.lagS, null);
    // Null samples (κ_meas undefined) are skipped.
    const nulls = { t: [0, 1, 2, 3], k: [null, 1.02, null, 1.02] };
    close(tempoError(nulls, () => 1, { steps: [] }).medianPct, 2, 1e-9, 'nulls skipped');
  });

  test('kappaFromGt: the slope of the truth over a centred window', () => {
    const g = (/** @type {number} */ t) => 0.9 * t + 4;
    const k = kappaFromGt(g, [5, 6, 7]);
    for (const v of k.k) close(/** @type {number} */ (v), 0.9, 1e-12, 'slope');
  });
});

// =============================================================================================
describe('ground truth', () => {
  test('engineTimeline and fixedRateGt from XSegments and from TimeSegments agree', () => {
    // A run: silent count-in until 2 s, then x from 8 s at rate 0.9; a seek-free run, so a = x.
    const tm = new TimeMap();
    const segs = [
      { output: 1, input: 8, rate: 0.9, active: false, a0: 8, kind: 'silent', runId: 1 },
      { output: 3, input: 8, rate: 0.9, active: true, a0: 8, kind: 'song', runId: 1 },
      { output: 20, input: 23.3, rate: 0.9, active: false, a0: 23.3, kind: 'silent', runId: 1 },
    ];
    for (const s of segs) tm.put(s);
    const xsegs = tm.toXSegments(0, 30);
    const g1 = fixedRateGt({ xsegs }, 0.06);
    const g2 = fixedRateGt({ segments: segs }, 0.06);
    for (const t of [3.06, 5, 10.123, 19.9]) {
      close(g1(t), 8 + 0.9 * (t - 0.06 - 3), 1e-9, `xsegs ${t}`);
      close(g2(t), g1(t), 1e-9, `segments ${t}`);
    }
    assert.ok(Number.isNaN(g1(2.5)), 'silent (count-in): no truth');
    assert.ok(Number.isNaN(g1(25)), 'stopped: no truth');
    assert.ok(Number.isNaN(g1(0.5)), 'before the log');
    assert.equal(g1.field, 'arrSec');
    const tl = engineTimeline({ xsegs });
    close(tl.tForA(9.8), 3 + 1.8 / 0.9, 1e-9, 'tForA');
  });

  test('mergeXSegments replaces from the newer list’s first t0 (follower semantics)', () => {
    const acc = [];
    mergeXSegments(acc, [{ t0: 0, t1: 10, x0: 0, a0: 0, rate: 1, active: true }, { t0: 10, t1: Infinity, x0: 10, a0: 10, rate: 1, active: true }]);
    mergeXSegments(acc, [{ t0: 5, t1: Infinity, x0: 5, a0: 5, rate: 1.1, active: true }]);
    assert.equal(acc.length, 2);
    assert.equal(acc[0].t1, 5);
    assert.equal(acc[1].rate, 1.1);
    const tl = engineTimeline({ xsegs: acc });
    close(tl.xAt(7), 5 + 2.2, 1e-12, 'the newer rate');
  });

  test('syntheticGt with a jump and a delay', () => {
    // 0–20 s at rate 1 from x 0; a jump back to x 8 at 20 s; then rate 1.05.
    const g = syntheticGt([{ t0: 0, t1: 20, x0: 0, rate: 1 }, { t0: 20, t1: 60, x0: 8, rate: 1.05 }], { delayS: 0.06 });
    close(g(10.06), 10, 1e-12, 'before the jump');
    close(g(30.06), 8 + 10.5, 1e-12, 'after the jump');
    assert.ok(Number.isNaN(g(0.03)), 'before the warp starts at the capture');
    assert.ok(Number.isNaN(g(70)), 'after the warp');
  });

  test('silverGt recovers a known warp (banded DTW with backtracking)', () => {
    // Reference: 900 frames of slowly varying, distinctive 6-dim features; live: the reference from frame 300 at
    // a constant tempo ratio of 1.1 for 400 frames, with noise.
    const D = 6;
    const nRef = 900;
    const ref = new Float32Array(nRef * D);
    let seed = 1;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32);
    for (let j = 0; j < nRef; j++) {
      for (let k = 0; k < D; k++) ref[j * D + k] = Math.sin(j / (7 + 3 * k)) + 0.6 * Math.sin((j * (k + 1)) / 23) + 0.4 * rnd();
    }
    const nLive = 400;
    const live = new Float32Array(nLive * D);
    for (let i = 0; i < nLive; i++) {
      const u = 300 + 1.1 * i;
      const j0 = Math.floor(u);
      const f = u - j0;
      for (let k = 0; k < D; k++) live[i * D + k] = (1 - f) * ref[j0 * D + k] + f * ref[(j0 + 1) * D + k] + 0.05 * (rnd() - 0.5);
    }
    const g = silverGt(live, ref, { D, band: 30, decim: 5, firstIdx: 1000, hop: 882, sr: 44100 });
    let worst = 0;
    for (let i = 20; i < nLive - 20; i++) {
      const t = (1000 + i) / 50;
      const want = ((300 + 1.1 * i) * 882) / 44100;
      worst = Math.max(worst, Math.abs(g(t) - want));
    }
    assert.ok(worst <= 0.06, `worst silver error ${worst} s (≤ 3 frames)`);
    assert.ok(Number.isNaN(g(999 / 50)), 'before the take');
    assert.equal(g.field, 'refSec');
  });

  test('liveOnsets finds the clicks of a click track within one frame', () => {
    const sr = 44100;
    const n = sr * 6;
    const x = new Float32Array(n);
    let s = 7;
    const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32 - 0.5);
    const clicks = [];
    for (let c = 0.5; c < 5.5; c += 0.4) {
      clicks.push(c);
      const at = Math.round(c * sr);
      for (let k = 0; k < 1500; k++) x[at + k] += 0.6 * Math.exp(-k / 300) * Math.sin((2 * Math.PI * 1500 * k) / sr) + 0.2 * rnd() * Math.exp(-k / 200);
    }
    for (let k = 0; k < n; k++) x[k] += 1e-4 * rnd();
    const on = liveOnsets(x, sr);
    let found = 0;
    for (const c of clicks) if (on.some((t) => Math.abs(t - c) <= 0.03)) found++;
    assert.ok(found >= clicks.length - 1, `${found} of ${clicks.length} clicks found (${on.map((t) => t.toFixed(3)).join(', ')})`);
    assert.ok(on.length <= clicks.length + 1, `${on.length} onsets for ${clicks.length} clicks`);
    // With a context-frame offset the times shift by frame0/sr.
    const on2 = liveOnsets(x, sr, { frame0: 882 * 100 });
    close(on2[0] - on[0], 2, 1e-9, 'frame0 offset');
    const f = liveFeatures(x, { sr });
    assert.equal(f.D, 89);
    assert.equal(f.firstIdx, 0);
  });
});

// =============================================================================================
describe('asynchrony, controller health, scoreTake', () => {
  test('closed-loop asynchrony A = tCap − t_emit(g(tCap)) − RT', () => {
    // The engine emits a = x from 0 at rate 1 starting at t = 1; the player's true position at capture time t is
    // a(t − RT − 0.02): every onset 20 ms late.
    const xsegs = [{ t0: 1, t1: 100, x0: 0, a0: 0, rate: 1, active: true }];
    const rt = 0.06;
    const gt = (/** @type {number} */ t) => t - rt - 0.02 - 1;
    const r = asynchrony([5, 6, 7.5], { xsegs }, rt, { gt });
    assert.equal(r.n, 3);
    for (const v of r.values) close(v, 0.02, 1e-12, 'A');
    close(r.medianAbs, 0.02, 1e-12, 'median |A|');
    assert.equal(r.pct30, 100);
    assert.equal(r.pct50, 100);
  });

  test('controller health: rate jitter, seeks per minute, κ̂ drift, time with c = 0', () => {
    const log = [];
    for (let i = 0; i <= 2400; i++) {
      const t = i * 0.025;
      log.push({ t, rate: 1 + (Math.floor(t / 0.1) % 2 ? 0.001 : 0), kappaHat: 1 + 0.0005 * t, seek: i === 400 || i === 800 ? { deltaS: 0.1 } : null, c: t < 5 ? 0 : 0.8 });
    }
    const h = controllerHealth(log);
    close(h.durationS, 60, 1e-9, 'duration');
    assert.equal(h.seeks, 2);
    close(h.seeksPerMin, 2, 1e-9, 'seeks per minute');
    close(h.rateJitter, 0.001, 1e-4, 'alternating ±0.001 steps → std ≈ 0.001');
    close(h.timeC0S, 5, 0.03, 'time with c = 0');
    close(h.kappaDriftPct, (100 * 0.03) / 1, 1e-6, 'κ̂ drift over the whole minute');
    assert.equal(h.kappaDriftWindowS, 60);
  });

  test('scoreTake on a fixed-rate take scores the follower against a_engine(tCap − RT)', () => {
    const rt = 0.06;
    const xsegs = [{ t0: 0, t1: 3, x0: 8, a0: 8, rate: 1, active: false }, { t0: 3, t1: 40, x0: 8, a0: 8, rate: 1, active: true }];
    // The follower reports the truth plus 25 ms, from the run's start.
    const updates = run(40, (t) => 8 + (t - rt - 3), () => 0.025, (t) => ({ state: t < 3 + rt ? 'IDLE' : 'TRACK', kappaMeas: t > 8 ? 1.01 : null }));
    const s = /** @type {any} */ (scoreTake(
      { meta: { takeId: 'x', mode: 'fixed', frames: 40 * 44100, sampleRate: 44100, calibration: null }, engine: { xsegs, edges: [] }, updates, relocations: 0 },
      { gt: fixedRateGt({ xsegs }, rt), gtSource: 'fixed', rtS: rt },
    ));
    close(s.alignment.median, 0.025, 1e-9, 'median error');
    assert.equal(s.alignment.pct50, 100);
    assert.ok(s.frames > 1800, `${s.frames} frames`);
    close(s.tempo.medianPct, 1, 1e-6, 'κ_meas 1.01 against rate 1');
    assert.equal(s.falseRelocationsPerHour, 0);
    assert.equal(s.recover, null);
    assert.equal(s.gtSource, 'fixed');
  });
});

// =============================================================================================
describe('take control log packing (js/bench/takes.js)', () => {
  test('follow-mode time maps pack more than 20× and unpack to exactly the logged messages', () => {
    // An engine that changes rate on most 25 ms ticks and publishes its time map from now − 5 s on, as in follow mode;
    // a pause and a new run in the middle.
    const tm = new TimeMap();
    let seed = 3;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32);
    const control = [{ frame: 0, op: 'configure', args: { rtFrames: 0 } }];
    let runId = 1;
    let x = 0;
    let rate = 1;
    let tPrev = 0.5;
    control.push({ frame: 25, op: 'start', args: { runId, x0: 0, a0: 0, tStart: 0.5 } });
    tm.put({ output: 0.5, input: 0, rate: 1, active: true, a0: 0, kind: 'song', runId });
    for (let k = 1; k < 2400; k++) {
      const t = 0.5 + k * 0.025;
      if (k === 1200) {
        runId = 2;
        tm.put({ output: t, input: x, rate, active: false, a0: x, kind: 'silent', runId: 1 });
        control.push({ frame: Math.round(t * 50), op: 'stop', args: {} });
        x = 10;
        control.push({ frame: Math.round(t * 50) + 1, op: 'start', args: { runId, x0: x, a0: x, tStart: t + 0.2 } });
        tm.put({ output: t + 0.2, input: x, rate, active: true, a0: x, kind: 'song', runId });
        tPrev = t + 0.2;
        continue;
      }
      if (t <= tPrev) continue;
      x += rate * (t - tPrev);
      tPrev = t;
      if (rnd() < 0.8) rate = 1 + 0.05 * (rnd() - 0.5);
      tm.put({ output: t + 0.2, input: x + rate * 0.2, rate, active: true, a0: x + rate * 0.2, kind: 'song', runId });
      control.push({ frame: Math.round(t * 50), op: 'timemap', args: { runId, segs: tm.toXSegments(t - 5, Infinity, { runId }) } });
      if (rnd() < 0.3) control.push({ frame: Math.round(t * 50), op: 'tempo', args: { kappaHat: rate } });
    }
    const p = packControl(control);
    assert.equal(p.control.length, control.length, 'one entry per original entry');
    const text = encodeJson(p.control);
    const back = unpackControl(decodeJson(text));
    assert.equal(encodeJson(back), encodeJson(control), 'unpack(pack(log)) through JSON = log');
    const before = encodeJson(control).length;
    assert.ok(text.length < before / 20, `packed ${before} → ${text.length} bytes`);
    assert.ok(p.referenced > 20 * p.literal, `${p.referenced} referenced, ${p.literal} literal pieces`);
    // The JSON helpers keep ±Infinity and NaN.
    assert.deepEqual(decodeJson(encodeJson({ a: Infinity, b: -Infinity, c: NaN, d: 1.5 })), { a: Infinity, b: -Infinity, c: NaN, d: 1.5 });
  });

  test('runs are packed separately; an unpacked log passes through; a bad reference throws', () => {
    const s1 = [{ t0: 0, t1: 5, x0: 0, a0: 0, rate: 1, active: true }, { t0: 5, t1: Infinity, x0: 5, a0: 5, rate: 1, active: true }];
    const s2 = [{ t0: 5, t1: Infinity, x0: 5, a0: 5, rate: 1, active: true }];
    const control = [
      { frame: 1, op: 'timemap', args: { runId: 4, segs: s1 } },
      { frame: 2, op: 'timemap', args: { runId: 5, segs: s2 } },
      { frame: 3, op: 'timemap', args: { runId: 4, segs: s2 } },
      { frame: 4, op: 'edge', args: { edge: { id: 'e' } } },
    ];
    const p = packControl(control);
    assert.deepEqual(p.control[1].args.packed, s2, 'run 5 has no previous message: literal');
    assert.deepEqual(p.control[2].args.packed, [{ r: 1, n: 1 }], 'run 4 refers to its own previous message');
    assert.deepEqual(unpackControl(p.control), control);
    assert.deepEqual(unpackControl(control), control);
    assert.throws(() => unpackControl([{ frame: 1, op: 'timemap', args: { runId: 1, packed: [{ r: 0, n: 2 }] } }]), RangeError);
  });
});

// =============================================================================================
describe('time-map trimming (fix round 4, T4: the follower worker\'s control log)', () => {
  // The follower's merge (Follower#applyTimemap, restated): replace every piece from the message's first t0 on and
  // truncate the one that straddles it.
  const applyTimemap = (held, segs) => {
    if (!segs.length) return held;
    const t0 = segs[0].t0;
    const keep = [];
    for (const s of held) {
      if (s.t0 >= t0) continue;
      keep.push(s.t1 > t0 ? { ...s, t1: t0 } : s);
    }
    return keep.concat(segs);
  };
  // Follower#xEngine (restated) and the matching arrangement position.
  const at = (segs, t) => {
    if (!segs.length || t < segs[0].t0) return null;
    for (let k = segs.length - 1; k >= 0; k--) {
      const g = segs[k];
      if (t >= g.t0 && (t < g.t1 || k === segs.length - 1)) return { x: g.active ? g.x0 + g.rate * (t - g.t0) : g.x0, a: g.a0 + (g.active ? g.rate * (t - g.t0) : 0) };
      if (t >= g.t1) return null;
    }
    return null;
  };

  /**
   * An engine in follow mode: a rate change on most 25 ms ticks (scheduled 0.2 s ahead), a seek-like song jump at
   * 50 s, a pause and a new run at 100 s, and a time map published from now − 5 s on after every tick (§7.4).
   */
  function engineStream(seconds) {
    const tm = new TimeMap();
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32);
    /** @type {{t: number, runId: number, segs: any[]}[]} */
    const msgs = [];
    let runId = 1;
    let x = 0;
    let aOff = 0; // a − x: the song jump at 50 s moves x, not a
    let rate = 1;
    let tPrev = 0.5;
    tm.put({ output: 0.5, input: 0, rate: 1, active: true, a0: 0, kind: 'song', runId });
    for (let k = 1; k < seconds * 40; k++) {
      const t = 0.5 + k * 0.025;
      if (k === 4000) { // a pause and a new run (100 s)
        tm.put({ output: t, input: x, rate, active: false, a0: x + aOff, kind: 'silent', runId });
        msgs.push({ t, runId, segs: tm.toXSegments(t - 5, Infinity, { runId }) });
        runId = 2;
        x = 20;
        aOff = 0;
        tm.put({ output: t + 0.2, input: x, rate, active: true, a0: x, kind: 'song', runId });
        tPrev = t + 0.2;
        continue;
      }
      if (t <= tPrev) continue;
      x += rate * (t - tPrev);
      tPrev = t;
      if (rnd() < 0.8) rate = 1 + 0.05 * (rnd() - 0.5);
      // A seek-like jump of the song position at 50 s (the arrangement position stays continuous).
      if (k === 2000) { x += 1.5; aOff -= 1.5; }
      tm.put({ output: t + 0.2, input: x + rate * 0.2, rate, active: true, a0: x + aOff + rate * 0.2, kind: 'song', runId });
      msgs.push({ t, runId, segs: tm.toXSegments(t - 5, Infinity, { runId }) });
    }
    return msgs;
  }

  test('the follower holds the same x(t) and a(t) from trimmed messages; unchanged maps send nothing; ≤ 5 MB per minute', () => {
    const seconds = 180;
    const msgs = engineStream(seconds);
    const tr = new TimemapTrimmer();
    let full = [];
    let trimmed = [];
    let fullRun = null;
    let trimRun = null;
    let fullBytes = 0;
    let trimBytes = 0;
    let skipped = 0;
    let worst = 0;
    let checks = 0;
    for (const [i, m] of msgs.entries()) {
      // fol/start clears the follower's map; the forwarder resets its trimmer then.
      if (m.runId !== fullRun) { full = []; fullRun = m.runId; }
      if (m.runId !== trimRun) { trimmed = []; trimRun = m.runId; tr.reset(); }
      full = applyTimemap(full, m.segs);
      fullBytes += encodeJson({ frame: i, op: 'timemap', args: { runId: m.runId, segs: m.segs } }).length;
      const out = tr.trim(m.runId, m.segs);
      if (out) {
        trimmed = applyTimemap(trimmed, out);
        trimBytes += encodeJson({ frame: i, op: 'timemap', args: { runId: m.runId, segs: out } }).length;
      } else skipped++;
      // Every 20th message: the two maps agree on x(t) and a(t) from 6 s before the message to 1 s after it.
      if (i % 20 === 0) {
        for (let t = m.t - 6; t <= m.t + 1; t += 0.0071) {
          const p = at(full, t);
          const q = at(trimmed, t);
          assert.equal(p === null, q === null, `coverage differs at t ${t} (message ${i})`);
          if (p && q) worst = Math.max(worst, Math.abs(p.x - q.x), Math.abs(p.a - q.a));
          checks++;
        }
      }
    }
    assert.ok(worst <= 1e-9, `x/a differ by ${worst} s`);
    // The trimmer's own view is the follower's map, piece for piece, from the last message's start on (it drops the
    // pieces before, so it stays a few seconds long).
    const lastT0 = msgs[msgs.length - 1].segs[0].t0;
    const tail = trimmed.filter((v) => v.t1 > lastT0);
    assert.deepEqual(tr.view.map((v) => [v.t0, v.t1, v.x0, v.a0, v.rate, v.active]), tail.map((v) => [v.t0, v.t1, v.x0, v.a0, v.rate, v.active]));
    assert.ok(tr.view.length < 400, `the trimmer's view holds ${tr.view.length} pieces`);
    const perMinFull = fullBytes / (seconds / 60);
    const perMinTrim = trimBytes / (seconds / 60);
    assert.ok(perMinFull > 20e6, `the untrimmed stream is only ${(perMinFull / 1e6).toFixed(1)} MB per minute`);
    assert.ok(perMinTrim <= 5e6, `trimmed ${(perMinTrim / 1e6).toFixed(2)} MB per minute`);
    assert.ok(perMinTrim * 20 < perMinFull, `trimmed ${perMinTrim} vs full ${perMinFull} bytes per minute`);
    // A repeated identical message sends nothing; a message after a reset goes whole.
    const last = msgs[msgs.length - 1];
    assert.equal(tr.trim(last.runId, last.segs), null);
    tr.reset();
    assert.equal(tr.trim(last.runId, last.segs)?.length, last.segs.length);
    process.stdout.write(`trim summary ${JSON.stringify({ messages: msgs.length, skipped, checks, worstS: worst, fullMBPerMin: +(perMinFull / 1e6).toFixed(2), trimmedMBPerMin: +(perMinTrim / 1e6).toFixed(3), piecesOffered: tr.offered, piecesSent: tr.sent })}\n`);
  });

  test('a changed piece in the past or the future is sent from that piece on', () => {
    const tr = new TimemapTrimmer();
    const P = (t0, t1, x0, rate = 1, active = true) => ({ t0, t1, x0, a0: x0, rate, active });
    const m1 = [P(0, 1, 0), P(1, 2, 1, 1.02), P(2, Infinity, 2.02, 0.98)];
    assert.deepEqual(tr.trim(1, m1), m1);
    // Clipped at a later start (as the engine's now − 5 s window moves): nothing new.
    assert.equal(tr.trim(1, [P(0.5, 1, 0.5), P(1, 2, 1, 1.02), P(2, Infinity, 2.02, 0.98)]), null);
    // The future changed from 2.5 s: only the truncated piece and the new one go.
    const m3 = [P(0.6, 1, 0.6), P(1, 2, 1, 1.02), P(2, 2.5, 2.02, 0.98), P(2.5, Infinity, 2.51, 1.01)];
    assert.deepEqual(tr.trim(1, m3), m3.slice(2));
    // A past piece rewritten (x moved): sent from there on.
    const m4 = [P(0.7, 1, 0.7), P(1, 2, 1.1, 1.02), P(2, 2.5, 2.12, 0.98), P(2.5, Infinity, 2.61, 1.01)];
    assert.deepEqual(tr.trim(1, m4), m4.slice(1));
    // Another run starts over.
    assert.deepEqual(tr.trim(2, m4), m4);
    assert.equal(tr.trim(2, []), null);
  });

  test('a map that ends earlier than the one the follower holds (planned pieces dropped) still removes them', () => {
    const tr = new TimemapTrimmer();
    const P = (t0, t1, x0, rate = 1, active = true) => ({ t0, t1, x0, a0: x0, rate, active });
    const m1 = [P(0, 1, 0), P(1, 2, 1, 1.02), P(2, 3, 2.02, 0.98), P(3, Infinity, 3, 1)];
    let held = applyTimemap([], tr.trim(1, m1));
    // The engine no longer plans the piece from 3 s on: its map now ends with the piece [2, 3), unchanged otherwise.
    const m2 = [P(0.5, 1, 0.5), P(1, 2, 1, 1.02), P(2, 3, 2.02, 0.98)];
    const out = tr.trim(1, m2);
    assert.deepEqual(out, m2.slice(2), 'the last piece goes, so the follower drops the later ones');
    held = applyTimemap(held, out);
    const want = applyTimemap(applyTimemap([], m1), m2);
    for (let t = 0.5; t < 5; t += 0.05) {
      const p = at(held, t);
      const q = at(want, t);
      assert.ok(p && q && Math.abs(p.x - q.x) <= 1e-12 && Math.abs(p.a - q.a) <= 1e-12, `t ${t}: ${JSON.stringify(p)} vs ${JSON.stringify(q)}`);
    }
    // The same map again changes nothing.
    assert.equal(tr.trim(1, m2), null);
  });
});

// =============================================================================================
describe('the bench per instrument (instruments round, D35)', () => {
  /** TAKE_TEXT as it was before this round (c4a06f3), literally. */
  const OLD_TAKE_TEXT = {
    busy: 'A take is already recording.',
    'no-song': 'Choose a song first.',
    'no-session': 'Playback is not available in this version of Session Musician.',
    'no-reference': 'This song’s guitar reference is not ready yet. Open the song and wait until it has finished preparing.',
    'no-input': 'Allow audio input first: a take records your instrument.',
    'no-calibration': 'Measure the latency first: a take needs the round trip of this input and output.',
    'follow-on': 'Switch Follow mode off for a fixed-rate take, or choose the Follow mode take.',
    'follow-off': 'Follow mode could not start, so this take cannot follow you.',
    'no-follow': 'Follow mode is not available in this version of Session Musician.',
    'not-recording': 'No take is recording.',
  };

  test('refStemOf: a take meta without refStem (every take before this round) gives its model’s legacy stem', () => {
    assert.equal(refStemOf({ refModelId: 'htdemucs6s' }), 'guitar');
    assert.equal(refStemOf({ refModelId: 'htdemucs6s_full' }), 'guitar');
    assert.equal(refStemOf({ refModelId: 'scnet4' }), 'other');
    assert.equal(refStemOf({ refModelId: 'htdemucs6s', refStem: 'bass' }), 'bass');
    assert.equal(refStemOf({ refModelId: 'scnet4', refStem: 'drums' }), 'drums');
    assert.throws(() => refStemOf({ refModelId: 'bogus' }), TypeError, 'no guess for a model without stems');
    // An old take's reference path is the pre-round file name; a bass take's names its stem.
    const id = 'ef'.repeat(32);
    const old = songPaths(id).followerRef(SAMPLE_RATE, 'htdemucs6s', refStemOf({ refModelId: 'htdemucs6s' }));
    assert.deepEqual(old, songPaths(id).followerRef(SAMPLE_RATE, 'htdemucs6s'));
    assert.equal(old.at(-1), 'follower-44100-f2-htdemucs6s.bin');
    assert.equal(songPaths(id).followerRef(SAMPLE_RATE, 'scnet4', refStemOf({ refModelId: 'scnet4' })).at(-1), 'follower-44100-f2-scnet4.bin');
    assert.equal(songPaths(id).followerRef(SAMPLE_RATE, 'htdemucs6s', refStemOf({ refModelId: 'htdemucs6s', refStem: 'bass' })).at(-1), 'follower-44100-f2-htdemucs6s-bass.bin');
  });

  test('takeText: the guitar texts are unchanged; the reference and the empty-stem texts name the part', () => {
    // Every text from before this round, byte for byte and in the same order, also through takeText.
    assert.deepEqual(Object.keys(TAKE_TEXT).slice(0, Object.keys(OLD_TAKE_TEXT).length), Object.keys(OLD_TAKE_TEXT));
    for (const [k, v] of Object.entries(OLD_TAKE_TEXT)) {
      assert.equal(TAKE_TEXT[k], v, k);
      assert.equal(takeText(k, 'guitar'), v, k);
      assert.equal(takeText(k), v, `${k} (default instrument)`);
      assert.equal(new TakeError(k).message, v, `${k} (TakeError)`);
    }
    assert.equal(takeText('no-reference', 'vocals'), 'This song’s vocal reference is not ready yet. Open the song and wait until it has finished preparing.');
    assert.equal(takeText('no-reference', 'bass'), 'This song’s bass reference is not ready yet. Open the song and wait until it has finished preparing.');
    assert.equal(takeText('no-reference', 'drums'), 'This song’s drum reference is not ready yet. Open the song and wait until it has finished preparing.');
    assert.equal(takeText('no-reference', 'keys'), 'This song’s keys reference is not ready yet. Open the song and wait until it has finished preparing.');
    assert.equal(takeText('no-reference', 'piano'), takeText('no-reference', 'keys'), 'piano is keys');
    assert.equal(takeText('no-reference', 'banjo'), OLD_TAKE_TEXT['no-reference'], 'anything else is guitar');
    assert.equal(takeText('part-missing', 'keys'), TAKE_TEXT['part-missing']);
    assert.match(TAKE_TEXT['part-missing'], /^This song’s separated Keys stem holds almost none of your part/);
    assert.match(takeText('part-missing', 'bass'), /^This song’s separated Bass stem /);
    assert.equal(new TakeError('part-missing').message, TAKE_TEXT['part-missing']);
    assert.equal(takeText('busy', 'drums'), OLD_TAKE_TEXT.busy, 'other codes do not depend on the part');
    assert.equal(takeText('nope', 'bass'), null);
  });

  test('songCell: the Results song cell names the part for every take but a guitar one, whose cell is as before', () => {
    /** The song cell before this round (c4a06f3), literally. */
    const oldCell = (t) => t.title || (t.songId ?? '').slice(0, 12);
    const id = 'ab'.repeat(32);
    // A guitar row and a row without an instrument read exactly as before, with or without a title.
    for (const base of [{ title: 'basic', songId: id }, { title: '', songId: id }, { title: null, songId: null }]) {
      for (const row of [base, { ...base, instrument: 'guitar' }, { ...base, instrument: null }]) {
        assert.equal(songCell(row), oldCell(row), JSON.stringify(row));
      }
    }
    assert.equal(songCell({ title: 'basic', songId: id, instrument: 'guitar' }), 'basic');
    assert.equal(songCell({ title: 'basic', songId: id }), 'basic');
    // Every other part is named after the song, by its label. The row holds the id (as every other `instrument`
    // does), so which takes are named does not depend on how a label is spelled.
    assert.equal(songCell({ title: 'basic', songId: id, instrument: 'bass' }), 'basic (Bass)');
    assert.equal(songCell({ title: '', songId: id, instrument: 'drums' }), 'abababababab (Drums)');
    for (const inst of INSTRUMENTS) {
      assert.equal(songCell({ title: 'basic', songId: id, instrument: inst }), inst === 'guitar' ? 'basic' : `basic (${INSTRUMENT_LABELS[inst]})`, inst);
    }
    assert.equal(songCell({ title: 'basic', songId: id, instrument: 'piano' }), 'basic (Keys)', "a stored 'piano' is keys");
    // The Results table renders it (the DOM half is not reachable in Node).
    const view = fs.readFileSync(new URL('../../js/ui/bench-view.js', import.meta.url), 'utf8');
    assert.match(view, /\bf\('song'\)\.textContent = songCell\(t\);/, 'renderResults fills the song cell with songCell');
  });

  test('liveFeatures with the bass, drums and vocals profiles equals computeReference’s F on its active frames', () => {
    // The default (guitar) recipe as well. The first 0.5 s are left out: there the reference rescales F with its
    // onset-scale floor, which the live follower gets from the header (setScaleFloor), not from liveFeatures.
    const WARM = 25;
    const bass = bassPart().ref.subarray(0, 20 * SAMPLE_RATE);
    const drums = drumPart().ref.subarray(0, 20 * SAMPLE_RATE);
    for (const [stem, x] of [['bass', bass], ['drums', drums], ['vocals', drums], ['guitar', bass]]) {
      const ref = computeReference(x, { sr: SAMPLE_RATE, stem, modelId: 'htdemucs6s' });
      const profile = profileOfRef(ref.meta);
      assert.equal(profile.id, stem === 'guitar' ? 'default' : stem);
      const f = liveFeatures(x, { sr: SAMPLE_RATE, profile });
      assert.equal(f.D, ref.D);
      const n = Math.min(f.n, ref.nRef);
      assert.ok(n > 900, `${stem}: ${n} frames`);
      let actDiff = 0;
      let compared = 0;
      const late = [];
      for (let i = 0; i < n; i++) {
        if (f.active[i] !== ref.active[i]) actDiff++;
        if (!ref.active[i]) continue;
        let same = true;
        for (let k = 0; k < f.D; k++) if (f.F[i * f.D + k] !== ref.F[i * f.D + k]) { same = false; break; }
        if (i >= WARM) {
          compared++;
          if (!same) late.push(i);
        }
      }
      assert.equal(actDiff, 0, `${stem}: the gate differs on ${actDiff} frames`);
      assert.deepEqual(late, [], `${stem}: F differs on active frames ${late.slice(0, 10).join(', ')}`);
      assert.ok(compared > 0.25 * n, `${stem}: ${compared} active frames compared`);
    }
    // Without the profile the features differ: bass by its onset compression, drums by its gate hold.
    const fb = liveFeatures(bass, { sr: SAMPLE_RATE });
    const rb = computeReference(bass, { sr: SAMPLE_RATE, stem: 'bass' });
    let bassDiff = 0;
    for (let i = WARM; i < Math.min(fb.n, rb.nRef); i++) {
      if (!rb.active[i]) continue;
      for (let k = 0; k < fb.NB; k++) if (fb.F[i * fb.D + k] !== rb.F[i * fb.D + k]) { bassDiff++; break; }
    }
    assert.ok(bassDiff > 500, `default features on the bass part: only ${bassDiff} frames differ`);
    const fd = liveFeatures(drums, { sr: SAMPLE_RATE });
    const rd = computeReference(drums, { sr: SAMPLE_RATE, stem: 'drums' });
    let gateDiff = 0;
    for (let i = 0; i < Math.min(fd.n, rd.nRef); i++) if (fd.active[i] !== rd.active[i]) gateDiff++;
    assert.ok(gateDiff > 300, `default gate on the drum part: only ${gateDiff} frames differ`);
    // The default profile is today's recipe exactly.
    const a = liveFeatures(bass, { sr: SAMPLE_RATE });
    const b = liveFeatures(bass, { sr: SAMPLE_RATE, profile: FOLLOW_DEFAULTS });
    assert.deepEqual(a, b);
  });

  test('liveOnsets with the drums profile picks the reference’s onsets (the gate hold); without it, fewer', () => {
    const x = drumPart().ref.subarray(0, 20 * SAMPLE_RATE);
    const ref = computeReference(x, { sr: SAMPLE_RATE, stem: 'drums' });
    const { hop, nfft } = liveFeatures(x.subarray(0, 4096), { sr: SAMPLE_RATE });
    const at = (/** @type {number} */ k) => (k * hop + nfft / 2) / SAMPLE_RATE;
    const want = [];
    for (let k = 0; k < ref.picks.length; k++) if (ref.picks[k]) want.push(at(k));
    // After the first second (the reference's floor-rescaled flux) and before the zero-padded end.
    const mid = (/** @type {number[]} */ v) => v.filter((t) => t >= 1 && t < 19.9).map((t) => t.toFixed(6));
    const withProfile = liveOnsets(x, SAMPLE_RATE, { profile: profileOfRef(ref.meta) });
    assert.deepEqual(mid(withProfile), mid(want));
    assert.ok(mid(want).length > 60, `${mid(want).length} onsets`);
    const plain = liveOnsets(x, SAMPLE_RATE);
    assert.ok(mid(plain).length < mid(want).length - 10, `default gate: ${mid(plain).length} of ${mid(want).length} onsets`);
    // frame0 still shifts the times, with the profile.
    const shifted = liveOnsets(x, SAMPLE_RATE, { frame0: 882 * 100, profile: profileOfRef(ref.meta) });
    close(shifted[0] - withProfile[0], 2, 1e-9, 'frame0 offset');
    // The picker itself: liveOnsets is pickOnsets on liveFeatures' flux and gate.
    const f = liveFeatures(x, { sr: SAMPLE_RATE, profile: profileOfRef(ref.meta) });
    const picks = pickOnsets(f.flux, f.active, { fps: 50 });
    const direct = [];
    for (let k = 0; k < picks.length; k++) if (picks[k]) direct.push(at(f.firstIdx + k));
    assert.deepEqual(withProfile, direct);
  });

  test('scoreParts: a follow take’s silver truth uses its own stem’s reference and that reference’s profile', async () => {
    const opfs = memOpfs();
    const songId = '12'.repeat(32);
    const part = bassPart();
    const ref = computeReference(part.ref.subarray(0, 24 * SAMPLE_RATE), { sr: SAMPLE_RATE, stem: 'bass', modelId: 'htdemucs6s', songId, createdAt: 'test' });
    await opfs.writeFile(songPaths(songId).followerRef(SAMPLE_RATE, 'htdemucs6s', 'bass'), new Uint8Array(encodeRef(ref)));
    const mic = Float32Array.from(part.live.subarray(0, 20 * SAMPLE_RATE));
    const meta = {
      takeId: 't20261208-000000-0001', songId, mode: 'follow', refModelId: 'htdemucs6s', refStem: 'bass', sampleRate: SAMPLE_RATE,
      firstFrame: 0, frames: mic.length, followerGrid: part.grid, calibration: { rttFrames: 0, sampleRate: SAMPLE_RATE },
    };
    await opfs.writeFile([...takeDir(meta.takeId), TAKE_FILES.mic], mic.buffer);
    // The truth as the bench should compute it, and as it would without the profile.
    const fp = liveFeatures(mic, { sr: SAMPLE_RATE, profile: profileOfRef(ref.meta) });
    const fd = liveFeatures(mic, { sr: SAMPLE_RATE });
    const gp = silverGt(fp.F, ref.F, { D: fp.D, firstIdx: fp.firstIdx, hop: fp.hop, sr: SAMPLE_RATE });
    const gd = silverGt(fd.F, ref.F, { D: fd.D, firstIdx: fd.firstIdx, hop: fd.hop, sr: SAMPLE_RATE });
    const ups = [];
    let apart = 0;
    for (let i = 0; i < 1000; i++) {
      const t = i / 50;
      const x = gp(t);
      if (!Number.isFinite(x)) continue;
      if (Math.abs(gd(t) - x) > 0.02) apart++;
      ups.push(upd(i, { tCap: t, refSec: x }));
    }
    assert.ok(apart > 50, `the two truths differ on only ${apart} frames`);
    const { score, plot } = await scoreParts({ meta, engine: { xsegs: [], segments: [] }, follower: ups }, { opfs });
    assert.equal(score.gtSource, 'silver');
    assert.ok(plot.e.length > 500, `${plot.e.length} errors`);
    const worst = Math.max(...plot.e.map((e) => Math.abs(e)));
    assert.ok(worst < 1e-9, `updates on the bass-profile truth are off by ${worst} s`);
    // A take recorded before this round (no refStem) reads the legacy reference, which this song does not have.
    const { refStem: _drop, ...old } = meta;
    await assert.rejects(scoreParts({ meta: old, engine: {}, follower: ups }, { opfs }), (e) => e.name === 'NotFoundError' && /follower-44100-f2-htdemucs6s\.bin$/.test(e.message));
  });

  test('scoreParts: a drums follow take’s onsets (its asynchrony) are picked with the drums profile', async () => {
    const opfs = memOpfs();
    const songId = '34'.repeat(32);
    const part = drumPart();
    // The take plays the reference itself, so its silver truth is sound and the onsets alone differ.
    const mic = Float32Array.from(part.ref.subarray(0, 20 * SAMPLE_RATE));
    const ref = computeReference(mic, { sr: SAMPLE_RATE, stem: 'drums', modelId: 'htdemucs6s', songId, createdAt: 'test' });
    await opfs.writeFile(songPaths(songId).followerRef(SAMPLE_RATE, 'htdemucs6s', 'drums'), new Uint8Array(encodeRef(ref)));
    const meta = {
      takeId: 't20261208-000000-0002', songId, mode: 'follow', refModelId: 'htdemucs6s', refStem: 'drums', sampleRate: SAMPLE_RATE,
      firstFrame: 0, frames: mic.length, followerGrid: part.grid, calibration: { rttFrames: 0, sampleRate: SAMPLE_RATE },
    };
    await opfs.writeFile([...takeDir(meta.takeId), TAKE_FILES.mic], mic.buffer);
    // The engine played the song at rate 1 from 0 s, so every onset with a truth has an emission time.
    const engine = { xsegs: [{ t0: 0, t1: 30, x0: 0, a0: 0, rate: 1, active: true }], segments: [] };
    const profile = profileOfRef(ref.meta);
    const f = liveFeatures(mic, { sr: SAMPLE_RATE, profile });
    const gt = silverGt(f.F, ref.F, { D: f.D, firstIdx: f.firstIdx, hop: f.hop, sr: SAMPLE_RATE });
    const want = asynchrony(liveOnsets(mic, SAMPLE_RATE, { profile }), engine, 0, { gt });
    const plain = asynchrony(liveOnsets(mic, SAMPLE_RATE), engine, 0, { gt });
    assert.ok(want.n > 60 && want.n > plain.n + 10, `onsets with the profile ${want.n}, without ${plain.n}`);
    const ups = [];
    for (let i = 0; i < 1000; i++) if (Number.isFinite(gt(i / 50))) ups.push(upd(i, { tCap: i / 50, refSec: gt(i / 50) }));
    const { score } = await scoreParts({ meta, engine, follower: ups }, { opfs });
    assert.equal(score.gtSource, 'silver');
    assert.deepEqual(score.asynchrony, { ...want, values: undefined });
  });

  test('replayTake reads the reference the take ran against: the legacy file for an old take, the stem’s for a new one', async () => {
    const opfs = memOpfs();
    const songId = 'ab'.repeat(32);
    /** @type {{op: string, refPath: string[]}[]} */
    const seen = [];
    // The follower worker: records the replay's reference and replays nothing.
    const client = { call: async (/** @type {string} */ op, /** @type {any} */ args) => { seen.push({ op, refPath: args.options.refPath }); return { updates: [], relocations: 0 }; } };
    /** @type {[any, string][]} */
    const cases = [
      [{ refModelId: 'htdemucs6s' }, 'follower-44100-f2-htdemucs6s.bin'],
      [{ refModelId: 'scnet4' }, 'follower-44100-f2-scnet4.bin'],
      [{ refModelId: 'htdemucs6s', refStem: 'bass' }, 'follower-44100-f2-htdemucs6s-bass.bin'],
      [{ refModelId: 'scnet4', refStem: 'drums' }, 'follower-44100-f2-scnet4-drums.bin'],
    ];
    for (const [k, [extra, file]] of cases.entries()) {
      const takeId = `t20261208-000000-010${k}`;
      const meta = { takeId, songId, mode: 'fixed', complete: true, firstFrame: 0, followerGrid: partGrid(4, 8), calibration: { rttFrames: 0, sampleRate: SAMPLE_RATE }, ...extra };
      await opfs.writeFile([...takeDir(takeId), TAKE_FILES.meta], encodeJson(meta));
      await opfs.writeFile([...takeDir(takeId), TAKE_FILES.engine], encodeJson({ xsegs: [], segments: [] }));
      const res = await replayTake(takeId, { client, opfs });
      assert.equal(res.identical, true);
      assert.equal(seen.length, k + 1);
      assert.equal(seen[k].op, OP.FOL_REPLAY);
      assert.equal(seen[k].refPath.at(-1), file, JSON.stringify(extra));
      if (!extra.refStem) assert.deepEqual(seen[k].refPath, songPaths(songId).followerRef(SAMPLE_RATE, extra.refModelId), 'the pre-round path');
    }
  });

  describe('the takes service: reference, refusals and meta per instrument', () => {
    const SONG = 'cd'.repeat(32);
    /** The take meta keys before this round, in order (a guitar take's meta keeps exactly these). */
    const OLD_META_KEYS = ['takeId', 'songId', 'createdAt', 'mode', 'rate0', 'calibration', 'sampleRate', 'firstFrame', 'frames', 'gaps',
      'settings', 'appVersion', 'complete', 'title', 'refModelId', 'featureVersion', 'followerGrid', 'headphones', 'stateFile', 'context',
      'follower', 'audio'];
    /** An intensity table of 8 bars, every stem at −10 dB except the ones given. */
    const intensity = (levels, stems = STEMS_6) => ({ stems: [...stems], barDb: stems.map((st) => Array(8).fill(levels[st] ?? -10)) });
    const entry = (modelId, stem) => ({ sr: SAMPLE_RATE, featureVersion: FEATURE_VERSION, modelId, file: 'f', ...(stem ? { stem } : {}) });
    const CAL = {
      rttFrames: 2646, sampleRate: SAMPLE_RATE, engineOffsetMs: 0, biasMs: 4, bleedG: [0.1, 0.2], noiseFloorDb: -70,
      parts: { bass: { bleedG: [0.3, 0.4], noiseFloorDb: -60, channel: 1, biasMs: 0 } },
    };

    /**
     * A takes service on fakes: a loaded song (model, references, intensity table, the session's instrument and
     * stem), a granted input on `channel`, a calibration, a follower worker that records its calls and an
     * in-memory OPFS. `settingValues` are the Settings values (a test may change them during a take).
     */
    function takeRig({ modelId = 'htdemucs6s', instrument = 'guitar', stem, refs, levels, channel = 1 } = {}) {
      const values = new Map([['input', { granted: true, channel }], ['library', [{ songId: SONG, title: 'basic' }]]]);
      const store = { get: (k) => values.get(k), subscribe: () => () => {} };
      // A key after `instrument`, as in Settings, so its place in a meta is checked.
      const settingValues = { headphones: false, instrument, sinkId: '' };
      const settings = { get: (k) => settingValues[k], snapshot: () => ({ ...settingValues }) };
      const ac = { state: 'running', currentTime: 3, sampleRate: SAMPLE_RATE, renderQuantumSize: 128 };
      const engine = {
        context: ac, song: {}, backingTap: {}, tempoPct: 100, state: 'stopped', latencyS: 0.01, planner: { run: null },
        addEventListener() {}, removeEventListener() {},
      };
      const stems = modelId === 'scnet4' ? STEMS_4 : STEMS_6;
      const session = {
        songId: SONG, loaded: true, engine, instrument, instrumentStem: stem ?? instrumentStem(modelId, instrument),
        analysis: { stageB: 'done', ...(levels ? { intensity: intensity(levels, stems) } : {}) },
        manifest: { title: 'basic', separation: { modelId }, followerRefs: refs ?? [entry(modelId)] },
        grid: { toFollowerGrid: () => partGrid(4, 8) },
        open: async () => {}, setTempo() {}, pause() {},
      };
      const calls = [];
      const client = {
        call: async (op, args) => {
          calls.push({ op, args });
          return op === OP.FOL_RECORD && args.takeId === null ? { firstFrame: 0, frames: 0, gaps: [], control: [], stateFile: null } : {};
        },
        on: () => () => {},
      };
      const opfs = memOpfs();
      /** @type {string[]} what the take announced */
      const said = [];
      const ctx = {
        store, settings, worker: client, bus: new EventTarget(), announce: (/** @type {string} */ m) => { said.push(m); },
        services: { session, calibration: { current: CAL }, input: { openChain: async () => ({ mono: {}, close() {} }) } },
      };
      const svc = createTakesService(/** @type {any} */ (ctx), {
        getWorker: () => client, createCapture: async () => ({ ring: {}, start() {}, dispose() {}, status: () => ({ dropped: 0 }) }), opfs,
      });
      /**
       * Record a fixed-rate take and stop it (`during` runs in between): the fol/load and fol/configure arguments,
       * the meta and the list row.
       * @param {{ during?: () => void }} [o]
       */
      const take = async ({ during } = {}) => {
        const { takeId } = await svc.record({ songId: SONG, play: false });
        const started = JSON.parse(new TextDecoder().decode(await opfs.readFile([...takeDir(takeId), TAKE_FILES.meta])));
        during?.();
        await svc.stop();
        const meta = JSON.parse(new TextDecoder().decode(await opfs.readFile([...takeDir(takeId), TAKE_FILES.meta])));
        const row = (await svc.list()).find((r) => r.takeId === takeId);
        return {
          load: calls.find((c) => c.op === OP.FOL_LOAD)?.args, configure: calls.find((c) => c.op === OP.FOL_CONFIGURE)?.args, started, meta, row,
        };
      };
      return { svc, calls, opfs, take, settingValues, said, ctx };
    }

    test('guitar: the legacy reference, the old configure arguments and exactly the old meta keys', async () => {
      const { take } = takeRig();
      const t = await take();
      assert.deepEqual(t.load.refPath, songPaths(SONG).followerRef(SAMPLE_RATE, 'htdemucs6s'));
      assert.equal(t.load.refPath.at(-1), 'follower-44100-f2-htdemucs6s.bin');
      // The local configureArgs of before this round, literally.
      assert.deepEqual(t.configure, { rtFrames: 2646, bleedG: [0.1, 0.2], noiseFloorDb: -70, adaptBleed: true, coarse: 'lost-only' });
      assert.equal(JSON.stringify(t.configure), JSON.stringify({ rtFrames: 2646, bleedG: [0.1, 0.2], noiseFloorDb: -70, adaptBleed: true, coarse: 'lost-only' }));
      assert.deepEqual(Object.keys(t.started), OLD_META_KEYS, 'the meta written at the start');
      assert.deepEqual(Object.keys(t.meta).filter((k) => k !== 'controlLog'), OLD_META_KEYS, 'the meta written at the stop');
      assert.equal(refStemOf(t.meta), 'guitar');
      assert.equal(t.row.instrument, 'guitar');
      assert.equal(songCell(t.row), 'basic', 'the Results song cell as before');
      // The settings are Settings' snapshot, as before.
      assert.equal(JSON.stringify(t.meta.settings), JSON.stringify({ headphones: false, instrument: 'guitar', sinkId: '' }));
      // A silent guitar stem is never refused (the legacy stem is exempt from part-missing).
      const silent = await takeRig({ levels: { guitar: -90 } }).take();
      assert.equal(silent.meta.refStem, undefined);
    });

    test('bass: its own reference and calibration slot, refStem in the meta, "Bass" in the list', async () => {
      const { take } = takeRig({ instrument: 'bass', refs: [entry('htdemucs6s'), entry('htdemucs6s', 'bass')] });
      const t = await take();
      assert.deepEqual(t.load.refPath, songPaths(SONG).followerRef(SAMPLE_RATE, 'htdemucs6s', 'bass'));
      assert.equal(t.load.refPath.at(-1), 'follower-44100-f2-htdemucs6s-bass.bin');
      assert.deepEqual(t.configure, followConfigureArgs(CAL, false, { instrument: 'bass', channel: 1 }));
      assert.deepEqual(t.configure.bleedG, [0.3, 0.4], 'the bass slot’s bleed on its channel');
      assert.equal(t.started.refStem, 'bass');
      assert.equal(t.meta.refStem, 'bass');
      const keys = Object.keys(t.meta);
      assert.equal(keys[keys.indexOf('refModelId') + 1], 'refStem', 'refStem follows refModelId');
      assert.equal(refStemOf(t.meta), 'bass');
      assert.equal(t.row.instrument, 'bass');
      assert.equal(songCell(t.row), 'basic (Bass)', 'the Results song cell names the part');
      // On another input the bass bleed does not apply.
      const other = await takeRig({ instrument: 'bass', refs: [entry('htdemucs6s', 'bass')], channel: 0 }).take();
      assert.deepEqual(other.configure, { rtFrames: 2646, bleedG: null, noiseFloorDb: null, adaptBleed: true, coarse: 'lost-only' });
    });

    test('a part whose reference is missing is refused with its own text; a model-only match does not count', async () => {
      const { svc, opfs, calls } = takeRig({ instrument: 'bass', refs: [entry('htdemucs6s'), entry('htdemucs6s', 'drums'), entry('scnet4', 'bass')] });
      await assert.rejects(svc.record({ songId: SONG, play: false }), (e) => e instanceof TakeError && e.code === 'no-reference' && e.message === takeText('no-reference', 'bass'));
      assert.equal(calls.length, 0, 'nothing reached the follower');
      assert.deepEqual(await opfs.list(['takes']), [], 'no take was written');
      // Guitar with the same song finds the legacy entry.
      const g = await takeRig({ refs: [entry('htdemucs6s'), entry('htdemucs6s', 'bass')] }).take();
      assert.equal(g.load.refPath.at(-1), 'follower-44100-f2-htdemucs6s.bin');
    });

    test('part-missing: a non-legacy stem that holds almost none of the part is refused; the legacy stem never is', async () => {
      const refs = [entry('htdemucs6s'), entry('htdemucs6s', 'piano')];
      const { svc, calls } = takeRig({ instrument: 'keys', refs, levels: { piano: -80 } });
      await assert.rejects(svc.record({ songId: SONG, play: false }), (e) => e instanceof TakeError && e.code === 'part-missing' && e.message === TAKE_TEXT['part-missing']);
      assert.equal(calls.length, 0);
      // Also without the piano reference: the empty stem is the reason given.
      await assert.rejects(takeRig({ instrument: 'keys', refs: [entry('htdemucs6s')], levels: { piano: -80 } }).svc.record({ songId: SONG, play: false }), (e) => e.code === 'part-missing');
      await assert.rejects(takeRig({ instrument: 'bass', refs: [entry('htdemucs6s', 'bass')], levels: { bass: -80 } }).svc.record({ songId: SONG, play: false }), (e) => e.code === 'part-missing' && /separated Bass stem/.test(e.message));
      // Present, or presence unknown (no intensity table): a take runs.
      assert.equal((await takeRig({ instrument: 'keys', refs, levels: {} }).take()).meta.refStem, 'piano');
      assert.equal((await takeRig({ instrument: 'keys', refs }).take()).meta.refStem, 'piano');
      // SCNet keys share the legacy `other` reference: exempt, no refStem, listed as Keys.
      const k4 = await takeRig({ modelId: 'scnet4', instrument: 'keys', refs: [entry('scnet4')], levels: { other: -80 } }).take();
      assert.equal(k4.load.refPath.at(-1), 'follower-44100-f2-scnet4.bin');
      assert.equal(k4.meta.refStem, undefined);
      assert.equal(refStemOf(k4.meta), 'other');
      assert.equal(k4.row.instrument, 'keys');
      assert.equal(songCell(k4.row), 'basic (Keys)');
    });

    test('partOfSession: the part a take and the in-app Tier B follow, and why they refuse it', () => {
      /** @param {{ modelId?: string, instrument?: any, stem?: string, refs?: any[], levels?: Record<string, number> }} o */
      const s = ({ modelId = 'htdemucs6s', instrument, stem, refs = [entry(modelId)], levels }) => ({
        manifest: { separation: { modelId }, followerRefs: refs }, instrument, instrumentStem: stem,
        analysis: levels ? { intensity: intensity(levels, modelId === 'scnet4' ? STEMS_4 : STEMS_6) } : {},
      });
      const part = (/** @type {any} */ o) => partOfSession(s(o));
      // Guitar: the legacy stem, also when the session names no instrument or stem; a silent one is not refused.
      assert.deepEqual(part({}), { instrument: 'guitar', modelId: 'htdemucs6s', stem: 'guitar', legacy: 'guitar', refusal: null });
      assert.deepEqual(part({ instrument: 'guitar', stem: 'guitar', levels: { guitar: -90 } }).refusal, null);
      assert.equal(part({ refs: [entry('htdemucs6s', 'bass')] }).refusal, 'no-reference');
      // Bass: its own reference; a model-only match, another stem's or another model's does not count.
      const bassRefs = [entry('htdemucs6s'), entry('htdemucs6s', 'bass')];
      assert.deepEqual(part({ instrument: 'bass', stem: 'bass', refs: bassRefs }), { instrument: 'bass', modelId: 'htdemucs6s', stem: 'bass', legacy: 'guitar', refusal: null });
      assert.equal(part({ instrument: 'bass', stem: 'bass', refs: [entry('htdemucs6s'), entry('htdemucs6s', 'drums'), entry('scnet4', 'bass')] }).refusal, 'no-reference');
      // An empty stem comes first (with or without its reference); unknown presence is not refused.
      assert.equal(part({ instrument: 'bass', stem: 'bass', refs: bassRefs, levels: { bass: -80 } }).refusal, 'part-missing');
      assert.equal(part({ instrument: 'bass', stem: 'bass', refs: [entry('htdemucs6s')], levels: { bass: -80 } }).refusal, 'part-missing');
      assert.equal(part({ instrument: 'bass', stem: 'bass', refs: bassRefs, levels: {} }).refusal, null);
      // 'piano' is keys; SCNet keys follow the legacy "Other" stem, exempt even when silent.
      assert.equal(part({ instrument: 'piano', stem: 'piano', refs: [entry('htdemucs6s', 'piano')] }).instrument, 'keys');
      assert.deepEqual(part({ modelId: 'scnet4', instrument: 'keys', stem: 'other', levels: { other: -80 } }), { instrument: 'keys', modelId: 'scnet4', stem: 'other', legacy: 'other', refusal: null });
      // No song, or not a separation model: nothing to follow.
      assert.deepEqual(partOfSession(null), { instrument: 'guitar', modelId: undefined, stem: undefined, legacy: undefined, refusal: 'no-reference' });
      assert.deepEqual(part({ modelId: 'bogus' }), { instrument: 'guitar', modelId: 'bogus', stem: undefined, legacy: undefined, refusal: 'no-reference' });
      // The refusal is partMissing's verdict (D31) on every model, instrument stem and presence, with or without the
      // stem's reference, and takes.js asks it rather than repeating the rule (a per-song stem override changes one
      // function).
      for (const modelId of ['htdemucs6s', 'scnet4']) {
        for (const inst of INSTRUMENTS) {
          const stem = instrumentStem(modelId, inst);
          for (const levels of [undefined, {}, { [stem]: -80 }, { [stem]: -25 }]) {
            for (const refs of [[entry(modelId)], [entry(modelId), entry(modelId, stem)]]) {
              const o = { modelId, instrument: inst, stem, refs, levels };
              const want = partMissing(s(o).analysis.intensity, stem, modelId);
              assert.equal(part(o).refusal === 'part-missing', want, JSON.stringify(o));
            }
          }
        }
      }
      const src = fs.readFileSync(new URL('../../js/bench/takes.js', import.meta.url), 'utf8');
      assert.match(src, /\bpartMissing\(session\?\.analysis\?\.intensity, stem, modelId\)/, 'partOfSession asks partMissing');
      assert.doesNotMatch(src, /\bpartPresence\b/, 'takes.js does not repeat the part-presence rule');
    });

    test('the list names the instrument the take ran with: a guitar ↔ keys switch during an SCNet take, stored metas', async () => {
      // SCNet guitar and keys share the "Other" stem: the session does not reopen the song, so the take carries on
      // with its own part while the setting names the other one. Every other setting is still read at the stop.
      const g = takeRig({ modelId: 'scnet4', refs: [entry('scnet4')] });
      const tg = await g.take({ during: () => Object.assign(g.settingValues, { instrument: 'keys', headphones: true }) });
      assert.equal(JSON.stringify(tg.started.settings), JSON.stringify({ headphones: false, instrument: 'guitar', sinkId: '' }));
      assert.equal(JSON.stringify(tg.meta.settings), JSON.stringify({ headphones: true, instrument: 'guitar', sinkId: '' }), 'the take’s own part, in its place');
      assert.equal(tg.meta.refStem, undefined);
      assert.equal(tg.row.instrument, 'guitar');
      const k = takeRig({ modelId: 'scnet4', instrument: 'keys', refs: [entry('scnet4')] });
      const tk = await k.take({ during: () => { k.settingValues.instrument = 'guitar'; } });
      assert.equal(tk.meta.settings.instrument, 'keys');
      assert.equal(tk.row.instrument, 'keys');
      // Stored metas: a 'piano' setting is keys; none (before the setting existed) or a junk value is guitar. The
      // rows hold ids; the song cell shows the label.
      const { svc, opfs } = takeRig();
      const stored = { 'tp-piano': { instrument: 'piano' }, 'tp-drums': { instrument: 'drums' }, 'tp-none': undefined, 'tp-junk': { instrument: 'constructor' } };
      for (const [takeId, settings] of Object.entries(stored)) {
        await opfs.writeFile([...takeDir(takeId), TAKE_FILES.meta], encodeJson({ takeId, songId: SONG, ...(settings ? { settings } : {}) }));
      }
      const rows = await svc.list();
      assert.deepEqual(Object.fromEntries(rows.map((r) => [r.takeId, r.instrument])), { 'tp-piano': 'keys', 'tp-drums': 'drums', 'tp-none': 'guitar', 'tp-junk': 'guitar' });
      assert.deepEqual(Object.fromEntries(rows.map((r) => [r.takeId, songCell(r)])), { 'tp-piano': 'basic (Keys)', 'tp-drums': 'basic (Drums)', 'tp-none': 'basic', 'tp-junk': 'basic' });
    });

    test('cancel: a recording take is discarded with no score and no files; nothing to cancel resolves false', async () => {
      const { svc, calls, opfs, said } = takeRig();
      assert.equal(await svc.cancel(), false, 'no take');
      const { takeId } = await svc.record({ songId: SONG, play: false });
      assert.equal(svc.status.recording, true);
      assert.ok((await opfs.list(['takes'])).length, 'the incomplete meta was written at the start');
      calls.length = 0;
      assert.equal(await svc.cancel(), true);
      assert.deepEqual(calls.filter((c) => c.op === OP.FOL_RECORD).map((c) => c.args), [{ takeId: null }], 'fol/record ended once');
      assert.ok(calls.some((c) => c.op === OP.FOL_STOP), 'the fixed-rate follower run stopped');
      assert.equal(svc.status.recording, false);
      assert.equal(svc.live(), null);
      assert.deepEqual(await opfs.list(['takes']), [], 'the take directory is gone');
      assert.equal(await opfs.fileSize([...takeDir(takeId), TAKE_FILES.score]), null, 'not scored');
      assert.deepEqual(await svc.list(), []);
      assert.equal(said.at(-1), 'Take cancelled.');
      assert.equal(await svc.cancel(), false, 'a second cancel has nothing to do');
      await assert.rejects(svc.stop(), (e) => e instanceof TakeError && e.code === 'not-recording');
      // A new take can start afterwards and is saved as usual.
      const next = await svc.record({ songId: SONG, play: false });
      const saved = await svc.stop();
      assert.equal(saved.takeId, next.takeId);
      assert.equal(said.at(-1), 'Take saved.');
    });

    test('cancel while fol/record is being answered ends the recording in the worker, so the next take can start', async () => {
      const { svc, opfs, ctx } = takeRig();
      // As in workers/follower-worker.js: a worker that records refuses fol/init and fol/load.
      let recording = false;
      /** @type {(() => void)|null} */ let answer = null;
      const client = /** @type {any} */ (ctx).worker;
      const call = client.call;
      client.call = async (/** @type {string} */ op, /** @type {any} */ args) => {
        if (recording && (op === OP.FOL_INIT || op === OP.FOL_LOAD)) throw new Error(`${op}: a take is recording`);
        if (op === OP.FOL_RECORD) {
          recording = args.takeId !== null;
          if (recording && !answer) await new Promise((r) => { answer = () => r(undefined); });
        }
        return call(op, args);
      };
      const starting = svc.record({ songId: SONG, play: false });
      for (let i = 0; i < 100 && !answer; i++) await new Promise((r) => setTimeout(r, 0));
      const cancelling = svc.cancel();
      /** @type {any} */ (answer)();
      assert.equal(await cancelling, true);
      await assert.rejects(starting, (e) => e instanceof TakeError && e.code === 'cancelled');
      assert.equal(recording, false, 'the worker stopped recording');
      assert.deepEqual(await opfs.list(['takes']), []);
      const next = await svc.record({ songId: SONG, play: false });
      assert.equal((await svc.stop()).takeId, next.takeId);
    });

    test('cancel: a take that is still starting stops before it records or plays, and closes what it opened', async () => {
      // Leaving the tab while the input chain opens (or the song opens, or Follow mode starts): record() must not go
      // on to record and start playback behind another tab.
      const { svc, calls, opfs, ctx } = takeRig();
      /** @type {() => void} */ let release = () => {};
      const gate = new Promise((r) => { release = () => r(undefined); });
      let closed = 0;
      let played = 0;
      const c = /** @type {any} */ (ctx).services;
      c.input.openChain = async () => { await gate; return { mono: {}, close() { closed += 1; } }; };
      c.session.play = async () => { played += 1; };
      c.session.seek = async () => {};
      const starting = svc.record({ songId: SONG });
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(svc.status.busy, true);
      assert.equal(svc.status.recording, false);
      const cancelling = svc.cancel();
      release();
      assert.equal(await cancelling, true, 'a starting take counts as cancelled');
      await assert.rejects(starting, (e) => e instanceof TakeError && e.code === 'cancelled');
      assert.equal(played, 0, 'playback never started');
      assert.equal(closed, 1, 'the input chain it opened is closed');
      assert.equal(calls.filter((x) => x.op === OP.FOL_RECORD).length, 0, 'fol/record never ran');
      assert.deepEqual(await opfs.list(['takes']), [], 'no take directory is left');
      assert.deepEqual({ busy: svc.status.busy, recording: svc.status.recording }, { busy: false, recording: false });
      assert.equal(await svc.cancel(), false, 'nothing left to cancel');
      // The next take starts and saves as usual.
      const next = await svc.record({ songId: SONG, play: false });
      assert.equal((await svc.stop()).takeId, next.takeId);
    });
  });
});

/** An in-memory stand-in for js/storage/opfs.js (the calls the bench makes). */
function memOpfs() {
  /** @type {Map<string, any>} */
  const files = new Map();
  const key = (/** @type {string[]} */ p) => p.join('/');
  const bytes = (/** @type {any} */ v) => (typeof v === 'string' ? new TextEncoder().encode(v) : v instanceof ArrayBuffer ? new Uint8Array(v) : new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
  return {
    async readFile(p) {
      if (!files.has(key(p))) throw Object.assign(new Error(`no file ${key(p)}`), { name: 'NotFoundError' });
      return bytes(files.get(key(p))).slice().buffer;
    },
    async writeFile(p, data) { files.set(key(p), bytes(data).slice()); },
    async remove(p) {
      let any = false;
      for (const k of [...files.keys()]) if (k === key(p) || k.startsWith(`${key(p)}/`)) { files.delete(k); any = true; }
      return any;
    },
    async list(p) {
      const pre = `${key(p)}/`;
      const out = new Map();
      for (const k of files.keys()) {
        if (!k.startsWith(pre)) continue;
        const rest = k.slice(pre.length);
        const i = rest.indexOf('/');
        out.set(i < 0 ? rest : rest.slice(0, i), i < 0 ? 'file' : 'directory');
      }
      return [...out].map(([name, kind]) => ({ name, kind }));
    },
    async fileSize(p) { return files.has(key(p)) ? files.get(key(p)).byteLength : null; },
  };
}

// =============================================================================================
describe('purity', () => {
  test('metrics.js and ground-truth.js import with browser globals trapped', async () => {
    const names = ['window', 'document', 'navigator', 'AudioContext', 'OfflineAudioContext', 'localStorage', 'Worker', 'location'];
    const saved = new Map();
    for (const n of names) {
      saved.set(n, Object.getOwnPropertyDescriptor(globalThis, n));
      Object.defineProperty(globalThis, n, { configurable: true, get() { throw new Error(`${n} touched at import`); } });
    }
    try {
      const a = await import(`../../js/bench/metrics.js?purity=${Date.now()}`);
      const b = await import(`../../js/bench/ground-truth.js?purity=${Date.now()}`);
      assert.equal(typeof a.summarize, 'function');
      assert.equal(typeof b.silverGt, 'function');
    } finally {
      for (const n of names) {
        const d = saved.get(n);
        if (d) Object.defineProperty(globalThis, n, d);
        else delete globalThis[n];
      }
    }
  });
});
