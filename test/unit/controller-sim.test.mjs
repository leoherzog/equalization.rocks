// Controller closed-loop simulation (ARCHITECTURE.md §8.5, §12 R3, §13.5; GF §7.2–§7.3).
//
//   node --test test/unit/controller-sim.test.mjs
//
// A port of docs/research/guitar-follower-proto/proto_controller.py and proto_controller_sweep.py (the
// project's own prototype, restated in JS): a beat-level sensorimotor "virtual player" (phase correction
// α = 0.4, period correction β = 0.08, pull γ to its preferred tempo, 8 ms motor noise), a follower that
// reports the player's position 56 ms late with 20 ms of noise every 20 ms, and the engine. Additions to the
// prototype, as §12 R3 asks:
//   - the engine model schedules the controller's rate L_sched = 0.2 s ahead (§7.4) and can seek: a seek cuts at
//     the next reachable beat (or bar), the song position jumps while the arrangement position stays
//     continuous, and the follower remaps at tCap ≥ tBar + RT (§8.3, §8.4), which is when the controller gets
//     onSeekApplied();
//   - the follower model has states: SETTLE for 1 s after a (re-)seed, TRACK with GF §5.3's 2 s confidence ramp,
//     SILENT after 300 ms of a guitar tacet, with refSec frozen on gated frames;
//   - players may aim at a mean asynchrony A0 (they correct towards A = A0). When the backing has not yet output
//     the beat the player just played, the prototype took A = 0; with A0 < 0 that pushes the player further ahead
//     every beat, so the default model predicts the heard time from the current rate instead. `playerModel:
//     'proto'` keeps the prototype's rule; the GF reproduction runs with it (and the core-law rows also pass with
//     the predictive model, checked below).
// The JS PRNG (xoshiro128** + Box–Muller from test/fixtures/ks-guitar.mjs) cannot reproduce numpy's streams, so
// GF's numbers are matched within the stated tolerances, not digit for digit.
//
// Fix round 4 (T4): every simulate() call records whether the latency guard fired (`latencyAt`); a run that does
// not expect it (`expectLatency` unset) and sees it is listed in `unexpectedLatency`, which the last test asserts
// empty, so no exact-RT, drift, open-loop or seek case of this file may fire it.
//
// Prints one JSON summary line ("controller-sim summary") and writes $S/results/controller-sim.json when S is set.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { TempoController, KappaMeter, CONTROL, knobParams, lsSlope } from '../../js/follow/controller.js';
import { createFollowService, FOLLOW_TEXT, followText, outputMismatch, OUTPUT_LATENCY_TOL_S } from '../../js/follow/follow-service.js';
import { EV, emit } from '../../js/contracts/events.js';
import { OP } from '../../js/contracts/messages.js';
import { FEATURE_VERSION, SAMPLE_RATE } from '../../js/contracts/constants.js';
import { STEMS_4, STEMS_6 } from '../../js/contracts/stems.js';
import { songPaths } from '../../js/storage/song-store.js';
import { applyOutputSetting } from '../../js/ui/settings-view.js';
import { partNote } from '../../js/ui/mixer-view.js';
import { followRateLimits } from '../../js/engine/planner.js';
import { makeRng } from '../fixtures/ks-guitar.mjs';

/** Simulation constants (GF §7.3 setup; L_sched from §7.4). */
const SIM = Object.freeze({
  beat: 0.5, // source seconds per beat: a 120 BPM recording
  meter: 4,
  lOut: 0.020,
  lIn: 0.010,
  det: 0.046 + 0.010, // window + processing before an estimate exists
  folSigma: 0.020,
  updateDt: 0.02, // follower updates (50 Hz)
  tickDt: 0.025, // engine ticks
  dt: 0.005, // simulation step
  lSched: 0.2, // stretcher latency + commit margin
  seekMarginS: 0.2, // J + X: a seek's cut must be this far beyond tC
});

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const median = (a) => {
  const s = [...a].sort((p, q) => p - q);
  const n = s.length;
  return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : NaN;
};
const round = (v, d = 4) => (Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : v);

/**
 * The engine: rate segments in output time (a = the rate integral, continuous), plus seek edges that move the
 * song position x by deltaS at tBar.
 */
class SimEngine {
  /** @param {number} rate0 */
  constructor(rate0) {
    /** @type {{t: number, a: number, r: number}[]} */
    this.segs = [{ t: 0, a: 0, r: rate0 }];
    /** @type {{tBar: number, deltaS: number, cutX: number, landX: number, requestedAt: number, refused: boolean}[]} */
    this.edges = [];
    this.histT = [0];
    this.histX = [0];
  }

  /** @param {number} t */
  seg(t) {
    const s = this.segs;
    let i = s.length - 1;
    while (i > 0 && s[i].t > t) i--;
    return s[i];
  }

  /** Arrangement position emitted at output time t. @param {number} t */
  aAt(t) {
    const g = this.seg(t);
    return g.a + g.r * (t - g.t);
  }

  /** @param {number} t */
  rateAt(t) { return this.seg(t).r; }

  /** Song position emitted at output time t. @param {number} t */
  xAt(t) {
    let x = this.aAt(t);
    for (const e of this.edges) if (!e.refused && e.tBar <= t) x += e.deltaS;
    return x;
  }

  /** The planner's rule: a new segment at tC when the rate changes by more than 1e-4. */
  setRate(tC, r) {
    if (Math.abs(r - this.rateAt(tC)) <= 1e-4) return;
    while (this.segs.length > 1 && this.segs[this.segs.length - 1].t >= tC) this.segs.pop();
    this.segs.push({ t: tC, a: this.aAt(tC), r });
  }

  /**
   * A follow-mode seek (§7.4 requestSeek): cut at the first beat (bar) whose entry is still reachable.
   * @param {number} now
   * @param {{deltaS: number, quantize: 'beat'|'bar'}} s
   * @param {boolean} refuse the engine refuses it (nav-pending, too-late, budget)
   */
  seek(now, { deltaS, quantize }, refuse) {
    const tMin = now + SIM.lSched + SIM.seekMarginS;
    const x0 = this.xAt(tMin);
    const unit = quantize === 'bar' ? SIM.beat * SIM.meter : SIM.beat;
    const xb = Math.ceil(x0 / unit - 1e-9) * unit;
    const tBar = tMin + (xb - x0) / this.rateAt(tMin);
    const e = { tBar, deltaS, cutX: xb, landX: xb + deltaS, requestedAt: now, refused: refuse };
    this.edges.push(e);
    return e;
  }
}

/** Runs in which the latency guard fired without `expectLatency` (fix round 4; asserted empty at the end). */
const unexpectedLatency = [];
/** simulate() runs so far, and those without `expectLatency` (the ones the final assertion covers). */
const simRuns = { all: 0, unexpecting: 0 };

/**
 * One closed-loop run.
 * @param {object} o
 */
function simulate(o = {}) {
  const {
    seconds = 180, seed = 1, pref = 1.0, alpha = 0.4, beta = 0.08, gamma = 0.02, A0 = 0, motor = 0.008,
    rtErr = 0, knob = 0.6, bias = true, spiralGuard = true, kappaRef = 1, controller = 'ours', biasStartS = 0,
    tacets = [], lowConf = [], qBase = 1, playerModel = 'predict', scripted = null, offsets = [],
    navPending = [], refuseSeeks = false, notifyRefusals = false, onTick = null, kappa0 = kappaRef,
    measured = true, expectLatency = false,
  } = o;
  const rng = makeRng(seed);
  const eng = new SimEngine(kappaRef);
  const rtTrue = SIM.lOut + SIM.lIn;
  const rtCal = rtTrue + rtErr;
  const ctl = new TempoController({ knob, bias, spiralGuard, meter: SIM.meter });
  ctl.setLatency({ rtS: rtCal, biasS: biasStartS, measured });
  ctl.reset({ kappa: kappa0 });
  const within = (list, t) => list.some(([a, b]) => t >= a && t < b);
  // Player.
  const pPref = SIM.beat / pref;
  let P = SIM.beat / kappaRef;
  let n = 0;
  let tNext = 0;
  /** @type {{t: number, n: number, silent: boolean}[]} */
  const onsets = [];
  // Follower.
  let nextCap = 0;
  /** @type {{avail: number, u: any}[]} */
  const pending = [];
  let folState = 'SETTLE';
  let seedT = 0;
  /** @type {number|null} */
  let closedSince = null;
  let frozenArr = 0;
  let lastArr = 0;
  let applied = 0;
  let remapSec = 0;
  // Logs.
  let nextTick = 0;
  /** @type {any[]} */
  const est = [];
  const log = {
    /** controller output rates (before any engine clamp) */
    rates: /** @type {number[]} */ ([]),
    seeks: /** @type {any[]} */ ([]),
    applied: /** @type {number[]} */ ([]),
    diags: /** @type {any[]} */ ([]),
    spiralAt: /** @type {number|null} */ (null),
    latencyAt: /** @type {number|null} */ (null),
    trackAt: /** @type {number|null} */ (null),
  };
  const offsetAt = (t) => offsets.reduce((s, [t0, dx]) => (t >= t0 ? s + dx : s), 0);
  const lastOnsetBefore = (tq) => {
    let i = onsets.length - 1;
    while (i >= 0 && onsets[i].t > tq) i--;
    return i;
  };
  // The player's position (song s) at tq: interpolation over the last onsets, extrapolated at the current period.
  const playerPos = (tq) => {
    if (scripted) return scripted(tq);
    const i = lastOnsetBefore(tq);
    if (i < 0) return null;
    if (i + 1 < onsets.length) {
      const a = onsets[i];
      const b = onsets[i + 1];
      return (a.n + ((tq - a.t) / (b.t - a.t)) * (b.n - a.n)) * SIM.beat;
    }
    return (onsets[i].n + (tq - onsets[i].t) / P) * SIM.beat;
  };
  // The last output time at which the engine's x crossed xb (history scan).
  const tCross = (xb) => {
    const H = eng.histX;
    const T = eng.histT;
    for (let i = H.length - 1; i > 0; i--) {
      if (H[i - 1] < xb && H[i] >= xb) return T[i - 1] + ((xb - H[i - 1]) / (H[i] - H[i - 1])) * (T[i] - T[i - 1]);
    }
    return null;
  };
  const steps = Math.round(seconds / SIM.dt);
  for (let k = 0; k < steps; k++) {
    const t = k * SIM.dt;
    // ---- player (beat-level SMS model, GF §7.3)
    if (!scripted) {
      while (tNext <= t) {
        const xb = n * SIM.beat;
        const xNow = eng.xAt(t);
        const tc = xb <= xNow ? tCross(xb) : null;
        let th;
        if (tc !== null) th = tc + SIM.lOut;
        else if (playerModel === 'proto') th = tNext;
        else th = t + (xb - xNow) / Math.max(0.1, eng.rateAt(t)) + SIM.lOut;
        const A = tNext - th;
        onsets.push({ t: tNext, n, silent: within(tacets, tNext) });
        P = P - beta * (A - A0) + gamma * (pPref - P);
        tNext = tNext + P - alpha * (A - A0) + rng.normal() * motor;
        n++;
      }
    }
    // ---- follower: an update per 20 ms of capture, available `det` later
    while (nextCap + SIM.det <= t + 1e-12) {
      const tCap = nextCap;
      nextCap = Math.round((nextCap + SIM.updateDt) * 1e6) / 1e6;
      const tPlay = tCap - SIM.lIn;
      if (tPlay <= 0) continue;
      while (applied < eng.edges.length && tCap >= eng.edges[applied].tBar + rtCal) {
        if (!eng.edges[applied].refused) remapSec -= eng.edges[applied].deltaS;
        applied++;
      }
      let pos = playerPos(tPlay);
      if (pos === null) continue;
      pos += offsetAt(tPlay) + rng.normal() * SIM.folSigma;
      let arr = pos + remapSec;
      const sounding = !within(tacets, tPlay);
      if (!sounding) {
        if (closedSince === null) { closedSince = tCap; frozenArr = lastArr; }
        if (tCap - closedSince >= 0.3) folState = 'SILENT';
        arr = frozenArr; // no movement on gated frames
      } else {
        if (closedSince !== null) {
          if (folState === 'SILENT') { folState = 'SETTLE'; seedT = tCap; }
          closedSince = null;
        }
        if (folState === 'SETTLE' && tCap - seedT >= 1) folState = 'TRACK';
        lastArr = arr;
      }
      if (folState === 'TRACK' && log.trackAt === null) log.trackAt = tCap;
      const q = within(lowConf, tCap) ? 0.3 : qBase;
      let conf = 0;
      if (folState === 'SETTLE') conf = 0.5 * q;
      else if (folState === 'TRACK') conf = q * Math.min(1, (tCap - seedT) / 2);
      const u = {
        frame: Math.round(tCap * 50), tCap, refFrame: 0, refSec: arr - remapSec, arrSec: arr, epoch: applied, remapSec,
        state: folState, lostCause: null, conf, kappaMeas: null, levelDb: -20, gateOpen: sounding, runId: 1,
      };
      pending.push({ avail: tCap + SIM.det, u });
    }
    while (pending.length && pending[0].avail <= t + 1e-12) {
      const { avail, u } = /** @type {{avail: number, u: any}} */ (pending.shift());
      if (controller === 'ours') {
        if (ctl.onUpdate(u, avail)) {
          ctl.onSeekApplied(avail);
          log.applied.push(avail);
        }
      } else est.push(u);
    }
    // ---- engine tick
    if (t >= nextTick - 1e-12) {
      nextTick += SIM.tickDt;
      const tS = t + SIM.lSched;
      const lims = followRateLimits(kappaRef);
      const tc = {
        now: t, tS, aPlan: (/** @type {number} */ tt) => eng.aAt(tt), beatLenAtA: () => SIM.beat, kappaRef,
        rPrev: eng.rateAt(tS), rateLimits: lims, clipActive: false, navPending: within(navPending, t), meter: SIM.meter,
      };
      let r;
      /** @type {any} */
      let seek = null;
      if (controller === 'ours') {
        const out = ctl.command(tc);
        r = out.rate;
        seek = out.seek;
        if (out.diag.spiral && log.spiralAt === null) log.spiralAt = t;
        if (out.diag.latency && log.latencyAt === null) log.latencyAt = t;
        log.diags.push(out.diag);
        if (onTick) onTick(out.diag, { t, eng, ctl });
      } else {
        // GF's reactive baseline: slope of the last 2 s of detections + the latest detection's offset from the
        // engine's position now, no latency compensation.
        if (est.length > 20) {
          const m = est.slice(-100);
          const t0 = m[m.length - 1].tCap;
          const slope = lsSlope(m.map((x) => x.tCap - t0), m.map((x) => x.arrSec), m.length) ?? kappaRef;
          r = slope + (m[m.length - 1].arrSec - eng.aAt(t)) / 0.5;
        } else r = kappaRef;
      }
      log.rates.push(r);
      eng.setRate(tS, clamp(r, lims[0], lims[1]));
      if (seek) {
        const refuse = refuseSeeks || tc.navPending;
        const e = eng.seek(t, seek, refuse);
        log.seeks.push({ t, ...seek, tBar: e.tBar, refused: refuse, beatS: SIM.beat / ctl.kappaHat });
        if (refuse && notifyRefusals) ctl.onSeekRefused();
      }
    }
    eng.histT.push(t + SIM.dt);
    eng.histX.push(eng.xAt(t + SIM.dt));
  }
  // ---- metrics (GF §7.3): tempo = beat / median inter-onset interval; asynchrony after 60 s
  const ot = onsets.map((x) => x.t);
  const tempo = (a, b) => {
    const iv = [];
    for (let i = 1; i < onsets.length; i++) if (ot[i - 1] >= a && ot[i] < b) iv.push(ot[i] - ot[i - 1]);
    return SIM.beat / median(iv);
  };
  const asy = [];
  for (const on of onsets) {
    if (on.t <= 60 || on.silent) continue;
    const tc = tCross(on.n * SIM.beat);
    if (tc !== null) asy.push((on.t - (tc + SIM.lOut)) * 1000);
  }
  simRuns.all++;
  if (!expectLatency) simRuns.unexpecting++;
  if (log.latencyAt !== null && !expectLatency) unexpectedLatency.push({ ...o, scripted: Boolean(scripted), onTick: undefined, at: log.latencyAt });
  const tempoStart = scripted ? NaN : tempo(5, 35);
  const tempoEnd = scripted ? NaN : tempo(seconds - 30, seconds);
  return {
    tempoStart,
    tempoEnd,
    /** Drift over the run: the larger of the change against the first 30 s and against the preferred tempo. */
    drift: Math.max(Math.abs(tempoEnd / tempoStart - 1), Math.abs(tempoEnd / pref - 1)),
    asyMed: median(asy.map(Math.abs)),
    asyMean: asy.reduce((s, v) => s + v, 0) / asy.length,
    seeks: log.seeks,
    applied: log.applied,
    spiralAt: log.spiralAt,
    latencyAt: log.latencyAt,
    trackAt: log.trackAt,
    rates: log.rates,
    diags: log.diags,
    biasEnd: ctl.biasS,
    kappaEnd: ctl.kappaHat,
    ctl,
    eng,
  };
}

const summary = {};
const ms = (v) => round(v * 1000, 1);

/**
 * Song position of an open-loop player whose tempo follows `live-guitar-drift.wav`'s curve (§13.3: 1.0 → 1.05 →
 * 0.97 in raised-cosine ramps over 113 s); song s at time t.
 */
const DRIFT_DUR = 113;
const driftRatio = (t) => {
  const u = t / DRIFT_DUR;
  if (u < 0.45) return 1 + 0.05 * (1 - Math.cos(Math.PI * Math.min(1, u / 0.45))) / 2;
  return 1.05 - 0.08 * (1 - Math.cos(Math.PI * Math.min(1, (u - 0.45) / 0.45))) / 2;
};
const DRIFT_STEP = 0.001;
const driftXs = new Float64Array(Math.ceil((DRIFT_DUR + 5) / DRIFT_STEP) + 2);
for (let i = 1; i < driftXs.length; i++) driftXs[i] = driftXs[i - 1] + driftRatio(i * DRIFT_STEP) * DRIFT_STEP;
const driftCurve = (t) => {
  const i = Math.max(0, Math.min(driftXs.length - 2, Math.floor(t / DRIFT_STEP)));
  return driftXs[i] + (t / DRIFT_STEP - i) * (driftXs[i + 1] - driftXs[i]);
};

describe('controller units', () => {
  test('knob parameters are GF §7.2 at f = 0.6', () => {
    const p = knobParams(0.6);
    assert.equal(round(p.tauKappa, 6), 9.5);
    assert.equal(round(p.tauLead, 6), 78);
    assert.equal(round(p.hBeats, 6), 3.8);
    assert.equal(round(p.deltaS, 6), 0.025);
    assert.equal(round(p.dKappaMax, 6), 0.17);
    assert.deepEqual(knobParams(2), knobParams(1));
  });

  test('κ_meas removes the seek remap step (§8.5 item 2), restarts after a position jump and needs ≥ 2 s of usable points', () => {
    // The follower's arrSec steps by −deltaS at a seek's remap and remapSec carries the same step, so
    // y = arrSec − remapSec is continuous. Without the correction a small remap (0.15 s) bends the slope for
    // 3.5 s, and a large one (0.5 s) looks like a jump, which restarts the regression (κ_meas undefined for 2.5 s).
    const run = (step, corrected) => {
      const m = new KappaMeter();
      let remap = 0;
      let maxDev = 0;
      let nulls = 0;
      for (let i = 0; i < 600; i++) {
        const t = i * 0.02;
        if (i === 300) remap -= step;
        const arrSec = 1.03 * t + remap;
        const v = m.push(t, corrected ? arrSec - remap : arrSec, true);
        if (i > 300) {
          if (v === null) nulls++;
          else maxDev = Math.max(maxDev, Math.abs(v - 1.03));
        }
      }
      return { maxDev, nulls };
    };
    for (const step of [0.15, 0.5]) {
      const c = run(step, true);
      assert.ok(c.maxDev < 1e-9 && c.nulls === 0, `corrected, step ${step}: ${JSON.stringify(c)}`);
    }
    const small = run(0.15, false);
    const big = run(0.5, false);
    assert.ok(small.maxDev > 0.02, `uncorrected 0.15 s remap bent κ_meas by only ${small.maxDev}`);
    assert.ok(big.nulls >= 100, `uncorrected 0.5 s remap: κ_meas undefined on ${big.nulls} updates`);
    summary.kappaMeasUncorrected = { step015MaxDev: round(small.maxDev, 4), step05NullUpdates: big.nulls };
    // 99 usable points are too few, 100 are enough.
    let v = null;
    const k = new KappaMeter();
    // At t = 5.5 s the window [1.5, 5.0] s holds updates 75…250; usable from update 151 on gives 100 of them.
    for (let i = 0; i <= 275; i++) v = k.push(i * 0.02, i * 0.02, i >= 151);
    assert.ok(v !== null, 'κ_meas with 100 points');
    const k2 = new KappaMeter();
    for (let i = 0; i <= 275; i++) v = k2.push(i * 0.02, i * 0.02, i >= 152);
    assert.equal(v, null, 'κ_meas with 99 points');
  });

  test('defaults: knob 0.6, bias estimator on (τ 25 s, ±60 ms), spiral guard on', () => {
    const c = new TempoController();
    assert.equal(c.knob, 0.6);
    assert.equal(c.biasEnabled, true);
    assert.equal(c.spiralGuardEnabled, true);
    assert.equal(c.biasTauS, 25);
    assert.equal(round(c.biasMaxS, 6), 0.06);
    assert.equal(c.storedBiasS, null, 'nothing to save before any settled tick');
  });

  test('the controller feeds κ_meas with arrSec − remapSec: a seek remap leaves it continuous', () => {
    // Updates through onUpdate (TRACK, c = 1) of a player at 1.03; at update 300 the follower applies a 0.15 s seek
    // remap (arrSec and remapSec step together, as R2's follower reports them).
    const c = new TempoController();
    let remap = 0;
    let maxDev = 0;
    let defined = 0;
    let remapSeen = false;
    for (let i = 0; i < 600; i++) {
      const t = i * 0.02;
      if (i === 300) remap -= 0.15;
      const applied = c.onUpdate({ tCap: t, arrSec: 1.03 * t + remap, remapSec: remap, state: 'TRACK', conf: 1, runId: 1 }, t + 0.07);
      if (i === 300) remapSeen = applied;
      const k = c.kappaMeas;
      if (i > 300 && k !== null) {
        defined++;
        maxDev = Math.max(maxDev, Math.abs(k - 1.03));
      }
    }
    assert.equal(remapSeen, true, 'onUpdate did not report the remap');
    assert.equal(defined, 299, `κ_meas undefined on ${299 - defined} updates after the remap`);
    assert.ok(maxDev < 1e-9, `κ_meas moved by ${maxDev}`);
  });

  test('outside TRACK, or with a stale update, the rate is clamp(κ̂) with no seek', () => {
    const c = new TempoController();
    c.setLatency({ rtS: 0 });
    c.reset({ kappa: 1.1 });
    const tc = (now, extra = {}) => ({
      now, tS: now + 0.2, aPlan: (t) => t, beatLenAtA: () => 0.5, kappaRef: 1, rPrev: 1.1, rateLimits: [0.75, 1.5],
      clipActive: false, navPending: false, ...extra,
    });
    // A player 2 beats ahead, but SETTLE: no phase correction, no seek.
    c.onUpdate({ tCap: 10, arrSec: 11, remapSec: 0, state: 'SETTLE', conf: 0.5, runId: 1 }, 10.05);
    let out = c.command(tc(10.06));
    assert.equal(out.rate, 1.1);
    assert.equal(out.seek, null);
    // TRACK but 150 ms old: stale.
    c.onUpdate({ tCap: 10.1, arrSec: 11.1, remapSec: 0, state: 'TRACK', conf: 1, runId: 1 }, 10.1);
    out = c.command(tc(10.25));
    assert.equal(out.diag.mode, 'stale');
    assert.equal(out.rate, 1.1);
    assert.equal(out.seek, null);
    // Fresh TRACK, but within the 4 s probation after the follower entered TRACK: no seek, no correction.
    // (e ≈ 0.73 s: more than half a beat, less than half a bar.)
    c.onUpdate({ tCap: 10.3, arrSec: 11.0, remapSec: 0, state: 'TRACK', conf: 1, runId: 1 }, 10.36);
    out = c.command(tc(10.37));
    assert.equal(out.seek, null);
    assert.equal(out.diag.mode, 'probation');
    assert.equal(out.rate, 1.1);
    // A lock that agrees with the band for the probation, then a step of more than a beat: a seek.
    let t = 10.4;
    for (; t < 15; t += 0.02) {
      c.onUpdate({ tCap: t - 0.07, arrSec: (t - 0.07) * 1.1 - 0.073 * 0, remapSec: 0, state: 'TRACK', conf: 1, runId: 1 }, t);
      c.command(tc(t, { aPlan: (x) => (x - 0.07) * 1.1 + 1.1 * 0.07, rPrev: 1.1 }));
    }
    c.onUpdate({ tCap: t - 0.07, arrSec: (t - 0.07) * 1.1 + 0.8, remapSec: 0, state: 'TRACK', conf: 1, runId: 1 }, t);
    out = c.command(tc(t, { aPlan: (x) => (x - 0.07) * 1.1 + 1.1 * 0.07, rPrev: 1.1 }));
    assert.ok(out.seek && out.seek.deltaS > 0.5 && out.seek.deltaS <= 2, `seek ${JSON.stringify(out.seek)} ${JSON.stringify(out.diag)}`);
    assert.equal(out.seek.quantize, 'beat');
  });
});

describe('GF §7.3 reproduction, bias estimator off (prototype player)', () => {
  /** @type {Record<string, any>} */
  const gf = {};
  test('f = 0.6, exact RT: |tempo drift| ≤ 1 % over 180 s and median |A| ≤ 15 ms; the reactive baseline is worse', () => {
    for (const seed of [1, 2, 3]) {
      const ours = simulate({ seed, playerModel: 'proto', bias: false });
      const reactive = simulate({ seed, playerModel: 'proto', controller: 'reactive' });
      gf[`exact.seed${seed}`] = { tempoEnd: round(ours.tempoEnd, 3), drift: round(ours.drift, 4), asyMedMs: round(ours.asyMed, 1), spiral: ours.spiralAt };
      gf[`reactive.seed${seed}`] = { tempoEnd: round(reactive.tempoEnd, 3), asyMedMs: round(reactive.asyMed, 1) };
      assert.ok(ours.drift <= 0.01, `seed ${seed}: drift ${ours.drift}`);
      assert.ok(ours.asyMed <= 15, `seed ${seed}: median |A| ${ours.asyMed} ms`);
      assert.equal(ours.spiralAt, null, `seed ${seed}: the spiral guard fired at exact RT`);
      assert.equal(ours.seeks.length, 0);
      assert.ok(reactive.asyMed > 3 * ours.asyMed && reactive.asyMed > 50, `seed ${seed}: reactive |A| ${reactive.asyMed} vs ${ours.asyMed}`);
    }
  });

  test('RT error +30 ms: final tempo 1.026 ± 0.01 (GF\'s runaway; prototype, no guard)', () => {
    for (const seed of [1, 2, 3]) {
      const r = simulate({ seed, playerModel: 'proto', bias: false, spiralGuard: false, rtErr: 0.03 });
      const g = simulate({ seed, playerModel: 'proto', bias: false, spiralGuard: true, rtErr: 0.03 });
      gf[`rt30.seed${seed}`] = { tempoEnd: round(r.tempoEnd, 3), withGuard: round(g.tempoEnd, 3), guardFired: g.spiralAt };
      assert.ok(Math.abs(r.tempoEnd - 1.026) <= 0.01, `seed ${seed}: ${r.tempoEnd}`);
    }
  });

  test('stubborn player (pref 0.95, γ 0.2) at f = 0.3 / 0.6 / 1.0 → 0.991 / 0.979 / 0.955 (± 0.01)', () => {
    const want = { 0.3: 0.991, 0.6: 0.979, 1.0: 0.955 };
    for (const seed of [1, 2, 3]) {
      for (const [f, w] of Object.entries(want)) {
        const r = simulate({ seed, playerModel: 'proto', bias: false, pref: 0.95, gamma: 0.2, knob: Number(f) });
        gf[`stubborn.f${f}.seed${seed}`] = { tempoEnd: round(r.tempoEnd, 3), asyMedMs: round(r.asyMed, 1), spiral: r.spiralAt };
        assert.ok(Math.abs(r.tempoEnd - w) <= 0.01, `f ${f} seed ${seed}: ${r.tempoEnd} (want ${w})`);
        assert.equal(r.spiralAt, null, `f ${f} seed ${seed}: the spiral guard fired at exact RT`);
      }
    }
    summary.gf = gf;
  });

  test('the core-law rows also hold with the predictive player model', () => {
    /** @type {Record<string, number>} */
    const p = {};
    for (const seed of [1, 2, 3]) {
      const ex = simulate({ seed, bias: false });
      const rt = simulate({ seed, bias: false, spiralGuard: false, rtErr: 0.03 });
      p[`exact.seed${seed}`] = round(ex.tempoEnd, 3);
      p[`rt30.seed${seed}`] = round(rt.tempoEnd, 3);
      assert.ok(ex.drift <= 0.01 && ex.asyMed <= 15, `seed ${seed}: drift ${ex.drift}, |A| ${ex.asyMed}`);
      assert.ok(Math.abs(rt.tempoEnd - 1.026) <= 0.01, `seed ${seed}: rt30 ${rt.tempoEnd}`);
      for (const [f, w] of [[0.3, 0.991], [0.6, 0.979], [1.0, 0.955]]) {
        const st = simulate({ seed, bias: false, pref: 0.95, gamma: 0.2, knob: f });
        p[`stubborn.f${f}.seed${seed}`] = round(st.tempoEnd, 3);
        assert.ok(Math.abs(st.tempoEnd - w) <= 0.01, `stubborn f ${f} seed ${seed}: ${st.tempoEnd}`);
      }
    }
    summary.gfPredictivePlayer = p;
  });
});

describe('bias estimator on (default)', () => {
  test('A0 ∈ {0, −10, −25} ms × compliant/stubborn × f ∈ {0.3, 0.6, 1.0} × 5 seeds: |drift| ≤ 2 % over 180 s, no spiral guard', () => {
    const rows = [];
    let worst = 0;
    for (const A0 of [0, -0.010, -0.025]) {
      for (const [kind, gamma] of [['compliant', 0.02], ['stubborn', 0.2]]) {
        for (const f of [0.3, 0.6, 1.0]) {
          const runs = [1, 2, 3, 4, 5].map((seed) => simulate({ seed, A0, gamma, knob: f }));
          const d = Math.max(...runs.map((r) => r.drift));
          worst = Math.max(worst, d);
          rows.push({
            A0ms: A0 * 1000, kind, f, worstDriftPct: round(d * 100, 2), tempoEnd: runs.map((r) => round(r.tempoEnd, 3)),
            biasMs: runs.map((r) => ms(r.biasEnd)), asyMedMs: runs.map((r) => round(r.asyMed, 1)),
            seeks: runs.reduce((s, r) => s + r.seeks.length, 0), spiral: runs.filter((r) => r.spiralAt !== null).length,
          });
          for (const [i, r] of runs.entries()) {
            assert.ok(r.drift <= 0.02, `A0 ${A0} ${kind} f ${f} seed ${i + 1}: drift ${r.drift}`);
            assert.equal(r.spiralAt, null, `A0 ${A0} ${kind} f ${f} seed ${i + 1}: spiral guard at ${r.spiralAt}`);
            // The estimator learns the player's offset: b ≈ −A0 (the controller's e sits at −A0·κ).
            assert.ok(Math.abs(r.biasEnd + A0) < 0.008, `A0 ${A0} ${kind} f ${f} seed ${i + 1}: b ${r.biasEnd}`);
          }
        }
      }
    }
    summary.estimatorMatrix = { worstDriftPct: round(worst * 100, 2), rows };
  });

  test('RT error +30 ms: |drift| ≤ 2 % (the bias absorbs it)', () => {
    const rows = [];
    for (const [kind, gamma] of [['compliant', 0.02], ['stubborn', 0.2]]) {
      for (const f of [0.3, 0.6, 1.0]) {
        const runs = [1, 2, 3, 4, 5].map((seed) => simulate({ seed, rtErr: 0.03, gamma, knob: f }));
        rows.push({ kind, f, worstDriftPct: round(Math.max(...runs.map((r) => r.drift)) * 100, 2), biasMs: runs.map((r) => ms(r.biasEnd)) });
        for (const r of runs) {
          assert.ok(r.drift <= 0.02, `${kind} f ${f}: drift ${r.drift}`);
          assert.equal(r.spiralAt, null);
        }
      }
    }
    summary.rt30EstimatorOn = rows;
  });

  test('the value saved as Calibration.biasMs is the settled-ticks bias: ≈ the player\'s offset in steady play', () => {
    const rows = [];
    for (const A0 of [0, -0.010, -0.025]) {
      for (const [kind, gamma] of [['compliant', 0.02], ['stubborn', 0.2]]) {
        for (const f of [0.3, 0.6, 1.0]) {
          for (const seed of [1, 2, 3]) {
            const r = simulate({ seed, A0, gamma, knob: f });
            const sb = r.ctl.storedBiasS;
            rows.push({ A0ms: A0 * 1000, kind, f, seed, storedMs: sb === null ? null : ms(sb), settledS: round(r.ctl.settledS, 1), bMs: ms(r.biasEnd) });
            assert.ok(sb !== null, `A0 ${A0} ${kind} f ${f} seed ${seed}: only ${r.ctl.settledS} s settled`);
            assert.ok(Math.abs(sb + A0) < 0.008, `A0 ${A0} ${kind} f ${f} seed ${seed}: stored ${sb}`);
          }
        }
      }
    }
    // Recorded, not asserted: a player who plays steadily for 100 s and then follows the drift curve. Once the loop
    // has settled, e sits inside the dead-band around whatever b holds, so the settled-ticks value follows b to within
    // a few ms (here b ends ≈ 17 ms, below the 26–31 ms of a run that is all drift and saves nothing, next describe).
    const ramp = (t) => (t < 100 ? t : 100 + driftCurve(t - 100));
    const rampRows = [];
    for (const seed of [1, 2, 3]) {
      const r = simulate({ seed, scripted: ramp, seconds: 213 });
      const sb = r.ctl.storedBiasS;
      rampRows.push({ seed, bMs: ms(r.biasEnd), storedMs: sb === null ? null : ms(sb), settledS: round(r.ctl.settledS, 1) });
    }
    summary.storedBias = {
      worstAbsErrMs: Math.max(...rows.map((x) => Math.abs(x.storedMs + x.A0ms))), minSettledS: Math.min(...rows.map((x) => x.settledS)), steadyThenRamp: rampRows,
    };
  });

  test('a stored bias (Calibration.biasMs) is the start value and keeps learning', () => {
    const r = simulate({ seed: 4, A0: -0.025, biasStartS: 0.020, seconds: 60 });
    assert.ok(Math.abs(r.biasEnd - 0.025) < 0.006, `b ${r.biasEnd}`);
    const first = r.diags.find((d) => d.e !== null);
    assert.ok(Math.abs(first.b - 0.020) < 1e-3, `start b ${first.b}`);
  });
});

describe('open-loop players (the follow spec\'s live take is one)', () => {
  // A recorded take does not listen to the band. Its tempo curve here imitates `live-guitar-drift.wav`
  // (§13.3: 1.0 → 1.05 → 0.97 in raised-cosine ramps over the song).
  const dur = DRIFT_DUR;
  const drift = driftCurve;
  const align = (r, x, from, to) => {
    let s = 0;
    let n = 0;
    let max = 0;
    for (let t = from; t < to; t += 0.05) {
      const d = Math.abs(r.eng.xAt(t - SIM.lOut) - x(t));
      s += d;
      n++;
      max = Math.max(max, d);
    }
    return { meanMs: (s / n) * 1000, maxMs: max * 1000 };
  };

  test('drift curve: the estimator does not absorb the tempo lag and the guard stays quiet', () => {
    const rows = [];
    for (const seed of [1, 2, 3]) {
      const on = simulate({ seed, scripted: drift, seconds: dur });
      const off = simulate({ seed, scripted: drift, seconds: dur, bias: false, spiralGuard: false });
      const a = align(on, drift, 16, dur - 4);
      const b = align(off, drift, 16, dur - 4);
      const sb = on.ctl.storedBiasS;
      rows.push({ seed, meanMs: round(a.meanMs, 1), maxMs: round(a.maxMs, 1), coreLawMeanMs: round(b.meanMs, 1), biasMs: ms(on.biasEnd), storedBiasMs: sb === null ? null : ms(sb), settledS: round(on.ctl.settledS, 1), seeks: on.seeks.length, spiral: on.spiralAt });
      assert.equal(on.spiralAt, null, `seed ${seed}: the spiral guard fired on an accelerating player`);
      // The tempo lag the operational b absorbs on the ramps is not saved: too few settled ticks (< 20 s).
      assert.equal(sb, null, `seed ${seed}: stored bias ${sb} (b ${on.biasEnd}, ${on.ctl.settledS} s settled)`);
      assert.equal(on.seeks.length, 0);
      assert.ok(a.meanMs <= b.meanMs + 10, `seed ${seed}: the estimator costs ${a.meanMs - b.meanMs} ms`);
      assert.ok(a.meanMs <= 70, `seed ${seed}: mean alignment ${a.meanMs} ms`);
    }
    // Recorded trade-offs (not asserted): an open-loop player at a constant 1.03, and GF's stubborn player.
    const c103 = simulate({ seed: 1, scripted: (t) => 1.03 * t, seconds: 120 });
    const c103off = simulate({ seed: 1, scripted: (t) => 1.03 * t, seconds: 120, bias: false, spiralGuard: false });
    const stub = [0.3, 0.6, 1.0].map((f) => round(simulate({ seed: 1, pref: 0.95, gamma: 0.2, knob: f }).tempoEnd, 3));
    summary.openLoop = {
      drift: rows,
      constant103: { meanMs: round(align(c103, (t) => 1.03 * t, 16, 116).meanMs, 1), coreLawMeanMs: round(align(c103off, (t) => 1.03 * t, 16, 116).meanMs, 1), biasMs: ms(c103.biasEnd) },
      stubbornPref095EstimatorOn: stub,
    };
  });
});

describe('spiral guard (§8.5 item 6)', () => {
  test('never fires in any exact-RT run; fires within 90 s at RT +60 ms with the estimator off (f = 0.6)', () => {
    let runs = 0;
    const fired = [];
    for (const bias of [false, true]) {
      for (const gamma of [0.02, 0.2]) {
        for (const pref of [0.95, 1.0, 1.05]) {
          for (const f of [0.3, 0.6, 1.0]) {
            for (const A0 of bias ? [0, -0.010, -0.025] : [0]) {
              for (const seed of [1, 2, 3]) {
                const r = simulate({ seed, bias, gamma, pref, knob: f, A0 });
                runs++;
                if (r.spiralAt !== null) fired.push({ bias, gamma, pref, f, A0, seed, at: r.spiralAt });
              }
            }
          }
        }
      }
    }
    assert.deepEqual(fired, [], `fired in exact-RT runs: ${JSON.stringify(fired)}`);
    const at60 = [];
    for (const [kind, gamma] of [['compliant', 0.02], ['stubborn', 0.2]]) {
      for (const seed of [1, 2, 3, 4, 5]) {
        const r = simulate({ seed, rtErr: 0.06, knob: 0.6, gamma, bias: false });
        const noGuard = simulate({ seed, rtErr: 0.06, knob: 0.6, gamma, bias: false, spiralGuard: false });
        at60.push({ kind, seed, firedAt: r.spiralAt, tempoEnd: round(r.tempoEnd, 3), tempoEndWithoutGuard: round(noGuard.tempoEnd, 3) });
        if (kind === 'compliant') assert.ok(r.spiralAt !== null && r.spiralAt <= 90, `seed ${seed}: fired at ${r.spiralAt}`);
      }
    }
    // After it fires: κ̂ frozen for 10 s and f halved.
    const r = simulate({ seed: 1, rtErr: 0.06, knob: 0.6, bias: false, seconds: 70 });
    const i = r.diags.findIndex((d) => d.spiral);
    const k0 = r.diags[i].kappaHat;
    const frozen = r.diags.filter((d) => d.t > r.spiralAt && d.t < r.spiralAt + 9.9);
    assert.ok(frozen.every((d) => d.kappaHat === k0 && d.mode === 'frozen'), 'κ̂ frozen for 10 s');
    assert.ok(frozen.every((d) => d.knob === 0.3), 'f halved');
    summary.spiralGuard = { exactRtRuns: runs, exactRtFires: fired.length, rt60: at60, constants: {
      meanMs: CONTROL.spiralMeanMs, windowS: CONTROL.spiralWindowS, slopePerMin: CONTROL.spiralSlopePerMin, slopeWindowS: CONTROL.spiralSlopeWindowS,
    } };
  });
});

describe('seeks and gating (§8.5 items 3–4)', () => {
  test('a 4-bar guitar tacet produces zero seek requests (at the start and mid-song)', () => {
    const rows = [];
    for (const seed of [1, 2, 3, 4, 5]) {
      for (const tacets of [[[0, 8]], [[60, 68]], [[0, 8], [100, 108]]]) {
        const r = simulate({ seed, tacets, seconds: 120 });
        rows.push({ seed, tacets: JSON.stringify(tacets), seeks: r.seeks.length });
        assert.equal(r.seeks.length, 0, `seed ${seed} tacets ${JSON.stringify(tacets)}: ${JSON.stringify(r.seeks)}`);
        // During the tacet the controller holds κ̂ (no TRACK phase correction).
        const inTacet = r.diags.filter((d) => tacets.some(([a, b]) => d.t > a + 0.6 && d.t < b));
        assert.ok(inTacet.every((d) => d.e === null), 'no phase error during the tacet');
      }
    }
    // Why the gating matters: the error an ungated controller would see in the same tacet (refSec frozen while
    // tCap runs on) passes −1 beat within about one beat, which would request a backward seek.
    let ungatedMin = Infinity;
    let crossedAt = null;
    simulate({
      seed: 1, tacets: [[60, 68]], seconds: 70,
      onTick: (d, { t, eng, ctl }) => {
        const u = ctl.update;
        if (!u || t < 60 || t > 68) return;
        const tS = t + SIM.lSched;
        const e = u.arrSec + ctl.kappaHat * (tS - u.tCap + ctl.rtEffS) - eng.aAt(tS);
        ungatedMin = Math.min(ungatedMin, e);
        if (crossedAt === null && e <= -SIM.beat) crossedAt = t;
      },
    });
    assert.ok(ungatedMin < -4 * SIM.beat && crossedAt !== null && crossedAt < 60 + 1.2, `ungated e min ${ungatedMin}, −1 beat at ${crossedAt}`);
    summary.tacet = { runs: rows.length, seeks: 0, ungatedErrorMinS: round(ungatedMin, 3), ungatedMinusOneBeatAfterS: round(crossedAt - 60, 3) };
  });

  test('with κ_ref = 0.6 the commanded rate stays within [0.5, 0.9]', () => {
    let lo = Infinity;
    let hi = -Infinity;
    for (const [pref, rtErr, offs] of [[0.6, 0, []], [0.45, 0, []], [0.8, 0, []], [0.6, 0.06, []], [0.6, 0, [[40, 0.4], [70, -0.7]]]]) {
      for (const seed of [1, 2]) {
        const r = simulate({ seed, kappaRef: 0.6, pref, rtErr, offsets: offs, seconds: 120, gamma: 0.2 });
        lo = Math.min(lo, ...r.rates);
        hi = Math.max(hi, ...r.rates);
      }
    }
    // An open-loop player 1.5 s ahead, then 1.5 s behind, with every seek refused: the phase correction asks
    // for more than the limits allow, and the rate sits at 0.9, then at 0.5.
    const pushed = simulate({ seed: 1, kappaRef: 0.6, scripted: (t) => 0.6 * t, offsets: [[30, 1.5], [60, -1.5]], seconds: 90, refuseSeeks: true });
    const pLo = Math.min(...pushed.rates);
    const pHi = Math.max(...pushed.rates);
    lo = Math.min(lo, pLo);
    hi = Math.max(hi, pHi);
    assert.ok(lo >= 0.5 - 1e-9 && hi <= 0.9 + 1e-9, `rates ${lo}…${hi}`);
    assert.ok(Math.abs(pHi - 0.9) < 1e-9 && Math.abs(pLo - 0.5) < 1e-9, `the limits were not reached: ${pLo}…${pHi}`);
    summary.kappaRef06 = { rateMin: round(lo, 4), rateMax: round(hi, 4) };
  });

  /** A player who keeps 1.0× and shifts position by `offsets` (an open-loop, scripted player). */
  const scripted = (rate = 1) => (t) => t * rate;

  test('seek lockout: after a seek the next waits for onSeekApplied + 2 beats; no seek is larger than one bar', () => {
    // Repeated position steps of 0.6–1.6 beats every 1.2 s for 30 s: many seek triggers.
    const offs = [];
    for (let k = 0; k < 25; k++) offs.push([40 + 1.2 * k, (k % 2 ? 0.3 : 0.8) * (k % 3 ? 1 : -1)]);
    let total = 0;
    let maxDelta = 0;
    let minGapBeats = Infinity;
    for (const seed of [1, 2, 3]) {
      for (const f of [0.3, 0.6, 1.0]) {
        const r = simulate({ seed, scripted: scripted(1), offsets: offs, seconds: 90, knob: f });
        total += r.seeks.length;
        assert.ok(r.seeks.length >= 3, `seed ${seed} f ${f}: only ${r.seeks.length} seeks`);
        for (let i = 0; i < r.seeks.length; i++) {
          const s = r.seeks[i];
          maxDelta = Math.max(maxDelta, Math.abs(s.deltaS));
          assert.ok(Math.abs(s.deltaS) <= SIM.beat * SIM.meter + 1e-9, `seek ${s.deltaS} > 1 bar`);
          assert.equal(s.quantize, f >= 0.5 ? 'beat' : 'bar');
          if (i === 0) continue;
          // The previous seek's remap reached the controller at applied[i − 1]; the next one waits 2 beats more.
          const prevApplied = r.applied.find((a) => a > r.seeks[i - 1].t);
          assert.ok(prevApplied !== undefined && prevApplied <= s.t, `seek ${i} at ${s.t} before the previous remap`);
          const gapBeats = (s.t - prevApplied) / r.seeks[i - 1].beatS;
          minGapBeats = Math.min(minGapBeats, gapBeats);
          assert.ok(gapBeats >= 2 - 1e-6, `seek ${i}: ${gapBeats} beats after the remap`);
        }
      }
    }
    // Large offsets (up to 3 bars) in random order: every seek ≤ 1 bar.
    for (const seed of [1, 2, 3, 4, 5]) {
      const rng = makeRng(100 + seed);
      const big = [];
      for (let k = 0; k < 8; k++) big.push([30 + 8 * k, (rng.uniform() * 6 - 3)]);
      const r = simulate({ seed, scripted: scripted(1), offsets: big, seconds: 100 });
      for (const s of r.seeks) {
        maxDelta = Math.max(maxDelta, Math.abs(s.deltaS));
        assert.ok(Math.abs(s.deltaS) <= SIM.beat * SIM.meter + 1e-9, `seed ${seed}: seek ${s.deltaS}`);
      }
      total += r.seeks.length;
    }
    summary.seeks = { total, maxAbsDeltaS: round(maxDelta, 3), oneBarS: SIM.beat * SIM.meter, minGapAfterRemapBeats: round(minGapBeats, 2) };
  });

  test('a refused seek releases the lockout (2 beats after a notice, else at the timeout); no seek while a navigation edge is pending', () => {
    const offs = [[40, 0.7]];
    // Refused with a notice (onSeekRefused): the next request may come 2 beats later.
    const notified = simulate({ seed: 1, scripted: scripted(1), offsets: offs, seconds: 50, refuseSeeks: true, notifyRefusals: true });
    assert.ok(notified.seeks.length >= 2, `only ${notified.seeks.length} requests`);
    const gapN = notified.seeks[1].t - notified.seeks[0].t;
    const beatS = notified.seeks[0].beatS;
    assert.ok(gapN >= 2 * beatS - 1e-6 && gapN <= 2 * beatS + 0.05, `after a notified refusal the next seek came ${gapN} s later`);
    // Refused without a notice: the lockout holds until 2 bars + 1.5 s + RT after the request.
    const silent = simulate({ seed: 1, scripted: scripted(1), offsets: offs, seconds: 50, refuseSeeks: true });
    const t0 = silent.seeks[0].t;
    const limit = 2 * 2 / silent.diags.find((d) => d.t >= t0).kappaHat + CONTROL.lockoutTimeoutS + 0.03;
    const next = silent.seeks[1]?.t ?? Infinity;
    const locked = silent.diags.filter((d) => d.t > t0 && d.t < Math.min(next, t0 + limit - 0.03));
    const free = silent.diags.filter((d) => d.t > t0 + limit + 0.03 && d.t < next);
    assert.ok(locked.length > 100 && locked.every((d) => d.lockout), 'lockout held until the timeout');
    assert.ok(free.every((d) => !d.lockout), 'lockout released after the timeout');
    assert.ok(next >= t0 + limit - 1e-6, `a second request at ${next - t0} s, before the timeout ${limit}`);
    // A pending navigation edge: no request while it holds, although the error exceeds one beat.
    const nav = simulate({ seed: 1, scripted: scripted(1), offsets: offs, seconds: 50, navPending: [[39, 45]] });
    assert.ok(nav.seeks.every((s) => s.t >= 45), `seek during a pending navigation edge: ${JSON.stringify(nav.seeks)}`);
    assert.ok(nav.diags.some((d) => d.t > 40.1 && d.t < 45 && Math.abs(d.eBias ?? 0) >= SIM.beat), 'the trigger held while navigation was pending');
    summary.refusal = { notifiedGapS: round(gapN, 3), notifiedGapBeats: round(gapN / beatS, 2), timeoutS: round(limit, 3), secondRequestAfterS: round(next - t0, 3) };
  });

  test('a 3-bar player offset in TRACK yields "band leads" and no seek; it ends when the player comes back', () => {
    for (const seed of [1, 2, 3]) {
      const r = simulate({ seed, scripted: scripted(1), offsets: [[40, 6], [60, -6]], seconds: 80 });
      assert.equal(r.seeks.length, 0, `seed ${seed}: seeks ${JSON.stringify(r.seeks)}`);
      const lead = r.diags.filter((d) => d.bandLeads);
      assert.ok(lead.length > 0, 'band leads never set');
      const first = lead[0].t;
      // The follower reports the offset from tCap = 40.01 s, ≈ 66 ms later; band leads after 2 more beats.
      assert.ok(first > 40 && first < 40 + 0.07 + 2 * SIM.beat + 0.1, `band leads at ${first}`);
      assert.ok(lead.every((d) => d.t < 60.2), 'band leads after the player came back');
      // From the moment the error exceeds a bar: no phase correction; κ̂ held (8 s, then relaxing to κ_ref as in LOST).
      const away = r.diags.filter((d) => d.t > 40.1 && d.t < 60);
      assert.ok(away.every((d) => d.rCmd === null && d.seek === null), 'phase correction while more than a bar away');
      const held = away.filter((d) => d.t < away[0].t + 7.9);
      assert.ok(held.every((d) => d.kappaHat === held[0].kappaHat), 'κ̂ not held');
      assert.ok(away.every((d) => Math.abs(d.rate - d.kappaHat) < 0.01), 'rate not at κ̂');
      summary.bandLeads = { ...(summary.bandLeads ?? {}), [`seed${seed}`]: { at: round(first, 3), until: round(lead[lead.length - 1].t, 3) } };
    }
  });

  test('a 10 s low-confidence window (c = 0.3, as R2 measured early in chorus 2): no seeks, no bias learning, the band keeps following', () => {
    // §8.5 weights the phase correction and the κ̂ update by c and gates κ_meas at c ≥ 0.5. The follower's c sits
    // near 0 for 10–20 s in choruses while its position is accurate (R3 handback), so in TRACK the controller uses
    // max(c, 1) once the 4 s probation is over and κ_meas uses every TRACK/SETTLE update; c still gates seeks and
    // the bias. A player who changes tempo inside such a window is still followed.
    const rows = [];
    for (const seed of [1, 2, 3, 4, 5]) {
      const r = simulate({ seed, lowConf: [[60, 70]], seconds: 120 });
      const w = r.diags.filter((d) => d.t > 61 && d.t < 70);
      const bSpan = Math.max(...w.map((d) => d.b)) - Math.min(...w.map((d) => d.b));
      const eMax = Math.max(...w.map((d) => Math.abs(d.e ?? 0)));
      rows.push({ seed, seeks: r.seeks.length, biasSpanMs: ms(bSpan), maxAbsEms: ms(eMax), tempoEnd: round(r.tempoEnd, 3) });
      assert.equal(r.seeks.length, 0);
      assert.ok(w.every((d) => d.rCmd !== null && d.mode === 'track'), 'no phase correction in the window');
      assert.ok(w.filter((d) => d.kappaMeas !== null).length > 0.9 * w.length, 'κ_meas undefined in the window');
      assert.ok(bSpan < 1e-12, `the bias learned from c < 0.5 (${bSpan})`);
      assert.ok(eMax < 0.1 && Math.abs(r.tempoEnd - 1) < 0.01, `|e| ${eMax}, tempo ${r.tempoEnd}`);
    }
    // An open-loop player who speeds up by 3 % inside the window is followed through it.
    const x = (t) => (t < 60 ? t : t < 70 ? 60 + (t - 60) + 0.0015 * (t - 60) ** 2 : 70.15 + 1.03 * (t - 70));
    const r = simulate({ seed: 1, scripted: x, lowConf: [[60, 70]], seconds: 90 });
    const eWin = Math.max(...r.diags.filter((d) => d.t > 60 && d.t < 75).map((d) => Math.abs(d.e ?? 0)));
    const kEnd = r.diags.find((d) => d.t >= 75).kappaHat;
    rows.push({ rampInWindow: { maxAbsEms: ms(eWin), kappaAt75: round(kEnd, 4), seeks: r.seeks.length } });
    assert.ok(eWin < 0.15 && kEnd > 1.01 && r.seeks.length === 0, `ramp: |e| ${eWin}, κ̂ ${kEnd}, seeks ${r.seeks.length}`);
    summary.lowConfidence = rows;
  });

  test('seeks need c ≥ 0.5 (§8.5 item 4): a seek-worthy error inside a c = 0.3 window gets no seek; the same error at c = 1 does', () => {
    // Integration round 3: the low-confidence test above has no seek-worthy error, so it could not catch a missing c gate.
    const offs = [[64, 0.7]];
    const low = simulate({ seed: 1, scripted: scripted(1), offsets: offs, lowConf: [[60, 75]], seconds: 80 });
    const high = simulate({ seed: 1, scripted: scripted(1), offsets: offs, seconds: 80 });
    const inWin = (r) => r.seeks.filter((q) => q.t > 64 && q.t < 75);
    assert.ok(inWin(high).length >= 1, `c = 1: no seek for a 0.7 s error (${JSON.stringify(high.seeks)})`);
    assert.ok(low.diags.some((d) => d.t > 64.2 && d.t < 75 && Math.abs(d.eBias ?? 0) >= SIM.beat), 'the error is seek-worthy inside the window');
    assert.equal(inWin(low).length, 0, `c = 0.3: seeks ${JSON.stringify(inWin(low))}`);
    summary.seekConfGate = { seeksAtC1: inWin(high).length, seeksAtC03: inWin(low).length };
  });

  test('a follower that locks a bar ahead right after its seed (probation): band leads, no seek, the band stays with the player', () => {
    // The follower re-seeds at the band's position after a tacet; 0.2 s into TRACK it reports the player a bar ahead
    // for 8 s, then slides back (as R2's follower did after the first entry of basic's verse in the follow spec).
    const rows = [];
    for (const seed of [1, 2, 3]) {
      const slide = [];
      for (let k = 1; k <= 20; k++) slide.push([49.2 + 0.1 * k, -0.1]);
      const r = simulate({ seed, scripted: (t) => t, tacets: [[30, 40]], offsets: [[41.2, 2], ...slide], seconds: 70 });
      const lead = r.diags.filter((d) => d.bandLeads);
      const align = Math.max(...r.diags.filter((d) => d.t > 40 && d.t < 70).map((d) => Math.abs(r.eng.xAt(d.t - SIM.lOut) - d.t)));
      rows.push({ seed, seeks: r.seeks.length, bandLeadsFrom: lead.length ? round(lead[0].t, 2) : null, until: lead.length ? round(lead[lead.length - 1].t, 2) : null, maxAbsAlignMs: ms(align) });
      assert.equal(r.seeks.length, 0, `seed ${seed}: ${JSON.stringify(r.seeks)}`);
      assert.ok(lead.length && lead[0].t < 41.6 && lead[lead.length - 1].t > 49, `seed ${seed}: band leads ${lead[0]?.t}…${lead[lead.length - 1]?.t}`);
      assert.ok(align < 0.08, `seed ${seed}: the band moved ${align} s away from the player`);
    }
    // The band itself drifts while it holds κ̂ (here κ̂ starts 3 % slow): once the follower is back on the player,
    // the gap exceeds half a beat, so "agrees again" never comes. Four seconds of consistent positions within half a
    // bar end the suspicion instead, and the normal corrections close the gap.
    for (const seed of [1, 2, 3]) {
      const slide = [];
      for (let k = 1; k <= 20; k++) slide.push([16.2 + 0.1 * k, -0.1]);
      const r = simulate({ seed, scripted: (t) => t, tacets: [[0, 8]], offsets: [[9.2, 2], ...slide], seconds: 60, kappa0: 0.97 });
      const lead = r.diags.filter((d) => d.bandLeads);
      const lateAlign = Math.max(...r.diags.filter((d) => d.t > 40 && d.t < 60).map((d) => Math.abs(r.eng.xAt(d.t - SIM.lOut) - d.t)));
      // (The band then sits 50–70 ms behind: the bias estimator absorbed the lag of κ̂ catching up, R3 handback.)
      rows.push({ seed, drift: true, seeks: r.seeks.length, bandLeadsUntil: lead.length ? round(lead[lead.length - 1].t, 2) : null, lateMaxAbsAlignMs: ms(lateAlign), biasMs: ms(r.biasEnd) });
      assert.ok(lead.length && lead[lead.length - 1].t < 26, `seed ${seed}: band leads until ${lead[lead.length - 1]?.t}`);
      assert.ok(lateAlign < 0.08, `seed ${seed}: alignment ${lateAlign} s after the suspicion ended`);
    }
    summary.suspectLock = rows;
  });
});

describe('resumed run (fix round 4, T3)', () => {
  // Follow switched back on mid-run: follow-service seeds the follower at the player's extrapolated position and
  // starts the run with newRun({resume: true}). Here the band plays at rate 1 (a = t) and the player is `offsetS`
  // ahead; the follower reports SETTLE until `trackAt`, then TRACK with confidence c. A seek of δ applies at its
  // request + 0.4 s (remapSec −= δ, onSeekApplied), which closes the error.
  const run = ({ resume = true, offsetS = 0.25, trackAt = 1, c = 0.8, cUntil = Infinity, cLow = c, seconds = 9, stateAt = null } = {}) => {
    const ctl = new TempoController({ knob: 0.6, meter: SIM.meter });
    ctl.setLatency({ rtS: 0, biasS: 0 });
    ctl.reset({ kappa: 1 });
    ctl.newRun({ kappa: 1, resume });
    /** @type {{t: number, deltaS: number, tBar: number}[]} */
    const seeks = [];
    let nextUp = 0;
    for (let t = 0; t <= seconds; t = Math.round((t + 0.005) * 1e6) / 1e6) {
      if (t >= nextUp) {
        nextUp = Math.round((nextUp + 0.02) * 1e6) / 1e6;
        const remapSec = -seeks.filter((s) => s.tBar <= t).reduce((a, s) => a + s.deltaS, 0);
        const state = stateAt ? stateAt(t) : t < trackAt ? 'SETTLE' : 'TRACK';
        const conf = state === 'TRACK' ? (t < cUntil ? cLow : c) : 0.5;
        const u = { tCap: t, refSec: t + offsetS, arrSec: t + offsetS + remapSec, remapSec, state, conf, runId: 1 };
        if (ctl.onUpdate(/** @type {any} */ (u), t + 0.01)) ctl.onSeekApplied(t + 0.01);
      }
      if (Math.abs(t / 0.025 - Math.round(t / 0.025)) < 1e-6) {
        const out = ctl.command({ now: t, tS: t + SIM.lSched, aPlan: (a) => a, beatLenAtA: () => SIM.beat, kappaRef: 1, rPrev: 1, rateLimits: followRateLimits(1), clipActive: false, navPending: false, meter: SIM.meter });
        if (out.seek) seeks.push({ t, deltaS: out.seek.deltaS, tBar: t + 0.4 });
      }
    }
    return seeks;
  };

  test('one catch-up seek once the first lock has held 1 s (inside its probation); none without resume, below 0.1 s, beyond a beat or at c < 0.5', () => {
    const P = CONTROL.probationS;
    const r = run();
    assert.equal(r.length, 1, JSON.stringify(r));
    assert.ok(r[0].t >= 1 + CONTROL.resumeSeekAfterS && r[0].t < 1 + CONTROL.resumeSeekAfterS + 0.1, `catch-up at ${r[0].t} s (TRACK at 1 s)`);
    assert.ok(Math.abs(r[0].deltaS - 0.25) < 0.01, `deltaS ${r[0].deltaS}`);
    // Without resume the probation blocks it (the ordinary rule may seek once the probation is over).
    assert.ok(run({ resume: false }).every((s) => s.t >= 1 + P), 'a seek inside the probation without resume');
    // Below resumeSeekMinS: nothing to catch up.
    assert.equal(run({ offsetS: 0.05 }).length, 0);
    // More than a beat off inside the probation is held (a suspected wrong lock), so no catch-up either.
    assert.ok(run({ offsetS: 0.7 }).every((s) => s.t >= 1 + P), 'a catch-up beyond a beat');
    // c < 0.5 for the whole probation: the chance ends with it (later seeks follow the ordinary rule only).
    const low = run({ cLow: 0.3, cUntil: 1 + P + 0.5 });
    assert.ok(low.every((s) => s.t >= 1 + P + 0.5), `low confidence: ${JSON.stringify(low)}`);
    // The chance belongs to the first lock (T3 verification round 2, problem 2): a first lock that ends inside its
    // probation (here 1.5 s at c 0.3, then LOST for 1 s) leaves none for the next lock, whose seeks follow the
    // ordinary rule (after its own probation).
    const carry = run({ cLow: 0.3, cUntil: 2.5, stateAt: (t) => (t < 1 ? 'SETTLE' : t < 2.5 ? 'TRACK' : t < 3.5 ? 'LOST' : 'TRACK'), seconds: 10 });
    assert.ok(carry.every((s) => s.t >= 3.5 + P), `a catch-up in a later lock: ${JSON.stringify(carry)}`);
    // A plain newRun() after a resumed one has no catch-up left.
    const ctl = new TempoController();
    ctl.newRun({ kappa: 1, resume: true });
    ctl.newRun({ kappa: 1 });
    assert.equal(ctl.resume, false);
    summary.resumeCatchUp = { seekAtS: round(r[0].t, 3), deltaS: round(r[0].deltaS, 3), carryOverSeeks: carry.map((s) => round(s.t, 3)) };
  });
});

describe('latency guard (fix round 4, T4): a measured round trip with the bias estimator on', () => {
  // The configuration the spiral guard leaves unarmed (§8.5 as built item 6). A round trip that is off by more than
  // the estimator's ±60 ms (the output changed after calibrating: Bluetooth headphones add 150–250 ms) made the band
  // and a compliant player spiral (κ 1.116–1.119 after 180 s at +120 ms, R3 verification). "RT error" here is the
  // calibrated round trip minus the true one, as in the rest of this file.
  test('RT error +120 ms: fires within 90 s on all 5 seeds and κ̂ ends within 0.03 of the player\'s tempo; the warning flag is raised', () => {
    const rows = [];
    for (const [kind, gamma] of [['compliant', 0.02], ['stubborn', 0.2]]) {
      for (const seed of [1, 2, 3, 4, 5]) {
        const r = simulate({ seed, rtErr: 0.12, gamma, expectLatency: true });
        const fire = r.diags.find((d) => d.latency);
        rows.push({ kind, seed, firedAt: r.latencyAt, kappaEnd: round(r.kappaEnd, 4), playerTempoEnd: round(r.tempoEnd, 4), bAfterMs: fire ? ms(fire.b) : null, bEndMs: ms(r.biasEnd), knob: fire?.knob ?? null });
        assert.ok(r.latencyAt !== null && r.latencyAt <= 90, `${kind} seed ${seed}: the guard fired at ${r.latencyAt}`);
        assert.ok(fire.spiral === true && fire.knob === 0.3, `${kind} seed ${seed}: the firing tick ${JSON.stringify(fire)}`);
        // The criterion: κ̂ ends within 0.03 of the player's tempo (integration round 4: asserted directly; the
        // player's own tempo is 1.0 (pref), and both also end near it).
        assert.ok(Math.abs(r.kappaEnd - r.tempoEnd) <= 0.03, `${kind} seed ${seed}: κ̂ ${r.kappaEnd} against the player's ${r.tempoEnd}`);
        assert.ok(Math.abs(r.kappaEnd - 1) <= 0.03, `${kind} seed ${seed}: κ̂ ends at ${r.kappaEnd}`);
        assert.ok(Math.abs(r.tempoEnd - 1) <= 0.03, `${kind} seed ${seed}: the player ends at ${r.tempoEnd}`);
        // The offset is now held by b (beyond ±60 ms), and nothing learned against this calibration is saved.
        assert.ok(r.biasEnd > 0.08 && r.biasEnd <= CONTROL.latencyWideMs / 1000, `${kind} seed ${seed}: b ${r.biasEnd}`);
        assert.equal(r.ctl.latencyAlarm, true);
        assert.equal(r.ctl.storedBiasS, null);
      }
    }
    // Without any guard the same runs spiral (the round-3 controller's behaviour).
    const off = [1, 2, 3].map((seed) => simulate({ seed, rtErr: 0.12, spiralGuard: false }));
    for (const r of off) assert.ok(r.kappaEnd > 1.09 && r.latencyAt === null, `unguarded κ̂ ${r.kappaEnd}`);
    summary.latencyGuard = { rt120: rows, unguardedKappaEnd: off.map((r) => round(r.kappaEnd, 4)) };
  });

  test('larger round-trip errors (the Bluetooth range) are caught too; the other sign is recorded', () => {
    const rows = [];
    for (const rtErr of [0.15, 0.2, 0.25]) {
      for (const seed of [1, 2, 3]) {
        const r = simulate({ seed, rtErr, expectLatency: true });
        rows.push({ rtErrMs: rtErr * 1000, seed, firedAt: r.latencyAt, kappaEnd: round(r.kappaEnd, 4), playerTempoEnd: round(r.tempoEnd, 4) });
        assert.ok(r.latencyAt !== null && r.latencyAt <= 90, `+${rtErr * 1000} ms seed ${seed}: fired at ${r.latencyAt}`);
        assert.ok(Math.abs(r.kappaEnd - r.tempoEnd) <= 0.03 && Math.abs(r.kappaEnd - 1) <= 0.03 && Math.abs(r.tempoEnd - 1) <= 0.03, `+${rtErr * 1000} ms seed ${seed}: κ̂ ${r.kappaEnd}, player ${r.tempoEnd}`);
      }
    }
    // A calibrated round trip that is too short (the sign of "wired calibration, then Bluetooth"): the band slows down.
    // The estimator learns that offset only when the player's tempo agrees with κ̂ early on, so the guard sees it in
    // some runs only (T4 handback); recorded, not asserted. Follow-service's output check is the first defence there.
    const neg = [];
    for (const rtErr of [-0.12, -0.2]) {
      for (const seed of [1, 2, 3, 4, 5]) {
        const r = simulate({ seed, rtErr, expectLatency: true });
        neg.push({ rtErrMs: rtErr * 1000, seed, firedAt: r.latencyAt, kappaEnd: round(r.kappaEnd, 4), bEndMs: ms(r.biasEnd) });
      }
    }
    summary.latencyGuardMore = { positive: rows, negative: neg };
  });

  test('no evidence where the spiral guard was already armed, nor for steady open-loop players off κ_ref', () => {
    // Steady open-loop players at 0.95 / 1.05 / 1.08 pin b at 60 ms (R3 trade-off, item 7) but κ̂ settles: no firing
    // (the final assertion of this file checks every simulate() call; these runs are added for it).
    for (const k of [0.95, 1.05, 1.08]) simulate({ seed: 1, scripted: (t) => k * t, seconds: 180 });
    // With the browser's estimate (not measured) or the estimator off, the spiral guard keeps its job: +60 ms fires it,
    // not the latency guard.
    const est = simulate({ seed: 1, rtErr: 0.12, measured: false });
    assert.ok(est.spiralAt !== null && est.latencyAt === null, `estimate: spiral ${est.spiralAt}, latency ${est.latencyAt}`);
    const offB = simulate({ seed: 1, rtErr: 0.06, bias: false });
    assert.ok(offB.spiralAt !== null && offB.latencyAt === null, `estimator off: spiral ${offB.spiralAt}, latency ${offB.latencyAt}`);
  });

  test('the alarm lasts the follow session: reset() and a new round trip clear it; newRun() keeps it', () => {
    const r = simulate({ seed: 1, rtErr: 0.12, expectLatency: true, seconds: 70 });
    const ctl = r.ctl;
    assert.equal(ctl.latencyAlarm, true);
    assert.equal(ctl.biasLimS, CONTROL.latencyWideMs / 1000);
    ctl.newRun({ kappa: 1 });
    assert.ok(ctl.latencyAlarm && ctl.knobEff === 0.3, 'a new engine run keeps the alarm and the halved knob');
    const rt = ctl.rtEffS;
    ctl.setLatency({ rtS: rt }); // the same round trip (a feel-offset or bias save) keeps it
    assert.equal(ctl.latencyAlarm, true);
    ctl.setLatency({ rtS: rt - 0.12 }); // re-measured
    assert.ok(!ctl.latencyAlarm && ctl.biasLimS === CONTROL.biasMaxMs / 1000 && Math.abs(ctl.biasS) <= 0.06 + 1e-12, 'a new round trip clears the alarm');
    const r2 = simulate({ seed: 2, rtErr: 0.12, expectLatency: true, seconds: 70 });
    r2.ctl.reset({ kappa: 1 });
    assert.ok(!r2.ctl.latencyAlarm && Math.abs(r2.ctl.biasS) <= 0.06 + 1e-12, 'reset() (follow switched on again) clears it');
  });
});

/** The rig's song id (song-store paths need a SHA-256). */
const RIG_SONG = 'ab'.repeat(32);

/**
 * A follow service on fakes (no audio, no worker): a loaded song with a follower reference, a granted input, a
 * calibration measured with output delay 20 ms on "Default - Wired headphones", and an engine that records its
 * rate source. Instruments round: options set the song's model, references and intensity table, the session's
 * instrument and stem, Settings, the calibration fields and the input channel; the worker calls, the saved biases
 * and the settings subscriptions are recorded or live, and the session dispatches its events.
 * @param {{ modelId?: string, refs?: any[], intensity?: any, instrument?: string, stem?: string, busy?: boolean,
 *           settings?: Record<string, any>, cal?: Record<string, any>, channel?: 0|1|'sum' }} [o]
 */
function rig(o = {}) {
  const values = new Map();
  const subs = new Map();
  const store = {
    get: (k) => values.get(k),
    set: (k, v) => { values.set(k, v); for (const f of subs.get(k) ?? []) f(v); },
    subscribe: (k, f) => { if (!subs.has(k)) subs.set(k, new Set()); subs.get(k).add(f); return () => subs.get(k).delete(f); },
  };
  const settingsMap = new Map(Object.entries({ followKnob: 0.6, headphones: false, feelOffsetMs: 0, sinkId: '', ...o.settings }));
  const settingSubs = new Map();
  const settings = {
    get: (k) => settingsMap.get(k),
    subscribe: (k, f) => { if (!settingSubs.has(k)) settingSubs.set(k, new Set()); settingSubs.get(k).add(f); return () => settingSubs.get(k).delete(f); },
    // Like js/state/settings.js: subscribers run synchronously, only on a change.
    set: (k, v) => { if (Object.is(settingsMap.get(k), v)) return; settingsMap.set(k, v); for (const f of [...(settingSubs.get(k) ?? [])]) f(v); },
  };
  const bus = new EventTarget();
  const said = [];
  const ac = { currentTime: 10, sampleRate: SAMPLE_RATE, outputLatency: 0.02, state: 'running' };
  const engine = {
    context: ac, song: {}, backingTap: {}, tempoPct: 100, state: 'playing', planner: { run: null },
    rate: null, setRateSource(fn) { this.rate = fn; }, addEventListener() {}, removeEventListener() {},
  };
  const modelId = o.modelId ?? 'htdemucs6s';
  const session = Object.assign(new EventTarget(), {
    songId: RIG_SONG, loaded: true, busy: o.busy ?? false, engine, localBpm: () => 120,
    analysis: { stageB: 'done', ...(o.intensity ? { intensity: o.intensity } : {}) },
    manifest: { separation: { modelId }, followerRefs: o.refs ?? [{ sr: SAMPLE_RATE, featureVersion: FEATURE_VERSION, modelId }] },
    grid: { meter: 4, toFollowerGrid: () => ({}) },
    ...(o.instrument !== undefined ? { instrument: o.instrument } : {}),
    ...(o.stem !== undefined ? { instrumentStem: o.stem } : {}),
  });
  const cal = { rttFrames: 2646, sampleRate: SAMPLE_RATE, engineOffsetMs: 0, biasMs: 0, method: 'cable', outputLatency: 0.02, outputLabel: 'Default - Wired headphones', bleedG: null, noiseFloorDb: null, ...o.cal };
  let label = 'Default - Wired headphones';
  const biasSaves = [];
  const calibration = { current: cal, key: 'k1', currentOutputLabel: async () => label, saveBias: (ms, instrument) => { biasSaves.push([ms, instrument]); return null; } };
  store.set('input', { granted: true, deviceId: 'd', channel: o.channel ?? 0, label: 'Test source' });
  const ctx = {
    store, settings, bus, announce: (t) => said.push(t),
    services: {
      session, calibration, input: { openChain: async () => ({ mono: {}, close() {} }) },
      songs: { paths: (id) => songPaths(id) },
    },
  };
  const calls = [];
  const client = { call: async (op, args) => { calls.push({ op, args }); return {}; }, on: () => () => {} };
  const svc = createFollowService(/** @type {any} */ (ctx), {
    getWorker: () => client, createCapture: async () => ({ ring: {}, start() {}, dispose() {} }),
    outputLooksBluetooth: (a) => (a.outputLatency > 0.06), testHooks: false,
  });
  svc.start();
  return { svc, store, bus, said, ac, engine, calibration, settings, session, calls, biasSaves, setLabel: (v) => { label = v; } };
}
const tick = { now: 10, tS: 10.2, aPlan: (t) => t, beatLenAtA: () => 0.5, kappaRef: 1, rPrev: 1, rateLimits: [0.75, 1.5], clipActive: false, navPending: false };
const flush = () => new Promise((r) => setTimeout(r, 20));

describe('follow-service: the latency warning and the output check (fix round 4, T4)', () => {
  test('a latency-guard tick puts its warning in the follow panel (store.follow.warning) and announces it once; a later spiral tick does not replace it', async () => {
    const { svc, store, said, engine } = rig();
    assert.equal(await svc.enable(), true);
    assert.equal(typeof engine.rate, 'function');
    const diag = (extra) => ({ t: 10, mode: 'track', state: 'TRACK', c: 1, e: 0.1, eBias: 0.04, b: 0.06, kappaHat: 1.05, kappaMeas: 1.06, rCmd: 1.06, rate: 1.06, seek: null, lockout: false, bandLeads: false, spiral: false, latency: false, knob: 0.6, ...extra });
    const real = svc.controller.command.bind(svc.controller);
    let next = diag({});
    svc.controller.command = () => ({ rate: 1, seek: null, diag: next });
    engine.rate(tick);
    assert.equal(store.get('follow').warning, null);
    next = diag({ spiral: true, latency: true, knob: 0.3 });
    engine.rate(tick);
    assert.equal(store.get('follow').warning, FOLLOW_TEXT.latency);
    next = diag({ spiral: true });
    engine.rate(tick);
    assert.equal(store.get('follow').warning, FOLLOW_TEXT.latency, 'a spiral tick replaced the latency warning');
    assert.equal(said.filter((t) => t === FOLLOW_TEXT.latency).length, 1);
    assert.match(FOLLOW_TEXT.latency, /Bluetooth/);
    svc.controller.command = real;
    await svc.disable();
    assert.equal(store.get('follow').warning, FOLLOW_TEXT.latency, 'the warning stays after switching off');
    assert.deepEqual(store.get('follow').warningCodes, ['latency']);
  });

  test('outputMismatch: a different output delay (beyond 30 ms) or a different output name; unknown values never count', () => {
    const cal = { outputLatency: 0.02, outputLabel: 'Default - Wired headphones' };
    assert.equal(outputMismatch(cal, { outputLatency: 0.02 + OUTPUT_LATENCY_TOL_S - 0.001, label: 'Default - Wired headphones' }), null);
    assert.deepEqual(outputMismatch(cal, { outputLatency: 0.19, label: null }), { why: 'latency', then: 0.02, now: 0.19 });
    assert.deepEqual(outputMismatch(cal, { outputLatency: 0.021, label: 'Default - AirPods' }), { why: 'device', then: 'Default - Wired headphones', now: 'Default - AirPods' });
    assert.equal(outputMismatch({ outputLatency: 0, outputLabel: '' }, { outputLatency: 0.2, label: 'x' }), null, 'a calibration without a trusted delay or a name');
    assert.equal(outputMismatch(cal, { outputLatency: 0, label: '' }), null, 'an output delay of 0 (no audio yet) and no name');
    assert.equal(outputMismatch(null, { outputLatency: 0.2 }), null);
  });

  test('the output changes under "System default" after calibrating: follow mode switches off and refuses with a clear message; a calibration for that output makes it available again', async () => {
    // By name (the delay is the same): wired headphones → another device.
    {
      const { svc, store, bus, said, calibration, setLabel } = rig();
      assert.equal(await svc.enable(), true);
      setLabel('Default - External speakers');
      emit(bus, EV.TRANSPORT, { state: 'playing' }); // the check runs at every `playing` (and after a devicechange)
      await flush();
      const f = store.get('follow');
      assert.equal(f.enabled, false, 'still following on another output');
      assert.equal(f.warning, FOLLOW_TEXT['output-changed']);
      assert.equal(f.available, false);
      assert.equal(f.code, 'output-changed');
      assert.ok(said.includes(FOLLOW_TEXT['output-changed']));
      assert.equal(await svc.enable(), false, 'enable() refuses');
      // Measured again on the new output: available again.
      calibration.current = { ...calibration.current, outputLabel: 'Default - External speakers', rttFrames: 3000 };
      store.set('calibration', calibration.current);
      await flush();
      assert.equal(store.get('follow').available, true);
      assert.equal(await svc.enable(), true);
      assert.ok(Math.abs(svc.controller.rtEffS - 3000 / SAMPLE_RATE) < 1e-9, `rtEffS ${svc.controller.rtEffS}`);
      await svc.disable();
    }
    // By delay (an output the browser names like the old one): 35 ms more is not yet "Bluetooth" (> 60 ms) but no
    // longer this calibration’s output; 190 ms is Bluetooth.
    {
      const { svc, store, bus, ac } = rig();
      assert.equal(await svc.enable(), true);
      ac.outputLatency = 0.055; // 35 ms more than calibrated
      emit(bus, EV.TRANSPORT, { state: 'playing' });
      await flush();
      assert.equal(store.get('follow').enabled, false);
      assert.equal(store.get('follow').code, 'output-changed');
      ac.outputLatency = 0.19;
      emit(bus, EV.TRANSPORT, { state: 'playing' });
      await flush();
      assert.equal(store.get('follow').code, 'bluetooth');
      ac.outputLatency = 0.02; // back on the calibrated output
      emit(bus, EV.TRANSPORT, { state: 'playing' });
      await flush();
      assert.equal(store.get('follow').available, true);
      assert.equal(store.get('follow').warning, null, 'the output warning clears once the calibrated output is back');
    }
  });
});

describe('follow-service per instrument (instruments round §8.6: D27, D31, D33)', () => {
  /** A follower-reference entry; the legacy stem's is stem-less, exactly as before this round. */
  const ref = (modelId, stem) => ({ sr: SAMPLE_RATE, featureVersion: FEATURE_VERSION, modelId, file: 'x', ...(stem ? { stem } : {}) });
  /**
   * An intensity table of 8 bars with every stem at −10 dB except the ones given, as stage B writes it (one
   * barDb row per stem of the model, in model order).
   * @param {Record<string, number>} levels @param {readonly string[]} [stems]
   */
  const intensity = (levels, stems = STEMS_6) => ({
    stems: [...stems], barDb: stems.map((s) => Array(8).fill(levels[s] ?? -10)), drumOnsetsPerBeat: [],
    instrumentOnsetRate: Array(8).fill(1), instrumentActiveFrac: Array(8).fill(1),
  });
  /** The arguments of a rig's worker calls of one op. */
  const callsOf = (calls, op) => calls.filter((c) => c.op === op).map((c) => c.args);
  /** fol/configure as Follow mode built it before this round (follow-service.js:624 at c4a06f3). */
  const configureBefore = (cal, headphones) => ({
    rtFrames: Math.max(0, Number(cal.rttFrames) || 0),
    bleedG: headphones ? null : (Array.isArray(cal.bleedG) ? cal.bleedG : null),
    noiseFloorDb: typeof cal.noiseFloorDb === 'number' ? cal.noiseFloorDb : null,
    adaptBleed: !headphones,
    coarse: 'lost-only',
  });

  test('every FOLLOW_TEXT entry of before this round is unchanged; the guitar texts of followText are those entries', () => {
    // At c4a06f3, byte for byte.
    const before = {
      'no-song': 'Open a song to use Follow mode.',
      loading: 'The song is still loading.',
      'no-analysis': 'Follow mode needs the song’s full analysis. Session Musician is finishing it; this takes a few seconds.',
      'analysis-failed': 'Follow mode needs the song’s full analysis, which could not be completed. Reopen the song to try again.',
      'no-reference': 'Follow mode needs the song’s guitar reference, which is not ready yet. Reopen the song to prepare it.',
      'no-input-service': 'Audio input is not available in this version of Session Musician.',
      'no-permission': 'Allow audio input first: Follow mode listens to your instrument.',
      'no-calibration': 'Measure the latency first: Follow mode needs the round trip of this input and output. Open the Test bench and press Measure latency.',
      bluetooth: 'Follow mode is off: this output looks like Bluetooth, whose delay is too long and too unsteady to play along. Use wired headphones or speakers.',
      'sink-changed': 'Follow mode switched off because the audio output changed. Measure the latency for this output, then switch it on again.',
      'output-changed': 'The audio output is not the one the latency was measured with: its delay or its name has changed (for example Bluetooth headphones instead of wired ones). Measure the latency again for this output on the Test bench, then switch Follow mode on.',
      'input-changed': 'Follow mode switched off because the audio input changed. Measure the latency for this input, then switch it on again.',
      estimate: 'Follow mode is using the browser’s latency estimate, not a measurement: the tempo may drift. Measure the latency on the Test bench.',
      spiral: 'Tempo is drifting: check the latency calibration on the Test bench. The band now leads more.',
      latency: 'The timing is off by more than the latency measurement allows: did the output change, for example to Bluetooth headphones? Session Musician now makes up for the difference and the band leads more. Measure the latency again on the Test bench.',
      takeRecording: 'Follow mode cannot start while a fixed-rate take is recording. Stop the take first.',
    };
    for (const [k, v] of Object.entries(before)) {
      assert.equal(FOLLOW_TEXT[k], v, k);
      assert.equal(followText(k, 'guitar'), v, `followText ${k}`);
      assert.equal(followText(k), v, `followText ${k} (default instrument)`);
    }
    assert.deepEqual(Object.keys(FOLLOW_TEXT).slice(0, Object.keys(before).length), Object.keys(before), 'the old keys keep their order');
    assert.ok(Object.isFrozen(FOLLOW_TEXT));
    for (const k of ['part-missing', 'bleed-unmeasured', 'instrument-changed']) assert.equal(typeof FOLLOW_TEXT[k], 'string', k);
    assert.equal(followText('no-reference', 'banjo'), before['no-reference'], 'an unknown instrument counts as guitar');
    assert.equal(followText('not-a-code', 'bass'), null);
  });

  test('"no-reference" names the part: a bass player with only the legacy (guitar) reference; "no-analysis" while a repair runs; the session\'s instrument wins over the setting', () => {
    const bassText = 'Follow mode needs the song’s bass reference, which is not ready yet. Reopen the song to prepare it.';
    {
      const { store } = rig({ instrument: 'bass', stem: 'bass', settings: { instrument: 'guitar' } });
      const f = store.get('follow');
      assert.deepEqual([f.available, f.code, f.reason], [false, 'no-reference', bassText]);
      assert.equal(followText('no-reference', 'bass'), bassText);
    }
    {
      const { store } = rig({ instrument: 'bass', stem: 'bass', busy: true });
      assert.deepEqual([store.get('follow').code, store.get('follow').reason], ['no-analysis', FOLLOW_TEXT['no-analysis']]);
    }
    {
      // No session instrument (a session from before this round): the setting names the part.
      const { store } = rig({ stem: 'vocals', settings: { instrument: 'vocals' } });
      assert.equal(store.get('follow').reason, 'Follow mode needs the song’s vocal reference, which is not ready yet. Reopen the song to prepare it.');
    }
    assert.equal(followText('no-reference', 'drums'), 'Follow mode needs the song’s drum reference, which is not ready yet. Reopen the song to prepare it.');
    assert.equal(followText('no-reference', 'keys'), 'Follow mode needs the song’s keys reference, which is not ready yet. Reopen the song to prepare it.');
    {
      // Guitar without a reference: today's text.
      const { store } = rig({ refs: [] });
      assert.deepEqual([store.get('follow').code, store.get('follow').reason], ['no-reference', FOLLOW_TEXT['no-reference']]);
    }
  });

  test('a stem-less (legacy) entry is the guitar reference, and the keys one on scnet4; a stem entry counts only for its stem; featureVersion 1 counts for none', async () => {
    for (const o of [
      {}, // guitar, no instrument anywhere (as before this round)
      { instrument: 'guitar', stem: 'guitar', refs: [ref('htdemucs6s')] },
      { modelId: 'scnet4', instrument: 'guitar', stem: 'other', refs: [ref('scnet4')] },
      { modelId: 'scnet4', instrument: 'keys', stem: 'other', refs: [ref('scnet4')] },
      { instrument: 'bass', stem: 'bass', refs: [ref('htdemucs6s'), ref('htdemucs6s', 'bass')] },
    ]) {
      const { store } = rig(o);
      assert.equal(store.get('follow').available, true, JSON.stringify(o));
    }
    for (const o of [
      { instrument: 'keys', stem: 'piano', refs: [ref('htdemucs6s')] },
      { instrument: 'guitar', stem: 'guitar', refs: [ref('htdemucs6s', 'bass')] },
      { modelId: 'scnet4', instrument: 'bass', stem: 'bass', refs: [ref('scnet4')] },
      { instrument: 'guitar', stem: 'guitar', refs: [{ ...ref('htdemucs6s'), featureVersion: 1 }] },
      { instrument: 'guitar', stem: 'guitar', refs: [ref('htdemucs6s_full')] },
    ]) {
      const { store } = rig(o);
      assert.equal(store.get('follow').code, 'no-reference', JSON.stringify(o));
    }
    // The SCNet keys player loads the shared legacy reference, under today's name.
    const { svc, calls } = rig({ modelId: 'scnet4', instrument: 'keys', stem: 'other', refs: [ref('scnet4')] });
    assert.equal(await svc.enable(), true);
    assert.deepEqual(callsOf(calls, OP.FOL_LOAD)[0].refPath, songPaths(RIG_SONG).followerRef(SAMPLE_RATE, 'scnet4'));
    assert.equal(callsOf(calls, OP.FOL_LOAD)[0].refPath.at(-1), 'follower-44100-f2-scnet4.bin');
    await svc.disable();
  });

  test('"part-missing": a piano stem that holds almost none of the part blocks Follow mode (before the reference check); the legacy stem is exempt (guitar, SCNet keys)', async () => {
    const silentPiano = intensity({ piano: -80 });
    const missing = FOLLOW_TEXT['part-missing'];
    assert.equal(followText('part-missing', 'keys'), missing);
    assert.match(missing, /^This song’s separated Keys stem holds almost none of your part/);
    assert.match(followText('part-missing', 'bass'), /^This song’s separated Bass stem holds almost none of your part/);
    for (const refs of [[ref('htdemucs6s'), ref('htdemucs6s', 'piano')], [ref('htdemucs6s')]]) {
      const { svc, store, said } = rig({ instrument: 'keys', stem: 'piano', intensity: silentPiano, refs });
      const f = store.get('follow');
      assert.deepEqual([f.available, f.code, f.reason], [false, 'part-missing', missing], `refs ${refs.length}`);
      assert.equal(await svc.enable(), false);
      assert.ok(said.includes(missing));
    }
    // The part is there: available.
    assert.equal(rig({ instrument: 'keys', stem: 'piano', intensity: intensity({}), refs: [ref('htdemucs6s'), ref('htdemucs6s', 'piano')] }).store.get('follow').available, true);
    // Presence unknown (no intensity table): not blocked.
    assert.equal(rig({ instrument: 'keys', stem: 'piano', refs: [ref('htdemucs6s'), ref('htdemucs6s', 'piano')] }).store.get('follow').available, true);
    // An empty guitar stem, and an empty 'other' for SCNet keys: the legacy stem keeps today's behaviour.
    assert.equal(rig({ instrument: 'guitar', stem: 'guitar', intensity: intensity({ guitar: -80 }) }).store.get('follow').available, true);
    assert.equal(rig({ intensity: intensity({ guitar: -80 }) }).store.get('follow').available, true);
    assert.equal(rig({ modelId: 'scnet4', instrument: 'keys', stem: 'other', refs: [ref('scnet4')], intensity: intensity({ other: -80 }, STEMS_4) }).store.get('follow').available, true);
  });

  test('the fol/load reference path carries the stem (the legacy stem keeps today\'s file name)', async () => {
    {
      const { svc, calls } = rig({ instrument: 'bass', stem: 'bass', refs: [ref('htdemucs6s'), ref('htdemucs6s', 'bass')] });
      assert.equal(await svc.enable(), true);
      const [load] = callsOf(calls, OP.FOL_LOAD);
      assert.deepEqual(load.refPath, songPaths(RIG_SONG).followerRef(SAMPLE_RATE, 'htdemucs6s', 'bass'));
      assert.equal(load.refPath.at(-1), 'follower-44100-f2-htdemucs6s-bass.bin');
      await svc.disable();
    }
    for (const o of [{}, { instrument: 'guitar', stem: 'guitar' }]) {
      const { svc, calls } = rig(o);
      assert.equal(await svc.enable(), true);
      assert.equal(callsOf(calls, OP.FOL_LOAD)[0].refPath.at(-1), 'follower-44100-f2-htdemucs6s.bin');
      await svc.disable();
    }
  });

  test('"bleed-unmeasured": a vocal or drum mic on speakers without a bleed measured for it on this input warns (non-blocking); not with headphones, a measured bleed, or for bass and guitar', async () => {
    const vocal = FOLLOW_TEXT['bleed-unmeasured'];
    const drum = followText('bleed-unmeasured', 'drums');
    assert.equal(followText('bleed-unmeasured', 'vocals'), vocal);
    assert.match(vocal, /^Your vocal mic also hears the band from the speakers/);
    assert.match(drum, /^Your drum mics also hear the band from the speakers, and that bleed has not been measured: Follow mode may take the band for you\. Use headphones, or measure the speaker bleed on the Test bench\.$/);
    const part = (instrument) => ({ instrument, stem: instrument, refs: [ref('htdemucs6s'), ref('htdemucs6s', instrument)] });
    {
      const { svc, store, settings } = rig(part('vocals'));
      assert.deepEqual([store.get('follow').available, store.get('follow').warning], [true, vocal]);
      settings.set('headphones', true);
      assert.equal(store.get('follow').warning, null, 'headphones on');
      settings.set('headphones', false);
      assert.equal(store.get('follow').warning, vocal);
      assert.equal(await svc.enable(), true, 'the warning does not block');
      assert.equal(store.get('follow').warning, vocal, 'and it shows while following');
      await svc.disable();
    }
    {
      const { store } = rig(part('drums'));
      assert.deepEqual([store.get('follow').available, store.get('follow').warning], [true, drum]);
    }
    assert.equal(rig(part('bass')).store.get('follow').warning, null);
    assert.equal(rig({ ...part('vocals'), settings: { headphones: true } }).store.get('follow').warning, null);
    assert.equal(rig().store.get('follow').warning, null, 'guitar');
    // A bleed measured for vocals on this input: no warning. On the other input, or only guitar's: the warning.
    const slot = (channel) => ({ parts: { vocals: { bleedG: [0.01], noiseFloorDb: -60, channel, biasMs: 0 } } });
    assert.equal(rig({ ...part('vocals'), cal: slot(0) }).store.get('follow').warning, null);
    assert.equal(rig({ ...part('vocals'), cal: slot(null) }).store.get('follow').warning, null, 'a slot without a channel counts on any input');
    assert.equal(rig({ ...part('vocals'), cal: slot(1) }).store.get('follow').warning, vocal);
    assert.equal(rig({ ...part('vocals'), cal: { bleedG: [0.01], noiseFloorDb: -60 } }).store.get('follow').warning, vocal, 'guitar\'s bleed is not the vocal mic\'s');
    assert.equal(rig({ ...part('drums'), cal: slot(0) }).store.get('follow').warning, drum, 'the vocals\' bleed is not the drums\'');
    {
      // Switching the Follow input to the measured channel clears it.
      const { store } = rig({ ...part('vocals'), cal: slot(1) });
      store.set('input', { ...store.get('input'), channel: 1 });
      assert.equal(store.get('follow').warning, null);
    }
    // Joined with the estimate warning.
    assert.equal(rig({ ...part('vocals'), cal: { method: 'estimate' } }).store.get('follow').warning, `${FOLLOW_TEXT.estimate} ${vocal}`);
    assert.equal(rig({ cal: { method: 'estimate' } }).store.get('follow').warning, FOLLOW_TEXT.estimate, 'guitar: as before');
  });

  test('fol/configure gets the instrument\'s own bleed: one measured on another input or for another instrument is sent as null; guitar\'s arguments are exactly today\'s', async () => {
    const cal = { bleedG: [0.1, 0.2], noiseFloorDb: -70, parts: { vocals: { bleedG: [0.3, 0.4], noiseFloorDb: -60, channel: 1, biasMs: 0 } } };
    const configured = async (o) => {
      const r = rig({ refs: [ref('htdemucs6s'), ref('htdemucs6s', o.stem ?? 'guitar')], cal, ...o });
      assert.equal(await r.svc.enable(), true);
      return r;
    };
    {
      const { svc, calls } = await configured({ instrument: 'vocals', stem: 'vocals', channel: 1 });
      assert.deepEqual(callsOf(calls, OP.FOL_CONFIGURE)[0], { rtFrames: 2646, bleedG: [0.3, 0.4], noiseFloorDb: -60, adaptBleed: true, coarse: 'lost-only' });
      await svc.disable();
    }
    for (const o of [{ instrument: 'vocals', stem: 'vocals', channel: 0 }, { instrument: 'drums', stem: 'drums', channel: 1 }, { instrument: 'bass', stem: 'bass', channel: 1 }]) {
      const { svc, calls } = await configured(o);
      const args = callsOf(calls, OP.FOL_CONFIGURE)[0];
      assert.deepEqual([args.bleedG, args.noiseFloorDb, args.adaptBleed], [null, null, true], JSON.stringify(o));
      await svc.disable();
    }
    // Guitar: the top-level fields on any input, as before this round (with and without headphones).
    for (const [headphones, channel] of [[false, 0], [false, 1], [true, 1]]) {
      const { svc, calls, calibration } = await configured({ channel, settings: { headphones } });
      const args = callsOf(calls, OP.FOL_CONFIGURE)[0];
      assert.deepEqual(args, configureBefore(calibration.current, headphones), `headphones ${headphones}, input ${channel + 1}`);
      assert.deepEqual(args.bleedG, headphones ? null : [0.1, 0.2]);
      await svc.disable();
    }
    {
      // While following: headphones and a new calibration re-configure with the same instrument and input.
      const { svc, calls, settings, store, calibration } = await configured({ instrument: 'vocals', stem: 'vocals', channel: 1 });
      settings.set('headphones', true);
      assert.deepEqual(callsOf(calls, OP.FOL_CONFIGURE).at(-1), { rtFrames: 2646, bleedG: null, noiseFloorDb: -60, adaptBleed: false, coarse: 'lost-only' });
      settings.set('headphones', false);
      calibration.current = { ...calibration.current, parts: { vocals: { ...cal.parts.vocals, bleedG: [0.5] } } };
      store.set('calibration', calibration.current);
      assert.deepEqual(callsOf(calls, OP.FOL_CONFIGURE).at(-1).bleedG, [0.5]);
      await svc.disable();
    }
  });

  test('the learned bias is applied and saved per instrument: the top-level biasMs is guitar\'s, another part starts from its own (0 without one)', async () => {
    const cal = { biasMs: 12, parts: { vocals: { bleedG: null, noiseFloorDb: null, channel: 1, biasMs: 7 } } };
    for (const [o, biasS] of [
      [{}, 0.012],
      [{ instrument: 'guitar', stem: 'guitar' }, 0.012],
      [{ instrument: 'vocals', stem: 'vocals', channel: 0 }, 0.007], // the bias does not depend on the input
      [{ instrument: 'drums', stem: 'drums' }, 0],
      [{ modelId: 'scnet4', instrument: 'keys', stem: 'other', refs: [ref('scnet4')] }, 0],
    ]) {
      const { svc, biasSaves } = rig({ refs: [ref('htdemucs6s'), ref('htdemucs6s', o.stem ?? 'guitar')], cal, ...o });
      assert.equal(await svc.enable(), true, JSON.stringify(o));
      assert.ok(Math.abs(svc.controller.biasS - biasS) < 1e-12, `${JSON.stringify(o)}: biasS ${svc.controller.biasS}`);
      // Enough settled ticks to save: the learned value goes to the run's instrument (the next test changes the
      // instrument while the run is on).
      Object.defineProperty(svc.controller, 'storedBiasS', { configurable: true, get: () => 0.009 });
      await svc.disable();
      assert.equal(biasSaves.length, 1);
      assert.ok(Math.abs(biasSaves[0][0] - 9) < 1e-9);
      assert.equal(biasSaves[0][1], o.instrument ?? 'guitar', JSON.stringify(o));
    }
  });

  test('changing the instrument while Follow mode runs switches it off with a notice (the reopen\'s "song" does not replace it; the new part\'s warning follows it); until then the run keeps its instrument\'s bleed and bias; when off, it only re-checks', async () => {
    {
      // A stem change: the session reopens (its `loading` comes after the setting's subscribers).
      const { svc, store, settings, said, session } = rig({ instrument: 'guitar', stem: 'guitar' });
      assert.equal(await svc.enable(), true);
      settings.set('instrument', 'bass');
      session.dispatchEvent(new CustomEvent('loading', { detail: { songId: RIG_SONG } }));
      await flush();
      const f = store.get('follow');
      assert.deepEqual([f.enabled, f.warning], [false, FOLLOW_TEXT['instrument-changed']]);
      assert.equal(FOLLOW_TEXT['instrument-changed'], 'Follow mode switched off because your instrument changed.');
      assert.equal(said.filter((t) => t === FOLLOW_TEXT['instrument-changed']).length, 1);
    }
    {
      // SCNet guitar → keys keeps the stem (no reopen), but the calibration slot is another part's. The session's
      // instrument changes at once; until the run is switched off it stays guitar's: a re-configure uses guitar's
      // bleed, and the bias it learned is saved for guitar, never in the keys slot (D33).
      const cal = { bleedG: [0.1, 0.2], noiseFloorDb: -70, biasMs: 12, parts: { keys: { bleedG: [0.3], noiseFloorDb: -50, channel: null, biasMs: 4 } } };
      const { svc, store, settings, session, calls, calibration, biasSaves } = rig({ modelId: 'scnet4', instrument: 'guitar', stem: 'other', refs: [ref('scnet4')], cal });
      assert.equal(await svc.enable(), true);
      Object.defineProperty(svc.controller, 'storedBiasS', { configurable: true, get: () => 0.009 });
      session.instrument = 'keys';
      calibration.current = { ...calibration.current, bleedG: [0.15] };
      store.set('calibration', calibration.current);
      const last = () => callsOf(calls, OP.FOL_CONFIGURE).at(-1);
      assert.deepEqual([last().bleedG, last().noiseFloorDb], [[0.15], -70], 'a new calibration: still the run\'s (guitar\'s) bleed');
      settings.set('headphones', true);
      assert.deepEqual([last().bleedG, last().noiseFloorDb], [null, -70], 'headphones: still the run\'s noise floor');
      settings.set('headphones', false);
      settings.set('instrument', 'keys');
      await flush();
      const f = store.get('follow');
      assert.deepEqual([f.enabled, f.warning, f.available], [false, FOLLOW_TEXT['instrument-changed'], true]);
      assert.deepEqual(f.warningCodes, ['instrument-changed']);
      assert.deepEqual(biasSaves, [[9, 'guitar']], 'the bias learned on guitar is saved for guitar');
      assert.equal(await svc.enable(), true, 'available again for keys');
      assert.equal(store.get('follow').warning, null, 'a new run clears the notice');
      assert.ok(Math.abs(svc.controller.biasS - 0.004) < 1e-12, `the keys run starts from the keys bias: ${svc.controller.biasS}`);
      assert.deepEqual([last().bleedG, last().noiseFloorDb], [[0.3], -50], 'and configures the keys bleed');
      await svc.disable();
      assert.deepEqual(biasSaves, [[9, 'guitar'], [9, 'keys']]);
    }
    {
      // The notice is about the part just left: the new part's own warning follows it, so a singer on speakers
      // sees the bleed advice before switching Follow mode on again. A new run clears the notice.
      const notice = FOLLOW_TEXT['instrument-changed'];
      const vocal = FOLLOW_TEXT['bleed-unmeasured'];
      const { svc, store, settings, session } = rig({ instrument: 'guitar', stem: 'guitar', refs: [ref('htdemucs6s'), ref('htdemucs6s', 'vocals')] });
      assert.equal(await svc.enable(), true);
      settings.set('instrument', 'vocals');
      session.dispatchEvent(new CustomEvent('loading', { detail: { songId: RIG_SONG } }));
      await flush();
      assert.equal(store.get('follow').warning, notice, 'while the song reopens');
      Object.assign(session, { instrument: 'vocals', instrumentStem: 'vocals' });
      session.dispatchEvent(new CustomEvent('loaded', { detail: { songId: RIG_SONG } }));
      assert.equal(store.get('follow').warning, `${notice} ${vocal}`);
      assert.equal(svc.status.warning, `${notice} ${vocal}`);
      settings.set('headphones', true);
      assert.equal(store.get('follow').warning, notice, 'headphones: the notice alone');
      settings.set('headphones', false);
      assert.equal(await svc.enable(), true);
      assert.equal(store.get('follow').warning, vocal, 'a new run clears the notice');
      await svc.disable();
    }
    {
      // Every other notice still hides the availability warning, as before this round (here 'estimate').
      const { svc, store } = rig({ cal: { method: 'estimate' } });
      assert.equal(store.get('follow').warning, FOLLOW_TEXT.estimate);
      assert.equal(await svc.enable(), true);
      store.set('input', { ...store.get('input'), channel: 1 });
      await flush();
      assert.deepEqual([store.get('follow').enabled, store.get('follow').warning], [false, FOLLOW_TEXT['input-changed']]);
    }
    {
      // Off: the change re-checks with the new part (here the vocal-mic warning), without a notice.
      const { store, settings, session, said } = rig({ instrument: 'guitar', stem: 'guitar', refs: [ref('htdemucs6s'), ref('htdemucs6s', 'vocals')] });
      assert.equal(store.get('follow').warning, null);
      Object.assign(session, { instrument: 'vocals', instrumentStem: 'vocals' });
      settings.set('instrument', 'vocals');
      assert.equal(store.get('follow').warning, FOLLOW_TEXT['bleed-unmeasured']);
      assert.ok(!said.includes(FOLLOW_TEXT['instrument-changed']));
    }
    {
      // The same code with another part's text is published too ('no-reference' for guitar, then for bass).
      const { store, settings, session } = rig({ instrument: 'guitar', stem: 'guitar', refs: [] });
      assert.deepEqual([store.get('follow').code, store.get('follow').reason], ['no-reference', FOLLOW_TEXT['no-reference']]);
      Object.assign(session, { instrument: 'bass', instrumentStem: 'bass' });
      settings.set('instrument', 'bass');
      assert.deepEqual([store.get('follow').code, store.get('follow').reason], ['no-reference', followText('no-reference', 'bass')]);
    }
  });
});

describe('the output device setting reaches the AudioContext (fix round 4, T4: settings-view.js)', () => {
  test('a new settings.sinkId switches the running context (EV.SINK_CHANGED follows); a device that cannot be opened is reported and the setting goes back', async () => {
    const subs = new Set();
    const vals = new Map([['sinkId', '']]);
    const settings = { get: (k) => vals.get(k), set: (k, v) => { vals.set(k, v); for (const f of subs) f(v); }, subscribe: (k, f) => { subs.add(f); return () => subs.delete(f); } };
    const bus = new EventTarget();
    const errors = [];
    bus.addEventListener(EV.ERROR, (e) => errors.push(e.detail.message));
    const ac = { sinkId: '', setSinkId: async () => {} };
    const calls = [];
    const switchTo = async (id, { bus: b }) => {
      calls.push(id);
      if (id === 'gone') throw new DOMException('not found', 'NotFoundError');
      ac.sinkId = id;
      emit(b, EV.SINK_CHANGED, { sinkId: id });
    };
    const changed = [];
    bus.addEventListener(EV.SINK_CHANGED, (e) => changed.push(e.detail.sinkId));
    applyOutputSetting(/** @type {any} */ ({ settings, bus }), { peek: () => ac, switchTo });
    settings.set('sinkId', 'usb-1');
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual([calls, changed, ac.sinkId], [['usb-1'], ['usb-1'], 'usb-1']);
    settings.set('sinkId', 'gone');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(ac.sinkId, 'usb-1', 'the context kept its output');
    assert.equal(vals.get('sinkId'), 'usb-1', 'the setting went back to the output in use');
    assert.equal(errors.length, 1);
    // No context yet: nothing to switch (getSharedContext opens the saved device later).
    const none = [];
    applyOutputSetting(/** @type {any} */ ({ settings, bus }), { peek: () => null, switchTo: async (id) => none.push(id) });
    settings.set('sinkId', '');
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(none, []);
  });
});

describe('the mixer\'s note on what muting "your part" also mutes (fix round 4, T4: mixer-view.js partNote)', () => {
  test('SCNet: "Other" is the guitar plus the keys and everything but drums, bass and vocals; HTDemucs: the guitar stem can carry some keys and other instruments', () => {
    const sc = partNote('scnet4', 'other', 'guitar');
    assert.match(sc, /^SCNet /);
    assert.match(sc, /“Other” is your guitar together with the keys and every other instrument except drums, bass and vocals/);
    const ht = partNote('htdemucs6s', 'guitar', 'guitar');
    assert.match(ht, /^HTDemucs’s guitar stem can also carry some keys and other instruments in the same range/);
    assert.equal(partNote('htdemucs6s_full', 'guitar'), ht);
    assert.equal(partNote('htdemucs6s', null), '');
  });
});

test('no simulate() run of this file fired the latency guard unless it expected to (fix round 4)', () => {
  summary.unexpectedLatency = { fired: unexpectedLatency.length, runsChecked: simRuns.unexpecting, runsAll: simRuns.all };
  assert.deepEqual(unexpectedLatency, [], `latency guard fired in: ${JSON.stringify(unexpectedLatency)}`);
});

test('summary', () => {
  const line = JSON.stringify(summary);
  // A machine-readable record of the measured numbers (the R3 handback quotes them).
  process.stdout.write(`controller-sim summary ${line}\n`);
  if (process.env.S) {
    const dir = path.join(process.env.S, 'results');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'controller-sim.json'), JSON.stringify(summary, null, 1));
  }
});
