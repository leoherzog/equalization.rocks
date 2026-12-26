// Follower self-test, Tier A [GF §10.1] (ARCHITECTURE.md §10.4):
// deterministic Karplus-Strong fixtures streamed through the same modules the worker uses, with
// GF's thresholds; the headphones, estimated-bleed, x0 = 40 s and post-pause variants; the §8.3 edge
// rules; live-versus-replay determinism; per-frame cost. Relock: a wrong lock inside
// a long `inst` span, a break the live part does not resemble, the TRACK cross-check, the multi-part song
// `parts` ($SESSION_TESTSONGS) and the real song ($SESSION_REALSONGS); the last two skip, with a reason,
// when their files are not there. Prints a JSON summary (also written to $S/results/follower-selftest.json
// when S is set).
//
//   node --test test/unit/follower-selftest.test.mjs

import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { makeFixture, fixtureGrid, makeTempoMap, equivalents, makeRng, SR } from '../fixtures/ks-guitar.mjs';
import { computeReference, decodeRef, encodeRef } from '../../js/follow/reference.js';
import { decodeWav } from '../../js/dsp/wav.js';
import { monoMean } from '../../js/dsp/resample.js';
import { PCM_SCALE, ANALYSIS_VERSION } from '../../js/contracts/constants.js';
import { runFollowerRef } from '../../js/analysis/stage-b.js';
import { Follower, LiveFrontEnd, frames, encodeSnapshot, decodeSnapshot } from '../../js/follow/follower.js';
import { estimateBleedGain, residualFloorDb } from '../../js/follow/gate.js';
import { RunningPercentile } from '../../js/dsp/stats.js';
import { validateFollowerUpdate } from '../../js/contracts/schema.js';
import { songImports, importSkipReason, truthBeatPeriod } from '../realsongs/songs.mjs';
import { FOLLOW_DEFAULTS } from '../../js/follow/profile.js';
import { bassPart, partGrid } from '../fixtures/band-parts.mjs';

/** GF §10.1 acceptance thresholds (active frames, last 4 s excluded, 1 beat = 500 ms). */
const T = Object.freeze({
  steady: { medMs: 30, le100: 0.95, leBeat: 0.99 },
  drift: { medMs: 30, le100: 0.9, leBeat: 0.97 },
  step: { medMs: 50, le100: 0.6, leBeat: 0.85 },
  jumpCued: { medMs: 30, le100: 0.9, leBeat: 0.97, recoverS: 0.5 },
  jumpUncued: { leBeat: 0.8, firstRelocS: 6, recoverS: 12 },
});
const BEAT_MS = 500;
const RT_FRAMES = 2646; // 60 ms, for the edge tests

/** @type {Record<string, any>} */
const summary = { fixtures: {}, edges: {}, determinism: {}, cost: {} };
/** @type {{ref: any, grid: any}} */
const shared = { ref: null, grid: null };

before(() => {
  const fx = makeFixture('steady');
  shared.grid = fixtureGrid(fx.ref.length / SR);
  shared.ref = computeReference(fx.ref, { sr: SR, grid: shared.grid, createdAt: '2026-12-06T00:00:00.000Z', stem: 'guitar', modelId: 'fixture' });
});

after(() => {
  const json = JSON.stringify(summary, null, 1);
  process.stdout.write(`follower-selftest summary ${json}\n`);
  const S = process.env.S;
  if (S) {
    const dir = path.join(S, 'results');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'follower-selftest.json'), json);
  }
});

/** A follower on the shared reference. */
function newFollower() {
  return new Follower({ ref: shared.ref, grid: shared.grid, sr: SR });
}

/**
 * Stream a fixture through a follower.
 * @param {ReturnType<typeof makeFixture>} fx
 * @param {{bleedG?: number[]|null, noiseFloorDb?: number|null, rtFrames?: number, startAt?: number, x0?: number, a0?: number, chunk?: number,
 *          at?: {t: number, fn: (f: Follower) => void}[], follower?: Follower}} [o]
 */
function stream(fx, o = {}) {
  const f = o.follower ?? newFollower();
  const NB = f.frontEnd.NB;
  f.configure({ rtFrames: o.rtFrames ?? 0, bleedG: o.bleedG === undefined ? new Array(NB).fill(1.5) : o.bleedG, noiseFloorDb: o.noiseFloorDb ?? null, coarse: 'lost-only', tempoAdapt: false, adaptBleed: false });
  const startAt = o.startAt ?? 0;
  const actions = [...(o.at ?? [])].sort((a, b) => a.t - b.t);
  let started = false;
  const chunk = o.chunk ?? 128;
  /** @type {import('../../js/contracts/types.js').FollowerUpdate[]} */
  const ups = [];
  for (let at = 0; at < fx.live.length; at += chunk) {
    const t = at / SR;
    if (!started && t >= startAt) {
      f.start({ runId: 1, x0: o.x0 ?? 0, a0: o.a0 ?? 0, tStart: startAt });
      started = true;
    }
    while (actions.length && actions[0].t <= t) /** @type {any} */ (actions.shift()).fn(f);
    const n = Math.min(chunk, fx.live.length - at);
    for (const u of f.push(at, fx.live.subarray(at, at + n), fx.back.subarray(at, at + n))) ups.push(u);
  }
  return { f, ups };
}

/**
 * Alignment metrics over gate-open frames, excluding the last 4 s (and frames before `from`).
 * @param {ReturnType<typeof makeFixture>} fx
 * @param {import('../../js/contracts/types.js').FollowerUpdate[]} ups
 * @param {{equiv?: boolean, from?: number}} [o]
 */
function metrics(fx, ups, { equiv = false, from = -Infinity } = {}) {
  const tEnd = (fx.live.length - 1) / SR;
  /** @type {{t: number, e: number}[]} */
  const rows = [];
  for (const u of ups) {
    if (!u.gateOpen || u.tCap >= tEnd - 4 || u.tCap < from) continue;
    const gt = fx.gtRefSec(u.tCap);
    if (!Number.isFinite(gt)) continue;
    const e = equiv ? Math.min(...equivalents(gt).map((g) => Math.abs(u.refSec - g))) : Math.abs(u.refSec - gt);
    rows.push({ t: u.tCap, e: e * 1000 });
  }
  const errs = rows.map((r) => r.e).sort((a, b) => a - b);
  const q = (/** @type {number} */ p) => errs[Math.min(errs.length - 1, Math.floor(p * errs.length))];
  return {
    rows,
    n: errs.length,
    medMs: q(0.5),
    meanMs: errs.reduce((a, b) => a + b, 0) / errs.length,
    p95Ms: q(0.95),
    le50: errs.filter((e) => e <= 50).length / errs.length,
    le100: errs.filter((e) => e <= 100).length / errs.length,
    leBeat: errs.filter((e) => e <= BEAT_MS).length / errs.length,
  };
}

/**
 * Time to recover after tj: the first gate-open frame from which |e| ≤ 1 beat holds for 2 s.
 * @param {{t: number, e: number}[]} rows
 * @param {number} tj
 */
function recovery(rows, tj) {
  const after = rows.filter((r) => r.t > tj);
  for (let k = 0; k < after.length; k++) {
    let ok = true;
    for (let m = k; m < after.length && after[m].t <= after[k].t + 2; m++) if (after[m].e > BEAT_MS) { ok = false; break; }
    if (ok) return after[k].t - tj;
  }
  return Infinity;
}

/** @param {object} m */
function round(m) {
  /** @type {Record<string, any>} */
  const o = {};
  for (const [k, v] of Object.entries(m)) if (typeof v === 'number') o[k] = Math.round(v * 1000) / 1000;
  return o;
}

/**
 * @param {string} name
 * @param {ReturnType<typeof metrics>} m
 * @param {{medMs?: number, le100?: number, leBeat?: number}} th
 */
function checkThresholds(name, m, th) {
  assert.ok(m.n > 500, `${name}: ${m.n} evaluated frames`);
  if (th.medMs !== undefined) assert.ok(m.medMs <= th.medMs, `${name}: median ${m.medMs} ms > ${th.medMs}`);
  if (th.le100 !== undefined) assert.ok(m.le100 >= th.le100, `${name}: ≤ 100 ms ${(100 * m.le100).toFixed(1)} % < ${100 * th.le100} %`);
  if (th.leBeat !== undefined) assert.ok(m.leBeat >= th.leBeat, `${name}: ≤ 1 beat ${(100 * m.leBeat).toFixed(1)} % < ${100 * th.leBeat} %`);
}

// Live time of the end of the first chorus in the jump fixture (live bar 16; tempo 1.05 after beat 40).
const TJ = makeTempoMap((b) => (b < 40 ? 1.0 : 1.05), 184).beatToTime(64);

/** @param {number} sendAt @param {number} [tBar] */
function againEdge(sendAt, tBar = TJ) {
  return { t: sendAt, fn: (/** @type {Follower} */ f) => f.edge({ id: 'again-1', kind: 'again', cutX: 32, landX: 16, xfadeS: 0.03, quality: 1, stemPolicy: {}, status: 'committed', tIn: tBar - 0.015, tOut: tBar + 0.015, tBar, aCut: 32, runId: 1 }) };
}

// =============================================================================================
describe('Tier A fixtures (GF §10.1 thresholds)', () => {
  for (const name of /** @type {const} */ (['steady', 'drift', 'step'])) {
    test(`${name}: thresholds and 0 relocations`, () => {
      const fx = makeFixture(name);
      const { f, ups } = stream(fx);
      const m = metrics(fx, ups);
      // Confidence (GF §5.3 with confQ0 = 1.75): high on accurate TRACK frames, so the controller's c ≥ 0.5 gates
      // (κ_meas, seeks) open while tracking is right, and low where the follower is more than a beat off.
      const track = ups.filter((u) => u.state === 'TRACK' && u.gateOpen && Number.isFinite(fx.gtRefSec(u.tCap)));
      const err = (/** @type {any} */ u) => Math.abs(u.refSec - fx.gtRefSec(u.tCap));
      const acc = track.filter((u) => err(u) <= 0.1);
      const off = track.filter((u) => err(u) > 0.5);
      const conf = {
        accurateConfGe05: acc.filter((u) => u.conf >= 0.5).length / acc.length,
        offConfGe05: off.length ? off.filter((u) => u.conf >= 0.5).length / off.length : null,
        offFrames: off.length,
        kappaMeasShare: track.filter((u) => u.kappaMeas !== null).length / track.length,
      };
      summary.fixtures[name] = { ...round(m), relocations: f.relocations, rows: undefined, conf: round(conf) };
      checkThresholds(name, m, T[name]);
      assert.equal(f.relocations, 0, `${name}: false relocations`);
      assert.ok(conf.accurateConfGe05 >= 0.7, `${name}: c ≥ 0.5 on ${(100 * conf.accurateConfGe05).toFixed(1)} % of accurate TRACK frames`);
      assert.ok(conf.kappaMeasShare >= 0.6, `${name}: κ_meas on ${(100 * conf.kappaMeasShare).toFixed(1)} % of TRACK frames`);
      if (off.length >= 100) assert.ok(/** @type {number} */ (conf.offConfGe05) <= 0.1, `${name}: c ≥ 0.5 on ${(100 * /** @type {number} */ (conf.offConfGe05)).toFixed(1)} % of frames more than a beat off`);
      // Every update is a valid FollowerUpdate, one per frame.
      for (const u of ups.slice(0, 200)) assert.deepEqual(validateFollowerUpdate(u), []);
      for (let k = 1; k < ups.length; k++) assert.equal(ups[k].frame, ups[k - 1].frame + 1);
    });
  }

  test('jump, cued: thresholds, recovery ≤ 0.5 s, 0 relocations', () => {
    const fx = makeFixture('jump');
    const { f, ups } = stream(fx, { at: [againEdge(TJ - 2)] });
    const m = metrics(fx, ups, { equiv: true });
    const rec = recovery(m.rows, TJ);
    summary.fixtures.jumpCued = { ...round(m), recoverS: rec, relocations: f.relocations, edge: f.edgeLog[0] };
    checkThresholds('jump cued', m, T.jumpCued);
    assert.ok(rec <= T.jumpCued.recoverS, `recovery ${rec} s`);
    assert.equal(f.relocations, 0);
    assert.equal(f.edgeLog.length, 1);
    assert.equal(f.edgeLog[0].mode, 'position');
  });

  test('jump, uncued: ≥ 80 % within 1 beat, first relocation ≤ 6 s, recovery ≤ 12 s', () => {
    const fx = makeFixture('jump');
    const { f, ups } = stream(fx);
    const m = metrics(fx, ups, { equiv: true });
    const rel = f.diag.filter((d) => d.kind === 'relocate');
    const first = rel.length ? rel[0].frame / 50 - TJ : Infinity;
    const rec = recovery(m.rows, TJ);
    summary.fixtures.jumpUncued = { ...round(m), firstRelocS: first, recoverS: rec, relocations: rel.length };
    checkThresholds('jump uncued', m, T.jumpUncued);
    assert.ok(first > 0 && first <= T.jumpUncued.firstRelocS, `first relocation ${first} s after the jump`);
    assert.ok(rec <= T.jumpUncued.recoverS, `recovery ${rec} s`);
  });

  test('headphones (no bleed, no bleed term): steady thresholds', () => {
    const fx = makeFixture('steady', { headphones: true });
    const { f, ups } = stream(fx, { bleedG: null });
    const m = metrics(fx, ups);
    summary.fixtures.headphones = { ...round(m), relocations: f.relocations };
    checkThresholds('headphones', m, T.steady);
    assert.equal(f.relocations, 0);
  });

  test('the noise floor of 2 s of silence, with headphones (§10.1): no score falls, and at 20 dB it saves the run', () => {
    const noise = (/** @type {number} */ n, /** @type {number} */ rms, /** @type {number} */ seed) => {
      const { normal } = makeRng(seed);
      return Float32Array.from({ length: n }, () => rms * normal());
    };
    for (const [name, snrDb] of /** @type {['steady'|'drift'|'step', number][]} */ ([['steady', Infinity], ['drift', 30], ['steady', 20], ['drift', 20], ['step', 20]])) {
      const fx = makeFixture(name, { headphones: true });
      const rms = Math.sqrt(fx.live.reduce((s, v) => s + v * v, 0) / fx.live.length) * 10 ** (-snrDb / 20);
      noise(fx.live.length, rms, 5).forEach((v, i) => { fx.live[i] += v; });
      // As fol/estimate-bleed measures it.
      const room = noise(2 * SR, rms, 9);
      /** @type {Float32Array[]} */ const El = [];
      /** @type {Float32Array[]} */ const Eb = [];
      new LiveFrontEnd({ sr: SR }).push(0, room, new Float32Array(room.length), { frame: (r) => { El.push(r.E); Eb.push(r.Eback); } });
      const noiseFloorDb = residualFloorDb(El, Eb, estimateBleedGain(El, Eb, 0), 0);
      const [without, withIt] = [null, noiseFloorDb].map((floor) => metrics(fx, stream(fx, { bleedG: null, noiseFloorDb: floor }).ups));
      summary.fixtures[`noiseFloor.${name}.${snrDb}`] = { noiseFloorDb: Math.round(noiseFloorDb), without: round(without), withIt: round(withIt) };
      assert.ok(withIt.le100 >= without.le100 && withIt.leBeat >= without.leBeat, `${name} at ${snrDb} dB: ${JSON.stringify([round(without), round(withIt)])}`);
      if (snrDb === 20) assert.ok(without.leBeat < 0.9 && withIt.leBeat > 0.9, `${name} at 20 dB: ${without.leBeat} -> ${withIt.leBeat}`);
    }
  });

  test('estimated bleed (G from a 5 s "guitar muted" segment): report', () => {
    const fx = makeFixture('steady', { backLevel: 1.0 });
    const fe = new LiveFrontEnd({ sr: SR });
    /** @type {Float32Array[]} */
    const El = [];
    /** @type {Float32Array[]} */
    const Eb = [];
    const cal = /** @type {{live: Float32Array, back: Float32Array}} */ (fx.calib);
    fe.push(0, cal.live, cal.back, { frame: (r) => { El.push(r.E); Eb.push(r.Eback); } });
    const G = Array.from(estimateBleedGain(El, Eb, 0));
    const { f, ups } = stream(fx, { bleedG: G });
    const m = metrics(fx, ups);
    summary.fixtures.estimatedBleed = { ...round(m), relocations: f.relocations, medianG: [...G].sort((a, b) => a - b)[38] };
    assert.ok(m.n > 500);
  });

  test('start at x0 = 40 s: steady thresholds from 3 s after the first strum', () => {
    const fx = makeFixture('steady', { startBar: 20 });
    const { f, ups } = stream(fx, { x0: 40 });
    const firstStrum = fx.liveOnsets[0][1];
    const m = metrics(fx, ups, { from: firstStrum + 3 });
    summary.fixtures.x0At40 = { ...round(m), relocations: f.relocations, firstStrum };
    checkThresholds('x0 = 40 s', m, T.steady);
    assert.equal(f.relocations, 0);
    assert.equal(ups[0].refFrame, frames(40));
  });

  test('fol/start pre-seeds the live onset scale with the reference\'s own history at x0 and never resets the extractors', () => {
    // The history is the reference's causal one at frames(x0) (≤ 500 frames, none borrowed from
    // later), so both sides scale alike right after an intro tacet.
    const fx = makeFixture('steady', { prefixS: 20 });
    const raw = shared.ref.onsetRaw;
    const floor = /** @type {any} */ (shared.ref.meta).onsetScaleFloor;
    assert.ok(Number.isFinite(floor) && floor > 1e-3, `the shared reference has a floor (${floor})`);
    /** @param {Float32Array|number[]} a */
    const p95 = (a) => Float64Array.from(a).sort()[Math.round(0.95 * (a.length - 1))];
    for (const x0 of [40, 3]) {
      const f = new Follower({ ref: shared.ref, grid: shared.grid, sr: SR });
      f.configure({ rtFrames: 0, bleedG: new Array(77).fill(1.5) });
      const pre = 20 * SR;
      for (let at = 0; at < pre; at += 882) f.push(at, fx.live.subarray(at, at + 882), fx.back.subarray(at, at + 882));
      const live = f.frontEnd.live;
      const framesBefore = live.frames;
      const idleScale = live.currentScale();
      f.start({ runId: 1, x0, a0: 0, tStart: 20 });
      const ups = f.push(pre, fx.live.subarray(pre, pre + 882), fx.back.subarray(pre, pre + 882));
      assert.equal(ups.length, 1);
      assert.equal(live.frames, framesBefore + 1, 'the extractor keeps running through the start');
      const j = frames(x0);
      const win = raw.subarray(Math.max(0, j - 500), j);
      // The seed replaces the history after the start frame was processed: the history is exactly `win`.
      assert.equal(live.hist.filled, win.length, `x0 ${x0}: ${live.hist.filled} history entries, want ${win.length}`);
      const rp = new RunningPercentile({ window: 500 });
      rp.seed(win);
      const want = Math.max(rp.value(0.95), floor);
      // The scale now comes from the reference window, not the 20 s of noise.
      assert.ok(Math.abs(live.currentScale() / want - 1) < 1e-9, `x0 ${x0}: scale ${live.currentScale()} vs ${want}`);
      assert.ok(Math.abs(rp.value(0.95) / p95(win) - 1) < 0.08, `the histogram p95 of the window is its p95 (${rp.value(0.95)} vs ${p95(win)})`);
      summary.fixtures[`preseedX0_${x0}`] = { idleScale, seededScale: live.currentScale(), want, window: [Math.max(0, j - 500), j] };
    }
  });

  test('start after a 20 s silent pause (extractors running IDLE): steady thresholds from 3 s after the first strum', () => {
    const fx = makeFixture('steady', { prefixS: 20 });
    const { f, ups } = stream(fx, { startAt: 20 });
    const firstStrum = fx.liveOnsets[0][1];
    const m = metrics(fx, ups, { from: firstStrum + 3 });
    summary.fixtures.postPause = { ...round(m), relocations: f.relocations, firstStrum };
    checkThresholds('post-pause', m, T.steady);
    assert.equal(f.relocations, 0);
    // fol/start takes effect at the next frame to complete: its window ends just after the 20 s start.
    const winEnd = ups[0].tCap + 2048 / SR;
    assert.ok(winEnd > 20 && winEnd - 882 / SR <= 20 + 128 / SR, `first update window ends at ${winEnd}`);
  });
});

// =============================================================================================
describe('edges (§8.3)', () => {
  test('a cued jump fired by the position trigger keeps the overshoot exactly once', () => {
    const fx = makeFixture('jump');
    // The edge arrives 0.3 s late: the follower is already past the cut when the trigger fires.
    const { f, ups } = stream(fx, { at: [againEdge(TJ + 0.3)] });
    const e = f.edgeLog[0];
    assert.equal(e.mode, 'position');
    const overshoot = e.curBefore - frames(32);
    assert.ok(overshoot >= 3, `overshoot ${overshoot} frames`);
    assert.equal(e.curAfter, frames(16) + (e.curBefore - frames(32)));
    assert.equal(e.delta, frames(16) - frames(32));
    // The update of that frame reports the transplanted position and the new epoch, with arrSec
    // continuous (aCut = 32 maps the landing onto the arrangement position of the cut).
    const k = ups.findIndex((u) => u.frame === e.frame);
    assert.equal(ups[k].epoch, 1);
    assert.equal(ups[k - 1].epoch, 0);
    assert.ok(Math.abs(ups[k].arrSec - ups[k - 1].arrSec) <= 3 / 50 + 1e-9, `arrSec step ${ups[k].arrSec - ups[k - 1].arrSec}`);
    const m = metrics(fx, ups.filter((u) => u.tCap > TJ + 2), { equiv: true });
    summary.edges.overshoot = { curBefore: e.curBefore, curAfter: e.curAfter, overshoot, afterJumpLeBeat: m.leBeat };
    assert.ok(m.leBeat > 0.9, `after the late cue ${m.leBeat}`);
  });

  test('the time failsafe with a silent player sets cur to frames(x_engine(tCap − RT))', () => {
    const fx = makeFixture('steady', { headphones: true, muteFromS: 20 });
    const tBar = 24;
    const segs = [
      { t0: 0, t1: tBar, x0: 0, a0: 0, rate: 1, active: true },
      { t0: tBar, t1: 1e6, x0: 8, a0: tBar, rate: 1, active: true },
    ];
    const edge = { id: 'again-fs', kind: 'again', cutX: 24, landX: 8, xfadeS: 0.03, quality: 1, stemPolicy: {}, status: 'committed', tIn: tBar - 0.015, tOut: tBar + 0.015, tBar, aCut: 24, runId: 1 };
    const { f, ups } = stream(fx, {
      bleedG: null,
      rtFrames: RT_FRAMES,
      at: [{ t: 0.5, fn: (fol) => fol.timemap({ runId: 1, segs }) }, { t: 22, fn: (fol) => fol.edge(edge) }],
    });
    const e = f.edgeLog[0];
    assert.equal(e.mode, 'failsafe');
    const rt = RT_FRAMES / SR;
    const deadline = tBar + rt + 0.5 * 0.5; // tBar + RT + ½ beat
    const k = ups.findIndex((u) => u.frame === e.frame);
    assert.ok(ups[k].tCap >= deadline && ups[k - 1].tCap < deadline, `fired at ${ups[k].tCap}`);
    assert.equal(ups[k - 1].state, 'SILENT');
    const want = frames(/** @type {number} */ (f.xEngine(ups[k].tCap - rt)));
    assert.equal(want, frames(8 + (ups[k].tCap - rt - tBar)));
    assert.equal(e.curAfter, want);
    assert.equal(ups[k].refFrame, want);
    assert.equal(ups[k].epoch, 1);
    summary.edges.failsafe = { tCap: ups[k].tCap, deadline, curBefore: e.curBefore, curAfter: e.curAfter, want };
  });

  test('a seek edge keeps refSec continuous while epoch and remapSec change at tCap ≥ tBar + RT', () => {
    const base = makeFixture('steady', { backLeadS: RT_FRAMES / SR });
    const tBar = 30.01;
    const seek = { id: 'seek-1', kind: 'seek', cutX: 30.01, landX: 30.51, xfadeS: 0.03, quality: 1, stemPolicy: { drums: 'duck' }, status: 'committed', tIn: tBar - 0.015, tOut: tBar + 0.015, tBar, aCut: 30.01, runId: 1 };
    const a = stream(base, { rtFrames: RT_FRAMES });
    const b = stream(base, { rtFrames: RT_FRAMES, at: [{ t: 29, fn: (fol) => fol.edge(seek) }] });
    assert.equal(a.ups.length, b.ups.length);
    // refSec is untouched by the seek: identical to the run without it, frame for frame.
    for (let k = 0; k < a.ups.length; k++) assert.equal(b.ups[k].refFrame, a.ups[k].refFrame, `frame ${a.ups[k].frame}`);
    const rt = RT_FRAMES / SR;
    const k = b.ups.findIndex((u) => u.epoch === 1);
    // No step > 1 frame in refFrame beyond its normal advance (≤ 3 per frame) around the remap.
    let maxStep = 0;
    for (let m = k - 25; m <= k + 25; m++) maxStep = Math.max(maxStep, Math.abs(b.ups[m].refFrame - b.ups[m - 1].refFrame));
    assert.ok(maxStep <= 3, `refFrame step ${maxStep} around the remap`);
    assert.ok(b.ups[k].tCap >= tBar + rt && b.ups[k - 1].tCap < tBar + rt, `remap at ${b.ups[k].tCap}`);
    assert.equal(b.ups[k - 1].remapSec, 0);
    assert.ok(Math.abs(b.ups[k].remapSec - -0.5) < 1e-9, `remapSec ${b.ups[k].remapSec}`);
    for (let m = k; m < b.ups.length; m++) assert.equal(b.ups[m].epoch, 1);
    // arrSec steps by the remap (−0.5 s) at that frame and nowhere else.
    const dA = (b.ups[k].arrSec - b.ups[k - 1].arrSec) - (b.ups[k].refSec - b.ups[k - 1].refSec);
    assert.ok(Math.abs(dA - -0.5) < 1e-9, `arrSec step ${dA}`);
    assert.ok(Math.abs((b.ups[k].arrSec - b.ups[k].remapSec) - a.ups[k].arrSec) < 1e-9);
    // κ_meas regresses arrSec − remapSec (§8.5 item 2), so the remap does not reach it: equal to the
    // no-seek run's on every frame (a −0.5 s step inside the 3.5 s window would shift it by ≈ 0.14).
    let measured = 0;
    let maxDk = 0;
    for (let m = k; m < b.ups.length && b.ups[m].tCap < tBar + rt + 4; m++) {
      const ka = a.ups[m].kappaMeas;
      const kb = b.ups[m].kappaMeas;
      assert.equal(kb === null, ka === null, `kappaMeas null-ness at frame ${b.ups[m].frame}`);
      if (ka !== null && kb !== null) {
        measured++;
        maxDk = Math.max(maxDk, Math.abs(kb - ka));
      }
    }
    assert.ok(measured >= 50, `κ_meas measured on ${measured} frames in the 4 s after the remap`);
    assert.ok(maxDk < 1e-6, `κ_meas differs by ${maxDk} from the run without the seek`);
    summary.edges.seek = { remapAt: b.ups[k].tCap, threshold: tBar + rt, remapSec: b.ups[k].remapSec, refFrameStepAtRemap: b.ups[k].refFrame - b.ups[k - 1].refFrame, maxRefStepNearRemap: maxStep, kappaMeasFramesAfterRemap: measured, maxKappaMeasDiff: maxDk };
  });

  test('an end edge → IDLE at tCap ≥ tBar + RT, then no more updates', () => {
    const fx = makeFixture('steady', { backLeadS: RT_FRAMES / SR });
    const tBar = 50.005;
    const end = { id: 'end', kind: 'end', cutX: 50.005, landX: 50.005, xfadeS: 0, quality: 1, stemPolicy: {}, status: 'committed', tIn: tBar, tOut: tBar, tBar, aCut: 50.005, runId: 1 };
    const { f, ups } = stream(fx, { rtFrames: RT_FRAMES, at: [{ t: 45, fn: (fol) => fol.edge(end) }] });
    const last = ups[ups.length - 1];
    assert.equal(last.state, 'IDLE');
    assert.ok(last.tCap >= tBar + RT_FRAMES / SR && ups[ups.length - 2].tCap < tBar + RT_FRAMES / SR);
    assert.equal(ups.filter((u) => u.state === 'IDLE').length, 1);
    assert.equal(f.state, 'IDLE');
    assert.equal(f.edgeLog[0].mode, 'end');
    summary.edges.end = { idleAt: last.tCap, updates: ups.length };
  });

  test('coarse relocations are only suggested for 8 bars after an edge', () => {
    // The player ignores a committed jump (20 s → 28 s): the transplant puts the follower 8 s ahead,
    // it runs into the tacet's inactive reference and goes LOST, and the coarse tier finds the
    // player. Within 8 bars (16 s) of the edge that may only be logged as a suggestion (§8.3).
    const fx = makeFixture('steady');
    const tBar = 20;
    const edge = { id: 'ignored', kind: 'again', cutX: 20, landX: 28, xfadeS: 0.03, quality: 1, stemPolicy: {}, status: 'committed', tIn: tBar - 0.015, tOut: tBar + 0.015, tBar, aCut: 20, runId: 1 };
    const { f } = stream(fx, { at: [{ t: 17, fn: (fol) => fol.edge(edge) }] });
    const e = f.edgeLog[0];
    assert.equal(e.mode, 'position');
    const until = e.frame + 8 * 2 * 50; // 8 bars of 2 s
    const lost = f.diag.filter((d) => d.kind === 'lost' && !d.logOnly && d.frame < until);
    const suggest = f.diag.filter((d) => d.kind === 'suggest' && d.frame < until);
    const relocate = f.diag.filter((d) => d.kind === 'relocate' && d.frame < until);
    assert.ok(lost.length >= 1, 'the follower goes LOST after the ignored jump');
    assert.ok(suggest.length >= 1, 'the coarse tier has a candidate');
    assert.equal(relocate.length, 0, `relocations within 8 bars of the edge: ${JSON.stringify(relocate)}`);
    summary.edges.suppression = { edgeAt: e.frame / 50, firstLostAt: lost[0].frame / 50, suggestions: suggest.length, relocationsWithin8Bars: relocate.length };
  });
});

// =============================================================================================
describe('re-entry and gated frames (GF §4.2, §4.3)', () => {
  // Player silences inside verse, chorus and second-chorus strums (bleed and noise continue). Each
  // re-entry is evaluated over the 6 s after it; the next silence starts after that window.
  const MUTES = /** @type {[number, number][]} */ ([[6, 7.2], [14, 14.35], [22, 23.5], [58, 59.5], [66.1, 67]]);
  // Short dropouts (< 300 ms: the gate closes, SILENT is not reached) outside the evaluation windows.
  const DROPS = /** @type {[number, number][]} */ ([[30, 30.2], [50, 50.2]]);

  for (const withMap of [true, false]) {
    test(`re-entry after a silence of ≥ 300 ms is back within 100 ms (${withMap ? 'with' : 'without'} a timemap); gated frames never move`, () => {
      const fx = makeFixture('steady', { mutes: [...MUTES, ...DROPS] });
      const map = { t: 0, fn: (/** @type {Follower} */ fol) => fol.timemap({ runId: 1, segs: [{ t0: 0, t1: 1e6, x0: 0, a0: 0, rate: 1, active: true }] }) };
      const { f, ups } = stream(fx, { at: withMap ? [map] : [] });
      /** @type {Record<string, any>} */
      const out = {};
      for (const [t1, t2] of MUTES) {
        assert.ok(ups.some((u) => u.state === 'SILENT' && u.tCap >= t1 && u.tCap < t2 + 0.3), `SILENT during ${t1}–${t2} s`);
        const errs = ups.filter((u) => u.gateOpen && u.tCap >= t2 && u.tCap < t2 + 6).map((u) => Math.abs(u.refSec - fx.gtRefSec(u.tCap)) * 1000);
        assert.ok(errs.length > 200, `${errs.length} gate-open frames after ${t2} s`);
        const le100 = errs.filter((e) => e <= 100).length / errs.length;
        out[`${t1}-${t2}`] = Math.round(le100 * 1000) / 10;
        assert.ok(le100 >= 0.95, `re-entry at ${t2} s: ${(100 * le100).toFixed(1)} % within 100 ms`);
      }
      // GF §4.2: never move on a gated frame (the fine tier steps with the zero vector and keeps cur).
      let gated = 0;
      for (let k = 1; k < ups.length; k++) {
        const u = ups[k];
        if (u.gateOpen || u.state === 'SILENT' || u.state === 'IDLE' || ups[k - 1].state === 'SILENT' || u.epoch !== ups[k - 1].epoch) continue;
        gated++;
        assert.equal(u.refFrame, ups[k - 1].refFrame, `refFrame moved on the gated frame ${u.frame} (${u.state})`);
      }
      assert.ok(gated >= 30, `${gated} gated non-SILENT frames`);
      for (const [t1, t2] of DROPS) assert.ok(!ups.some((u) => u.state === 'SILENT' && u.tCap >= t1 && u.tCap < t2 + 0.3), `no SILENT for the ${t2 - t1} s dropout at ${t1} s`);
      assert.equal(f.relocations, 0);
      summary.fixtures[`reentry${withMap ? 'Timemap' : 'NoTimemap'}`] = { le100PctAfterReentry: out, gatedFrames: gated };
    });
  }

  test('a second drift take (seed 2): its tacet re-entry is extrapolated 1 s behind; drift thresholds', () => {
    // Without a timemap the re-entry after the 8 s tacet extrapolates from the tempo measured before
    // it (0.97 against the player's 1.03–1.11): the seed column (±2 s) must find the riff.
    const fx = makeFixture('drift', { seed: 2 });
    const grid = fixtureGrid(fx.ref.length / SR);
    const ref = computeReference(fx.ref, { sr: SR, grid, createdAt: '2026-12-06T00:00:00.000Z' });
    const f = new Follower({ ref, grid, sr: SR });
    const { ups } = stream(fx, { follower: f });
    const m = metrics(fx, ups);
    summary.fixtures.driftSeed2 = { ...round(m), relocations: f.relocations, rows: undefined };
    checkThresholds('drift seed 2', m, T.drift);
    assert.equal(f.relocations, 0);
  });
});


// =============================================================================================
// Relocking. Helpers for whole-song takes with a live-truth file.

/**
 * Stream a mono take through a follower from x0 = 0 (headphones, no timemap), as the real-song evaluation
 * does (128-sample chunks).
 * @param {Follower} f @param {Float32Array} live
 */
function streamTake(f, live) {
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

/**
 * Score a take against a live-truth file ({t, x, fps, entry}): gate-open frames from the entry, the last 4 s
 * excluded, and the longest stretch in which the follower reports TRACK or SETTLE more than `beatS` off
 * (an accurate frame or SILENT/LOST ends it; gate-closed TRACK frames continue it).
 * @param {import('../../js/contracts/types.js').FollowerUpdate[]} ups
 * @param {{t: number[], x: number[], fps: number, entry: number}} lt
 * @param {number} beatS @param {number} durS
 */
function scoreTake(ups, lt, beatS, durS) {
  const gt = (/** @type {number} */ t) => {
    if (t < lt.t[0] || t > lt.t[lt.t.length - 1]) return NaN;
    const k = Math.min(lt.t.length - 2, Math.floor(t * lt.fps));
    const u = (t - lt.t[k]) / (lt.t[k + 1] - lt.t[k]);
    return lt.x[k] + u * (lt.x[k + 1] - lt.x[k]);
  };
  const e = [];
  let ep = null;
  let last = NaN;
  let longest = 0;
  for (const u of ups) {
    const g = gt(u.tCap);
    if (!Number.isFinite(g) || u.tCap < lt.entry) continue;
    last = u.tCap;
    const err = Math.abs(u.refSec - g);
    if (u.gateOpen && u.tCap < durS - 4) e.push(err);
    const bad = (u.state === 'TRACK' || u.state === 'SETTLE') && err > beatS;
    if (bad) ep = ep ?? u.tCap;
    else if (ep !== null) {
      longest = Math.max(longest, u.tCap - ep);
      ep = null;
    }
  }
  // An episode still open at the end of the take counts too.
  if (ep !== null) longest = Math.max(longest, last - ep);
  e.sort((a, b) => a - b);
  return {
    n: e.length,
    medMs: 1000 * e[e.length >> 1],
    le100: e.filter((v) => v <= 0.1).length / e.length,
    leBeat: e.filter((v) => v <= beatS).length / e.length,
    longestOffS: longest,
  };
}

describe('relock', () => {
  test('a wrong lock inside a long inst span is corrected (inst sections ask stronger evidence instead of none)', () => {
    // The uncued jump (the player repeats chorus 1) inside one `inst` section spanning bars 8–36 (56 s): with
    // a blanket exemption the coarse tier would only log suggestions there and the follower stay a section
    // off; the bounded rule relocates with rel < 0.65 after 3 confirmations.
    const fx = makeFixture('jump');
    const grid = structuredClone(shared.grid);
    const s = grid.sections;
    grid.sections = [s[0], { ...s[1], endBar: 36, end: s[4].end, label: 'inst', name: 'Solo / Instrumental' }, { ...s[5], i: 2 }];
    const f = new Follower({ ref: shared.ref, grid, sr: SR });
    // The bound itself: every coarse evaluation inside the inst span asks for strict evidence, none outside it
    // (features.test shows that strict refuses a section start at rel 0.65–0.95 that relocates without it).
    const asked = { inst: { strict: 0, plain: 0 }, other: { strict: 0, plain: 0 } };
    const evaluate = f.coarse.evaluate.bind(f.coarse);
    f.coarse.evaluate = (/** @type {any} */ o) => {
      const si = grid.sections.findIndex((x) => o.cur / 50 >= x.start && o.cur / 50 < x.end);
      asked[si >= 0 && grid.sections[si].label === 'inst' ? 'inst' : 'other'][o.strict ? 'strict' : 'plain']++;
      return evaluate(o);
    };
    const { ups } = stream(fx, { follower: f });
    const m = metrics(fx, ups, { equiv: true });
    const rel = f.diag.filter((d) => d.kind === 'relocate');
    const sugg = f.diag.filter((d) => d.kind === 'suggest');
    const rec = recovery(m.rows, TJ);
    summary.fixtures.instWrongLock = { ...round(m), relocations: rel.length, suggestions: sugg.length, recoverS: rec, firstRelocS: rel.length ? rel[0].frame / 50 - TJ : null, asked };
    assert.ok(asked.inst.strict > 100 && asked.inst.plain === 0, `evaluations inside the inst span: ${JSON.stringify(asked.inst)}`);
    assert.ok(asked.other.plain > 50 && asked.other.strict === 0, `evaluations outside it: ${JSON.stringify(asked.other)}`);
    assert.ok(rel.length >= 1, `relocations inside the inst span: ${rel.length} (suggestions ${sugg.length})`);
    assert.ok(rec <= T.jumpUncued.recoverS, `recovery ${rec} s`);
    checkThresholds('wrong lock in inst', m, T.jumpUncued);
  });

  test('a stretch the live part does not resemble (a break) is coasted at the expected position; back within a beat after it', () => {
    // For 6 s of chorus 2 (58–64 s) the live take holds one loud chord (no strums, the gate stays open): the fine
    // tier drags, LOST(b), and the follower reports and re-seeds the expected position (the line through its last
    // healthy positions). Strummed material of another section does not do it: the KS fixture's 8th-note pulse
    // keeps the fine tier at the right rate.
    const fx = makeFixture('steady', { headphones: true });
    const live = Float32Array.from(fx.live);
    for (let i = 58 * SR; i < 64 * SR; i++) {
      const t = i / SR;
      live[i] = 0.08 * (Math.sin(2 * Math.PI * 220 * t) + Math.sin(2 * Math.PI * 261.63 * t) + Math.sin(2 * Math.PI * 329.63 * t)) * (0.8 + 0.2 * Math.sin(2 * Math.PI * 0.7 * t));
    }
    const f = newFollower();
    const { ups } = stream({ ...fx, live }, { follower: f, bleedG: null });
    const err = (/** @type {any} */ u) => Math.abs(u.refSec - fx.gtRefSec(u.tCap));
    const during = ups.filter((u) => u.tCap >= 59 && u.tCap < 64 && u.gateOpen);
    const after = ups.filter((u) => u.tCap >= 65 && u.tCap < 72 && u.gateOpen);
    const lost = f.diag.filter((d) => d.kind === 'lost' && d.cause === 'b' && d.frame / 50 >= 58 && d.frame / 50 < 64);
    const r = {
      lostInBreak: lost.length,
      duringLeBeat: during.filter((u) => err(u) <= BEAT_MS / 1000).length / during.length,
      duringMaxMs: Math.round(1000 * Math.max(...during.map(err))),
      afterLe100: after.filter((u) => err(u) <= 0.1).length / after.length,
      relocations: f.relocations,
    };
    summary.fixtures.breakCoast = r;
    assert.ok(lost.length >= 1, 'LOST (b) in the break');
    assert.ok(r.duringLeBeat >= 0.8 && r.duringMaxMs <= 1200, `in the break ${(100 * r.duringLeBeat).toFixed(1)} % within a beat, max ${r.duringMaxMs} ms`);
    assert.ok(r.afterLe100 >= 0.9, `after it ${(100 * r.afterLe100).toFixed(1)} % within 100 ms`);
    assert.equal(f.relocations, 0);
  });

  test('a fine tier that jumps 3 s away from a fresh expected position drops to LOST (cross-check) and is back within a beat', () => {
    const fx = makeFixture('steady');
    const f = newFollower();
    const { ups } = stream(fx, { follower: f, at: [{ t: 30, fn: (ff) => ff.tracker.transplant(150) }] });
    const x = f.diag.find((d) => d.kind === 'lost' && d.reason === 'xcheck');
    const err = (/** @type {any} */ u) => Math.abs(u.refSec - fx.gtRefSec(u.tCap));
    const back = ups.find((u) => u.tCap > 30 && u.state !== 'LOST' && err(u) <= BEAT_MS / 1000 && ups.filter((v) => v.tCap >= u.tCap && v.tCap < u.tCap + 2 && v.gateOpen).every((v) => err(v) <= BEAT_MS / 1000));
    summary.fixtures.crossCheck = { xcheckAfterS: x ? x.frame / 50 - 30 : null, backAfterS: back ? back.tCap - 30 : null, relocations: f.relocations };
    assert.ok(x && x.frame / 50 - 30 <= 0.7, `cross-check LOST ${x ? (x.frame / 50 - 30).toFixed(2) : 'never'} s after the jump`);
    assert.ok(back && back.tCap - 30 <= 3, `back within a beat ${back ? (back.tCap - 30).toFixed(2) : 'never'} s after it`);
    assert.equal(f.relocations, 0);
  });

  const partsDir = process.env.SESSION_TESTSONGS ? path.join(process.env.SESSION_TESTSONGS, 'parts') : null;
  const partsSkip = !partsDir ? 'SESSION_TESTSONGS is not set' : !existsSync(path.join(partsDir, 'live-truth-part-drift.json')) ? `no ${partsDir}/live-truth-part-drift.json (make it with tools/make-test-song.py --song parts)` : false;
  if (partsSkip) console.warn(`follower-selftest: skipping the multi-part song: ${partsSkip}`);
  test('multi-part song `parts` (180 BPM, three guitars; one part live): ≥ 90 % within a beat, ≥ 80 % within 100 ms, no TRACK episode > 8 s a beat off', { skip: partsSkip }, () => {
    const dir = /** @type {string} */ (partsDir);
    const analysis = JSON.parse(readFileSync(path.join(dir, 'truth-analysis.json'), 'utf8'));
    const ref = computeReference(monoMean(decodeWav(readFileSync(path.join(dir, 'stems/guitar.wav'))).channels), { sr: SR, grid: analysis, createdAt: '2026-12-06T00:00:00.000Z' });
    const beatS = 60 / 180;
    /** @type {Record<string, any>} */
    const out = {};
    for (const take of ['part-drift', 'part-orig', 'drift']) {
      const lt = JSON.parse(readFileSync(path.join(dir, `live-truth-${take}.json`), 'utf8'));
      const live = decodeWav(readFileSync(path.join(dir, `live-guitar-${take}.wav`))).channels[0];
      const f = new Follower({ ref, grid: analysis, sr: SR });
      const sc = scoreTake(streamTake(f, live), lt, beatS, live.length / SR);
      out[take] = { ...round(sc), relocations: f.relocations };
    }
    summary.fixtures.parts = out;
    for (const take of ['part-drift', 'part-orig']) {
      const sc = out[take];
      assert.ok(sc.leBeat >= 0.9, `${take}: ${(100 * sc.leBeat).toFixed(1)} % within a beat`);
      assert.ok(sc.le100 >= 0.8, `${take}: ${(100 * sc.le100).toFixed(1)} % within 100 ms`);
      assert.ok(sc.longestOffS <= 8, `${take}: TRACK ${sc.longestOffS.toFixed(2)} s more than a beat off`);
    }
    assert.ok(out.drift.le100 >= 0.9 && out.drift.leBeat >= 0.99, `whole stem drift: ${JSON.stringify(out.drift)}`);
  });

  // Real song (licensed material; never copied into the project): a full-tier song under $SESSION_REALSONGS
  // (found by its truth.json, test/realsongs/songs.mjs) with the one-part and whole-stem drift takes, and its
  // browser import with the separated stems: SESSION_REALSONGS_IMPORT, else the newest import the real-song
  // suite wrote (tools/run-realsong-tests.mjs --tier full). No song name, tempo or scratch path is written
  // here. The reference is rebuilt with the current code (stage B's an/follower-ref
  // path) from the separated guitar stem.
  const REAL_NEED = ['manifest.json', 'analysis.json', 'stems/guitar.s16'];
  const realImport = songImports().find((x) => x.song.tier === 'full' && ['part-drift', 'drift'].every((t) => x.song.takes.includes(t)) && REAL_NEED.every((f) => existsSync(path.join(x.dir, f)))) ?? null;
  const realSkip = realImport ? false : `${importSkipReason('full', REAL_NEED)} (and the part-drift and drift takes)`;
  if (realSkip) console.warn(`follower-selftest: skipping the real song: ${realSkip}`);
  test('real song, one part with ±4 % drift: ≥ 90 % within a click, no TRACK episode > 8 s a click off; whole stem ≥ 99 % within 100 ms, median ≤ 8 ms', { skip: realSkip }, async () => {
    const { song, dir } = /** @type {NonNullable<typeof realImport>} */ (realImport);
    const man = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    const analysis = JSON.parse(readFileSync(path.join(dir, 'analysis.json'), 'utf8'));
    /** @type {ArrayBuffer|null} */
    let bin = null;
    await runFollowerRef({
      songId: man.songId, modelId: man.separation.modelId, stemPaths: { guitar: 'stems/guitar.s16' }, frames: man.frames,
      dir: ['songs', man.songId, 'analysis', `a${ANALYSIS_VERSION}`], analysisA: analysis,
      readStem: (/** @type {string} */ name) => {
        const b = readFileSync(path.join(dir, 'stems', `${name}.s16`));
        const v = new Int16Array(b.buffer, b.byteOffset, b.length / 2);
        const n = v.length / 2;
        const L = new Float32Array(n);
        const R = new Float32Array(n);
        for (let i = 0; i < n; i++) {
          L[i] = v[i] * PCM_SCALE;
          R[i] = v[n + i] * PCM_SCALE;
        }
        return [L, R];
      },
      writeFile: async (/** @type {any} */ _p, /** @type {ArrayBuffer} */ bytes) => { bin = bytes; },
    });
    const ref = decodeRef(/** @type {ArrayBuffer} */ (bin));
    const click = truthBeatPeriod(song.truth);
    /** @type {Record<string, any>} */
    const out = {};
    for (const take of ['part-drift', 'drift']) {
      const lt = JSON.parse(readFileSync(path.join(song.dir, `live-truth-${take}.json`), 'utf8'));
      const w = decodeWav(readFileSync(path.join(song.dir, `live-guitar-${take}.wav`)));
      const f = new Follower({ ref, grid: analysis, sr: SR });
      const t0 = performance.now();
      const ups = streamTake(f, monoMean(w.channels));
      const ms = performance.now() - t0;
      out[take] = { ...round(scoreTake(ups, lt, click, w.channels[0].length / SR)), relocations: f.relocations, msPerFrame: Math.round((1000 * ms) / ups.length) / 1000 };
    }
    summary.fixtures.realSong = out;
    assert.ok(out['part-drift'].leBeat >= 0.9, `one part: ${(100 * out['part-drift'].leBeat).toFixed(1)} % within a click`);
    assert.ok(out['part-drift'].longestOffS <= 8, `one part: TRACK ${out['part-drift'].longestOffS} s more than a click off`);
    assert.ok(out.drift.le100 >= 0.99 && out.drift.medMs <= 8, `whole stem: ${JSON.stringify(out.drift)}`);
  });
});

// =============================================================================================
describe('determinism and cost', () => {
  test('a live run with control messages and a replay of its control log give identical updates', () => {
    const fx = makeFixture('steady', { backLeadS: RT_FRAMES / SR });
    const live = newFollower();
    /** @type {{t: number, fn: (f: Follower) => void}[]} */
    const at = [];
    for (let t = 0.3; t < 70; t += 0.1) at.push({ t, fn: (f) => f.tempo(1 + 0.02 * Math.sin(t)) });
    for (let t = 0.5; t < 70; t += 0.75) at.push({ t, fn: (f) => f.timemap({ runId: 1, segs: [{ t0: t - 0.5, t1: t + 1, x0: t - 0.5, a0: t - 0.5, rate: 1, active: true }] }) });
    at.push({ t: 20, fn: (f) => f.edge({ id: 's', kind: 'seek', cutX: 21, landX: 21.25, xfadeS: 0.03, quality: 1, stemPolicy: {}, status: 'committed', tIn: 20.99, tOut: 21.02, tBar: 21, aCut: 21, runId: 1 }) });
    at.push({ t: 25, fn: (f) => f.configure({ noiseFloorDb: -90 }) });
    at.push({ t: 41.37, fn: (f) => f.stop() });
    at.push({ t: 42.11, fn: (f) => f.start({ runId: 2, x0: 42.1, a0: 60, tStart: 42.11 }) });
    at.push({ t: 50, fn: (f) => f.edge({ id: 'a', kind: 'again', cutX: 56, landX: 40, xfadeS: 0.03, quality: 1, stemPolicy: {}, status: 'committed', tIn: 55.99, tOut: 56.02, tBar: 56, aCut: 73.9, runId: 2 }) });
    const { ups } = stream(fx, { follower: live, rtFrames: RT_FRAMES, at, chunk: 128 });
    const log = live.controlLog.slice();
    assert.ok(log.length > 700, `${log.length} control entries`);
    assert.ok(new Set(log.map((e) => e.op)).size === 6, 'every control op is exercised');
    const replay = () => {
      const f = newFollower();
      for (const e of log) f.applyAt(e.frame, e.op, e.args);
      /** @type {import('../../js/contracts/types.js').FollowerUpdate[]} */
      const out = [];
      const chunk = 4410; // a different chunking than the live run
      for (let a = 0; a < fx.live.length; a += chunk) {
        const n = Math.min(chunk, fx.live.length - a);
        out.push(...f.push(a, fx.live.subarray(a, a + n), fx.back.subarray(a, a + n)));
      }
      return { out, log: f.controlLog };
    };
    const r1 = replay();
    const r2 = replay();
    assert.deepStrictEqual(r1.out, ups);
    assert.deepStrictEqual(r2.out, r1.out);
    assert.deepStrictEqual(r1.log, log);
    summary.determinism.replay = { updates: ups.length, controlEntries: log.length, identical: true };
  });

  test('a snapshot taken mid-stream (as fol/record does) replays the rest exactly', () => {
    const fx = makeFixture('steady');
    const live = newFollower();
    live.configure({ rtFrames: 0, bleedG: new Array(77).fill(1.5), coarse: 'lost-only' });
    const S = 1234567; // a sample position that is not a frame boundary
    /** @type {any[]} */
    const before = [];
    /** @type {any[]} */
    const afterUps = [];
    /** @type {ArrayBuffer|null} */
    let snapBytes = null;
    let logAt = 0;
    for (let at = 0; at < fx.live.length; at += 128) {
      if (at === 128 * 20) live.start({ runId: 7, x0: 0, a0: 0, tStart: at / SR });
      if (at === 128 * 4000) live.tempo(1.01);
      const n = Math.min(128, fx.live.length - at);
      if (snapBytes === null && at < S && at + n > S) {
        // split the push at S and snapshot between the two halves
        before.push(...live.push(at, fx.live.subarray(at, S), fx.back.subarray(at, S)));
        live.tempo(1.02); // queued at the snapshot: must be applied exactly once in the replay
        snapBytes = encodeSnapshot(live.snapshot());
        logAt = live.controlLog.length;
        afterUps.push(...live.push(S, fx.live.subarray(S, at + n), fx.back.subarray(S, at + n)));
        continue;
      }
      (snapBytes === null ? before : afterUps).push(...live.push(at, fx.live.subarray(at, at + n), fx.back.subarray(at, at + n)));
    }
    const snap = decodeSnapshot(/** @type {ArrayBuffer} */ (snapBytes));
    assert.equal(snap.nextFrame0, S);
    const f = newFollower();
    f.restoreSnapshot(snap);
    for (const e of live.controlLog.slice(logAt)) f.applyAt(e.frame, e.op, e.args);
    const out = [];
    for (let at = S; at < fx.live.length; at += 9999) {
      const n = Math.min(9999, fx.live.length - at);
      out.push(...f.push(at, fx.live.subarray(at, at + n), fx.back.subarray(at, at + n)));
    }
    assert.ok(afterUps.length > 1000);
    assert.deepStrictEqual(out, afterUps);
    summary.determinism.snapshot = { snapshotBytes: /** @type {ArrayBuffer} */ (snapBytes).byteLength, updatesAfter: afterUps.length, identical: true };
  });

  test('configure replaces the bleed term only when bleedG changes', () => {
    const fx = makeFixture('steady');
    const f = newFollower();
    const g = f.frontEnd.gate;
    const G0 = new Array(77).fill(1.5);
    let at = 0;
    const frame = () => { f.push(at, fx.live.subarray(at, at + 882), fx.back.subarray(at, at + 882)); at += 882; };
    f.configure({ rtFrames: RT_FRAMES, bleedG: G0, adaptBleed: true });
    for (let k = 0; k < 10; k++) frame();
    assert.equal(g.dRt, 3);
    assert.equal(g.backLine.length, 4, 'the delay line is full');
    g.G[5] = 2.25; // as adaptation would have moved it
    f.configure({ noiseFloorDb: -90, coarse: 'monitor', adaptBleed: false });
    frame();
    assert.equal(g.G[5], 2.25, 'noiseFloorDb/coarse/adaptBleed keep the adapted G');
    assert.equal(g.backLine.length, 4, '… and the delay line');
    assert.equal(g.noiseFloorDb, -90);
    f.configure({ bleedG: G0.slice() }); // the same values again
    frame();
    assert.equal(g.G[5], 2.25, 'an unchanged bleedG keeps the adapted G');
    f.configure({ rtFrames: 2 * RT_FRAMES });
    frame();
    assert.equal(g.dRt, 6, 'a new round trip re-times the delay line');
    assert.equal(g.G[5], 2.25, '… and keeps the adapted G');
    assert.equal(g.backLine.length, 1);
    f.configure({ bleedG: new Array(77).fill(2) });
    frame();
    assert.equal(g.G[5], 2, 'a new bleedG replaces it');
    f.configure({ bleedG: null });
    frame();
    assert.equal(g.G, null, 'headphones: no bleed term');
  });

  test('after a 4-bar tacet in the reference and the take (basic\'s intro), the follower locks at the entry, not a bar ahead', () => {
    // Without the onset-scale floor the reference's first strums after the tacet saturated
    // (p95 over a history of silence), and the fine tier locked one bar ahead (638 of 674 TRACK frames > 0.5 s off).
    const fx = makeFixture('steady', { headphones: true });
    const pre = 8 * SR;
    const refX = new Float32Array(pre + fx.ref.length);
    refX.set(fx.ref, pre);
    const live = new Float32Array(pre + fx.live.length);
    live.set(fx.live, pre);
    const noise = makeFixture('steady', { headphones: true, prefixS: 8 }).live;
    for (let k = 0; k < pre; k++) live[k] = noise[k];
    const grid = fixtureGrid(refX.length / SR);
    const ref = computeReference(refX, { sr: SR, grid });
    const f = new Follower({ ref, grid, sr: SR });
    f.configure({ rtFrames: 0, bleedG: null, noiseFloorDb: null, coarse: 'lost-only', tempoAdapt: false, adaptBleed: false });
    f.start({ runId: 1, x0: 0, a0: 0, tStart: 0 });
    const ups = [];
    for (let at = 0; at < live.length; at += 128) {
      const n = Math.min(128, live.length - at);
      for (const u of f.push(at, live.subarray(at, at + n), new Float32Array(n))) ups.push(u);
    }
    const rows = ups.filter((u) => u.gateOpen && u.state === 'TRACK' && u.tCap >= 9 && u.tCap < 24);
    const errs = rows.map((u) => Math.abs(u.refSec - (8 + fx.gtRefSec(u.tCap - 8))));
    const firstTrack = ups.find((u) => u.state === 'TRACK' && u.tCap >= 8);
    summary.fixtures.tacetEntry = { n: errs.length, over500ms: errs.filter((e) => e > 0.5).length, maxMs: Math.round(1000 * Math.max(...errs)), firstTrackS: firstTrack ? Number((firstTrack.tCap - 8).toFixed(2)) : null, floor: ref.meta.onsetScaleFloor };
    assert.ok(errs.length > 600, `${errs.length} TRACK frames in 9–24 s`);
    assert.equal(errs.filter((e) => e > 0.5).length, 0, `TRACK frames more than 0.5 s off: ${JSON.stringify(summary.fixtures.tacetEntry)}`);
    assert.ok(firstTrack && firstTrack.tCap - 8 <= 3, `TRACK ${firstTrack ? (firstTrack.tCap - 8).toFixed(2) : 'never'} s after the entry`);
  });

  test('median per-frame cost < 0.5 ms', () => {
    const fx = makeFixture('drift');
    const f = newFollower();
    f.configure({ rtFrames: 0, bleedG: new Array(77).fill(1.5), coarse: 'lost-only' });
    f.start({ runId: 1, x0: 0, a0: 0, tStart: 0 });
    const hop = 882;
    const times = [];
    for (let at = 0; at + hop <= fx.live.length; at += hop) {
      const t0 = performance.now();
      const u = f.push(at, fx.live.subarray(at, at + hop), fx.back.subarray(at, at + hop));
      const dt = performance.now() - t0;
      if (u.length === 1) times.push(dt);
    }
    times.sort((a, b) => a - b);
    const med = times[times.length >> 1];
    const p99 = times[Math.floor(times.length * 0.99)];
    summary.cost = { frames: times.length, medianMs: med, p99Ms: p99 };
    assert.ok(times.length > 3000);
    assert.ok(med < 0.5, `median ${med} ms per frame`);
  });
});

// =============================================================================================
describe('follower profiles', () => {
  /** The bass part, its bass-profile reference and a default-profile reference of the same audio. */
  const bp = /** @type {{part: ReturnType<typeof bassPart>, bass: any, guitarOnBass: any}} */ ({});
  before(() => {
    bp.part = bassPart();
    const opts = { sr: SR, grid: bp.part.grid, createdAt: '2026-12-06T00:00:00.000Z', modelId: 'fixture' };
    bp.bass = decodeRef(encodeRef(computeReference(bp.part.ref, { ...opts, stem: 'bass' })));
    bp.guitarOnBass = decodeRef(encodeRef(computeReference(bp.part.ref, { ...opts, stem: 'guitar' })));
  });

  test('a guitar reference after a bass one on the same front end: the guitar run\'s updates are those of a front end that never ran bass', () => {
    const { part, bass } = bp;
    const fx = makeFixture('steady', { headphones: true });
    const A = 15 * SR; // 15 s of bass, then the guitar take from context frame A on
    const conf = { rtFrames: 0, bleedG: null, noiseFloorDb: null, coarse: /** @type {const} */ ('lost-only'), tempoAdapt: false, adaptBleed: false };
    /** @param {string} firstStem */
    const run = (firstStem) => {
      const fe = new LiveFrontEnd({ sr: SR });
      const first = new Follower({ ref: firstStem === 'bass' ? bass : bp.guitarOnBass, grid: part.grid, sr: SR, frontEnd: fe });
      assert.equal(fe.profileId, firstStem === 'bass' ? 'bass' : 'default');
      first.configure(conf);
      first.start({ runId: 1, x0: 0, a0: 0, tStart: 0 });
      let n1 = 0;
      for (let at = 0; at < A; at += 1024) n1 += first.push(at, part.live.subarray(at, at + 1024), part.back.subarray(at, at + 1024)).length;
      assert.ok(n1 > 700);
      const g = new Follower({ ref: shared.ref, grid: shared.grid, sr: SR, frontEnd: fe });
      g.configure(conf);
      g.start({ runId: 2, x0: 0, a0: 0, tStart: A / SR });
      /** @type {import('../../js/contracts/types.js').FollowerUpdate[]} */
      const ups = [];
      for (let at = 0; at < 20 * SR; at += 128) ups.push(...g.push(A + at, fx.live.subarray(at, at + 128), fx.back.subarray(at, at + 128)));
      return { fe, ups };
    };
    const afterBass = run('bass');
    const afterGuitar = run('guitar');
    assert.equal(afterBass.fe.profileId, 'default');
    assert.equal(afterBass.fe.live.onsetPow, 1);
    assert.equal(afterBass.fe.live.histF, null, 'the compressed history is gone');
    assert.ok(afterBass.ups.length > 950 && afterBass.ups.some((u) => u.state === 'TRACK'));
    assert.deepStrictEqual(afterBass.ups, afterGuitar.ups);
    // Drums and vocals change the gate; a default reference sets it back to today's.
    for (const stem of ['drums', 'vocals']) {
      const fe = new LiveFrontEnd({ sr: SR });
      const x = part.ref.subarray(0, 4 * SR);
      const grid = partGrid(2, x.length / SR);
      new Follower({ ref: computeReference(x, { sr: SR, stem, createdAt: 'x' }), grid, sr: SR, frontEnd: fe });
      assert.equal(fe.profileId, stem);
      new Follower({ ref: computeReference(x, { sr: SR, stem: 'guitar', createdAt: 'x' }), grid, sr: SR, frontEnd: fe });
      const gate = fe.gate;
      assert.deepEqual([fe.profileId, gate.openDb, gate.closeDb, gate.lpFloorDb, gate.holdS, gate.holdFrames],
        ['default', FOLLOW_DEFAULTS.gateOpenDb, FOLLOW_DEFAULTS.gateCloseDb, FOLLOW_DEFAULTS.liveLpFloorDb, 0, 0], `after ${stem}`);
    }
  });

  test('a guitar reference after a vocals one, in a quiet room: the vocals level floor does not outlast it', () => {
    // A vocals front end's playing level sits at its −30 dB floor in a quiet room, a default one's at −40 dB. A
    // quiet guitar take after the switch must gate as on a front end that never ran vocals (the level was floored
    // as tracked, it released from −30 dB for 10 s and closed the gate on soft frames).
    const x = bp.part.ref.subarray(0, 4 * SR);
    const grid4 = partGrid(2, 4);
    const conf = { rtFrames: 0, bleedG: null, noiseFloorDb: null, coarse: /** @type {const} */ ('lost-only'), tempoAdapt: false, adaptBleed: false };
    const Q = 21 * SR; // the level releases from −20 dB at 1 dB/s: 20 s to the default floor
    const rng = makeRng(5);
    const room = Float32Array.from({ length: Q }, () => rng.normal() * 10 ** (-70 / 20));
    const take = makeFixture('steady', { headphones: true }).live.subarray(0, 10 * SR).map((v) => v * 10 ** (-40 / 20));
    /** @param {string} firstStem */
    const run = (firstStem) => {
      const fe = new LiveFrontEnd({ sr: SR });
      const first = new Follower({ ref: computeReference(x, { sr: SR, stem: firstStem, createdAt: 'x' }), grid: grid4, sr: SR, frontEnd: fe });
      first.configure(conf);
      for (let at = 0; at < Q; at += 1024) first.push(at, room.subarray(at, at + 1024), null);
      const lp = fe.gate.lp;
      const g = new Follower({ ref: shared.ref, grid: shared.grid, sr: SR, frontEnd: fe });
      g.configure(conf);
      g.start({ runId: 2, x0: 0, a0: 0, tStart: Q / SR });
      /** @type {import('../../js/contracts/types.js').FollowerUpdate[]} */
      const ups = [];
      for (let at = 0; at < take.length; at += 128) ups.push(...g.push(Q + at, take.subarray(at, at + 128), null));
      return { fe, lp, ups };
    };
    const afterVocals = run('vocals');
    const afterGuitar = run('guitar');
    assert.deepEqual([afterVocals.lp, afterGuitar.lp], [-30, -40], 'the room left each level at its floor');
    assert.equal(afterVocals.fe.gate.lpFloorDb, FOLLOW_DEFAULTS.liveLpFloorDb);
    assert.ok(afterVocals.ups.length > 450 && afterVocals.ups.some((u) => u.state === 'TRACK'));
    assert.deepStrictEqual(afterVocals.ups, afterGuitar.ups);
  });

  test('fol/start pre-seeds the compressed onset history with the reference\'s own onsetRawF at x0, as the plain one', () => {
    const { part, bass } = bp;
    const f = new Follower({ ref: bass, grid: part.grid, sr: SR });
    f.configure({ rtFrames: 0, bleedG: null, coarse: 'lost-only' });
    const live = f.frontEnd.live;
    assert.equal(live.scaleFloorF, bass.meta.onsetScaleFloorF, 'the reference\'s floor of the compressed scale');
    const pre = 5 * SR;
    for (let at = 0; at < pre; at += 882) f.push(at, part.live.subarray(at, at + 882), part.back.subarray(at, at + 882));
    const hF = /** @type {RunningPercentile} */ (live.histF);
    assert.ok(hF.filled > 240 && hF.filled === live.hist.filled, 'IDLE frames fill the compressed history too');
    f.start({ runId: 1, x0: 20, a0: 0, tStart: 5 });
    assert.equal(f.push(pre, part.live.subarray(pre, pre + 882), part.back.subarray(pre, pre + 882)).length, 1);
    const j = frames(20);
    for (const [h, arr] of /** @type {[RunningPercentile, Float32Array][]} */ ([[live.hist, bass.onsetRaw], [hF, bass.onsetRawF]])) {
      const want = new RunningPercentile({ window: 500 });
      want.seed(arr.subarray(j - 500, j));
      assert.equal(h.filled, 500);
      for (const q of [0.5, 0.9, 0.95]) assert.equal(h.value(q), want.value(q), `quantile ${q}`);
    }
    assert.notEqual(hF.value(0.95), live.hist.value(0.95), `two different histories (p95 ${hF.value(0.95)} and ${live.hist.value(0.95)})`);
  });

  test('a mid-stream bass snapshot replays exactly; a snapshot is refused by a follower of another profile', () => {
    const { part, bass, guitarOnBass } = bp;
    const live = new Follower({ ref: bass, grid: part.grid, sr: SR });
    assert.equal(live.profile.id, 'bass');
    live.configure({ rtFrames: 0, bleedG: null, coarse: 'lost-only' });
    const S = 777777; // not a frame boundary
    /** @type {any[]} */
    const afterUps = [];
    /** @type {ArrayBuffer|null} */
    let snapBytes = null;
    let logAt = 0;
    for (let at = 0; at < part.live.length; at += 128) {
      if (at === 128 * 10) live.start({ runId: 3, x0: 0, a0: 0, tStart: at / SR });
      const n = Math.min(128, part.live.length - at);
      if (snapBytes === null && at < S && at + n > S) {
        live.push(at, part.live.subarray(at, S), part.back.subarray(at, S));
        live.tempo(1.03);
        snapBytes = encodeSnapshot(live.snapshot());
        logAt = live.controlLog.length;
        afterUps.push(...live.push(S, part.live.subarray(S, at + n), part.back.subarray(S, at + n)));
        continue;
      }
      const u = live.push(at, part.live.subarray(at, at + n), part.back.subarray(at, at + n));
      if (snapBytes !== null) afterUps.push(...u);
    }
    const snap = decodeSnapshot(/** @type {ArrayBuffer} */ (snapBytes));
    assert.equal(snap.profileId, 'bass');
    assert.ok(snap.state.f.frontEnd.f.live.f.histF, 'the snapshot holds the compressed onset history');
    const f = new Follower({ ref: bass, grid: part.grid, sr: SR });
    f.restoreSnapshot(snap);
    for (const e of live.controlLog.slice(logAt)) f.applyAt(e.frame, e.op, e.args);
    const out = [];
    for (let at = S; at < part.live.length; at += 7777) {
      const n = Math.min(7777, part.live.length - at);
      out.push(...f.push(at, part.live.subarray(at, at + n), part.back.subarray(at, at + n)));
    }
    assert.ok(afterUps.length > 1500);
    assert.deepStrictEqual(out, afterUps);
    // Another profile refuses it, and so does any profile a snapshot without a profile id.
    const g = new Follower({ ref: guitarOnBass, grid: part.grid, sr: SR });
    assert.equal(g.N, f.N);
    assert.throws(() => g.restoreSnapshot(snap), (/** @type {any} */ e) => e instanceof RangeError && /profile bass/.test(e.message));
    const gs = /** @type {any} */ (g.snapshot());
    assert.equal(gs.profileId, 'default');
    delete gs.profileId;
    assert.throws(() => g.restoreSnapshot(gs), RangeError);
    // It replays the same into a follower whose front end has run before (here 1 s of loud noise, which left its own
    // unfloored gate level far above the take's).
    const used = new Follower({ ref: bass, grid: part.grid, sr: SR });
    used.configure({ rtFrames: 0, bleedG: null, coarse: 'lost-only' });
    const rng = makeRng(9);
    const loud = Float32Array.from({ length: SR }, () => 2 * rng.normal());
    used.push(0, loud, new Float32Array(SR));
    const { lp } = snap.state.f.frontEnd.f.gate.f;
    assert.ok(/** @type {number} */ (used.frontEnd.gate.lpRaw) > lp + 10, `lpRaw ${used.frontEnd.gate.lpRaw} after the noise, the take's lp ${lp}`);
    used.restoreSnapshot(decodeSnapshot(/** @type {ArrayBuffer} */ (snapBytes)));
    for (const e of live.controlLog.slice(logAt)) used.applyAt(e.frame, e.op, e.args);
    const outPre = [];
    for (let at = S; at < part.live.length; at += 7777) {
      const n = Math.min(7777, part.live.length - at);
      outPre.push(...used.push(at, part.live.subarray(at, at + n), part.back.subarray(at, at + n)));
    }
    assert.deepStrictEqual(outPre, afterUps);
  });
});
