// Unit tests for js/engine/planner.js on test/fixtures/analysis-basic.json (32 s, 4/4, 120 BPM,
// 16 bars of 2 s) with simulated 25 ms ticks (ARCHITECTURE.md §7.3, §7.4, §12 S6).
//
// Every scenario sends what the planner returns to a simulated Signalsmith node (patched
// `schedule()` semantics: a segment replaces every queued segment at or after its output) and checks
// after every call that no segment with output < tC changed and that the node ends up holding exactly
// the planner's time map.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  Planner, planConstants, followRateLimits, snapToGrid, RATE_LIMITS, REQUEST_MARGIN_S, SEEK_XFADE_S, CANCEL_REASON,
} from '../../js/engine/planner.js';
import { TimeMap } from '../../js/engine/timemap.js';
import { ClipAllocator, clipKey } from '../../js/engine/splicer.js';
import { Grid } from '../../js/contracts/grid.js';
import { validateJumpEdge } from '../../js/contracts/schema.js';

const SR = 44100;
const analysis = JSON.parse(readFileSync(new URL('../fixtures/analysis-basic.json', import.meta.url), 'utf8'));
const grid = new Grid(analysis);
const D = grid.duration;
const LAT = 0.15;
const { lSched: LS, J, P } = planConstants(LAT);
const TICK = 0.025;
const X = 0.03;

const close = (a, b, tol = 1e-9, msg = '') => assert.ok(Math.abs(a - b) <= tol, `${msg} expected ${b}, got ${a}`);

function rig({ latencyS = LAT, budget = Infinity, g = grid } = {}) {
  const tm = new TimeMap();
  const alloc = new ClipAllocator({ songFrames: Math.round(g.duration * SR), sampleRate: SR });
  const cache = new Map();
  /** @type {any[]} */
  const calls = [];
  let n = 0;
  const silent = (/** @type {string} */ _stem, /** @type {number} */ _x0, /** @type {number} */ len) => [new Float32Array(len), new Float32Array(len)];
  const provider = (/** @type {any} */ req) => {
    calls.push(req);
    const key = clipKey(req);
    if (!req.seek && cache.has(key)) return cache.get(key);
    if (alloc.clips >= budget) return null;
    const clip = alloc.make(req, silent, { stems: ['drums'], id: `c${++n}`, seek: req.seek, shared: false });
    if (clip && !req.seek) cache.set(key, clip);
    return clip;
  };
  const planner = new Planner({ grid: g, timeMap: tm, latencyS, clipProvider: provider });
  /** @type {any[]} */
  const node = [];
  /** @type {{ now: number, res: any }[]} */
  const results = [];
  /** @type {any[]} */
  const violations = [];
  const send = (/** @type {any} */ res, /** @type {number} */ now) => {
    const tC = now + planner.lSched;
    const before = JSON.stringify(node.filter((s) => s.output < tC - 1e-12));
    for (const s of res.segments) {
      while (node.length && node[node.length - 1].output >= s.output) node.pop();
      node.push({ ...s });
    }
    const after = JSON.stringify(node.filter((s) => s.output < tC - 1e-12));
    if (before !== after) violations.push({ now, before, after });
    results.push({ now, res });
    return res;
  };
  const r = {
    tm, alloc, planner, node, results, violations, calls,
    play: (/** @type {any} */ o) => send(planner.play(o), o.now),
    pause: (/** @type {number} */ now) => send(planner.pause(now), now),
    tick: (/** @type {number} */ now) => send(planner.tick(now), now),
    /** Tick every 25 ms for now in [from, to); `each(now)` runs before the tick. */
    run(/** @type {number} */ from, /** @type {number} */ to, /** @type {(now: number) => void} */ each = () => {}) {
      for (let k = Math.round(from / TICK); k * TICK < to - 1e-9; k++) {
        const now = Math.round(k * TICK * 1e6) / 1e6;
        each(now);
        r.tick(now);
      }
    },
    /** All results of one kind, flattened, each with the tick time. */
    all(/** @type {string} */ key) {
      return results.flatMap(({ now, res }) => (res[key] ?? []).map((v) => ({ now, ...v })));
    },
    check() {
      assert.deepEqual(violations, [], 'a segment before tC was modified');
      assert.deepEqual(node, tm.segments.map((s) => ({ ...s })), 'the node and the time map disagree');
    },
  };
  return r;
}

describe('constants', () => {
  test('L_sched, J and P follow §7.3/§7.4', () => {
    close(LS, 0.2, 1e-12);
    close(J, 0.17, 1e-12);
    close(P, 0.35, 1e-12);
    const c = planConstants(0.17);
    close(c.lSched, 0.22, 1e-12);
    close(c.J, 0.19, 1e-12);
    close(c.P, 0.38, 1e-12, 'P = J + latency + 0.02 when larger than clipGuardS');
    assert.deepEqual([...RATE_LIMITS], [0.5, 1.5]);
  });
});

describe('transport', () => {
  test('play at rate 1', () => {
    const r = rig();
    const res = r.play({ now: 0, x0: 0 });
    assert.equal(res.transport, 'playing');
    assert.deepEqual(res.clicks, []);
    assert.deepEqual(res.segments, [{ output: LS, input: 0, rate: 1, active: true, a0: 0, kind: 'song', runId: 1 }]);
    assert.deepEqual(res.runStart, { runId: 1, x0: 0, a0: 0, tStart: LS });
    r.run(0, 6);
    assert.equal(r.results.slice(1).reduce((n, x) => n + x.res.segments.length, 0), 0, 'no new segments at a steady rate');
    close(r.tm.at(3.2).x, 3.0);
    close(r.tm.at(3.2).a, 3.0);
    assert.equal(r.planner.state, 'playing');
    r.check();
  });

  test('a tempo change at tC keeps input continuous', () => {
    const r = rig();
    r.play({ now: 0, x0: 0 });
    r.run(0, 1);
    r.planner.setTempo(1.25);
    const res = r.tick(1.0);
    assert.equal(res.segments.length, 1);
    const s = res.segments[0];
    close(s.output, 1.0 + LS, 1e-12);
    close(s.input, 1.0, 1e-12);
    close(s.a0, 1.0, 1e-12);
    assert.equal(s.rate, 1.25);
    assert.equal(s.kind, 'song');
    close(r.tm.at(s.output - 1e-9).x, s.input, 1e-8, 'x continuous at the change');
    close(r.tm.at(s.output + 0.8).x, 2.0, 1e-12);
    r.run(1.025, 3);
    assert.equal(r.results.slice(-79).reduce((n, x) => n + x.res.segments.length, 0), 0, 'applied once');
    r.check();
  });

  test('count-in of 1 bar = 4 clicks 0.5 s apart ending one beat before tStart, first accented', () => {
    const r = rig();
    const res = r.play({ now: 0, x0: 0, countInBars: 1 });
    const tStart = LS + 2.0;
    close(res.runStart.tStart, tStart, 1e-12);
    assert.equal(res.transport, 'count-in');
    assert.equal(res.clicks.length, 4);
    res.clicks.forEach((c, i) => close(c.t, LS + 0.5 * i, 1e-12, `click ${i}`));
    close(res.clicks[3].t, tStart - 0.5, 1e-12, 'last click one beat before tStart');
    assert.deepEqual(res.clicks.map((c) => c.accent), [true, false, false, false]);
    assert.deepEqual(res.segments.map((s) => [s.output, s.active]), [[LS, false], [tStart, true]]);
    r.run(0, 2.2);
    assert.equal(r.planner.state, 'count-in');
    const t = r.tick(2.2);
    assert.equal(t.transport, 'playing');
    r.check();
  });

  test('count-in of 2 bars, and from a mid-bar beat the accents follow the grid', () => {
    const r = rig();
    const res = r.play({ now: 0, x0: 8, countInBars: 2 });
    assert.equal(res.clicks.length, 8);
    assert.deepEqual(res.clicks.map((c) => c.accent), [true, false, false, false, true, false, false, false]);
    const r2 = rig();
    const res2 = r2.play({ now: 0, x0: 9.0, countInBars: 1 }); // beat 3 of bar 4
    assert.deepEqual(res2.clicks.map((c) => c.accent), [false, false, true, false]);
    close(res2.clicks[3].t, res2.runStart.tStart - 0.5, 1e-12);
    // Half-way into a beat: the clicks continue the song's pulse, not tStart.
    const r3 = rig();
    const res3 = r3.play({ now: 0, x0: 9.25, countInBars: 1 });
    close(res3.clicks[3].t, res3.runStart.tStart + 0.25 - 0.5, 1e-12);
  });

  test('count-in on a frame-quantised 180 BPM grid: clicks one beat (0.3333 s ± 1 ms) apart (fix round 4)', () => {
    // Beats as the DBN reports them: 180 BPM on the 20 ms frame grid (16 or 17 frames apart). Before fix
    // round 4 the beat length was a median interval (0.34 s), so a 1-bar count-in ran at 176.5 BPM.
    const beats = Array.from({ length: 240 }, (_, k) => Math.round((0.3 + k / 3) * 50) / 50);
    const bars = [];
    for (let j = 0; j < beats.length; j += 4) bars.push({ i: bars.length, start: beats[j], end: j + 4 < beats.length ? beats[j + 4] : 81, firstBeat: j, beatCount: Math.min(4, beats.length - j) });
    const g180 = new Grid({ beats, beatInBar: beats.map((_, j) => (j % 4) + 1), meter: 4, bars, durationS: 81, pickupBeats: 0, sections: [] });
    for (const [x0Beat, bars2] of [[0, 1], [37, 1], [101, 2], [202, 1]]) {
      const r = rig({ g: g180 });
      const res = r.play({ now: 0, x0: beats[x0Beat], countInBars: bars2 });
      assert.equal(res.clicks.length, 4 * bars2);
      for (let k = 1; k < res.clicks.length; k++) close(res.clicks[k].t - res.clicks[k - 1].t, 1 / 3, 1e-3, `x0 beat ${x0Beat}, click ${k}`);
      close(res.runStart.tStart - res.clicks.at(-1).t, 1 / 3, 1e-3, 'last click one beat before the start');
      r.run(0, 1);
      r.check();
    }
  });

  test('pause emits an inactive segment at tC; play resumes from the paused x in a new run', () => {
    const r = rig();
    r.play({ now: 0, x0: 0 });
    r.run(0, 5);
    const res = r.pause(5.0);
    assert.equal(res.transport, 'paused');
    close(res.tStop, 5.0 + LS, 1e-12);
    assert.equal(res.segments.length, 1);
    const s = res.segments[0];
    assert.equal(s.active, false);
    assert.equal(s.kind, 'silent');
    close(s.output, 5.0 + LS, 1e-12);
    close(s.input, 5.0, 1e-12);
    assert.deepEqual(res.fades, [{ t: 5.0 + LS - 0.015, toGain: 0, s: 0.015 }]);
    close(r.planner.resumeX, 5.0, 1e-12);
    r.run(5.025, 6);
    const p = r.play({ now: 6.0 });
    assert.equal(p.runStart.runId, 2);
    close(p.runStart.x0, 5.0, 1e-12);
    close(r.tm.at(7.2).x, 6.0, 1e-12);
    // stop returns to the start
    r.run(6.0, 7);
    const st = r.planner.stop(7.0);
    assert.equal(st.transport, 'stopped');
    assert.equal(r.planner.resumeX, 0);
    assert.equal(r.tm.at(7.0 + LS).active, false);
  });

  test('a natural end emits {active: false} at x = D with a master fade and stops', () => {
    const r = rig();
    r.play({ now: 0, x0: D - 2 });
    r.run(0, 3);
    const ends = r.all('commits').filter((e) => e.kind === 'end');
    assert.equal(ends.length, 1);
    const e = ends[0];
    close(e.tIn, LS + 2, 1e-9);
    assert.equal(e.tIn, e.tBar);
    assert.equal(e.tIn, e.tOut);
    assert.deepEqual(validateJumpEdge(e), []);
    const seg = r.tm.at(e.tOut);
    assert.equal(seg.active, false);
    close(seg.x, D, 1e-9);
    const fade = r.all('fades').find((f) => f.toGain === 0);
    close(fade.t + fade.s, e.tOut, 1e-12);
    assert.equal(r.planner.state, 'stopped');
    assert.equal(r.planner.resumeX, 0);
    assert.ok(r.all('passed').some((p) => p.id === e.id));
    r.check();
  });
});

describe('edges', () => {
  /** Play from 0, 1.25× from tC = 1.2 s, then request the edge. */
  function jumpScenario(req) {
    const r = rig();
    r.play({ now: 0, x0: 0 });
    r.run(0, 1);
    r.planner.setTempo(1.25); // applied at tC = 1.2 by the tick at now = 1.0
    r.run(1.0, 2.0);
    const res = r.planner.requestEdge(req, 2.0);
    r.run(2.0, 11.5);
    return { r, res };
  }

  test('an edge bar 6 → bar 2: enter/leave segments with J, X, P and tBar = tIn + (X + J)/rate', () => {
    const { r, res } = jumpScenario({ kind: 'again', cutBar: 6, landBar: 2, xfadeS: X, quality: 0.6 });
    assert.equal(res.ok, true);
    assert.equal(res.edge.status, 'ready');
    assert.equal(res.edge.cutX, 12);
    assert.equal(res.edge.landX, 4);
    assert.equal(r.calls[0].guardS, P, 'the clip is built with P');
    assert.equal(r.calls[0].xfadeS, X);
    const commits = r.all('commits').filter((e) => e.kind === 'again');
    assert.equal(commits.length, 1);
    const e = commits[0];
    const rate = 1.25;
    const tIn = 1.2 + (12 - X - J - 1.0) / rate; // x(t) = 1 + 1.25 (t − 1.2)
    close(e.tIn, tIn, 1e-9, 'tIn');
    close(e.tBar, tIn + (X + J) / rate, 1e-9, 'tBar');
    close(e.tOut, tIn + (X + 2 * J) / rate, 1e-9, 'tOut');
    close(e.aCut, 12, 1e-9, 'aCut = a at the landing point');
    assert.ok(e.now >= tIn - 0.6 - 1e-9 && e.now < tIn - 0.6 + TICK, `committed when tIn entered the 0.6 s horizon (tick ${e.now})`);
    assert.deepEqual(validateJumpEdge(e), []);
    const clip = r.tm.clip(e.clipId);
    close(clip.vStart, D + 0.5, 1e-12, 'first clip at D + 0.5');
    close(clip.vXfStart, D + 0.5 + P, 1e-9);
    const enter = r.tm.segments.find((s) => Math.abs(s.output - tIn) < 1e-9);
    const leave = r.tm.segments.find((s) => Math.abs(s.output - e.tOut) < 1e-9);
    assert.deepEqual({ ...enter }, { output: enter.output, input: clip.vXfStart - J, rate, active: true, a0: enter.a0, kind: 'clip', clipId: clip.id, runId: 1 });
    close(enter.a0, 12 - X - J, 1e-9);
    assert.equal(leave.kind, 'song');
    close(leave.input, 4 + J, 1e-12);
    close(leave.a0, 12 - X - J + X + 2 * J, 1e-9);
    close(r.tm.at(e.tBar).x, 4, 1e-9, 'landX is emitted at tBar');
    // passed after tOut
    const passed = r.all('passed').filter((p) => p.id === e.id);
    assert.equal(passed.length, 1);
    assert.ok(passed[0].now >= e.tOut && passed[0].now < e.tOut + TICK);
    r.check();
  });

  test('the same edge requested as {cutX: 12, landX: 4} gives identical segments', () => {
    const a = jumpScenario({ kind: 'again', cutBar: 6, landBar: 2, xfadeS: X });
    const b = jumpScenario({ kind: 'again', cutX: 12, landX: 4, xfadeS: X });
    assert.deepEqual(b.r.tm.segments, a.r.tm.segments);
    assert.deepEqual(b.r.all('commits').map(({ id, ...e }) => e), a.r.all('commits').map(({ id, ...e }) => e));
  });

  test('a too-late edge returns earliestBar', () => {
    const r = rig();
    r.play({ now: 0, x0: 0 });
    r.run(0, 1.8);
    // x(tC = 2.0) = 1.8 = the entry point of a cut at bar 1 (x = 2): tIn = 2.0 < tC + 0.03.
    const res = r.planner.requestEdge({ kind: 'next', cutBar: 1, landBar: 3 }, 1.8);
    assert.deepEqual(res, { ok: false, reason: 'too-late', earliestBar: 2 });
    assert.equal(r.planner.earliestCutBar({ xfadeS: X }, 1.8), 2);
    // 0.1 s earlier the same bar is still reachable.
    assert.equal(r.planner.earliestCutBar({ xfadeS: X }, 1.7), 1);
    // A longer crossfade needs more lead.
    assert.equal(r.planner.earliestCutBar({ xfadeS: 0.12 }, 1.7), 2);
    assert.equal(r.calls.length, 0, 'no clip was built for refused requests');
  });

  test('the loop edge is re-requested every pass', () => {
    const r = rig();
    r.play({ now: 0, x0: 0 });
    r.planner.setLoop({ fromBar: 1, toBar: 3 }); // [2, 6)
    r.run(0, 16);
    const loops = r.all('commits').filter((e) => e.kind === 'loop');
    const requested = r.all('requested').filter((e) => e.kind === 'loop');
    assert.ok(loops.length >= 3, `loop commits: ${loops.length}`);
    loops.forEach((e, i) => {
      close(e.tIn, 6.0 + 4.0 * i, 1e-9, `pass ${i} tIn`);
      assert.equal(e.cutX, 6);
      assert.equal(e.landX, 2);
    });
    assert.equal(new Set(loops.map((e) => e.id)).size, loops.length, 'a new edge every pass');
    assert.equal(requested.length, loops.length + 1, 'one request per pass, plus the pending one');
    for (let i = 1; i < loops.length; i++) assert.ok(requested[i].now >= loops[i - 1].now, 'requested after the previous pass committed');
    assert.equal(r.alloc.clips, 1, 'every pass reuses one cached clip');
    // x stays inside the loop range after it started.
    for (let t = 6.5; t < 16; t += 0.05) {
      const x = r.tm.at(t).x;
      assert.ok(x >= 2 - 0.4 && x < 6, `x(${t}) = ${x}`);
    }
    // Switching the loop off cancels the pending edge and playback continues past the loop end.
    const cancelled = r.planner.setLoop(null);
    assert.equal(cancelled.length, 1);
    assert.equal(cancelled[0].reason, 'loop-off');
    r.run(16, 24);
    assert.ok(r.tm.at(23.9).x > 6, 'played on after the loop was switched off');
    r.check();
  });

  test('rate changes are deferred inside clip windows', () => {
    const r = rig();
    r.play({ now: 0, x0: 0 });
    const req = r.planner.requestEdge({ kind: 'again', cutBar: 6, landBar: 2 }, 0.5);
    assert.equal(req.ok, true);
    let e = null;
    r.run(0.5, 15, (now) => {
      if (!e) e = r.planner.edges.find((x) => x.status === 'committed') ?? null;
      if (e && now === 11.5) {
        assert.equal(r.planner.tickCtx(now).clipActive, true);
        r.planner.setTempo(1.25);
      }
    });
    assert.ok(e, 'edge committed');
    close(e.tIn, 12.0, 1e-9);
    const rateSegs = r.tm.segments.filter((s) => s.rate === 1.25);
    assert.ok(rateSegs.length >= 1, 'the change was applied');
    assert.ok(rateSegs[0].output >= e.tOut - 1e-9, `first 1.25 segment at ${rateSegs[0].output}, clip ends at ${e.tOut}`);
    assert.equal(rateSegs[0].kind, 'song');
    for (const s of r.tm.segments.filter((x) => x.output < e.tOut)) assert.equal(s.rate, 1);
    r.check();
  });

  test('an edge skipped by a committed forward edge is cancelled as superseded', () => {
    const r = rig();
    r.play({ now: 0, x0: 0 });
    assert.equal(r.planner.requestEdge({ kind: 'next', cutBar: 6, landBar: 10 }, 0.5).ok, true);
    assert.equal(r.planner.requestEdge({ kind: 'again', cutBar: 7, landBar: 2 }, 0.5).ok, true);
    r.run(0.5, 13);
    const c = r.all('cancelled');
    assert.equal(c.length, 1);
    assert.equal(c[0].kind, 'again');
    assert.equal(c[0].reason, 'superseded');
    // A new request for the skipped bar after the commit is refused the same way.
    const again = r.planner.requestEdge({ kind: 'again', cutBar: 7, landBar: 2 }, 11.5);
    assert.equal(again.ok, false);
    r.check();
  });

  test('a position a later stretch reaches again is not superseded (backward and forward committed jumps)', () => {
    // Added by N2 (§9.1 vamp coexistence). A vamp loop 3 → 2 (x 6 → 4) passes three times while a next at
    // bar 5 (x 10, after the loop end) waits: each pass replays the song up to x 6 and on, so the next stays
    // ready (before, the first pass commit cancelled it `superseded`) and fires after the last pass. A forward
    // jump 4 → 7 lets a later edge beyond its landing in and still skips the bars in between.
    const r = rig();
    r.play({ now: 0, x0: 2 });
    const vamp = (/** @type {number} */ now) => r.planner.requestEdge({ kind: 'vamp', cutBar: 3, landBar: 2 }, now);
    assert.equal(vamp(0.3).ok, true);
    const next = r.planner.requestEdge({ kind: 'next', cutBar: 5, landBar: 12 }, 0.4);
    assert.equal(next.ok, true);
    let passes = 0;
    /** @type {any} */
    let beyond = null;
    r.run(0.5, 8, (now) => {
      const c = r.all('commits').filter((e) => e.kind === 'vamp').length;
      if (c > passes) {
        passes = c;
        if (passes < 3) assert.equal(vamp(now).ok, true, `pass ${passes + 1} requested`);
      }
      // Pass 3 is committed (tIn 8.0) and not heard yet: a request beyond the loop end is accepted.
      if (now === 7.5) beyond = r.planner.requestEdge({ kind: 'out', cutBar: 6, landBar: 14 }, now);
    });
    const vamps = r.all('commits').filter((e) => e.kind === 'vamp');
    assert.equal(vamps.length, 3);
    assert.equal(r.planner.edge(vamps[2].id)?.status, 'committed');
    assert.equal(beyond?.ok, true, JSON.stringify(beyond));
    assert.equal(r.planner.cancelEdges((e) => e.id === beyond.edge.id).length, 1);
    assert.equal(r.planner.edge(next.edge.id)?.status, 'ready', 'the next waits through every pass');
    r.run(8, 16);
    assert.deepEqual(r.all('cancelled'), [], 'nothing was superseded');
    const n = r.all('commits').filter((e) => e.kind === 'next');
    assert.equal(n.length, 1, 'the next fires after the last pass');
    assert.ok(n[0].tBar > vamps[2].tBar + 2.9, 'after the last pass played bars 2–4');
    close(r.tm.at(n[0].tBar + 0.5).x, 24.5, 1e-9);
    r.check();
    // Forward: 4 → 7 committed (tIn 6.0); at 5.5 a request at bar 9 (beyond the landing) is accepted and one at
    // bar 6 (skipped) is refused `superseded`.
    const f = rig();
    f.play({ now: 0, x0: 2 });
    assert.equal(f.planner.requestEdge({ kind: 'improv', cutBar: 4, landBar: 7 }, 1.5).ok, true);
    f.run(1.5, 5.5);
    assert.equal(f.all('commits').length, 1);
    const at9 = f.planner.requestEdge({ kind: 'again', cutBar: 9, landBar: 6 }, 5.5);
    assert.equal(at9.ok, true, JSON.stringify(at9));
    const at6 = f.planner.requestEdge({ kind: 'again', cutBar: 6, landBar: 2 }, 5.5);
    assert.deepEqual([at6.ok, at6.reason], [false, 'superseded']);
    f.run(5.5, 12);
    assert.deepEqual(f.all('commits').map((e) => [e.kind, e.cutX, e.landX]), [['improv', 8, 14], ['again', 18, 12]]);
    f.check();
  });

  test('an end edge stops at its cut with a fade of xfadeS song seconds', () => {
    const r = rig();
    r.play({ now: 0, x0: 0 });
    const res = r.planner.requestEdge({ kind: 'end', cutBar: 2, xfadeS: 1.0 }, 1.0);
    assert.equal(res.ok, true);
    r.run(1.0, 6);
    const e = r.all('commits').find((x) => x.kind === 'end');
    close(e.tIn, LS + 4, 1e-9);
    close(e.tOut, LS + 5, 1e-9);
    const fade = r.all('fades').find((f) => f.toGain === 0);
    close(fade.t, e.tIn, 1e-9);
    close(fade.s, 1.0, 1e-9);
    assert.equal(r.tm.at(e.tOut).active, false);
    assert.equal(r.planner.state, 'stopped');
    r.check();
  });

  test('requests are refused while stopped and when the clip budget is spent', () => {
    const r = rig({ budget: 1 });
    assert.deepEqual(r.planner.requestEdge({ kind: 'next', cutBar: 2, landBar: 4 }, 0), { ok: false, reason: 'stopped' });
    r.play({ now: 0, x0: 0 });
    assert.equal(r.planner.requestEdge({ kind: 'next', cutBar: 2, landBar: 4 }, 0).ok, true);
    assert.deepEqual(r.planner.requestEdge({ kind: 'next', cutBar: 3, landBar: 6 }, 0), { ok: false, reason: 'budget' });
  });

  test('bar-ahead fires once per bar line, 0.5–0.6 s ahead, landing bars included', () => {
    const r = rig();
    r.play({ now: 0, x0: 0 });
    r.planner.requestEdge({ kind: 'again', cutBar: 4, landBar: 2 }, 0.5);
    r.run(0, 14);
    const bars = r.all('barsAhead');
    const e = r.all('commits')[0];
    // bars 0..3, then the landing bar 2 at tBar, then 3, 4, 5 ...
    assert.deepEqual(bars.slice(0, 7).map((b) => b.bar), [0, 1, 2, 3, 2, 3, 4]);
    close(bars[4].tBar, e.tBar, 1e-9, 'landing bar line at tBar');
    for (const b of bars.slice(1)) {
      const lead = b.tBar - b.now;
      assert.ok(lead > 0.5 && lead <= 0.6 + 1e-9, `bar ${b.bar} lead ${lead}`);
    }
    const keys = bars.map((b) => b.tBar.toFixed(6));
    assert.equal(new Set(keys).size, keys.length, 'each bar line once');
  });
});

describe('follow mode and seeks', () => {
  test('κ_ref = 0.6: rateLimits [0.5, 0.9]; a rate source asking for 0.95 gets 0.9', () => {
    assert.deepEqual(followRateLimits(0.6), [0.5, 0.9]);
    assert.deepEqual(followRateLimits(1.2), [0.9, 1.5]);
    const r = rig();
    r.planner.setTempo(0.6);
    /** @type {any} */
    let seen = null;
    let aSeen = NaN;
    r.planner.setRateSource((ctx) => {
      seen = ctx;
      aSeen = ctx.aPlan(0.2 + 1);
      return { rate: 0.95 };
    });
    r.play({ now: 0, x0: 0 });
    const res = r.tick(0.3);
    assert.deepEqual(seen.rateLimits, [0.5, 0.9]);
    assert.equal(seen.kappaRef, 0.6);
    assert.equal(seen.rPrev, 0.6);
    close(seen.tS, 0.3 + LS, 1e-12);
    assert.equal(seen.clipActive, false);
    assert.equal(seen.navPending, false);
    close(aSeen, 0.6, 1e-12, 'aPlan follows the planned path (before this tick\'s change)');
    close(seen.aPlan(0.2 + 1), 0.3 * 0.6 + 0.7 * 0.9, 1e-12, 'and after it');
    close(seen.beatLenAtA(3), 0.5, 1e-12);
    assert.equal(res.rate, 0.9);
    assert.equal(res.segments.length, 1);
    assert.equal(res.segments[0].rate, 0.9);
    // Removing the source slews back to κ_ref at 0.2/s.
    r.planner.setRateSource(null);
    const t1 = r.tick(0.325);
    close(t1.rate, 0.9 - 0.2 * 0.025, 1e-9);
    r.run(0.35, 3);
    assert.equal(r.tm.last.rate, 0.6);
    r.check();
  });

  test("a rate source's seek appears in tick()'s result", () => {
    const r = rig();
    r.planner.setRateSource(() => ({ rate: 1, seek: { deltaS: -0.12, quantize: 'beat' } }));
    r.play({ now: 0, x0: 0 });
    const res = r.tick(0.5);
    assert.deepEqual(res.seek, { deltaS: -0.12, quantize: 'beat' });
  });

  test('seekTarget returns the first reachable beat (or downbeat)', () => {
    const r = rig();
    r.play({ now: 0, x0: 0 });
    r.run(0, 3);
    // x(tC + 0.03) = 3.03; the entry must be ≥ that: first beat ≥ 3.03 + X + J = 3.23 → 3.5.
    const t = r.planner.seekTarget(3.0, { quantize: 'beat' });
    close(t.cutX, 3.5, 1e-12);
    close(t.tJump, 0.2 + 3.5, 1e-9);
    const b = r.planner.seekTarget(3.0, { quantize: 'bar' });
    close(b.cutX, 4.0, 1e-12);
    close(b.tJump, 4.2, 1e-9);
    // Still reachable 0.2 s later (entry 3.3 ≥ x(tC + 0.03) = 3.23), out of reach 0.3 s later (3.33).
    close(r.planner.seekTarget(3.2, { quantize: 'beat' }).cutX, 3.5, 1e-12);
    close(r.planner.seekTarget(3.3, { quantize: 'beat' }).cutX, 4.0, 1e-12);
  });

  test('requestSeek: uncached seek clip, drums ducked, landing not snapped', () => {
    const r = rig();
    r.play({ now: 0, x0: 0 });
    r.run(0, 3);
    const res = r.planner.requestSeek({ deltaS: 0.1, quantize: 'beat' }, 3.0);
    assert.equal(res.ok, true);
    assert.equal(res.edge.kind, 'seek');
    close(res.edge.cutX, 3.5, 1e-12);
    close(res.edge.landX, 3.6, 1e-12);
    close(res.edge.xfadeS, SEEK_XFADE_S, 1e-12);
    assert.deepEqual(res.edge.stemPolicy, { drums: 'duck' });
    assert.equal(r.calls.at(-1).seek, true);
    r.run(3.0, 5);
    const e = r.all('commits')[0];
    const tC = e.now + LS;
    const [d] = r.all('ducks');
    assert.equal(d.stem, 'drums');
    close(d.tCut, e.tIn + J, 1e-9, 'ducked to silence at the crossfade start');
    close(d.downS, Math.min(0.5, e.tIn - tC - 0.01), 1e-9);
    close(d.tRestore, e.tBar + (4.0 - 3.6), 1e-9, 'restored at the next downbeat at or after landX');
    // A second identical seek builds a new clip (seek clips are never cached).
    r.run(5, 6);
    assert.equal(r.planner.requestSeek({ deltaS: 0.1, quantize: 'beat' }, 6.0).ok, true);
    assert.equal(r.alloc.seekClips, 2);
    r.check();
  });

  test('a seek is refused with nav-pending while a next edge is ready', () => {
    const r = rig();
    r.play({ now: 0, x0: 0 });
    r.run(0, 1);
    const n = r.planner.requestEdge({ kind: 'next', cutBar: 3, landBar: 6 }, 1.0);
    assert.equal(n.ok, true);
    assert.equal(r.planner.navPending, true);
    assert.deepEqual(r.planner.requestSeek({ deltaS: 0.2 }, 1.0), { ok: false, reason: 'nav-pending' });
    assert.equal(r.planner.tickCtx(1.0).navPending, true);
    r.run(1.0, 7.0);
    assert.equal(r.planner.navPending, false, 'passed');
    assert.equal(r.planner.requestSeek({ deltaS: 0.2 }, 7.0).ok, true);
    // A pending seek does not count as navigation.
    assert.equal(r.planner.navPending, false);
    assert.equal(CANCEL_REASON.NAV_PENDING, 'nav-pending');
  });

  test('user scrub: stopped moves x0; playing requests a seek edge landing on the snapped beat', () => {
    const r = rig();
    const s = r.planner.seekTo(10.3, { quantize: 'beat' }, 0);
    assert.equal(s.ok, true);
    close(r.planner.resumeX, 10.5, 1e-12);
    close(snapToGrid(grid, 10.74, 'bar'), 10, 1e-12);
    close(snapToGrid(grid, 11.1, 'bar'), 12, 1e-12);
    close(snapToGrid(grid, 10.3, 'none'), 10.3, 1e-12);
    r.play({ now: 0 });
    r.run(0, 2);
    const p = r.planner.seekTo(20.1, { quantize: 'beat' }, 2.0);
    assert.equal(p.ok, true);
    close(p.edge.landX, 20, 1e-12);
    r.run(2.0, 4);
    const e = r.all('commits')[0];
    close(r.tm.at(e.tBar).x, 20, 1e-9);
    r.check();
  });
});

describe('time-map pruning (integration round 3)', () => {
  test('a ready edge survives the periodic prune while a rate source writes a segment per tick (keep = live edges\' clips)', () => {
    // The engine prunes its TimeMap every second (§7.1). A ready edge's clip has no segment until the edge commits,
    // so a prune without `keep` dropped it and the commit tick cancelled the edge ('cancelled'): in follow mode
    // (a new segment on most ticks) every cue queued more than about a second ahead was lost.
    const runWith = (/** @type {boolean} */ keepLive) => {
      const r = rig();
      let k = 0;
      r.planner.setRateSource(() => ({ rate: 1 + 0.02 * Math.sin(k++ / 5) }));
      r.play({ now: 0, x0: 0 });
      let edge = null;
      let last = 0;
      r.run(0, 18, (now) => {
        if (now === 8) edge = /** @type {any} */ (r.planner.requestEdge({ kind: 'next', cutBar: 8, landBar: 10 }, now)).edge;
        if (now - last >= 1) {
          last = now;
          const live = r.planner.edges.filter((e) => e.clipId && ['requested', 'ready', 'committed'].includes(e.status));
          r.tm.prune(now - 3, keepLive ? new Set(live.map((e) => /** @type {string} */ (e.clipId))) : null);
        }
      });
      const state = r.planner.edges.find((e) => e.id === edge.id);
      return { status: state.status, reason: state.reason ?? null };
    };
    const kept = runWith(true);
    const old = runWith(false);
    assert.ok(['committed', 'passed'].includes(kept.status), `with keep: ${JSON.stringify(kept)}`);
    assert.deepEqual(old, { status: 'cancelled', reason: CANCEL_REASON.CANCELLED }, 'without keep the clip is pruned (the old engine call)');
  });
});

describe('invariants', () => {
  test('no segment before tC is ever modified (mixed scenario with rate source, edges, loop, pause)', () => {
    const r = rig();
    let k = 0;
    r.planner.setRateSource(() => ({ rate: 1 + 0.1 * Math.sin(k++ / 7) }));
    r.play({ now: 0, x0: 0, countInBars: 1 });
    r.run(0, 20, (now) => {
      if (now === 3) r.planner.requestEdge({ kind: 'next', cutBar: 4, landBar: 6 }, now);
      if (now === 6) r.planner.setLoop({ fromBar: 7, toBar: 9 });
      if (now === 12) r.planner.requestSeek({ deltaS: 0.25, quantize: 'beat' }, now);
      if (now === 16) r.planner.setLoop(null);
    });
    r.pause(20);
    r.run(20.025, 21);
    r.play({ now: 21 });
    r.run(21, 25);
    assert.ok(r.all('commits').length >= 3);
    r.check();
    assert.throws(() => r.planner.play({ now: 30, tStart: 30 }), /already playing/);
    // The planner itself refuses to write before an earlier tick's tC (here: a clock that went backwards).
    r.pause(25);
    assert.throws(() => r.planner.play({ now: 24 }), /segment at 24\.2 is before tC 25\.2/);
  });

  test('edges are valid JumpEdges in every state', () => {
    const r = rig();
    r.play({ now: 0, x0: 0 });
    r.planner.requestEdge({ kind: 'vamp', cutBar: 3, landBar: 2, quality: Infinity }, 0.5);
    r.run(0, 9);
    for (const e of [...r.all('commits'), ...r.all('passed'), ...r.planner.edges]) {
      const { now, ...edge } = /** @type {any} */ (e);
      assert.deepEqual(validateJumpEdge(edge), [], JSON.stringify(edge));
    }
    assert.ok(REQUEST_MARGIN_S === 0.03);
  });
});
