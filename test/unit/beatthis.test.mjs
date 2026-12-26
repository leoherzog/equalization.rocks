// Beat This! front end, chunking and the minimal peak picker ([ANA §2.2–2.4a]).
// Run: node --test test/unit/beatthis.test.mjs

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  logMelSpect, chunkStarts, runBeatThis, minimalPeaks, peakFrames, deduplicatePeaks,
  BT_SR, BT_HOP, BT_CHUNK, BT_BORDER,
} from '../../js/analysis/beatthis.js';

const FIX = new URL('../fixtures/analysis-a/', import.meta.url);

/** @param {string} name */
function f32(name) {
  const b = readFileSync(new URL(name, FIX));
  return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
}

/** @param {string} name */
function logits(name) {
  const inter = f32(name);
  const T = inter.length / 2;
  const beat = new Float32Array(T);
  const down = new Float32Array(T);
  for (let t = 0; t < T; t++) {
    beat[t] = inter[2 * t];
    down[t] = inter[2 * t + 1];
  }
  return { beat, down };
}

describe('chunking [ANA §2.3]', () => {
  test('chunkStarts(3751) = [-6, 1482, 2257] (ANA §2.6)', () => {
    assert.deepEqual(chunkStarts(3751), [-6, 1482, 2257]);
  });

  test('short and boundary lengths follow split_piece (avoid_short_end)', () => {
    assert.deepEqual(chunkStarts(0), []);
    assert.deepEqual(chunkStarts(1), [-6]);
    assert.deepEqual(chunkStarts(1488), [-6]);
    assert.deepEqual(chunkStarts(1489), [-6, -5]);
    assert.deepEqual(chunkStarts(1500), [-6, 6]);
    assert.deepEqual(chunkStarts(2976), [-6, 1482]);
    assert.deepEqual(chunkStarts(2977), [-6, 1482, 1483]);
    for (const T of [1, 100, 1488, 1489, 1500, 3000, 3751, 5701, 30000]) {
      const s = chunkStarts(T);
      // kept regions [s + 6, s + 1494) cover every frame
      const covered = new Uint8Array(T);
      for (const st of s) for (let t = Math.max(0, st + BT_BORDER); t < Math.min(T, st + BT_CHUNK - BT_BORDER); t++) covered[t] = 1;
      assert.ok(covered.every((v) => v === 1), `T=${T}: not every frame is covered`);
    }
  });

  for (const chunk of [BT_CHUNK, 750]) test(`runBeatThis with ${chunk} frames: one window per run, borders dropped, earlier chunks win (keep_first)`, async () => {
    const T = 3751;
    const S = new Float32Array(T * 128);
    for (let t = 0; t < T; t++) S[t * 128] = t + 1; // row 0 value = frame + 1 (0 marks padding)
    const calls = [];
    const ort = { Tensor: class { constructor(type, data, dims) { Object.assign(this, { type, data, dims }); } } };
    const session = {
      inputNames: ['spect'],
      outputNames: ['beat', 'downbeat'],
      async run(feeds) {
        const x = feeds.spect;
        assert.equal(x.type, 'float32');
        assert.equal(x.dims.length, 3);
        assert.equal(x.dims[0], 1);
        assert.equal(x.dims[2], 128);
        const len = x.dims[1];
        assert.ok(len <= chunk, `window of ${len} frames`);
        // the first real row tells which chunk this is
        let first = -1;
        for (let i = 0; i < len && first < 0; i++) if (x.data[i * 128] > 0) first = x.data[i * 128] - 1 - i;
        calls.push({ len, first });
        const beat = new Float32Array(len);
        const down = new Float32Array(len);
        for (let i = 0; i < len; i++) {
          const v = x.data[i * 128];
          beat[i] = v > 0 ? v - 1 + 100000 * calls.length : -5; // frame index + chunk tag
          down[i] = -beat[i];
        }
        return { beat: { data: beat }, downbeat: { data: down } };
      },
    };
    const progress = [];
    const waited = [];
    const { beatL, downL } = await runBeatThis(session, S, T, ort, {
      chunk: chunk === BT_CHUNK ? undefined : chunk, onProgress: (d, n) => progress.push([d, n]), waitIfPaused: async () => { waited.push(calls.length); },
    });
    const starts = chunkStarts(T, chunk);
    assert.equal(calls.length, starts.length);
    assert.deepEqual(waited, starts.map((_, i) => i), 'a pause holds before every window');
    assert.deepEqual(progress, starts.map((_, i) => [i + 1, starts.length]));
    for (let t = 0; t < T; t++) {
      // expected: the first chunk (in order) whose kept region contains t
      const k = starts.findIndex((s) => t >= s + BT_BORDER && t < s + chunk - BT_BORDER);
      assert.equal(beatL[t], t + 100000 * (k + 1), `frame ${t}`);
      assert.equal(downL[t], -beatL[t]);
    }
  });
});

describe('front end [ANA §2.2]', () => {
  test('matches the Python reference (frontend.py) on the seeded fixture within 1e-4', () => {
    const x = f32('frontend-x.f32');
    const Sref = f32('frontend-S.f32');
    const { S, T } = logMelSpect(x);
    assert.equal(T, 1 + Math.floor(x.length / BT_HOP));
    assert.equal(S.length, Sref.length);
    let mx = 0;
    for (let i = 0; i < S.length; i++) mx = Math.max(mx, Math.abs(S[i] - Sref[i]));
    console.debug(`front end max |ΔS| = ${mx}`);
    assert.ok(mx <= 1e-4, `max |ΔS| ${mx} > 1e-4`);
  });

  test('a 1 kHz sine lands in the expected slaney mel band', () => {
    const n = BT_SR;
    const x = new Float32Array(n);
    for (let i = 0; i < n; i++) x[i] = 0.5 * Math.sin((2 * Math.PI * 1000 * i) / BT_SR);
    const { S, T } = logMelSpect(x);
    // Expected band from the slaney scale itself: band m spans mel points m … m + 2 of
    // linspace(mel(30), mel(11000), 130); its centre is point m + 1.
    const hz2mel = (f) => (f < 1000 ? f / (200 / 3) : 15 + Math.log(f / 1000) / (Math.log(6.4) / 27));
    const m0 = hz2mel(30);
    const m1 = hz2mel(11000);
    const target = hz2mel(1000);
    let expected = 0;
    for (let m = 0; m < 128; m++) {
      const c = m0 + ((m1 - m0) * (m + 1)) / 129;
      const ce = m0 + ((m1 - m0) * (expected + 1)) / 129;
      if (Math.abs(c - target) < Math.abs(ce - target)) expected = m;
    }
    for (const t of [10, Math.floor(T / 2), T - 10]) {
      let best = 0;
      for (let m = 1; m < 128; m++) if (S[t * 128 + m] > S[t * 128 + best]) best = m;
      assert.ok(Math.abs(best - expected) <= 1, `frame ${t}: peak band ${best}, expected ${expected} ± 1`);
    }
    // silence → log1p(0) = 0
    const z = logMelSpect(new Float32Array(2000));
    assert.ok(z.S.every((v) => v === 0));
    assert.equal(z.T, 1 + Math.floor(2000 / BT_HOP));
  });

  test('short inputs reflect safely', () => {
    for (const n of [1, 2, 3, 100, 511, 512, 513]) {
      const x = Float32Array.from({ length: n }, (_, i) => Math.sin(i));
      const { S, T } = logMelSpect(x);
      assert.equal(T, 1 + Math.floor(n / BT_HOP));
      assert.ok(S.every(Number.isFinite), `n=${n}`);
    }
  });
});

describe('minimal peaks [ANA §2.4a]', () => {
  test('peaks are maxima within ±3 frames and > 0; adjacent peaks merge to their running mean', () => {
    const l = new Float32Array(60).fill(-3);
    l[5] = 2; // isolated peak
    l[12] = 1; l[14] = 1.5; // 12 is not a max within ±3 (14 is larger)
    l[20] = 0.5; l[21] = 0.5; // plateau: both are maxima → mean 20.5
    l[30] = -0.1; // negative: never a beat
    l[40] = 3; l[41] = 3; l[42] = 3; // run of three: running mean 40 → 40.5 → (42 − 40.5 = 1.5 > 1) stays apart
    assert.deepEqual(peakFrames(l), [5, 14, 20, 21, 40, 41, 42]);
    assert.deepEqual(deduplicatePeaks([20, 21]), [20.5]);
    assert.deepEqual(deduplicatePeaks([40, 41, 42]), [40.5, 42]);
    assert.deepEqual(deduplicatePeaks([]), []);
    const d = new Float32Array(60).fill(-3);
    d[6] = 1; // snaps to the beat at 5/50 s
    d[22] = 2; // snaps to 20.5/50 s
    d[23] = -1;
    d[24] = 1.5; // within ±3 of 22 but smaller: not a peak
    const r = minimalPeaks(l, d);
    assert.deepEqual(Array.from(r.beats), [5 / 50, 14 / 50, 20.5 / 50, 40.5 / 50, 42 / 50]);
    assert.deepEqual(Array.from(r.downbeats), [5 / 50, 20.5 / 50]);
  });

  test('matches Beat This! postp_minimal on the golden logits', () => {
    const g = JSON.parse(readFileSync(new URL('dbn-golden.json', FIX), 'utf8'));
    for (const c of g.cases) {
      const { beat, down } = logits(c.logits);
      const r = minimalPeaks(beat, down);
      assert.equal(r.beats.length, c.minimal.beats.length, `${c.name}: beats`);
      assert.equal(r.downbeats.length, c.minimal.downbeats.length, `${c.name}: downbeats`);
      c.minimal.beats.forEach((v, i) => assert.ok(Math.abs(r.beats[i] - v) < 1e-6, `${c.name} beat ${i}`));
      c.minimal.downbeats.forEach((v, i) => assert.ok(Math.abs(r.downbeats[i] - v) < 1e-6, `${c.name} downbeat ${i}`));
    }
  });

  test('no peaks without positive logits', () => {
    const r = minimalPeaks(new Float32Array(100).fill(-2), new Float32Array(100).fill(-2));
    assert.equal(r.beats.length, 0);
    assert.equal(r.downbeats.length, 0);
  });
});

test('module is pure: imports without DOM or Web Audio globals', async () => {
  const { spawnSync } = await import('node:child_process');
  const code = `
    for (const k of ['window', 'document', 'navigator', 'AudioContext', 'OfflineAudioContext', 'localStorage', 'Worker']) {
      Object.defineProperty(globalThis, k, { get() { throw new Error('touched ' + k); }, configurable: true });
    }
    for (const m of ['beatthis', 'dbn', 'grid-build', 'linkseg', 'structure', 'foote', 'stage-a']) await import(new URL('../../js/analysis/' + m + '.js', ${JSON.stringify(import.meta.url)}));
    console.debug('ok');`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
});
