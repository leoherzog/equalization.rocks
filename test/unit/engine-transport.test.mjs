// The transport of the real PlaybackEngine (js/engine/engine.js) while a start is still waiting: overlapping play()
// calls, and a pause, stop or unload that comes before the start. The Web Audio nodes and the stretcher bank are
// stand-ins; the planner, time map and clip budget are the app's own.
// Run: node --test test/unit/engine-transport.test.mjs
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';

import { Grid } from '../../js/contracts/grid.js';
import { SAMPLE_RATE } from '../../js/contracts/constants.js';
import { createPcm } from '../../js/contracts/sab-layouts.js';

const param = () => ({ value: 0, setValueAtTime() {}, linearRampToValueAtTime() {}, cancelScheduledValues() {}, cancelAndHoldAtTime() {} });
class StandInNode {
  constructor() { this.gain = param(); }
  connect(/** @type {any} */ to) { return to; }
  disconnect() {}
  start() {}
  stop() {}
}
Object.assign(globalThis, { GainNode: StandInNode, AnalyserNode: StandInNode, AudioBufferSourceNode: StandInNode });

/** The bank: reset() waits for `gate` when a test sets one. */
class StandInBank {
  static async create() { return new StandInBank(); }
  latencyS = 0.05;
  resets = 0;
  /** @type {Promise<void>|null} */ gate = null;
  async ensureNodes() {}
  async loadSong() { return {}; }
  async unload() {}
  async appendClip() {}
  async reset() { this.resets += 1; await this.gate; }
  schedule() {}
}
/** @type {any} */ (globalThis).__TEST_BANK__ = StandInBank;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === './stretch-bank.js') {
      return { url: `data:text/javascript,${encodeURIComponent('export const StretchBank = globalThis.__TEST_BANK__;')}`, shortCircuit: true };
    }
    return next(specifier, context);
  },
});
const { PlaybackEngine } = await import('../../js/engine/engine.js');

const analysis = JSON.parse(readFileSync(new URL('../fixtures/analysis-basic.json', import.meta.url), 'utf8'));

/** An engine with a loaded song on a virtual clock, whose clip budget one seek short of being spent. */
async function rig() {
  let t = 1;
  const ctx = /** @type {any} */ ({
    sampleRate: SAMPLE_RATE, currentTime: 0, destination: new StandInNode(), createGain: () => new StandInNode(),
    createBuffer: (/** @type {number} */ _c, /** @type {number} */ n) => ({ getChannelData: () => new Float32Array(n) }),
  });
  const engine = await PlaybackEngine.create(ctx, { stems: ['drums'], instrumentStem: null, autoTick: false, now: () => t });
  const pcm = { drums: createPcm(Math.round(analysis.durationS * SAMPLE_RATE), 1) };
  await engine.load({ pcm, grid: new Grid(analysis), analysis, durationS: analysis.durationS });
  const bank = /** @type {any} */ (engine.bank);
  return {
    engine, bank,
    advance(/** @type {number} */ s) { t += s; engine.tick(t); },
    /** Make the next bank reset wait; the result lets it go. */
    hold() {
      /** @type {() => void} */ let go = () => {};
      bank.gate = new Promise((r) => { go = () => r(undefined); });
      return go;
    },
    /** Play, then seek until one more seek needs the budget restart. */
    async spendSeeks() {
      await engine.play({ countIn: false });
      for (let i = 0; engine.clipBudget.seekClips < engine.clipBudget.maxSeekClips; i++) {
        assert.ok(i < 500, 'the seek budget is never spent');
        this.advance(0.1);
        await engine.seek(2 + (i % 5), { quantize: 'none' });
      }
      this.advance(0.1);
    },
  };
}
const macrotask = () => new Promise((r) => { setTimeout(r, 0); });

describe('PlaybackEngine: a start that is still waiting', () => {
  test('two overlapping play() calls start one run', async () => {
    const { engine } = await rig();
    const [a, b] = await Promise.all([engine.play({ countIn: false }), engine.play({ countIn: false })]);
    assert.ok(a && a.runId >= 0);
    assert.equal(b, null);
    assert.equal(engine.state, 'playing');
    assert.equal(engine.starting, false);
  });

  for (const how of /** @type {const} */ (['pause', 'stop'])) {
    test(`${how}() before the start cancels it; the next play() starts`, async () => {
      const { engine } = await rig();
      await engine.seek(5, { quantize: 'none' });
      const x = /** @type {any} */ (engine.planner).resumeX;
      const starting = engine.play({ countIn: false });
      assert.equal(engine.starting, true);
      engine[how]();
      assert.equal(engine.starting, false);
      assert.equal(await starting, null);
      assert.equal(engine.state, 'stopped');
      assert.equal(/** @type {any} */ (engine.planner).resumeX, how === 'pause' ? x : 0, 'the position');
      assert.ok(await engine.play({ countIn: false }));
    });
  }

  test('an unload before the start cancels it', async () => {
    const { engine } = await rig();
    const unloading = engine.unload();
    const starting = engine.play({ countIn: false });
    await unloading;
    assert.equal(await starting, null);
    assert.equal(engine.state, 'stopped');
  });
});

describe('PlaybackEngine: the restart of a seek past the clip budget', () => {
  test('restarts at the new position; a play() meanwhile neither fails nor starts a second run', async () => {
    const r = await rig();
    await r.spendSeeks();
    const go = r.hold();
    const seeking = r.engine.seek(12, { quantize: 'none' });
    await macrotask();
    assert.equal(r.bank.resets, 1);
    assert.equal(r.engine.starting, true);
    const playing = r.engine.play({ countIn: false });
    go();
    const [seek] = await Promise.all([seeking, playing]);
    assert.equal(/** @type {any} */ (seek).restarted, true);
    assert.equal(r.engine.state, 'playing');
    assert.equal(/** @type {any} */ (r.engine.planner).run.x0, 12);
  });

  for (const [how, x] of /** @type {const} */ ([['pause', 12], ['stop', 0]])) {
    test(`${how}() during it keeps the song silent at ${x} s`, async () => {
      const r = await rig();
      await r.spendSeeks();
      const go = r.hold();
      const seeking = r.engine.seek(12, { quantize: 'none' });
      await macrotask();
      r.engine[how]();
      go();
      await seeking;
      assert.equal(r.engine.state, how === 'pause' ? 'paused' : 'stopped');
      assert.equal(/** @type {any} */ (r.engine.planner).resumeX, x);
    });
  }
});
