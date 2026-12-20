// Unit tests for js/nav/intensity-follow.js (ARCHITECTURE.md §9.5, §12 N3).
//
// Synthetic level streams (10 Hz, 2 s bars) drive the IntensityFollower directly; the last suite streams R2's
// Karplus-Strong fixture (test/fixtures/ks-guitar.mjs) through the real LiveFrontEnd (features, gate, onset picker)
// and checks the levels the band would take, which is what N3's refinement of §9.5 was measured on.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  FLOOR_DB, INTENSITY, IntensityFollower, LEVEL_GAINS_DB, LEVELS, classifyLevel, gainsFor, smoothstep, stepToward,
} from '../../js/nav/intensity-follow.js';

const STEMS = ['drums', 'bass', 'other', 'vocals', 'guitar', 'piano'];
const BAR = 2;
const close = (a, b, tol, msg = '') => assert.ok(Math.abs(a - b) <= tol, `${msg} expected ${b} ± ${tol}, got ${a}`);

/** An analysis with `n` 2-s bars and optional per-bar reference rates/activity. */
function analysis(n, { rate = null, active = null } = {}) {
  return {
    bars: Array.from({ length: n }, (_, i) => ({ i, start: i * BAR, end: (i + 1) * BAR, firstBeat: 4 * i, beatCount: 4 })),
    intensity: rate ? { instrumentOnsetRate: Array.from({ length: n }, (_, b) => rate(b)), instrumentActiveFrac: active ? Array.from({ length: n }, (_, b) => active(b)) : null } : null,
  };
}

/**
 * Feed `bars` bars of 10 Hz samples, from bar `from` on.
 * @param {IntensityFollower} f @param {{ from: number, bars: number, db: number|((b: number) => number), rate?: number, open?: boolean, t0?: {t: number} }} o
 */
function feed(f, { from, bars, db, rate = 4, open = true, clock }) {
  for (let b = from; b < from + bars; b++) {
    for (let k = 0; k < 20; k++) {
      clock.t += 0.1;
      const x = b * BAR + k * 0.1 + 0.05;
      f.onLevel({ tCap: clock.t, x, gateDb: typeof db === 'function' ? db(b) : db, levelDb: -10, lp: -5, onsetRate: rate, gateOpen: open });
    }
  }
}

/** The level offset (dB above the usual level) that makes I_raw = v when dense is 0.5. @param {number} v */
function deltaFor(v) {
  const loud = (v - INTENSITY.wDense * 0.5) / INTENSITY.wLoud;
  let lo = -INTENSITY.loudSpanDb;
  let hi = INTENSITY.loudSpanDb;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (smoothstep(-INTENSITY.loudSpanDb, INTENSITY.loudSpanDb, mid) < loud) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

describe('pure helpers', () => {
  test('smoothstep', () => {
    assert.equal(smoothstep(0, 1, -1), 0);
    assert.equal(smoothstep(0, 1, 2), 1);
    assert.equal(smoothstep(0, 1, 0.5), 0.5);
    close(smoothstep(-9, 9, -4.5), 0.15625, 1e-12);
  });

  test('levels with hysteresis 0.05: low below 0.35 (left at ≥ 0.40), high above 0.7 (left at ≤ 0.65)', () => {
    const cases = [
      [0.34, 'mid', 'low'], [0.35, 'mid', 'mid'], [0.7, 'mid', 'mid'], [0.71, 'mid', 'high'],
      [0.36, 'low', 'low'], [0.399, 'low', 'low'], [0.40, 'low', 'mid'], [0.75, 'low', 'high'],
      [0.69, 'high', 'high'], [0.651, 'high', 'high'], [0.65, 'high', 'mid'], [0.2, 'high', 'low'],
    ];
    for (const [I, cur, want] of cases) assert.equal(classifyLevel(I, cur), want, `I ${I} from ${cur}`);
  });

  test('one level step at a time', () => {
    assert.equal(stepToward('low', 'high'), 'mid');
    assert.equal(stepToward('high', 'low'), 'mid');
    assert.equal(stepToward('mid', 'high'), 'high');
    assert.equal(stepToward('mid', 'mid'), 'mid');
    assert.deepEqual(LEVELS, ['low', 'mid', 'high']);
  });

  test('gains per level (§9.5) for the backing stems only, never below the floors', () => {
    assert.deepEqual(gainsFor('low', STEMS, 'guitar'), { drums: -9, bass: -3, other: -2, vocals: 0, piano: -2 });
    assert.deepEqual(gainsFor('mid', STEMS, 'guitar'), { drums: 0, bass: 0, other: 0, vocals: 0, piano: 0 });
    assert.deepEqual(gainsFor('high', STEMS, 'guitar'), { drums: 1, bass: 1, other: 0, vocals: 0, piano: 0 });
    assert.deepEqual(gainsFor('low', ['drums', 'bass', 'other', 'vocals'], 'other'), { drums: -9, bass: -3, vocals: 0 }, '4 stems: other is the instrument');
    // A table below the floors is clamped: drums −9 dB, every other stem −4 dB.
    const deep = { low: { drums: -30, bass: -12, piano: -6, other: -4.5, vocals: -20 }, mid: {}, high: {} };
    assert.deepEqual(gainsFor('low', STEMS, 'guitar', deep), { drums: -9, bass: -4, other: -4, vocals: -4, piano: -4 });
    for (const level of LEVELS) {
      for (const [stem, db] of Object.entries(gainsFor(level, STEMS, null))) {
        assert.ok(db >= (stem === 'drums' ? FLOOR_DB.drums : FLOOR_DB.others), `${level} ${stem} ${db}`);
      }
    }
    assert.ok(Object.isFrozen(LEVEL_GAINS_DB.low));
  });

  test('gains for every player\'s stem (instruments round D34): the player\'s stem is never in them; the drummer pinned', () => {
    const STEMS_4 = ['drums', 'bass', 'other', 'vocals'];
    for (const stems of [STEMS, STEMS_4]) {
      for (const inst of stems) {
        for (const level of LEVELS) {
          const g = gainsFor(level, stems, inst);
          assert.equal(inst in g, false, `${level} ${inst}: the player's stem is never touched`);
          assert.deepEqual(Object.keys(g), stems.filter((s) => s !== inst), `${level} ${inst}: every other stem, in order`);
          // The table is the same for every player: only the player's own row is left out.
          for (const [s, db] of Object.entries(g)) assert.equal(db, gainsFor(level, stems, null)[s], `${level} ${inst} → ${s}`);
        }
      }
    }
    // The drummer: low = bass −3, piano/other/guitar −2, vocals 0; high = bass +1 (the rest 0 dB).
    assert.deepEqual(gainsFor('low', STEMS, 'drums'), { bass: -3, other: -2, vocals: 0, guitar: -2, piano: -2 });
    assert.deepEqual(gainsFor('mid', STEMS, 'drums'), { bass: 0, other: 0, vocals: 0, guitar: 0, piano: 0 });
    assert.deepEqual(gainsFor('high', STEMS, 'drums'), { bass: 1, other: 0, vocals: 0, guitar: 0, piano: 0 });
    assert.deepEqual(gainsFor('low', STEMS_4, 'drums'), { bass: -3, other: -2, vocals: 0 });
    // The singer, the bassist and the keys player (§5 table).
    assert.deepEqual(gainsFor('low', STEMS, 'vocals'), { drums: -9, bass: -3, other: -2, guitar: -2, piano: -2 });
    assert.deepEqual(gainsFor('high', STEMS, 'vocals'), { drums: 1, bass: 1, other: 0, guitar: 0, piano: 0 });
    assert.deepEqual(gainsFor('low', STEMS, 'bass'), { drums: -9, other: -2, vocals: 0, guitar: -2, piano: -2 });
    assert.deepEqual(gainsFor('high', STEMS, 'bass'), { drums: 1, other: 0, vocals: 0, guitar: 0, piano: 0 });
    assert.deepEqual(gainsFor('low', STEMS, 'piano'), { drums: -9, bass: -3, other: -2, vocals: 0, guitar: -2 });
    // The IntensityFollower of a song gives the same targets (it is built with the session's instrument stem).
    const f = new IntensityFollower({ analysis: analysis(4), stems: STEMS, instrumentStem: 'drums' });
    assert.deepEqual(f.gainsFor('low'), gainsFor('low', STEMS, 'drums'));
  });
});

describe('IntensityFollower', () => {
  test('the level changes only at bar lines (targetsForBar), one step per bar line, with hysteresis', () => {
    // No reference rates here, so dense = 0.5 and I_raw = 0.6·loud + 0.2; each stage holds one level for 3 bars.
    const f = new IntensityFollower({ analysis: analysis(64), stems: STEMS, instrumentStem: 'guitar' });
    const clock = { t: 0 };
    feed(f, { from: 0, bars: 16, db: -20, clock });
    assert.equal(f.diag.levelRef, -20, 'the usual level');
    close(f.intensity, 0.5, 0.01, 'steady playing: I');
    assert.equal(f.targetsForBar(16).level, 'mid');
    // Soft (I_raw 0.25): many samples, but the band moves only when a bar line asks.
    feed(f, { from: 16, bars: 3, db: -20 + deltaFor(0.25), clock });
    assert.ok(f.intensity < 0.3, `I ${f.intensity}`);
    assert.equal(f.level, 'mid', 'no change between bar lines');
    assert.equal(f.target, 'low');
    let t = f.targetsForBar(19);
    assert.equal(t.level, 'low');
    assert.equal(t.changed, true);
    assert.deepEqual(t.gainsDb, { drums: -9, bass: -3, other: -2, vocals: 0, piano: -2 });
    // I back between 0.35 and 0.40: low stays (hysteresis).
    feed(f, { from: 19, bars: 3, db: -20 + deltaFor(0.375), clock });
    assert.ok(f.intensity > 0.35 && f.intensity < 0.4, `I ${f.intensity}`);
    t = f.targetsForBar(22);
    assert.equal(t.level, 'low');
    assert.equal(t.changed, false);
    feed(f, { from: 22, bars: 3, db: -20 + deltaFor(0.45), clock });
    assert.ok(f.intensity >= 0.4 && f.intensity < 0.7, `I ${f.intensity}`);
    assert.equal(f.targetsForBar(25).level, 'mid');
    // Loud (+10 dB → loud 1, I_raw 0.8): mid → high.
    feed(f, { from: 25, bars: 3, db: -10, clock });
    assert.ok(f.intensity > 0.7, `I ${f.intensity}`);
    t = f.targetsForBar(28);
    assert.equal(t.level, 'high');
    assert.deepEqual(t.gainsDb, { drums: 1, bass: 1, other: 0, vocals: 0, piano: 0 });
    // Between 0.65 and 0.7: high stays.
    feed(f, { from: 28, bars: 3, db: -20 + deltaFor(0.67), clock });
    assert.ok(f.intensity > 0.65 && f.intensity <= 0.7, `I ${f.intensity}`);
    assert.equal(f.targetsForBar(31).level, 'high');
    // Very soft at once: high → mid at the next bar line, low only at the one after.
    feed(f, { from: 31, bars: 3, db: -20 + deltaFor(0.2) - 0.01, clock });
    assert.ok(f.intensity < 0.35, `I ${f.intensity}`);
    assert.equal(f.targetsForBar(34).level, 'mid', 'one step per bar line');
    assert.equal(f.targetsForBar(35).level, 'low');
    assert.equal(f.diag.levelRef, -20, 'the passages did not move the usual level');
  });

  test('a repeated targetsForBar for the same bar line (same tBar) does not step twice', () => {
    const f = new IntensityFollower({ analysis: analysis(32), stems: STEMS, instrumentStem: 'guitar' });
    const clock = { t: 0 };
    feed(f, { from: 0, bars: 8, db: -20, clock });
    feed(f, { from: 8, bars: 3, db: -40, clock });
    const a = f.targetsForBar(11, { tBar: 22.2 });
    assert.equal(a.level, 'low');
    const b = f.targetsForBar(11, { tBar: 22.2 });
    assert.equal(b.level, 'low');
    assert.equal(b.changed, false);
    // From high with a low target (two steps away), the repeat must not take the second step (integration round 3:
    // mid → low above is a single step, so it could not show a missing guard).
    const g = new IntensityFollower({ analysis: analysis(40), stems: STEMS, instrumentStem: 'guitar' });
    const c2 = { t: 0 };
    feed(g, { from: 0, bars: 8, db: -20, clock: c2 });
    let bar = 8;
    for (let k = 0; k < 6 && g.level !== 'high'; k++) {
      feed(g, { from: bar, bars: 1, db: -8, clock: c2 });
      bar++;
      g.targetsForBar(bar, { tBar: 2 * bar });
    }
    assert.equal(g.level, 'high', 'loud playing reaches high');
    feed(g, { from: bar, bars: 3, db: -40, clock: c2 });
    bar += 3;
    const h1 = g.targetsForBar(bar, { tBar: 2 * bar });
    assert.equal(h1.target, 'low');
    assert.equal(h1.level, 'mid', 'one step per bar line');
    const h2 = g.targetsForBar(bar, { tBar: 2 * bar });
    assert.equal(h2.level, 'mid', 'the repeated bar line does not step again');
    assert.equal(h2.changed, false);
    const h3 = g.targetsForBar(bar + 1, { tBar: 2 * (bar + 1) });
    assert.equal(h3.level, 'low', 'the next bar line steps');
  });

  test('loud: the last bar’s 80th-percentile level against the player’s usual level (± 9 dB)', () => {
    const f = new IntensityFollower({ analysis: analysis(80), stems: STEMS, instrumentStem: 'guitar' });
    const clock = { t: 0 };
    feed(f, { from: 0, bars: 1, db: -20, clock });
    assert.equal(f.diag.loud, 0.5, 'before 2 bars are known, loud is neutral');
    feed(f, { from: 1, bars: 2, db: -20, clock });
    close(f.diag.loud, 0.5, 1e-9, 'at the usual level');
    // A bar alternating −20/−30 dB: the 80th percentile is −20 (the peaks), not the mean.
    feed(f, { from: 3, bars: 1, db: (b) => -20, clock });
    for (let k = 0; k < 20; k++) f.onLevel({ tCap: (clock.t += 0.1), x: 4 * BAR + k * 0.1 + 0.05, gateDb: k % 2 ? -30 : -20, lp: -5, onsetRate: 4, gateOpen: true });
    close(f.diag.loud, 0.5, 1e-9, 'the peaks of the last bar decide');
    let bar = 5;
    for (const [db, want] of [[-29, 0], [-11, 1], [-24.5, 0.15625], [-15.5, 0.84375]]) {
      feed(f, { from: bar++, bars: 1, db, clock });
      close(f.diag.loud, want, 1e-9, `a bar at ${db} dB`);
    }
    assert.equal(f.diag.levelRef, -20, 'bars more than 3 dB away are not learned');
  });

  test('a soft passage does not redefine the usual level; 16 such bars in a row do', () => {
    const f = new IntensityFollower({ analysis: analysis(80), stems: STEMS, instrumentStem: 'guitar' });
    const clock = { t: 0 };
    feed(f, { from: 0, bars: 4, db: -20, clock });
    feed(f, { from: 4, bars: 2, db: -22, clock });
    close(f.diag.levelRef, -20, 1e-9, 'bars within 3 dB are learned (median of 4 × −20, 2 × −22)');
    feed(f, { from: 6, bars: 8, db: -32, clock });
    assert.equal(f.diag.levelRef, -20, '8 soft bars (−12 dB) are left out of the usual level');
    assert.equal(f.diag.outBars, 7, 'the soft bars so far (the last one closes at the next bar)');
    assert.ok(f.intensity < 0.25, `I during the soft passage ${f.intensity}`);
    feed(f, { from: 14, bars: 10, db: -32, clock });
    close(f.diag.levelRef, -32, 1e-9, 'after 16 soft bars in a row the usual level is re-anchored');
  });

  test('the reference contour: half of the reference’s bar-level shape is taken out; half-active bars are compensated', () => {
    // Reference instrument level: −20 dB, but −26 dB in bars 8–11 (a quieter passage), and bar 12 active half the time
    // at −23 dB over the bar (−20 dB while it plays).
    const a = analysis(24, { rate: () => 4, active: (b) => (b === 12 ? 0.5 : 1) });
    a.intensity.stems = STEMS;
    a.intensity.barDb = STEMS.map((s) => (s === 'guitar' ? Array.from({ length: 24 }, (_, b) => (b >= 8 && b < 12 ? -26 : b === 12 ? -20 - 10 * Math.log10(2) : -20)) : Array(24).fill(-30)));
    assert.equal(INTENSITY.contourWeight, 0.5);
    const f = new IntensityFollower({ analysis: a, stems: STEMS, instrumentStem: 'guitar' });
    const clock = { t: 0 };
    feed(f, { from: 0, bars: 8, db: -18, clock });
    close(f.diag.levelRef, -18, 1e-9);
    // The player follows the quieter passage by −3 dB: half the reference's −6 dB → loud stays 0.5.
    feed(f, { from: 8, bars: 2, db: -21, clock });
    close(f.diag.loud, 0.5, 1e-9, 'following half the reference contour is "as usual"');
    // The same −3 dB where the reference is not quieter reads soft.
    feed(f, { from: 13, bars: 2, db: -21, clock });
    close(f.diag.loud, smoothstep(-9, 9, -3), 1e-9);
    // Bar 12 (half active): compensated to −20 dB while playing, so no contour there.
    feed(f, { from: 12, bars: 1, db: -18, clock });
    close(f.diag.loud, 0.5, 1e-9, 'the half-active bar is not mistaken for a quieter one');
    // Without barDb for the instrument stem, there is no contour.
    const g = new IntensityFollower({ analysis: analysis(24, { rate: () => 4 }), stems: STEMS, instrumentStem: 'guitar' });
    const c2 = { t: 0 };
    feed(g, { from: 0, bars: 8, db: -18, clock: c2 });
    feed(g, { from: 8, bars: 2, db: -21, clock: c2 });
    close(g.diag.loud, smoothstep(-9, 9, -3), 1e-9);
  });

  test('the raw level (FollowLevel.levelDb) is used only without gateDb; lp is not used', () => {
    const a = new IntensityFollower({ analysis: analysis(8) });
    const b = new IntensityFollower({ analysis: analysis(8) });
    for (let k = 0; k < 80; k++) {
      const x = 0.05 + k * 0.1;
      a.onLevel({ tCap: k * 0.1, x, gateDb: -20 + (k > 60 ? 6 : 0), levelDb: -3, lp: -2, onsetRate: 4, gateOpen: true });
      b.onLevel({ tCap: k * 0.1, x, levelDb: -20 + (k > 60 ? 6 : 0), lp: -40 - k, onsetRate: 4, gateOpen: true });
    }
    assert.equal(a.intensity, b.intensity);
    assert.ok(a.intensity > 0.5);
  });

  test('gate closed: I_raw is held, so I does not move', () => {
    const f = new IntensityFollower({ analysis: analysis(40) });
    const clock = { t: 0 };
    feed(f, { from: 0, bars: 4, db: -20, clock });
    feed(f, { from: 4, bars: 6, db: -26.5, clock }); // 6.5 dB below the usual level: left out of it, I → 0.23
    const before = f.intensity;
    const raw = f.diag.raw;
    close(before, raw, 0.01, 'converged');
    feed(f, { from: 10, bars: 4, db: -90, rate: 0, open: false, clock });
    assert.equal(f.diag.raw, raw, 'held');
    close(f.intensity, raw, Math.abs(before - raw) + 1e-12, 'I only continues toward the held I_raw');
  });

  test('with instrumentOnsetRate null, dense is 0.5 whatever the onset rate', () => {
    const f = new IntensityFollower({ analysis: analysis(20), stems: STEMS, instrumentStem: 'guitar' });
    assert.equal(f.hasReference, false);
    const clock = { t: 0 };
    feed(f, { from: 0, bars: 4, db: -20, rate: 2, clock });
    for (const rate of [0, 1, 6, 30]) {
      f.onLevel({ tCap: (clock.t += 0.1), x: 9, gateDb: -20, lp: -5, onsetRate: rate, gateOpen: true });
      assert.equal(f.diag.dense, 0.5, `rate ${rate}`);
    }
  });

  test('dense is live-relative (§9.5 ✱): (rate / refShape) / liveScale, refShape = refRate/refMed averaged over the live window', () => {
    // Reference: 4 onsets/s in bars 0–7, 8 in bars 8–15 (refMed 6); bar 14 tacet (activity 0).
    const a = analysis(16, { rate: (b) => (b < 8 ? 4 : b === 14 ? 0 : 8), active: (b) => (b === 14 ? 0 : 1) });
    const f = new IntensityFollower({ analysis: a, stems: STEMS, instrumentStem: 'guitar' });
    assert.equal(f.hasReference, true);
    close(f.diag.refMed, 4, 1e-12, 'median over the playing bars (8 × 4, 7 × 8)');
    const clock = { t: 0 };
    feed(f, { from: 0, bars: 1, db: -20, rate: 6, clock });
    assert.equal(f.diag.dense, 0.5, 'fewer than 2 live bars: neutral');
    feed(f, { from: 1, bars: 2, db: -20, rate: 6, clock });
    close(f.diag.liveScale, 6, 1e-12, 'bars 0–2 (reference shape 1): the scale is the live rate');
    close(f.diag.liveMed, 6, 1e-12, 'liveMed is the same value under its §9.5 name');
    // In bar 12 (window 23.9–25.9 s inside bars 11–12, reference 8): (12/6) / (8/4) = 1 → 0.5.
    f.onLevel({ tCap: (clock.t += 0.1), x: 25.9, gateDb: -20, lp: -5, onsetRate: 12, gateOpen: true });
    close(f.diag.dense, 0.5, 1e-12);
    // In bar 5 (reference 4): (12/6) / (4/4) = 2 → 1; (3/6) / 1 → 0.25.
    f.onLevel({ tCap: (clock.t += 0.1), x: 11.9, gateDb: -20, lp: -5, onsetRate: 12, gateOpen: true });
    close(f.diag.dense, 1, 1e-12);
    f.onLevel({ tCap: (clock.t += 0.1), x: 11.9, gateDb: -20, lp: -5, onsetRate: 3, gateOpen: true });
    close(f.diag.dense, 0.25, 1e-12);
    // Across the section change (window 15.0–17.0 s: half bar 7 at 4, half bar 8 at 8): shape (1 + 2)/2 = 1.5.
    f.onLevel({ tCap: (clock.t += 0.1), x: 17.0, gateDb: -20, lp: -5, onsetRate: 9, gateOpen: true });
    close(f.diag.dense, (9 / 6 / 1.5) / 2, 1e-12);
    // Where the reference does not play (bar 14), the player is compared with their own norm only: (9/6)/1.
    f.onLevel({ tCap: (clock.t += 0.1), x: 29.95, gateDb: -20, lp: -5, onsetRate: 9, gateOpen: true, rate: 0.01 });
    close(f.diag.dense, 0.75, 1e-12);
    // With only `bar` given, refRate[bar] is used.
    f.onLevel({ tCap: (clock.t += 0.1), bar: 3, gateDb: -20, lp: -5, onsetRate: 12, gateOpen: true });
    close(f.diag.dense, 1, 1e-12);
  });

  test('a player who follows the recording reads dense 0.5 in every section, whatever the section’s density', () => {
    // Reference: 4/s in bars 0–7 (the song's median), 8/s in bars 8–15, 2/s in bars 16–23, 4/s again from 24. The player
    // plays 2.5× the reference rate (R2's live/reference gap), reported over the live 2 s window, at the usual level.
    const ref = (b) => (b < 8 ? 4 : b < 16 ? 8 : b < 24 ? 2 : 4);
    const a = analysis(32, { rate: ref, active: () => 1 });
    const f = new IntensityFollower({ analysis: a, stems: STEMS, instrumentStem: 'guitar' });
    close(f.diag.refMed, 4, 1e-12);
    /**
     * The live rate over the 2 s window ending at x: k × the reference, × factor from bar `from` on (time-weighted; in
     * the first 2 s of the stream over the time so far, as R2's LiveFrontEnd reports it).
     */
    const windowRate = (x, k = 2.5, from = Infinity, factor = 1) => {
      let r = 0;
      for (let b = Math.max(0, Math.floor((x - 2) / BAR)); b * BAR < x; b++) {
        const d = Math.min(x, (b + 1) * BAR) - Math.max(x - 2, b * BAR);
        if (d > 0) r += d * k * ref(b) * (b >= from ? factor : 1);
      }
      return r / Math.min(2, x);
    };
    const clock = { t: 0 };
    /** dense per bar (mean over its samples) and the levels taken at its bar line */
    const dense = [];
    const levels = [];
    const play = (from, to, o = {}) => {
      for (let b = from; b < to; b++) {
        levels[b] = f.targetsForBar(b).level;
        let sum = 0;
        for (let k = 0; k < 20; k++) {
          const x = b * BAR + k * 0.1 + 0.05;
          f.onLevel({ tCap: (clock.t += 0.1), x, gateDb: -20, lp: -5, onsetRate: windowRate(x, 2.5, o.from, o.factor), gateOpen: true });
          sum += f.diag.dense;
        }
        dense[b] = sum / 20;
      }
    };
    play(0, 32);
    for (let b = 2; b < 32; b++) close(dense[b], 0.5, 1e-9, `bar ${b} (reference ${ref(b)}/s)`);
    close(f.diag.liveScale, 10, 1e-9, 'the live scale: 2.5 × the reference median');
    assert.deepEqual(levels.filter((l) => l !== 'mid'), [], 'the band keeps the normal mix');
    close(f.intensity, 0.5, 1e-9);

    // 1.5× the recording's density from bar 8 (the dense section) on: 0.75 at first; liveScale has no outlier rule
    // (a change of technique moves the live/reference ratio by about 3×), so the 8-bar window learns a lasting
    // density change: bar 8 (its window still half in bar 7) and 3 more bars give the median halfway; 6 of 8 → 0.5.
    const g = new IntensityFollower({ analysis: a, stems: STEMS, instrumentStem: 'guitar' });
    const c2 = { t: 0 };
    const d2 = [];
    for (let b = 0; b < 16; b++) {
      let sum = 0;
      for (let k = 0; k < 20; k++) {
        const x = b * BAR + k * 0.1 + 0.05;
        g.onLevel({ tCap: (c2.t += 0.1), x, gateDb: -20, lp: -5, onsetRate: windowRate(x, 2.5, 8, 1.5), gateOpen: true });
        sum += g.diag.dense;
      }
      d2[b] = sum / 20;
    }
    for (const b of [9, 10, 11]) close(d2[b], 0.75, 1e-9, `bar ${b}: 1.5× the recording`);
    assert.ok(d2[12] > 0.6 && d2[12] < 0.7, `bar 12: the window half learned (${d2[12]})`);
    close(d2[14], 0.5, 1e-9, 'bar 14: the density is learned');
    close(g.diag.liveScale, 15, 1e-9);
  });

  test('resetLevel goes back to mid and keeps I; reset forgets everything', () => {
    const f = new IntensityFollower({ analysis: analysis(20), stems: STEMS, instrumentStem: 'guitar' });
    const clock = { t: 0 };
    feed(f, { from: 0, bars: 4, db: -20, clock });
    feed(f, { from: 4, bars: 3, db: -40, clock });
    assert.equal(f.targetsForBar(7).level, 'low');
    const I = f.intensity;
    f.resetLevel();
    assert.equal(f.level, 'mid');
    assert.equal(f.intensity, I);
    f.reset();
    assert.equal(f.intensity, INTENSITY.initial);
    assert.equal(f.diag.levelBars, 0);
  });
});

describe('measured on R2’s Karplus-Strong fixture through the real LiveFrontEnd (§9.5 refinement)', () => {
  test('as played: mid (≤ 2 bars off); −9 dB reads low and +6 dB high from the passage’s third bar line; §9.5’s lp-based loud saturates', async () => {
    const { makeFixture, fixtureGrid, SR, BAR_S } = await import('../fixtures/ks-guitar.mjs');
    const { LiveFrontEnd } = await import('../../js/follow/follower.js');
    const { computeReference } = await import('../../js/follow/reference.js');
    const { barLevelsDb } = await import('../../js/analysis/intensity.js');
    const fx = makeFixture('steady', { headphones: true });
    const g = fixtureGrid(fx.ref.length / SR);
    const ref = computeReference(fx.ref, { sr: SR, grid: g });
    // As stage B builds it: per-bar onset rate and activity from the reference, barDb from the instrument stem (S5).
    const refDb = barLevelsDb(fx.ref, { bars: g.bars, duration: fx.ref.length / SR }, { sampleRate: SR });
    const a = { bars: g.bars, intensity: { stems: STEMS, barDb: STEMS.map((s) => (s === 'guitar' ? refDb : refDb.map(() => -30))), instrumentOnsetRate: Array.from(ref.instrumentOnsetRate), instrumentActiveFrac: Array.from(ref.instrumentActiveFrac) } };
    const guitar = Float32Array.from(fx.live, (v, k) => v - fx.liveBleed[k]);
    /** Bars 8–15 (the chorus) at `gainDb`; returns per bar the level the band takes at its bar line, and stats. */
    const take = (gainDb) => {
      const live = new Float32Array(guitar.length);
      const g8 = 10 ** (gainDb / 20);
      for (let k = 0; k < live.length; k++) {
        const bar = Math.floor(fx.gtRefSec(k / SR) / BAR_S);
        live[k] = guitar[k] * (bar >= 8 && bar < 16 ? g8 : 1) + fx.liveBleed[k];
      }
      const fe = new LiveFrontEnd({ sr: SR });
      const f = new IntensityFollower({ analysis: a, stems: STEMS, instrumentStem: 'guitar' });
      const level = [];
      const specLoud = [];
      let n = 0;
      let lastBar = -1;
      const onFrame = () => {
        if (++n % 5) return;
        const l = fe.level();
        const x = fx.gtRefSec(l.tCap);
        if (!Number.isFinite(x)) return;
        const bar = Math.floor(x / BAR_S);
        if (bar !== lastBar) { level[bar] = f.targetsForBar(bar).level; lastBar = bar; }
        f.onLevel({ ...l, x });
        if (l.gateOpen && bar >= 2 && bar < 16) specLoud.push(smoothstep(l.lp - 18, l.lp - 3, l.gateDb));
      };
      for (let at = 0; at < live.length; at += 4096) {
        const m = Math.min(4096, live.length - at);
        fe.push(at, live.subarray(at, at + m), fx.back.subarray(at, at + m), { frame: onFrame }, m);
      }
      return { level, specLoud };
    };
    const normal = take(0);
    const played = normal.level.filter((l, b) => l && b < 37);
    assert.deepEqual(normal.level.slice(0, 18), Array(18).fill('mid'), `steady verse, chorus and bridge start: ${normal.level.slice(0, 18)}`);
    assert.ok(played.filter((l) => l !== 'mid').length <= 2, `as played: at most 2 bars off mid (${normal.level})`);
    const specMean = normal.specLoud.reduce((s, v) => s + v, 0) / normal.specLoud.length;
    assert.ok(specMean > 0.95, `§9.5's smoothstep(lp − 18, lp − 3, level) is ≈ 1 while strumming steadily: mean ${specMean.toFixed(3)}`);
    const soft = take(-9);
    assert.deepEqual(soft.level.slice(0, 10), Array(10).fill('mid'), `before and at the start of the soft chorus: ${soft.level.slice(0, 10)}`);
    assert.deepEqual(soft.level.slice(10, 17), Array(7).fill('low'), `soft chorus from its third bar: ${soft.level.slice(10, 17)}`);
    assert.equal(soft.level[17], 'mid', 'back to mid after it');
    const loud = take(6);
    assert.deepEqual(loud.level.slice(0, 10), Array(10).fill('mid'), `loud chorus, first 2 bars: ${loud.level.slice(0, 10)}`);
    assert.deepEqual(loud.level.slice(10, 16), Array(6).fill('high'), `loud chorus from its third bar: ${loud.level.slice(10, 16)}`);
  });
});
