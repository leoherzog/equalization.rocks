// Unit tests for js/nav/improviser.js (ARCHITECTURE.md §9.4).
//
// The improviser runs against a "fake engine" around the real Planner and TimeMap (pure modules): every 25 ms
// tick goes through `planner.tick`, the planner's `bar-ahead` events drive `Improviser.onBar`, its requests go
// through `planner.requestEdge`, and the commits, passes and cancels come back through `onEdge`, as in
// `install()`. A synthetic follower posts a FollowerUpdate every 20 ms whose state is a function of the time and
// of the song position heard then (round trip 0). Bars are 2 s (4/4, 120 BPM). With latencyS 0.15 an edge needs
// about 0.43–0.46 s of lead; `bar-ahead` fires 0.575–0.6 s ahead.
//
// Songs (bar lines are 0-based):
// - SOLO: intro 0–4 (the reference is tacet there), verse 4–8, solo 8–16 (`inst`, 8 bars), verse 16–20,
//   outro 20–22. Jump graph: 16 → 8 q 0.4 (againQ of the solo), 16 → 12 q 0.6 (vampQ[4]), 2-bar vamps q 0.8.
// - basic-inst: test/fixtures/analysis-basic.json with the chorus (6–10, 4 bars) relabelled `inst`.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { IMPROV, Improviser, R1_POLICY, r1Landings, sectionStats } from '../../js/nav/improviser.js';
import { IntensityFollower, gainsFor } from '../../js/nav/intensity-follow.js';
import { BarGraph } from '../../js/nav/bar-graph.js';
import { Planner } from '../../js/engine/planner.js';
import { TimeMap } from '../../js/engine/timemap.js';
import { ClipAllocator, clipKey } from '../../js/engine/splicer.js';
import { Grid } from '../../js/contracts/grid.js';
import { ENGINE_EV, emit } from '../../js/contracts/events.js';
import { validateAnalysis, validateJumpEdge } from '../../js/contracts/schema.js';

const SR = 44100;
const TICK = 0.025;
const BAR = 2;
const STEMS = ['drums', 'bass', 'other', 'vocals', 'guitar', 'piano'];
const basic = JSON.parse(readFileSync(new URL('../fixtures/analysis-basic.json', import.meta.url), 'utf8'));

/**
 * A valid Analysis at 120 BPM in 4/4 (2 s bars).
 * @param {{ sections: [string, string, number, number][], edges?: {from: number, to: number, q: number}[],
 *           againQ?: (number|null)[], vamp4?: Record<number, number>, vamp2?: boolean, active?: (b: number) => number,
 *           rate?: (b: number) => number, jump?: boolean }} o  sections: [label, name, startBar, endBar]; vamp2 false = no 2-bar vamps
 */
function makeAnalysis({ sections, edges = [], againQ, vamp4 = {}, vamp2 = true, active = () => 1, rate = () => 4, jump = true }) {
  const nBars = sections[sections.length - 1][3];
  const durationS = nBars * BAR;
  const beats = [];
  const beatInBar = [];
  for (let j = 0; j < nBars * 4; j++) { beats.push(j * 0.5); beatInBar.push((j % 4) + 1); }
  const bars = Array.from({ length: nBars }, (_, i) => ({ i, start: i * BAR, end: (i + 1) * BAR, firstBeat: 4 * i, beatCount: 4 }));
  const groups = 'ABCDEFGH';
  const secs = sections.map(([label, name, s, e], i) => ({ i, startBar: s, endBar: e, start: s * BAR, end: e * BAR, label, group: groups[i], name }));
  const nul = () => Array(nBars).fill(null);
  const v2 = Array.from({ length: nBars }, (_, b) => {
    const s = secs.find((x) => b >= x.startBar && b < x.endBar);
    return vamp2 && (b - s.startBar) % 2 === 0 && b + 2 <= s.endBar ? 0.8 : null;
  });
  const v4 = nul();
  for (const [b, q] of Object.entries(vamp4)) v4[Number(b)] = q;
  const a = {
    schema: 1, version: 1, songId: 'test', durationS, inputs: basic.inputs, beats, beatInBar, beatConf: beats.map(() => 1), meter: 4,
    pickupBeats: 0, bars, tempo: { songBpm: 120, localBpm: beats.map(() => 120) }, gridFlags: basic.gridFlags, sections: secs,
    sectionsSource: 'linkseg', stageB: 'done', chords: null, key: null,
    jump: jump ? {
      version: 1, tau: 0.5, edges: edges.map((e) => ({ ...e, d: e.q * 0.5 })),
      vampQ: { 1: nul(), 2: v2, 4: v4 }, againQ: againQ ?? secs.map(() => 1),
      nextQ: Array(nBars).fill(1), outQ: Array(nBars).fill(1),
    } : null,
    intensity: {
      stems: STEMS, barDb: STEMS.map(() => Array(nBars).fill(-20)), drumOnsetsPerBeat: beats.map(() => 1),
      parts: Object.fromEntries(STEMS.map((s) => [s, { onsetRate: Array.from({ length: nBars }, (_, b) => rate(b)), activeFrac: Array.from({ length: nBars }, (_, b) => active(b)) }])),
    },
  };
  const problems = validateAnalysis(a);
  assert.deepEqual(problems, [], 'makeAnalysis builds a valid Analysis');
  return a;
}

/** The SOLO song (see the header); `label` relabels the solo section. */
const soloSong = ({ label = 'inst', active, rate } = {}) => makeAnalysis({
  sections: [['intro', 'Intro', 0, 4], ['verse', 'Verse 1', 4, 8], [label, label === 'inst' ? 'Solo' : 'Section 3', 8, 16], ['verse', 'Verse 2', 16, 20], ['outro', 'Outro', 20, 22]],
  edges: [{ from: 16, to: 8, q: 0.4 }],
  againQ: [1, 0.6, 0.4, 0.6, 1],
  vamp4: { 12: 0.6 },
  active: active ?? ((b) => (b < 4 ? 0 : 1)),
  rate: rate ?? ((b) => (b < 4 ? 0 : b >= 8 && b < 16 ? 8 : 4)),
});

const basicInst = () => {
  const a = structuredClone(basic);
  a.sections[2] = { ...a.sections[2], label: 'inst', name: 'Solo' };
  return a;
};

/** PlaybackEngine stand-in around the real planner, with `bar-ahead` events (see the header). */
class FakeEngine extends EventTarget {
  now = 0;
  /** @type {any[]} */ requests = [];
  /** @type {any[]} */ events = [];
  constructor(g, { latencyS = 0.15 } = {}) {
    super();
    this.grid = g;
    this.tm = new TimeMap();
    const alloc = new ClipAllocator({ songFrames: Math.round(g.duration * SR), sampleRate: SR });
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
  #apply(res) {
    for (const e of res.commits) { this.events.push({ type: 'committed', at: this.now, edge: e }); emit(this, ENGINE_EV.EDGE_COMMITTED, { edge: e }); }
    for (const e of res.passed) { this.events.push({ type: 'passed', at: this.now, edge: e }); emit(this, ENGINE_EV.EDGE_PASSED, { edge: e }); }
    for (const e of res.cancelled) { this.events.push({ type: 'cancelled', at: this.now, edge: e }); emit(this, ENGINE_EV.EDGE_CANCELLED, { edge: e }); }
    for (const b of res.barsAhead) { this.events.push({ type: 'bar-ahead', at: this.now, ...b }); emit(this, ENGINE_EV.BAR_AHEAD, b); }
    if (res.transport) emit(this, ENGINE_EV.TRANSPORT, { state: res.transport });
  }
  play(x0) { this.#apply(this.planner.play({ now: this.now, x0 })); }
  pause() { this.#apply(this.planner.pause(this.now)); }
  tick() { this.#apply(this.planner.tick(this.now)); }
  async requestEdge(req) {
    this.requests.push({ ...req, at: this.now });
    const r = this.planner.requestEdge(req, this.now);
    await null;
    return r;
  }
  cancelEdges(pred, reason) {
    const out = this.planner.cancelEdges(pred, reason);
    for (const e of out) { this.events.push({ type: 'cancelled', at: this.now, edge: e }); emit(this, ENGINE_EV.EDGE_CANCELLED, { edge: e }); }
    return out;
  }
  committed(kind) { return this.events.filter((e) => e.type === 'committed' && (!kind || e.edge.kind === kind)).map((e) => e.edge); }
  cancelled(kind) { return this.events.filter((e) => e.type === 'cancelled' && (!kind || e.edge.kind === kind)).map((e) => e.edge); }
}

/** An IntensityFollower stand-in whose I the test sets. */
class StubIntensity {
  intensity = 0.5;
  level = 'mid';
  onLevel() {}
  reset() {}
  resetLevel() {}
  gainsFor() { return {}; }
  targetsForBar() { return { intensity: this.intensity, level: 'mid', gainsDb: {}, changed: false, target: 'mid' }; }
}

/**
 * An Improviser on a fake engine playing analysis `a` from x0, wired as `install()` wires it.
 * @param {{ a: any, x0?: number, settings?: object, player?: (t: number, x: number) => ({state: string, gateOpen: boolean, lostCause?: string}|null),
 *           I?: number|null, followOn?: boolean, cuesPending?: (t: number) => boolean, levels?: (t: number, x: number) => any,
 *           onRequest?: (req: any, r: any) => void, instrumentStem?: string }} o
 *   player: the follower state at capture time t (null = no update); I: a fixed intensity (stub), or null for the real
 *   IntensityFollower; levels: a FollowLevel at 10 Hz (without x), or null; instrumentStem: the player's stem
 */
function rig({ a, x0 = 0, settings = {}, player = () => ({ state: 'TRACK', gateOpen: true, lostCause: null }), I = 0.8, followOn = true,
  cuesPending = () => false, levels = null, onRequest = null, tempo = 1, instrumentStem = 'guitar' }) {
  const g = new Grid(a);
  const engine = new FakeEngine(g);
  engine.planner.setTempo(tempo);
  const stub = new StubIntensity();
  if (I !== null) stub.intensity = I;
  // The test's own object, so a test can switch settings while the rig runs.
  if (!('improvise' in settings)) settings.improvise = true;
  if (!('intensityFollow' in settings)) settings.intensityFollow = false;
  const improviser = new Improviser({
    settings,
    graph: new BarGraph(a, g), stems: STEMS, instrumentStem,
    cancel: (pred, reason) => engine.cancelEdges((e) => e.kind === 'improv' && pred(e), reason),
    createIntensity: I === null ? (o) => new IntensityFollower(o) : () => /** @type {any} */ (stub),
  });
  const pending = [];
  /** @type {any[]} */
  const targets = [];
  /** @type {any[]} */
  const bars = [];
  engine.addEventListener(ENGINE_EV.BAR_AHEAD, (e) => {
    const d = e.detail;
    const c = { bar: d.bar, tBar: d.tBar, x: d.x, now: engine.now, followOn, cuesPending: cuesPending(engine.now), loopOn: false, rtS: 0 };
    bars.push(d.bar);
    const req = improviser.onBar(c);
    if (req) {
      pending.push(engine.requestEdge(req).then((r) => {
        improviser.onRequestResult(req, r);
        onRequest?.(req, r);
      }));
    }
    const t = improviser.intensityTargets(c);
    if (t) targets.push({ bar: d.bar, tBar: d.tBar, ...t });
  });
  for (const [name, type] of [[ENGINE_EV.EDGE_COMMITTED, 'committed'], [ENGINE_EV.EDGE_PASSED, 'passed'], [ENGINE_EV.EDGE_CANCELLED, 'cancelled']]) {
    engine.addEventListener(name, (e) => improviser.onEdge(type, e.detail.edge));
  }
  engine.addEventListener(ENGINE_EV.TRANSPORT, (e) => improviser.onTransport(e.detail.state));
  engine.play(x0);
  let tU = -Infinity;
  let tL = -Infinity;
  let frame = 0;
  const r = {
    engine, improviser, stub, targets, bars,
    /** heard x at context time t */
    xAt: (t) => engine.tm.at(t).x,
    /** run 25 ms ticks up to `until`, posting follower updates (50 Hz) and levels (10 Hz) on the way */
    async run(until, actions = []) {
      const todo = [...actions].sort((p, q) => p.t - q.t);
      for (let k = Math.round(engine.now / TICK); k * TICK <= until + 1e-9; k++) {
        engine.now = Math.round(k * TICK * 1e6) / 1e6;
        while (todo.length && todo[0].t <= engine.now + 1e-9) await todo.shift().fn();
        for (let t = Math.max(tU + 0.02, Math.ceil(engine.now / 0.02 - 1) * 0.02); t <= engine.now + 1e-9; t += 0.02) {
          tU = t;
          const seg = engine.tm.at(t);
          const p = seg?.active ? player(t, seg.x) : null;
          if (p) improviser.onUpdate({ frame: frame++, tCap: t, refFrame: 0, refSec: seg.x, arrSec: seg.a, epoch: 0, remapSec: 0, conf: 0.8, kappaMeas: 1, levelDb: -20, runId: 1, lostCause: null, ...p });
        }
        if (levels) {
          for (let t = Math.max(tL + 0.1, Math.ceil(engine.now / 0.1 - 1) * 0.1); t <= engine.now + 1e-9; t += 0.1) {
            tL = t;
            const seg = engine.tm.at(t);
            const l = seg?.active ? levels(t, seg.x) : null;
            if (l) improviser.onLevel({ tCap: t, x: seg.x, rate: 1, ...l });
          }
        }
        engine.tick();
        await Promise.all(pending.splice(0));
        await null;
      }
    },
    /** committed improviser edges as "cut→land" bar pairs */
    improvCommits() { return engine.committed('improv').map((e) => `${Math.round(e.cutX / BAR)}→${Math.round(e.landX / BAR)}`); },
    decisions(rule) { return improviser.log.filter((d) => !rule || d.rule === rule); },
  };
  return r;
}

/** R4 over a log: consecutive automatic decisions never take the same edge (an R2 vamp's passes are one decision). */
function assertR4(log) {
  let last = null;
  let r2 = null;
  for (const d of log) {
    if (d.ok !== true || (d.action !== 'extend' && d.action !== 'vamp')) continue;
    const edge = `${d.cutBar}→${d.landBar}`;
    if (d.action === 'vamp' && r2 === edge) continue; // a further pass of the same vamp
    assert.notEqual(edge, last, `the same automatic edge twice in a row: ${edge}`);
    last = edge;
    r2 = d.action === 'vamp' ? edge : null;
  }
}

/** sectionStats with the song's guitar rates. */
const statsOf = (g, o = {}) => sectionStats(g, { rates: g.analysis.intensity.parts.guitar, ...o });

describe('helpers', () => {
  test('R1 landings: the section start (≤ 8 bars) or its last 4-bar phrase, then the other phrase starts, closest to the end first', () => {
    assert.deepEqual(r1Landings({ startBar: 8, endBar: 16 }), [8, 12], '8 bars: start, then the second phrase');
    assert.deepEqual(r1Landings({ startBar: 6, endBar: 10 }), [6], '4 bars: only the start');
    assert.deepEqual(r1Landings({ startBar: 0, endBar: 12 }), [8, 4, 0], '12 bars: the last phrase, then the last 8 bars, then the whole section');
    assert.deepEqual(r1Landings({ startBar: 8, endBar: 20 }), [16, 12, 8]);
    assert.deepEqual(r1Landings({ startBar: 0, endBar: 16 }), [12, 8, 4, 0]);
    assert.deepEqual(r1Landings({ startBar: 2, endBar: 12 }), [6, 2, 10], '10 bars: the last full phrase from a phrase start; a 2-bar tail last');
  });

  test('section stats: inst always qualifies, unknown never, other labels by activity and top-quartile onset rate', () => {
    const a = soloSong({ label: 'chorus' });
    assert.deepEqual(statsOf(new BarGraph(a)).qualifies, [false, false, true, false, false], 'chorus with activity 1 and the top-quartile rate');
    assert.deepEqual(statsOf(new BarGraph(soloSong())).qualifies, [false, false, true, false, false]);
    assert.deepEqual(statsOf(new BarGraph(soloSong({ label: 'unknown' }))).qualifies, [false, false, false, false, false]);
    const lowRate = soloSong({ label: 'chorus', rate: (b) => (b < 4 ? 0 : 4) });
    assert.equal(statsOf(new BarGraph(lowRate)).qualifies[2], false, 'all rates equal: no section is in a top quartile');
    const quiet = soloSong({ label: 'chorus', active: (b) => (b < 4 ? 0 : b >= 8 && b < 16 ? 0.7 : 1) });
    assert.equal(statsOf(new BarGraph(quiet)).qualifies[2], false, 'mean activity 0.7 < 0.8');
    assert.deepEqual(statsOf(new BarGraph(basicInst())).qualifies, [false, false, true, false, false], 'basic: equal rates, only inst');
    // Top quartile = at least the 75th percentile and above the median of the playing bars' rates.
    // Verse 1 4/s (4 bars), the section 5 then 7 (mean 6), verse 2 9/s, outro 4/s: median 5, q75 7. The section is above
    // the median but below q75 → no; verse 2 (9) → yes (any label but unknown).
    const between = soloSong({ label: 'chorus', rate: (b) => (b < 4 ? 0 : b >= 8 && b < 12 ? 5 : b >= 12 && b < 16 ? 7 : b >= 16 && b < 20 ? 9 : 4) });
    assert.deepEqual(statsOf(new BarGraph(between)).qualifies, [false, false, false, true, false]);
    // Verse 2 at 6/s = the median (4 × 6, 6 × 4, 8 × 8 → median 6, q75 8): not in the top quartile.
    const atMedian = soloSong({ label: 'chorus', rate: (b) => (b < 4 ? 0 : b >= 8 && b < 16 ? 8 : b >= 16 && b < 20 ? 6 : 4) });
    assert.deepEqual(statsOf(new BarGraph(atMedian)).qualifies, [false, false, true, false, false]);
  });
});

describe('R1: extend the solo', () => {
  test('extends an inst section when I ≥ 0.7 in its last bar (TRACK): the section end → its start, q ≤ 1', async () => {
    const q = rig({ a: soloSong(), x0: 20, I: 0.71 });
    await q.run(18);
    assert.deepEqual(q.improvCommits().slice(0, 1), ['16→8']);
    const e = q.engine.committed('improv')[0];
    assert.deepEqual(validateJumpEdge(e), []);
    assert.equal(e.quality, 0.4);
    assert.equal(e.xfadeS, 0.03, 'q 0.4 → the seamless tier');
    assert.deepEqual(e.stemPolicy, {});
    // Heard just after the cut: bar 8 (the solo start) again.
    const x = q.xAt(e.tBar + 0.1);
    assert.ok(Math.abs(x - 16.1) < 1e-6, `x after the cut ${x}`);
    const d = q.decisions('R1').find((r) => r.ok);
    assert.equal(d.text, 'Band: repeating the solo section');
    assert.equal(q.improviser.lastDecision.startsWith('Band: repeating the solo section'), true);
  });

  test('no extension when I < 0.7 (0.69, 0.6999), one at exactly 0.70; none on a section labelled unknown even when its statistics qualify', async () => {
    for (const I of [0.69, 0.6999]) {
      const low = rig({ a: soloSong(), x0: 20, I });
      await low.run(18);
      assert.equal(low.engine.requests.length, 0, `I ${I}`);
      assert.deepEqual(low.improvCommits(), []);
    }
    const at = rig({ a: soloSong(), x0: 20, I: 0.7 });
    await at.run(18);
    assert.deepEqual(at.improvCommits().slice(0, 1), ['16→8'], 'I = 0.70 is enough (≥ 0.7)');
    const unknown = rig({ a: soloSong({ label: 'unknown', rate: (b) => (b < 4 ? 0 : b >= 8 && b < 16 ? 8 : 4) }), x0: 20, I: 0.95 });
    await unknown.run(18);
    assert.equal(unknown.engine.requests.length, 0, 'unknown: never');
    const chorus = rig({ a: soloSong({ label: 'chorus' }), x0: 20, I: 0.95 });
    await chorus.run(18);
    assert.deepEqual(chorus.improvCommits().slice(0, 1), ['16→8'], 'another label with inst-like statistics qualifies');
    assert.equal(chorus.decisions('R1').find((r) => r.ok).text, 'Band: repeating Section 3');
  });

  test('at most twice per occurrence; the second extension takes another landing (R4); then playback goes on', async () => {
    const q = rig({ a: soloSong(), x0: 20, I: 0.9 });
    await q.run(60);
    assert.deepEqual(q.improvCommits(), ['16→8', '16→12'], 'two extensions: the whole solo, then its last 4 bars');
    const [, second] = q.engine.committed('improv');
    // After the second pass the solo ends and verse 2 follows (x reaches bar 16 and beyond).
    const after = q.xAt(second.tBar + 8 + 0.5);
    assert.ok(after > 32 && after < 34, `heard x 8.5 s after the second cut: ${after}`);
    const texts = q.decisions('R1').filter((d) => d.ok).map((d) => d.text);
    assert.deepEqual(texts, ['Band: repeating the solo section', 'Band: repeating the last 4 bars of the solo section']);
    assertR4(q.improviser.log);
  });

  test('LOST counts only with lostCause a; SETTLE and SILENT do not', async () => {
    for (const [state, cause, want] of [['LOST', 'a', 1], ['LOST', 'b', 0], ['LOST', 'c', 0], ['SETTLE', null, 0], ['SILENT', null, 0]]) {
      const q = rig({ a: soloSong(), x0: 20, I: 0.9, player: () => ({ state, gateOpen: state !== 'SILENT', lostCause: cause }) });
      await q.run(14);
      assert.equal(q.decisions('R1').filter((d) => d.ok).length, want, `${state} ${cause}`);
      // (A SILENT player at the solo end makes R2 wait instead: verse 2 expects the instrument.)
      if (state === 'SILENT') assert.deepEqual(q.improvCommits().slice(0, 1), ['16→14']);
    }
  });

  test('the player must be active in the last bar: gate closed there → no extension', async () => {
    // Gate open until bar 15, closed in bar 15 (x 30–32), state stays TRACK (the follower holds TRACK for 0.3 s only,
    // but the improviser looks at the gate).
    const q = rig({ a: soloSong(), x0: 20, I: 0.9, player: (_t, x) => ({ state: 'TRACK', gateOpen: !(x >= 30 && x < 32), lostCause: null }) });
    await q.run(14);
    assert.equal(q.engine.requests.length, 0);
  });

  test('a 12-bar inst section: its last 4 bars, then its last 8 bars (the landing closest to the end that R4 allows); no third', async () => {
    const a = makeAnalysis({
      sections: [['intro', 'Intro', 0, 4], ['verse', 'Verse 1', 4, 8], ['inst', 'Solo', 8, 20], ['verse', 'Verse 2', 20, 24], ['outro', 'Outro', 24, 26]],
      edges: [{ from: 20, to: 12, q: 0.5 }], againQ: [1, 0.6, 0.4, 0.6, 1], vamp4: { 16: 0.6 },
      active: (b) => (b < 4 ? 0 : 1), rate: (b) => (b < 4 ? 0 : b >= 8 && b < 20 ? 8 : 4),
    });
    const q = rig({ a, x0: 28, I: 0.9 });
    await q.run(60);
    assert.deepEqual(q.improvCommits(), ['20→16', '20→12'], 'not 20 → 8, which would repeat all 12 bars');
    assert.deepEqual(q.decisions('R1').filter((d) => d.ok).map((d) => d.text),
      ['Band: repeating the last 4 bars of the solo section', 'Band: repeating the last 8 bars of the solo section']);
    assertR4(q.improviser.log);
  });

  test('a 4-bar inst section: one extension, then R4 has no other landing (never the same edge twice in a row)', async () => {
    const q = rig({ a: basicInst(), x0: 8, I: 0.9 });
    await q.run(30);
    assert.deepEqual(q.improvCommits(), ['10→6']);
    assert.ok(q.xAt(q.engine.committed('improv')[0].tBar + 8.5) > 20, 'the second time the chorus ends, playback goes on to verse 2');
    assertR4(q.improviser.log);
  });

  test('only seams with q ≤ 1: the solo restart forbidden → its last 4 bars; nothing ≤ 1 → no extension; R2 likewise', async () => {
    const SECS = [['intro', 'Intro', 0, 4], ['verse', 'Verse 1', 4, 8], ['inst', 'Solo', 8, 16], ['verse', 'Verse 2', 16, 20], ['outro', 'Outro', 20, 22]];
    const noRestart = makeAnalysis({ sections: SECS, againQ: [1, 0.6, null, 0.6, 1], vamp4: { 12: 0.6 }, active: (b) => (b < 4 ? 0 : 1) });
    const q = rig({ a: noRestart, x0: 20, I: 0.9 });
    await q.run(14);
    assert.deepEqual(q.improvCommits(), ['16→12'], 'againQ null (a vocal phrase, say): the last phrase instead');
    assert.equal(q.engine.committed('improv')[0].quality, 0.6);
    const none = makeAnalysis({ sections: SECS, againQ: [1, 0.6, null, 0.6, 1], active: (b) => (b < 4 ? 0 : 1) });
    const n = rig({ a: none, x0: 20, I: 0.9 });
    await n.run(14);
    assert.equal(n.engine.requests.length, 0, '16 → 8 forbidden, 16 → 12 unlisted (q 1.5): no automatic move');
    const noVamp = makeAnalysis({ sections: SECS, vamp2: false, active: (b) => (b < 4 ? 0 : 1) });
    const v = rig({ a: noVamp, x0: 6, I: 0.5, player: (_t, x) => (x >= 11.5 ? { state: 'SILENT', gateOpen: false } : { state: 'TRACK', gateOpen: true }) });
    await v.run(16);
    assert.equal(v.engine.requests.length, 0, 'the 2-bar vamp 8 → 6 is forbidden: R2 does not wait');
  });

  test('slow tempo: the 0.6 s bar-ahead lead serves a 30 ms seam down to rate 0.58; below, the refusal is logged', async () => {
    // Needed lead: L_sched + 0.03 + (X + J)/rate = 0.23 + 0.20/rate (X 0.03, J 0.17); bar-ahead fires 0.575–0.6 s ahead.
    const ok = rig({ a: soloSong(), x0: 26, I: 0.9, tempo: 0.6 });
    await ok.run(14);
    assert.deepEqual(ok.improvCommits().slice(0, 1), ['16→8'], 'rate 0.6');
    const slow = rig({ a: soloSong(), x0: 26, I: 0.9, tempo: 0.55 });
    await slow.run(14);
    assert.deepEqual(slow.improvCommits(), []);
    const refused = slow.decisions('R1').find((d) => d.action === 'refused');
    assert.equal(refused?.reason, 'too-late', JSON.stringify(slow.decisions()));
    assert.equal(slow.improviser.pending.length, 0, 'nothing left pending');
  });

  test('no automatic move without a jump graph', async () => {
    const a = soloSong();
    a.jump = null;
    const q = rig({ a, x0: 20, I: 0.95 });
    await q.run(14);
    assert.equal(q.engine.requests.length, 0);
  });
});

describe('R1 per instrument (D34)', () => {
  test('R1_POLICY: drums off, vocals inst sections only, every other stem by rate too', () => {
    assert.deepEqual(R1_POLICY, { drums: 'off', vocals: 'inst' });
    assert.ok(Object.isFrozen(R1_POLICY));
  });

  test('sectionStats per policy: off → none, inst → only inst, inst+rate (the default) → inst or by rate; the R2 activity is the same', () => {
    const solo = new BarGraph(soloSong());
    const chorus = new BarGraph(soloSong({ label: 'chorus' })); // qualifies by activity and top-quartile rate only
    const unknown = new BarGraph(soloSong({ label: 'unknown' }));
    const none = [false, false, false, false, false];
    const sec3 = [false, false, true, false, false];
    for (const [g, def] of [[solo, sec3], [chorus, sec3], [unknown, none]]) {
      assert.deepEqual(statsOf(g).qualifies, def);
      assert.deepEqual(statsOf(g, { r1: 'inst+rate' }).qualifies, def);
      assert.deepEqual(statsOf(g, { r1: 'off' }).qualifies, none);
      for (const r1 of ['off', 'inst', 'inst+rate']) assert.deepEqual(statsOf(g, { r1 }).activeFrac, statsOf(g).activeFrac, `R2's activity with ${r1}`);
    }
    assert.deepEqual(statsOf(solo, { r1: 'inst' }).qualifies, sec3, 'the inst solo');
    assert.deepEqual(statsOf(chorus, { r1: 'inst' }).qualifies, none, 'a busy chorus is not an inst section');
    assert.deepEqual(statsOf(new BarGraph(basicInst()), { r1: 'inst' }).qualifies, [false, false, true, false, false]);
  });

  test('the improviser takes the policy of its stem: drums never extend; vocals only an inst section; bass and piano by the default', async () => {
    const extends_ = async (a, instrumentStem) => {
      const q = rig({ a, x0: 20, I: 0.71, instrumentStem });
      await q.run(18);
      return q.improvCommits().slice(0, 1);
    };
    // The inst solo: every stem but drums extends it.
    assert.deepEqual(await extends_(soloSong(), 'drums'), [], 'drums: a fill is the cue to move on');
    for (const stem of ['guitar', 'bass', 'piano', 'other', 'vocals']) assert.deepEqual(await extends_(soloSong(), stem), ['16→8'], stem);
    // A busy chorus (not inst): the rate branch, so not for vocals (no repeated lyrics) nor drums.
    for (const stem of ['vocals', 'drums']) assert.deepEqual(await extends_(soloSong({ label: 'chorus' }), stem), [], stem);
    for (const stem of ['guitar', 'bass', 'piano', 'other']) assert.deepEqual(await extends_(soloSong({ label: 'chorus' }), stem), ['16→8'], stem);
  });

  test('R2 is the same for every stem, drums included (R1 off does not switch R2 off)', async () => {
    for (const instrumentStem of ['drums', 'vocals', 'bass']) {
      const q = rig({ a: soloSong(), x0: 6, I: 0.5, instrumentStem, player: (_t, x) => (x >= 11.5 ? { state: 'SILENT', gateOpen: false } : { state: 'TRACK', gateOpen: true }) });
      await q.run(30);
      assert.deepEqual(q.improvCommits(), ['8→6', '8→6', '8→6', '8→6'], instrumentStem);
    }
  });
});

describe('R2: wait for the player', () => {
  // Verse 1 is bars 4–8; its last 2 bars (6, 7 → x 12–16) are where the player drops out; the solo (bar 8) expects the
  // instrument. Silent from x = 11.5 (before bar 6) on.
  const silentFrom = (x0) => (_t, x) => (x >= x0 && x < 16.2 ? { state: 'SILENT', gateOpen: false, lostCause: null } : { state: 'TRACK', gateOpen: true, lostCause: null });

  test('vamps the last 2 bars while the player stays SILENT where the reference is active; at most 4 passes', async () => {
    const q = rig({ a: soloSong(), x0: 6, I: 0.5, player: (_t, x) => (x >= 11.5 ? { state: 'SILENT', gateOpen: false } : { state: 'TRACK', gateOpen: true }) });
    await q.run(30);
    assert.deepEqual(q.improvCommits(), ['8→6', '8→6', '8→6', '8→6'], 'four passes of 8 → 6');
    const e = q.engine.committed('improv')[0];
    assert.equal(e.quality, 0.8);
    assert.equal(e.xfadeS, 0.06, 'q 0.8 → the good tier');
    const last = q.engine.committed('improv')[3];
    const x = q.xAt(last.tBar + 4.5);
    assert.ok(x > 16 && x < 18, `after the last pass playback goes on into the solo: x ${x}`);
    assert.ok(q.decisions('R2').some((d) => d.action === 'give-up' && d.text === 'Band: going on without you'));
    assert.match(q.decisions('R2').find((d) => d.ok && d.action === 'vamp').text, /^Band: waiting for you \(looping bars 7–8\)/);
    assertR4(q.improviser.log);
  });

  test('releases when the gate opens: no further pass, playback continues at the section end', async () => {
    let tBack = Infinity;
    const q = rig({
      a: soloSong(), x0: 6, I: 0.5,
      player: (t, x) => (t >= tBack || x < 11.5 ? { state: 'TRACK', gateOpen: true } : { state: 'SILENT', gateOpen: false }),
    });
    await q.run(12);
    assert.deepEqual(q.improvCommits(), ['8→6'], 'one pass by t = 12');
    const first = q.engine.committed('improv')[0];
    tBack = first.tBar + 1; // the player comes back in during pass 1 (at x ≈ 13)
    await q.run(24);
    assert.deepEqual(q.improvCommits(), ['8→6'], 'no further pass after the gate opened');
    assert.ok(q.decisions('R2').some((d) => d.action === 'release' && d.text === 'Band: going on to Solo'));
    const x = q.xAt(first.tBar + 4.3);
    assert.ok(x > 16 && x < 17, `the loop is left at bar 8 (x 16): ${x}`);
  });

  test('a release while the next pass is still uncommitted cancels that pass', async () => {
    // The planner commits an edge once its clip entry is inside its 0.6 s horizon, i.e. on the tick after a request
    // made at bar-ahead; the player's first active update is delivered right after the request of pass 2.
    const q = rig({
      a: soloSong(), x0: 6, I: 0.5,
      player: (_t, x) => (x < 11.5 ? { state: 'TRACK', gateOpen: true } : { state: 'SILENT', gateOpen: false }),
      onRequest: (_req, r) => {
        if (!r.ok || q.engine.committed('improv').length !== 1) return;
        q.improviser.onUpdate({ frame: 0, tCap: q.engine.now, refFrame: 0, refSec: 13, arrSec: 13, epoch: 0, remapSec: 0, state: 'SETTLE',
          lostCause: null, conf: 0.4, kappaMeas: null, levelDb: -20, gateOpen: true, runId: 1 });
      },
    });
    await q.run(24);
    assert.deepEqual(q.improvCommits(), ['8→6'], 'pass 2 was requested, then cancelled when the player came back');
    assert.equal(q.engine.cancelled('improv').length, 1);
    assert.equal(q.engine.cancelled('improv')[0].reason, 'player-back');
  });

  test('a tacet intro → verse entry gives no R2 decision (the reference is inactive there)', async () => {
    // The player is silent through the 4-bar intro, where the reference is tacet; the verse expects the instrument.
    const q = rig({ a: soloSong(), x0: 0, I: 0.5, player: (_t, x) => (x < 8.2 ? { state: 'SILENT', gateOpen: false } : { state: 'TRACK', gateOpen: true }) });
    await q.run(12);
    assert.equal(q.engine.requests.length, 0);
    assert.deepEqual(q.decisions('R2'), []);
    assert.ok(q.bars.includes(4) && q.bars.includes(3) && q.bars.includes(2), 'bar-ahead events for the intro end were seen');
    // Control: the same take with the reference playing in the intro does wait.
    const playing = rig({ a: soloSong({ active: () => 1, rate: () => 4 }), x0: 0, I: 0.5, player: (_t, x) => (x < 8.2 ? { state: 'SILENT', gateOpen: false } : { state: 'TRACK', gateOpen: true }) });
    await playing.run(12);
    assert.deepEqual(playing.improvCommits().slice(0, 1), ['4→2'], 'control: the reference active in bars 2–3 → vamp');
  });

  test('no R2 when the player played in either of the last 2 bars, when follow mode is off, or when the next section does not expect the instrument', async () => {
    const partly = rig({ a: soloSong(), x0: 6, I: 0.5, player: silentFrom(13.0) });
    await partly.run(16);
    assert.equal(partly.engine.requests.length, 0, 'active at the start of bar 6');
    const off = rig({ a: soloSong(), x0: 6, I: 0.5, followOn: false, player: silentFrom(11.5) });
    await off.run(16);
    assert.equal(off.engine.requests.length, 0, 'follow mode off');
    const nextTacet = rig({ a: soloSong({ active: (b) => (b < 4 || b === 8 ? 0 : 1) }), x0: 6, I: 0.5, player: silentFrom(11.5) });
    await nextTacet.run(16);
    assert.equal(nextTacet.engine.requests.length, 0, 'the solo does not expect the instrument in its first bar');
  });
});

describe('explicit cues, R4 and the switch', () => {
  /**
   * An explicit jump (kind `next`) requested at time t: cut at bar line `cut`, land on bar line `land`.
   * @param {any} q @param {number} cut @param {number} land
   */
  const explicit = (q, cut, land) => async () => {
    const r = await q.engine.requestEdge({ kind: 'next', cutBar: cut, landBar: land, quality: 1, xfadeS: 0.03 });
    assert.equal(r.ok, true, JSON.stringify(r));
  };

  test('no decision within 8 bars after an explicit jump lands; 8 bar lines after it, decisions resume', async () => {
    // Jump 5 → 10 lands 6 bar lines before the solo end (16): blocked there.
    const near = rig({ a: soloSong(), x0: 6, I: 0.9 });
    // Run to t = 22: bar line 16's bar-ahead event (the R1 decision point) comes at t ≈ 17.6 s.
    await near.run(22, [{ t: 2.5, fn: explicit(near, 5, 10) }]);
    assert.deepEqual(near.engine.committed('next').length, 1);
    assert.equal(near.engine.requests.filter((r) => r.kind === 'improv').length, 0, 'R1 blocked at bar line 16 (6 lines after the landing)');
    // Jump 5 → 9 lands 7 bar lines before the solo end: still blocked.
    const seven = rig({ a: soloSong(), x0: 6, I: 0.9 });
    await seven.run(22, [{ t: 2.5, fn: explicit(seven, 5, 9) }]);
    assert.deepEqual(seven.engine.committed('next').length, 1);
    assert.equal(seven.engine.requests.filter((r) => r.kind === 'improv').length, 0, 'R1 blocked at bar line 16 (7 lines after the landing)');
    // Jump 5 → 8 lands exactly 8 bar lines before the solo end: allowed.
    const far = rig({ a: soloSong(), x0: 6, I: 0.9 });
    await far.run(22, [{ t: 2.5, fn: explicit(far, 5, 8) }]);
    assert.deepEqual(far.improvCommits().slice(0, 1), ['16→8'], 'R1 at bar line 16, 8 lines after the landing');
  });

  test('a navigation cue press restarts the 8-bar gap: 7 bar lines before the solo end blocks R1, 8 allow it', async () => {
    // From x0 = 6 (bar 3), bar line b is heard at 2b − 6 s and its bar-ahead event comes ≈ 0.6 s earlier.
    // Pressed at t = 12 (after line 9's event): lines 10–16 follow, 7 → blocked. At t = 10 (before line 9's): 8 → allowed.
    const press = (q) => () => q.improviser.onCue('next');
    const seven = rig({ a: soloSong(), x0: 6, I: 0.9 });
    await seven.run(28, [{ t: 12, fn: press(seven) }]);
    assert.equal(seven.engine.requests.filter((r) => r.kind === 'improv').length, 0, '7 bar lines after the press');
    const eight = rig({ a: soloSong(), x0: 6, I: 0.9 });
    await eight.run(28, [{ t: 10, fn: press(eight) }]);
    assert.deepEqual(eight.improvCommits().slice(0, 1), ['16→8'], '8 bar lines after the press');
  });

  test('never while an explicit cue is pending (store.cues has entries)', async () => {
    const q = rig({ a: soloSong(), x0: 20, I: 0.9, cuesPending: () => true });
    await q.run(14);
    assert.equal(q.engine.requests.length, 0);
  });

  test('a navigation cue cancels the improviser’s uncommitted edge and ends an R2 vamp', async () => {
    const q = rig({ a: soloSong(), x0: 20, I: 0.9, onRequest: (_req, r) => { if (r.ok) q.improviser.onCue('next'); } });
    await q.run(14);
    assert.equal(q.engine.requests.filter((r) => r.kind === 'improv').length, 1);
    assert.deepEqual(q.improvCommits(), [], 'the ready extension was cancelled');
    assert.deepEqual(q.engine.cancelled('improv').map((e) => e.reason), ['cue']);
    assert.ok(q.xAt(14) > 32, 'playback went on into verse 2');

    const v = rig({ a: soloSong(), x0: 6, I: 0.5, player: (_t, x) => (x >= 11.5 ? { state: 'SILENT', gateOpen: false } : { state: 'TRACK', gateOpen: true }) });
    await v.run(11);
    assert.equal(v.improviser.waiting, true);
    v.improviser.onCue('again');
    await v.run(20);
    assert.equal(v.improviser.waiting, false);
    assert.ok(v.improvCommits().length <= 2, `at most the pass already committed when the cue came: ${v.improvCommits()}`);
    assert.ok(v.xAt(20) > 16, 'playback left the vamp');
  });

  test('switched off → no decisions at all (R1 and R2 conditions met)', async () => {
    const r1 = rig({ a: soloSong(), x0: 20, I: 0.95, settings: { improvise: false } });
    await r1.run(24);
    const r2 = rig({ a: soloSong(), x0: 6, I: 0.5, settings: { improvise: false }, player: (_t, x) => (x >= 11.5 ? { state: 'SILENT', gateOpen: false } : { state: 'TRACK', gateOpen: true }) });
    await r2.run(24);
    for (const q of [r1, r2]) {
      assert.equal(q.engine.requests.length, 0);
      assert.deepEqual(q.decisions().filter((d) => d.rule === 'R1' || d.rule === 'R2'), []);
    }
    // Switching off during an R2 vamp stops it (install() calls cancelPending on the settings change).
    const settings = { improvise: true, intensityFollow: false };
    const v = rig({ a: soloSong(), x0: 6, I: 0.5, settings, player: (_t, x) => (x >= 11.5 ? { state: 'SILENT', gateOpen: false } : { state: 'TRACK', gateOpen: true }) });
    await v.run(11);
    assert.equal(v.improviser.waiting, true);
    const before = v.improvCommits().length;
    v.improviser.cancelPending('off');
    await v.run(24);
    assert.ok(v.improvCommits().length <= before + 1, 'no new pass after switching off (a committed one may still play)');
    assert.ok(v.xAt(24) > 16);
  });

  test('a pause forgets the run: no decision at the first bar line after resuming', async () => {
    const q = rig({ a: soloSong(), x0: 20, I: 0.9 });
    await q.run(9.8); // just after the bar-ahead event of bar line 15
    assert.equal(q.bars.at(-1), 15);
    q.engine.pause();
    await q.run(10.3);
    // Resume 1 s before the solo end: bar line 16 is the first one after resuming, so nothing is known about the bar
    // before it (the run was forgotten at the pause; line 15 was seen before it).
    const seen = q.bars.length;
    q.engine.play(31);
    await q.run(14);
    assert.deepEqual(q.bars.slice(seen, seen + 1), [16], 'the first bar line after resuming is the solo end');
    assert.equal(q.engine.requests.filter((r) => r.kind === 'improv').length, 0, 'no decision there');
    // Control: without the pause, the same player gets the extension at bar line 16.
    const c = rig({ a: soloSong(), x0: 20, I: 0.9 });
    await c.run(14);
    assert.deepEqual(c.improvCommits().slice(0, 1), ['16→8']);
  });
});

test('a song without its stems: the run is improvised, and its one track keeps its level', async () => {
  const q = rig({ a: soloSong(), x0: 8, I: null, instrumentStem: null, settings: { intensityFollow: true } });
  assert.equal(q.improviser.intensityFollower, null);
  await q.run(30);
  assert.ok(q.bars.length > 10, `${q.bars.length} bars`);
  assert.deepEqual([q.targets, q.improviser.intensity], [[], 0.5]);
});

describe('R1 driven by the real IntensityFollower (§9.5 → §9.4)', () => {
  // SOLO song: reference rate 4/s in the verses, 8/s in the solo (twice the song's median density). The player follows
  // the recording at 2.5× the reference rate (the live picker counts strums 2.5–3.5× as often) at their usual
  // level of −20 dB, from verse 1 on; `boost` and `denser` change bars of the solo. FollowLevels come at 10 Hz with the
  // live rate averaged over the 2 s window, as the follower's picker reports it.
  const refRate = (b) => (b < 4 ? 0 : b >= 8 && b < 16 ? 8 : 4);
  const take = ({ boost = () => 0, denser = () => 1 } = {}) => (_t, x) => {
    const b = Math.floor(x / BAR);
    let r = 0;
    for (let k = 0; k < 20; k++) {
      const bb = Math.floor((x - 2 + 0.1 * k + 0.05) / BAR);
      r += 2.5 * refRate(bb) * (bb >= 4 ? denser(bb) : 1);
    }
    return { levelDb: -20, gateDb: -20 + boost(b), lp: -18, onsetRate: r / 20, gateOpen: x >= 8 };
  };
  const player = (_t, x) => (x >= 8 ? { state: 'TRACK', gateOpen: true, lostCause: null } : { state: 'SILENT', gateOpen: false, lostCause: null });
  /** I and dense at each bar-ahead event. */
  const watch = (q) => {
    const at = {};
    q.engine.addEventListener(ENGINE_EV.BAR_AHEAD, (e) => {
      at[e.detail.bar] ??= { I: q.improviser.intensity, dense: q.improviser.intensityFollower.diag.dense };
    });
    return at;
  };
  const inSolo = (from) => (b) => b >= from && b < 16;

  test('digging in at the solo’s climax (its last 4 bars +4 dB and 1.5× the recording’s density) extends the solo', async () => {
    const q = rig({ a: soloSong(), x0: 8, I: null, player, levels: take({ boost: (b) => (inSolo(12)(b) ? 4 : 0), denser: (b) => (inSolo(12)(b) ? 1.5 : 1) }) });
    const at = watch(q);
    await q.run(28);
    assert.ok(at[16].I >= 0.7, `I at the solo end ${at[16].I}`);
    assert.ok(Math.abs(at[16].dense - 0.75) < 0.02, `dense at the solo end ${at[16].dense}`);
    assert.deepEqual(q.improvCommits().slice(0, 1), ['16→8']);
  });

  test('neither +4 dB alone nor 1.5× density alone is enough; following the recording through the dense solo reads 0.5', async () => {
    const loudOnly = rig({ a: soloSong(), x0: 8, I: null, player, levels: take({ boost: (b) => (inSolo(12)(b) ? 4 : 0) }) });
    const a1 = watch(loudOnly);
    await loudOnly.run(28);
    assert.ok(a1[16].I < 0.7 && a1[16].I > 0.65, `+4 dB at the recording's density: I ${a1[16].I}`);
    assert.equal(loudOnly.engine.requests.length, 0);
    const denseOnly = rig({ a: soloSong(), x0: 8, I: null, player, levels: take({ denser: (b) => (inSolo(12)(b) ? 1.5 : 1) }) });
    const a2 = watch(denseOnly);
    await denseOnly.run(28);
    assert.ok(a2[16].I < 0.65, `1.5× density at the usual level: I ${a2[16].I}`);
    assert.equal(denseOnly.engine.requests.length, 0);
    for (const b of [8, 10, 12, 14, 16]) assert.ok(Math.abs(a1[b].dense - 0.5) < 0.02, `following the recording: dense at line ${b} = ${a1[b].dense}`);
  });

  test('the whole solo +6 dB and 1.5× denser extends it (by its end the 8-bar window has learned the density: dense 0.5)', async () => {
    const q = rig({ a: soloSong(), x0: 8, I: null, player, levels: take({ boost: (b) => (inSolo(8)(b) ? 6 : 0), denser: (b) => (inSolo(8)(b) ? 1.5 : 1) }) });
    const at = watch(q);
    await q.run(28);
    assert.ok(at[10].dense > 0.7, `dense early in the solo ${at[10].dense}`);
    assert.ok(Math.abs(at[16].dense - 0.5) < 0.02, `dense at the solo end ${at[16].dense}`);
    assert.ok(at[16].I >= 0.7, `I ${at[16].I}`);
    assert.deepEqual(q.improvCommits().slice(0, 1), ['16→8']);
  });

  test('a dense solo played as recorded (+2 dB): no extension, and the band keeps the normal mix during and after it', async () => {
    const settings = { improvise: true, intensityFollow: true };
    const q = rig({ a: soloSong(), x0: 8, I: null, player, settings, levels: take({ boost: (b) => (inSolo(8)(b) ? 2 : 0) }) });
    const at = watch(q);
    await q.run(35);
    assert.equal(q.engine.requests.length, 0);
    assert.deepEqual(q.targets, [], `no level change: ${q.targets.map((t) => `${t.bar}:${t.level}`)}`);
    for (const b of [10, 12, 14, 16, 18, 20]) assert.ok(Math.abs(at[b].dense - 0.5) < 0.02, `dense at line ${b} = ${at[b].dense}`);
  });
});

describe('R3: intensity layering', () => {
  test('gain targets change only at bar lines, one level step per bar, back to 0 dB when switched off; never below the floors', async () => {
    const settings = { improvise: false, intensityFollow: true };
    // Usual level −20 dB for the first 8 bars, then −34 dB (soft), then +10 dB above usual.
    const levels = (_t, x) => ({ levelDb: -20, gateDb: x < 16 ? -20 : x < 28 ? -34 : -8, lp: -18, onsetRate: 4, gateOpen: true });
    const q = rig({ a: soloSong(), x0: 0, I: null, settings, levels });
    await q.run(38);
    const seq = q.targets.map((t) => `${t.bar}:${t.level}`);
    assert.ok(q.targets.length >= 3, `level changes ${seq}`);
    // Every change happens at a bar-ahead event and moves one step.
    const order = ['low', 'mid', 'high'];
    let prev = 'mid';
    for (const t of q.targets) {
      assert.equal(Math.abs(order.indexOf(t.level) - order.indexOf(prev)), 1, `one step: ${prev} → ${t.level} (${seq})`);
      prev = t.level;
      for (const [stem, db] of Object.entries(t.gainsDb)) assert.ok(db >= (stem === 'drums' ? -9 : -4), `${stem} ${db} below its floor`);
      assert.equal('guitar' in t.gainsDb, false, 'the instrument stem is never touched');
    }
    const low = q.targets.find((t) => t.level === 'low');
    assert.ok(low && low.bar >= 8 && low.bar <= 10, `low from the soft passage (bar ${low?.bar})`);
    assert.deepEqual(low.gainsDb, { drums: -9, bass: -3, other: -2, vocals: 0, piano: -2 });
    const highIdx = q.targets.findIndex((t) => t.level === 'high');
    assert.ok(highIdx > 0 && q.targets[highIdx - 1].level === 'mid', `low → mid → high (${seq})`);
    assert.deepEqual(q.targets[highIdx].gainsDb, { drums: 1, bass: 1, other: 0, vocals: 0, piano: 0 });
    // Switched off: one return to 0 dB at the next bar line, then nothing.
    settings.intensityFollow = false;
    const n = q.targets.length;
    await q.run(43);
    assert.equal(q.targets.length, n + 1);
    assert.deepEqual(q.targets[n].gainsDb, { drums: 0, bass: 0, other: 0, vocals: 0, piano: 0 });
    assert.equal(q.targets[n].level, 'mid');
  });

  test('the instrument stem is never touched, for every stem: the gains go to the other five', async () => {
    const levels = (_t, x) => ({ levelDb: -20, gateDb: x < 16 ? -20 : x < 28 ? -34 : -8, lp: -18, onsetRate: 4, gateOpen: true });
    for (const stem of STEMS) {
      const q = rig({ a: soloSong(), x0: 0, I: null, settings: { improvise: false, intensityFollow: true }, levels, instrumentStem: stem });
      await q.run(38);
      const seq = q.targets.map((t) => `${t.bar}:${t.level}`);
      assert.ok(q.targets.some((t) => t.level === 'low') && q.targets.some((t) => t.level === 'high'), `${stem}: level changes ${seq}`);
      for (const t of q.targets) {
        assert.equal(stem in t.gainsDb, false, `${stem}: the instrument stem is never touched`);
        assert.deepEqual(Object.keys(t.gainsDb).sort(), STEMS.filter((s) => s !== stem).sort(), `${stem} at bar ${t.bar}`);
        assert.deepEqual(t.gainsDb, gainsFor(t.level, STEMS, stem), `${stem} ${t.level}`);
      }
    }
  });

  test('follow mode not running → the targets stay at 0 dB', async () => {
    const levels = (_t, x) => ({ levelDb: -20, gateDb: x < 12 ? -20 : -40, lp: -18, onsetRate: 4, gateOpen: true });
    const q = rig({ a: soloSong(), x0: 0, I: null, followOn: false, settings: { improvise: false, intensityFollow: true }, levels });
    await q.run(20);
    assert.deepEqual(q.targets, []);
  });
});

describe('module purity (§0.2)', () => {
  test('the N3 modules import in Node with browser globals trapped; no console.log', () => {
    const ROOT = fileURLToPath(new URL('../../', import.meta.url));
    const modules = ['js/nav/improviser.js', 'js/nav/intensity-follow.js'];
    const trapped = ['window', 'document', 'navigator', 'location', 'localStorage', 'self', 'AudioContext', 'performance',
      'setTimeout', 'addEventListener', 'requestAnimationFrame', 'queueMicrotask'];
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
    assert.ok(IMPROV.explicitGapBars === 8 && IMPROV.r2MaxPasses === 4 && IMPROV.r1MaxExtensions === 2 && IMPROV.qMax === 1);
  });
});
