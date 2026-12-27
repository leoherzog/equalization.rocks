// Unit tests for separation DSP: node --test test/unit/separation-dsp.test.mjs
// (ARCHITECTURE.md §2.7, §5.3). Pure modules only; the models are replaced by deterministic
// fake sessions (pure functions of the segment input), so the segment loop, overlap-add, resume,
// parity and spot check run exactly as in the worker.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  reflectIndex, htdemucsSchedule, htdemucsWeight, scnetSchedule, scnetFade, scnetWeight, finalFrontier,
  SlidingAccumulator, transposePlane, HT_SEGMENT, SC_SEGMENT,
} from '../../js/separation/ola.js';
import { HT, HT_IO, HtIstft, specForSelfTest, trackStats, segmentInput, stemsFromFull, stemSnrDb } from '../../js/separation/htdemucs.js';
import { SC, SC_IO, stftSegment, istftSources, segmentInputScnet } from '../../js/separation/scnet.js';
import {
  separate, runParity, planFor, progressMatches, stemFloor, assertFinite, runOneSegment, segmentRange,
  SegmentRunner, GpuMismatchError, SeparationNaNError,
} from '../../js/separation/separator.js';
import { MixFile } from '../../js/separation/mix-file.js';
import * as policy from '../../js/separation/policy.js';
import { encodeS16, quantizeS16 } from '../../js/storage/pcm-file.js';
import { PCM_SCALE } from '../../js/contracts/constants.js';
import { STEMS_6, STEMS_4 } from '../../js/contracts/stems.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MODULES = ['js/separation/policy.js', 'js/separation/ola.js', 'js/separation/htdemucs.js',
  'js/separation/scnet.js', 'js/separation/separator.js', 'js/separation/mix-file.js'];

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

const maxAbsDiff = (a, b, from = 0, to = Math.min(a.length, b.length)) => {
  let m = 0;
  for (let i = from; i < to; i++) {
    const d = Math.abs(a[i] - b[i]);
    if (!(d <= m)) m = d; // NaN propagates
  }
  return m;
};

/** White noise in [−1, 1). */
function noise(n, seed) {
  const r = rng(seed);
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = 2 * r() - 1;
  return x;
}

/** A band-limited "music-like" signal: 40 random partials between 20 Hz and `fmax`. */
function tones(n, seed, fmax = 12000) {
  const r = rng(seed);
  const x = new Float32Array(n);
  for (let k = 0; k < 40; k++) {
    const f = 20 + r() * fmax;
    const ph = r() * 2 * Math.PI;
    const amp = 0.05 * r();
    const w = (2 * Math.PI * f) / 44100;
    for (let i = 0; i < n; i++) x[i] += amp * Math.sin(w * i + ph);
  }
  return x;
}

/** A stereo track on the int16 file grid (as the importer hands it to the separator, §5.1). */
function quantisedTrack(n, seed) {
  const r = rng(seed);
  const out = [new Float32Array(n), new Float32Array(n)];
  for (let c = 0; c < 2; c++) {
    let lp = 0;
    for (let i = 0; i < n; i++) {
      lp += 0.05 * (2 * r() - 1 - lp);
      const env = 0.5 + 0.5 * Math.sin((2 * Math.PI * i) / (44100 * (3 + c)));
      const v = 0.3 * env * Math.sin((2 * Math.PI * (110 + 55 * c) * i) / 44100) + 0.4 * lp + 0.02 * (2 * r() - 1);
      out[c][i] = quantizeS16(v) * PCM_SCALE;
    }
  }
  return out;
}

class FakeTensor {
  constructor(type, data, dims) {
    this.type = type;
    this.data = data;
    this.dims = dims;
  }
}
const fakeOrt = { Tensor: FakeTensor };

/** Counts runs in flight (the separator must never have two). */
function flightTracker() {
  return { inFlight: 0, max: 0, calls: 0 };
}

/**
 * A deterministic stand-in for the HTDemucs core graph: XT is a non-local function of the segment
 * (each output sample also depends on the mirrored sample of the segment), and Z holds a few low bins
 * derived from the input, so the iSTFT path runs too.
 * @param {{ perturb?: (call: number, XT: Float32Array, m: Float32Array) => void, nanAt?: number, quietStem?: number }} [o]
 *  `perturb` gets the call number (1-based), the time-branch output and the segment input
 *  `quietStem`: that source's outputs are scaled by 1e-3 (about −60 dB, a near-silent stem)
 */
function fakeHtSession({ perturb, nanAt, quietStem = -1 } = {}) {
  const fl = flightTracker();
  const { L, NB, NT } = HT;
  const plane = NB * NT;
  return {
    fl,
    inputNames: [HT_IO.input],
    outputNames: [HT_IO.spec, HT_IO.time],
    async run(feeds) {
      fl.calls++;
      fl.inFlight++;
      fl.max = Math.max(fl.max, fl.inFlight);
      const call = fl.calls;
      await new Promise((r) => setTimeout(r, 1));
      const m = feeds[HT_IO.input].data;
      assert.deepEqual(feeds[HT_IO.input].dims, [1, 2, L]);
      const XT = new Float32Array(6 * 2 * L);
      const Z = new Float32Array(6 * 2 * 2 * plane);
      for (let s = 0; s < 6; s++) {
        for (let c = 0; c < 2; c++) {
          const tb = (s * 2 + c) * L;
          const mb = c * L;
          const g = s === quietStem ? 1e-3 : 1;
          for (let i = 0; i < L; i++) XT[tb + i] = g * (0.3 * Math.sin((s + 1) * m[mb + i]) + 0.05 * m[mb + L - 1 - i]);
          const re = ((s * 2 + c) * 2) * plane;
          const im = re + plane;
          for (let f = 0; f < 6; f++) {
            for (let t = 2; t < NT - 2; t++) {
              Z[re + f * NT + t] = g * 0.01 * m[mb + t * 1000 + f * 7 + s];
              Z[im + f * NT + t] = g * 0.01 * m[mb + t * 1000 + f * 11 + 3 * s];
            }
          }
        }
      }
      if (perturb) perturb(call, XT, m);
      if (nanAt === call) XT[12345] = NaN;
      fl.inFlight--;
      return { [HT_IO.spec]: new FakeTensor('float32', Z, [1, 6, 2, 2, NB, NT]), [HT_IO.time]: new FakeTensor('float32', XT, [1, 6, 2, L]) };
    },
    async release() {},
  };
}

/** A deterministic stand-in for SCNet: each source is a mix of its channel's spectrum and the same spectrum with the frames reversed. */
function fakeScSession() {
  const fl = flightTracker();
  const { NB, NT } = SC;
  const plane = NB * NT;
  const a = [0.5, 0.3, 0.15, 0.05];
  const b = [0.02, 0.03, 0.04, 0.05];
  return {
    fl,
    inputNames: [SC_IO.input],
    outputNames: [SC_IO.output],
    async run(feeds) {
      fl.calls++;
      fl.inFlight++;
      fl.max = Math.max(fl.max, fl.inFlight);
      await new Promise((r) => setTimeout(r, 1));
      const X = feeds[SC_IO.input].data;
      assert.deepEqual(feeds[SC_IO.input].dims, [1, 4, NB, NT]);
      const Y = new Float32Array(16 * plane);
      for (let s = 0; s < 4; s++) {
        for (let c = 0; c < 2; c++) {
          for (let r = 0; r < 2; r++) {
            const src = (2 * c + r) * plane;
            const dst = (2 * (s * 2 + c) + r) * plane;
            for (let f = 0; f < NB; f++) {
              const o = f * NT;
              for (let t = 0; t < NT; t++) Y[dst + o + t] = a[s] * X[src + o + t] + b[s] * X[src + o + NT - 1 - t];
            }
          }
        }
      }
      fl.inFlight--;
      return { [SC_IO.output]: new FakeTensor('float32', Y, [1, 16, NB, NT]) };
    },
    async release() {},
  };
}

/** In-memory stand-ins for S16Writer that keep floats and record every written range. */
function memWriters(stems, N) {
  const w = {};
  for (const s of stems) {
    w[s] = {
      data: [new Float32Array(N), new Float32Array(N)],
      writes: [],
      writeRange(frame0, chans, n) {
        assert.ok(frame0 >= 0 && frame0 + n <= N, `range [${frame0}, ${frame0 + n}) outside [0, ${N})`);
        for (let c = 0; c < 2; c++) this.data[c].set(chans[c].subarray(0, n), frame0);
        this.writes.push([frame0, n]);
      },
    };
  }
  return w;
}

function maxDiffWriters(a, b, stems) {
  let m = 0;
  for (const s of stems) for (let c = 0; c < 2; c++) m = Math.max(m, maxAbsDiff(a[s].data[c], b[s].data[c]));
  return m;
}

function hasNaN(w, stems) {
  for (const s of stems) for (let c = 0; c < 2; c++) for (const v of w[s].data[c]) if (Number.isNaN(v)) return true;
  return false;
}

// =============================================================================================
describe('module purity', () => {
  test('every pure separation module imports in Node with DOM, Web Audio and worker globals trapped', () => {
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

  test('the Mixer\'s separation worker reaches only modules that load without JSON modules', () => {
    const reached = new Set();
    const visit = (file) => {
      if (reached.has(file)) return;
      reached.add(file);
      const src = readFileSync(path.join(ROOT, file), 'utf8');
      assert.doesNotMatch(src, /^\s*(?:import|export)\b[^;]*\bwith\s*\{/m, `${file} has import attributes`);
      for (const [, spec] of src.matchAll(/^\s*(?:import|export)\b[^;'"]*['"](\.{1,2}\/[^'"]+)['"]/gm)) {
        visit(path.posix.join(path.posix.dirname(file), spec));
      }
    };
    visit('separation-worker.js');
    assert.deepEqual([...reached].sort(), ['js/dsp/fft.js', 'js/dsp/window.js', 'js/separation/htdemucs.js', 'js/separation/ola.js',
      'separation-model.js', 'separation-runtime.js', 'separation-worker.js', 'shared/onnx-rewrite.js', 'vendor/fft.js/4.0.4/fft.mjs']);
  });

  test('no console.log in shipped separation code', () => {
    for (const m of [...MODULES, 'js/separation/backend.js', 'workers/separation-ops.js']) {
      assert.doesNotMatch(readFileSync(path.join(ROOT, m), 'utf8'), /console\.log/, m);
    }
  });
});

// =============================================================================================
describe('policy.js', () => {
  test('values of §2.7 and the policy helpers', () => {
    assert.equal(policy.MIN_GPU_BUFFER, 256 * 2 ** 20);
    assert.equal(policy.PARITY_MIN_SNR_DB, 40);
    assert.equal(policy.PARITY_REPEAT_MIN_SNR_DB, 60);
    assert.equal(policy.PARITY_GPU_RUNS, 3);
    assert.equal(policy.SPOT_CHECK_MIN_SNR_DB, 60);
    // Pinned so that the tolerance cannot loosen silently.
    assert.equal(policy.STEM_SNR_FLOOR_DB, 10);
    assert.equal(policy.HTDEMUCS_WEBGPU_OPT, 'disabled');
    assert.equal(policy.WASM_OPT, 'all');
    assert.ok(Number.isInteger(policy.ORT_THREADS) && policy.ORT_THREADS >= 1);
    assert.equal(policy.AUTO.webgpu, 'htdemucs6s');
    assert.ok(['htdemucs6s', 'scnet4'].includes(policy.AUTO.wasm));
    assert.ok(Object.isFrozen(policy.AUTO));
    assert.equal(policy.modelForPolicy('auto', 'webgpu'), 'htdemucs6s');
    assert.equal(policy.modelForPolicy('auto', 'wasm'), policy.AUTO.wasm);
    assert.equal(policy.modelForPolicy('scnet4', 'webgpu'), 'scnet4');
    assert.equal(policy.modelForPolicy('htdemucs6s', 'wasm'), 'htdemucs6s');
    assert.throws(() => policy.modelForPolicy('bogus', 'wasm'), TypeError);
    assert.equal(policy.optFor('htdemucs6s', 'webgpu'), 'disabled');
    assert.equal(policy.optFor('htdemucs6s', 'wasm'), 'all');
    assert.equal(policy.optFor('scnet4', 'wasm'), 'all');
  });
});

// =============================================================================================
describe('ola.js schedules and weights', () => {
  test('reflectIndex matches numpy reflect padding', () => {
    // numpy.pad(arange(5), 7, 'reflect') (numpy 2.5.5)
    const want = [1, 2, 3, 4, 3, 2, 1, 0, 1, 2, 3, 4, 3, 2, 1, 0, 1, 2, 3];
    assert.deepEqual(want.map((_, j) => reflectIndex(j - 7, 5)), want);
    assert.equal(reflectIndex(0, 1), 0);
    assert.equal(reflectIndex(-3, 1), 0);
  });

  test('htdemucsSchedule(10_584_000) has 41 segments, scnetSchedule 45 (step 0.5)', () => {
    const ht = htdemucsSchedule(10_584_000);
    assert.equal(ht.starts.length, 41);
    assert.equal(ht.L, 343980);
    assert.equal(ht.stride, 257985);
    assert.equal(ht.starts[40], 40 * 257985);
    const sc = scnetSchedule(10_584_000);
    assert.equal(sc.starts.length, 45);
    assert.equal(sc.step, 242550);
    assert.equal(sc.border, 242550);
    assert.equal(sc.padded, true);
    assert.equal(sc.M, 10_584_000 + 2 * 242550);
    assert.equal(sc.fade, 48510);
    // the first segment that reaches the end is the last one
    assert.ok(ht.starts[40] + ht.L >= 10_584_000 && ht.starts[39] + ht.L < 10_584_000);
    assert.ok(sc.starts[44] + sc.L >= sc.M && sc.starts[43] + sc.L < sc.M);
  });

  test('weights are never 0 where any segment covers a frame (4-minute track and edge lengths)', () => {
    const lengths = [10_584_000, 1, 1000, HT_SEGMENT - 1, HT_SEGMENT, HT_SEGMENT + 1, 2 * 257985 + 5, 1_323_000,
      SC_SEGMENT, SC_SEGMENT + 1, 2 * 242550, 2 * 242550 + 1, 2_000_000];
    for (const N of lengths) {
      const ht = htdemucsSchedule(N);
      const w = htdemucsWeight(ht.L);
      const ws = new Float64Array(N);
      for (const s of ht.starts) for (let i = 0, len = Math.min(ht.L, N - s); i < len; i++) ws[s + i] += w[i];
      let zeros = 0;
      for (let i = 0; i < N; i++) if (!(ws[i] > 0)) zeros++;
      assert.equal(zeros, 0, `htdemucs N=${N}: ${zeros} frames with zero weight`);

      const sc = scnetSchedule(N);
      const last = sc.starts.length - 1;
      const wsc = new Float64Array(sc.M);
      for (let k = 0; k <= last; k++) {
        const s = sc.starts[k];
        for (let i = 0, len = Math.min(sc.L, sc.M - s); i < len; i++) wsc[s + i] += scnetFade(k, last, i, sc.L, sc.fade);
      }
      let zsc = 0;
      for (let i = 0; i < sc.M; i++) if (!(wsc[i] > 0)) zsc++;
      assert.equal(zsc, 0, `scnet N=${N}: ${zsc} frames with zero weight`);
    }
  });

  test('htdemucsWeight is the triangular apply_model window', () => {
    const w = htdemucsWeight(HT_SEGMENT);
    const half = HT_SEGMENT / 2;
    assert.equal(w.length, HT_SEGMENT);
    assert.equal(w[0], 1 / half);
    assert.equal(w[half - 1], 1);
    assert.equal(w[half], 1);
    assert.equal(w[HT_SEGMENT - 1], 1 / half);
    for (let k = 0; k < HT_SEGMENT; k++) assert.ok(w[k] > 0);
  });

  test('scnetFade ramps: first segment no fade-in, last no fade-out, exact 0 at ramp ends', () => {
    const L = SC_SEGMENT;
    const fade = Math.floor(L / 10);
    assert.equal(scnetFade(0, 3, 0), 1);
    assert.equal(scnetFade(1, 3, 0), 0);
    assert.equal(scnetFade(1, 3, fade - 1), 1);
    assert.equal(scnetFade(1, 3, L - 1), 0);
    assert.equal(scnetFade(3, 3, L - 1), 1);
    assert.equal(scnetFade(0, 0, 0), 1);
    assert.equal(scnetFade(0, 0, L - 1), 1);
    const w = scnetWeight(2, 4);
    assert.equal(w[0], 0);
    assert.ok(Math.abs(w[fade / 2] - fade / 2 / (fade - 1)) < 1e-12);
    assert.equal(w[L / 2], 1);
  });

  test('finalFrontier', () => {
    assert.equal(finalFrontier([0, 10, 20], 0, 25), 10);
    assert.equal(finalFrontier([0, 10, 20], 2, 25), 25);
  });

  test('transposePlane', () => {
    const src = Float32Array.from({ length: 3 * 70 }, (_, i) => i);
    const dst = new Float32Array(3 * 70);
    transposePlane(src, 0, 3, 70, dst);
    for (let r = 0; r < 3; r++) for (let c = 0; c < 70; c++) assert.equal(dst[c * 3 + r], src[r * 70 + c]);
  });
});

// =============================================================================================
describe('SlidingAccumulator', () => {
  /** Naive full-length weighted OLA in float64. */
  function naive(nStreams, N, starts, L, weightOf, data) {
    const acc = Array.from({ length: nStreams }, () => new Float64Array(N));
    const ws = new Float64Array(N);
    starts.forEach((s, k) => {
      const len = Math.min(L, N - s);
      const w = weightOf(k);
      for (let i = 0; i < len; i++) ws[s + i] += w[i];
      for (let st = 0; st < nStreams; st++) for (let i = 0; i < len; i++) acc[st][s + i] += data[k][st][i] * w[i];
    });
    return acc.map((a) => a.map((v, i) => (ws[i] > 0 ? v / ws[i] : 0)));
  }

  function sliding(nStreams, N, starts, L, stride, weightOf, data) {
    const out = Array.from({ length: nStreams }, () => new Float32Array(N).fill(NaN));
    const acc = new SlidingAccumulator(nStreams, L, stride);
    starts.forEach((s, k) => {
      const len = Math.min(L, N - s);
      const w = weightOf(k);
      acc.addWeight(s, w, len);
      for (let st = 0; st < nStreams; st++) acc.add(st, s, data[k][st], w, len);
      const n = acc.finalizeUntil(finalFrontier(starts, k, N), (st, f0, d) => out[st].set(d, f0));
      assert.ok(n > 0);
    });
    return out;
  }

  test('equals a naive full-length OLA on random data (< 1e-6), triangular and SCNet weights', (t) => {
    const cases = [
      { name: 'htdemucs-like', N: 9_000, L: 1000, sched: (N) => htdemucsSchedule(N, 1000), w: () => htdemucsWeight(1000) },
      { name: 'htdemucs real L', N: 1_400_000, L: HT_SEGMENT, sched: (N) => htdemucsSchedule(N), w: () => htdemucsWeight(HT_SEGMENT) },
    ];
    for (const cs of cases) {
      const { starts, stride } = cs.sched(cs.N);
      const r = rng(7);
      const data = starts.map(() => Array.from({ length: 3 }, () => Float32Array.from({ length: cs.L }, () => 2 * r() - 1)));
      const ref = naive(3, cs.N, starts, cs.L, cs.w, data);
      const got = sliding(3, cs.N, starts, cs.L, stride, cs.w, data);
      for (let st = 0; st < 3; st++) {
        const d = maxAbsDiff(ref[st], got[st]);
        t.diagnostic(`${cs.name} stream ${st}: max |Δ| ${d.toExponential(2)}`);
        assert.ok(d < 1e-6, `${cs.name} stream ${st}: max |Δ| ${d}`);
      }
    }
    // SCNet schedule, padded coordinates
    const N = 1_000_000;
    const sc = scnetSchedule(N);
    const last = sc.starts.length - 1;
    const r = rng(8);
    const data = sc.starts.map(() => Array.from({ length: 2 }, () => Float32Array.from({ length: sc.L }, () => 2 * r() - 1)));
    const wOf = (k) => scnetWeight(k, last, sc.L, sc.fade);
    const ref = naive(2, sc.M, sc.starts, sc.L, wOf, data);
    const got = sliding(2, sc.M, sc.starts, sc.L, sc.step, wOf, data);
    for (let st = 0; st < 2; st++) {
      const d = maxAbsDiff(ref[st], got[st]);
      t.diagnostic(`scnet stream ${st}: max |Δ| ${d.toExponential(2)}`);
      assert.ok(d < 1e-6, `scnet stream ${st}: max |Δ| ${d}`);
    }
  });

  test('refuses frames outside the live window', () => {
    const acc = new SlidingAccumulator(1, 100, 50, 10);
    assert.throws(() => acc.add(0, 9, new Float32Array(5), new Float64Array(5)), RangeError);
    assert.throws(() => acc.add(0, 100, new Float32Array(100), new Float64Array(100)), RangeError);
    acc.addWeight(10, new Float64Array(150).fill(1));
    assert.equal(acc.finalizeUntil(10, () => assert.fail('nothing to finalize')), 0);
  });
});

// =============================================================================================
describe('htdemucs.js', () => {
  test('self-test 1: JS _spec → JS iSTFT reproduces the input, max |Δ| < 1e-5 on [1536, 342528)', (t) => {
    const ist = new HtIstft({ sources: 1 });
    // Band-limited input. _spec drops the Nyquist bin by design, so the round trip is exact only for
    // input without content at 22,050 Hz; the reflect padding at the segment edges adds a little
    // (a kink is broadband), which partials up to 5 kHz keep well below 1e-5.
    const x = [tones(HT.L, 1, 5000), tones(HT.L, 2, 5000)];
    const out = ist.run(specForSelfTest(x), null);
    let d = 0;
    for (let c = 0; c < 2; c++) d = Math.max(d, maxAbsDiff(out[0][c], x[c], 1536, 342528));
    assert.ok(d < 1e-5, `band-limited input: max |Δ| ${d}`);
    // any input, Nyquist bin kept: every other convention (window, ×1/64 and ×64, offsets) is exact
    const n = [noise(HT.L, 3), noise(HT.L, 4)];
    const outK = ist.run(specForSelfTest(n, { keepNyquist: true }), null);
    let dk = 0;
    for (let c = 0; c < 2; c++) dk = Math.max(dk, maxAbsDiff(outK[0][c], n[c], 1536, 342528));
    assert.ok(dk < 1e-5, `white noise, Nyquist kept: max |Δ| ${dk}`);
    // white noise through the real _spec loses its Nyquist bin, as HTDemucs does
    const outD = ist.run(specForSelfTest(n), null);
    let dd = 0;
    for (let c = 0; c < 2; c++) dd = Math.max(dd, maxAbsDiff(outD[0][c], n[c], 1536, 342528));
    assert.ok(dd > 1e-3, `white noise loses the Nyquist bin: ${dd}`);
    t.diagnostic(`band-limited ${d.toExponential(2)}; white noise, Nyquist kept ${dk.toExponential(2)}; white noise, Nyquist dropped ${dd.toExponential(2)}`);
    // the edges are not reconstructed (frames 0, 1, 338, 339 are zero by design)
    assert.ok(maxAbsDiff(out[0][0], x[0], 0, 1536) > 1e-4);
  });

  test('time branch is added sample by sample and Z = 0 gives XT', () => {
    const ist = new HtIstft();
    const XT = noise(6 * 2 * HT.L, 9);
    const Z = new Float32Array(6 * 2 * 2 * HT.NB * HT.NT);
    const out = ist.run(Z, XT);
    for (let s = 0; s < 6; s++) for (let c = 0; c < 2; c++) {
      assert.equal(maxAbsDiff(out[s][c], XT.subarray((s * 2 + c) * HT.L, (s * 2 + c + 1) * HT.L)), 0);
    }
  });

  test('trackStats is the mono mean and unbiased deviation + 1e-8; segmentInput normalises and zero-pads', () => {
    const x0 = Float32Array.from([1, 2, 3, 4]);
    const x1 = Float32Array.from([3, 2, 1, 0]);
    const st = trackStats(x0, x1);
    assert.equal(st.mu, 2);
    assert.ok(Math.abs(st.sigma - 1e-8) < 1e-15); // mono is constant 2
    const y0 = Float32Array.from([0, 1, 2, 3, 4, 5]);
    const y1 = Float32Array.from([0, 0, 0, 0, 0, 0]);
    const s2 = trackStats(y0, y1);
    assert.equal(s2.mu, 1.25);
    assert.ok(Math.abs(s2.sigma - (Math.sqrt(3.5 / 4) + 1e-8)) < 1e-12);
    const seg = segmentInput([y0, y1], 4, 4, { mu: 1, sigma: 2 });
    assert.deepEqual(Array.from(seg), [1.5, 2, 0, 0, -0.5, -0.5, 0, 0]);
  });

  test('stemsFromFull splits [1, 6, 2, L]', () => {
    const data = noise(6 * 2 * HT.L, 10);
    const st = stemsFromFull(data);
    assert.equal(st[4][1][7], data[(4 * 2 + 1) * HT.L + 7]);
  });
});

// =============================================================================================
describe('scnet.js', () => {
  test('STFT → iSTFT identity < 1e-5 away from the edges (and in fact everywhere)', (t) => {
    const seg = [noise(SC.L, 11), noise(SC.L, 12)];
    const X = stftSegment(seg);
    assert.equal(X.length, 4 * SC.NB * SC.NT);
    const Y = new Float32Array(16 * SC.NB * SC.NT);
    Y.set(X, 0); // source 0 = the mixture spectrum, sources 1–3 = 0
    const out = istftSources(Y);
    for (let c = 0; c < 2; c++) {
      const mid = maxAbsDiff(out[0][c], seg[c], 4096, SC.L - 4096);
      const all = maxAbsDiff(out[0][c], seg[c]);
      assert.ok(mid < 1e-5, `channel ${c}: interior max |Δ| ${mid}`);
      assert.ok(all < 1e-5, `channel ${c}: max |Δ| ${all}`);
      t.diagnostic(`channel ${c}: interior max |Δ| ${mid.toExponential(2)}, whole segment ${all.toExponential(2)}`);
    }
    for (let s = 1; s < 4; s++) for (let c = 0; c < 2; c++) assert.equal(maxAbsDiff(out[s][c], new Float32Array(SC.L)), 0);
  });

  test('mix_spec matches a naive DFT of the centred, reflect-padded, unwindowed frame × 1/64', () => {
    const seg = [tones(SC.L, 13), noise(SC.L, 14)];
    const X = stftSegment(seg);
    const plane = SC.NB * SC.NT;
    const buf = new Float64Array(SC.PADDED);
    for (const [c, t, f] of [[0, 0, 5], [1, 237, 1000], [1, 475, 2048], [0, 1, 0]]) {
      buf.fill(0);
      buf.set(seg[c]);
      let re = 0;
      let im = 0;
      for (let n = 0; n < SC.NFFT; n++) {
        const v = buf[reflectIndex(t * SC.HOP - 2048 + n, SC.PADDED)];
        const a = (-2 * Math.PI * f * n) / SC.NFFT;
        re += v * Math.cos(a);
        im += v * Math.sin(a);
      }
      assert.ok(Math.abs(X[2 * c * plane + f * SC.NT + t] - re / 64) < 1e-4, `re c${c} t${t} f${f}`);
      assert.ok(Math.abs(X[(2 * c + 1) * plane + f * SC.NT + t] - im / 64) < 1e-4, `im c${c} t${t} f${f}`);
    }
  });

  test('segment input: reflect padding by border, reflected tail when more than half is audio, else zeros', () => {
    const N = 600_000;
    const sched = scnetSchedule(N);
    const x = [Float32Array.from({ length: N }, (_, i) => i), Float32Array.from({ length: N }, (_, i) => -i)];
    const seg0 = segmentInputScnet(x, 0, sched);
    assert.equal(seg0[0][0], reflectIndex(-sched.border, N)); // padded index 0 = reflected sample
    assert.equal(seg0[0][sched.border], 0);
    assert.equal(seg0[0][sched.border + 5], 5);
    const last = sched.starts[sched.starts.length - 1];
    const len = sched.M - last;
    const segL = segmentInputScnet(x, last, sched);
    if (len > sched.L / 2) assert.equal(segL[0][len], segL[0][len - 2]);
    else assert.equal(segL[0][len], 0);
    const small = scnetSchedule(1000);
    assert.equal(small.padded, false);
    assert.equal(small.starts.length, 1);
    const segS = segmentInputScnet([Float32Array.from({ length: 1000 }, () => 1), new Float32Array(1000)], 0, small);
    assert.equal(segS[0][999], 1);
    assert.equal(segS[0][1000], 0);
  });
});

// =============================================================================================
describe('separator.js with deterministic fake models', () => {
  const HT_N = 1_400_000; // 6 HTDemucs segments
  const SC_N = 1_000_000; // 6 SCNet segments (padded)
  const htTrack = quantisedTrack(HT_N, 21);
  const scTrack = quantisedTrack(SC_N, 22);

  /**
   * Run separate() with writers in memory; optionally stop after `stopAfter` segments, or abort at the
   * first progress event for which `abortOn(event)` is true. `log` interleaves progress events
   * (`phase:segment`) and saves (`save:segmentsDone`).
   * @returns {Promise<{writers: any, result: any, progress: any[], error: any, session: any, log: string[]}>}
   */
  async function runSep({ modelId, track, N, stopAfter, resume, writers, spotCheck = false, session, abortOn }) {
    const stems = planFor(modelId, N).stems;
    const w = writers ?? memWriters(stems, N);
    const sess = session ?? (modelId === 'scnet4' ? fakeScSession() : fakeHtSession());
    const progress = [];
    const log = [];
    const ac = new AbortController();
    let result = null;
    let error = null;
    try {
      result = await separate({
        ort: fakeOrt, session: sess, modelId, pcm: track, frames: N, writers: w, resume, spotCheck, signal: ac.signal,
        saveProgress: (p) => { progress.push(structuredClone(p)); log.push(`save:${p.segmentsDone}`); },
        onProgress: (p) => {
          log.push(`${p.phase}:${p.segment}`);
          if ((p.phase === 'separate' && stopAfter && p.segment === stopAfter) || abortOn?.(p)) ac.abort();
        },
      });
    } catch (e) {
      error = e;
    }
    return { writers: w, result, progress, error, session: sess, log };
  }

  /**
   * Naive full-length reference for separate(): every segment decoded on its own (SegmentRunner.once),
   * weighted with the SEP §3 step 3 / §4 step 7 weights written out here (not ola.js), summed over the
   * whole schedule in float64, divided by the weight sum, × σ, cropped by the border and keyed by the
   * model's output order from contracts/stems.js (§5.3).
   * @returns {Promise<{out: Record<string, Float64Array[]>, sigma: number}>}
   */
  async function naiveSeparation(modelId, track, N) {
    const plan = planFor(modelId, N);
    const names = modelId === 'scnet4' ? STEMS_4 : STEMS_6;
    const stats = trackStats(track[0], track[1], N);
    const session = modelId === 'scnet4' ? fakeScSession() : fakeHtSession();
    const runner = new SegmentRunner({ ort: fakeOrt, session, plan, x: track, stats });
    const { L, starts, total, border } = plan;
    const last = starts.length - 1;
    const half = Math.floor(L / 2);
    const fade = Math.floor(L / 10);
    const weight = (k, i) => {
      if (modelId !== 'scnet4') return (i < half ? i + 1 : L - i) / half; // apply_model triangle
      let w = 1; // MSST/audiojs fades: none into the first segment, none out of the last
      if (k > 0 && i < fade) w = i / (fade - 1);
      if (k < last && i >= L - fade) w = Math.min(w, (L - 1 - i) / (fade - 1));
      return w;
    };
    const acc = names.map(() => [new Float64Array(total), new Float64Array(total)]);
    const wsum = new Float64Array(total);
    for (let k = 0; k <= last; k++) {
      const { stems } = await runner.once(k);
      assert.equal(stems.length, names.length);
      const len = Math.min(L, total - starts[k]);
      for (let i = 0; i < len; i++) {
        const w = weight(k, i);
        const at = starts[k] + i;
        wsum[at] += w;
        for (let s = 0; s < names.length; s++) for (let c = 0; c < 2; c++) acc[s][c][at] += w * stems[s][c][i];
      }
    }
    /** @type {Record<string, Float64Array[]>} */
    const out = {};
    names.forEach((name, s) => {
      out[name] = [0, 1].map((c) => {
        const y = new Float64Array(N);
        for (let i = 0; i < N; i++) y[i] = (acc[s][c][i + border] / wsum[i + border]) * stats.sigma;
        return y;
      });
    });
    return { out, sigma: stats.sigma };
  }

  for (const [modelId, N, track, nSeg] of [['htdemucs6s', HT_N, htTrack, 6], ['scnet4', SC_N, scTrack, 6]]) {
    test(`${modelId}: resume after 3 segments equals an uninterrupted run (< 1e-6, no NaN)`, async (t) => {
      const stems = planFor(modelId, N).stems;
      assert.equal(planFor(modelId, N).starts.length, nSeg);
      const full = await runSep({ modelId, track, N });
      assert.equal(full.error, null, String(full.error?.stack));
      assert.equal(full.result.segments, nSeg);
      assert.equal(full.session.fl.max, 1, 'never two runs in flight');
      assert.ok(!hasNaN(full.writers, stems));
      // every output frame written exactly once in an uninterrupted run
      for (const s of stems) {
        const cover = new Uint8Array(N);
        for (const [f0, n] of full.writers[s].writes) for (let i = f0; i < f0 + n; i++) cover[i]++;
        assert.ok(cover.every((v) => v === 1), `${s}: every frame written once`);
      }
      // output is not trivially zero
      let e = 0;
      for (const v of full.writers[stems[0]].data[0]) e += v * v;
      assert.ok(e > 1, 'stem 0 has energy');

      const part = await runSep({ modelId, track, N, stopAfter: 3 });
      assert.equal(part.error?.name, 'AbortError');
      assert.equal(part.session.fl.max, 1);
      const saved = part.progress.at(-1);
      assert.equal(saved.segmentsDone, 3);
      assert.ok(progressMatches(saved, planFor(modelId, N)));

      // resume into the same (partially written) files
      for (const s of stems) part.writers[s].writes = [];
      const res = await runSep({ modelId, track, N, resume: saved, writers: part.writers });
      assert.equal(res.error, null, String(res.error?.stack));
      assert.equal(res.result.resumed, true);
      assert.equal(res.result.firstSegment, 2, 'restarts at the last completed segment');
      assert.equal(res.session.fl.calls, nSeg - 2);
      const firstOut = saved.finalizedUntil - planFor(modelId, N).border;
      for (const s of stems) for (const [f0] of res.writers[s].writes) assert.ok(f0 >= firstOut, `${s}: nothing below finalizedUntil is rewritten`);
      const d = maxDiffWriters(full.writers, res.writers, stems);
      assert.ok(!hasNaN(res.writers, stems));
      assert.ok(d < 1e-6, `resumed vs uninterrupted: max |Δ| ${d}`);
      t.diagnostic(`${modelId}: ${nSeg} segments, stopped after ${saved.segmentsDone}, resumed at segment ${res.result.firstSegment}: max |Δ| ${d}`);

      // sensitivity: restarting at the next segment instead of the last completed one leaves the overlap with one contribution
      const wrong = { ...saved, segmentsDone: saved.segmentsDone + 1 };
      const part2 = await runSep({ modelId, track, N, stopAfter: 3 });
      const bad = await runSep({ modelId, track, N, resume: wrong, writers: part2.writers });
      assert.equal(bad.error, null);
      const dBad = maxDiffWriters(full.writers, bad.writers, stems);
      assert.ok(dBad > 1e-3, `a wrong restart point is detected (max |Δ| ${dBad})`);
      t.diagnostic(`${modelId}: restarting one segment too late instead gives max |Δ| ${dBad.toExponential(2)}`);
    });
  }

  test('a complete progress.json makes resume a no-op; a mismatched one starts afresh', async () => {
    const N = 400_000;
    const track = quantisedTrack(N, 30);
    const full = await runSep({ modelId: 'htdemucs6s', track, N });
    const done = full.progress.at(-1);
    assert.equal(done.segmentsDone, done.segments);
    const again = await runSep({ modelId: 'htdemucs6s', track, N, resume: done });
    assert.equal(again.result.segmentsRun, 0);
    assert.equal(again.session.fl.calls, 0);
    const warn = console.warn;
    const warnings = [];
    console.warn = (...a) => warnings.push(a.join(' '));
    try {
      const mismatch = await runSep({ modelId: 'htdemucs6s', track, N, resume: { ...done, starts: [0, 1] } });
      assert.equal(mismatch.result.resumed, false);
      assert.equal(mismatch.result.segmentsRun, mismatch.result.segments);
    } finally {
      console.warn = warn;
    }
    assert.equal(warnings.length, 1);
    assert.equal(progressMatches(null, planFor('htdemucs6s', N)), false);
    assert.equal(progressMatches({ ...done, sigma: 0 }, planFor('htdemucs6s', N)), false);
  });

  test('spot check passes on a deterministic session and throws GpuMismatchError on one that drifts', async () => {
    const N = 700_000;
    const track = quantisedTrack(N, 31);
    const ok = await runSep({ modelId: 'htdemucs6s', track, N, spotCheck: true });
    assert.equal(ok.error, null);
    assert.equal(ok.result.spotCheckDb, Infinity);
    // the re-run (last call) comes back 30 dB off
    const nSeg = planFor('htdemucs6s', N).starts.length;
    const drift = fakeHtSession({ perturb: (call, XT) => { if (call === nSeg + 1) for (let i = 0; i < XT.length; i++) XT[i] *= 1.0316; } });
    const bad = await runSep({ modelId: 'htdemucs6s', track, N, spotCheck: true, session: drift });
    assert.ok(bad.error instanceof GpuMismatchError, String(bad.error));
    assert.equal(bad.error.reason, 'gpu-mismatch');
    assert.ok(bad.error.snrDb > 20 && bad.error.snrDb < 60, `spot check dB ${bad.error.snrDb}`);
  });

  for (const [modelId, N, nSeg, border] of [['htdemucs6s', 900_000, 4, 0], ['scnet4', 600_000, 4, 242_550], ['scnet4', 400_000, 1, 0]]) {
    test(`${modelId}, ${N} frames: separate() equals a naive full-length OLA of the per-segment outputs × σ, per stem name`, async (t) => {
      const track = quantisedTrack(N, 38);
      const plan = planFor(modelId, N);
      assert.equal(plan.starts.length, nSeg);
      assert.equal(plan.border, border);
      const ref = await naiveSeparation(modelId, track, N);
      assert.ok(Math.abs(ref.sigma - 1) > 0.1, `σ ${ref.sigma} must differ from 1 for the ×σ check to bite`);
      const run = await runSep({ modelId, track, N });
      assert.equal(run.error, null, String(run.error?.stack));
      const names = modelId === 'scnet4' ? STEMS_4 : STEMS_6;
      assert.deepEqual(Object.keys(run.writers), [...names]);
      let worst = 0;
      for (const name of names) {
        let e = 0;
        for (let c = 0; c < 2; c++) {
          const d = maxAbsDiff(ref.out[name][c], run.writers[name].data[c]);
          worst = Math.max(worst, d);
          assert.ok(d < 1e-6, `${name} ch${c}: separate() vs naive OLA max |Δ| ${d}`);
          for (const v of ref.out[name][c]) e += v * v;
        }
        assert.ok(e > 1e-3, `${name}: the reference has energy`);
      }
      // the stems are distinguishable, so a permuted stem mapping cannot pass
      for (let a = 0; a < names.length; a++) {
        for (let b = 0; b < names.length; b++) {
          if (a !== b) assert.ok(maxAbsDiff(ref.out[names[a]][0], ref.out[names[b]][0]) > 1e-3, `${names[a]} vs ${names[b]} differ`);
        }
      }
      t.diagnostic(`${modelId} N=${N}: ${nSeg} segments, border ${border}, σ ${ref.sigma.toFixed(4)}: max |Δ| vs naive ${worst.toExponential(2)}`);
    });
  }

  test('progress.json: padded is a 0/1 number (F1 Progress); a wrong border or padding does not match', async () => {
    for (const [modelId, N, border, padded] of [['htdemucs6s', 400_000, 0, 0], ['scnet4', 600_000, 242_550, 1], ['scnet4', 400_000, 0, 0]]) {
      const track = quantisedTrack(N, 39);
      const plan = planFor(modelId, N);
      const r = await runSep({ modelId, track, N });
      assert.equal(r.error, null);
      for (const p of r.progress) {
        assert.equal(p.border, border, `${modelId} ${N}: border`);
        assert.equal(p.padded, padded, `${modelId} ${N}: padded`);
        assert.equal(typeof p.padded, 'number');
        assert.ok(progressMatches(p, plan));
      }
      const p = r.progress.at(-1);
      assert.equal(progressMatches({ ...p, border: p.border + 1 }, plan), false, `${modelId} ${N}: border + 1`);
      assert.equal(progressMatches({ ...p, border: 242_550 - p.border }, plan), false, `${modelId} ${N}: other border`);
      assert.equal(progressMatches({ ...p, padded: 1 - p.padded }, plan), false, `${modelId} ${N}: padding flipped`);
      assert.equal(progressMatches({ ...p, padded: !!p.padded }, plan), false, `${modelId} ${N}: boolean padded`);
      assert.equal(progressMatches({ ...p, finalizedUntil: plan.total + 1 }, plan), false);
      assert.equal(progressMatches({ ...p, segmentsDone: p.segments + 1 }, plan), false);
    }
  });

  test('spot check and progress.json: complete only once the check passes; a mismatch resets it so a resume redoes every segment', async () => {
    const N = 700_000;
    const track = quantisedTrack(N, 37);
    const nSeg = planFor('htdemucs6s', N).starts.length;
    assert.ok(nSeg >= 3);
    const ok = await runSep({ modelId: 'htdemucs6s', track, N, spotCheck: true });
    assert.equal(ok.error, null);
    assert.deepEqual(ok.progress.map((p) => p.segmentsDone), Array.from({ length: nSeg }, (_, i) => i + 1));
    assert.ok(ok.log.indexOf(`save:${nSeg}`) > ok.log.indexOf('spot-check:0'), `the complete save follows the check: ${ok.log.join(' ')}`);
    assert.equal(ok.progress.at(-1).finalizedUntil, N);

    // The re-run of the spot check (call nSeg + 1) drifts → GpuMismatchError, and progress.json is reset.
    const drift = fakeHtSession({ perturb: (call, XT) => { if (call === nSeg + 1) for (let i = 0; i < XT.length; i++) XT[i] *= 1.0316; } });
    const bad = await runSep({ modelId: 'htdemucs6s', track, N, spotCheck: true, session: drift });
    assert.ok(bad.error instanceof GpuMismatchError, String(bad.error));
    const reset = bad.progress.at(-1);
    assert.equal(reset.segmentsDone, 0);
    assert.equal(reset.finalizedUntil, 0);
    assert.ok(!bad.progress.some((p) => p.segmentsDone === nSeg), 'never saved as complete');
    assert.ok(progressMatches(reset, planFor('htdemucs6s', N)));
    for (const s of STEMS_6) bad.writers[s].writes = [];
    const redo = await runSep({ modelId: 'htdemucs6s', track, N, resume: reset, writers: bad.writers });
    assert.equal(redo.error, null);
    assert.equal(redo.result.firstSegment, 0);
    assert.equal(redo.result.segmentsRun, nSeg, 'a resume after a mismatch redoes every segment');
    assert.equal(redo.session.fl.calls, nSeg);
    assert.ok(STEMS_6.every((s) => redo.writers[s].writes[0][0] === 0), 'rewritten from frame 0');
    assert.ok(maxDiffWriters(ok.writers, redo.writers, STEMS_6) < 1e-6);

    // Cancelled during the spot check: the last segment is not saved as complete; a resume re-runs
    // the last two segments, checks again and completes.
    const cut = await runSep({ modelId: 'htdemucs6s', track, N, spotCheck: true, abortOn: (p) => p.phase === 'spot-check' });
    assert.equal(cut.error?.name, 'AbortError', String(cut.error));
    const saved = cut.progress.at(-1);
    assert.equal(saved.segmentsDone, nSeg - 1);
    const fin = await runSep({ modelId: 'htdemucs6s', track, N, spotCheck: true, resume: saved, writers: cut.writers });
    assert.equal(fin.error, null);
    assert.equal(fin.result.firstSegment, nSeg - 2);
    assert.equal(fin.result.spotCheckDb, Infinity);
    assert.equal(fin.progress.at(-1).segmentsDone, nSeg);
    assert.ok(maxDiffWriters(ok.writers, fin.writers, STEMS_6) < 1e-6);
  });

  test('NaN in an output aborts with SeparationNaNError and no run is left in flight', async () => {
    const N = 700_000;
    const track = quantisedTrack(N, 32);
    const sess = fakeHtSession({ nanAt: 2 });
    const r = await runSep({ modelId: 'htdemucs6s', track, N, session: sess });
    assert.ok(r.error instanceof SeparationNaNError, String(r.error));
    assert.match(r.error.message, /^The stem splitter returned invalid audio.*Choose SCNet under Settings, Stem separation/);
    assert.equal(sess.fl.inFlight, 0);
    assert.throws(() => assertFinite(Float32Array.from([0, Infinity]), 'x'), SeparationNaNError);
  });

  /**
   * separate() with a pause that is wanted from the moment that run `from` starts, or from the start (`paused`); `log`
   * tells in which order the runs begin, the segments are saved and the loop waits.
   */
  function pausable({ overlap, from, paused = false }) {
    const N = 1_400_000;
    const log = [];
    const session = fakeHtSession();
    const { run } = session;
    let resume;
    session.run = (feeds) => {
      log.push(`run ${session.fl.calls}`);
      if (session.fl.calls === from) paused = true;
      return run(feeds);
    };
    const job = separate({
      ort: fakeOrt, session, modelId: 'htdemucs6s', pcm: htTrack, frames: N, writers: memWriters(STEMS_6, N), overlap,
      saveProgress: (p) => { log.push(`save ${p.segmentsDone}`); },
      isPaused: () => paused,
      waitIfPaused: async () => {
        if (!paused) return;
        log.push('wait');
        await new Promise((r) => { resume = r; });
      },
    });
    return { log, job, resume: () => { paused = false; resume(); } };
  }

  test('a wanted pause: the segment at hand is saved, then the loop waits; no run starts meanwhile', async () => {
    const waiting = async (log) => { while (log.at(-1) !== 'wait') await new Promise((r) => setTimeout(r, 5)); };
    // The pause comes while segment 0 runs, so segment 1 is not started.
    const first = pausable({ overlap: true, from: 0 });
    await waiting(first.log);
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(first.log, ['run 0', 'save 1', 'wait']);
    first.resume();
    assert.equal((await first.job).segmentsRun, 6);
    assert.deepEqual(first.log.slice(3, 6), ['run 1', 'run 2', 'save 2'], 'the runs overlap again');
    // It comes while segment 1 runs beside the decoding of segment 0: both are saved.
    const second = pausable({ overlap: true, from: 1 });
    await waiting(second.log);
    assert.deepEqual(second.log, ['run 0', 'run 1', 'save 1', 'save 2', 'wait']);
    second.resume();
    await second.job;
    // It is there before the first segment, which has nothing to save yet.
    for (const overlap of [true, false]) {
      const held = pausable({ overlap, from: -1, paused: true });
      await waiting(held.log);
      await new Promise((r) => setTimeout(r, 100));
      assert.deepEqual(held.log, ['wait']);
      held.resume();
      assert.equal((await held.job).segmentsRun, 6);
    }
  });

  test('without overlap every segment is saved before the next run, so a killed worker repeats one segment', async () => {
    const { log, job } = pausable({ overlap: false, from: -1 });
    await job;
    assert.deepEqual(log, [0, 1, 2, 3, 4, 5].flatMap((k) => [`run ${k}`, `save ${k + 1}`]));
  });

  test('the time left comes from the last five segments', async (t) => {
    const N = 2_100_000;
    const seconds = [60, 2, 4, 6, 8, 10, 12, 14];
    const track = [new Float32Array(N).fill(0.1), new Float32Array(N)];
    assert.equal(planFor('htdemucs6s', N).starts.length, seconds.length);
    let clock = 0;
    t.mock.method(performance, 'now', () => clock);
    const session = {
      async run() {
        clock += 1000 * seconds.shift();
        return { [HT_IO.spec]: { data: new Float32Array(24 * HT.NB * HT.NT) }, [HT_IO.time]: { data: new Float32Array(12 * HT.L) } };
      },
    };
    const eta = [];
    await separate({
      ort: fakeOrt, session, modelId: 'htdemucs6s', pcm: track, frames: N, writers: {}, overlap: false,
      onProgress: (p) => { if (p.phase === 'separate') eta.push(p.etaS); },
    });
    assert.deepEqual(eta, [60 * 7, 31 * 6, 22 * 5, 18 * 4, 16 * 3, 6 * 2, 8, 0]);
  });

  /** A MixFile on the bytes of `track`, with a handle that counts what it reads. */
  function mixFile(track, N) {
    const bytes = new Uint8Array(encodeS16(track, N));
    const seen = { open: 0, largest: 0, modes: new Set() };
    const mix = new MixFile(['mix.s16'], N, async (path, { mode }, fn) => {
      seen.open++;
      seen.modes.add(mode);
      try {
        return await fn({
          getSize: () => bytes.length,
          read(target, { at }) {
            const part = bytes.subarray(at, at + target.length);
            target.set(part);
            seen.largest = Math.max(seen.largest, part.length);
            return part.length;
          },
        });
      } finally {
        seen.open--;
      }
    });
    return { mix, seen };
  }

  test('a MixFile gives the numbers of the track in memory, bit for bit', async () => {
    for (const [track, N] of [[htTrack, HT_N], [scTrack, SC_N], [quantisedTrack(1000, 41), 1000]]) {
      const { mix, seen } = mixFile(track, N);
      assert.deepEqual(await mix.stats(), trackStats(track[0], track[1], N));
      const [from, to] = [Math.floor(N / 3), Math.floor(N / 2)];
      const part = await mix.read(from, to);
      assert.ok(part.every((ch, c) => ch.length === to - from && ch.every((v, i) => v === track[c][from + i])));
      assert.deepEqual([...seen.modes], ['read-only']);
      assert.equal(seen.open, 0, 'closed after every read');
      assert.ok(seen.largest <= 2 ** 20, `${seen.largest} bytes in one read`);
    }
    const { mix } = mixFile(htTrack, HT_N);
    mix.frames += 1;
    await assert.rejects(mix.stats(), /short read/);
  });

  for (const [modelId, track, N] of [
    ['htdemucs6s', htTrack, HT_N], ['scnet4', scTrack, SC_N],
    ['htdemucs6s', quantisedTrack(1000, 42), 1000], ['scnet4', quantisedTrack(SC.L - 7, 43), SC.L - 7], ['scnet4', quantisedTrack(1000, 44), 1000],
  ]) {
    test(`${modelId}, ${N} frames: the mix read by segment gives the stems of the pcm way, bit for bit`, async () => {
      const ref = await runSep({ modelId, track, N });
      const res = await runSep({ modelId, track: mixFile(track, N).mix, N });
      assert.equal(res.error, null, String(res.error));
      assert.equal(maxDiffWriters(ref.writers, res.writers, planFor(modelId, N).stems), 0);
      assert.deepEqual(res.progress, ref.progress);
    });
  }

  test('segmentRange names every frame that a segment reads and no other', () => {
    for (const N of [1000, 3000, SC.L - 1, SC.L, SC.L + 1, 1_000_000, 1_234_567]) {
      for (const modelId of ['htdemucs6s', 'scnet4']) {
        const plan = planFor(modelId, N);
        for (let k = 0; k < plan.starts.length; k++) {
          let lo = Infinity;
          let hi = -1;
          const spy = new Proxy([], { get: (_, i) => { lo = Math.min(lo, Number(i)); hi = Math.max(hi, Number(i)); return 0; } });
          if (modelId === 'scnet4') segmentInputScnet([spy, spy], plan.starts[k], plan.sched, undefined, undefined, N);
          else segmentInput([spy, spy], plan.starts[k], plan.L, undefined, undefined, N);
          assert.deepEqual(segmentRange(plan, k), { from: lo, to: hi + 1 }, `${modelId}, ${N} frames, segment ${k}`);
        }
      }
    }
  });

  test('runParity: deterministic GPU passes; a GPU that is wrong one run in two fails; NaN fails', async () => {
    const N = 700_000;
    const track = quantisedTrack(N, 34);
    const good = await runParity({
      ort: fakeOrt, gpuSession: fakeHtSession(), createWasmSession: async () => fakeHtSession(),
      modelId: 'htdemucs6s', x: track, frames: N,
    });
    assert.equal(good.ok, true);
    assert.equal(good.snrDb, Infinity);
    assert.equal(good.repeatDb, Infinity);
    assert.equal(good.gpuRuns, policy.PARITY_GPU_RUNS + 2);
    assert.equal(good.perRun.length, policy.PARITY_GPU_RUNS + 1);
    assert.equal(good.perRun[0].length, 6);
    assert.equal(good.perRunRaw.length, policy.PARITY_GPU_RUNS + 1);
    assert.equal(good.stemDb.length, 6);
    assert.equal(good.repeat.length, policy.PARITY_GPU_RUNS);
    // even calls (runs 2 and 4 of segment 0) off by ~36 dB, like the ORT 1.30 Softmax bug
    const flaky = fakeHtSession({ perturb: (call, XT) => { if (call % 2 === 0) for (let i = 0; i < XT.length; i++) XT[i] *= 1.016; } });
    const bad = await runParity({
      ort: fakeOrt, gpuSession: flaky, createWasmSession: async () => fakeHtSession(), modelId: 'htdemucs6s', x: track, frames: N,
    });
    assert.equal(bad.ok, false);
    assert.ok(bad.repeatDb < policy.PARITY_REPEAT_MIN_SNR_DB, `repeat ${bad.repeatDb}`);
    assert.ok(bad.snrDb < policy.PARITY_REPEAT_MIN_SNR_DB && bad.snrDb > 20, `vs wasm ${bad.snrDb}`);
    const nan = await runParity({
      ort: fakeOrt, gpuSession: fakeHtSession({ nanAt: 3 }), createWasmSession: async () => fakeHtSession(),
      modelId: 'htdemucs6s', x: track, frames: N,
    });
    assert.equal(nan.ok, false);
    assert.equal(nan.nan, true);
    // A near-silent stem (−60 dB) that differs by 10 % between GPU and WASM: −20 dB raw, but its error is
    // −80 dB re the mix, so it passes with the floor; the same 10 % on a loud stem fails.
    const L = HT.L;
    const quiet = (call, XT) => { for (let i = 5 * 2 * L; i < 6 * 2 * L; i++) XT[i] *= 1.1; };
    const q = await runParity({
      ort: fakeOrt, gpuSession: fakeHtSession({ quietStem: 5, perturb: quiet }), createWasmSession: async () => fakeHtSession({ quietStem: 5 }),
      modelId: 'htdemucs6s', x: track, frames: N,
    });
    assert.ok(q.stemDb[5] < -40, `quiet stem at ${q.stemDb[5]} dB re mix`);
    assert.ok(q.perRunRaw[0][5] < 25, `raw SNR of the quiet stem ${q.perRunRaw[0][5]}`);
    assert.ok(q.perRun[0][5] > policy.PARITY_MIN_SNR_DB, `floored SNR of the quiet stem ${q.perRun[0][5]}`);
    assert.equal(q.ok, true);
    const loud = (call, XT) => { for (let i = 0; i < 2 * L; i++) XT[i] *= 1.1; };
    const l = await runParity({
      ort: fakeOrt, gpuSession: fakeHtSession({ quietStem: 5, perturb: loud }), createWasmSession: async () => fakeHtSession({ quietStem: 5 }),
      modelId: 'htdemucs6s', x: track, frames: N,
    });
    assert.equal(l.ok, false);
    assert.ok(l.perRun[0][0] < policy.PARITY_MIN_SNR_DB, `loud stem ${l.perRun[0][0]} dB`);
  });

  test('runParity: run order is segment 0 × PARITY_GPU_RUNS, segment 1, segment 0; a WASM-side failure is no verdict', async () => {
    const N = 700_000;
    const track = quantisedTrack(N, 35);
    const plan = planFor('htdemucs6s', N);
    const stats = trackStats(track[0], track[1], N);
    const inputs = [];
    const rec = fakeHtSession({ perturb: (call, XT, m) => { inputs[call - 1] = Float32Array.from(m); } });
    const r = await runParity({ ort: fakeOrt, gpuSession: rec, createWasmSession: async () => fakeHtSession(), modelId: 'htdemucs6s', x: track, frames: N });
    assert.equal(r.ok, true);
    assert.equal(inputs.length, policy.PARITY_GPU_RUNS + 2);
    const want = (k) => segmentInput(track, plan.starts[k], HT.L, stats);
    const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
    inputs.forEach((m, i) => {
      const k = i === policy.PARITY_GPU_RUNS ? 1 : 0;
      assert.ok(same(m, want(k)), `GPU call ${i + 1} should get segment ${k}`);
    });
    assert.ok(!same(inputs[policy.PARITY_GPU_RUNS], inputs[0]), 'segment 1 is a different input');
    // The temporary WASM reference fails (for example out of memory): rethrown, not a failed parity.
    await assert.rejects(
      runParity({ ort: fakeOrt, gpuSession: fakeHtSession(), createWasmSession: async () => { throw new RangeError('wasm OOM'); }, modelId: 'htdemucs6s', x: track, frames: N }),
      /wasm OOM/,
    );
    const nanRef = fakeHtSession({ nanAt: 1 });
    await assert.rejects(
      runParity({ ort: fakeOrt, gpuSession: fakeHtSession(), createWasmSession: async () => nanRef, modelId: 'htdemucs6s', x: track, frames: N }),
      (e) => e instanceof SeparationNaNError,
    );
  });

  test('runParity floor boundary: a near-silent stem whose error is −45 dB re the mix fails, −55 dB passes', async () => {
    // The GPU adds δ·(segment input) to the time branch of the near-silent stem 5, so its error is exactly
    // 20·log10 δ dB re the segment's mix. Floored SNR = −STEM_SNR_FLOOR_DB − 20·log10 δ: 35 dB at −45 dB
    // (fails 40), 45 dB at −55 dB (passes). A floor of 0 dB would pass −45 dB; one of 20 dB would fail −55 dB.
    const N = 700_000;
    const track = quantisedTrack(N, 37);
    const L = HT.L;
    const withError = (errDbReMix) => {
      const d = 10 ** (errDbReMix / 20);
      return (call, XT, m) => {
        for (let c = 0; c < 2; c++) for (let i = 0; i < L; i++) XT[(5 * 2 + c) * L + i] += d * m[c * L + i];
      };
    };
    const at = async (errDbReMix) => runParity({
      ort: fakeOrt, gpuSession: fakeHtSession({ quietStem: 5, perturb: withError(errDbReMix) }),
      createWasmSession: async () => fakeHtSession({ quietStem: 5 }), modelId: 'htdemucs6s', x: track, frames: N,
    });
    const fail = await at(-45);
    const pass = await at(-55);
    for (const r of [fail, pass]) {
      assert.ok(r.stemDb[5] < -40, `stem 5 at ${r.stemDb[5]} dB re the mix`);
      assert.equal(r.repeatDb, Infinity, 'deterministic GPU');
      assert.ok(r.perRunRaw[0][5] < 10, `raw SNR ${r.perRunRaw[0][5]}: the floor decides, not the stem`);
      for (let s = 0; s < 5; s++) assert.equal(r.perRun[0][s], Infinity, `stem ${s} untouched`);
    }
    const expect = (errDb) => -policy.STEM_SNR_FLOOR_DB - errDb;
    assert.ok(Math.abs(fail.perRun[0][5] - expect(-45)) < 0.05, `−45 dB re mix → ${fail.perRun[0][5]} dB`);
    assert.ok(Math.abs(pass.perRun[0][5] - expect(-55)) < 0.05, `−55 dB re mix → ${pass.perRun[0][5]} dB`);
    assert.equal(fail.ok, false, `error at −45 dB re the mix must fail parity (${fail.snrDb} dB)`);
    assert.equal(pass.ok, true, `error at −55 dB re the mix passes parity (${pass.snrDb} dB)`);
  });

  test('runParity awaits waitIfPaused before every run: no GPU run and no WASM session while paused', async () => {
    const N = 700_000;
    const track = quantisedTrack(N, 38);
    const gpu = fakeHtSession();
    let wasmCreated = 0;
    let gate = 0;
    /** @type {Record<number, {release: () => void, calls: number, wasm: number}>} */
    const held = {};
    const events = [];
    const p = runParity({
      ort: fakeOrt, gpuSession: gpu, modelId: 'htdemucs6s', x: track, frames: N,
      createWasmSession: async () => { wasmCreated++; return fakeHtSession(); },
      onProgress: (e) => events.push(`${e.phase}:${e.segment}`),
      waitIfPaused: () => {
        gate++;
        if (gate !== 2 && gate !== policy.PARITY_GPU_RUNS + 3) return Promise.resolve();
        return new Promise((r) => { held[gate] = { release: r, calls: gpu.fl.calls, wasm: wasmCreated }; });
      },
    });
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(held[2], 'paused before the second GPU run');
    assert.equal(gpu.fl.calls, 1, 'no GPU run starts while paused');
    assert.deepEqual(events, ['parity:0']);
    held[2].release();
    const last = policy.PARITY_GPU_RUNS + 3; // gates: one per GPU run (PARITY_GPU_RUNS + 2), then the WASM run
    for (let i = 0; i < 100 && !held[last]; i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(held[last], 'paused before the WASM run');
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(gpu.fl.calls, policy.PARITY_GPU_RUNS + 2);
    assert.equal(wasmCreated, 0, 'the WASM session is not created while paused');
    held[last].release();
    const r = await p;
    assert.equal(r.ok, true);
    assert.equal(gate, policy.PARITY_GPU_RUNS + 3);
    assert.equal(wasmCreated, 1);
    // an abort while paused rejects with the AbortError (not a parity failure)
    const ac = new AbortController();
    const q = runParity({
      ort: fakeOrt, gpuSession: fakeHtSession(), createWasmSession: async () => fakeHtSession(), modelId: 'htdemucs6s',
      x: track, frames: N, signal: ac.signal,
      waitIfPaused: () => new Promise((_, rej) => ac.signal.addEventListener('abort', () => {
        const e = new Error('Aborted');
        e.name = 'AbortError';
        rej(e);
      })),
    });
    ac.abort();
    await assert.rejects(q, { name: 'AbortError' });
  });

  test('stemSnrDb floor: max(Σref², floor) / Σerr²', () => {
    const ref = [Float32Array.from([1e-3, -1e-3]), Float32Array.from([1e-3, 1e-3])];
    const est = [Float32Array.from([1.1e-3, -1e-3]), Float32Array.from([1e-3, 1e-3])];
    const raw = stemSnrDb(ref, est);
    assert.ok(Math.abs(raw - 10 * Math.log10(4e-6 / 1e-8)) < 1e-3, `raw ${raw}`); // float32 inputs
    const fl = stemSnrDb(ref, est, 2, 1);
    assert.ok(Math.abs(fl - 80) < 1e-3, `floored ${fl}`);
    assert.ok(Math.abs(stemFloor(1) - 10 ** (-policy.STEM_SNR_FLOOR_DB / 10)) < 1e-15);
    assert.equal(stemSnrDb(ref, ref, 2, 1), Infinity);
  });

  test('runOneSegment and stemSnrDb', async () => {
    const N = 400_000;
    const track = quantisedTrack(N, 35);
    const a = await runOneSegment({ ort: fakeOrt, session: fakeHtSession(), modelId: 'htdemucs6s', x: track, frames: N, k: 1 });
    assert.equal(a.stems.length, 6);
    assert.equal(a.len, N - htdemucsSchedule(N).starts[1]);
    assert.equal(stemSnrDb(a.stems[0], a.stems[0]), Infinity);
    const b = a.stems[0].map((ch) => ch.map((v) => v * 1.001));
    assert.ok(Math.abs(stemSnrDb(a.stems[0], b) - 60) < 0.01);
    const s4 = await runOneSegment({ ort: fakeOrt, session: fakeScSession(), modelId: 'scnet4', x: track, frames: N, k: 0 });
    assert.equal(s4.stems.length, 4);
    assert.deepEqual(planFor('scnet4', N).stems, STEMS_4);
    assert.deepEqual(planFor('htdemucs6s_full', N).stems, STEMS_6);
    assert.equal(planFor('htdemucs6s_full', N).kind, 'full');
  });

  test('decodeAsync (sliced, yielding) equals decode for both models', async () => {
    const N = 600_000;
    const track = quantisedTrack(N, 36);
    for (const [modelId, mk] of [['htdemucs6s', fakeHtSession], ['scnet4', fakeScSession]]) {
      const plan = planFor(modelId, N);
      const sess = mk();
      const runner = new SegmentRunner({ ort: fakeOrt, session: sess, plan, x: track, stats: trackStats(track[0], track[1], N) });
      const a = runner.decode(await runner.run(1), 1);
      let pauses = 0;
      const b = await runner.decodeAsync(await runner.run(1), 1, true, async () => { pauses++; });
      assert.ok(pauses >= plan.S, `${modelId}: ${pauses} pauses`);
      for (let s = 0; s < plan.S; s++) for (let c = 0; c < 2; c++) assert.equal(maxAbsDiff(a[s][c], b[s][c]), 0, `${modelId} s${s} c${c}`);
    }
  });
});
