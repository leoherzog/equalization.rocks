// Synthetic per-instrument follow (instruments round, D36): the bass, keys, vocals and drums drift takes
// that tools/make-test-song.py re-synthesises for `basic` (another timbre on the `drift` curve, live/song tempo
// 1.0 → 1.05 → 0.97, 12 ms onset jitter), followed offline against a reference built from the song's truth stem
// with that stem's profile: instrumentStem('htdemucs6s', inst), so keys follow the `piano` stem with the default
// profile. The run is the real-song suite's (test/realsongs/follow-eval.mjs): headphones (no bleed term), x0 = 0,
// 128-sample chunks, scored by its scoreUpdates against live-truth-<inst>-drift.json (gate-open frames from the
// entry, last 4 s excluded). ARCHITECTURE §13.3 and §13.5 as built describe the takes and this test, §8.3 as built
// its measured values.
//
// Skipped unless SESSION_TESTSONGS is set: the takes are generated, not in the repository. Prints a JSON summary.
//
//   SESSION_TESTSONGS=$S/testsongs node --test test/unit/instrument-follow.test.mjs

import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { computeReference } from '../../js/follow/reference.js';
import { Follower } from '../../js/follow/follower.js';
import { decodeWav } from '../../js/dsp/wav.js';
import { monoMean } from '../../js/dsp/resample.js';
import { instrumentStem } from '../../js/contracts/stems.js';
import { scoreUpdates } from '../realsongs/follow-eval.mjs';

const SR = 44100;
const MODEL = 'htdemucs6s';

/**
 * Floors fixed before the first measurement (instruments round, D36): the thresholds below, set from that
 * measurement, may only be stricter, and a missed floor is reported, never lowered.
 */
const FLOOR = Object.freeze({ withinClick: 0.97, longestOffS: 2, within100ms: 0.85 });

/**
 * Thresholds: the first measurement (in the comments; seed 1) minus 2 points, never below the floors; the longest
 * off stays at its floor. Keys' within-100 ms share is printed only: whole-bar decaying chords give the follower
 * one onset per bar (measured 62.6 %, median 61.5 ms). With default-profile references bass measured 77.9 % and
 * drums 90.8 % within 100 ms, so these thresholds also guard the stem profiles. Vocals' within-100 ms share barely
 * moves without its profile (95.8 %), so its gate-open share guards the profile's numbers: the −30/−36 dB gate opens
 * on the soft syllables and phrase tails the default gate leaves shut (measured 64.03 %; 61.42 % with the `vocals` id
 * kept and the default numbers).
 * @type {Readonly<Record<string, {withinClick: number, within100ms: number|null, longestOffS: number, gateOpenShare: number|null}>>}
 */
const T = Object.freeze({
  bass: { withinClick: 0.98, within100ms: 0.873, longestOffS: FLOOR.longestOffS, gateOpenShare: null }, // 100 %, 89.3 %, 0 s
  keys: { withinClick: 0.98, within100ms: null, longestOffS: FLOOR.longestOffS, gateOpenShare: null }, // 100 %, (62.6 %), 0.1 s
  vocals: { withinClick: FLOOR.withinClick, within100ms: 0.9472, longestOffS: FLOOR.longestOffS, gateOpenShare: 0.6203 }, // 98.99 %, 96.72 %, 0.42 s, 64.03 %
  drums: { withinClick: 0.98, within100ms: 0.98, longestOffS: FLOOR.longestOffS, gateOpenShare: null }, // 100 %, 100 %, 0 s
});
for (const th of Object.values(T)) {
  if (th.withinClick < FLOOR.withinClick || (th.within100ms !== null && th.within100ms < FLOOR.within100ms) || th.longestOffS > FLOOR.longestOffS) {
    throw new Error('instrument-follow: a threshold is below its floor');
  }
}

/** @type {Record<string, any>} */
const summary = {};

after(() => {
  if (Object.keys(summary).length) process.stdout.write(`instrument-follow summary ${JSON.stringify(summary)}\n`);
});

/**
 * Follow one live take from x0 = 0 with follow-eval's configuration, in 128-sample chunks with a silent backing tap.
 * @param {Follower} f @param {Float32Array} live
 */
function followTake(f, live) {
  f.configure({ rtFrames: 0, bleedG: null, noiseFloorDb: null, coarse: 'lost-only', tempoAdapt: false, adaptBleed: false });
  f.start({ runId: 1, x0: 0, a0: 0, tStart: 0 });
  const back = new Float32Array(128);
  /** @type {import('../../js/contracts/types.js').FollowerUpdate[]} */
  const ups = [];
  for (let at = 0; at < live.length; at += 128) {
    const n = Math.min(128, live.length - at);
    for (const u of f.push(at, live.subarray(at, at + n), back.subarray(0, n))) ups.push(u);
  }
  return ups;
}

const SONGS = process.env.SESSION_TESTSONGS;
const dir = SONGS ? path.join(SONGS, 'basic') : null;

describe('synthetic per-instrument drift takes (`basic`, truth-stem reference, the stem profile)', () => {
  for (const inst of /** @type {const} */ (['bass', 'keys', 'vocals', 'drums'])) {
    const need = [`live-${inst}-drift.wav`, `live-truth-${inst}-drift.json`, `stems/${inst}.wav`, 'truth-analysis.json'];
    const missing = dir ? need.find((f) => !existsSync(path.join(dir, f))) : null;
    const skip = !dir ? 'SESSION_TESTSONGS is not set' : missing ? `no ${path.join(dir, missing)} (make it with tools/make-test-song.py --song basic)` : false;
    if (skip && dir) console.warn(`instrument-follow: skipping ${inst}: ${skip}`);
    const th = T[inst];
    const pct = (/** @type {number} */ v) => +(100 * v).toFixed(2);
    const name = `${inst}: ≥ ${pct(th.withinClick)} % within a click, ${th.within100ms === null ? 'within 100 ms printed' : `≥ ${pct(th.within100ms)} % within 100 ms`}, longest off ≤ ${th.longestOffS} s`
      + (th.gateOpenShare === null ? '' : `, gate open ≥ ${pct(th.gateOpenShare)} %`);
    test(name, { skip }, () => {
      const d = /** @type {string} */ (dir);
      const analysis = JSON.parse(readFileSync(path.join(d, 'truth-analysis.json'), 'utf8'));
      const stem = instrumentStem(MODEL, inst);
      const ref = computeReference(monoMean(decodeWav(readFileSync(path.join(d, 'stems', `${inst}.wav`))).channels),
        { sr: SR, grid: analysis, modelId: MODEL, stem, createdAt: '2026-12-07T00:00:00.000Z' });
      const lt = JSON.parse(readFileSync(path.join(d, `live-truth-${inst}-drift.json`), 'utf8'));
      assert.equal(lt.instrument, inst);
      const w = decodeWav(readFileSync(path.join(d, `live-${inst}-drift.wav`)));
      assert.equal(w.sampleRate, SR);
      const live = monoMean(w.channels);
      const beats = analysis.beats;
      const clickS = (beats[beats.length - 1] - beats[0]) / (beats.length - 1);
      const f = new Follower({ ref, grid: analysis, sr: SR });
      const sc = scoreUpdates(followTake(f, live), lt, clickS, live.length / SR);
      summary[inst] = {
        stem, profile: f.profile.id, frames: sc.frames, gateOpenShare: +sc.gateOpenShare.toFixed(4),
        withinClick: +sc.withinClick.toFixed(4), within100ms: +sc.within100ms.toFixed(4), medianMs: +sc.medianMs.toFixed(1),
        p95Ms: +sc.p95Ms.toFixed(1), longestOffClickS: +sc.longestOffClickS.toFixed(2), relocations: f.relocations,
      };
      assert.equal(f.profile.id, inst === 'keys' ? 'default' : inst, 'the reference header carries the stem profile');
      assert.ok(sc.frames > 1000, `${inst}: ${sc.frames} scored frames`);
      assert.ok(sc.withinClick >= th.withinClick, `${inst}: ${(100 * sc.withinClick).toFixed(2)} % within a click < ${pct(th.withinClick)} %`);
      if (th.within100ms !== null) assert.ok(sc.within100ms >= th.within100ms, `${inst}: ${(100 * sc.within100ms).toFixed(2)} % within 100 ms < ${pct(th.within100ms)} %`);
      assert.ok(sc.longestOffClickS <= th.longestOffS, `${inst}: TRACK/SETTLE ${sc.longestOffClickS.toFixed(2)} s more than a click off > ${th.longestOffS} s`);
      if (th.gateOpenShare !== null) assert.ok(sc.gateOpenShare >= th.gateOpenShare, `${inst}: the gate is open on ${(100 * sc.gateOpenShare).toFixed(2)} % of the frames from the entry < ${pct(th.gateOpenShare)} %`);
    });
  }
});
