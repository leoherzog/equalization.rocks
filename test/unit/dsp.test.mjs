// Unit tests for S2 dsp: node --test test/unit/dsp.test.mjs (ARCHITECTURE.md §12 S2, §2.6).
// The mel reference comparison reads $SESSION_REFDATA/{mel-filterbank.bin, mel-fb.json} and is
// skipped with a warning when SESSION_REFDATA is unset.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { getFFT, getRealFFT, RealFFT, powerSpectrum } from '../../js/dsp/fft.js';
import { hann, hamming, kaiser, besselI0 } from '../../js/dsp/window.js';
import {
  decimate2, decimate2Taps, decimate2Response, monoMean, DECIMATE2_TAPS, DECIMATE2_FC, DECIMATE2_BETA,
} from '../../js/dsp/resample.js';
import { melFilterbank, hzToMel, melToHz } from '../../js/dsp/mel.js';
import { encodeWav, decodeWav } from '../../js/dsp/wav.js';
import {
  median, mad, percentile, RunningPercentile, ema, emaAlpha, linregSlope, snrDb, rmsDb, DB_FLOOR,
} from '../../js/dsp/stats.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MODULES = ['js/dsp/fft.js', 'js/dsp/window.js', 'js/dsp/resample.js', 'js/dsp/mel.js', 'js/dsp/wav.js', 'js/dsp/stats.js'];

/** Deterministic PRNG (mulberry32) → [0, 1). */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Random signal in [−1, 1). */
function noise(n, seed, Type = Float32Array) {
  const r = rng(seed);
  const x = new Type(n);
  for (let i = 0; i < n; i++) x[i] = 2 * r() - 1;
  return x;
}

const maxAbsDiff = (a, b, n = Math.min(a.length, b.length)) => {
  let m = 0;
  for (let i = 0; i < n; i++) m = Math.max(m, Math.abs(a[i] - b[i]));
  return m;
};
const db = (x) => 20 * Math.log10(x);
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

// =============================================================================================
describe('module purity', () => {
  test('every dsp module imports in Node with DOM and Web Audio globals trapped', () => {
    const trapped = ['window', 'document', 'navigator', 'location', 'localStorage', 'sessionStorage', 'self',
      'AudioContext', 'OfflineAudioContext', 'AudioWorkletNode', 'AudioBuffer', 'Worker', 'indexedDB', 'fetch', 'performance'];
    const urls = MODULES.map((m) => new URL(m, `file://${ROOT}/`).href);
    const code = `
      for (const name of ${JSON.stringify(trapped)}) {
        Object.defineProperty(globalThis, name, { configurable: true, get() { throw new Error('touched ' + name + ' at import time'); } });
      }
      const out = [];
      for (const u of ${JSON.stringify(urls)}) { const m = await import(u); out.push(Object.keys(m).length); }
      process.stdout.write(JSON.stringify(out));
    `;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
    assert.equal(r.status, 0, r.stderr);
    const counts = JSON.parse(r.stdout);
    assert.equal(counts.length, MODULES.length);
    for (const c of counts) assert.ok(c > 0);
  });

  test('no console.log in shipped dsp code', () => {
    for (const m of MODULES) assert.doesNotMatch(readFileSync(path.join(ROOT, m), 'utf8'), /console\.log/, m);
  });
});

// =============================================================================================
describe('window.js', () => {
  test('periodic and symmetric Hann', () => {
    const w = hann(8);
    const want = [0, 0.1464466094067262, 0.5, 0.8535533905932737, 1, 0.8535533905932737, 0.5, 0.1464466094067262];
    assert.ok(w instanceof Float64Array);
    assert.ok(maxAbsDiff(w, want) < 1e-15);
    assert.ok(maxAbsDiff(hann(5, { periodic: false }), [0, 0.5, 1, 0.5, 0]) < 1e-15);
    assert.deepEqual(Array.from(hann(1)), [1]);
  });

  test('Hamming (torch coefficients)', () => {
    const w = hamming(8);
    assert.ok(Math.abs(w[0] - 0.08) < 1e-15);
    assert.ok(Math.abs(w[4] - 1) < 1e-15);
    assert.ok(maxAbsDiff(hamming(5, { periodic: false }), [0.08, 0.54, 1, 0.54, 0.08]) < 1e-15);
  });

  test('Kaiser matches numpy.kaiser, and besselI0 matches scipy.special.i0', () => {
    // numpy 2.5.5: np.kaiser(9, 12), np.kaiser(8, 5); scipy 1.18.1: scipy.special.i0.
    const k9 = [5.2773441320097665e-05, 0.021278376581138674, 0.2156727447589671, 0.6945160085071692, 1.0,
      0.6945160085071692, 0.2156727447589671, 0.021278376581138674, 5.2773441320097665e-05];
    const k8 = [0.036710892271286676, 0.2706944178894165, 0.6517382352453626, 0.9552473164564366,
      0.9552473164564366, 0.6517382352453626, 0.2706944178894165, 0.036710892271286676];
    for (let i = 0; i < 9; i++) assert.ok(Math.abs(kaiser(9, 12)[i] / k9[i] - 1) < 1e-12, `kaiser(9,12)[${i}]`);
    for (let i = 0; i < 8; i++) assert.ok(Math.abs(kaiser(8, 5)[i] / k8[i] - 1) < 1e-12, `kaiser(8,5)[${i}]`);
    const i0 = [[0, 1.0], [1, 1.2660658777520082], [5, 27.239871823604442], [12, 18948.92534929631], [30, 781672297823.9775]];
    for (const [x, v] of i0) assert.ok(Math.abs(besselI0(x) / v - 1) < 1e-13, `I0(${x})`);
    const k = kaiser(255, 12);
    assert.equal(k[127], 1);
    for (let i = 0; i < 127; i++) assert.equal(k[i], k[254 - i]);
  });

  test('windows are cached per (kind, length, options)', () => {
    assert.equal(hann(1024), hann(1024));
    assert.notEqual(hann(1024), hann(1024, { periodic: false }));
    assert.equal(kaiser(255, 12), kaiser(255, 12));
    assert.notEqual(kaiser(255, 12), kaiser(255, 8));
    assert.throws(() => hann(0), RangeError);
    assert.throws(() => hamming(2.5), RangeError);
    assert.throws(() => kaiser(10, -1), RangeError);
  });
});

// =============================================================================================
describe('fft.js', () => {
  /** Naive DFT of a real signal, bins 0 … n/2, in float64. */
  function naiveDft(x) {
    const n = x.length;
    const cos = new Float64Array(n);
    const sin = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      cos[i] = Math.cos((2 * Math.PI * i) / n);
      sin[i] = Math.sin((2 * Math.PI * i) / n);
    }
    const re = new Float64Array(n / 2 + 1);
    const im = new Float64Array(n / 2 + 1);
    for (let k = 0; k <= n / 2; k++) {
      let a = 0;
      let b = 0;
      for (let t = 0, idx = 0; t < n; t++, idx = (idx + k) % n) {
        a += x[t] * cos[idx];
        b -= x[t] * sin[idx];
      }
      re[k] = a;
      im[k] = b;
    }
    return { re, im };
  }

  test('getFFT is cached and validates sizes', () => {
    assert.equal(getFFT(1024), getFFT(1024));
    assert.equal(getRealFFT(2048), getRealFFT(2048));
    assert.throws(() => getFFT(1000), RangeError);
    assert.throws(() => new RealFFT(2), RangeError);
    assert.throws(() => new RealFFT(3000), RangeError);
  });

  for (const n of [512, 1024, 2048, 4096]) {
    test(`RealFFT n = ${n}: round trip < 1e-6, agreement with a naive DFT < 1e-4`, (t) => {
      const fft = new RealFFT(n);
      assert.equal(fft.nBins, n / 2 + 1);
      const x = noise(n, n);
      const re = new Float64Array(n / 2 + 1);
      const im = new Float64Array(n / 2 + 1);
      fft.forward(x, re, im);
      const ref = naiveDft(x);
      const dftErr = Math.max(maxAbsDiff(re, ref.re), maxAbsDiff(im, ref.im));
      assert.ok(dftErr < 1e-4, `DFT error ${dftErr}`);
      const y = fft.inverse(re, im, new Float64Array(n));
      const rtErr = maxAbsDiff(x, y);
      assert.ok(rtErr < 1e-6, `round trip error ${rtErr}`);
      // Float32 spectrum and output buffers.
      const re32 = new Float32Array(n / 2 + 1);
      const im32 = new Float32Array(n / 2 + 1);
      fft.forward(x, re32, im32);
      const y32 = fft.inverse(re32, im32, new Float32Array(n));
      const rt32 = maxAbsDiff(x, y32);
      assert.ok(rt32 < 1e-6, `float32 round trip error ${rt32}`);
      t.diagnostic(`n=${n}: |FFT − DFT| max ${dftErr.toExponential(2)}, round trip ${rtErr.toExponential(2)} (f64), ${rt32.toExponential(2)} (f32)`);
    });
  }

  test('inverse matches a naive Hermitian inverse DFT (imag of DC and Nyquist ignored)', () => {
    for (const n of [4, 8, 64, 1024]) {
      const r = rng(77 + n);
      const h = n / 2;
      const re = new Float64Array(h + 1);
      const im = new Float64Array(h + 1);
      for (let k = 0; k <= h; k++) {
        re[k] = 2 * r() - 1;
        im[k] = 2 * r() - 1; // im[0], im[h] must be ignored
      }
      const y = new RealFFT(n).inverse(re, im);
      for (let t = 0; t < n; t++) {
        let s = re[0] + (t % 2 ? -re[h] : re[h]);
        for (let k = 1; k < h; k++) {
          const w = (2 * Math.PI * k * t) / n;
          s += 2 * (re[k] * Math.cos(w) - im[k] * Math.sin(w));
        }
        assert.ok(Math.abs(y[t] - s / n) < 1e-12, `n=${n} t=${t}`);
      }
    }
  });

  test('small sizes agree with the naive DFT', () => {
    for (const n of [4, 8, 16, 32]) {
      const x = noise(n, 5 * n, Float64Array);
      const { re, im } = new RealFFT(n).forward(x);
      const ref = naiveDft(x);
      assert.ok(Math.max(maxAbsDiff(re, ref.re), maxAbsDiff(im, ref.im)) < 1e-12, `n=${n}`);
    }
  });

  test('powerSpectrum: full-scale bin-centred sine reads 1.0 with scale 1/(Σw/2)² [GF §2.1]', () => {
    const n = 2048;
    const w = hann(n);
    let sw = 0;
    for (let i = 0; i < n; i++) sw += w[i];
    const k0 = 100;
    const x = new Float32Array(n);
    for (let t = 0; t < n; t++) x[t] = Math.sin((2 * Math.PI * k0 * t) / n + 0.3);
    const p = powerSpectrum(x, w, undefined, 1 / (sw / 2) ** 2);
    assert.ok(p instanceof Float32Array);
    assert.equal(p.length, n / 2 + 1);
    assert.ok(Math.abs(p[k0] - 1) < 1e-6, `peak ${p[k0]}`);
    assert.ok(Math.abs(p[k0 + 1] - 0.25) < 1e-6 && Math.abs(p[k0 - 1] - 0.25) < 1e-6, 'Hann side bins');
    // Same numbers as the forward transform of the windowed frame.
    const xw = new Float64Array(n);
    for (let t = 0; t < n; t++) xw[t] = x[t] * w[t];
    const { re, im } = new RealFFT(n).forward(xw);
    const q = new Float64Array(n / 2 + 1);
    powerSpectrum(x, w, q, 3);
    for (let k = 0; k <= n / 2; k++) assert.ok(Math.abs(q[k] - 3 * (re[k] ** 2 + im[k] ** 2)) < 1e-9 * (1 + q[k]));
    // GF pseudocode form powerSpectrum(frame, window, scale).
    const g = powerSpectrum(x, w, 3);
    assert.equal(g.length, n / 2 + 1);
    for (let k = 0; k <= n / 2; k++) assert.ok(Math.abs(g[k] - q[k]) <= 1e-6 * (1 + q[k]));
    // Rectangular window.
    const r = powerSpectrum(x, null);
    assert.equal(r.length, n / 2 + 1);
    assert.ok(Math.abs(r[k0] - (n / 2) ** 2) / (n / 2) ** 2 < 1e-6);
    assert.throws(() => powerSpectrum(new Float32Array(100), w), RangeError);
  });
});

// =============================================================================================
describe('resample.js', () => {
  /** |H(f)| computed directly from the taps, as a complex sum (no symmetry assumed). */
  function responseFromTaps(h, f, fs = 44100) {
    let a = 0;
    let b = 0;
    for (let k = 0; k < h.length; k++) {
      const w = (2 * Math.PI * f * (k - 127)) / fs;
      a += h[k] * Math.cos(w);
      b -= h[k] * Math.sin(w);
    }
    return Math.hypot(a, b);
  }

  test('taps: 255, fc 0.24, β 12, symmetric, unit DC gain, peak at the centre', () => {
    const h = decimate2Taps();
    assert.equal(DECIMATE2_TAPS, 255);
    assert.equal(DECIMATE2_FC, 0.24);
    assert.equal(DECIMATE2_BETA, 12);
    assert.equal(h.length, 255);
    let s = 0;
    let arg = 0;
    for (let k = 0; k < 255; k++) {
      s += h[k];
      if (h[k] > h[arg]) arg = k;
    }
    assert.ok(Math.abs(s - 1) < 1e-12, `Σh = ${s}`);
    assert.equal(arg, 127);
    for (let k = 0; k < 127; k++) assert.equal(h[k], h[254 - k]);
    // h[k] ∝ 2fc·sinc(2fc(k − 127))·kaiser(255, 12)[k]
    const w = kaiser(255, 12);
    const raw = (k) => (k === 127 ? 0.48 : (0.48 * Math.sin(Math.PI * 0.48 * (k - 127))) / (Math.PI * 0.48 * (k - 127))) * w[k];
    let rs = 0;
    for (let k = 0; k < 255; k++) rs += raw(k);
    for (let k = 0; k < 255; k++) assert.ok(Math.abs(h[k] - raw(k) / rs) < 1e-15, `tap ${k}`);
  });

  test('frequency response: |ripple| ≤ 0.01 dB at 1, 9, 10 kHz; ≤ −100 dB at 11.5 and 12 kHz', (t) => {
    const h = decimate2Taps();
    const out = {};
    for (const f of [1000, 9000, 10000]) {
      const g = db(responseFromTaps(h, f));
      out[f] = g;
      assert.ok(Math.abs(g) <= 0.01, `${f} Hz: ${g} dB`);
    }
    for (const f of [11500, 12000]) {
      const g = db(responseFromTaps(h, f));
      out[f] = g;
      assert.ok(g <= -100, `${f} Hz: ${g} dB`);
    }
    // Stronger: the whole pass band to 10 kHz and the whole stop band from 11.5 kHz (10 Hz grid).
    let ripple = 0;
    for (let f = 0; f <= 10000; f += 10) ripple = Math.max(ripple, Math.abs(db(responseFromTaps(h, f))));
    let stop = -Infinity;
    for (let f = 11500; f <= 22050; f += 10) stop = Math.max(stop, db(responseFromTaps(h, f)));
    assert.ok(ripple <= 0.01, `pass-band ripple ${ripple} dB`);
    assert.ok(stop <= -100, `stop band ${stop} dB`);
    const at11025 = db(responseFromTaps(h, 11025));
    // decimate2Response agrees with the direct computation.
    for (const f of [0, 1000, 10000, 11025, 12000]) {
      assert.ok(Math.abs(decimate2Response(f) - responseFromTaps(h, f)) < 1e-12, `decimate2Response(${f})`);
    }
    t.diagnostic(`dB at 1k ${out[1000].toFixed(6)}, 9k ${out[9000].toFixed(6)}, 10k ${out[10000].toFixed(6)}, ` +
      `11.025k ${at11025.toFixed(2)}, 11.5k ${out[11500].toFixed(1)}, 12k ${out[12000].toFixed(1)}; ` +
      `max ripple 0–10 kHz ${ripple.toFixed(6)} dB; max 11.5–22.05 kHz ${stop.toFixed(1)} dB`);
  });

  test('a filtered 1 kHz sine keeps its amplitude within 0.01 dB and its phase (zero phase)', (t) => {
    const n = 2 * 44100;
    const x = new Float32Array(n);
    for (let i = 0; i < n; i++) x[i] = Math.sin((2 * Math.PI * 1000 * i) / 44100);
    const y = decimate2(x);
    // Output sample i is input time 2i, i.e. phase 2π·1000·i/22050. Project 20 whole periods (441 samples)
    // ×10 well inside the signal.
    const i0 = 1000;
    const N = 4410;
    let a = 0;
    let b = 0;
    for (let i = i0; i < i0 + N; i++) {
      const ph = (2 * Math.PI * 1000 * i) / 22050;
      a += y[i] * Math.sin(ph);
      b += y[i] * Math.cos(ph);
    }
    a *= 2 / N;
    b *= 2 / N;
    const ampDb = db(Math.hypot(a, b));
    const phase = Math.atan2(b, a);
    assert.ok(Math.abs(ampDb) <= 0.01, `amplitude ${ampDb} dB`);
    assert.ok(Math.abs(phase) < 1e-4, `phase ${phase} rad`);
    t.diagnostic(`1 kHz amplitude ${ampDb.toExponential(2)} dB, phase ${phase.toExponential(2)} rad`);
  });

  test('impulse peak at index 0 (zero phase); impulses at even indices map to i = n/2', () => {
    const x = new Float32Array(1000);
    x[0] = 1;
    const y = decimate2(x);
    let arg = 0;
    for (let i = 1; i < y.length; i++) if (Math.abs(y[i]) > Math.abs(y[arg])) arg = i;
    assert.equal(arg, 0);
    assert.equal(y[0], Math.fround(decimate2Taps()[127]));
    const x2 = new Float32Array(1000);
    x2[400] = 1;
    const y2 = decimate2(x2);
    let arg2 = 0;
    for (let i = 1; i < y2.length; i++) if (Math.abs(y2[i]) > Math.abs(y2[arg2])) arg2 = i;
    assert.equal(arg2, 200);
  });

  test('output length is ceil(n/2)', () => {
    for (const n of [0, 1, 2, 3, 4, 127, 128, 253, 254, 255, 256, 257, 1001, 44101]) {
      const y = decimate2(new Float32Array(n));
      assert.ok(y instanceof Float32Array);
      assert.equal(y.length, Math.ceil(n / 2), `n=${n}`);
    }
  });

  test('equals the direct form y[i] = Σ h[k]·x[2i + k − 127] (zeros outside x), edges included', () => {
    const h = decimate2Taps();
    for (const n of [1, 5, 100, 300, 1001]) {
      const x = noise(n, 1000 + n);
      const y = decimate2(x);
      for (let i = 0; i < y.length; i++) {
        let s = 0;
        for (let k = 0; k < 255; k++) {
          const j = 2 * i + k - 127;
          if (j >= 0 && j < n) s += h[k] * x[j];
        }
        assert.ok(Math.abs(y[i] - s) <= 1e-7 * (1 + Math.abs(s)), `n=${n} i=${i}: ${y[i]} vs ${s}`);
      }
    }
  });

  test('monoMean: (L + R)/2, mono copy, mean of N, SAB input gives a non-shared output', () => {
    const L = noise(1000, 1);
    const R = noise(1000, 2);
    const m = monoMean([L, R]);
    for (let i = 0; i < 1000; i++) assert.equal(m[i], Math.fround((L[i] + R[i]) / 2));
    const c = monoMean([L]);
    assert.notEqual(c, L);
    assert.deepEqual(c, L);
    const T = noise(1000, 3);
    const m3 = monoMean([L, R, T]);
    for (let i = 0; i < 1000; i++) assert.ok(Math.abs(m3[i] - (L[i] + R[i] + T[i]) / 3) < 1e-7);
    const sab = new Float32Array(new SharedArrayBuffer(4000));
    sab.set(L);
    const ms = monoMean([sab, sab]);
    assert.ok(!(ms.buffer instanceof SharedArrayBuffer));
    assert.deepEqual(ms, L);
    assert.throws(() => monoMean([L, new Float32Array(999)]), RangeError);
    assert.throws(() => monoMean([]), RangeError);
  });
});

// =============================================================================================
describe('mel.js', () => {
  test('hzToMel / melToHz (HTK and Slaney)', () => {
    assert.ok(Math.abs(hzToMel(700, 'htk') - 2595 * Math.log10(2)) < 1e-9);
    assert.ok(Math.abs(hzToMel(1000, 'slaney') - 15) < 1e-12);
    assert.ok(Math.abs(hzToMel(500, 'slaney') - 7.5) < 1e-12);
    for (const scale of ['htk', 'slaney']) {
      for (const f of [0, 30, 440, 999, 1000, 1001, 5000, 11025]) {
        assert.ok(Math.abs(melToHz(hzToMel(f, scale), scale) - f) < 1e-9, `${scale} ${f}`);
      }
    }
    assert.throws(() => hzToMel(100, 'mel'), RangeError);
  });

  test('layout [nFreqs × nMels], triangles, and agreement with a float64 restatement', () => {
    for (const [o, tol] of [
      [{ nFreqs: 513, fMin: 30, fMax: 11000, nMels: 128, sampleRate: 22050, scale: 'slaney' }, 2e-5],
      [{ nFreqs: 513, fMin: 0, fMax: 11025, nMels: 64, sampleRate: 22050, scale: 'htk' }, 2e-5],
    ]) {
      const fb = melFilterbank(o);
      assert.ok(fb instanceof Float32Array);
      assert.equal(fb.length, o.nFreqs * o.nMels);
      // float64 restatement of torchaudio melscale_fbanks
      const freqs = Array.from({ length: o.nFreqs }, (_, f) => (f * Math.floor(o.sampleRate / 2)) / (o.nFreqs - 1));
      const m0 = hzToMel(o.fMin, o.scale);
      const m1 = hzToMel(o.fMax, o.scale);
      const pts = Array.from({ length: o.nMels + 2 }, (_, i) => melToHz(m0 + ((m1 - m0) * i) / (o.nMels + 1), o.scale));
      let err = 0;
      for (let m = 0; m < o.nMels; m++) {
        let peak = 0;
        for (let f = 0; f < o.nFreqs; f++) {
          const v = Math.max(0, Math.min((freqs[f] - pts[m]) / (pts[m + 1] - pts[m]), (pts[m + 2] - freqs[f]) / (pts[m + 2] - pts[m + 1])));
          err = Math.max(err, Math.abs(fb[f * o.nMels + m] - v));
          peak = Math.max(peak, fb[f * o.nMels + m]);
        }
        assert.ok(peak > 0 && peak <= 1, `filter ${m} peak ${peak}`);
      }
      assert.ok(err < tol, `${o.scale}: ${err}`);
    }
    const s = melFilterbank({ nFreqs: 513, fMin: 30, fMax: 11000, nMels: 128, sampleRate: 22050, scale: 'slaney' });
    for (let m = 0; m < 128; m++) assert.equal(s[m], 0, 'bin 0 (0 Hz) is below fMin = 30 Hz');
    const n = melFilterbank({ nFreqs: 513, fMin: 30, fMax: 11000, nMels: 128, sampleRate: 22050, scale: 'slaney', norm: 'slaney' });
    assert.ok(n.some((v, i) => v !== s[i]));
    assert.throws(() => melFilterbank({ nFreqs: 513, fMin: 0, fMax: 11025, nMels: 64, sampleRate: 22050, scale: 'x' }), RangeError);
  });

  const REF = process.env.SESSION_REFDATA;
  const REF_FILES = {
    'mel-filterbank.bin': '1ee975d96f44ccf2c3bfe37825c1c1f0b089f5703c7a12a84b1f0a3bce004533',
    'mel-fb.json': 'e7a004684f02b06c184732d25548cfcb4562a5537e70e301d3d5509b449e37e9',
  };
  const refSkip = REF ? false : 'SESSION_REFDATA is unset';
  if (!REF) console.warn('dsp.test.mjs: SESSION_REFDATA is unset; skipping the mel reference comparisons');

  test('reference files are present with the pinned SHA-256', { skip: refSkip }, () => {
    for (const [name, want] of Object.entries(REF_FILES)) {
      const p = path.join(REF, name);
      assert.ok(existsSync(p), `missing ${p}`);
      assert.equal(sha256(readFileSync(p)), want, name);
    }
    assert.equal(readFileSync(path.join(REF, 'mel-filterbank.bin')).byteLength, 262656);
  });

  test('slaney (513, 30, 11000, 128) matches mel-filterbank.bin within 2e-5', { skip: refSkip }, (t) => {
    const b = readFileSync(path.join(REF, 'mel-filterbank.bin'));
    assert.equal(b.byteLength, 513 * 128 * 4);
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const ref = new Float32Array(513 * 128);
    for (let i = 0; i < ref.length; i++) ref[i] = dv.getFloat32(4 * i, true);
    for (const fma of [false, true]) {
      const fb = melFilterbank({ nFreqs: 513, fMin: 30, fMax: 11000, nMels: 128, sampleRate: 22050, scale: 'slaney', fma });
      let err = 0;
      let diff = 0;
      for (let i = 0; i < ref.length; i++) {
        const d = Math.abs(fb[i] - ref[i]);
        err = Math.max(err, d);
        if (d) diff++;
      }
      assert.ok(err <= 2e-5, `fma=${fma}: max |Δ| ${err}`);
      // The float32 emulation reproduces this file bit-exactly with unfused linspace (mel.js header).
      if (!fma) assert.equal(diff, 0, 'fma=false should reproduce mel-filterbank.bin bit-exactly');
      t.diagnostic(`slaney fma=${fma}: max |Δ| ${err.toExponential(2)}, ${diff} of ${ref.length} entries differ`);
    }
  });

  test('HTK (513, 0, 11025, 64) matches mel-fb.json within 1e-5', { skip: refSkip }, (t) => {
    const { fb: ref } = JSON.parse(readFileSync(path.join(REF, 'mel-fb.json'), 'utf8')); // [64][513]
    assert.equal(ref.length, 64);
    assert.equal(ref[0].length, 513);
    for (const fma of [false, true]) {
      const fb = melFilterbank({ nFreqs: 513, fMin: 0, fMax: 11025, nMels: 64, sampleRate: 22050, scale: 'htk', fma });
      let err = 0;
      let diff = 0;
      for (let m = 0; m < 64; m++) {
        for (let f = 0; f < 513; f++) {
          const d = Math.abs(fb[f * 64 + m] - ref[m][f]);
          err = Math.max(err, d);
          if (d) diff++;
        }
      }
      assert.ok(err <= 1e-5, `fma=${fma}: max |Δ| ${err}`);
      // ... and this one with fused linspace.
      if (fma) assert.equal(diff, 0, 'fma=true should reproduce mel-fb.json bit-exactly');
      t.diagnostic(`htk fma=${fma}: max |Δ| ${err.toExponential(2)}, ${diff} of ${64 * 513} entries differ`);
    }
  });
});

// =============================================================================================
describe('wav.js', () => {
  test('PCM16 stereo round trip within 0.5/32767', () => {
    const n = 5000;
    const L = noise(n, 11);
    const R = noise(n, 12);
    const special = [0, 1, -1, 0.5, -0.5, 32767 / 32768, -32768 / 32768, 1e-6, 1.5, -1.5];
    special.forEach((v, i) => { L[i] = v; });
    const buf = encodeWav([L, R], 44100, { format: 'pcm16' });
    assert.ok(buf instanceof ArrayBuffer);
    assert.equal(buf.byteLength, 44 + n * 4);
    const v = new DataView(buf);
    assert.equal(v.getUint32(4, true), buf.byteLength - 8);
    assert.equal(v.getUint16(20, true), 1);
    assert.equal(v.getUint16(22, true), 2);
    assert.equal(v.getUint32(24, true), 44100);
    assert.equal(v.getUint32(28, true), 44100 * 4);
    assert.equal(v.getUint16(32, true), 4);
    assert.equal(v.getUint16(34, true), 16);
    assert.equal(v.getUint32(40, true), n * 4);
    const d = decodeWav(buf);
    assert.equal(d.sampleRate, 44100);
    assert.equal(d.channels.length, 2);
    assert.ok(d.channels[0] instanceof Float32Array);
    for (const [src, out] of [[L, d.channels[0]], [R, d.channels[1]]]) {
      for (let i = 0; i < n; i++) {
        const want = Math.max(-1, Math.min(1, src[i]));
        assert.ok(Math.abs(out[i] - want) <= 0.5 / 32767 + 1e-9, `i=${i}: ${src[i]} → ${out[i]}`);
      }
    }
    assert.equal(d.channels[0][1], 1);
    assert.equal(d.channels[0][2], -1);
  });

  test('PCM16 uses Chrome decodeAudioData scaling: v/32767 for v ≥ 0, v/32768 for v < 0', () => {
    const ints = [0, 32767, -32768, 16384, -16384, 1, -1];
    const buf = encodeWav([new Float32Array(ints.length)], 44100, { format: 'pcm16' });
    const v = new DataView(buf);
    ints.forEach((x, i) => v.setInt16(44 + 2 * i, x, true));
    assert.deepEqual(Array.from(decodeWav(buf).channels[0]),
      [0, 1, -1, 16384 / 32767, -0.5, 1 / 32767, -1 / 32768].map(Math.fround));
    // encoding is the exact inverse
    const enc = new DataView(encodeWav([Float32Array.from([1, -1, 16384 / 32767, -0.5, 2, -2, NaN])], 44100));
    assert.deepEqual([0, 1, 2, 3, 4, 5, 6].map((i) => enc.getInt16(44 + 2 * i, true)), [32767, -32768, 16384, -16384, 32767, -32768, 0]);
  });

  test('decodes float32 (format 3) with a 16-byte fmt chunk and no fact chunk', () => {
    const fmt = new Uint8Array(16);
    const fv = new DataView(fmt.buffer);
    fv.setUint16(0, 3, true);
    fv.setUint16(2, 2, true);
    fv.setUint32(4, 44100, true);
    fv.setUint32(8, 44100 * 8, true);
    fv.setUint16(12, 8, true);
    fv.setUint16(14, 32, true);
    const vals = [0.25, -0.5, 1.5, -2];
    const data = new Uint8Array(16);
    vals.forEach((x, i) => new DataView(data.buffer).setFloat32(4 * i, x, true));
    const d = decodeWav(riff([['fmt ', fmt], ['data', data]]));
    assert.equal(d.sampleRate, 44100);
    assert.deepEqual(Array.from(d.channels[0]), [0.25, 1.5]);
    assert.deepEqual(Array.from(d.channels[1]), [-0.5, -2]);
  });

  test('float32 round trip is exact (mono, 22,050 Hz)', () => {
    const x = noise(3001, 21);
    x[0] = 1.75;
    x[1] = -3;
    const buf = encodeWav([x], 22050, { format: 'float32' });
    assert.equal(buf.byteLength, 58 + 3001 * 4);
    const v = new DataView(buf);
    assert.equal(v.getUint16(20, true), 3);
    assert.equal(v.getUint32(16, true), 18);
    assert.equal(String.fromCharCode(...new Uint8Array(buf, 38, 4)), 'fact');
    assert.equal(v.getUint32(46, true), 3001);
    const d = decodeWav(buf);
    assert.equal(d.sampleRate, 22050);
    assert.equal(d.channels.length, 1);
    assert.deepEqual(d.channels[0], x);
  });

  test('decodes a Node Buffer view with a non-zero byteOffset', () => {
    const x = noise(100, 31);
    const wav = new Uint8Array(encodeWav([x, x], 48000, { format: 'float32' }));
    const big = Buffer.alloc(wav.length + 13);
    big.set(wav, 13);
    const d = decodeWav(big.subarray(13));
    assert.equal(d.sampleRate, 48000);
    assert.deepEqual(d.channels[1], x);
  });

  /** Build a WAV by hand from chunks. */
  function riff(chunks) {
    const parts = [];
    for (const [tag, body] of chunks) {
      const h = new Uint8Array(8);
      new DataView(h.buffer).setUint32(4, body.length, true);
      for (let i = 0; i < 4; i++) h[i] = tag.charCodeAt(i);
      parts.push(h, body);
      if (body.length & 1) parts.push(new Uint8Array(1));
    }
    const len = parts.reduce((s, p) => s + p.length, 4);
    const out = new Uint8Array(8 + len);
    const v = new DataView(out.buffer);
    out.set([82, 73, 70, 70], 0);
    v.setUint32(4, len, true);
    out.set([87, 65, 86, 69], 8);
    let o = 12;
    for (const p of parts) {
      out.set(p, o);
      o += p.length;
    }
    return out;
  }

  test('decodes PCM24 in WAVE_FORMAT_EXTENSIBLE after an odd-sized chunk', () => {
    const vals = [0, 8388607, -8388608, 1, -1, 4194304];
    const nCh = 2;
    const fmt = new Uint8Array(40);
    const fv = new DataView(fmt.buffer);
    fv.setUint16(0, 0xfffe, true);
    fv.setUint16(2, nCh, true);
    fv.setUint32(4, 96000, true);
    fv.setUint32(8, 96000 * 6, true);
    fv.setUint16(12, 6, true);
    fv.setUint16(14, 24, true);
    fv.setUint16(16, 22, true);
    fv.setUint16(18, 24, true);
    fv.setUint32(20, 3, true);
    fv.setUint16(24, 1, true); // KSDATAFORMAT_SUBTYPE_PCM
    const data = new Uint8Array(vals.length * 3);
    vals.forEach((s, i) => {
      const u = s & 0xffffff;
      data[3 * i] = u & 255;
      data[3 * i + 1] = (u >> 8) & 255;
      data[3 * i + 2] = (u >> 16) & 255;
    });
    const wav = riff([['fmt ', fmt], ['LIST', new Uint8Array(5)], ['data', data]]);
    const d = decodeWav(wav);
    assert.equal(d.sampleRate, 96000);
    assert.equal(d.channels.length, 2);
    assert.deepEqual(Array.from(d.channels[0]), [0, -8388608, -1].map((s) => Math.fround(s / 8388608)));
    assert.deepEqual(Array.from(d.channels[1]), [8388607, 1, 4194304].map((s) => Math.fround(s / 8388608)));
  });

  test('clamps an oversized data length to the file and rejects unsupported formats', () => {
    const x = noise(10, 41);
    const buf = encodeWav([x], 8000, { format: 'pcm16' });
    new DataView(buf).setUint32(40, 0xffffffff, true);
    assert.equal(decodeWav(buf).channels[0].length, 10);
    const fmt8 = new Uint8Array(16);
    const v = new DataView(fmt8.buffer);
    v.setUint16(0, 1, true);
    v.setUint16(2, 1, true);
    v.setUint32(4, 8000, true);
    v.setUint32(8, 8000, true);
    v.setUint16(12, 1, true);
    v.setUint16(14, 8, true);
    assert.throws(() => decodeWav(riff([['fmt ', fmt8], ['data', new Uint8Array(4)]])), /unsupported/);
    assert.throws(() => decodeWav(new ArrayBuffer(44)), /RIFF/);
    assert.throws(() => encodeWav([x, new Float32Array(9)], 8000), RangeError);
    assert.throws(() => encodeWav([x], 8000, { format: 'pcm24' }), RangeError);
  });
});

// =============================================================================================
describe('stats.js', () => {
  const A = [3.5, -1.25, 7, 0.5, 2, 9.75, 4, 4, -3, 11];

  test('percentile and median match numpy (linear), and do not modify the input', () => {
    // numpy 2.5.5: np.percentile(A, [0, 5, 25, 50, 95, 100]), np.median(A)
    const want = [[0, -3.0], [0.05, -2.2125], [0.25, 0.875], [0.5, 3.75], [0.95, 10.437499999999998], [1, 11.0]];
    const copy = A.slice();
    for (const [p, v] of want) assert.ok(Math.abs(percentile(A, p) - v) < 1e-12, `p=${p}`);
    assert.deepEqual(A, copy);
    assert.equal(median(A), 3.75);
    assert.equal(median([5, 1, 3]), 3);
    assert.ok(Number.isNaN(median([])));
    assert.ok(Number.isNaN(percentile(new Float32Array(0), 0.5)));
    assert.throws(() => percentile(A, 95), RangeError);
  });

  test('mad, ema, emaAlpha, linregSlope', () => {
    assert.equal(mad([1, 1, 2, 2, 4, 6, 9]), 1);
    assert.equal(ema(undefined, 5, 0.1), 5);
    assert.equal(ema(NaN, 5, 0.1), 5);
    assert.equal(ema(0, 1, 0.25), 0.25);
    assert.ok(Math.abs(emaAlpha(0.5, 0.02) - (1 - Math.exp(-0.04))) < 1e-15);
    const xs = Array.from({ length: 50 }, (_, i) => i * 0.1);
    assert.ok(Math.abs(linregSlope(xs, xs.map((x) => 3 * x + 1)) - 3) < 1e-12);
    assert.ok(Number.isNaN(linregSlope([1, 1, 1], [1, 2, 3])));
    assert.ok(Number.isNaN(linregSlope([1], [1])));
  });

  test('snrDb and rmsDb', () => {
    const n = 44100;
    const s = new Float32Array(n);
    for (let i = 0; i < n; i++) s[i] = Math.sin((2 * Math.PI * 441 * i) / n);
    assert.ok(Math.abs(rmsDb(s) - 10 * Math.log10(0.5)) < 1e-6, `${rmsDb(s)}`);
    assert.ok(Math.abs(rmsDb(s, 0, 100 * 10) - 10 * Math.log10(0.5)) < 1e-6, 'whole periods');
    assert.equal(rmsDb(new Float32Array(10)), DB_FLOOR);
    assert.equal(rmsDb(s, 10, 10), DB_FLOOR);
    const est = Float64Array.from(s, (v) => v * 1.01); // error = 0.01·s → SNR 40 dB
    assert.ok(Math.abs(snrDb(s, est) - 40) < 1e-6, `${snrDb(s, est)}`);
    assert.equal(snrDb(s, s), Infinity);
  });

  /** Exact percentile of the filled entries and the "one bin" check. */
  function checkRunning(rp, history, p, label) {
    const m = Math.min(history.length, rp.window);
    const exact = percentile(history.slice(history.length - m), p);
    const est = rp.value(p);
    const bins = Math.abs(Math.log(est / exact)) / Math.log(rp.binRatio);
    assert.ok(bins <= 1, `${label}: p${p * 100} est ${est} exact ${exact} (${bins.toFixed(3)} bins)`);
    return bins;
  }

  test('RunningPercentile: p95 within one bin of the sort-based p95 over filled entries, after 10 and 2,000 pushes', (t) => {
    const dists = {
      logUniform: (r) => 10 ** (-3 + 5 * r()),
      onsetLike: (r) => (r() < 0.8 ? 0.05 + 0.3 * r() : 1 + 8 * r() ** 3),
      uniform: (r) => 1e-3 + 20 * r(),
    };
    const report = [];
    for (const [name, gen] of Object.entries(dists)) {
      const r = rng(name.length * 977);
      const rp = new RunningPercentile();
      assert.equal(rp.window, 500);
      assert.equal(rp.bins, 512);
      const hist = [];
      let worst = 0;
      for (let i = 1; i <= 2000; i++) {
        const v = gen(r);
        hist.push(v);
        rp.push(v);
        if (i === 10 || i === 2000) {
          const b = checkRunning(rp, hist, 0.95, `${name} after ${i}`);
          report.push(`${name}@${i}: ${b.toFixed(2)} bins`);
          assert.equal(rp.filled, Math.min(i, 500));
          assert.equal(rp.count, i);
        }
        // every push, several percentiles
        for (const p of [0, 0.05, 0.5, 0.95, 1]) worst = Math.max(worst, checkRunning(rp, hist, p, `${name} push ${i}`));
      }
      report.push(`${name} worst over all pushes ${worst.toFixed(2)} bins`);
    }
    t.diagnostic(report.join('; '));
  });

  test('RunningPercentile: first push, seed(), clamping, empty and invalid input', () => {
    const rp = new RunningPercentile({ window: 4, bins: 64, logMin: 1e-2, logMax: 1e2 });
    assert.ok(Number.isNaN(rp.value(0.95)));
    rp.push(3);
    assert.ok(Math.abs(Math.log(rp.value(0.95) / 3)) <= Math.log(rp.binRatio));
    // seed keeps only the last `window` values and equals clear + push
    const vals = [0.5, 7, 20, 1, 2, 3];
    rp.seed(vals);
    const ref = new RunningPercentile({ window: 4, bins: 64, logMin: 1e-2, logMax: 1e2 });
    for (const v of [20, 1, 2, 3]) ref.push(v);
    for (const p of [0, 0.3, 0.5, 0.95, 1]) assert.equal(rp.value(p), ref.value(p));
    assert.equal(rp.filled, 4);
    assert.equal(rp.count, 6);
    // values outside [logMin, logMax] fall in the end bins
    assert.equal(rp.binOf(0), 0);
    assert.equal(rp.binOf(-5), 0);
    assert.equal(rp.binOf(NaN), 0);
    assert.equal(rp.binOf(1e9), 63);
    rp.seed([0, 0, 0, 0]);
    assert.ok(rp.value(0.95) >= 1e-2 && rp.value(0.95) <= 1e-2 * rp.binRatio);
    rp.clear();
    assert.equal(rp.filled, 0);
    assert.ok(Number.isNaN(rp.value(0.5)));
    assert.throws(() => rp.value(1.5), RangeError);
    assert.throws(() => new RunningPercentile({ window: 0 }), RangeError);
  });
});
