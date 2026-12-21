// Unit tests for the loopback calibration maths and store (ARCHITECTURE.md §10.1, §12 B1, [IN §9]).
// Run: node --test test/unit/latency-math.test.mjs

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  fft, makeSweep, findDelay, median, mad, rms, nextPow2, summarizeRuns, analyzeRun, SWEEP, BETA, MIN_PSR,
} from '../../js/audio/latency-math.js';
import {
  calibrationKey, keyOf, saveCalibration, loadCalibration, loadAllCalibrations, updateCalibration, makeCalibration,
  estimateRoundTripS, MEASURE, partCalibration, partPatch, followConfigureArgs,
} from '../../js/audio/calibrate.js';
import { statusText, bleedPrompt, BLEED_SECONDS, createCalibrationService, mount } from '../../js/bench/calibration-flow.js';
import { LS } from '../../js/contracts/constants.js';
import { OP } from '../../js/contracts/messages.js';
import { EV, on } from '../../js/contracts/events.js';
import { validateCalibration } from '../../js/contracts/schema.js';

/** Deterministic PRNG (mulberry32). @param {number} seed */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Standard normal samples from `rand` (Box–Muller). */
function gauss(rand) {
  const u1 = rand() || 1e-12;
  const u2 = rand();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

/**
 * The [IN §9] sweep evaluated at a continuous time t (s): makeSweep's formula, zero outside the sweep.
 * Sampling it at (j − d)/sr gives the sweep delayed by d frames exactly, d fractional included.
 */
function sweepAt(t, sr, { seconds = SWEEP.seconds, f0 = SWEEP.f0, f1 = SWEEP.f1, fadeMs = SWEEP.fadeMs, gain = SWEEP.gain } = {}) {
  const n = Math.round(seconds * sr);
  const i = t * sr;
  if (i < 0 || i >= n) return 0;
  const k = Math.log(f1 / f0);
  const fade = Math.round((fadeMs * sr) / 1000);
  const phase = ((2 * Math.PI * f0 * seconds) / k) * (Math.exp((t / seconds) * k) - 1);
  let w = 1;
  if (i < fade) w = 0.5 - 0.5 * Math.cos((Math.PI * i) / fade);
  else if (i > n - fade) w = 0.5 - 0.5 * Math.cos((Math.PI * (n - i)) / fade);
  return gain * w * Math.sin(phase);
}

/** A recorded window of `len + maxLag` samples holding the sweep delayed by `d` frames. */
function delayedWindow(d, sr, maxLag, len) {
  const rec = new Float32Array(len + maxLag);
  for (let j = 0; j < rec.length; j++) rec[j] = sweepAt((j - d) / sr, sr);
  return rec;
}

describe('latency-math: FFT and sweep', () => {
  test('fft matches a direct DFT and inverts exactly', () => {
    const n = 64;
    const rand = rng(7);
    const xr = Float64Array.from({ length: n }, () => rand() - 0.5);
    const xi = Float64Array.from({ length: n }, () => rand() - 0.5);
    const re = xr.slice();
    const im = xi.slice();
    fft(re, im);
    let worst = 0;
    for (let k = 0; k < n; k++) {
      let sr = 0;
      let si = 0;
      for (let j = 0; j < n; j++) {
        const a = (-2 * Math.PI * j * k) / n;
        sr += xr[j] * Math.cos(a) - xi[j] * Math.sin(a);
        si += xr[j] * Math.sin(a) + xi[j] * Math.cos(a);
      }
      worst = Math.max(worst, Math.abs(sr - re[k]), Math.abs(si - im[k]));
    }
    assert.ok(worst < 1e-12, `DFT mismatch ${worst}`);
    fft(re, im, true);
    for (let j = 0; j < n; j++) {
      assert.ok(Math.abs(re[j] - xr[j]) < 1e-14 && Math.abs(im[j] - xi[j]) < 1e-14);
    }
    assert.throws(() => fft(new Float64Array(12), new Float64Array(12)), RangeError);
    assert.equal(nextPow2(1), 1);
    assert.equal(nextPow2(66150), 131072);
  });

  test('makeSweep: 0.5 s, −6 dBFS peak, 10 ms fades, 100 Hz → 8 kHz', () => {
    for (const sr of [44100, 48000]) {
      const s = makeSweep(sr);
      assert.equal(s.length, Math.round(0.5 * sr));
      let peak = 0;
      for (const v of s) peak = Math.max(peak, Math.abs(v));
      assert.ok(peak <= 0.5 && peak > 0.499, `peak ${peak}`);
      assert.equal(s[0], 0);
      // inside the 10 ms fade-in the envelope is below the full gain
      const fade = Math.round(0.01 * sr);
      assert.ok(Math.abs(s[Math.round(fade / 4)]) < 0.5 * 0.5);
      // instantaneous frequency from zero crossings: ≈ 100 Hz at the start, ≈ 8 kHz at the end
      const crossings = (from, to) => {
        let c = 0;
        for (let i = from + 1; i < to; i++) if ((s[i - 1] < 0) !== (s[i] < 0)) c++;
        return (c / 2) / ((to - from) / sr);
      };
      const fStart = crossings(fade, fade + Math.round(0.02 * sr));
      const fEnd = crossings(s.length - fade - Math.round(0.004 * sr), s.length - fade);
      assert.ok(fStart > 90 && fStart < 140, `start ${fStart} Hz`);
      assert.ok(fEnd > 7000 && fEnd < 8100, `end ${fEnd} Hz`);
    }
  });
});

describe('latency-math: findDelay reproduces [IN §9] (48 kHz, 0.5 s sweep)', () => {
  const sr = 48000;
  const sweep = makeSweep(sr);
  const maxLag = Math.round(0.5 * sr);
  const guard = Math.round(0.002 * sr);

  test('a clean 1234-frame delay → 1234.001 ± 0.01', () => {
    const rec = new Float32Array(sweep.length + maxLag);
    rec.set(sweep, 1234);
    const r = findDelay(rec, sweep, { maxLag, guard });
    assert.ok(Math.abs(r.lag - 1234.001) <= 0.01, `lag ${r.lag}`);
    assert.equal(r.polarity, 1);
    assert.ok(r.psr >= MIN_PSR, `psr ${r.psr}`);
  });

  test('a clean 1234.5-frame delay → 1234.5 ± 0.01', () => {
    const r = findDelay(delayedWindow(1234.5, sr, maxLag, sweep.length), sweep, { maxLag, guard });
    assert.ok(Math.abs(r.lag - 1234.5) <= 0.01, `lag ${r.lag}`);
    assert.ok(r.psr > 30, `psr ${r.psr}`);
  });

  test('heavy noise (σ = 6.7 × the sweep peak): error ≤ 0.5 frame on seeds 1–20 whenever PSR ≥ 3 (about 1 % of other seeds reach 0.57)', () => {
    const peak = SWEEP.gain;
    const rows = [];
    for (let seed = 1; seed <= 20; seed++) {
      const rand = rng(seed);
      const rec = delayedWindow(1234.5, sr, maxLag, sweep.length);
      for (let j = 0; j < rec.length; j++) rec[j] += 6.7 * peak * gauss(rand);
      const r = findDelay(rec, sweep, { maxLag, guard });
      rows.push({ seed, err: r.lag - 1234.5, psr: r.psr });
    }
    const gated = rows.filter((r) => r.psr >= MIN_PSR);
    assert.ok(gated.length >= 15, `only ${gated.length} of 20 runs pass PSR ≥ 3`);
    const worst = Math.max(...gated.map((r) => Math.abs(r.err)));
    assert.ok(worst <= 0.5, `worst error ${worst} frames at PSR ≥ 3: ${JSON.stringify(rows)}`);
    // The case is really at the threshold: the lowest PSR is close to 3.
    assert.ok(Math.min(...rows.map((r) => r.psr)) < 3.5);
    // The median of 5 such runs (what measureRoundTrip reports) is far better than one run.
    const med = median(gated.slice(0, 5).map((r) => r.err));
    assert.ok(Math.abs(med) <= 0.4, `median error ${med}`);
  });

  test('an inverted path is found at the same lag with polarity −1', () => {
    const rec = delayedWindow(1234.5, sr, maxLag, sweep.length).map((v) => -v);
    const r = findDelay(rec, sweep, { maxLag, guard });
    assert.equal(r.polarity, -1);
    assert.ok(Math.abs(r.lag - 1234.5) <= 0.01, `lag ${r.lag}`);
  });

  test('a one-pole low-pass plus an 11 ms echo: small positive bias (the filter group delay), PSR ≥ 3', () => {
    const x = delayedWindow(1234, sr, maxLag, sweep.length);
    const a = 0.5; // y = a·x + (1 − a)·y[−1]: group delay (1 − a)/a = 1 frame at DC, less above
    let yPrev = 0;
    const y = new Float32Array(x.length);
    for (let i = 0; i < x.length; i++) y[i] = yPrev = a * x[i] + (1 - a) * yPrev;
    const echo = Math.round(0.011 * sr);
    const z = y.slice();
    for (let i = echo; i < z.length; i++) z[i] += 0.25 * y[i - echo];
    const r = findDelay(z, sweep, { maxLag, guard });
    const bias = r.lag - 1234;
    assert.ok(bias > 0 && bias < 1.2, `bias ${bias}`);
    assert.ok(r.psr >= MIN_PSR, `psr ${r.psr}`);
  });

  test('0.0123 s at 44.1 kHz (542.43 frames) is found within 0.01 frame', () => {
    const sr2 = 44100;
    const sw = makeSweep(sr2);
    const ml = Math.round(0.5 * sr2);
    const d = 0.0123 * sr2;
    const r = findDelay(delayedWindow(d, sr2, ml, sw.length), sw, { maxLag: ml, guard: Math.round(0.002 * sr2) });
    assert.ok(Math.abs(r.lag - d) <= 0.01, `lag ${r.lag} vs ${d}`);
  });

  test('defaults are the [IN §9] values', () => {
    assert.equal(BETA, 0.7);
    assert.equal(MIN_PSR, 3);
    assert.deepEqual({ ...SWEEP }, { seconds: 0.5, f0: 100, f1: 8000, fadeMs: 10, gain: 0.5 });
    assert.equal(MEASURE.runs, 5);
    assert.equal(MEASURE.maxLagS, 0.5);
  });
});

describe('latency-math: statistics and run gates', () => {
  test('median, mad, rms', () => {
    assert.equal(median([3, 1, 2]), 2);
    assert.equal(median([4, 1, 3, 2]), 2.5);
    assert.ok(Number.isNaN(median([])));
    assert.equal(mad([1, 2, 3, 4, 100]), 1);
    assert.equal(rms([3, 4, 3, 4]), Math.sqrt(12.5));
    assert.equal(rms([1, 1], 1, 1), 0);
  });

  test('summarizeRuns: median lag, MAD jitter, majority polarity, ms at the sample rate', () => {
    const s = summarizeRuns([
      { lag: 542.4, psr: 50, polarity: 1 }, { lag: 542.5, psr: 40, polarity: 1 }, { lag: 542.43, psr: 45, polarity: 1 },
      { lag: 542.3, psr: 60, polarity: -1 }, { lag: 560, psr: 3.2, polarity: 1 },
    ], 44100);
    assert.equal(s.rttFrames, 542.43);
    assert.ok(Math.abs(s.rttMs - (542.43 / 44.1)) < 1e-9);
    assert.ok(Math.abs(s.jitterMs - (0.07 / 44.1)) < 1e-9, `jitter ${s.jitterMs}`);
    assert.equal(s.polarity, 1);
    assert.equal(s.psr, 45);
    assert.equal(s.runs, 5);
    assert.throws(() => summarizeRuns([], 44100), RangeError);
  });

  test('analyzeRun: accepts a sweep above the pre-roll noise, rejects silence and noise alone', () => {
    const sr = 44100;
    const sweep = makeSweep(sr);
    const maxLag = Math.round(0.5 * sr);
    const pre = Math.round(0.1 * sr);
    const d = 542.43;
    const win = new Float32Array(pre + sweep.length + maxLag);
    const rand = rng(3);
    for (let j = 0; j < win.length; j++) win[j] = sweepAt((j - pre - d) / sr, sr) + 0.003 * gauss(rand);
    const ok = analyzeRun(win, sweep, { preFrames: pre, maxLag, guard: 88 });
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(ok.reason, null);
    assert.ok(Math.abs(ok.lag - d) < 0.1, `lag ${ok.lag}`);
    assert.ok(ok.sweepRms > 10 * ok.preRms);

    const silent = analyzeRun(new Float32Array(win.length), sweep, { preFrames: pre, maxLag, guard: 88 });
    assert.equal(silent.ok, false);
    assert.equal(silent.reason, 'psr', 'digital silence has no correlation peak');
    assert.equal(silent.psr, 0);

    const noise = new Float32Array(win.length);
    for (let j = 0; j < noise.length; j++) noise[j] = 0.1 * gauss(rand);
    const n = analyzeRun(noise, sweep, { preFrames: pre, maxLag, guard: 88 });
    assert.equal(n.ok, false, `noise alone accepted: psr ${n.psr}`);

    // A clear peak whose level does not rise above the pre-roll floor is refused as 'level'.
    const quiet = analyzeRun(win, sweep, { preFrames: pre, maxLag, guard: 88, minRiseDb: 60 });
    assert.equal(quiet.reason, 'level');
  });
});

describe('calibrate: keys and the calibration store', () => {
  /** A Map-backed localStorage stand-in. */
  function memStorage() {
    const m = new Map();
    return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)); }, map: m };
  }
  const base = () => makeCalibration({
    method: 'cable', rttFrames: 542.43, sampleRate: 44100, jitterMs: 0.01, polarity: 1, psr: 42, runs: 5,
    renderQuantumSize: 128, baseLatency: 0.0053, outputLatency: 0.012, engineOffsetMs: 0.2, loopChannel: 1,
    headphones: false, inputLabel: 'Scarlett 2i2 USB', sinkId: '', date: '2026-12-06T12:00:00.000Z',
  });

  test('calibrationKey is stable for equal inputs and differs when any part differs', () => {
    const a = calibrationKey({ inputLabel: 'Scarlett 2i2 USB', sinkId: '', renderSize: 'default' });
    assert.equal(a, calibrationKey({ inputLabel: 'Scarlett 2i2 USB', sinkId: '', renderSize: 'default' }));
    assert.equal(a, calibrationKey({ renderSize: 128, sinkId: 'default', inputLabel: ' Scarlett 2i2 USB ' }));
    assert.equal(a, calibrationKey({ inputLabel: 'Scarlett 2i2 USB', renderSize: '128' }));
    assert.notEqual(a, calibrationKey({ inputLabel: 'Scarlett 2i2 USB', sinkId: 'abc', renderSize: 128 }));
    assert.notEqual(a, calibrationKey({ inputLabel: 'Scarlett 2i2 USB', sinkId: '', renderSize: 64 }));
    assert.notEqual(a, calibrationKey({ inputLabel: 'MacBook Pro Microphone', sinkId: '', renderSize: 128 }));
    // no separator ambiguity
    assert.notEqual(calibrationKey({ inputLabel: 'a|b', sinkId: 'c' }), calibrationKey({ inputLabel: 'a', sinkId: 'b|c' }));
    assert.equal(keyOf(base()), a);
  });

  test('makeCalibration builds a valid Calibration; PSR ∞ is stored finite', () => {
    const cal = base();
    assert.deepEqual(validateCalibration(cal), []);
    assert.ok(Math.abs(cal.rttMs - 12.3) < 1e-9);
    assert.equal(cal.biasMs, 0);
    assert.equal(cal.bleedG, null);
    const inf = makeCalibration({ method: 'cable', rttFrames: 10, sampleRate: 44100, psr: Infinity });
    assert.deepEqual(validateCalibration(inf), []);
    assert.ok(Number.isFinite(inf.psr));
    const est = makeCalibration({ method: 'estimate', rttFrames: 0.025 * 44100, sampleRate: 44100, loopChannel: null });
    assert.deepEqual(validateCalibration(est), []);
    assert.equal(est.loopChannel, null);
  });

  test('a new measurement keeps the learned bias, the bleed estimate and (when not re-measured) the engine offset', () => {
    const prev = { ...base(), biasMs: -12, bleedG: [0.004, 0.005], noiseFloorDb: -60, engineOffsetMs: 0.4 };
    const fresh = makeCalibration({ method: 'cable', rttFrames: 600, sampleRate: 44100, loopChannel: 1, inputLabel: 'Scarlett 2i2 USB' }, prev);
    assert.equal(fresh.biasMs, -12);
    assert.deepEqual(fresh.bleedG, [0.004, 0.005]);
    assert.equal(fresh.noiseFloorDb, -60);
    assert.equal(fresh.engineOffsetMs, 0.4);
    assert.equal(fresh.rttFrames, 600);
    const withOffset = makeCalibration({ method: 'cable', rttFrames: 600, sampleRate: 44100, engineOffsetMs: -0.1 }, prev);
    assert.equal(withOffset.engineOffsetMs, -0.1);
    assert.equal(withOffset.biasMs, -12);
  });

  test('save, load and updateCalibration (keeps every other field) in localStorage[LS.latency]', () => {
    const storage = memStorage();
    const cal = base();
    const key = saveCalibration(cal, { storage });
    assert.equal(key, keyOf(cal));
    assert.deepEqual(loadCalibration(key, { storage }), cal);
    assert.deepEqual(Object.keys(JSON.parse(storage.getItem(LS.latency))), [key]);

    const other = { ...base(), inputLabel: 'MacBook Pro Microphone', method: 'acoustic', loopChannel: 0 };
    const key2 = saveCalibration(other, { storage });
    assert.notEqual(key2, key);

    const updated = updateCalibration(key, { biasMs: -12 }, { storage });
    assert.deepEqual(updated, { ...cal, biasMs: -12 });
    assert.deepEqual(loadCalibration(key, { storage }), { ...cal, biasMs: -12 });
    assert.deepEqual(loadCalibration(key2, { storage }), other, 'the other key is untouched');

    const both = updateCalibration(key, { bleedG: [0.01], noiseFloorDb: -55 }, { storage });
    assert.equal(both.biasMs, -12, 'a later update keeps the bias');
    assert.deepEqual(both.bleedG, [0.01]);
    assert.equal(both.rttFrames, cal.rttFrames);

    assert.equal(updateCalibration('["nobody","default",128]', { biasMs: 1 }, { storage }), null);
    const before = storage.getItem(LS.latency);
    assert.throws(() => updateCalibration(key, { loopChannel: 2 }, { storage }), TypeError);
    assert.throws(() => updateCalibration(key, { inputLabel: 'moved' }, { storage }), TypeError);
    assert.equal(storage.getItem(LS.latency), before, 'nothing written after a refused update');
    assert.throws(() => saveCalibration({ ...cal, method: 'tap' }, { storage }), TypeError);

    assert.deepEqual(Object.keys(loadAllCalibrations({ storage })).sort(), [key, key2].sort());
  });

  test('corrupt or invalid stored data is ignored, not thrown', () => {
    const storage = memStorage();
    storage.setItem(LS.latency, '{not json');
    const warn = console.warn;
    console.warn = () => {};
    try {
      assert.equal(loadCalibration('x', { storage }), null);
      storage.setItem(LS.latency, JSON.stringify({ k: { rttFrames: 'no' } }));
      assert.equal(loadCalibration('k', { storage }), null);
      assert.deepEqual(loadAllCalibrations({ storage }), {});
      assert.equal(updateCalibration('k', { biasMs: 1 }, { storage }), null);
    } finally {
      console.warn = warn;
    }
  });

  test('estimateRoundTripS adds base, output and input latency; ignores missing parts', () => {
    assert.ok(Math.abs(estimateRoundTripS({ baseLatency: 0.005, outputLatency: 0.02, inputLatencyMs: 3 }) - 0.028) < 1e-12);
    assert.equal(estimateRoundTripS({ baseLatency: 0.005, outputLatency: 0, inputLatencyMs: null }), 0.005);
    assert.equal(estimateRoundTripS({ baseLatency: NaN }), 0);
  });

  test('statusText names the method, the round trip and the learned bias', () => {
    assert.match(statusText(null, false), /Not calibrated/);
    const t = statusText({ ...base(), biasMs: -12 }, false);
    assert.match(t, /cable loopback on input 2/);
    assert.match(t, /12\.30 ms/);
    assert.match(t, /bias: −12 ms/);
    assert.match(t, /bleed not measured/);
    assert.doesNotMatch(statusText(base(), true), /bleed/);
  });
});

describe('calibrate: bleed and bias per instrument (instruments round D33)', () => {
  /** A Map-backed localStorage stand-in. */
  function memStorage() {
    const m = new Map();
    return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)); }, map: m };
  }
  const base = () => makeCalibration({
    method: 'cable', rttFrames: 542.43, sampleRate: 44100, jitterMs: 0.01, polarity: 1, psr: 42, runs: 5,
    renderQuantumSize: 128, baseLatency: 0.0053, outputLatency: 0.012, engineOffsetMs: 0.2, loopChannel: 1,
    headphones: false, inputLabel: 'Scarlett 2i2 USB', sinkId: '', date: '2026-12-06T12:00:00.000Z',
  });
  /** The fields makeCalibration wrote before this round, in order. */
  const FIELDS_BEFORE = ['rttFrames', 'rttMs', 'jitterMs', 'polarity', 'psr', 'runs', 'sampleRate', 'renderQuantumSize', 'baseLatency',
    'outputLatency', 'engineOffsetMs', 'bleedG', 'noiseFloorDb', 'headphones', 'biasMs', 'loopChannel', 'inputLabel', 'sinkId', 'date', 'method'];
  /** fol/configure as Follow mode built it before this round (follow-service.js:624 at c4a06f3). */
  const configureBefore = (cal, headphones) => ({
    rtFrames: Math.max(0, Number(cal.rttFrames) || 0),
    bleedG: headphones ? null : (Array.isArray(cal.bleedG) ? cal.bleedG : null),
    noiseFloorDb: typeof cal.noiseFloorDb === 'number' ? cal.noiseFloorDb : null,
    adaptBleed: !headphones,
    coarse: 'lost-only',
  });
  const vocals = { bleedG: [0.3, 0.4], noiseFloorDb: -60, channel: 1, biasMs: 7 };

  test('partCalibration: guitar is the top-level fields on any input; another instrument its own slot ({null, null, 0} without one), whose bleed counts only on its input', () => {
    const cal = { ...base(), bleedG: [0.1, 0.2], noiseFloorDb: -70, biasMs: 12, parts: { vocals } };
    for (const ch of [null, 0, 1, 'sum']) {
      assert.deepEqual(partCalibration(cal, 'guitar', ch), { bleedG: [0.1, 0.2], noiseFloorDb: -70, biasMs: 12 }, `guitar on ${ch}`);
    }
    assert.deepEqual(partCalibration(cal), partCalibration(cal, 'guitar'), 'guitar by default');
    assert.deepEqual(partCalibration(cal, null), partCalibration(cal, 'guitar'), 'null is guitar');
    assert.deepEqual(partCalibration(cal, 'vocals', 1), { bleedG: [0.3, 0.4], noiseFloorDb: -60, biasMs: 7 });
    for (const ch of [0, 'sum', null]) {
      assert.deepEqual(partCalibration(cal, 'vocals', ch), { bleedG: null, noiseFloorDb: null, biasMs: 7 }, `vocals on ${ch}: the bias stays`);
    }
    assert.deepEqual(partCalibration({ ...cal, parts: { vocals: { ...vocals, channel: null } } }, 'vocals', 0), { bleedG: [0.3, 0.4], noiseFloorDb: -60, biasMs: 7 }, 'a slot without a channel: any input');
    for (const inst of ['bass', 'keys', 'drums']) assert.deepEqual(partCalibration(cal, inst, 1), { bleedG: null, noiseFloorDb: null, biasMs: 0 }, inst);
    assert.deepEqual(partCalibration(base(), 'guitar'), { bleedG: null, noiseFloorDb: null, biasMs: 0 }, 'nothing measured yet');
    assert.deepEqual(partCalibration(null, 'vocals'), { bleedG: null, noiseFloorDb: null, biasMs: 0 });
    assert.deepEqual(partCalibration({ ...cal, parts: { keys: { ...vocals, channel: 0 } } }, 'piano', 0).biasMs, 7, "'piano' is keys");
    assert.throws(() => partCalibration(cal, 'banjo'), RangeError);
    assert.throws(() => partCalibration(cal, 'other'), RangeError, 'a stem is not an instrument');
  });

  test('partPatch: guitar patches the top-level fields only (never a channel); another instrument writes a complete slot and keeps the other parts; updateCalibration stores valid records', () => {
    const storage = memStorage();
    const cal = { ...base(), biasMs: -12 };
    const key = saveCalibration(cal, { storage });
    const json0 = JSON.stringify(cal);
    // Guitar: exactly the update of before this round.
    assert.deepEqual(partPatch(cal, 'guitar', { biasMs: 5 }), { biasMs: 5 });
    assert.deepEqual(partPatch(cal, 'guitar', { bleedG: [0.01], noiseFloorDb: -55, channel: 1 }), { bleedG: [0.01], noiseFloorDb: -55 });
    assert.deepEqual(partPatch(cal, undefined, { biasMs: 5 }), { biasMs: 5 });
    const g = updateCalibration(key, partPatch(cal, 'guitar', { bleedG: [0.01], noiseFloorDb: -55, channel: 1 }), { storage });
    assert.deepEqual(Object.keys(g), FIELDS_BEFORE, 'no new field in a guitar record');
    assert.deepEqual(g, { ...cal, bleedG: [0.01], noiseFloorDb: -55 });
    // Vocals: a complete slot with defaults; the top-level (guitar) fields untouched.
    const p1 = partPatch(g, 'vocals', { biasMs: 7 });
    assert.deepEqual(p1, { parts: { vocals: { bleedG: null, noiseFloorDb: null, channel: null, biasMs: 7 } } });
    const v = updateCalibration(key, p1, { storage });
    assert.deepEqual(validateCalibration(v), []);
    assert.deepEqual([v.biasMs, v.bleedG, v.noiseFloorDb], [-12, [0.01], -55]);
    // A bleed on input 2 keeps the slot's bias; another instrument's slot keeps the vocals'.
    const v2 = updateCalibration(key, partPatch(v, 'vocals', { bleedG: [0.3], noiseFloorDb: -60, channel: 1 }), { storage });
    assert.deepEqual(v2.parts.vocals, { bleedG: [0.3], noiseFloorDb: -60, channel: 1, biasMs: 7 });
    const d = updateCalibration(key, partPatch(v2, 'drums', { biasMs: -3 }), { storage });
    assert.deepEqual(Object.keys(d.parts), ['vocals', 'drums']);
    assert.deepEqual(d.parts.vocals, v2.parts.vocals);
    assert.deepEqual(loadCalibration(key, { storage }), d);
    assert.deepEqual(partPatch(d, 'piano', { biasMs: 1 }).parts.keys, { bleedG: null, noiseFloorDb: null, channel: null, biasMs: 1 }, "'piano' is keys");
    assert.equal(JSON.stringify(cal), json0, 'the record passed in is not modified');
    assert.throws(() => partPatch(cal, 'banjo', { biasMs: 1 }), RangeError);
  });

  test('followConfigureArgs: guitar gives exactly the fol/configure arguments of before this round; other instruments get their own bleed on its input', () => {
    const cals = [
      base(),
      { ...base(), bleedG: [0.1, 0.2], noiseFloorDb: -70, biasMs: 12 },
      { ...base(), bleedG: [0.1, 0.2], noiseFloorDb: -70, parts: { vocals } },
      { rttFrames: 300, bleedG: [0.1, 0.2], noiseFloorDb: -70 },
      { rttFrames: -5, bleedG: 'x', noiseFloorDb: '-70' },
    ];
    for (const cal of cals) {
      for (const hp of [false, true]) {
        for (const channel of [0, 1, 'sum', null]) {
          const want = configureBefore(cal, hp);
          assert.deepEqual(followConfigureArgs(cal, hp, { instrument: 'guitar', channel }), want);
          assert.equal(JSON.stringify(followConfigureArgs(cal, hp, { instrument: 'guitar', channel })), JSON.stringify(want), 'same key order');
        }
        assert.deepEqual(followConfigureArgs(cal, hp), configureBefore(cal, hp), 'guitar by default');
      }
    }
    const cal = { rttFrames: 300, bleedG: [0.1, 0.2], noiseFloorDb: -70, biasMs: 12, parts: { vocals } };
    assert.deepEqual(followConfigureArgs(cal, false, { instrument: 'vocals', channel: 1 }), { rtFrames: 300, bleedG: [0.3, 0.4], noiseFloorDb: -60, adaptBleed: true, coarse: 'lost-only' });
    assert.deepEqual(followConfigureArgs(cal, true, { instrument: 'vocals', channel: 1 }), { rtFrames: 300, bleedG: null, noiseFloorDb: -60, adaptBleed: false, coarse: 'lost-only' });
    assert.deepEqual(followConfigureArgs(cal, false, { instrument: 'vocals', channel: 0 }), { rtFrames: 300, bleedG: null, noiseFloorDb: null, adaptBleed: true, coarse: 'lost-only' });
    assert.deepEqual(followConfigureArgs(cal, false, { instrument: 'drums', channel: 1 }), { rtFrames: 300, bleedG: null, noiseFloorDb: null, adaptBleed: true, coarse: 'lost-only' }, 'never guitar\'s bleed');
  });

  test('makeCalibration carries the other instruments\' parts from the previous record, and adds no field when it has none', () => {
    const m = { method: 'cable', rttFrames: 600, sampleRate: 44100, loopChannel: 1, inputLabel: 'Scarlett 2i2 USB' };
    assert.deepEqual(Object.keys(makeCalibration(m)), FIELDS_BEFORE);
    assert.deepEqual(Object.keys(makeCalibration(m, { ...base(), biasMs: -12 })), FIELDS_BEFORE, 'a guitar-only record stays as before');
    const parts = { vocals, drums: { bleedG: null, noiseFloorDb: null, channel: null, biasMs: -3 } };
    const fresh = makeCalibration(m, { ...base(), biasMs: -12, parts });
    assert.deepEqual(fresh.parts, parts);
    assert.equal(fresh.biasMs, -12);
    assert.deepEqual(validateCalibration(fresh), []);
    assert.deepEqual(Object.keys(fresh), [...FIELDS_BEFORE, 'parts']);
  });

  test('bleedPrompt: what the bleed test asks of each player; guitar is the text the bench page pins', () => {
    assert.equal(bleedPrompt('guitar', 5), 'Mute your guitar: playing the backing for 5 s…');
    assert.equal(bleedPrompt('guitar', BLEED_SECONDS), `Mute your guitar: playing the backing for ${BLEED_SECONDS} s…`);
    assert.equal(bleedPrompt('bass', 5), 'Mute your bass: playing the backing for 5 s…');
    assert.equal(bleedPrompt('keys', 5), 'Don’t play your keys: playing the backing for 5 s…');
    assert.equal(bleedPrompt('vocals', 5), 'Stay quiet: playing the backing for 5 s…');
    assert.equal(bleedPrompt('drums', 3), 'Don’t play: playing the backing for 3 s…');
    assert.equal(bleedPrompt('piano', 5), bleedPrompt('keys', 5));
    assert.equal(bleedPrompt(undefined, 5), bleedPrompt('guitar', 5));
  });

  test('statusText: guitar\'s strings are unchanged on every input; other instruments name the part and the input', () => {
    const date = '2026-12-06T12:00:00.000Z';
    const head = statusText(base(), true).split(' No timing bias')[0];
    const cal = { ...base(), date, biasMs: -12, bleedG: [0.01], parts: { vocals: { ...vocals, biasMs: 0 }, drums: { bleedG: null, noiseFloorDb: null, channel: null, biasMs: 4 } } };
    // Guitar: the sentences of before this round.
    assert.equal(statusText(base(), false), `${head} No timing bias learned yet. Speaker bleed not measured yet.`);
    assert.equal(statusText(cal, false), `${head} Learned timing bias: −12 ms. Speaker bleed measured.`);
    assert.equal(statusText(cal, true), `${head} Learned timing bias: −12 ms.`);
    for (const ch of [0, 1, 'sum', null]) {
      assert.equal(statusText(cal, false, 'guitar', ch), statusText(cal, false), `guitar on ${ch}`);
      assert.equal(statusText(base(), false, 'guitar', ch), statusText(base(), false));
    }
    assert.equal(statusText(null, false, 'vocals', 1), statusText(null, false));
    // Other parts.
    assert.equal(statusText(cal, false, 'vocals', 1), `${head} No timing bias learned for your vocals yet. Speaker bleed measured for your vocals on input 2.`);
    assert.equal(statusText(cal, false, 'vocals', 0), `${head} No timing bias learned for your vocals yet. Speaker bleed not measured for your vocals on input 1 yet.`);
    assert.equal(statusText(cal, false, 'drums', 'sum'), `${head} Learned timing bias for your drums: 4 ms. Speaker bleed not measured for your drums on both inputs yet.`);
    assert.equal(statusText(cal, true, 'drums', 0), `${head} Learned timing bias for your drums: 4 ms.`);
    assert.equal(statusText(cal, false, 'bass', null), `${head} No timing bias learned for your bass yet. Speaker bleed not measured for your bass yet.`);
    assert.match(statusText(cal, false, 'keys', 0), /for your keys/);
  });

  test('the calibration service saves the learned bias per instrument; guitar\'s save writes biasMs only, as before', () => {
    const storage = memStorage();
    const cal = base();
    const key = saveCalibration(cal, { storage });
    const values = { input: { granted: true, deviceId: 'd', channel: 0, label: cal.inputLabel } };
    const ctx = {
      store: { get: (k) => values[k], set: (k, v) => { values[k] = v; }, subscribe: () => () => {} },
      settings: { get: (k) => ({ sinkId: '', renderSize: 'default', headphones: false })[k], subscribe: () => () => {} },
      services: {},
    };
    const svc = createCalibrationService(/** @type {any} */ (ctx), { storage });
    assert.equal(svc.key, key);
    const g = svc.saveBias(-12);
    assert.equal(JSON.stringify(g), JSON.stringify({ ...cal, biasMs: -12 }), 'a guitar save: today\'s record');
    assert.equal(JSON.stringify(svc.saveBias(-11, 'guitar')), JSON.stringify({ ...cal, biasMs: -11 }));
    const v = svc.saveBias(7, 'vocals');
    assert.deepEqual([v.biasMs, v.parts], [-11, { vocals: { bleedG: null, noiseFloorDb: null, channel: null, biasMs: 7 } }]);
    svc.saveBias(-3, 'drums');
    const last = svc.saveBias(8, 'vocals');
    assert.deepEqual(last.parts, { vocals: { bleedG: null, noiseFloorDb: null, channel: null, biasMs: 8 }, drums: { bleedG: null, noiseFloorDb: null, channel: null, biasMs: -3 } });
    assert.deepEqual(loadCalibration(key, { storage }), last);
    assert.deepEqual(svc.current, last, 'published');
    assert.deepEqual(validateCalibration(last), []);
    // No calibration for this input yet: nothing to save, as before.
    values.input = { ...values.input, label: 'Another input' };
    assert.equal(svc.saveBias(5, 'vocals'), null);
    assert.equal(svc.saveBias(5), null);
  });

  /**
   * The calibration service with its bleed test on fakes: a stored record for the input "Scarlett 2i2 USB" on
   * Follow input `channel`, an open song whose engine mutes and restores the session's instrument stem, a capture
   * and a follower worker that answers fol/estimate-bleed with a −20 dB bleed. `instrument` is the session's
   * (undefined: a session without one), `stem` the engine's instrument stem (default: the instrument's name),
   * `setting` the instrument setting, `modelId` the published song's separation model (none: no song published).
   * `during` runs while the worker measures (before fol/estimate-bleed answers), as another writer of the record.
   * @param {{ cal?: any, channel?: 0|1|'sum', instrument?: string, stem?: string, setting?: string, modelId?: string,
   *           during?: (rig: { svc: any, storage: Storage, key: string }) => void }} [o]
   */
  function bleedRig(o = {}) {
    const storage = memStorage();
    const cal = o.cal ?? base();
    const key = saveCalibration(cal, { storage });
    const log = [];
    const stem = o.stem ?? o.instrument ?? 'guitar';
    const values = { input: { granted: true, deviceId: 'd', channel: o.channel ?? 0, label: cal.inputLabel } };
    if (o.modelId) values.song = { songId: 's', modelId: o.modelId, instrument: o.instrument, instrumentStem: stem };
    const storeSubs = new Map();
    const store = {
      get: (k) => values[k],
      set: (k, v) => { values[k] = v; for (const f of storeSubs.get(k) ?? []) f(v); },
      subscribe: (k, f) => { if (!storeSubs.has(k)) storeSubs.set(k, new Set()); storeSubs.get(k).add(f); return () => storeSubs.get(k).delete(f); },
    };
    const settingValues = { sinkId: '', renderSize: 'default', headphones: false, feelOffsetMs: 0, ...(o.setting ? { instrument: o.setting } : {}) };
    const settingSubs = new Map();
    const settings = {
      get: (k) => settingValues[k],
      set: (k, v) => { settingValues[k] = v; for (const f of settingSubs.get(k) ?? []) f(v); },
      subscribe: (k, f) => { if (!settingSubs.has(k)) settingSubs.set(k, new Set()); settingSubs.get(k).add(f); return () => settingSubs.get(k).delete(f); },
    };
    let clock = 0;
    // The clock advances one second per read, so the test never waits for the backing's round trip.
    const ac = { state: 'running', sampleRate: 44100, get currentTime() { clock += 1; return clock; } };
    const mix = { mute: false, solo: false, volDb: 0 };
    const engine = {
      song: {}, context: ac, backingTap: {}, state: 'stopped',
      mixer: { instrumentStem: stem, getStem: () => ({ ...mix }) },
      setStem: (id, p) => { log.push(['setStem', id, p.mute]); Object.assign(mix, p); },
      play: async () => { log.push(['play']); engine.state = 'playing'; return { tStart: ac.currentTime }; },
      pause: () => { log.push(['pause']); engine.state = 'paused'; },
    };
    const said = [];
    const ctx = {
      store, settings, announce: (t) => said.push(t), getAudioContext: async () => ac,
      services: {
        session: { engine, ...(o.instrument !== undefined ? { instrument: o.instrument } : {}) },
        input: { openChain: async (_a, opt) => { log.push(['openChain', opt?.channel]); return { mono: {}, close: () => log.push(['close']) }; } },
      },
    };
    const worker = {
      call: async (op) => {
        log.push([op]);
        if (op === OP.FOL_ESTIMATE_BLEED) o.during?.({ svc, storage, key });
        return op === OP.FOL_ESTIMATE_BLEED ? { bleedG: [0.01, 0.01, 0.01], noiseFloorDb: -65 } : {};
      },
    };
    const svc = createCalibrationService(/** @type {any} */ (ctx), {
      storage,
      getWorker: (name) => { log.push(['worker', name]); return worker; },
      createCapture: async () => ({ ring: {}, start: () => log.push(['capture']), dispose: () => log.push(['dispose']) }),
    });
    /** @type {any} */ (ctx.services).calibration = svc;
    return { svc, ctx, storage, key, cal, log, said, store, settings, stored: () => loadCalibration(key, { storage }) };
  }
  const BLEED = { bleedG: [0.01, 0.01, 0.01], noiseFloorDb: -65 };

  test('estimateBleed stores the bleed for the player\'s instrument: guitar\'s top-level fields as before; another part\'s slot with the Follow input channel', async () => {
    {
      // Guitar: exactly the update of before this round (no channel, no parts).
      const { svc, cal, stored, log } = bleedRig({ instrument: 'guitar', channel: 1 });
      const next = await svc.estimateBleed({ seconds: 5 });
      assert.equal(JSON.stringify(stored()), JSON.stringify({ ...cal, ...BLEED }));
      assert.equal(JSON.stringify(next), JSON.stringify(stored()));
      assert.deepEqual(svc.current, stored(), 'published');
      // The session's stem is muted while the backing plays, then restored; the capture and the input are closed.
      assert.deepEqual(log, [
        ['openChain', undefined], ['worker', 'follower'], [OP.FOL_INIT], ['capture'], ['setStem', 'guitar', true], ['play'],
        [OP.FOL_ESTIMATE_BLEED], ['pause'], ['setStem', 'guitar', false], ['dispose'], ['close'],
      ]);
      assert.equal(svc.busy, null);
    }
    {
      // Vocals on input 2: their slot, with the channel; guitar's fields and the other parts are kept.
      const drums = { bleedG: null, noiseFloorDb: null, channel: null, biasMs: -3 };
      const cal = { ...base(), bleedG: [0.2], noiseFloorDb: -70, biasMs: 12, parts: { vocals: { bleedG: null, noiseFloorDb: null, channel: null, biasMs: 7 }, drums } };
      const { svc, stored, log } = bleedRig({ cal, instrument: 'vocals', channel: 1 });
      await svc.estimateBleed({ seconds: 5 });
      const s = stored();
      assert.deepEqual(s.parts, { vocals: { ...BLEED, channel: 1, biasMs: 7 }, drums });
      assert.deepEqual([s.bleedG, s.noiseFloorDb, s.biasMs], [[0.2], -70, 12], 'guitar\'s fields are untouched');
      assert.deepEqual(validateCalibration(s), []);
      assert.ok(log.some((e) => e[0] === 'setStem' && e[1] === 'vocals' && e[2] === true), 'the vocals stem is muted');
    }
    {
      // The slot is written on the record as stored when the measurement ends, not as at its start: what is written
      // to the same record during the few seconds of backing (another part's slot, a bias learned for this part, the
      // guitar bias) is kept.
      const drums = { bleedG: null, noiseFloorDb: null, channel: null, biasMs: -3 };
      const { svc, stored } = bleedRig({
        instrument: 'vocals', channel: 1,
        during: ({ svc: s, storage, key }) => {
          updateCalibration(key, partPatch(loadCalibration(key, { storage }), 'drums', { biasMs: -3 }), { storage });
          s.saveBias(9, 'vocals');
          s.saveBias(5);
        },
      });
      await svc.estimateBleed({ seconds: 5 });
      const s = stored();
      assert.deepEqual(s.parts, { drums, vocals: { ...BLEED, channel: 1, biasMs: 9 } });
      assert.deepEqual([s.bleedG, s.biasMs], [null, 5], 'guitar\'s bias is kept, its bleed untouched');
      assert.deepEqual(validateCalibration(s), []);
    }
    // The instrument: the session's (it opened the song with it, and its stem is the one muted), else the setting,
    // else guitar; an explicit one wins when its stem is the muted one (below).
    for (const [o, slot] of [
      [{ instrument: 'drums', setting: 'vocals', channel: 0 }, 'drums'],
      [{ stem: 'vocals', setting: 'vocals', channel: 'sum' }, 'vocals'],
      [{ instrument: 'keys', stem: 'piano', setting: 'piano' }, 'keys'],
    ]) {
      const { svc, stored } = bleedRig(o);
      await svc.estimateBleed({ seconds: 5 });
      assert.deepEqual(Object.keys(stored().parts ?? {}), [slot], JSON.stringify(o));
      assert.deepEqual(stored().parts[slot], { ...BLEED, channel: o.channel ?? 0, biasMs: 0 }, JSON.stringify(o));
      assert.equal(stored().bleedG, null, 'not guitar\'s');
    }
    // The muted stem is always the open song's instrument stem: an instrument (given, or the default) whose stem is
    // another would be measured with the wrong part playing and stored in the wrong slot, so it is refused before
    // anything plays. The stem is the one on the published song's model, else on any separation model.
    for (const [o, given, muted, noun] of [
      [{ instrument: 'vocals', channel: 1 }, 'bass', 'Vocals', 'bass'],
      [{ instrument: 'guitar', modelId: 'htdemucs6s' }, 'keys', 'Guitar', 'keys'],
      [{ instrument: 'guitar', stem: 'other' }, 'vocals', 'Other', 'vocal'],
      [{ instrument: 'keys', stem: 'other', modelId: 'htdemucs6s' }, 'guitar', 'Other', 'guitar'],
      [{ stem: 'vocals', setting: 'drums' }, undefined, 'Vocals', 'drum'],
    ]) {
      const { svc, log, stored, cal } = bleedRig(o);
      const want = `The open song mutes the ${muted} stem, not your ${noun} part: the bleed test needs your own part muted.`;
      await assert.rejects(svc.estimateBleed({ seconds: 5, ...(given ? { instrument: given } : {}) }), (e) => e.message === want, JSON.stringify([o, given]));
      assert.deepEqual(log, [], 'nothing played');
      assert.equal(JSON.stringify(stored()), JSON.stringify(cal), 'nothing stored');
      assert.equal(svc.busy, null);
    }
    {
      // A part that shares the muted stem is measured: guitar and keys are both Other on a 4-stem song, and either
      // without a published song.
      for (const o of [{ instrument: 'guitar', stem: 'other', modelId: 'scnet4', channel: 1 }, { instrument: 'guitar', stem: 'other', channel: 1 }]) {
        const { svc, stored } = bleedRig(o);
        await svc.estimateBleed({ seconds: 5, instrument: 'keys' });
        assert.deepEqual(stored().parts, { keys: { ...BLEED, channel: 1, biasMs: 0 } }, JSON.stringify(o));
      }
      const { svc, stored } = bleedRig({ instrument: 'keys', stem: 'piano', modelId: 'htdemucs6s', channel: 1 });
      await svc.estimateBleed({ seconds: 5, instrument: 'piano' });
      assert.deepEqual(Object.keys(stored().parts), ['keys'], '\'piano\' is keys');
    }
    {
      const { svc, cal, stored } = bleedRig({});
      await svc.estimateBleed({ seconds: 5 });
      assert.equal(JSON.stringify(stored()), JSON.stringify({ ...cal, ...BLEED }), 'no instrument anywhere: guitar');
    }
    {
      // Not an instrument: refused before anything plays.
      const { svc, log, stored, cal } = bleedRig({ instrument: 'vocals' });
      await assert.rejects(svc.estimateBleed({ seconds: 5, instrument: 'banjo' }), TypeError);
      assert.deepEqual(log, []);
      assert.equal(JSON.stringify(stored()), JSON.stringify(cal));
    }
  });

  test('the latency card names the player\'s part: its status line, the bleed prompt and the result message (guitar\'s are unchanged)', async () => {
    /** A stand-in page with the card's status line and bleed button only. */
    const page = () => {
      const el = () => ({ textContent: '', hidden: true, disabled: false, value: '', on: {}, addEventListener(t, f) { this.on[t] = f; } });
      const els = { 'latency-card': el(), 'calibration-status': el(), 'measure-bleed': el() };
      return { els, doc: /** @type {any} */ ({ getElementById: (id) => els[id] ?? null, activeElement: null }) };
    };
    const settle = async (said) => { for (let i = 0; i < 200 && !said.length; i++) await new Promise((r) => setTimeout(r, 5)); };
    {
      const { ctx, svc, said, settings, stored } = bleedRig({ instrument: 'vocals', setting: 'guitar', channel: 1 });
      const { els, doc } = page();
      mount(/** @type {any} */ (ctx), doc);
      const status = els['calibration-status'];
      assert.equal(els['latency-card'].hidden, false);
      assert.equal(status.textContent, statusText(svc.current, false, 'vocals', 1), 'the session\'s instrument, on the Follow input');
      assert.match(status.textContent, /Speaker bleed not measured for your vocals on input 2 yet\.$/);
      els['measure-bleed'].on.click();
      assert.equal(status.textContent, `${bleedPrompt('vocals', BLEED_SECONDS)} ${statusText(svc.current, false, 'vocals', 1)}`, 'the prompt while it plays');
      assert.ok(status.textContent.startsWith('Stay quiet: playing the backing for 5 s…'));
      await settle(said);
      const msg = 'Speaker bleed measured for your vocals on input 2: median gain −20.0 dB.';
      assert.deepEqual(said, [msg]);
      assert.deepEqual(stored().parts.vocals, { ...BLEED, channel: 1, biasMs: 0 });
      assert.equal(status.textContent, `${msg} ${statusText(stored(), false, 'vocals', 1)}`);
      assert.match(status.textContent, /Speaker bleed measured for your vocals on input 2\.$/);
      // A session without an instrument: the setting names the part, and a new setting re-renders the line.
      delete ctx.services.session.instrument;
      settings.set('instrument', 'drums');
      assert.match(status.textContent, /No timing bias learned for your drums yet\. Speaker bleed not measured for your drums on input 2 yet\.$/);
    }
    {
      // A new setting alone does not change the part while the open song is guitar's; the song reopened for vocals
      // (published as store.song) does, without any other event.
      const { ctx, svc, settings, store } = bleedRig({ instrument: 'guitar', setting: 'guitar', channel: 1 });
      const { els, doc } = page();
      mount(/** @type {any} */ (ctx), doc);
      const status = els['calibration-status'];
      settings.set('instrument', 'vocals');
      assert.equal(status.textContent, statusText(svc.current, false, 'guitar', 1), 'still guitar\'s line');
      assert.match(status.textContent, / No timing bias learned yet\. Speaker bleed not measured yet\.$/);
      ctx.services.session.instrument = 'vocals';
      store.set('song', { songId: 'x', instrument: 'vocals', instrumentStem: 'vocals' });
      assert.equal(status.textContent, statusText(svc.current, false, 'vocals', 1), 'the reopened song\'s part');
      assert.match(status.textContent, /Speaker bleed not measured for your vocals on input 2 yet\.$/);
    }
    {
      // Guitar: the prompt and the messages of before this round.
      const { ctx, svc, said } = bleedRig({ instrument: 'guitar', channel: 1 });
      const { els, doc } = page();
      mount(/** @type {any} */ (ctx), doc);
      const status = els['calibration-status'];
      assert.equal(status.textContent, statusText(svc.current, false));
      assert.match(status.textContent, / No timing bias learned yet\. Speaker bleed not measured yet\.$/);
      els['measure-bleed'].on.click();
      assert.ok(status.textContent.startsWith('Mute your guitar: playing the backing for 5 s… '));
      await settle(said);
      assert.deepEqual(said, ['Speaker bleed measured: median gain −20.0 dB.']);
      assert.equal(status.textContent, `Speaker bleed measured: median gain −20.0 dB. ${statusText(svc.current, false)}`);
      assert.match(status.textContent, / Speaker bleed measured\.$/);
    }
  });

  test('cancel() aborts the running job: nothing is stored, the mix and the input are restored, and the card says "Calibration cancelled." without an alert', async () => {
    {
      // The service: a cancel while the follower measures. The worker's answer that crosses it is dropped.
      let cancelled = null;
      const { svc, cal, stored, log } = bleedRig({ instrument: 'guitar', channel: 1, during: ({ svc: s }) => { cancelled = s.cancel(); } });
      assert.equal(svc.cancel(), false, 'nothing to cancel before a job runs');
      await assert.rejects(svc.estimateBleed({ seconds: 5 }), (e) => e?.name === 'AbortError');
      assert.equal(cancelled, true, 'cancel() reports the running job');
      assert.equal(JSON.stringify(stored()), JSON.stringify(cal), 'nothing stored');
      assert.deepEqual(log.slice(-5), [[OP.FOL_ESTIMATE_BLEED], ['pause'], ['setStem', 'guitar', false], ['dispose'], ['close']], 'the backing stops, the stem is unmuted, the capture and the input close');
      assert.equal(svc.busy, null);
      assert.equal(svc.cancel(), false, 'nothing to cancel once it ended');
      // The next job is not affected by the earlier cancel.
      const { svc: svc2, stored: stored2 } = bleedRig({ instrument: 'guitar', channel: 1 });
      await svc2.estimateBleed({ seconds: 5 });
      assert.deepEqual(stored2().bleedG, BLEED.bleedG);
    }
    {
      // The card: the cancel ends in the status line through the error path, with no EV.ERROR and nothing announced.
      const { ctx, svc, said } = bleedRig({ instrument: 'guitar', channel: 1, during: ({ svc: s }) => { s.cancel(); } });
      const bus = new EventTarget();
      const errorEvents = [];
      on(bus, EV.ERROR, (d) => errorEvents.push(d));
      /** @type {any} */ (ctx).bus = bus;
      const el = () => ({ textContent: '', hidden: true, disabled: false, value: '', on: {}, addEventListener(t, f) { this.on[t] = f; } });
      const els = { 'latency-card': el(), 'calibration-status': el(), 'measure-bleed': el() };
      mount(/** @type {any} */ (ctx), /** @type {any} */ ({ getElementById: (id) => els[id] ?? null, activeElement: null }));
      els['measure-bleed'].on.click();
      for (let i = 0; i < 200 && svc.busy !== null; i++) await new Promise((r) => setTimeout(r, 5));
      await new Promise((r) => setTimeout(r, 5));
      assert.equal(svc.busy, null);
      assert.equal(els['calibration-status'].textContent, `Calibration cancelled. ${statusText(svc.current, false)}`);
      assert.deepEqual(errorEvents, [], 'no error alert');
      assert.deepEqual(said, [], 'nothing announced');
      assert.equal(els['measure-bleed'].disabled, false, 'the bleed button is usable again');
    }
  });
});

describe('module purity (§0.2)', () => {
  test('latency-math, calibrate and calibration-flow import in Node with every browser global trapped', () => {
    const trapped = ['window', 'document', 'navigator', 'location', 'localStorage', 'AudioContext', 'OfflineAudioContext',
      'AudioWorkletNode', 'AudioBuffer', 'AudioBufferSourceNode', 'BaseAudioContext', 'GainNode', 'Worker', 'performance', 'fetch'];
    const mods = ['../../js/audio/latency-math.js', '../../js/audio/calibrate.js', '../../js/bench/calibration-flow.js']
      .map((m) => new URL(m, import.meta.url).href);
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

  test('the recorder worklet imports nothing and uses no browser-only globals at module scope', async () => {
    const { readFile } = await import('node:fs/promises');
    const src = await readFile(new URL('../../worklets/recorder-processor.js', import.meta.url), 'utf8');
    assert.doesNotMatch(src, /^\s*import\s/m);
    const { PROCESSOR } = await import('../../js/contracts/messages.js');
    assert.equal(src.match(/const PROCESSOR_NAME = '([^']+)'/)?.[1], PROCESSOR.RECORDER);
    assert.match(src, /registerProcessor\(PROCESSOR_NAME,/);
    assert.doesNotMatch(src, /console\.log/);
  });
});
