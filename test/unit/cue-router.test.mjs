// Unit tests for js/nav/bar-graph.js and js/nav/cue-router.js (ARCHITECTURE.md §9.1–9.2) on
// test/fixtures/analysis-basic.json: 32 s, 4/4, 120 BPM, 16 bars of 2 s; sections intro 0–2, verse 1 2–6,
// chorus 6–10, verse 2 10–14, outro 14–16 (bar numbers are 0-based bar lines).
//
// The "fake engine" wraps the real Planner and TimeMap (pure modules) with the PlaybackEngine methods the
// router uses (requestEdge, cancelEdges, earliestCutBar, contextTimeAt, xAtT, audibleTime, audibleState,
// state) and its events (edge-committed / edge-passed / edge-cancelled / transport). Time is virtual: the
// engine ticks every 25 ms, the heard time equals the clock, and performance.now() ms = context time × 1000.
// With latencyS 0.15: L_sched 0.20 s, J 0.17 s; a cue needs ≈ 0.43 s (30 ms crossfade) to 0.52 s (120 ms) of
// lead before a bar line.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { BarGraph, Q_UNLISTED, XFADE_S, xfadeFor } from '../../js/nav/bar-graph.js';
import { AGAIN_MAX, CueRouter, NOTE_MS, planNav } from '../../js/nav/cue-router.js';
import { Planner } from '../../js/engine/planner.js';
import { TimeMap } from '../../js/engine/timemap.js';
import { ClipAllocator, clipKey } from '../../js/engine/splicer.js';
import { Grid } from '../../js/contracts/grid.js';
import { ENGINE_EV, EV, emit } from '../../js/contracts/events.js';
import { validateJumpEdge } from '../../js/contracts/schema.js';

const SR = 44100;
const analysis = JSON.parse(readFileSync(new URL('../fixtures/analysis-basic.json', import.meta.url), 'utf8'));
const grid = new Grid(analysis);
const TICK = 0.025;
const close = (a, b, tol = 1e-6, msg = '') => assert.ok(Math.abs(a - b) <= tol, `${msg} expected ${b}, got ${a}`);

/** PlaybackEngine stand-in around the real planner (see the header). */
class FakeEngine extends EventTarget {
  now = 0;
  /** @type {any[]} */ requests = [];
  /** @type {any[]} */ events = [];
  /** answer earliestCutBar one bar too early until the next requestEdge (a clock that moved between the two calls) */
  lieUntilRequest = false;
  /** refuse the next requestEdge with this reason (e.g. 'budget') */
  refuse = null;

  constructor(g = grid, { latencyS = 0.15 } = {}) {
    super();
    this.grid = g;
    this.tm = new TimeMap();
    const D = g.duration;
    const alloc = new ClipAllocator({ songFrames: Math.round(D * SR), sampleRate: SR });
    const cache = new Map();
    let n = 0;
    const silent = (_stem, _x0, len) => [new Float32Array(len), new Float32Array(len)];
    const provider = (req) => {
      const key = clipKey(req);
      if (!req.seek && cache.has(key)) return cache.get(key);
      const clip = alloc.make(req, silent, { stems: ['drums'], id: `c${++n}`, seek: req.seek, shared: false });
      if (clip && !req.seek) cache.set(key, clip);
      return clip;
    };
    this.planner = new Planner({ grid: g, timeMap: this.tm, latencyS, clipProvider: provider });
  }

  get state() { return this.planner.state; }
  #emit(name, detail) { emit(this, name, detail); }
  #apply(res) {
    for (const e of res.commits) { this.events.push({ type: 'committed', at: this.now, edge: e }); this.#emit(ENGINE_EV.EDGE_COMMITTED, { edge: e }); }
    for (const e of res.passed) { this.events.push({ type: 'passed', at: this.now, edge: e }); this.#emit(ENGINE_EV.EDGE_PASSED, { edge: e }); }
    for (const e of res.cancelled) { this.events.push({ type: 'cancelled', at: this.now, edge: e }); this.#emit(ENGINE_EV.EDGE_CANCELLED, { edge: e }); }
    if (res.transport) this.#emit(ENGINE_EV.TRANSPORT, { state: res.transport });
  }
  play(x0) { this.#apply(this.planner.play({ now: this.now, x0 })); }
  pause() { this.#apply(this.planner.pause(this.now)); }
  tick() { this.#apply(this.planner.tick(this.now)); }
  async requestEdge(req) {
    this.lieUntilRequest = false;
    this.requests.push({ ...req, at: this.now });
    if (this.refuse) {
      const reason = this.refuse;
      this.refuse = null;
      await null;
      return { ok: false, reason };
    }
    const r = this.planner.requestEdge(req, this.now);
    this.onRequested?.(r);
    await null; // the real engine awaits the clip appends here; commits may arrive meanwhile
    return r;
  }
  cancelEdges(pred, reason) {
    const out = this.planner.cancelEdges(pred, reason);
    for (const e of out) { this.events.push({ type: 'cancelled', at: this.now, edge: e }); this.#emit(ENGINE_EV.EDGE_CANCELLED, { edge: e }); }
    return out;
  }
  earliestCutBar({ xfadeS } = {}) {
    const b = this.planner.earliestCutBar({ xfadeS }, this.now);
    return this.lieUntilRequest ? b - 1 : b;
  }
  audibleTime() { return this.now; }
  contextTimeAt(perfMs) { return perfMs / 1000; }
  xAtT(t) { return this.tm.at(t).x; }
  audibleState() {
    const st = this.planner.state;
    const x = st === 'paused' || st === 'stopped' ? this.planner.resumeX : this.tm.at(this.now).x;
    return { t: this.now, x, state: st };
  }
  /** committed (and later passed) edges of a kind */
  committed(kind) { return this.events.filter((e) => e.type === 'committed' && (!kind || e.edge.kind === kind)).map((e) => e.edge); }
  cancelled(kind) { return this.events.filter((e) => e.type === 'cancelled' && (!kind || e.edge.kind === kind)).map((e) => e.edge); }
}

/**
 * A router on a fake engine playing from x0 (tStart = 0.2, so x(t) = x0 + t − 0.2 at rate 1).
 * @param {{ x0?: number, settings?: object, a?: object }} [o]
 */
function rig({ x0 = 6, settings = {}, a = analysis } = {}) {
  const g = a === analysis ? grid : new Grid(a);
  const engine = new FakeEngine(g);
  const session = { engine, grid: g, analysis: a, loaded: true };
  const said = [];
  const bus = new EventTarget();
  const busEvents = [];
  for (const name of [EV.CUE_QUEUED, EV.CUE_REJECTED]) bus.addEventListener(name, (e) => busEvents.push({ type: name, ...e.detail }));
  const router = new CueRouter({ session, settings: { vampBars: 2, nextQuantize: 'bar', ...settings }, announce: (m) => said.push(m), bus });
  router.attachEngine(engine);
  /** @type {any[]} */
  const snaps = [];
  router.addEventListener('change', (e) => snaps.push(e.detail));
  engine.play(x0);
  const settle = async () => {
    for (let i = 0; i < 4; i++) {
      await router.idle();
      await new Promise((r) => setImmediate(r));
    }
  };
  const r = {
    engine, router, said, snaps, busEvents, session,
    /** x heard now */
    get x() { return engine.tm.at(engine.now).x; },
    /** Tick every 25 ms up to `until`; `actions` run once when their time is reached (before that tick). */
    async run(until, actions = []) {
      const todo = [...actions].sort((p, q) => p.t - q.t);
      for (let k = Math.round(engine.now / TICK); k * TICK <= until + 1e-9; k++) {
        engine.now = Math.round(k * TICK * 1e6) / 1e6;
        while (todo.length && todo[0].t <= engine.now + 1e-9) await todo.shift().fn();
        engine.tick();
        await settle();
      }
    },
    /** Deliver a cue pressed at heard time `t` (default: now). */
    cue(cue, phase = 'tap', t = engine.now) { return router.handle({ cue, phase, time: t * 1000, source: 'test' }); },
    /** x heard at context time t (from the time map). */
    xAt(t) { return engine.tm.at(t).x; },
  };
  return r;
}

describe('BarGraph quality and the §9.2 policy', () => {
  test('xfadeFor tiers and the duck policy name', () => {
    assert.deepEqual(xfadeFor(0.2), { xfadeS: 0.03, stemPolicy: {}, tier: 'seamless' });
    assert.deepEqual(xfadeFor(0.5), { xfadeS: 0.03, stemPolicy: {}, tier: 'seamless' }, 'q ≤ 0.5 is seamless');
    assert.deepEqual(xfadeFor(0.51), { xfadeS: 0.06, stemPolicy: {}, tier: 'good' });
    assert.deepEqual(xfadeFor(1), { xfadeS: 0.06, stemPolicy: {}, tier: 'good' }, 'q ≤ 1 is good');
    assert.deepEqual(xfadeFor(1.01), { xfadeS: 0.12, stemPolicy: { drums: 'duck' }, tier: 'explicit' });
    assert.deepEqual(xfadeFor(Infinity), { xfadeS: 0.12, stemPolicy: { drums: 'duck' }, tier: 'forbidden' }, 'explicit cues still allowed');
    assert.deepEqual(XFADE_S, { seamless: 0.03, good: 0.06, explicit: 0.12 });
  });

  test('quality: listed edges, cue tables, hard rules, unlisted pairs; q = 1 without a jump graph', () => {
    const g = new BarGraph(analysis, grid);
    assert.equal(g.hasJump, true);
    assert.equal(g.quality(10, 6), 0.4, 'listed edge (chorus end → chorus start)');
    assert.equal(g.quality(6, 2), 0.6, 'listed edge / againQ[1]');
    assert.equal(g.quality(16, 14), 1, 'againQ[4] (outro: song end → outro start)');
    assert.equal(g.quality(4, 6), 1, 'nextQ[4]');
    assert.equal(g.quality(5, 6), Infinity, 'nextQ[5] is null: one bar apart');
    assert.equal(g.quality(3, 14), 1, 'outQ[3]');
    assert.equal(g.quality(8, 6), 0.8, 'vampQ[2][6]');
    assert.equal(g.quality(10, 9), Infinity, 'vampQ[1] is all null');
    assert.equal(g.quality(7, 6), Infinity, 'vampQ[1][6]');
    assert.equal(g.quality(5, 7), Q_UNLISTED, 'unlisted: above 1');
    assert.ok(Q_UNLISTED > 1);
    assert.equal(g.quality(9, 8), Infinity, '|c − l| < 2 (not covered by a table: vampQ[1])');
    assert.equal(g.quality(0, 2), Infinity, 'cut bar line 0 is not a cut');
    assert.equal(g.quality(17, 2), Infinity, 'out of range');
    const bare = new BarGraph({ ...analysis, jump: null }, grid);
    assert.equal(bare.hasJump, false);
    assert.equal(bare.quality(5, 7), 1);
    assert.equal(bare.quality(5, 6), 1, 'every bar-line edge gets q = 1 without the graph');
  });

  test('targets: again, next (bar and phrase), previous, vamp groups, out', () => {
    const g = new BarGraph(analysis, grid);
    assert.deepEqual(g.againTarget(3), { cutBar: 6, landBar: 2, q: 0.6, from: 1, to: 1 });
    assert.deepEqual(g.nextTarget(4), { cutBar: 4, landBar: 6, q: 1, from: 1, to: 2 });
    assert.deepEqual(g.nextTarget(4, 'phrase'), { already: true, cutBar: 6, from: 1, to: 2 });
    assert.deepEqual(g.nextTarget(7, 'phrase'), { already: true, cutBar: 10, from: 2, to: 3 }, 'chorus 6–10: the phrase boundary is its end');
    assert.equal(g.nextTarget(16), null, 'nothing after the outro');
    assert.deepEqual(g.previousTarget(4), { cutBar: 4, landBar: 0, q: g.quality(4, 0), from: 1, to: 0 }, '2 bars played → previous section');
    assert.deepEqual(g.previousTarget(5), { cutBar: 5, landBar: 2, q: g.quality(5, 2), from: 1, to: 1 }, '3 bars played → this section');
    assert.deepEqual(g.previousTarget(2).landBar, 0, 'the first section restarts');
    assert.deepEqual(g.vampRange(7, 2), { cutBar: 8, landBar: 6, q: 0.8, from: 2, to: 2 });
    assert.deepEqual(g.vampRange(9, 4), { cutBar: 10, landBar: 6, q: 0.4, from: 2, to: 2 });
    assert.deepEqual(g.vampRange(5, 1), { cutBar: 6, landBar: 5, q: Infinity, from: 1, to: 1 });
    assert.deepEqual(g.outTarget(4), { cutBar: 4, landBar: 14, q: 1, from: 1, to: 4 });
    assert.deepEqual(g.outTarget(14), { already: true, cutBar: 14, from: 3, to: 4 });
    assert.deepEqual(g.outTarget(15), { end: true, from: 4 });
    // Without an outro label the last section is the target; without sections, the last 2 bars.
    const noOutro = { ...analysis, sections: analysis.sections.map((s) => (s.label === 'outro' ? { ...s, label: 'chorus', name: 'Chorus 2' } : s)) };
    assert.equal(new BarGraph(noOutro).outroTarget().startBar, 14);
    const noSections = { ...analysis, sections: [] };
    assert.deepEqual(new BarGraph(noSections).outroTarget(), { section: 0, startBar: 14 });
    // With two sections labelled outro, the target is the last one (§9.1), not the first.
    const twoOutros = { ...analysis, sections: analysis.sections.map((s) => (s.i === 1 ? { ...s, label: 'outro', name: 'Outro 1' } : s)) };
    const t2 = new BarGraph(twoOutros);
    assert.equal(t2.outroTarget().startBar, 14, 'the last outro');
    assert.equal(t2.outTarget(0).landBar, 14);
  });
});

describe('CueRouter on analysis-basic.json (fake engine around the real planner)', () => {
  test('again in verse 1 bar 3 → cut bar 6 → land bar 2', async () => {
    const r = rig({ x0: 6 });
    let res;
    await r.run(3, [{ t: 0.5, fn: async () => { res = await r.cue('again'); } }]);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.plan.cutBar, 6);
    assert.equal(res.plan.landBar, 2);
    assert.equal(res.edge.kind, 'again');
    assert.equal(res.edge.cutX, 12);
    assert.equal(res.edge.landX, 4);
    close(res.edge.xfadeS, 0.06, 1e-9, 'againQ 0.6 → 60 ms');
    assert.deepEqual(res.edge.stemPolicy, {});
    const snap = r.router.snapshot();
    assert.deepEqual(snap.pending.map((p) => [p.cue, p.atBar, p.section, p.label, p.landBar]), [['again', 6, 1, 'Verse 1', 2]]);
    assert.match(snap.status, /^Again: Verse 1, lands at bar 7$/);
    assert.ok(r.said.includes('Again: Verse 1 at bar 7'), r.said.join(' | '));
    assert.deepEqual(r.busEvents.filter((e) => e.type === EV.CUE_QUEUED).map((e) => [e.cue, e.atBar, e.section]), [['again', 6, 1]]);
    await r.run(8);
    const commits = r.engine.committed('again');
    assert.equal(commits.length, 1);
    assert.deepEqual(validateJumpEdge(commits[0]), []);
    close(r.xAt(commits[0].tBar), 4, 1e-6, 'x(tBar) = the verse start');
    close(r.xAt(commits[0].tBar + 1), 5, 1e-6);
    assert.deepEqual(r.router.snapshot().pending, [], 'passed → no longer pending');
  });

  test('double again → two passes (each requested when the previous one commits); at most AGAIN_MAX', async () => {
    const r = rig({ x0: 6 });
    await r.run(1, [{ t: 0.5, fn: () => r.cue('again') }, { t: 0.8, fn: () => r.cue('again') }]);
    assert.match(r.router.status, /^Again ×2: Verse 1, lands at bar 7$/);
    assert.ok(r.said.includes('Again ×2: Verse 1'), r.said.join(' | '));
    assert.equal(r.engine.requests.filter((q) => q.kind === 'again').length, 1, 'the second pass is requested at the first commit');
    await r.run(20);
    const commits = r.engine.committed('again');
    assert.equal(commits.length, 2, 'two passes');
    for (const c of commits) assert.deepEqual([c.cutX, c.landX], [12, 4]);
    close(commits[1].tBar - commits[0].tBar, 8, 1e-6, 'one pass of the 4-bar verse later');
    const t2 = commits[1].tBar;
    close(r.xAt(t2 + 8 + 0.5), 12.5, 1e-6, 'after the second pass it continues into the chorus');
    // The cap: five taps queue four passes.
    const s = rig({ x0: 6 });
    const results = [];
    await s.run(1, [0.3, 0.35, 0.4, 0.45, 0.5].map((t) => ({ t, fn: async () => { results.push(await s.cue('again')); } })));
    assert.deepEqual(results.map((x) => x.ok), [true, true, true, true, false]);
    assert.equal(results[4].reason, 'max');
    assert.equal(AGAIN_MAX, 4);
  });

  test('next at bar 3 → cut 4 → land 6 (bar mode); phrase mode → no-op message', async () => {
    const r = rig({ x0: 6 });
    let res;
    await r.run(1, [{ t: 0.5, fn: async () => { res = await r.cue('next'); } }]);
    assert.deepEqual([res.plan.cutBar, res.plan.landBar, res.edge.cutX, res.edge.landX], [4, 6, 8, 12]);
    assert.match(r.router.status, /^Next: Chorus, lands at bar 5$/);
    // store.cues.pending[].section is the target section (play-view.js's data-queued), not the one being played.
    assert.deepEqual(r.router.snapshot().pending.map((q) => [q.cue, q.atBar, q.section, q.landBar]), [['next', 4, 2, 6]]);
    await r.run(4);
    const [c] = r.engine.committed('next');
    close(r.xAt(c.tBar + 0.25), 12.25, 1e-6);
    const p = rig({ x0: 6, settings: { nextQuantize: 'phrase' } });
    await p.run(1, [{ t: 0.5, fn: async () => { res = await p.cue('next'); } }]);
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'already');
    assert.equal(res.message, 'Already going to Chorus');
    assert.ok(p.said.includes('Already going to Chorus'));
    assert.equal(p.engine.requests.length, 0, 'no edge');
    assert.equal(p.router.status, 'Already going to Chorus');
    assert.deepEqual(p.busEvents.map((e) => [e.type, e.cue, e.reason]), [[EV.CUE_REJECTED, 'next', 'already']]);
    // Phrase mode from the first bar of the chorus (6–10): the boundary is bar 10 = its end → no-op too;
    // in verse 2 (10–14) at bar 10 the boundary is bar 14 = its end; in a long section it is a real cut.
    const long = { ...analysis, sections: [{ ...analysis.sections[0], endBar: 2 }, { ...analysis.sections[1], endBar: 14, end: 28 }, { ...analysis.sections[4], i: 2 }] };
    const lg = new BarGraph(long);
    assert.deepEqual(lg.nextTarget(4, 'phrase'), { cutBar: 6, landBar: 14, q: lg.quality(6, 14), from: 1, to: 2 });
  });

  test('previous: within 2 bars → the previous section; later → this section', async () => {
    const a = rig({ x0: 6 });
    let res;
    await a.run(1, [{ t: 0.5, fn: async () => { res = await a.cue('previous'); } }]);
    assert.deepEqual([res.plan.cutBar, res.plan.landBar], [4, 0], 'bar 3 of verse 1: back to the intro');
    assert.match(a.router.status, /^Previous: Intro, lands at bar 5$/);
    const b = rig({ x0: 9 });
    await b.run(1, [{ t: 0.5, fn: async () => { res = await b.cue('previous'); } }]);
    assert.deepEqual([res.plan.cutBar, res.plan.landBar], [5, 2], 'bar 4: three bars played by the cut → the verse start');
    await b.run(3);
    const [c] = b.engine.committed('previous');
    close(b.xAt(c.tBar + 0.1), 4.1, 1e-6);
    const c0 = rig({ x0: 2 });
    await c0.run(1, [{ t: 0.5, fn: async () => { res = await c0.cue('previous'); } }]);
    assert.deepEqual([res.plan.cutBar, res.plan.landBar], [2, 0], 'the intro has no previous section: its start');
    // 0.47 s before the bar-4 line: reachable with 30 ms but not with the 120 ms that seam 4 → 0 needs, so
    // the plan moves to bar 5 at once (one request, no refusal): three bars played → the verse start.
    const d = rig({ x0: 6 });
    await d.run(1.8, [{ t: 1.725, fn: async () => { res = await d.cue('previous'); } }]);
    close(d.xAt(1.725), 7.525, 1e-9);
    assert.deepEqual([res.plan.cutBar, res.plan.landBar, res.edge.xfadeS], [5, 2, 0.12]);
    assert.deepEqual(d.engine.requests.map((q) => q.cutBar), [5], 'planned with the crossfade the seam needs');
  });

  test('vamp hold at bar 7 (n = 2) → loop 6–8 re-requested each pass until hold-end, then playback continues', async () => {
    const r = rig({ x0: 14 });
    let res;
    await r.run(9, [{ t: 0.5, fn: async () => { res = await r.cue('vamp', 'hold-start'); } }]);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.deepEqual([res.plan.cutBar, res.plan.landBar], [8, 6]);
    assert.equal(r.router.vamping, true);
    assert.equal(r.router.snapshot().vamping, true);
    assert.match(r.router.status, /^Vamp: looping bars 7–8$/);
    const passes = r.engine.committed('vamp');
    assert.equal(passes.length, 2, 'passes at x = 16 near t = 2 and t = 6');
    for (const e of passes) assert.deepEqual([e.cutX, e.landX, e.xfadeS], [16, 12, 0.06]);
    assert.equal(r.engine.requests.filter((q) => q.kind === 'vamp').length, 3, 'one request per pass, the next one ready');
    // Every heard position stays inside the 2-bar group while held.
    for (let t = 2.5; t <= 9; t += 0.05) {
      const x = r.xAt(t);
      assert.ok(x >= 12 - 1e-6 && x < 16, `x(${t.toFixed(2)}) = ${x}`);
    }
    await r.run(9.5, [{ t: 9.2, fn: async () => { res = await r.cue('vamp', 'hold-end'); } }]);
    assert.equal(res.reason, 'vamp-off');
    assert.equal(r.router.vamping, false);
    assert.equal(r.engine.cancelled('vamp').length, 1, 'the next pass was cancelled');
    await r.run(16);
    assert.equal(r.engine.committed('vamp').length, 2, 'no pass after the release');
    assert.ok(r.xAt(15) > 16, `continues past the group: x(15) = ${r.xAt(15)}`);
    assert.deepEqual(r.router.snapshot().pending, []);
  });

  test('a vamp tap toggles on, a second tap toggles off; hold-start while on and hold-end while off are harmless', async () => {
    const r = rig({ x0: 14 });
    await r.run(3, [{ t: 0.5, fn: () => r.cue('vamp') }]);
    assert.equal(r.router.vamping, true);
    assert.equal((await r.cue('vamp', 'hold-start')).reason, 'already-vamping');
    await r.run(3.5, [{ t: 3.2, fn: () => r.cue('vamp') }]);
    assert.equal(r.router.vamping, false);
    assert.equal((await r.cue('vamp', 'hold-end')).reason, 'not-vamping');
    await r.run(12);
    assert.equal(r.engine.committed('vamp').length, 1, 'one pass (committed at t ≈ 2) then off');
    assert.ok(r.xAt(11) > 16);
    assert.ok(r.said.some((m) => /^Vamp off/.test(m)));
    // A refused next pass (clip budget) ends the vamp instead of leaving it on with nothing looping.
    const b = rig({ x0: 14 });
    await b.run(1, [{ t: 0.5, fn: () => b.cue('vamp') }]);
    b.engine.refuse = 'budget';
    await b.run(3);
    assert.equal(b.engine.committed('vamp').length, 1);
    assert.equal(b.router.vamping, false);
    assert.equal(b.router.status, 'Vamp stopped: too many jumps in one run. Pause to reset.');
  });

  test('out → land bar 14 (the outro); out inside the outro → end now (2-beat fade at the next bar line, then stop)', async () => {
    const r = rig({ x0: 6 });
    let res;
    await r.run(1, [{ t: 0.5, fn: async () => { res = await r.cue('out'); } }]);
    assert.deepEqual([res.plan.cutBar, res.plan.landBar, res.edge.landX], [4, 14, 28]);
    assert.match(r.router.status, /^Out: Outro, lands at bar 5$/);
    await r.run(3);
    const [c] = r.engine.committed('out');
    close(r.xAt(c.tBar + 0.1), 28.1, 1e-6);
    const e = rig({ x0: 28.2 });
    await e.run(1, [{ t: 0.5, fn: async () => { res = await e.cue('out'); } }]);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.edge.kind, 'end');
    assert.equal(res.edge.cutX, 30, 'the next bar line');
    close(res.edge.xfadeS, 1, 1e-9, 'two beats of 0.5 s');
    assert.ok(e.said.includes('Out: ending at bar 16'), e.said.join(' | '));
    await e.run(4);
    assert.equal(e.engine.state, 'stopped');
  });

  test('a too-late cue moves to earliestBar (a delayed cue; an engine refusal)', async () => {
    // A cue heard 0.7 s ago (bar 3, 0.95 s before the bar-4 line: not late) arrives 0.25 s before bar 4.
    const r = rig({ x0: 6 });
    let res;
    await r.run(2, [{ t: 1.95, fn: async () => { res = await r.cue('next', 'tap', 1.25); } }]);
    assert.deepEqual([res.plan.cutBar, res.plan.landBar, res.plan.late], [5, 6, 0], 'cut at the reachable bar line, land on the target start');
    // The engine refuses (its clock moved on between earliestCutBar and requestEdge) and reports earliestBar.
    const s = rig({ x0: 6 });
    s.engine.lieUntilRequest = true;
    await s.run(2, [{ t: 1.95, fn: async () => { res = await s.cue('next', 'tap', 1.25); } }]);
    assert.deepEqual(s.engine.requests.map((q) => q.cutBar), [4, 5], 'refused at 4, re-planned at earliestBar 5');
    assert.equal(res.ok, true);
    assert.deepEqual([res.plan.cutBar, res.plan.landBar], [5, 6]);
    await s.run(5);
    assert.deepEqual(s.engine.committed('next').map((e) => [e.cutX, e.landX]), [[10, 12]]);
  });

  test('late-cue policy: next 0.3 s before the (unreachable) bar-4 line cuts at bar 5 and lands at bar 7; 0.6 s before is not late', async () => {
    const r = rig({ x0: 6 });
    let res;
    await r.run(2, [{ t: 1.9, fn: async () => { res = await r.cue('next'); } }]);
    close(r.xAt(1.9), 7.7, 1e-9, 'pressed 0.3 s before x = 8');
    assert.deepEqual([res.plan.cutBar, res.plan.landBar, res.plan.late], [5, 7, 1], 'chorus start 6 + 1');
    assert.equal(res.plan.q, Q_UNLISTED);
    assert.deepEqual([res.edge.xfadeS, res.edge.stemPolicy], [0.12, { drums: 'duck' }]);
    assert.match(r.router.status, /^Next: Chorus, bar 2, lands at bar 6$/);
    await r.run(5);
    const [c] = r.engine.committed('next');
    close(r.xAt(c.tBar), 14, 1e-6, 'lands one bar into the chorus');
    const s = rig({ x0: 6 });
    await s.run(2, [{ t: 1.6, fn: async () => { res = await s.cue('next'); } }]);
    close(s.xAt(1.6), 7.4, 1e-9);
    assert.deepEqual([res.plan.cutBar, res.plan.landBar, res.plan.late], [4, 6, 0]);
    // Late again: 0.3 s before the verse end (bar 6) → cut 7, land 3; a late out lands one bar into the outro.
    const a = rig({ x0: 10 });
    await a.run(2, [{ t: 1.9, fn: async () => { res = await a.cue('again'); } }]);
    assert.deepEqual([res.plan.cutBar, res.plan.landBar], [7, 3]);
    const o = rig({ x0: 6 });
    await o.run(2, [{ t: 1.9, fn: async () => { res = await o.cue('out'); } }]);
    assert.deepEqual([res.plan.cutBar, res.plan.landBar], [5, 15]);
    // planNav directly: lateOk false (a committed jump is not heard yet) → no late landing.
    const g = new BarGraph(analysis, grid);
    const p = planNav('next', { graph: g, x: 7.7, lateOk: false, earliestCutBar: () => 5 });
    assert.deepEqual([p.cutBar, p.landBar], [5, 6]);
  });

  test('a new navigation cue cancels an uncommitted one and the cancelled cue is announced', async () => {
    const r = rig({ x0: 6 });
    let next;
    let again;
    await r.run(1, [{ t: 0.5, fn: async () => { next = await r.cue('next'); } }, { t: 0.6, fn: async () => { again = await r.cue('again'); } }]);
    assert.equal(next.ok, true);
    assert.equal(again.ok, true);
    const cancelled = r.engine.cancelled('next');
    assert.equal(cancelled.length, 1);
    assert.equal(cancelled[0].id, next.edge.id);
    assert.equal(cancelled[0].reason, 'superseded');
    assert.ok(r.said.includes('Next was replaced by Again. Again: Verse 1 at bar 7'), r.said.join(' | '));
    assert.deepEqual(r.router.snapshot().pending.map((p) => p.cue), ['again']);
    await r.run(8);
    assert.deepEqual(r.engine.committed().map((e) => e.kind), ['again']);
    // A navigation cue while vamping replaces the vamp unless the loop ends before its cut.
    const v = rig({ x0: 14 });
    await v.run(1, [{ t: 0.5, fn: () => v.cue('vamp') }, { t: 0.7, fn: () => v.cue('next') }]);
    assert.equal(v.router.vamping, false);
    assert.ok(v.said.some((m) => m.startsWith('Vamp was replaced by Next.')), v.said.join(' | '));
    const w = rig({ x0: 14, settings: { nextQuantize: 'phrase', vampBars: 1 } });
    await w.run(1, [{ t: 0.5, fn: () => w.cue('vamp') }, { t: 0.7, fn: () => w.cue('next') }]);
    assert.equal(w.router.vamping, true, 'vamp 7–8 ends before the phrase cut at bar 10: both stay');
    assert.equal(w.said.at(-1), 'Already going to Verse 2', 'phrase boundary = the chorus end');
  });

  test('vamp coexists with a phrase-mode Next whose cut is after the loop end: the Next fires after the release (both orders)', async () => {
    // A 12-bar verse (2–14): a 1-bar vamp on bar 2 (cut 3 → land 2) and a phrase-mode Next (cut 6 → the outro
    // at 14). The vamp loops while on; the Next stays queued through every pass and fires at bar line 6 after
    // the vamp is turned off. Nothing is cancelled except the vamp pass that was ready at the release.
    const long = { ...analysis, sections: [{ ...analysis.sections[0], endBar: 2 }, { ...analysis.sections[1], endBar: 14, end: 28 }, { ...analysis.sections[4], i: 2 }] };
    for (const order of ['vamp-then-next', 'next-then-vamp']) {
      const r = rig({ x0: 4.2, a: long, settings: { nextQuantize: 'phrase', vampBars: 1 } });
      const [first, second] = order === 'vamp-then-next' ? ['vamp', 'next'] : ['next', 'vamp'];
      const res = {};
      await r.run(5, [{ t: 0.3, fn: async () => { res[first] = await r.cue(first); } }, { t: 0.6, fn: async () => { res[second] = await r.cue(second); } }]);
      assert.equal(res.vamp.ok, true, `${order}: ${JSON.stringify(res.vamp)}`);
      assert.equal(res.next.ok, true, `${order}: ${JSON.stringify(res.next)}`);
      assert.deepEqual([res.vamp.plan.cutBar, res.vamp.plan.landBar], [3, 2], order);
      assert.deepEqual([res.next.plan.cutBar, res.next.plan.landBar], [6, 14], `${order}: the phrase boundary after the vamp group`);
      assert.equal(r.router.vamping, true, order);
      assert.ok(r.engine.committed('vamp').length >= 2, `${order}: the vamp loops (${r.engine.committed('vamp').length} passes)`);
      // vampQ[1] is null here: 120 ms crossfades, inside which x maps to the landing side up to X/2 early.
      for (let t = 1.7; t <= 5; t += 0.05) {
        const x = r.xAt(t);
        assert.ok(x >= 4 - 0.06 - 1e-6 && x < 6, `${order}: x(${t.toFixed(2)}) = ${x} left bar 2`);
      }
      assert.deepEqual(r.engine.cancelled().map((e) => e.kind), [], `${order}: nothing cancelled while vamping`);
      assert.deepEqual(r.router.snapshot().pending.map((p) => [p.cue, p.atBar, p.status]), [['vamp', 3, 'ready'], ['next', 6, 'ready']], order);
      assert.equal(r.router.status, 'Vamp: looping bar 3 · Next: Outro, lands at bar 7', order);
      assert.ok(r.said.includes('Next: Outro at bar 7'), `${order}: ${r.said.join(' | ')}`);
      assert.ok(!r.said.some((m) => /cancelled|replaced/.test(m)), `${order}: ${r.said.join(' | ')}`);
      await r.run(16, [{ t: 5.1, fn: () => r.cue('vamp') }]);
      assert.equal(r.router.vamping, false, order);
      assert.deepEqual(r.engine.cancelled().map((e) => [e.kind, e.reason]), [['vamp', 'cancelled']], `${order}: only the ready pass at the release`);
      const nexts = r.engine.committed('next');
      assert.deepEqual(nexts.map((e) => [e.cutX, e.landX]), [[12, 28]], `${order}: the Next fires after the release`);
      close(r.xAt(nexts[0].tBar + 0.5), 28.5, 1e-6, `${order}: in the outro`);
      const lastPass = r.engine.committed('vamp').at(-1);
      assert.ok(nexts[0].tBar > lastPass.tBar + 3.9, `${order}: the last pass finished and bars 3–5 played before the cut`);
      assert.ok(!r.said.some((m) => /cancelled|replaced/.test(m)), `${order}: ${r.said.join(' | ')}`);
    }
  });

  test('a cue pressed after a forward jump is committed but before it is heard plans from the landing', async () => {
    // Next (cut 4 → chorus 6) commits near t = 1.3; Again pressed at t = 1.5 (heard x 7.3, verse 1) repeats the
    // chorus the band is about to land in: cut 10 → land 6, requested beyond the committed jump.
    const r = rig({ x0: 6 });
    let res;
    await r.run(1.6, [{ t: 0.5, fn: () => r.cue('next') }, { t: 1.5, fn: async () => { res = await r.cue('again'); } }]);
    assert.equal(r.engine.committed('next').length, 1, 'the next is committed before the press');
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.deepEqual([res.plan.cutBar, res.plan.landBar, res.plan.late], [10, 6, 0]);
    assert.equal(r.router.status, 'Next: Chorus, lands at bar 5 · Again: Chorus, lands at bar 11', 'the committed next stays shown until it passes');
    await r.run(12);
    assert.deepEqual(r.engine.committed().map((e) => [e.kind, e.cutX, e.landX]), [['next', 8, 12], ['again', 20, 12]]);
    assert.deepEqual(r.engine.cancelled(), []);
  });

  test('a cue that another owner\'s committed jump skips is announced as replaced by that jump', async () => {
    // Again (cut 6 → land 2) is queued; an improvised jump 4 → 7 (not the router's) commits first and skips bar
    // line 6, so the planner cancels the again `superseded`.
    const r = rig({ x0: 6 });
    await r.run(1, [{ t: 0.5, fn: () => r.cue('again') }, { t: 0.6, fn: () => r.engine.requestEdge({ kind: 'improv', cutBar: 4, landBar: 7, quality: 1 }) }]);
    await r.run(3);
    assert.deepEqual(r.engine.committed().map((e) => e.kind), ['improv']);
    assert.deepEqual(r.engine.cancelled().map((e) => [e.kind, e.reason]), [['again', 'superseded']]);
    assert.ok(r.said.includes('Again was replaced by an improvised jump.'), r.said.join(' | '));
    assert.equal(r.router.status, 'Again was replaced by an improvised jump.');
    assert.deepEqual(r.router.snapshot().pending, []);
    assert.deepEqual(r.busEvents.filter((e) => e.type === EV.CUE_REJECTED).map((e) => [e.cue, e.reason]), [['again', 'superseded']]);
  });

  test('without sections the messages name the start, the last 2 bars or a bar', async () => {
    const bare = { ...analysis, sections: [] };
    const o = rig({ x0: 6, a: bare });
    let res;
    await o.run(1, [{ t: 0.5, fn: async () => { res = await o.cue('out'); } }]);
    assert.deepEqual([res.plan.cutBar, res.plan.landBar], [4, 14]);
    assert.ok(o.said.includes('Out: the last 2 bars at bar 5'), o.said.join(' | '));
    assert.equal(o.router.status, 'Out: the last 2 bars, lands at bar 5');
    const a = rig({ x0: 6, a: bare });
    await a.run(1, [{ t: 0.5, fn: async () => { res = await a.cue('again'); } }]);
    assert.deepEqual([res.plan.cutBar, res.plan.landBar], [16, 0]);
    assert.ok(a.said.includes('Again: the start at bar 17'), a.said.join(' | '));
    const n = rig({ x0: 6, a: bare });
    await n.run(1, [{ t: 0.5, fn: async () => { res = await n.cue('next'); } }]);
    assert.deepEqual([res.ok, res.message], [false, 'Nothing to skip to: the song has no sections']);
    const p = rig({ x0: 6, a: bare });
    await p.run(1, [{ t: 0.5, fn: async () => { res = await p.cue('previous'); } }]);
    assert.equal(p.router.status, 'Previous: the start, lands at bar 5');
    // A late out lands one bar into the last 2 bars.
    const l = rig({ x0: 6, a: bare });
    await l.run(2, [{ t: 1.9, fn: async () => { res = await l.cue('out'); } }]);
    assert.deepEqual([res.plan.cutBar, res.plan.landBar], [5, 15]);
    assert.equal(l.router.status, 'Out: bar 16, lands at bar 6');
  });

  test('a queued edge that misses its bar line (a stalled main thread) is re-queued with the late landing', async () => {
    const r = rig({ x0: 6 });
    let res;
    await r.run(0.6, [{ t: 0.5, fn: async () => { res = await r.cue('next'); } }]);
    assert.deepEqual([res.plan.cutBar, res.plan.landBar], [4, 6]);
    r.engine.now = 1.975;                                 // no ticks for 1.4 s: the clip entry (t ≈ 1.95) is missed
    await r.run(6);
    assert.deepEqual(r.engine.cancelled('next').map((e) => e.reason), ['too-late']);
    assert.deepEqual(r.engine.committed('next').map((e) => [e.cutX, e.landX]), [[10, 14]], 'one bar later, one bar into the chorus');
    assert.ok(r.said.includes('Next moved: Chorus, bar 2 at bar 6'), r.said.join(' | '));
  });

  test('a cue pressed after a jump is committed but before it is heard applies after its landing', async () => {
    // again (cut 6 → land 2) commits near x = 11.17; Next pressed at x = 11.3 is heard in verse 1's last bar,
    // but the band is about to go back to bar 2: Next leaves the verse from there (not "Already going to Chorus").
    const r = rig({ x0: 10 });
    let res;
    await r.run(1.6, [{ t: 0.3, fn: () => r.cue('again') }, { t: 1.5, fn: async () => { res = await r.cue('next'); } }]);
    assert.equal(r.engine.committed('again').length, 1, 'the again is committed before the press');
    close(r.xAt(1.5), 11.3, 1e-9);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.deepEqual([res.plan.cutBar, res.plan.landBar, res.plan.late], [3, 6, 0]);
    await r.run(6);
    assert.deepEqual(r.engine.committed().map((e) => [e.kind, e.cutX, e.landX]), [['again', 12, 4], ['next', 6, 12]]);
  });

  test('start-stop, count-in and tap-tempo are ignored; nothing happens while stopped or without a song', async () => {
    const r = rig({ x0: 6 });
    await r.run(0.5);
    for (const cue of ['start-stop', 'count-in', 'tap-tempo']) {
      const res = await r.cue(cue);
      assert.equal(res.ignored, true, cue);
    }
    assert.equal(r.engine.requests.length, 0);
    assert.deepEqual(r.said, []);
    assert.equal(r.engine.state, 'playing');
    assert.equal((await r.router.handle({ cue: 'next', phase: 'hold-end', time: 0 })).ignored, true);
    r.engine.pause();
    const res = await r.cue('next');
    assert.deepEqual([res.ok, res.reason, res.message], [false, 'stopped', 'Cues work while the song plays.']);
    // Without a song nothing happens and nothing is announced (as the transport commands); the bus still hears it.
    const said = [];
    const bus = new EventTarget();
    const rejected = [];
    bus.addEventListener(EV.CUE_REJECTED, (e) => rejected.push(e.detail));
    const none = new CueRouter({ session: { engine: null, grid: null, analysis: null, loaded: false }, announce: (m) => said.push(m), bus });
    assert.equal((await none.handle({ cue: 'again', phase: 'tap', time: 0 })).reason, 'no-song');
    assert.deepEqual([none.status, said, rejected.map((d) => d.reason)], ['', [], ['no-song']]);
    // A song whose bars are not known: the session has no analysis, and a pedal says why nothing happens.
    const bare = new CueRouter({ session: { engine: r.engine, grid: r.session.grid, analysis: null, loaded: true, noBars: true }, announce: (m) => said.push(m), bus });
    for (const cue of ['next', 'vamp', 'out']) assert.equal((await bare.handle({ cue, phase: 'tap', time: 0 })).reason, 'no-bars', cue);
    assert.deepEqual([bare.status, said], ['The bars of this song are not known.', Array(3).fill('The bars of this song are not known.')]);
    // Messages leave #cue-status after NOTE_MS (fake timers).
    const timers = { q: [], setTimeout(fn, ms) { this.q.push({ fn, ms }); return this.q.length; }, clearTimeout(id) { if (this.q[id - 1]) this.q[id - 1].fn = null; } };
    const stopped = new CueRouter({ session: r.session, timers });
    assert.equal((await stopped.handle({ cue: 'out', phase: 'tap', time: 0 })).reason, 'stopped');
    assert.equal(stopped.status, 'Cues work while the song plays.');
    assert.deepEqual(timers.q.map((t) => t.ms), [NOTE_MS]);
    timers.q[0].fn();
    assert.equal(stopped.status, '');
  });

  test('pause clears queued cues and the vamp; the store snapshot carries atBar and the target section', async () => {
    const r = rig({ x0: 14 });
    await r.run(1, [{ t: 0.5, fn: () => r.cue('vamp') }]);
    assert.equal(r.router.snapshot().vamping, true);
    assert.deepEqual(r.router.snapshot().pending.map((p) => [p.cue, p.atBar, p.section]), [['vamp', 8, 2]]);
    r.engine.pause();
    await r.run(1.5);
    assert.deepEqual(r.router.snapshot(), { pending: [], vamping: false, status: '' });
    assert.ok(r.snaps.some((s) => s.pending.some((p) => p.status === 'requested')), 'shown as requested while the request resolves');
    // Paused while a request resolves: the result is dropped, nothing stays pending.
    const q = rig({ x0: 6 });
    await q.run(0.4);
    q.engine.onRequested = () => { q.engine.onRequested = null; q.engine.pause(); };
    const res = await q.cue('next');
    assert.deepEqual([res.ok, res.reason], [false, 'stopped']);
    await q.run(1);
    assert.deepEqual(q.router.snapshot().pending, []);
    assert.deepEqual(q.engine.cancelled('next').map((e) => e.reason), ['stopped']);
  });
});

describe('module purity (§0.2)', () => {
  test('the N2 modules import in Node with browser globals trapped; no console.log', () => {
    const ROOT = fileURLToPath(new URL('../../', import.meta.url));
    const modules = ['js/nav/bar-graph.js', 'js/nav/cue-router.js', 'js/ui/cues-view.js'];
    const trapped = ['window', 'document', 'navigator', 'location', 'localStorage', 'self', 'AudioContext', 'performance',
      'setTimeout', 'addEventListener', 'requestAnimationFrame'];
    const urls = modules.map((m) => new URL(m, `file://${ROOT}`).href);
    const code = `
      for (const name of ${JSON.stringify(trapped)}) {
        Object.defineProperty(globalThis, name, { configurable: true, get() { throw new Error('touched ' + name + ' at import time'); } });
      }
      const out = [];
      for (const u of ${JSON.stringify(urls)}) { const m = await import(u); out.push(Object.keys(m).length); }
      process.stdout.write(JSON.stringify(out));
    `;
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
    assert.equal(res.status, 0, res.stderr);
    assert.ok(JSON.parse(res.stdout).every((n) => n > 0));
    for (const f of modules) assert.doesNotMatch(readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8'), /console\.log\(/, f);
  });
});
