// S5: CQT plan and transform, ChordMini windows, smoothing and beat chords
// (ARCHITECTURE.md §12 S5, [ANA §4.1–4.3]).
// Run: node --test test/unit/cqt.test.mjs   (plan-file tests skip when SESSION_MODELS is unset)

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  loadCqtPlan, cqt, cqtDownsample, cqtFrameCount, CQT_LOG_EPS,
} from '../../js/analysis/cqt.js';
import {
  CHORD_LABELS, CHORD_ROOTS, CHORD_QUALITIES, CHORD_X, CHORD_N, CHORDMINI, triadOf, chordTones,
  runChordMini, smoothArgmax, chordSegments, decodeChords, beatChords,
} from '../../js/analysis/chords.js';
import { MODELS, localModelPath } from '../../js/contracts/models.js';

const MODELS_DIR = process.env.SESSION_MODELS;
const PLAN_FILE = MODELS_DIR ? path.join(MODELS_DIR, localModelPath(MODELS.cqtplan)) : null;
const havePlan = Boolean(PLAN_FILE && existsSync(PLAN_FILE));
if (!havePlan) console.warn(`cqt.test: SESSION_MODELS ${MODELS_DIR ? `has no ${localModelPath(MODELS.cqtplan)}` : 'is unset'}; plan-file tests are skipped`);
const SKIP_PLAN = havePlan ? false : 'SESSION_MODELS unset (cqt-plan.bin not available)';

/** Deterministic uniform noise in [−a, a) (32-bit LCG). */
function noise(n, a = 1, seed = 1) {
  const out = new Float32Array(n);
  let s = seed >>> 0;
  for (let i = 0; i < n; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    out[i] = (s / 4294967296 - 0.5) * 2 * a;
  }
  return out;
}

/**
 * A synthetic but well-formed plan in the cqt-plan.bin layout (§A4.2): 6 octaves of 24 bins at the
 * registry's rates and hops, two coefficients per bin.
 */
function makePlanBytes({ early = 1, octaves = 6, bpo = 24, fft = 512, hop = 2048, sr = 22050, taps = 255, mutate } = {}) {
  const nBins = octaves * bpo;
  const gen = new TextEncoder().encode('synthetic test plan');
  const C = nBins * 2;
  const half = (taps + 1) / 2;
  const align = (v) => Math.ceil(v / 4) * 4;
  let off = 128;
  const genOff = off; off = align(off + gen.length);
  const octOff = off; off += octaves * 32;
  const rowOff = off; off += (nBins + 1) * 4;
  const binOff = off; off += C * 4;
  const coefOff = off; off += C * 8;
  const lenOff = off; off += nBins * 4;
  const downOff = off; off += half * 4;
  const buf = new ArrayBuffer(off);
  const dv = new DataView(buf);
  const u8 = new Uint8Array(buf);
  dv.setUint32(0, 0x5451434d, true); dv.setUint32(4, 1, true); dv.setUint32(8, 128, true); dv.setUint32(12, 1, true);
  dv.setFloat64(16, sr, true); dv.setUint32(24, hop, true); dv.setUint32(28, nBins, true); dv.setUint32(32, bpo, true);
  dv.setUint32(36, early, true); dv.setFloat64(40, 32.70319566257483, true); dv.setUint32(48, octaves, true);
  dv.setUint32(52, taps, true); dv.setUint32(56, C, true); dv.setUint32(60, off - 128, true);
  dv.setUint32(64, gen.length, true); dv.setUint32(68, genOff, true);
  [octOff, rowOff, binOff, coefOff, lenOff, downOff].forEach((v, i) => dv.setUint32(72 + 4 * i, v, true));
  u8.set(gen, genOff);
  for (let o = 0; o < octaves; o++) {
    const b = octOff + 32 * o;
    dv.setUint32(b, o, true); dv.setFloat64(b + 4, sr / 2 ** (early + o), true); dv.setUint32(b + 12, hop / 2 ** (early + o), true);
    dv.setUint32(b + 16, fft, true); dv.setUint32(b + 20, nBins - bpo * (o + 1), true); dv.setUint32(b + 24, bpo, true);
  }
  for (let b = 0; b <= nBins; b++) dv.setUint32(rowOff + 4 * b, 2 * b, true);
  for (let b = 0; b < nBins; b++) {
    const local = b % bpo;
    dv.setUint32(binOff + 8 * b, 2 + 10 * local, true);
    dv.setUint32(binOff + 8 * b + 4, 3 + 10 * local, true);
    dv.setFloat32(coefOff + 16 * b, 1, true); dv.setFloat32(coefOff + 16 * b + 4, 0.25, true);
    dv.setFloat32(coefOff + 16 * b + 8, -0.5, true); dv.setFloat32(coefOff + 16 * b + 12, 0.75, true);
    dv.setFloat32(lenOff + 4 * b, 100 + b, true);
  }
  for (let d = 0; d < half; d++) dv.setFloat32(downOff + 4 * d, d === 0 ? 0.35 : (0.3 * Math.sin(0.5 * Math.PI * d)) / (d * Math.PI / 2) * Math.exp(-d / 40), true);
  mutate?.(dv, { octOff, rowOff, binOff, coefOff, lenOff, downOff, genOff });
  u8.set(createHash('sha256').update(u8.subarray(128)).digest(), 96);
  return u8;
}

/** SHA-256 hex of a plan's payload, everything after the 128-byte header. @param {Uint8Array} bytes */
const payloadSha256 = (bytes) => createHash('sha256').update(bytes.subarray(128)).digest('hex');

/** Independent CQT: direct-form decimation and a naive DFT of the needed bins (float64). */
function naiveCqt(plan, x) {
  const { downsample: ds } = plan;
  const levels = [Float64Array.from(x)];
  const maxLevel = plan.earlyDownsampleCount + Math.max(...plan.octaves.map((o) => o.index));
  for (let k = 1; k <= maxLevel; k++) {
    const src = levels[k - 1];
    const out = new Float64Array(Math.ceil(src.length / 2));
    for (let i = 0; i < out.length; i++) {
      let acc = 0;
      for (let tap = 0; tap < ds.tapCount; tap++) {
        const j = 2 * i + tap - ds.delay;
        if (j >= 0 && j < src.length) acc += ds.halfCoefficients[Math.abs(tap - ds.delay)] * src[j];
      }
      out[i] = Math.fround(ds.gain * acc);
    }
    levels.push(out);
  }
  const frames = cqtFrameCount(x.length, plan);
  const nBins = plan.config.nBins;
  const F = new Float64Array(frames * nBins);
  for (const o of plan.octaves) {
    const s = levels[plan.earlyDownsampleCount + o.index];
    const N = o.fftSize;
    for (let t = 0; t < frames; t++) {
      for (let b = o.binStart; b < o.binStart + o.binCount; b++) {
        let sr = 0;
        let si = 0;
        for (let k = plan.rowOffsets[b]; k < plan.rowOffsets[b + 1]; k++) {
          const f = plan.fftBins[k];
          let xr = 0;
          let xi = 0;
          for (let n = 0; n < N; n++) {
            const j = o.hopLength * t - N / 2 + n;
            const v = j >= 0 && j < s.length ? s[j] : 0;
            xr += v * Math.cos((2 * Math.PI * f * n) / N);
            xi -= v * Math.sin((2 * Math.PI * f * n) / N);
          }
          const cr = plan.coefficients[2 * k];
          const ci = plan.coefficients[2 * k + 1];
          sr += cr * xr - ci * xi;
          si += cr * xi + ci * xr;
        }
        F[t * nBins + b] = Math.log(Math.hypot(sr, si) + CQT_LOG_EPS);
      }
    }
  }
  return { F, frames };
}

describe('CQT plan decoding', () => {
  test('a synthetic plan decodes with every header field and array', () => {
    const bytes = makePlanBytes();
    const p = loadCqtPlan(bytes);
    assert.equal(p.formatVersion, 1);
    assert.equal(p.generator, 'synthetic test plan');
    assert.deepEqual(p.config, { sampleRate: 22050, hopLength: 2048, nBins: 144, binsPerOctave: 24, fmin: 32.70319566257483, output: 'logMagnitude' });
    assert.equal(p.earlyDownsampleCount, 1);
    assert.equal(p.octaves.length, 6);
    assert.equal(p.coefficientCount, 288);
    assert.equal(p.rowOffsets.length, 145);
    assert.equal(p.fftBins[1], 3);
    assert.equal(p.coefficients[3], 0.75);
    assert.equal(p.binLengths[143], 243);
    assert.equal(p.downsample.halfCoefficients.length, 128);
    assert.equal(p.downsample.delay, 127);
    assert.equal(p.downsample.gain, Math.SQRT2);
    assert.equal(p.payloadSha256, payloadSha256(bytes));
    // The decoded arrays are copies: changing the input does not change the plan.
    bytes[200] ^= 0xff;
    assert.equal(loadCqtPlan(makePlanBytes()).fftBins[1], p.fftBins[1]);
  });

  test('malformed plans are rejected', () => {
    const good = makePlanBytes();
    const bad = (fn) => { const b = good.slice(); fn(new DataView(b.buffer)); return b; };
    assert.throws(() => loadCqtPlan(good.subarray(0, 100)), /shorter than its header/);
    assert.throws(() => loadCqtPlan(bad((dv) => dv.setUint32(0, 1, true))), /magic/);
    assert.throws(() => loadCqtPlan(bad((dv) => dv.setUint32(8, 64, true))), /header size/);
    assert.throws(() => loadCqtPlan(good.subarray(0, good.length - 4)), /payload size/);
    assert.throws(() => loadCqtPlan(bad((dv) => dv.setUint32(12, 2, true))), /output kind/);
    assert.throws(() => loadCqtPlan(bad((dv) => dv.setUint32(76, dv.getUint32(76, true) + 2, true))), /aligned|range/);
    assert.throws(() => loadCqtPlan(makePlanBytes({ mutate: (dv, o) => dv.setUint32(o.binOff, 400, true) })), /outside the 512-point spectrum/);
    assert.throws(() => loadCqtPlan(makePlanBytes({ mutate: (dv, o) => dv.setUint32(o.rowOff + 8, 1, true) })), /monotonic/);
    assert.throws(() => loadCqtPlan(makePlanBytes({ mutate: (dv, o) => dv.setUint32(o.octOff + 20, 0, true) })), /high frequencies to low/);
    assert.throws(() => loadCqtPlan(makePlanBytes({ mutate: (dv) => dv.setUint32(48, 5, true) })), /octave count/);
    assert.doesNotThrow(() => loadCqtPlan(makePlanBytes({ octaves: 5 })), 'a consistent 5-octave, 120-bin plan is valid');
  });

  test('registry cqt-plan.bin header values (§A4.2)', { skip: SKIP_PLAN }, () => {
    const bytes = readFileSync(/** @type {string} */ (PLAN_FILE));
    assert.equal(bytes.length, MODELS.cqtplan.bytes);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), MODELS.cqtplan.sha256);
    const p = loadCqtPlan(bytes);
    assert.equal(p.formatVersion, 1);
    assert.match(p.generator, /^librosa==0\.11\.0;/);
    assert.equal(p.config.output, 'logMagnitude');
    assert.equal(p.config.sampleRate, 22050);
    assert.equal(p.config.hopLength, 2048);
    assert.equal(p.config.nBins, 144);
    assert.equal(p.config.binsPerOctave, 24);
    assert.equal(p.config.fmin, 32.70319566257483);
    assert.equal(p.earlyDownsampleCount, 1);
    assert.equal(p.octaves.length, 6);
    assert.equal(p.downsample.tapCount, 255);
    assert.equal(p.coefficientCount, 1818);
    assert.equal(p.payloadBytes, bytes.length - 128);
    p.octaves.forEach((o, i) => {
      assert.deepEqual(o, { index: i, sampleRate: 11025 / 2 ** i, hopLength: 1024 / 2 ** i, fftSize: 512, binStart: 120 - 24 * i, binCount: 24 }, `octave ${i}`);
    });
    assert.equal(p.rowOffsets[144], 1818);
    assert.equal(payloadSha256(bytes), p.payloadSha256, 'payload SHA-256 recorded in the header');
    // The half filter is symmetric-Kaiser data: the centre tap is the largest.
    const h = p.downsample.halfCoefficients;
    assert.ok(h.every((v) => Math.abs(v) <= h[0]));
  });
});

describe('CQT transform', () => {
  test('frame count = min over octaves of 1 + floor(len / hop) (36 s → 388 frames, §A4.1)', () => {
    const p = loadCqtPlan(makePlanBytes());
    assert.equal(cqtFrameCount(36 * 22050, p), 388);
    assert.equal(cqtFrameCount(2, p), 1);
    assert.throws(() => cqtFrameCount(1, p), /shorter than the plan/);
    // Direct evaluation of the frameCount.es.ts rule on odd lengths.
    for (const n of [3, 1000, 4097, 22051, 100001]) {
      let want = Infinity;
      for (const o of p.octaves) {
        let len = n;
        for (let k = 0; k < 1 + o.index; k++) len = Math.ceil(len / 2);
        want = Math.min(want, 1 + Math.floor(len / o.hopLength));
      }
      assert.equal(cqtFrameCount(n, p), want, `n = ${n}`);
    }
  });

  test('cqtDownsample equals the direct formula (zeros outside, length ceil(n/2))', () => {
    const p = loadCqtPlan(makePlanBytes());
    for (const n of [1, 2, 7, 300, 1001]) {
      const x = noise(n, 1, n);
      const y = cqtDownsample(x, p.downsample);
      assert.equal(y.length, Math.ceil(n / 2));
      for (let i = 0; i < y.length; i++) {
        let acc = 0;
        for (let tap = 0; tap < 255; tap++) {
          const j = 2 * i + tap - 127;
          if (j >= 0 && j < n) acc += p.downsample.halfCoefficients[Math.abs(tap - 127)] * x[j];
        }
        assert.ok(Math.abs(y[i] - Math.SQRT2 * acc) <= 1e-6 * (1 + Math.abs(acc)), `n ${n} i ${i}`);
      }
    }
  });

  test('cqt equals an independent naive implementation (synthetic plan)', () => {
    const p = loadCqtPlan(makePlanBytes());
    const x = noise(22050, 0.5, 7);
    const got = cqt(p, x);
    const want = naiveCqt(p, x);
    assert.equal(got.frames, want.frames);
    assert.equal(got.nBins, 144);
    let m = 0;
    for (let i = 0; i < want.F.length; i++) m = Math.max(m, Math.abs(got.F[i] - want.F[i]));
    assert.ok(m < 1e-4, `max |Δ| ${m}`);
  });

  test('cqt equals an independent naive implementation (registry plan)', { skip: SKIP_PLAN }, () => {
    const p = loadCqtPlan(readFileSync(/** @type {string} */ (PLAN_FILE)));
    const x = noise(22050, 0.3, 3);
    for (let i = 0; i < x.length; i++) x[i] += 0.3 * Math.sin((2 * Math.PI * 330 * i) / 22050);
    const got = cqt(p, x);
    const want = naiveCqt(p, x);
    let m = 0;
    for (let i = 0; i < want.F.length; i++) m = Math.max(m, Math.abs(got.F[i] - want.F[i]));
    assert.ok(m < 1e-4, `max |Δ| ${m}`);
  });

  test('a 440 Hz sine peaks at CQT bin 90 ± 1 (registry plan)', { skip: SKIP_PLAN }, () => {
    const p = loadCqtPlan(readFileSync(/** @type {string} */ (PLAN_FILE)));
    assert.ok(Math.abs(p.config.fmin * 2 ** (90 / p.config.binsPerOctave) - 440) < 0.1);
    const x = new Float32Array(3 * 22050);
    for (let i = 0; i < x.length; i++) x[i] = 0.5 * Math.sin((2 * Math.PI * 440 * i) / 22050);
    const { F, frames } = cqt(p, x);
    assert.equal(frames, 33);
    for (const t of [8, 16, 24]) {
      let best = 0;
      for (let b = 1; b < 144; b++) if (F[t * 144 + b] > F[t * 144 + best]) best = b;
      assert.ok(Math.abs(best - 90) <= 1, `frame ${t}: peak bin ${best}`);
    }
    // Silence gives log(1e-6) everywhere.
    const z = cqt(p, new Float32Array(22050));
    assert.ok(z.F.every((v) => Math.abs(v - Math.log(1e-6)) < 1e-6));
  });

  test('cqt honours an aborted signal', () => {
    const p = loadCqtPlan(makePlanBytes());
    const ac = new AbortController();
    ac.abort();
    assert.throws(() => cqt(p, new Float32Array(5000), { signal: ac.signal }), { name: 'AbortError' });
  });
});

describe('ChordMini vocabulary', () => {
  test('CHORD_LABELS has 170 entries in the §A4.1 order', () => {
    assert.equal(CHORD_LABELS.length, 170);
    assert.equal(CHORD_LABELS[0], 'C:min');
    assert.equal(CHORD_LABELS[1], 'C');
    assert.equal(CHORD_LABELS[13], 'C:sus4');
    assert.equal(CHORD_LABELS[14], 'C#:min');
    assert.equal(CHORD_LABELS[15], 'C#');
    assert.equal(CHORD_LABELS[14 * 9 + 1], 'A');
    assert.equal(CHORD_LABELS[14 * 9], 'A:min');
    assert.equal(CHORD_LABELS[14 * 11 + 8], 'B:maj7');
    assert.equal(CHORD_LABELS[167], 'B:sus4');
    assert.equal(CHORD_LABELS[168], 'X');
    assert.equal(CHORD_LABELS[169], 'N');
    assert.equal(CHORD_X, 168);
    assert.equal(CHORD_N, 169);
    assert.equal(new Set(CHORD_LABELS).size, 170);
    assert.deepEqual([...CHORD_ROOTS], ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']);
    assert.deepEqual([...CHORD_QUALITIES], ['min', 'maj', 'dim', 'aug', 'min6', 'maj6', 'min7', 'minmaj7', 'maj7', '7', 'dim7', 'hdim7', 'sus2', 'sus4']);
    for (let r = 0; r < 12; r++) {
      for (let q = 0; q < 14; q++) {
        const want = CHORD_QUALITIES[q] === 'maj' ? CHORD_ROOTS[r] : `${CHORD_ROOTS[r]}:${CHORD_QUALITIES[q]}`;
        assert.equal(CHORD_LABELS[14 * r + q], want);
      }
    }
  });

  test('triadOf follows §A4.3 and chordTones §A4.6', () => {
    const want = { min: 'min', maj: 'maj', dim: 'dim', aug: 'aug', min6: 'min', maj6: 'maj', min7: 'min', minmaj7: 'min', maj7: 'maj', 7: 'maj', dim7: 'dim', hdim7: 'dim', sus2: 'sus', sus4: 'sus' };
    for (let r = 0; r < 12; r++) {
      CHORD_QUALITIES.forEach((q, i) => assert.deepEqual(triadOf(14 * r + i), { root: r, q: want[q] }, `${r} ${q}`));
    }
    assert.equal(triadOf(168), null);
    assert.equal(triadOf(169), null);
    assert.equal(triadOf(-1), null);
    assert.deepEqual(chordTones(1), [0, 4, 7]);
    assert.deepEqual(chordTones(14 * 9), [9, 0, 4]);
    assert.deepEqual(chordTones(14 * 7 + 9), [7, 11, 2, 5]);
    assert.equal(chordTones(169), null);
  });
});

describe('ChordMini windows, smoothing, segments, beat chords', () => {
  const fakeOrt = { Tensor: class { constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims; } } };

  test('runChordMini cuts 16 × 108-frame zero-padded runs and keeps whole windows', async () => {
    const frames = 1800; // 17 windows → 2 runs; the last window has 72 padded frames
    const F = new Float32Array(frames * 144);
    for (let t = 0; t < frames; t++) F[t * 144] = t + 1;
    const calls = [];
    const session = {
      inputNames: ['features'],
      outputNames: ['logits'],
      async run(feeds) {
        const x = feeds.features;
        calls.push({ dims: x.dims, type: x.type, first: x.data[0], last: x.data[(16 * 108 - 1) * 144] });
        const out = new Float32Array(16 * 108 * 170);
        for (let i = 0; i < 16 * 108; i++) out[i * 170] = x.data[i * 144]; // echo the frame's marker
        return { logits: { data: out } };
      },
    };
    let progress = [];
    const logits = await runChordMini(session, F, frames, fakeOrt, { onProgress: (r, n) => progress.push(`${r}/${n}`) });
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].dims, [16, 108, 144]);
    assert.equal(calls[0].type, 'float32');
    assert.equal(calls[0].first, 1);
    assert.equal(calls[1].first, 16 * 108 + 1);
    assert.equal(calls[1].last, 0, 'padded frames are zeros');
    assert.deepEqual(progress, ['1/2', '2/2']);
    assert.equal(logits.length, 17 * 108 * 170);
    for (let t = 0; t < 17 * 108; t++) assert.equal(logits[t * 170], t < frames ? t + 1 : 0);
    await assert.rejects(runChordMini(session, F, frames + 1, fakeOrt), /F has/);
  });

  test('smoothArgmax sums ±4 frames inside the window (padded frames count) and takes the first maximum', () => {
    const W = 108;
    const C = 170;
    const frames = W + 50;
    const L = new Float32Array(2 * W * C);
    const set = (t, c, v) => { L[t * C + c] = v; };
    // Window 0: class 5 strong on frames 0–9, class 7 on frames 10+. Frame 104's window ends at 107.
    for (let t = 0; t < W; t++) set(t, t < 10 ? 5 : 7, 1);
    // A single-frame blip of class 9 on frame 50 (outvoted by the 8 neighbours).
    set(50, 9, 3);
    // Window 1: real frames 108–157 vote for class 12 with weight 1, padded frames 158–215 for class
    // 11 with weight 2.
    for (let t = W; t < 2 * W; t++) set(t, t < frames ? 12 : 11, t < frames ? 1 : 2);
    // Frame 107 (last of window 0) must not see frames 108+ (class 12).
    const idx = smoothArgmax(L, frames);
    assert.equal(idx.length, frames);
    assert.equal(idx[0], 5);
    assert.equal(idx[5], 5);
    assert.equal(idx[9], 5, 'frames 5–9 (5 × class 5) against 10–13 (4 × class 7)');
    assert.equal(idx[10], 7, 'frames 6–9 (4 × class 5) against 10–14 (5 × class 7)');
    assert.equal(idx[50], 7, 'blip outvoted');
    assert.equal(idx[107], 7, 'windows are never crossed');
    assert.equal(idx[108], 12);
    assert.equal(idx[157], 11, 'the last real frame: 5 real frames × 1 (class 12) against 4 padded frames × 2 (class 11)');
    assert.equal(idx[150], 12);
    assert.throws(() => smoothArgmax(L.subarray(0, W * C), frames), /whole windows/);
  });

  test('the smoothing radius is exactly 4 frames', () => {
    const L = new Float32Array(108 * 170);
    for (let t = 0; t < 108; t++) L[t * 170] = 1; // class 0 everywhere
    L[16 * 170 + 3] = 10; // one strong frame of class 3
    const idx = smoothArgmax(L, 108);
    assert.equal(idx[20], 3, 'frame 20 sees frame 16 (4 away): 10 > 9');
    assert.equal(idx[12], 3, 'frame 12 sees frame 16');
    assert.equal(idx[21], 0, 'frame 21 is 5 away');
    assert.equal(idx[11], 0);
  });

  test('first maximum wins exact ties', () => {
    const L = new Float32Array(108 * 170);
    for (let t = 0; t < 108; t++) {
      L[t * 170 + 30] = 2;
      L[t * 170 + 20] = 2;
    }
    assert.ok(smoothArgmax(L, 108).every((v) => v === 20));
  });

  test('segments are runs of equal index, labels from CHORD_LABELS, times in 1 ms steps', () => {
    const seg = chordSegments([1, 1, 1, 14, 14, 169]);
    const fd = CHORDMINI.frameS;
    assert.deepEqual(seg, [
      { start: 0, end: Math.round(3 * fd * 1000) / 1000, label: 'C' },
      { start: Math.round(3 * fd * 1000) / 1000, end: Math.round(5 * fd * 1000) / 1000, label: 'C#:min' },
      { start: Math.round(5 * fd * 1000) / 1000, end: Math.round(6 * fd * 1000) / 1000, label: 'N' },
    ]);
    assert.deepEqual(chordSegments([]), []);
    const L = new Float32Array(108 * 170);
    for (let t = 0; t < 108; t++) L[t * 170 + (t < 50 ? 1 : 99)] = 1;
    const d = decodeChords(L, 100);
    assert.equal(d.frameIdx.length, 100);
    assert.deepEqual(d.segments.map((s) => s.label), ['C', 'G']);
  });

  test('beat chords: most frequent smoothed index per beat, confidence = its share', () => {
    const fd = CHORDMINI.frameS;
    // 0.5 s beats, frames every 92.9 ms: beat 0 = frames 0–5, beat 1 = frames 6–10, …
    const frameIdx = new Uint8Array(40);
    frameIdx.fill(1); // C
    frameIdx[6] = 99; frameIdx[7] = 99; frameIdx[8] = 99; // beat 1: G ×3, C ×2
    // beat 2 = frames 11–16: N ×2, C#:min ×2, C, D#:min → tie N / C#:min → N (first)
    frameIdx[11] = 169; frameIdx[12] = 169; frameIdx[13] = 14; frameIdx[14] = 14; frameIdx[15] = 1; frameIdx[16] = 42;
    const beats = [0, 0.5, 1.0, 1.5, 2.0, 2.03];
    const r = beatChords(frameIdx, { beats, durationS: 40 * fd });
    const inBeat = (j) => { const out = []; for (let k = 0; k < 40; k++) { const t = k * fd; if (t >= beats[j] && t < (beats[j + 1] ?? 40 * fd)) out.push(k); } return out; };
    assert.deepEqual(inBeat(1), [6, 7, 8, 9, 10]);
    assert.equal(r.beatChord[0], 1);
    assert.equal(r.beatChordConf[0], 1);
    assert.equal(r.beatChord[1], 99);
    assert.equal(r.beatChordConf[1], 0.6);
    assert.equal(r.beatChord[2], 169, 'tie between N and C#:min → the one that occurs first');
    assert.deepEqual(inBeat(2), [11, 12, 13, 14, 15, 16]);
    assert.equal(r.beatChordConf[2], 0.3333);
    assert.equal(r.beatTriad[2], null);
    assert.deepEqual(r.beatTriad[1], { root: 7, q: 'maj' });
    // Beat 4 = [2.0, 2.03) holds no frame start → the frame nearest its middle, confidence 0.
    assert.deepEqual(inBeat(4), []);
    assert.equal(r.beatChordConf[4], 0);
    assert.equal(r.beatChord[4], frameIdx[Math.round(2.015 / fd)]);
    // The last beat runs to the song's duration.
    assert.equal(r.beatChord.length, beats.length);
    assert.equal(r.beatChordConf[5], 1);
  });
});

test('modules are pure: import without DOM, Web Audio or worker globals', async () => {
  const { spawnSync } = await import('node:child_process');
  const code = `
    for (const k of ['window', 'document', 'navigator', 'AudioContext', 'OfflineAudioContext', 'localStorage', 'Worker']) {
      Object.defineProperty(globalThis, k, { get() { throw new Error('touched ' + k); }, configurable: true });
    }
    for (const m of ['cqt', 'chords', 'key', 'jumpgraph', 'intensity', 'stage-b']) await import(new URL('../../js/analysis/' + m + '.js', ${JSON.stringify(import.meta.url)}));
    console.debug('ok');`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
});
