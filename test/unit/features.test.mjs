// Unit tests for the follower front end (ARCHITECTURE.md §12 R2 "features"): bands, levels, chroma,
// gain invariance, the onset scale and its pre-seeding, the shared onset picker, the reference gate,
// the low-resolution features, the coarse tier's dense candidates and activity masking (fix round 4),
// the Framer, the `.bin` format and module purity.
//
//   node --test test/unit/features.test.mjs

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { FeatureExtractor, Framer, buildBandMap, bandCount, buildChromaMap, frameParams, SCALE_MIN, ONSET_HISTORY } from '../../js/follow/features.js';
import { OnsetPicker, pickOnsets, onsetRate } from '../../js/follow/onsets.js';
import { refActivity, estimateBleedGain, ActivityGate, GATE } from '../../js/follow/gate.js';
import { buildLowres, LowresBuilder, lowresWindow, CoarseTier, COARSE, LOWRES } from '../../js/follow/coarse.js';
import { computeReference, encodeRef, decodeRef, REF_MAGIC } from '../../js/follow/reference.js';
import { FineTracker } from '../../js/follow/oltw.js';
import { followProfile } from '../../js/follow/profile.js';
import { percentile, RunningPercentile } from '../../js/dsp/stats.js';
import { FEATURE_VERSION } from '../../js/contracts/constants.js';
import { strummedChord, renderPart, drums, makeRng, makeTempoMap, fixtureGrid, makeFixture, butter, lfilter, SR } from '../fixtures/ks-guitar.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const MODULES = ['js/follow/features.js', 'js/follow/onsets.js', 'js/follow/gate.js', 'js/follow/oltw.js',
  'js/follow/coarse.js', 'js/follow/follower.js', 'js/follow/reference.js', 'js/follow/profile.js'];

/**
 * Run a signal through a fresh extractor (frames from sample 0).
 * @param {Float32Array} x
 * @param {number} [sr]
 */
function extract(x, sr = SR) {
  const fe = new FeatureExtractor({ sr });
  /** @type {import('../../js/follow/features.js').FrameFeatures[]} */
  const out = [];
  new Framer({ hop: fe.hop, nfft: fe.nfft }).push(x, 0, (_i, _ws, f) => out.push(fe.process(f)));
  return { fe, out };
}

// =============================================================================================
describe('bands and levels', () => {
  test('NB = 77 at 44.1 kHz and 75 at 48 kHz; D = 89 at 44.1 kHz; hop and NFFT', () => {
    const a = new FeatureExtractor({ sr: 44100 });
    const b = new FeatureExtractor({ sr: 48000 });
    assert.equal(a.NB, 77);
    assert.equal(a.D, 89);
    assert.equal(b.NB, 75);
    assert.equal(b.D, 87);
    assert.deepEqual(frameParams(44100), { hop: 882, nfft: 2048 });
    assert.deepEqual(frameParams(48000), { hop: 960, nfft: 2048 });
    assert.deepEqual(frameParams(96000), { hop: 1920, nfft: 4096 });
    assert.equal(bandCount(buildBandMap(88200, 4096)), 77);
    assert.equal(bandCount(buildBandMap(96000, 4096)), 75);
    // Bins below 60 Hz and above 10 kHz are unused; bands are numbered without gaps.
    const m = buildBandMap(44100, 2048);
    const df = 44100 / 2048;
    for (let k = 0; k < m.length; k++) if (k * df < 60 || k * df > 10000) assert.equal(m[k], -1, `bin ${k}`);
    const used = new Set(Array.from(m).filter((v) => v >= 0));
    assert.equal(used.size, 77);
    for (let b2 = 0; b2 < 77; b2++) assert.ok(used.has(b2));
  });

  test('a full-scale sine: peak bin 0 ± 0.5 dB, levelDb +1.76 ± 0.5 dB', () => {
    const fe = new FeatureExtractor({ sr: SR });
    const k = 40; // bin-centred: 861.3 Hz
    const f = (k * SR) / fe.nfft;
    const x = new Float32Array(fe.nfft);
    for (let t = 0; t < x.length; t++) x[t] = Math.sin((2 * Math.PI * f * t) / SR);
    const r = fe.process(x);
    const peakDb = 10 * Math.log10(fe.P[k]);
    assert.ok(Math.abs(peakDb) <= 0.5, `peak bin ${peakDb} dB`);
    assert.ok(Math.abs(r.levelDb - 1.76) <= 0.5, `levelDb ${r.levelDb}`);
    // levelDb sums the main lobe, so it holds off bin centre too (1 kHz).
    const y = new Float32Array(fe.nfft);
    for (let t = 0; t < y.length; t++) y[t] = Math.sin((2 * Math.PI * 1000 * t) / SR);
    const r2 = new FeatureExtractor({ sr: SR }).process(y);
    assert.ok(Math.abs(r2.levelDb - 1.76) <= 0.5, `1 kHz levelDb ${r2.levelDb}`);
  });

  test('A440 chroma peaks at pitch class 9', () => {
    const fe = new FeatureExtractor({ sr: SR });
    const x = new Float32Array(fe.nfft);
    for (let t = 0; t < x.length; t++) x[t] = 0.5 * Math.sin((2 * Math.PI * 440 * t) / SR);
    const r = fe.process(x);
    const chroma = Array.from(r.F.subarray(fe.NB));
    assert.equal(chroma.indexOf(Math.max(...chroma)), 9);
    // L2 = 0.25 (chroma weight).
    assert.ok(Math.abs(Math.hypot(...chroma) - 0.25) < 1e-6);
    const cm = buildChromaMap(SR, 2048);
    assert.equal(cm[Math.round((440 * 2048) / SR)], 9);
  });
});

// =============================================================================================
describe('gain invariance and the onset scale', () => {
  test('−20 dB input gain changes the onset and chroma parts of F by < 5 % (L1) after 500 frames', () => {
    const { audio } = strummedChord({ chord: 'E', seconds: 30 });
    const quiet = audio.map((v) => v * 0.1);
    const a = extract(audio);
    const b = extract(quiet);
    const { NB, D } = a.fe;
    let on = 0, onD = 0, ch = 0, chD = 0;
    for (let i = 500; i < a.out.length; i++) {
      for (let k = 0; k < D; k++) {
        const x = a.out[i].F[k];
        const d = Math.abs(x - b.out[i].F[k]);
        if (k < NB) { on += Math.abs(x); onD += d; } else { ch += Math.abs(x); chD += d; }
      }
    }
    const onPct = (100 * onD) / on;
    const chPct = (100 * chD) / ch;
    assert.ok(a.out.length - 500 > 900, 'enough frames after warm-up');
    assert.ok(on > 0 && ch > 0);
    assert.ok(onPct < 5, `onset part changed ${onPct} %`);
    assert.ok(chPct < 5, `chroma part changed ${chPct} %`);

    // The same comparison with GF's absolute chroma log10(1 + 1e4·P) shows what the level-relative
    // amendment fixes (the test can see a change when there is one).
    const absChroma = (/** @type {Float32Array} */ x) => {
      const fe = new FeatureExtractor({ sr: SR });
      const cm = fe.chromaOf;
      /** @type {Float64Array[]} */
      const rows = [];
      new Framer({ hop: fe.hop, nfft: fe.nfft }).push(x, 0, (_i, _ws, f) => {
        fe.process(f);
        const c = new Float64Array(12);
        for (let k = 0; k < fe.P.length; k++) if (cm[k] >= 0) c[cm[k]] += Math.log10(1 + 1e4 * fe.P[k]);
        const n = Math.hypot(...c) || 1;
        rows.push(c.map((v) => (0.25 * v) / n));
      });
      return rows;
    };
    const ga = absChroma(audio);
    const gb = absChroma(quiet);
    let s = 0, sd = 0;
    for (let i = 500; i < ga.length; i++) for (let k = 0; k < 12; k++) { s += Math.abs(ga[i][k]); sd += Math.abs(ga[i][k] - gb[i][k]); }
    assert.ok((100 * sd) / s > 5, `GF absolute chroma changes by ${(100 * sd) / s} % (expected > 5 %)`);
  });

  test('the onset scale is finite and non-saturating from frame 1', () => {
    const { audio } = strummedChord({ seconds: 6, periodS: 0.5 });
    const { fe, out } = extract(audio);
    const clip = 16 / fe.NB;
    let nonzero = 0;
    let clipped = 0;
    for (let i = 0; i < out.length; i++) {
      assert.ok(Number.isFinite(out[i].scale) && out[i].scale >= 1e-3, `frame ${i} scale ${out[i].scale}`);
      if (i < 100) {
        for (let b = 0; b < fe.NB; b++) {
          const v = out[i].F[b];
          if (v > 0) { nonzero++; if (v >= clip - 1e-7) clipped++; }
        }
      }
    }
    assert.ok(nonzero > 500, 'the first strums produce onsets');
    assert.ok(clipped / nonzero < 0.05, `${clipped} of ${nonzero} onset values at the clip in the first 100 frames`);
    // The first strum frame is not saturated: its scale comes from the filled entries (here the quiet
    // lead-in and the strum itself), so ΣO/scale stays small; GF's zero-filled ring would give
    // scale = 1e−3 and ΣO/scale ≈ 1000×.
    const first = out.findIndex((r) => r.onsetRaw > 1);
    assert.ok(first >= 0 && first < 30, `first onset frame ${first}`);
    assert.ok(out[first].flux < 10, `first onset flux ${out[first].flux}`);
    assert.ok(out[first].onsetRaw / 1e-3 > 1000, 'a zero-filled ring would saturate it');
  });

  test('seedOnsetHistory makes the first live frames use the seeded p95', () => {
    const ref = extract(renderPart({ fromBar: 8, toBar: 16 }).audio).out.map((r) => r.onsetRaw).slice(0, 500);
    const p95 = percentile(ref, 0.95);
    const fe = new FeatureExtractor({ sr: SR });
    fe.seedOnsetHistory(ref);
    // Bin resolution of the running percentile: (1e3/1e-4)^(1/512) ≈ 3.2 %.
    assert.ok(Math.abs(fe.currentScale() / p95 - 1) < 0.035, `scale ${fe.currentScale()} vs p95 ${p95}`);
    // The first live frames (a quiet start, then a strum) keep the seeded scale.
    const live = strummedChord({ seconds: 4 }).audio;
    const scales = [];
    new Framer({ hop: fe.hop, nfft: fe.nfft }).push(live, 0, (_i, _ws, f) => scales.push(fe.process(f).scale));
    for (let i = 0; i < 10; i++) assert.ok(Math.abs(scales[i] / p95 - 1) < 0.05, `frame ${i}: scale ${scales[i]} vs ${p95}`);
    // Without seeding, the same start uses the live history only (a very different scale at first).
    const fresh = new FeatureExtractor({ sr: SR });
    let s0 = NaN;
    new Framer({ hop: fe.hop, nfft: fe.nfft }).push(live, 0, (i, _ws, f) => { const r = fresh.process(f); if (i === 3) s0 = r.scale; });
    assert.ok(Math.abs(s0 / p95 - 1) > 0.5, `unseeded scale ${s0} should differ from ${p95}`);
  });
});

// =============================================================================================
describe('onset picker', () => {
  test('finds every strum of the KS fixture within 1 frame, none closer than 50 ms', () => {
    const part = renderPart({ fromBar: 0, toBar: 16 }); // verse + chorus: 112 strums
    const { fe, out } = extract(part.audio);
    const { active } = refActivity(out.map((r) => r.levelDb));
    const picks = pickOnsets(out.map((r) => r.flux), active, { fps: 50 });
    const pf = [];
    picks.forEach((v, i) => { if (v) pf.push(i); });
    // Window-start framing: an onset at time t sits at the window centre of frame t·fps − nfft/(2·hop).
    const expected = (/** @type {number} */ t) => Math.round(t * 50 - fe.nfft / (2 * fe.hop));
    const strums = part.events.filter((e) => e.kind === 'strum');
    assert.equal(strums.length, 112);
    const matched = new Set();
    for (const e of strums) {
      const c = expected(e.time);
      const near = pf.filter((p) => Math.abs(p - c) <= 1);
      assert.ok(near.length >= 1, `strum at ${e.time.toFixed(3)} s (frame ${c}) not found; picks nearby ${pf.filter((p) => Math.abs(p - c) < 6)}`);
      near.forEach((p) => matched.add(p));
    }
    for (let k = 1; k < pf.length; k++) assert.ok((pf[k] - pf[k - 1]) / 50 >= 0.05 - 1e-9, `picks ${pf[k - 1]} and ${pf[k]} closer than 50 ms`);
    const extra = pf.filter((p) => !matched.has(p)).length;
    assert.ok(extra <= 0.05 * strums.length, `${extra} picks not at a strum`);
    // onsetRate over the verse (6 strums per 2 s bar = 3/s).
    const rate = onsetRate(picks, expected(0.25), expected(0.25 + 16), 50);
    assert.ok(Math.abs(rate - 3) < 0.35, `verse onset rate ${rate}`);
  });

  test('the whole 38-bar score: every strum except right after the riff, the riff notes, few extra picks', () => {
    // Known limitation (documented in the handback): the riff's single notes reach ΣO/scale of 6–18
    // and hold the 10 s p95 scale high into the first two bars of the second chorus (bars 28–29),
    // where the quieter up-strums fall below the threshold. Everything else is found within 1 frame.
    const part = renderPart({ fromBar: 0, toBar: 38 });
    const { fe, out } = extract(part.audio);
    const { active } = refActivity(Float32Array.from(out.map((r) => r.levelDb)));
    const picks = pickOnsets(out.map((r) => r.flux), active, { fps: 50 });
    const pf = [];
    picks.forEach((v, i) => { if (v) pf.push(i); });
    const expected = (/** @type {number} */ t) => Math.round(t * 50 - fe.nfft / (2 * fe.hop));
    const found = (/** @type {{time: number}} */ e) => pf.some((p) => Math.abs(p - expected(e.time)) <= 1);
    const strums = part.events.filter((e) => e.kind === 'strum');
    const notes = part.events.filter((e) => e.kind === 'note');
    assert.equal(strums.length, 177);
    assert.equal(notes.length, 64);
    const postRiff = (/** @type {{beat: number}} */ e) => e.beat >= 4 * 28 && e.beat < 4 * 30;
    const missedElsewhere = strums.filter((e) => !postRiff(e) && !found(e));
    assert.equal(missedElsewhere.length, 0, `strums missed outside bars 28–29: ${missedElsewhere.map((e) => e.beat / 4)}`);
    const postRiffFound = strums.filter((e) => postRiff(e) && found(e)).length;
    assert.ok(postRiffFound >= 6, `${postRiffFound} of 16 strums found in bars 28–29`);
    const notesFound = notes.filter(found).length;
    assert.ok(notesFound >= 60, `${notesFound} of 64 riff notes found`);
    const events = part.events.map((e) => expected(e.time));
    const extra = pf.filter((p) => !events.some((c) => Math.abs(p - c) <= 1)).length;
    assert.ok(extra <= 0.06 * events.length, `${extra} picks at no event (of ${events.length} events)`);
    for (let k = 1; k < pf.length; k++) assert.ok(pf[k] - pf[k - 1] >= 3, 'picks ≥ 50 ms apart');
  });

  test('streaming picker: lag 1, local maximum, gate, minimum gap', () => {
    const p = new OnsetPicker({ fps: 50, minGapS: 0.05, threshold: 0.5 });
    const seq = [0, 0.2, 2, 1, 0.1, 3, 0.2, 2.5, 0.1, 0.1, 4, 4, 0.1, 0.9, 0.1, 0.1, 0.1, 0.1];
    const gate = seq.map((_, i) => i !== 13);
    const got = [];
    seq.forEach((v, i) => { if (p.push(v, gate[i])) got.push(i - 1); });
    // 2 at 2; 3 at 5 (gap 3 ≥ 2.5 frames); 2.5 at 7 is 2 frames after 5 → dropped; 4 at 10 (plateau,
    // the first frame wins); 0.9 at 13 is gate-closed.
    assert.deepEqual(got, [2, 5, 10]);
    assert.equal(p.lag, 1);
    assert.deepEqual(Array.from(pickOnsets(seq, gate)).flatMap((v, i) => (v ? [i] : [])), [2, 5, 10]);
  });
});

// =============================================================================================
describe('reference gate and bleed', () => {
  test('refActivity keeps a −60 dBFS leakage passage inactive after 20 s of guitar-free audio', () => {
    const guitar = renderPart({ fromBar: 0, toBar: 10, offsetS: 0.25 }).audio; // 20 s of strums, peak 0.5
    // Separation leakage: the band's mix at a low, continuous level (low-passed noise for bass and
    // keys plus quieter drum hits), 40 s long, normalised to −60 dBFS RMS.
    const leakS = 40;
    const rng = makeRng(21);
    const map = makeTempoMap(() => 1, leakS * 2);
    const dr = drums(rng, map.beatToTime, leakS * 2, leakS - 3, 1);
    const noise = lfilter(butter(2, 2000 / (SR / 2), 'low'), Float64Array.from({ length: leakS * SR }, () => rng.normal()));
    const leak = new Float32Array(leakS * SR);
    for (let k = 0; k < leak.length; k++) leak[k] = noise[k] + 0.25 * dr[k];
    let ss = 0;
    for (const v of leak) ss += v * v;
    const g = 10 ** (-60 / 20) / Math.sqrt(ss / leak.length);
    const x = new Float32Array(guitar.length + leak.length);
    x.set(guitar);
    for (let k = 0; k < leak.length; k++) x[guitar.length + k] = leak[k] * g;
    const lv = extract(x).out.map((r) => r.levelDb);
    const { active, p95Db } = refActivity(lv);
    const g0 = Math.ceil(guitar.length / 882); // first frame entirely in the leakage
    const gEnd = Math.floor((guitar.length - 2048) / 882);
    let on = 0;
    for (let i = 50; i < gEnd; i++) on += active[i];
    assert.ok(on / (gEnd - 50) > 0.9, `guitar passage active ${on}/${gEnd - 50}`);
    for (let i = g0 + 2; i < lv.length; i++) assert.equal(active[i], 0, `leakage frame ${i} (${(i / 50).toFixed(2)} s, ${lv[i].toFixed(1)} dB) active`);
    // The plain hysteresis (no song-relative floor) would reopen once lp has decayed to its floor:
    // the floor at p95 − 35 dB is what keeps the passage inactive.
    let lp = GATE.lp0Db;
    let open = false;
    let reopened = 0;
    for (let i = 0; i < lv.length; i++) {
      lp = Math.max(Math.max(lv[i], lp - 0.02), GATE.lpFloorDb);
      if (!open && lv[i] > lp + GATE.openDb) open = true;
      else if (open && lv[i] < lp + GATE.closeDb) open = false;
      if (open && i >= g0 + 20 * 50) reopened++;
    }
    assert.ok(reopened > 0, 'the hysteresis alone reopens on the leakage');
    assert.ok(p95Db > -20 && p95Db < 5, `p95 ${p95Db}`);
  });

  test('estimateBleedGain recovers a known coupling; the live gate subtracts it', () => {
    /** @param {Float32Array} live @param {Float32Array} back */
    const energies = (live, back) => {
      const fe = new FeatureExtractor({ sr: SR });
      const be = new FeatureExtractor({ sr: SR, energyOnly: true });
      const El = [], Eb = [];
      new Framer({ hop: 882, nfft: 2048, channels: 2 }).push([live, back], 0, (_i, _ws, v) => {
        El.push(fe.process(v[0]).E);
        Eb.push(be.process(v[1]).E);
      });
      return { El, Eb };
    };
    // A noise-free coupling of 0.05 in amplitude (0.0025 in energy), with a 3-frame round trip.
    const rng = makeRng(8);
    const map = makeTempoMap(() => 1, 20);
    const back = Float32Array.from(drums(rng, map.beatToTime, 20, 7, 1)).subarray(0, 8 * SR);
    const lag = 3 * 882;
    const live = new Float32Array(back.length);
    for (let k = lag; k < back.length; k++) live[k] = 0.05 * back[k - lag];
    const clean = energies(live, back);
    const G = estimateBleedGain(clean.El, clean.Eb, 3);
    const used = Array.from(G).filter((v) => v > 0);
    assert.ok(used.length > 60, `${used.length} bands with backing energy`);
    for (const v of used) assert.ok(Math.abs(v / (1.5 * 0.0025) - 1) < 0.02, `G ${v}`);
    // On the fixture's 5 s "guitar muted" segment (bleed + −50 dBFS noise) the estimated G keeps the
    // gate closed; without a bleed term the drums open it.
    const fx = makeFixture('steady', { backLevel: 1.0, seed: 3 });
    const cal = energies(/** @type {any} */ (fx.calib).live, /** @type {any} */ (fx.calib).back);
    const Gfx = estimateBleedGain(cal.El, cal.Eb, 0);
    const run = (/** @type {Float32Array|null} */ g) => {
      const gate = new ActivityGate({ fps: 50 });
      gate.setBleed(g, 0);
      let opened = 0;
      for (let t = 0; t < cal.El.length; t++) if (gate.update(cal.El[t], cal.Eb[t]).open && t > 25) opened++;
      return opened;
    };
    assert.ok(run(Gfx) <= 2, `gate opened ${run(Gfx)} times with the estimated G`);
    assert.ok(run(null) > 50, 'the drums open a gate without bleed subtraction');
  });

  test('the live gate: SILENT after 300 ms closed; it ends only after 3 of 4 open frames', () => {
    const gate = new ActivityGate({ fps: 50 });
    const loud = new Float32Array(77).fill(1 / 77); // 0 dB
    const quiet = new Float32Array(77).fill(1e-10); // −89 dB
    for (let k = 0; k < 50; k++) assert.equal(gate.update(loud, null).open, true);
    let r;
    for (let k = 1; k <= 15; k++) {
      r = gate.update(quiet, null);
      assert.equal(r.open, false);
      assert.equal(r.silent, k >= 15, `closed frame ${k}`);
    }
    // One open frame in four, then two in four: still SILENT.
    for (const pattern of [[1, 0, 0, 0, 1, 0, 0, 0], [1, 1, 0, 0, 1, 1, 0, 0]]) {
      for (const v of pattern) {
        r = gate.update(v ? loud : quiet, null);
        assert.equal(r.open, v === 1);
        assert.equal(r.silent, true, `pattern ${pattern} keeps SILENT`);
      }
    }
    // Three open frames among the last four end it, on the third.
    r = gate.update(loud, null);
    assert.equal(r.silent, true);
    r = gate.update(loud, null); // last four: 0 0 1 1
    assert.equal(r.silent, true);
    r = gate.update(loud, null); // 0 1 1 1
    assert.equal(r.silent, false);
  });

  test('adaptive bleed: a raised speaker volume does not keep the gate open on drums', () => {
    const gate = new ActivityGate({ fps: 50 });
    const NB = 77;
    const G0 = new Float32Array(NB).fill(0.003);
    gate.setBleed(G0, 0);
    gate.adaptBleed = true;
    const rng = makeRng(5);
    let diags = 0;
    let openLate = 0;
    // The real coupling is 4× the calibrated one (speaker volume +6 dB); the reference is inactive.
    for (let t = 0; t < 50 * 120; t++) {
      const Eb = new Float32Array(NB).map(() => 0.05 * (0.5 + rng.uniform()));
      const El = Eb.map((v) => v * 0.012 * (0.8 + 0.4 * rng.uniform()));
      const r = gate.update(El, Eb, { refActive: false });
      if (r.bleedDiag) diags++;
      if (t > 50 * 90 && r.open) openLate++;
    }
    const meanG = gate.G ? gate.G.reduce((a, b) => a + b, 0) / NB : 0;
    assert.ok(meanG > 0.012 && meanG < 0.03, `adapted G ${meanG}`);
    assert.ok(diags >= 2, `bleed diagnostics ${diags}`);
    assert.equal(openLate, 0);
    // Rate limit: at most ×1.5 per 10 s window.
    const g2 = new ActivityGate({ fps: 50 });
    g2.setBleed(G0, 0);
    g2.adaptBleed = true;
    for (let t = 0; t < 500; t++) {
      const Eb = new Float32Array(NB).fill(0.05);
      g2.update(Eb.map((v) => v * 1), Eb, { refActive: false });
    }
    for (const v of /** @type {Float32Array} */ (g2.G)) assert.ok(v <= 0.003 * 1.5 * 1.0001, `G ${v} exceeds the 10 s rate limit`);
  });
});

// =============================================================================================
describe('low-resolution features', () => {
  test('buildLowres on a unit step at frame 100 first changes low-res frame 6 (frames 75–104) and is causal', () => {
    const D = 89;
    const n = 300;
    const F = new Float32Array(n * D);
    for (let i = 100; i < n; i++) F.fill(1, i * D, (i + 1) * D);
    const lr = buildLowres(F, n, D);
    assert.equal(lr.length, Math.floor(n / 15) * D);
    const firstNonzero = (() => {
      for (let m = 0; m < lr.length / D; m++) if (lr.subarray(m * D, (m + 1) * D).some((v) => v !== 0)) return m;
      return -1;
    })();
    assert.equal(firstNonzero, 6);
    // Causality: changing frames ≥ 15m + 15 never changes low-res frames ≤ m.
    for (const m of [3, 6, 9, 14]) {
      const G = F.slice();
      for (let i = 15 * m + 15; i < n; i++) for (let d = 0; d < D; d++) G[i * D + d] = 0.37 + ((i + d) % 7) * 0.05;
      const lr2 = buildLowres(G, n, D);
      assert.deepEqual(Array.from(lr2.subarray(0, (m + 1) * D)), Array.from(lr.subarray(0, (m + 1) * D)), `low-res ≤ ${m}`);
      assert.notDeepEqual(Array.from(lr2.subarray((m + 1) * D, (m + 2) * D)), Array.from(lr.subarray((m + 1) * D, (m + 2) * D)));
    }
    // Window: hann(32) without its zero end points, 30 taps, sum 1.
    const w = lowresWindow();
    assert.equal(w.length, 30);
    assert.ok(Math.abs(w.reduce((a, b) => a + b, 0) - 1) < 1e-12);
    assert.ok(w[0] > 0 && Math.abs(w[0] - w[29]) < 1e-15);
  });

  test('the live LowresBuilder reproduces buildLowres (onset sum 0.5, chroma L2 1)', () => {
    const D = 89;
    const n = 400;
    const rng = makeRng(9);
    const F = new Float32Array(n * D).map(() => (rng.uniform() < 0.3 ? rng.uniform() : 0));
    const ref = buildLowres(F, n, D);
    const b = new LowresBuilder(D);
    let m = 0;
    for (let i = 0; i < n; i++) {
      const v = b.push(F.subarray(i * D, (i + 1) * D), i);
      if (v) {
        for (let d = 0; d < D; d++) assert.ok(Math.abs(v[d] - ref[m * D + d]) < 1e-6, `frame ${m} dim ${d}`);
        let s = 0, c = 0;
        for (let d = 0; d < 77; d++) s += v[d];
        for (let d = 77; d < D; d++) c += v[d] * v[d];
        assert.ok(Math.abs(s - 0.5) < 1e-5 && Math.abs(Math.sqrt(c) - 1) < 1e-5);
        m++;
      }
    }
    assert.equal(m, Math.floor(n / 15));
  });
});

// =============================================================================================
describe('coarse tier (fix round 4)', () => {
  /** A sparse random 60 s "reference" and its low-res frames. */
  function synthRef(seed = 21, n = 3000, D = 89) {
    const rng = makeRng(seed);
    const F = new Float32Array(n * D).map(() => (rng.uniform() < 0.25 ? rng.uniform() : 0));
    return { F, n, D, lowres: buildLowres(F, n, D) };
  }
  const evalOpts = { state: 'LOST', kappa: 1, barFrames: 100, suppress: false, framesSinceSeed: 1000, mode: /** @type {const} */ ('lost-only') };

  test('a dense candidate relocates to a position that is not a section start; section starts alone cannot', () => {
    const r = synthRef();
    // The player is at reference frames 1500…; the incumbent is 25 s away (frame 300).
    for (const denseStep of [1, 0]) {
      const ct = new CoarseTier({ refLowres: r.lowres, D: r.D, candidates: [0, 1000, 2500], fps: 50, denseStep });
      let reloc = null;
      let evals = 0;
      for (let i = 0; i < 700 && reloc === null; i++) {
        const j = 1500 + i;
        if (!ct.push(r.F.subarray(j * r.D, (j + 1) * r.D), i)) continue;
        const res = ct.evaluate({ ...evalOpts, cur: 300 + i });
        evals++;
        if (res.relocateTo !== null) reloc = { to: res.relocateTo, truth: j, rel: res.rel, evals };
      }
      if (denseStep) {
        assert.ok(reloc, 'the dense candidate relocates');
        assert.ok(Math.abs(reloc.to - reloc.truth) <= LOWRES.hop * 2, `relocated to ${reloc.to}, player at ${reloc.truth}`);
        assert.ok(/** @type {number} */ (reloc.rel) < COARSE.denseRel, `rel ${reloc.rel}`);
      } else assert.ok(reloc === null || Math.abs(reloc.to - reloc.truth) > LOWRES.hop * 2, `section starts 1000 and 2500 cannot reach frames 1500… (${JSON.stringify(reloc)})`);
    }
  });

  test('live low-res frames behind a mostly gate-closed window take no part; too few active ones → no cost', () => {
    const r = synthRef(22);
    const ct = new CoarseTier({ refLowres: r.lowres, D: r.D, candidates: [0], fps: 50 });
    const zero = new Float32Array(r.D);
    // 26 low-res frames: the first 12 from gate-closed (zero) live frames, the rest from the reference at 1500…
    for (let i = 0; i < 26 * 15; i++) {
      const j = 1500 + i;
      ct.push(i < 12 * 15 ? zero : r.F.subarray(j * r.D, (j + 1) * r.D), i);
    }
    assert.deepEqual(ct.liveAct.slice(0, 11).every((a) => a === 0), true, 'closed windows have activity 0');
    assert.ok(ct.liveAct.slice(-10).every((a) => a === 1), 'open windows have activity 1');
    const idx = new Int32Array(26);
    // k = 26 covers 12 inactive frames (54 % active < 70 %): not evaluated. k = 13 covers active frames only.
    assert.equal(ct.segCost(1500 + 13 * 15 - 26 * 15, 26, 1, idx), Infinity);
    const c13 = ct.segCost(1500 + 13 * 15, 13, 1, idx);
    assert.ok(Number.isFinite(c13) && c13 < 0.2, `cost along the truth ${c13}`);
  });

  test('strict (an inst section) bounds a section-start relocation: rel 0.65–0.95 relocates without it, not with it', () => {
    // Six 10 s sections, each a repeating one-hop (15-frame) pattern of its own, so a section-start candidate is
    // matched at every evaluation (not only at odd k). The player jumps from section 1 (where the incumbent runs on)
    // to the start of section 3; the live frames there are 60 % section 3 and 40 % the incumbent's material, which
    // puts the right candidate's rel between COARSE.strictRel and the plain section-start bar (0.95).
    const D = 89;
    const n = 3000;
    const rng = makeRng(31);
    const pats = Array.from({ length: n / 500 }, () => new Float32Array(15 * D).map(() => (rng.uniform() < 0.25 ? rng.uniform() : 0)));
    const F = new Float32Array(n * D);
    for (let j = 0; j < n; j++) F.set(pats[Math.floor(j / 500)].subarray((j % 15) * D, ((j % 15) + 1) * D), j * D);
    const lowres = buildLowres(F, n, D);
    const INC = 600;
    const S0 = 1500;
    const I0 = 300;
    const run = (/** @type {boolean} */ strict) => {
      const ct = new CoarseTier({ refLowres: lowres, D, candidates: [0, 500, 1000, 1500, 2000, 2500], fps: 50, denseStep: 0 });
      /** @type {{to: number, truth: number, rel: number}|null} */
      let reloc = null;
      /** @type {number[]} */
      const rels = [];
      for (let i = 0; i < 880 && reloc === null; i++) {
        const q = INC + i;
        const fr = new Float32Array(D);
        if (i < I0) fr.set(F.subarray(q * D, (q + 1) * D));
        else for (let d = 0; d < D; d++) fr[d] = 0.6 * F[(S0 + i - I0) * D + d] + 0.4 * F[q * D + d];
        if (!ct.push(fr, i)) continue;
        const res = ct.evaluate({ ...evalOpts, cur: q, strict });
        if (res.rel !== null && i >= I0 + 13 * LOWRES.hop) rels.push(res.rel);
        if (res.relocateTo !== null) reloc = { to: res.relocateTo, truth: S0 + i - I0, rel: /** @type {number} */ (res.rel) };
      }
      return { reloc, rels };
    };
    const plain = run(false);
    assert.ok(plain.reloc, 'without strict the section start relocates');
    assert.ok(Math.abs(plain.reloc.to - plain.reloc.truth) <= 2 * LOWRES.hop, `relocated to ${plain.reloc.to}, player at ${plain.reloc.truth}`);
    assert.ok(plain.reloc.rel > COARSE.strictRel && plain.reloc.rel < 0.95, `rel ${plain.reloc.rel} is not between the strict and the plain bar`);
    const strict = run(true);
    assert.equal(strict.reloc, null, `strict relocated: ${JSON.stringify(strict.reloc)}`);
    const settled = strict.rels.slice(-20);
    assert.ok(settled.length === 20 && settled.every((r) => r > COARSE.strictRel && r < 0.95), `strict run rel ${settled.map((r) => r.toFixed(3)).join(',')}`);
  });
});

// =============================================================================================
describe('Framer', () => {
  test('window-start stamps, chunking independence, zero-filled gaps', () => {
    const rng = makeRng(4);
    const x = new Float32Array(20000).map(() => rng.normal());
    /** @type {[number, number, number][]} */
    const a = [];
    new Framer({ hop: 882, nfft: 2048 }).push(x, 1000, (i, ws, f) => a.push([i, ws, f[0] + f[2047]]));
    assert.equal(a[0][0], 2); // first whole window at or after frame 1000
    for (const [i, ws] of a) assert.equal(ws, i * 882);
    assert.equal(a.length, Math.floor((1000 + 20000 - 2048) / 882) - 1);
    /** @type {[number, number, number][]} */
    const b = [];
    const fr = new Framer({ hop: 882, nfft: 2048 });
    for (let at = 0; at < x.length;) {
      const n = 1 + Math.floor(rng.uniform() * 700);
      fr.push(x.subarray(at, Math.min(x.length, at + n)), 1000 + at, (i, ws, f) => b.push([i, ws, f[0] + f[2047]]));
      at += n;
    }
    assert.deepEqual(b, a);
    // A gap of 300 frames is filled with zeros: window 10 (8820…10868) starts after the gap's end.
    const c = [];
    const g = new Framer({ hop: 882, nfft: 2048 });
    g.push(x.subarray(0, 5000), 0, () => {});
    g.push(x.subarray(5000), 5300, (i, _ws, f) => { if (i === 4) c.push(Array.from(f.subarray(1472 - 10, 1472 + 310))); });
    // frame 4 covers 3528…5575: samples 5000…5299 (offsets 1472…1771) are the gap
    assert.ok(c[0].slice(10, 310).every((v) => v === 0));
    assert.equal(c[0][310], x[5000]);
    // Two channels framed in lockstep.
    const two = [];
    new Framer({ hop: 882, nfft: 2048, channels: 2 }).push([x, x.map((v) => -v)], 0, (_i, _ws, v) => two.push(v[0][5] + v[1][5]));
    assert.ok(two.length > 10 && two.every((s) => s === 0));
  });
});

// =============================================================================================
describe('reference features and the .bin format', () => {
  test('computeReference: gated F, lowres, per-bar rates; encodeRef/decodeRef round trip with the §4.4 header', () => {
    const fx = makeFixture('steady', { seed: 2 });
    const x = fx.ref.subarray(0, 30 * SR);
    const grid = fixtureGrid(30);
    grid.bars = grid.bars.slice(0, 15);
    grid.bars[14].end = 30;
    const t0 = performance.now();
    const ref = computeReference(x, { sr: SR, grid, modelId: 'htdemucs6s', stem: 'guitar', songId: 'abc', createdAt: '2026-12-06T00:00:00.000Z' });
    const ms = performance.now() - t0;
    assert.ok(ms < 2000, `computeReference of 30 s took ${ms} ms`);
    assert.equal(ref.nRef, Math.ceil(x.length / 882));
    assert.equal(ref.nLR, Math.floor(ref.nRef / 15));
    for (let i = 0; i < ref.nRef; i++) if (!ref.active[i]) assert.ok(ref.F.subarray(i * 89, (i + 1) * 89).every((v) => v === 0));
    assert.equal(ref.instrumentOnsetRate?.length, 15);
    assert.ok(/** @type {number[]} */ (ref.instrumentActiveFrac).every((v) => v >= 0 && v <= 1));
    assert.ok(/** @type {number[]} */ (ref.instrumentOnsetRate)[1] > 2 && /** @type {number[]} */ (ref.instrumentOnsetRate)[1] < 4.5);
    assert.ok(/** @type {number[]} */ (ref.instrumentOnsetRate)[10] > 3, 'chorus 8th strums');
    const buf = encodeRef(ref);
    const dv = new DataView(buf);
    assert.equal(dv.getUint32(0, true), REF_MAGIC);
    assert.equal(String.fromCharCode(...new Uint8Array(buf, 0, 4)), 'SFR1');
    const hb = dv.getUint32(4, true);
    assert.equal(hb % 4, 0);
    const hdr = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 8, hb)).replace(/\0+$/, ''));
    for (const [k, v] of Object.entries({ version: FEATURE_VERSION, sr: 44100, hop: 882, nfft: 2048, NB: 77, D: 89, fps: 50, nRef: ref.nRef, nLR: ref.nLR,
      lowresHop: 15, lowresWin: 30, lowresPhase: 14, causal: true, fZeroedWhenInactive: true, modelId: 'htdemucs6s', stem: 'guitar', songId: 'abc', createdAt: '2026-12-06T00:00:00.000Z' })) {
      assert.deepEqual(hdr[k], v, k);
    }
    assert.deepEqual(Object.keys(hdr.gate).sort(), ['closeDb', 'lp0Db', 'lpFloorDb', 'openDb', 'p95Db', 'relFloorDb']);
    assert.deepEqual([hdr.gate.lp0Db, hdr.gate.lpFloorDb, hdr.gate.openDb, hdr.gate.closeDb, hdr.gate.relFloorDb], [-20, -40, -20, -26, -35]);
    assert.equal(buf.byteLength, 8 + hb + ref.nRef * 89 * 4 + Math.ceil(ref.nRef / 4) * 4 + ref.nLR * 89 * 4 + ref.nRef * 4);
    const back = decodeRef(buf);
    assert.deepEqual(back.F, ref.F);
    assert.deepEqual(back.active, ref.active);
    assert.deepEqual(back.lowres, ref.lowres);
    assert.deepEqual(back.onsetRaw, ref.onsetRaw);
    assert.equal(back.nRef, ref.nRef);
    assert.deepEqual(back.meta, ref.meta);
    assert.deepEqual(back.instrumentOnsetRate, ref.instrumentOnsetRate);
    assert.deepEqual(back.instrumentActiveFrac, ref.instrumentActiveFrac);
    // Views with an offset decode too; a corrupt magic or length is refused.
    const shifted = new Uint8Array(buf.byteLength + 3);
    shifted.set(new Uint8Array(buf), 3);
    assert.deepEqual(decodeRef(shifted.subarray(3)).F, ref.F);
    const bad = buf.slice(0);
    new DataView(bad).setUint32(0, 0, true);
    assert.throws(() => decodeRef(bad), /magic/);
    assert.throws(() => decodeRef(buf.slice(0, buf.byteLength - 4)), /bytes/);
  });
});

// =============================================================================================
describe('onset-scale floor (integration round 3)', () => {
  test('a reference after a tacet stores its floor; a live extractor with that floor reproduces it exactly; no floor = SCALE_MIN', () => {
    const fx = makeFixture('steady', { headphones: true });
    const pre = 8 * SR;
    const x = new Float32Array(pre + fx.ref.length);
    x.set(fx.ref, pre);
    const grid = fixtureGrid(x.length / SR);
    const ref = computeReference(x, { sr: SR, grid });
    const floor = ref.meta.onsetScaleFloor;
    assert.ok(floor > 1 && Number.isFinite(floor), `floor ${floor}`);
    // Without the floor the first strums after the 8 s tacet saturate (p95 over a history of silence = 1e-3).
    const fe0 = new FeatureExtractor({ sr: SR });
    const fe1 = new FeatureExtractor({ sr: SR });
    fe1.setScaleFloor(floor);
    const D = fe1.D;
    const NB = fe1.NB;
    const fr = new Framer({ hop: fe1.hop, nfft: fe1.nfft });
    let maxDiff = 0;
    let compared = 0;
    let clipped0 = 0;
    let clipped1 = 0;
    fr.push(x, 0, (i, _w, frame) => {
      const a = fe0.process(frame);
      const b = fe1.process(frame);
      if (i >= ref.nRef || !ref.active[i]) return;
      if (i >= 400 && i < 425) for (let k = 0; k < NB; k++) { clipped0 += a.F[k] >= 16 / NB - 1e-6; clipped1 += b.F[k] >= 16 / NB - 1e-6; }
      for (let k = 0; k < D; k++) maxDiff = Math.max(maxDiff, Math.abs(b.F[k] - ref.F[i * D + k]));
      compared++;
    });
    assert.ok(compared > 1000, `${compared} active frames compared`);
    assert.equal(maxDiff, 0, 'live features with the reference floor differ from the reference');
    assert.ok(clipped0 > 5 * Math.max(1, clipped1), `clipped bands in the first 0.5 s after the tacet: ${clipped0} without, ${clipped1} with the floor`);
    // The header round trip keeps it; a missing or bad floor means SCALE_MIN (references written before the floor).
    assert.equal(decodeRef(encodeRef(ref)).meta.onsetScaleFloor, floor);
    const fe2 = new FeatureExtractor({ sr: SR });
    for (const v of [undefined, null, NaN, -3, 0]) {
      fe2.setScaleFloor(/** @type {any} */ (v));
      assert.equal(fe2.scaleFloor, 1e-3, `setScaleFloor(${v})`);
    }
  });
});

// =============================================================================================
describe('follower profiles: extractor, gates, coarse guard, dead reckoning (instruments round)', () => {
  test('the default extractor is {onsetPow: 1} bit for bit; back at 1, a compressed one drops its state and matches again', () => {
    const { audio } = strummedChord({ seconds: 12 });
    const e0 = new FeatureExtractor({ sr: SR });
    const e1 = new FeatureExtractor({ sr: SR, onsetPow: 1 });
    const e2 = new FeatureExtractor({ sr: SR, onsetPow: 0.15 });
    assert.equal(e1.histF, null, 'onsetPow 1 allocates no compressed history');
    const half = Math.floor(audio.length / 882 / 2);
    let after = 0;
    new Framer({ hop: e0.hop, nfft: e0.nfft }).push(audio, 0, (i, _ws, f) => {
      if (i === half) {
        e2.setOnsetPow(1);
        assert.equal(e2.histF, null, 'back at 1 the compressed history is dropped');
      }
      const a = e0.process(f);
      assert.deepStrictEqual(e1.process(f), a, `frame ${i}`);
      const c = e2.process(f);
      if (i >= half) {
        assert.deepStrictEqual(c, a, `frame ${i} after the switch back`);
        after++;
      } else assert.ok('onsetRawF' in c && 'scaleF' in c);
    });
    assert.ok(after > 200);
    for (const bad of [0, -0.5, 1.5, NaN, Infinity]) assert.throws(() => e0.setOnsetPow(bad), RangeError, `setOnsetPow(${bad})`);
    for (const bad of [undefined, null, NaN, -3, 0, 1e-4]) {
      e0.setScaleFloorF(/** @type {any} */ (bad));
      assert.equal(e0.scaleFloorF, SCALE_MIN, `setScaleFloorF(${bad})`);
    }
    e0.setScaleFloorF(2.5);
    assert.equal(e0.scaleFloorF, 2.5);
    e0.seedOnsetHistoryF([1, 2, 3]); // no compressed history: nothing to seed
    assert.equal(e0.histF, null);
  });

  test('onsetPow 0.15: flux, onsetRaw, the scale and the chroma are unchanged; F\'s onsets are o^0.15 over their own scale', () => {
    const { audio } = strummedChord({ seconds: 15 });
    const e0 = new FeatureExtractor({ sr: SR });
    const ec = new FeatureExtractor({ sr: SR, onsetPow: 0.15 });
    e0.keepRaw = true;
    ec.keepRaw = true;
    ec.setScaleFloorF(20);
    const NB = e0.NB;
    const clip = 16 / NB;
    let frames = 0;
    let onsets = 0;
    let compressedDiffer = 0;
    let floorUsed = 0;
    // An independent history of the compressed sums: F's scale is its own p95, pushed before it is read, not the
    // plain onset history's.
    const own = new RunningPercentile({ window: ONSET_HISTORY });
    new Framer({ hop: e0.hop, nfft: e0.nfft }).push(audio, 0, (i, _ws, f) => {
      const a = e0.process(f);
      const c = ec.process(f);
      for (const k of /** @type {const} */ (['flux', 'onsetRaw', 'scale', 'levelDb'])) assert.equal(c[k], a[k], `frame ${i} ${k}`);
      assert.deepStrictEqual(c.E, a.E);
      assert.deepStrictEqual(c.F.subarray(NB), a.F.subarray(NB), `frame ${i}: chroma`);
      const Oa = /** @type {Float32Array} */ (a.O);
      const Oc = /** @type {Float32Array} */ (c.O);
      let sF = 0;
      for (let b = 0; b < NB; b++) {
        const cb = Oa[b] ** 0.15;
        sF += cb;
        assert.equal(Oc[b], Math.fround(cb), `frame ${i} band ${b}: O holds o^0.15`);
      }
      assert.equal(c.onsetRawF, sF, `frame ${i}: onsetRawF = Σ o^0.15`);
      const scaleF = /** @type {number} */ (c.scaleF);
      own.push(sF);
      assert.equal(scaleF, Math.max(own.value(0.95), 20), `frame ${i}: scaleF = max(p95 of the compressed sums, floor)`);
      assert.ok(scaleF >= 20, `frame ${i}: scaleF ${scaleF} below its floor`);
      if (scaleF === 20) floorUsed++;
      for (let b = 0; b < NB; b++) assert.equal(c.F[b], Math.fround(Math.min(Oc[b] / scaleF, clip)), `frame ${i} band ${b}`);
      for (let b = 0; b < NB; b++) {
        if (!(Oa[b] > 0)) continue;
        onsets++;
        compressedDiffer += c.F[b] !== a.F[b] ? 1 : 0;
      }
      frames++;
    });
    assert.ok(frames > 700 && onsets > 10000, `${frames} frames, ${onsets} onset values`);
    assert.ok(compressedDiffer > 0.95 * onsets, `compressed F differs in ${compressedDiffer} of ${onsets} onset values`);
    assert.ok(floorUsed > 0 && floorUsed < frames, `the floor set the scale on ${floorUsed} of ${frames} frames`);
    // The compressed history is seeded like the plain one.
    const es = new FeatureExtractor({ sr: SR, onsetPow: 0.15 });
    es.seedOnsetHistoryF(Array.from({ length: 600 }, (_, k) => 30 + (k % 10)));
    assert.equal(/** @type {any} */ (es.histF).filled, 500);
  });

  /**
   * refActivity as the round-start code (git c4a06f3) wrote it, for the identity check of the default path.
   * @param {ArrayLike<number>} levelDb
   */
  function refActivityR4(levelDb, fps = 50) {
    const n = levelDb.length;
    const active = new Uint8Array(n);
    const p95Db = n ? percentile(levelDb, 0.95) : -120;
    const floor = p95Db + GATE.relFloorDb;
    const rel = GATE.releaseDbPerS / fps;
    let lp = GATE.lp0Db;
    let open = false;
    for (let t = 0; t < n; t++) {
      const lv = levelDb[t];
      lp = Math.max(lv, lp - rel);
      lp = Math.max(lp, GATE.lpFloorDb);
      if (!open && lv > lp + GATE.openDb) open = true;
      else if (open && lv < lp + GATE.closeDb) open = false;
      active[t] = open && lv > floor ? 1 : 0;
    }
    return { active, p95Db };
  }

  test('refActivity: the default (holdS 0) is the round-start gate exactly; a hold bridges dips of up to holdS', () => {
    const rng = makeRng(77);
    for (let trial = 0; trial < 5; trial++) {
      // A random walk with bursts, dips, silence and a few non-finite levels.
      const lv = new Float64Array(3000);
      let v = -10;
      for (let t = 0; t < lv.length; t++) {
        v = Math.max(-120, Math.min(0, v + 4 * rng.normal()));
        lv[t] = rng.uniform() < 0.01 ? -Infinity : rng.uniform() < 0.003 ? NaN : v;
      }
      const want = refActivityR4(lv);
      assert.deepStrictEqual(refActivity(lv), want, `trial ${trial}: default`);
      assert.deepStrictEqual(refActivity(lv, { fps: 50, holdS: 0, openDb: GATE.openDb, closeDb: GATE.closeDb }), want, `trial ${trial}: explicit holdS 0`);
    }
    // Loud frames at 0 dB with dips to −60 dB (below the close level and the song-relative floor) of 0.3, 0.5 and
    // 0.52 s: with holdS 0.5 the first two stay active, the third closes after 25 frames.
    const lv = [];
    const dips = [15, 25, 26];
    for (const d of dips) {
      for (let t = 0; t < 100; t++) lv.push(0);
      for (let t = 0; t < d; t++) lv.push(-60);
    }
    for (let t = 0; t < 100; t++) lv.push(0);
    const plain = refActivity(lv).active;
    const held = refActivity(lv, { holdS: 0.5 }).active;
    let at = 0;
    for (const d of dips) {
      at += 100;
      for (let t = 0; t < d; t++) {
        assert.equal(plain[at + t], 0, `no hold: dip of ${d} frame ${t} inactive`);
        assert.equal(held[at + t], t < 25 ? 1 : 0, `hold 0.5 s: dip of ${d} frame ${t}`);
      }
      at += d;
      assert.equal(held[at], 1, `active again after the dip of ${d}`);
    }
    // Opening resets the hold: closed by a dip longer than the hold, one loud frame reopens the gate, and the dip
    // right after it again stays active for 25 frames (hysteresis and song-relative floor alike).
    const ro = [...new Array(100).fill(0), ...new Array(40).fill(-60), 0, ...new Array(30).fill(-60), ...new Array(100).fill(0)];
    const rh = refActivity(ro, { holdS: 0.5 }).active;
    assert.ok(rh.slice(125, 140).every((x) => x === 0), 'closed after 25 frames of the first dip');
    assert.deepEqual(Array.from(rh.slice(140, 141 + 26)), [1, ...new Array(25).fill(1), 0], 'reopened: the next dip held for 25 frames again');
    // The hold also bridges the song-relative floor alone. 20 s at 0 dB set p95 = 0 (floor −35 dB); then 50 s at
    // −30 dB, where lp decays to −30 and the hysteresis reopens; dips to −38 dB fall under the floor but stay above
    // the close level (lp − 26 = −56 dB).
    const fl = [...new Array(1000).fill(0), ...new Array(2500).fill(-30)];
    const at1 = fl.length;
    fl.push(...new Array(20).fill(-38), ...new Array(200).fill(-30));
    const at2 = fl.length;
    fl.push(...new Array(30).fill(-38), ...new Array(200).fill(-30));
    const fh = refActivity(fl, { holdS: 0.5 }).active;
    const f0 = refActivity(fl).active;
    assert.equal(f0[at1 - 1], 1, 'the −30 dB passage is active');
    assert.ok(f0.slice(at1, at1 + 20).every((x) => x === 0), 'without a hold the floor zeroes the dip');
    assert.ok(fh.slice(at1, at1 + 20).every((x) => x === 1), 'the hold bridges 20 frames under the floor');
    assert.deepEqual(Array.from(fh.slice(at2, at2 + 31)), [...new Array(25).fill(1), ...new Array(5).fill(0), 1], 'and lets a longer dip go after 25');
  });

  test('ActivityGate.setProfile: the default is a fresh gate; open level, close hold and live level floor', () => {
    const NB = 77;
    /** @param {number} db one band at this level, the rest silent */
    const E = (db) => {
      const e = new Float32Array(NB);
      e[0] = 10 ** (db / 10);
      return e;
    };
    const rng = makeRng(78);
    const seq = Array.from({ length: 2000 }, () => E(Math.max(-100, -10 + 15 * rng.normal())));
    // A gate set to the default profile behaves as a fresh one, also after another profile.
    const g0 = new ActivityGate({ fps: 50 });
    const g1 = new ActivityGate({ fps: 50 });
    g1.setProfile({ openDb: -30, closeDb: -36, lpFloorDb: -30, holdS: 0.5 });
    const d = followProfile('guitar');
    g1.setProfile({ openDb: d.gateOpenDb, closeDb: d.gateCloseDb, lpFloorDb: d.liveLpFloorDb, holdS: d.gateHoldS });
    assert.equal(g1.holdFrames, 0);
    for (let t = 0; t < seq.length; t++) assert.deepStrictEqual(g1.update(seq[t], null), g0.update(seq[t], null), `frame ${t}`);
    // Also after a gate has run with the vocals level floor (−30 dB): 30 s of a quiet room leave its level at that
    // floor, a default gate's at −40 dB. Back on the default profile it follows a soft passage as the default gate
    // does from the first frame on (the level is kept without its floor), not with a level releasing from −30 dB.
    const room = Array.from({ length: 1500 }, () => E(-75 + 3 * rng.normal()));
    const soft = Array.from({ length: 1000 }, () => E(-55 + 6 * rng.normal()));
    const gv = new ActivityGate({ fps: 50 });
    const gd = new ActivityGate({ fps: 50 });
    gv.setProfile({ openDb: -30, closeDb: -36, lpFloorDb: -30 });
    for (const e of room) assert.deepEqual([gv.update(e, null).open, gd.update(e, null).open], [false, false], 'the room keeps both gates closed');
    assert.deepEqual([gv.lp, gd.lp], [-30, -40]);
    gv.setProfile();
    let softOpen = 0;
    for (let t = 0; t < soft.length; t++) {
      const r = gv.update(soft[t], null);
      assert.deepStrictEqual(r, gd.update(soft[t], null), `soft passage frame ${t} after the vocals floor`);
      softOpen += r.open ? 1 : 0;
    }
    assert.ok(softOpen > 500, `${softOpen} of ${soft.length} soft frames open`);
    // Close hold: 0.5 s = 25 frames below the close level keep the gate open; the 26th closes it.
    const gh = new ActivityGate({ fps: 50 });
    gh.setProfile({ holdS: 0.5 });
    assert.equal(gh.holdFrames, 25);
    for (let t = 0; t < 20; t++) gh.update(E(0), null);
    for (let t = 1; t <= 26; t++) assert.equal(gh.update(E(-60), null).open, t <= 25, `hold: frame ${t} below`);
    for (let t = 0; t < 20; t++) assert.equal(gh.update(E(0), null).open, true);
    for (let t = 1; t <= 10; t++) gh.update(E(-60), null);
    assert.equal(gh.update(E(0), null).open, true, 'an open frame at the level resets the run');
    for (let t = 1; t <= 25; t++) assert.equal(gh.update(E(-60), null).open, true, `hold restarted: frame ${t}`);
    // Opening resets the run too: closed after more than 25 frames below, one loud frame reopens the gate and the
    // quiet frames right after it get the full hold again.
    for (let t = 1; t <= 10; t++) assert.equal(gh.update(E(-60), null).open, false, `closed: frame ${t + 25} below`);
    assert.equal(gh.update(E(0), null).open, true, 'one loud frame reopens');
    for (let t = 1; t <= 26; t++) assert.equal(gh.update(E(-60), null).open, t <= 25, `hold after reopening: frame ${t} below`);
    // Open level: closed, with the playing level at 0 dB, a frame 25 dB down opens the −30 dB gate, not the −20 dB one.
    for (const [openDb, closeDb, opens] of /** @type {[number, number, boolean][]} */ ([[-20, -26, false], [-30, -36, true]])) {
      const g = new ActivityGate({ fps: 50 });
      g.setProfile({ openDb, closeDb });
      g.update(E(0), null);
      for (let t = 0; t < 3; t++) g.update(E(-50), null);
      assert.equal(g.update(E(-25), null).open, opens, `open ${openDb}: a frame 25 dB down`);
    }
    // Live level floor: after a long silence lp sits at its floor; with the vocals gate (open −30) a −65 dB input
    // opens a gate whose floor is −40 dB (−70 dB absolute) but not one whose floor is −30 dB (−60 dB, as guitar's).
    for (const [lpFloorDb, opens] of /** @type {[number, boolean][]} */ ([[-40, true], [-30, false]])) {
      const g = new ActivityGate({ fps: 50 });
      g.setProfile({ openDb: -30, closeDb: -36, lpFloorDb });
      for (let t = 0; t < 50 * 120; t++) g.update(E(-110), null);
      assert.equal(g.lp, lpFloorDb);
      let open = false;
      for (let t = 0; t < 5; t++) open = g.update(E(-65), null).open || open;
      assert.equal(open, opens, `lpFloorDb ${lpFloorDb}`);
    }
  });

  test('coarse incumbent-hole guard: no relocation while the incumbent\'s reference passage is mostly inactive; off by default', () => {
    const rng = makeRng(21);
    const n = 3000;
    const D = 89;
    const F = new Float32Array(n * D).map(() => (rng.uniform() < 0.25 ? rng.uniform() : 0));
    const lowres = buildLowres(F, n, D);
    const evalOpts = { state: 'LOST', kappa: 1, barFrames: 100, suppress: false, framesSinceSeed: 1000, mode: /** @type {const} */ ('lost-only') };
    // The incumbent runs at 300… (inside a reference hole 0–1100); the player is at 1500….
    const hole = new Uint8Array(n).fill(1);
    hole.fill(0, 0, 1100);
    const allActive = new Uint8Array(n).fill(1);
    /** @param {{refActive?: Uint8Array|null, incMinActive?: number}} guard */
    const run = (guard) => {
      const ct = new CoarseTier({ refLowres: lowres, D, candidates: [0, 1000, 2500], fps: 50, denseStep: 1, ...guard });
      /** @type {{to: number, truth: number}|null} */
      let reloc = null;
      for (let i = 0; i < 700 && reloc === null; i++) {
        const j = 1500 + i;
        if (!ct.push(F.subarray(j * D, (j + 1) * D), i)) continue;
        const res = ct.evaluate({ ...evalOpts, cur: 300 + i });
        if (res.relocateTo !== null) reloc = { to: res.relocateTo, truth: j };
      }
      return { ct, reloc };
    };
    const off = run({});
    assert.ok(off.reloc && Math.abs(off.reloc.to - off.reloc.truth) <= 2 * LOWRES.hop, `no guard: relocates (${JSON.stringify(off.reloc)})`);
    assert.equal(off.ct.refActLR, null);
    const unset = run({ refActive: hole, incMinActive: 0 });
    assert.equal(unset.ct.refActLR, null, 'incMinActive 0: no guard state');
    assert.deepEqual(unset.reloc, off.reloc, 'incMinActive 0 is the default path');
    const on = run({ refActive: hole, incMinActive: 0.7 });
    assert.equal(on.reloc, null, `guard on: relocated ${JSON.stringify(on.reloc)}`);
    const lr = /** @type {Float32Array} */ (on.ct.refActLR);
    assert.equal(lr.length, on.ct.nLR);
    // Low-res frame m covers frames 15m − 15 … 15m + 14: m = 73 holds 1100…1109 of the active frames, m = 74 1100…1124.
    assert.deepEqual([lr[0], lr[50], lr[72], lr[73], lr[74], lr[75]], [0, 0, 0, Math.fround(10 / 30), Math.fround(25 / 30), 1], 'activity share per low-res frame');
    const active = run({ refActive: allActive, incMinActive: 0.7 });
    assert.deepEqual(active.reloc, off.reloc, 'an active incumbent passage relocates as without the guard');
  });

  test('FineTracker dead reckoning: a flat run advances at adv (rounded); informative frames, seeds and transplants end it; off by default', () => {
    const rng = makeRng(31);
    const n = 1500;
    const D = 89;
    const NB = D - 12;
    const F = new Float32Array(n * D);
    for (let j = 0; j < n; j++) {
      for (let k = 0; k < NB; k++) F[j * D + k] = rng.uniform() < 0.2 ? 0.2 * rng.uniform() : 0;
      for (let k = NB; k < D; k++) F[j * D + k] = 0.1 * rng.uniform();
    }
    const row = (/** @type {number} */ j) => F.slice(j * D, (j + 1) * D);
    /** A frame with chroma but no onsets (an open frame between hits). */
    const flatRow = (/** @type {number} */ j) => {
      const r = row(j);
      r.fill(0, 0, NB);
      return r;
    };
    /** @param {number|null} max */
    const settled = (max) => {
      const tr = new FineTracker({ ref: F, nRef: n, D, fps: 50, deadReckonOnsetMax: max });
      tr.seed(400, { sigmaFrames: 10, settleS: 0.2, R: 1, widthS: 0.2 });
      for (let i = 0; i < 40; i++) tr.step(row(400 + i), true, 0.9);
      assert.equal(tr.settling, false);
      assert.ok(Math.abs(tr.cur - 439) <= 1, `tracking at ${tr.cur}`);
      return tr;
    };
    // Gated frames: off (null) holds, on advances by round(c0 + adv·k); adv 0 holds as before.
    const hold = settled(null);
    const c0 = hold.cur;
    for (let k = 0; k < 20; k++) assert.equal(hold.step(null, false, 0.9).cur, c0, 'GF: gated frames hold');
    const dr = settled(0.2);
    const d0 = dr.cur;
    for (let k = 1; k <= 20; k++) assert.equal(dr.step(null, false, 0.6).cur, d0 + Math.round(0.6 * k), `gated frame ${k}`);
    assert.equal(dr.step(null, false, 0.6).cur, d0 + Math.round(0.6 * 21));
    const d1 = dr.cur;
    for (let k = 0; k < 5; k++) assert.equal(dr.step(null, false, 0).cur, d1, 'adv 0: hold');
    // Open frames without onsets continue the same run; the run's position carries on (no restart at cur).
    for (let k = 1; k <= 10; k++) assert.equal(dr.step(flatRow(d1 + k), true, 0.6).cur, d0 + Math.round(0.6 * (21 + k)), `open flat frame ${k}`);
    assert.equal(dr.inFlat, true);
    // An informative open frame ends the run; the next flat run starts at the new cur.
    const before = dr.cur;
    const inf = dr.step(row(before + 1), true, 0.6).cur;
    assert.equal(dr.inFlat, false);
    assert.ok(inf >= before && inf <= before + 3);
    assert.equal(dr.step(null, false, 0.6).cur, inf + Math.round(0.6), 'a new run starts at cur');
    // An open frame with onsets at or above deadReckonOnsetMax is informative.
    const loud = flatRow(dr.cur);
    loud[0] = 0.2;
    dr.step(loud, true, 0.6);
    assert.equal(dr.inFlat, false, 'Σ onsets = 0.2 is not below 0.2');
    // A seed or a transplant ends a run; while settling, open flat frames follow the column, gated ones advance.
    dr.step(null, false, 0.6);
    assert.equal(dr.inFlat, true);
    dr.transplant(5);
    assert.equal(dr.inFlat, false, 'transplant');
    dr.step(null, false, 0.6);
    dr.seed(800, { sigmaFrames: 10, settleS: 1, R: 1, widthS: 0.2 });
    assert.equal(dr.inFlat, false, 'seed');
    dr.step(row(800), true, 0.6);
    for (let k = 1; k <= 5; k++) dr.step(flatRow(800 + k), true, 0.6);
    assert.equal(dr.inFlat, false, 'settling: open flat frames are not dead-reckoned');
    const s0 = dr.cur;
    assert.equal(dr.step(null, false, 1.2).cur, s0 + 1, 'settling: a gated frame advances');
    // Round, not floor: 0.4 per frame moves on the second frame (floor: the third).
    const rr = settled(0.2);
    const r0 = rr.cur;
    assert.deepEqual([1, 2, 3].map(() => rr.step(null, false, 0.4).cur - r0), [0, 1, 1]);
    // With deadReckonOnsetMax null, adv changes nothing: identical steps to the 2-argument call.
    const a = settled(null);
    const b = settled(null);
    for (let k = 0; k < 60; k++) {
      const L = k % 3 === 0 ? null : k % 3 === 1 ? flatRow(440 + k) : row(440 + k);
      assert.deepStrictEqual(a.step(L, L !== null, 0.9), b.step(L, L !== null));
    }
  });
});

describe('module purity', () => {
  test('every follower module imports in Node with DOM and Web Audio globals trapped', () => {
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

  test('no console.log, no TODO in shipped follower code', () => {
    for (const m of [...MODULES, 'workers/follower-worker.js']) {
      const src = readFileSync(path.join(ROOT, m), 'utf8');
      assert.doesNotMatch(src, /console\.log/, m);
      assert.doesNotMatch(src, /\bTODO\b|\bFIXME\b/, m);
    }
  });
});
