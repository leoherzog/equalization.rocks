// Unit tests for js/engine/timemap.js (ARCHITECTURE.md §7.1, §7.3).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { TimeMap, clipX, HISTORY_S } from '../../js/engine/timemap.js';

const close = (a, b, tol = 1e-9, msg = '') => assert.ok(Math.abs(a - b) <= tol, `${msg} expected ${b}, got ${a}`);

/** @param {Partial<import('../../js/contracts/types.js').TimeSegment>} s */
const seg = (s) => ({ active: true, rate: 1, a0: s.input ?? 0, kind: 'song', runId: 1, ...s });

// A clip for a jump bar 6 (x = 12) → bar 2 (x = 4) with X = 30 ms and P = 0.35 s, placed at
// v = 32.5 (a 32 s song plus the 0.5 s guard chunk).
const CLIP = { id: 'c1', cutX: 12, landX: 4, xfadeS: 0.03, vStart: 32.5, vXfStart: 32.85, vXfEnd: 32.88, vEnd: 33.23 };
const J = 0.17;

/** A run: play from x = 0 at t = 0.2 at rate 1, enter the clip when x reaches 12 − X − J, leave at tOut. */
function jumpMap(rate = 1) {
  const tm = new TimeMap();
  tm.registerClip(CLIP);
  const tStart = 0.2;
  const tIn = tStart + (CLIP.cutX - CLIP.xfadeS - J) / rate;
  const tOut = tIn + (CLIP.xfadeS + 2 * J) / rate;
  const aIn = CLIP.cutX - CLIP.xfadeS - J;
  tm.put(seg({ output: 0, input: 0, active: false, a0: 0, kind: 'silent' }));
  tm.put(seg({ output: tStart, input: 0, rate, a0: 0 }));
  tm.put(seg({ output: tIn, input: CLIP.vXfStart - J, rate, a0: aIn, kind: 'clip', clipId: 'c1' }));
  tm.put(seg({ output: tOut, input: CLIP.landX + J, rate, a0: aIn + CLIP.xfadeS + 2 * J }));
  return { tm, tStart, tIn, tOut, tMid: tIn + (J + CLIP.xfadeS / 2) / rate, tBar: tIn + (CLIP.xfadeS + J) / rate };
}

describe('put: replace-from-output semantics', () => {
  test('a segment replaces every segment at or after its output and keeps earlier ones', () => {
    const tm = new TimeMap();
    tm.put(seg({ output: 0, input: 0 }));
    tm.put(seg({ output: 2, input: 2 }));
    tm.put(seg({ output: 4, input: 4 }));
    const removed = tm.put(seg({ output: 3, input: 3, rate: 1.25 }));
    assert.deepEqual(removed.map((s) => s.output), [4]);
    assert.deepEqual(tm.segments.map((s) => s.output), [0, 2, 3]);
    const removed2 = tm.put(seg({ output: 2, input: 2, rate: 0.8 }));
    assert.deepEqual(removed2.map((s) => s.output), [2, 3]);
    assert.deepEqual(tm.segments.map((s) => [s.output, s.rate]), [[0, 1], [2, 0.8]]);
  });

  test('stored segments are frozen copies', () => {
    const tm = new TimeMap();
    const s = seg({ output: 1, input: 0 });
    tm.put(s);
    s.input = 99;
    assert.equal(tm.last.input, 0);
    assert.ok(Object.isFrozen(tm.last));
  });

  test('bad segments are rejected', () => {
    const tm = new TimeMap();
    assert.throws(() => tm.put(seg({ output: NaN, input: 0 })), TypeError);
    assert.throws(() => tm.put(seg({ output: 0, input: 0, rate: 0 })), RangeError);
    assert.throws(() => tm.put(seg({ output: 0, input: 0, kind: 'clip' })), TypeError);
    assert.throws(() => tm.put(seg({ output: 0, input: 0, kind: 'nope' })), TypeError);
    assert.throws(() => tm.put(seg({ output: 0, input: 0, runId: -1 })), TypeError);
  });

  test('segmentsFrom, segmentsSince and history', () => {
    const tm = new TimeMap();
    for (const o of [0, 1, 2, 3]) tm.put(seg({ output: o, input: o }));
    assert.deepEqual(tm.segmentsFrom(1.5).map((s) => s.output), [2, 3]);
    assert.deepEqual(tm.segmentsSince(1.5).map((s) => s.output), [1, 2, 3]);
    assert.deepEqual(tm.segmentsSince(-1).map((s) => s.output), [0, 1, 2, 3]);
    assert.deepEqual(tm.history(1.5, 2.5).map((s) => s.output), [1, 2]);
    assert.deepEqual(tm.history(3.5, 10).map((s) => s.output), [3]);
  });
});

describe('at()', () => {
  test('active, inactive and before the first segment', () => {
    const tm = new TimeMap();
    assert.deepEqual(tm.at(5), { v: 0, x: 0, a: 0, rate: 0, active: false, seg: null, runId: 0 });
    tm.put(seg({ output: 1, input: 10, rate: 1.25, a0: 10 }));
    tm.put(seg({ output: 3, input: 12.5, active: false, a0: 12.5, kind: 'silent' }));
    const p = tm.at(2);
    close(p.v, 11.25);
    close(p.x, 11.25);
    close(p.a, 11.25);
    assert.equal(p.rate, 1.25);
    assert.equal(p.active, true);
    const q = tm.at(7);
    assert.equal(q.active, false);
    close(q.x, 12.5);
    close(q.a, 12.5);
    assert.equal(tm.at(0.5).seg, null);
  });

  test('clip positions map back to x: outgoing before the crossfade midpoint, incoming after', () => {
    const { tm, tIn, tMid, tBar, tOut } = jumpMap();
    // Entering: x continues the outgoing material exactly (v = vXfStart − J ↔ x = cutX − X − J).
    close(tm.at(tIn).x, 12 - 0.03 - J, 1e-9, 'x at tIn');
    close(tm.at(tIn - 1e-6).x, 12 - 0.03 - J - 1e-6, 1e-9, 'x just before tIn');
    // Just before the midpoint: outgoing cutX − X/2.
    close(tm.at(tMid - 1e-7).x, 12 - 0.015, 1e-6, 'outgoing half');
    // From the midpoint: incoming landX − X/2.
    close(tm.at(tMid).x, 4 - 0.015, 1e-6, 'incoming half');
    close(tm.at(tBar).x, 4, 1e-9, 'landX is emitted at tBar');
    close(tm.at(tOut).x, 4 + J, 1e-9, 'x at tOut');
    close(tm.at(tOut - 1e-6).x, 4 + J - 1e-6, 1e-9, 'x just before tOut');
  });

  test('clipX on its own', () => {
    close(clipX(CLIP, CLIP.vStart), 12 - 0.03 - 0.35);
    close(clipX(CLIP, CLIP.vXfStart + 0.0149), 12 - 0.03 + 0.0149);
    close(clipX(CLIP, CLIP.vXfStart + 0.015), 4 - 0.015);
    close(clipX(CLIP, CLIP.vEnd), 4 + 0.35, 1e-9);
    close(clipX(CLIP, CLIP.vXfStart + 0.015, 'out'), 12 - 0.015);
  });
});

describe('tForA', () => {
  test('monotonic across a rate change and a jump, and the inverse of a(t)', () => {
    const { tm, tStart, tOut } = jumpMap(1.25);
    tm.put(seg({ output: tOut + 1, input: tm.at(tOut + 1).v, rate: 0.8, a0: tm.at(tOut + 1).a }));
    let prev = -Infinity;
    for (let a = 0; a < 20; a += 0.0137) {
      const t = tm.tForA(a);
      assert.ok(t !== null, `tForA(${a}) is null`);
      assert.ok(t > prev, `tForA not increasing at a = ${a}`);
      close(tm.at(t).a, a, 1e-9, `a(tForA(${a}))`);
      prev = t;
    }
    close(tm.tForA(0), tStart);
    assert.equal(tm.tForA(-1), null);
  });

  test('restricted to a run; inactive gaps are skipped', () => {
    const tm = new TimeMap();
    tm.put(seg({ output: 0, input: 5, a0: 5, runId: 1 }));
    tm.put(seg({ output: 2, input: 7, active: false, a0: 7, kind: 'silent', runId: 1 }));
    tm.put(seg({ output: 4, input: 7, a0: 7, runId: 2 }));
    close(tm.tForA(8), 5);
    close(tm.tForA(6, 1), 1);
    assert.equal(tm.tForA(8, 1), null);
  });
});

describe('toXSegments', () => {
  test('across a jump: x steps at the crossfade midpoint, a stays continuous', () => {
    const rate = 1.25;
    const { tm, tIn, tMid, tOut } = jumpMap(rate);
    const xs = tm.toXSegments(0, tOut + 2);
    // silent, song, clip-out, clip-in, song
    assert.equal(xs.length, 5);
    assert.equal(xs[0].active, false);
    assert.equal(xs[0].rate, 0);
    const [, song, out, inc, after] = xs;
    close(out.t0, tIn);
    close(out.t1, tMid, 1e-12);
    close(inc.t0, tMid, 1e-12);
    close(inc.t1, tOut);
    // x continuous into the clip and out of it; one step at the midpoint of size landX − cutX.
    close(song.x0 + (song.t1 - song.t0) * song.rate, out.x0, 1e-9, 'x continuous at tIn');
    const xOutEnd = out.x0 + (out.t1 - out.t0) * out.rate;
    close(xOutEnd, 12 - 0.015, 1e-9, 'outgoing ends at cutX − X/2');
    close(inc.x0, 4 - 0.015, 1e-9, 'incoming starts at landX − X/2');
    close(inc.x0 - xOutEnd, 4 - 12, 1e-9, 'x step');
    close(inc.x0 + (inc.t1 - inc.t0) * inc.rate, after.x0, 1e-9, 'x continuous at tOut');
    // a continuous everywhere.
    for (let i = 1; i < 5; i++) {
      const p = xs[i - 1];
      if (!p.active) continue;
      close(p.a0 + (p.t1 - p.t0) * p.rate, xs[i].a0, 1e-9, `a continuous between pieces ${i - 1} and ${i}`);
    }
    for (const s of xs.slice(1)) assert.equal(s.rate, rate);
  });

  test('clipping to [t0, t1) and run filter', () => {
    const { tm, tIn, tMid } = jumpMap();
    const xs = tm.toXSegments(tIn + 0.01, tMid - 0.01);
    assert.equal(xs.length, 1);
    close(xs[0].t0, tIn + 0.01);
    close(xs[0].x0, 12 - 0.03 - J + 0.01, 1e-9);
    assert.equal(tm.toXSegments(0, 100, { runId: 7 }).length, 0);
    const last = tm.toXSegments(50, Infinity);
    assert.equal(last.length, 1);
    assert.equal(last[0].t1, Infinity);
  });
});

describe('prune', () => {
  test('drops segments that ended before the cut and unreferenced clips', () => {
    const { tm, tOut } = jumpMap();
    const n = tm.length;
    assert.equal(tm.prune(tOut + 1), n - 1);
    assert.equal(tm.length, 1);
    assert.equal(tm.clip('c1'), undefined);
    close(tm.at(tOut + 2).x, 4 + J + 2, 1e-9);
    assert.equal(HISTORY_S, 120);
  });

  test('keeps the clips in `keep` although no segment references them (a ready edge\'s clip)', () => {
    const { tm, tOut } = jumpMap();
    const geo = { cutX: 20, landX: 10, xfadeS: 0.03, vStart: 100, vXfStart: 100.2, vXfEnd: 100.23, vEnd: 101 };
    tm.registerClip({ id: 'ready', ...geo });
    tm.registerClip({ id: 'orphan', ...geo });
    tm.prune(tOut + 1, new Set(['ready']));
    assert.ok(tm.clip('ready'), 'the kept clip survives');
    assert.equal(tm.clip('orphan'), undefined, 'an unreferenced clip outside keep is dropped');
    assert.equal(tm.clip('c1'), undefined);
  });
});

describe('module purity (§0.2)', () => {
  test('engine modules import in Node with every browser global trapped', () => {
    const trapped = ['window', 'document', 'navigator', 'location', 'localStorage', 'AudioContext', 'OfflineAudioContext',
      'AudioWorkletNode', 'AudioBuffer', 'BaseAudioContext', 'GainNode', 'AnalyserNode', 'Worker', 'performance', 'fetch'];
    const mods = ['timemap', 'splicer', 'planner', 'engine', 'stretch-bank', 'mixer', 'click', 'scheduler', 'heard-clock']
      .map((m) => new URL(`../../js/engine/${m}.js`, import.meta.url).href)
      .concat(new URL('../../js/audio/context.js', import.meta.url).href, new URL('../../js/play/restore.js', import.meta.url).href);
    const src = `
      for (const g of ${JSON.stringify(trapped)}) {
        Object.defineProperty(globalThis, g, { configurable: true, get() { throw new Error('touched ' + g + ' at import'); } });
      }
      for (const m of ${JSON.stringify(mods)}) await import(m);
      process.stdout.write('ok');`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', src], { encoding: 'utf8', cwd: fileURLToPath(new URL('.', import.meta.url)) });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, 'ok');
  });
});
