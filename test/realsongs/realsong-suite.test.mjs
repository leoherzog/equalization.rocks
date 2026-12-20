// Unit tests of the real-song suite's own helpers (fix round 4, T5), on synthetic data only: no licensed
// material is needed or read. Not part of the default unit suite (test/unit); run with
//   node --test 'test/realsongs/*.test.mjs'

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { beatF, beatMetrics, labelPreservingOptimum, nearestIndex, sectionMetrics } from './analysis-eval.mjs';
import { hanningSym, projectLeakage, sdrDb, solveComplex, stemMapping, timeDomainEnergies, medianWindowSdr } from './separation-eval.mjs';
import { instrumentReference, legacyRefEntry, loadFollower, scoreUpdates } from './follow-eval.mjs';
import { discoverSongs, INSTRUMENTS, isInsideRepo, liveTakeFiles, realsongsDir, REPO_ROOT, truthBpm, workDir } from './songs.mjs';
import { INSTRUMENT_REPORT_ONLY, INSTRUMENT_THRESHOLDS, THRESHOLDS, threshold } from './thresholds.mjs';
import { checker, formatReport, instrumentFollowChecks, instrumentSeparationChecks, instrumentsFor, runTier } from './suite.mjs';
import { openS16, openWav, sumSource } from './audio-io.mjs';
import { parseArgs } from '../../tools/run-realsong-tests.mjs';
import { encodeWav } from '../../js/dsp/wav.js';
import { PCM_SCALE } from '../../js/contracts/constants.js';
import { INSTRUMENTS as CONTRACT_INSTRUMENTS } from '../../js/contracts/instruments.js';
import { instrumentStem } from '../../js/contracts/stems.js';

/** A seeded random generator. @param {number} seed */
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** @param {Float32Array[]} channels */
function memSource(channels) {
  return {
    frames: channels[0].length,
    channels: channels.length,
    sampleRate: 44100,
    read(/** @type {number} */ start, /** @type {number} */ count) {
      return channels.map((c) => {
        const out = new Float32Array(count);
        out.set(c.subarray(start, Math.min(c.length, start + count)));
        return out;
      });
    },
    close() {},
  };
}

describe('analysis judges', () => {
  test('beat F-measure: exact, shifted beyond the tolerance, half tempo', () => {
    const clicks = Array.from({ length: 200 }, (_, k) => 1 + k / 3);
    assert.equal(beatF(clicks, clicks).F, 1);
    assert.equal(beatF(clicks.map((t) => t + 0.06), clicks).F, 1);
    assert.equal(beatF(clicks.map((t) => t + 0.08), clicks).F, 0);
    const half = beatF(clicks.filter((_, k) => k % 2 === 0), clicks);
    assert.ok(Math.abs(half.F - 2 / 3) < 0.01, `half tempo F ${half.F}`);
    assert.equal(nearestIndex(clicks, 1.2), 1);
  });

  test('beatMetrics: tempo error and downbeat phases (a dropped beat splits them)', () => {
    const clicks = Array.from({ length: 400 }, (_, k) => 0.5 + k * 0.4); // 150 BPM
    const truth = { beats: clicks, tempoCurve: { clickPeriodS: 0.4 } };
    const beats = clicks.slice();
    const beatInBar = beats.map((_, j) => ((j + 2) % 4) + 1);
    const analysis = { beats, beatInBar, meter: 4, tempo: { songBpm: 150.3, localBpm: beats.map(() => 150) }, bars: [], beatConf: beats.map(() => 1) };
    const m = beatMetrics(analysis, truth);
    assert.ok(Math.abs(truthBpm(truth) - 150) < 1e-9);
    assert.ok(Math.abs(m.songBpmErrPct - 0.2) < 1e-6, `${m.songBpmErrPct}`);
    assert.equal(m.beatF, 1);
    assert.equal(m.downbeatPhaseShare, 1);
    const slipped = { ...analysis, beatInBar: beatInBar.map((v, j) => (j < 200 ? v : (v % 4) + 1)) };
    const s = beatMetrics(slipped, truth);
    assert.ok(s.downbeatPhaseShare < 0.6, `${s.downbeatPhaseShare}`);
  });

  test('sectionMetrics without LinkSeg evidence: count, arrangement changes and the first chorus against a reference', () => {
    const bars = Array.from({ length: 40 }, (_, i) => ({ i, start: 2 * i, end: 2 * i + 2, firstBeat: 4 * i, beatCount: 4 }));
    const sec = (/** @type {number} */ a, /** @type {number} */ b, /** @type {string} */ label, /** @type {string} */ name) => ({ startBar: a, endBar: b, start: 2 * a, end: 2 * b, label, name, group: 'A' });
    const analysis = { beats: Array.from({ length: 160 }, (_, k) => k / 2), bars, durationS: 80, sectionsSource: 'linkseg',
      sections: [sec(0, 8, 'intro', 'Intro'), sec(8, 16, 'verse', 'Verse'), sec(16, 24, 'chorus', 'Chorus'), sec(24, 40, 'outro', 'Outro')] };
    const m = sectionMetrics(analysis, null, { firstChorusS: 33, arrangementChanges: [{ t: 16.5 }, { t: 47.9 }, { t: 70 }] });
    assert.equal(m.count, 4);
    assert.equal(m.boundaries, 3);
    assert.equal(m.boundariesNearChange, 2); // 16 (0.5 s off) and 48 (0.1 s off), not 32
    assert.equal(m.firstChorusS, 32);
    assert.ok(Math.abs(m.firstChorusErrBars - 0.5) < 1e-9);
    assert.equal(m.weakSameLabel, undefined, 'no evidence, no step 3b judgement');
  });

  test('labelPreservingOptimum: the most good boundaries a label-preserving merge to n sections can keep (integration round 4)', () => {
    // Before step 3b: label changes at bars 2 (near a change) and 8 (not); same-label boundaries at 4 and 10
    // (near) and 6 (not). Four sections keep both label changes and one same-label boundary: at best 2 good.
    const good = new Set([2, 4, 10]);
    const near = (/** @type {number} */ bar) => good.has(bar);
    const best = labelPreservingOptimum({ boundaries: [{ bar: 2, sameLabel: false }, { bar: 8, sameLabel: false }, { bar: 4, sameLabel: true }], merged: [{ bar: 6 }, { bar: 10 }] }, 4, near);
    assert.deepEqual(best, { goodBefore: 3, keptGood: 2, optimumGood: 2, optimumShortfall: 0 });
    // keeping the weak boundary away from any change instead falls one short of the optimum
    const worse = labelPreservingOptimum({ boundaries: [{ bar: 2, sameLabel: false }, { bar: 8, sameLabel: false }, { bar: 6, sameLabel: true }], merged: [{ bar: 4 }, { bar: 10 }] }, 4, near);
    assert.equal(worse.optimumShortfall, 1);
    // with no budget beyond the label changes the optimum is the good label changes alone
    assert.equal(labelPreservingOptimum({ boundaries: [{ bar: 2, sameLabel: false }, { bar: 8, sameLabel: false }], merged: [{ bar: 4 }, { bar: 6 }, { bar: 10 }] }, 3, near).optimumGood, 1);
  });
});

describe('separation judges', () => {
  test('solveComplex solves a complex 3 × 3 system', () => {
    // G = [[2, 1+i, 0], [1-i, 3, i], [0, -i, 1]], x = [1, i, 2-i]
    const G = Float64Array.from([2, 0, 1, 1, 0, 0, 1, -1, 3, 0, 0, 1, 0, 0, 0, -1, 1, 0]);
    const x = [[1, 0], [0, 1], [2, -1]];
    const b = new Float64Array(6);
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        const [gr, gi] = [G[2 * (r * 3 + c)], G[2 * (r * 3 + c) + 1]];
        b[2 * r] += gr * x[c][0] - gi * x[c][1];
        b[2 * r + 1] += gr * x[c][1] + gi * x[c][0];
      }
    }
    const got = solveComplex(G, b, 3);
    for (let r = 0; r < 3; r++) {
      assert.ok(Math.abs(got[2 * r] - x[r][0]) < 1e-12 && Math.abs(got[2 * r + 1] - x[r][1]) < 1e-12, `x[${r}] = ${got[2 * r]}, ${got[2 * r + 1]}`);
    }
  });

  test('projectLeakage recovers the mixing gains of a target built from the references', () => {
    const r = rng(7);
    const n = 44100;
    const noise = () => [Float32Array.from({ length: n }, () => r() - 0.5), Float32Array.from({ length: n }, () => r() - 0.5)];
    const A = noise();
    const B = noise();
    const C = noise();
    // target = 0.5·A + 0.1·B (+ nothing of C) + a little independent noise
    const extra = noise();
    const X = [0, 1].map((c) => Float32Array.from({ length: n }, (_, i) => 0.5 * A[c][i] + 0.1 * B[c][i] + 0.01 * extra[c][i]));
    const p = projectLeakage({ truth: [memSource(A), memSource(B), memSource(C)], targets: { x: memSource(X) } });
    const dbOf = (/** @type {number} */ k) => 10 * Math.log10(p.contrib.x[k] / p.truthEnergy[k]);
    assert.ok(Math.abs(dbOf(0) - 20 * Math.log10(0.5)) < 0.1, `A: ${dbOf(0)} dB`);
    assert.ok(Math.abs(dbOf(1) - 20 * Math.log10(0.1)) < 0.2, `B: ${dbOf(1)} dB`);
    assert.ok(dbOf(2) < -40, `C: ${dbOf(2)} dB`);
    const resid = 10 * Math.log10(p.resid.x / p.energy.x);
    // the extra noise is 0.01² / (0.5² + 0.1²) of the energy: −34 dB
    assert.ok(Math.abs(resid - 10 * Math.log10(0.0001 / 0.26)) < 1.5, `residual ${resid} dB`);
  });

  test('SDR, windowed SDR and the stem mapping', () => {
    assert.ok(Math.abs(sdrDb(1, 0.01) - 20) < 1e-9);
    const ref = memSource([Float32Array.from({ length: 1000 }, (_, i) => Math.sin(i / 5)), Float32Array.from({ length: 1000 }, (_, i) => Math.cos(i / 7))]);
    const est = memSource([0, 1].map((c) => Float32Array.from(ref.read(0, 1000)[c], (v) => 0.9 * v)));
    const [e] = timeDomainEnergies([{ ref, est }], 100);
    assert.ok(Math.abs(sdrDb(e.ref, e.err) - 20) < 1e-6);
    assert.equal(e.wRef.length, 10);
    assert.ok(Math.abs(medianWindowSdr(e.wRef, e.wErr).median - 20) < 1e-6);
    assert.deepEqual(stemMapping(['drums', 'keys', 'guitar'], ['bass', 'drums', 'guitar', 'other', 'piano', 'vocals'], 'guitar', 'guitar'),
      { drums: ['drums'], keys: ['other', 'piano'], guitar: ['guitar'] });
    assert.deepEqual(stemMapping(['keys', 'guitar'], ['bass', 'drums', 'other', 'vocals'], 'other', 'guitar'), { keys: ['other'], guitar: ['other'] });
    const w = hanningSym(5);
    assert.deepEqual(Array.from(w, (v) => +v.toFixed(12)), [0, 0.5, 1, 0.5, 0]);
  });

  test('block readers: WAV (PCM16, float32) and planar .s16 give the same samples as a whole-file decode', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 't5-io-'));
    try {
      const n = 3000;
      const L = Float32Array.from({ length: n }, (_, i) => 0.5 * Math.sin(i / 9));
      const R = Float32Array.from({ length: n }, (_, i) => 0.25 * Math.cos(i / 13));
      fs.writeFileSync(path.join(tmp, 'f.wav'), Buffer.from(encodeWav([L, R], 44100, { format: 'float32' })));
      fs.writeFileSync(path.join(tmp, 'p.wav'), Buffer.from(encodeWav([L, R], 44100, { format: 'pcm16' })));
      const s16 = new Int16Array(2 * n);
      for (let i = 0; i < n; i++) {
        s16[i] = Math.round(L[i] / PCM_SCALE);
        s16[n + i] = Math.round(R[i] / PCM_SCALE);
      }
      fs.writeFileSync(path.join(tmp, 'x.s16'), Buffer.from(s16.buffer));
      for (const [f, open, tol] of /** @type {const} */ ([['f.wav', openWav, 0], ['p.wav', openWav, 1 / 16384], ['x.s16', openS16, PCM_SCALE]])) {
        const s = open(path.join(tmp, f));
        assert.equal(s.frames, n);
        const b = s.read(1234, 2000);
        assert.equal(b[0].length, 2000);
        for (let i = 0; i < 2000; i++) {
          if (1234 + i >= n) {
            assert.equal(b[0][i], 0, `${f}: zero past the end`);
            continue;
          }
          assert.ok(Math.abs(b[0][i] - L[1234 + i]) <= tol && Math.abs(b[1][i] - R[1234 + i]) <= tol, `${f} sample ${1234 + i}`);
        }
        const sum = sumSource([s, s]).read(10, 5);
        assert.ok(Math.abs(sum[0][0] - 2 * L[10]) <= 2 * tol);
        s.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('follower scoring', () => {
  test('gate-open errors, the tail exclusion, and an off episode still open at the end counts', () => {
    const lt = { fps: 100, entry: 1, t: Array.from({ length: 2001 }, (_, k) => k / 100), x: Array.from({ length: 2001 }, (_, k) => k / 100) };
    const ups = [];
    for (let t = 0; t < 20; t += 0.02) {
      // right until 14 s, then a confident wrong lock 0.5 s ahead to the end of the take
      ups.push({ tCap: t, refSec: t < 14 ? t + 0.01 : t + 0.5, gateOpen: true, state: 'TRACK' });
    }
    const s = scoreUpdates(ups, lt, 1 / 3, 20);
    // scored: gate-open frames from the entry (1 s) to 4 s before the end (16 s): 13 s right, 2 s wrong
    assert.ok(Math.abs(s.withinClick - 13 / 15) < 0.01, `${s.withinClick}`);
    assert.ok(Math.abs(s.medianMs - 10) < 0.5);
    assert.ok(Math.abs(s.longestOffClickS - 5.98) < 0.03, `episode ${s.longestOffClickS}`);
    assert.ok(Math.abs(s.gateOpenShare - 1) < 1e-9);
  });
});

describe('songs, thresholds and the report', () => {
  test('SESSION_REALSONGS unset: skip; set: songs found by their truth, tiers by `excerpt`', () => {
    assert.deepEqual(realsongsDir({}), { dir: null, skip: 'SESSION_REALSONGS is not set' });
    assert.throws(() => realsongsDir({ SESSION_REALSONGS: REPO_ROOT }), /outside the repository/);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 't5-songs-'));
    try {
      const mk = (/** @type {string} */ name, /** @type {any} */ truth, /** @type {string[]} */ takes = []) => {
        fs.mkdirSync(path.join(tmp, name));
        fs.writeFileSync(path.join(tmp, name, 'mix.wav'), '');
        fs.writeFileSync(path.join(tmp, name, 'truth.json'), JSON.stringify(truth));
        for (const t of takes) {
          fs.writeFileSync(path.join(tmp, name, `live-guitar-${t}.wav`), '');
          fs.writeFileSync(path.join(tmp, name, `live-truth-${t}.json`), '{}');
        }
      };
      const beats = Array.from({ length: 20 }, (_, k) => k / 2);
      mk('b', { beats, excerpt: { startS: 0, endS: 10 } }, ['drift']);
      mk('a', { beats }, ['drift', 'part-drift']);
      mk('c', { beats: [1] });
      fs.mkdirSync(path.join(tmp, 'empty'));
      const songs = discoverSongs(tmp);
      assert.deepEqual(songs.map((s) => [s.name, s.tier, s.takes]), [['a', 'full', ['drift', 'part-drift']], ['b', 'excerpt', ['drift']]]);
      assert.equal(workDir(tmp, {}), path.join(path.dirname(tmp), 'work', 'realsong-tests'));
      assert.equal(workDir(tmp, { SESSION_REALSONGS_WORK: '/x/y' }), '/x/y');
      assert.throws(() => workDir(tmp, {}, path.join(REPO_ROOT, 'out')), /outside the repository/);
      assert.ok(isInsideRepo(path.join(REPO_ROOT, 'test')) && !isInsideRepo(tmp));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('every threshold resolves per tier; report-only entries are null', () => {
    for (const k of Object.keys(THRESHOLDS)) {
      for (const tier of /** @type {const} */ (['excerpt', 'full'])) {
        const v = threshold(/** @type {any} */ (k), tier);
        assert.ok(v === null || typeof v === 'number', `${k}/${tier}: ${v}`);
      }
    }
    assert.equal(threshold('maxSections', 'excerpt'), null);
    assert.equal(threshold('maxSections', 'full'), 12);
    assert.equal(threshold('beatF', 'excerpt'), 0.98);
    assert.equal(threshold('optimumShortfall', 'excerpt'), null);
    assert.equal(threshold('optimumShortfall', 'full'), 0);
  });

  test('the report says when the suite skipped', () => {
    const text = formatReport({ skipped: 'SESSION_REALSONGS is not set', ok: true, tier: 'excerpt', songs: [], failures: [] });
    assert.match(text, /SKIPPED: SESSION_REALSONGS is not set/);
  });
});

describe('instruments (instruments round)', () => {
  test('live take names: the guitar keeps its round-4 names, every other instrument has its own', () => {
    assert.equal(INSTRUMENTS, CONTRACT_INSTRUMENTS);
    assert.deepEqual(liveTakeFiles('guitar', 'part-drift'), { wav: 'live-guitar-part-drift.wav', truth: 'live-truth-part-drift.json' });
    assert.deepEqual(liveTakeFiles('bass', 'drift'), { wav: 'live-bass-drift.wav', truth: 'live-truth-bass-drift.json' });
    assert.deepEqual(liveTakeFiles('keys', 'orig'), { wav: 'live-keys-orig.wav', truth: 'live-truth-keys-orig.json' });
    assert.deepEqual(liveTakeFiles('vocals', 'drift'), { wav: 'live-vocals-drift.wav', truth: 'live-truth-vocals-drift.json' });
    assert.deepEqual(liveTakeFiles('drums', 'orig'), { wav: 'live-drums-orig.wav', truth: 'live-truth-drums-orig.json' });
    for (const bad of ['piano', 'other', 'Bass', '']) assert.throws(() => liveTakeFiles(/** @type {any} */ (bad), 'drift'), RangeError, bad);
  });

  test('per-instrument takes are found by their own wav and truth; the guitar\'s list is unchanged', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p8-songs-'));
    try {
      const beats = Array.from({ length: 20 }, (_, k) => k / 2);
      const dir = path.join(tmp, 's');
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'mix.wav'), '');
      fs.writeFileSync(path.join(dir, 'truth.json'), JSON.stringify({ beats }));
      const touch = (/** @type {string} */ f) => fs.writeFileSync(path.join(dir, f), '');
      // guitar: drift and orig complete, part-drift without its truth
      for (const f of ['live-guitar-drift.wav', 'live-truth-drift.json', 'live-guitar-orig.wav', 'live-truth-orig.json', 'live-guitar-part-drift.wav']) touch(f);
      // bass: drift and orig complete (listed in LIVE_TAKES order, not file order)
      for (const f of ['live-bass-orig.wav', 'live-truth-bass-orig.json', 'live-bass-drift.wav', 'live-truth-bass-drift.json']) touch(f);
      // vocals: a wav without its truth, and a truth without its wav
      for (const f of ['live-vocals-drift.wav', 'live-truth-vocals-orig.json']) touch(f);
      // drums: the truth under the guitar's name does not count for drums
      for (const f of ['live-drums-drift.wav', 'live-truth-drift-drums.json']) touch(f);
      // keys: one part take
      for (const f of ['live-keys-part-drift.wav', 'live-truth-keys-part-drift.json']) touch(f);
      const [song] = discoverSongs(tmp);
      assert.deepEqual(song.takes, ['drift', 'orig']);
      assert.deepEqual(song.instrumentTakes, { bass: ['drift', 'orig'], keys: ['part-drift'], vocals: [], drums: [] });
      // the guitar's takes ignore every other instrument's files
      fs.rmSync(path.join(dir, 'live-guitar-orig.wav'));
      assert.deepEqual(discoverSongs(tmp)[0].takes, ['drift']);
      assert.deepEqual(discoverSongs(tmp)[0].instrumentTakes.bass, ['drift', 'orig']);

      // the instruments a run judges: the guitar plus every instrument with takes, or the requested ones
      assert.deepEqual(instrumentsFor(song), ['guitar', 'bass', 'keys']);
      assert.deepEqual(instrumentsFor(song, ['drums', 'guitar', 'bass', 'drums']), ['guitar', 'bass', 'drums']);
      assert.deepEqual(instrumentsFor({ ...song, instrumentTakes: { bass: [], keys: [], vocals: [], drums: [] } }), ['guitar']);
      assert.throws(() => instrumentsFor(song, ['bass', 'piano']), RangeError);
      // an empty request is refused, as --instrument refuses an empty list: it would judge nothing and pass
      assert.throws(() => instrumentsFor(song, []), { name: 'RangeError', message: 'instruments: at least one instrument' });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('runTier refuses an empty or unknown instruments list before anything runs', async () => {
    // with SESSION_REALSONGS unset a valid request skips, so a rejection here comes from the list check alone
    assert.equal((await runTier({ tier: 'excerpt', env: {}, instruments: ['bass'] })).skipped, 'SESSION_REALSONGS is not set');
    await assert.rejects(runTier({ tier: 'excerpt', env: {}, instruments: [] }), { name: 'RangeError', message: 'instruments: at least one instrument' });
    await assert.rejects(runTier({ tier: 'excerpt', env: {}, instruments: ['bass', 'piano'] }), { name: 'RangeError', message: /not an instrument: piano/ });
  });

  test('runTier on an import of a separation model stems.js does not know: every instrument\'s checks break, the run goes on and writes results.json', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p8-model-'));
    try {
      const songs = path.join(tmp, 'songs');
      const dir = path.join(songs, 's');
      fs.mkdirSync(dir, { recursive: true });
      const clicks = Array.from({ length: 400 }, (_, k) => 0.5 + k * 0.4); // 150 BPM
      fs.writeFileSync(path.join(dir, 'mix.wav'), '');
      fs.writeFileSync(path.join(dir, 'truth.json'), JSON.stringify({ songId: 'synthetic', beats: clicks, tempoCurve: { clickPeriodS: 0.4 }, stems: ['bass', 'guitar', 'keys'] }));
      for (const f of ['live-bass-drift.wav', 'live-truth-bass-drift.json']) fs.writeFileSync(path.join(dir, f), '');
      const importDir = path.join(tmp, 'import');
      fs.mkdirSync(path.join(importDir, 'stems'), { recursive: true });
      fs.writeFileSync(path.join(importDir, 'manifest.json'), JSON.stringify({ songId: 'synthetic', frames: 1000, separation: { modelId: 'nosuchmodel' }, followerRefs: [] }));
      const beats = clicks.slice();
      fs.writeFileSync(path.join(importDir, 'analysis.json'), JSON.stringify({
        songId: 'synthetic', beats, beatInBar: beats.map((_, j) => (j % 4) + 1), meter: 4, tempo: { songBpm: 150, localBpm: beats.map(() => 150) },
        bars: [], beatConf: beats.map(() => 1), sections: [], durationS: 161,
      }));
      /** @type {string[]} */
      const lines = [];
      const r = await runTier({ tier: 'full', from: importDir, work: path.join(tmp, 'work'), env: { SESSION_REALSONGS: songs }, instruments: ['keys', 'guitar', 'bass'], log: (/** @type {string} */ l) => lines.push(l) });
      assert.equal(r.ok, false);
      assert.equal(r.songs.length, 1);
      const rec = JSON.parse(fs.readFileSync(r.songs[0].resultsFile, 'utf8'));
      assert.deepEqual(rec.instruments, ['guitar', 'bass', 'keys']);
      const byId = Object.fromEntries(rec.checks.map((/** @type {any} */ ch) => [ch.id, ch]));
      // the analysis and the guitar's checks are kept: the guitar's reference fails on the unknown model
      assert.ok(byId['analysis.beatF'] && byId['sections.count'], 'analysis and sections judged');
      assert.equal(byId.follow.ok, false);
      assert.match(byId.follow.note, /not a separation model: nosuchmodel/);
      // bass (with thresholds) fails both checks with the message; keys (report-only) reports them as not run
      for (const [inst, ok] of /** @type {const} */ ([['bass', false], ['keys', null]])) {
        for (const id of [`separation.${inst}`, `follow.${inst}`]) {
          assert.equal(byId[id]?.ok, ok, id);
          assert.match(byId[id].note, /not a separation model: nosuchmodel/, id);
        }
        assert.deepEqual(rec.metrics.instruments[inst], { stem: null, takes: inst === 'bass' ? ['drift'] : [] }, inst);
      }
      // the failures name both bass checks, and nothing else of the instruments was judged
      assert.ok(r.failures.some((f) => f.includes('separation.bass:')) && r.failures.some((f) => f.includes('follow.bass:')), r.failures.join('\n'));
      assert.deepEqual(rec.checks.filter((/** @type {any} */ ch) => /^(separation|follow)\.(bass|keys)\./.test(ch.id)), []);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('thresholds per tier × instrument: the guitar\'s are THRESHOLDS, keys are reported only', () => {
    const keys = ['sdrDb', 'leftoverDb', 'inOtherDb', 'driftWithin100ms', 'driftWithinClick', 'driftMedianMs', 'driftLongestOffClickS'];
    assert.deepEqual(Object.keys(INSTRUMENT_THRESHOLDS).sort(), ['bass', 'drums', 'keys', 'vocals']);
    for (const inst of ['bass', 'keys', 'vocals', 'drums']) assert.deepEqual(Object.keys(/** @type {any} */ (INSTRUMENT_THRESHOLDS)[inst]), keys, inst);
    const want = {
      bass: [5, -9.5, -25, 0.88, 0.95, 20, 4],
      vocals: [7, -11.5, -25, 0.975, 0.99, 8, 1],
      drums: [6, -10.5, -25, 0.97, 0.985, 8, 2],
      keys: [null, null, null, null, null, null, null],
    };
    for (const tier of /** @type {const} */ (['excerpt', 'full'])) {
      for (const [inst, vals] of Object.entries(want)) {
        assert.deepEqual(keys.map((k) => threshold(k, tier, /** @type {any} */ (inst))), vals, `${inst}/${tier}`);
      }
      // the guitar (explicit or by default) resolves exactly as before
      for (const k of Object.keys(THRESHOLDS)) assert.equal(threshold(k, tier, 'guitar'), threshold(/** @type {any} */ (k), tier), k);
      assert.equal(threshold('sdrDb', tier), undefined, 'the instrument keys are not the guitar\'s');
    }
    assert.equal(threshold('maxSections', 'excerpt', 'guitar'), null);
    assert.equal(threshold('instrumentSdrDb', 'full', 'guitar'), 4);
    assert.throws(() => threshold('sdrDb', 'excerpt', /** @type {any} */ ('piano')), RangeError);
    assert.throws(() => threshold('instrumentSdrDb', 'excerpt', 'bass'), RangeError);
    assert.match(INSTRUMENT_REPORT_ONLY.keys, /guitar stem/);
  });

  test('the checks of an instrument other than the guitar: each reads its own value against its own threshold and operator; takes other than drift are reported only', () => {
    const ch = (/** @type {string} */ id, /** @type {string} */ title, /** @type {boolean|null} */ ok, /** @type {string} */ measured, /** @type {string} */ th, /** @type {string} [note] */ note) => ({ id, title, ok, measured, threshold: th, note });
    // Every value of the take with drift differs from the others and from the orig take's, and each sits on
    // the other side of its threshold from its neighbour's (vocals: ≥ 97.5 %, ≥ 99 %, ≤ 8 ms, ≤ 1 s), so
    // reading another field, another take or the wrong operator changes what a check prints and decides.
    const takes = {
      drift: { within100ms: 0.97, withinClick: 0.995, medianMs: 6.5, longestOffClickS: 1.5 },
      orig: { within100ms: 0.5, withinClick: 0.6, medianMs: 300, longestOffClickS: 12.5 },
    };
    const c = checker('excerpt');
    instrumentFollowChecks(c, 'vocals', takes, { stem: 'vocals', profile: 'vocals' });
    assert.deepEqual(c.list, [
      ch('follow.vocals.drift100', 'vocals take with drift: gate-open frames within 100 ms (reference: vocals stem, vocals profile)', false, '97.0 %', '≥ 97.5 %'),
      ch('follow.vocals.driftClick', 'vocals take with drift: within one click', true, '99.5 %', '≥ 99.0 %'),
      ch('follow.vocals.driftMedian', 'vocals take with drift: median error', true, '6.5 ms', '≤ 8 ms'),
      ch('follow.vocals.driftEpisode', 'vocals take with drift: longest TRACK stretch a click off', false, '1.5 s', '≤ 1 s'),
      ch('follow.vocals.orig', 'vocals orig take (reported only: on a take at the song\'s own timing a LOST follower looks right)', null,
        '50.0 % within 100 ms, 60.0 % within a click, median 300 ms, longest off 12.5 s', 'reported'),
    ]);
    // bass on the full tier: its own thresholds (≥ 88 %, ≥ 95 %, ≤ 20 ms, ≤ 4 s), no take but drift
    const cb = checker('full');
    instrumentFollowChecks(cb, 'bass', { drift: { within100ms: 0.875, withinClick: 0.96, medianMs: 21, longestOffClickS: 3.5 } }, { stem: 'bass', profile: 'bass' });
    assert.deepEqual(cb.list.map((x) => [x.id, x.ok, x.measured, x.threshold]), [
      ['follow.bass.drift100', false, '87.5 %', '≥ 88.0 %'],
      ['follow.bass.driftClick', true, '96.0 %', '≥ 95.0 %'],
      ['follow.bass.driftMedian', false, '21 ms', '≤ 20 ms'],
      ['follow.bass.driftEpisode', true, '3.5 s', '≤ 4 s'],
    ]);
    // keys: the same checks, every one reported only with the reason
    const ck = checker('excerpt');
    instrumentFollowChecks(ck, 'keys', takes, { stem: 'piano', profile: 'default' });
    assert.deepEqual(ck.list.map((x) => [x.id, x.ok, x.measured, x.threshold, x.note]), [
      ['follow.keys.drift100', null, '97.0 %', 'reported', INSTRUMENT_REPORT_ONLY.keys],
      ['follow.keys.driftClick', null, '99.5 %', 'reported', INSTRUMENT_REPORT_ONLY.keys],
      ['follow.keys.driftMedian', null, '6.5 ms', 'reported', INSTRUMENT_REPORT_ONLY.keys],
      ['follow.keys.driftEpisode', null, '1.5 s', 'reported', INSTRUMENT_REPORT_ONLY.keys],
      ['follow.keys.orig', null, '50.0 % within 100 ms, 60.0 % within a click, median 300 ms, longest off 12.5 s', 'reported', undefined],
    ]);
    assert.match(ck.list[0].title, /\(reference: piano stem, default profile\)$/);

    // separation (drums: ≥ 6 dB, ≤ −25 dB, ≤ −10.5 dB; the sum against the mix ≥ 18 dB): distinct values on
    // alternating sides, another stem's SDR that would pass, the sum only when asked for
    const sep = { instrumentStem: 'drums', instrumentTruth: 'drums', stems: { drums: { sdrDb: 5.5 }, guitar: { sdrDb: 9 } }, instrumentInOtherDb: -30.25, leftoverInstrumentDb: -10, sumVsMixDb: 19.5 };
    const cs = checker('excerpt');
    instrumentSeparationChecks(cs, 'drums', sep, true);
    assert.deepEqual(cs.list, [
      ch('separation.drums.sdr', 'drums stem SDR against the drums truth', false, '5.5 dB', '≥ 6 dB'),
      ch('separation.drums.inOther', 'drums truth in the separated other stem', true, '-30.25 dB', '≤ -25 dB'),
      ch('separation.drums.leftover', 'drums left with "your part" (drums) muted', false, '-10 dB', '≤ -10.5 dB'),
      ch('separation.sumVsMix', 'sum of the separated stems against the mix (SDR)', true, '19.5 dB', '≥ 18 dB'),
    ]);
    const cs2 = checker('full');
    instrumentSeparationChecks(cs2, 'drums', sep, false);
    assert.deepEqual(cs2.list.map((x) => x.id), ['separation.drums.sdr', 'separation.drums.inOther', 'separation.drums.leftover']);
    // keys in a 4-stem model's other stem: no in-other check, the rest reported only
    const cs4 = checker('full');
    instrumentSeparationChecks(cs4, 'keys', { instrumentStem: 'other', instrumentTruth: 'keys', stems: { keys: { sdrDb: 0.17 } }, instrumentInOtherDb: null, leftoverInstrumentDb: -1.1, sumVsMixDb: 20 }, false);
    assert.deepEqual(cs4.list, [
      ch('separation.keys.sdr', 'other stem SDR against the keys truth', null, '0.17 dB', 'reported', INSTRUMENT_REPORT_ONLY.keys),
      ch('separation.keys.inOther', 'keys in the other stem', null, '—', 'not run', 'the other stem is the other stem (4-stem model)'),
      ch('separation.keys.leftover', 'keys left with "your part" (other) muted', null, '-1.1 dB', 'reported', INSTRUMENT_REPORT_ONLY.keys),
    ]);
  });

  test('--instrument: a comma-separated list of instruments, unknown names refused', () => {
    assert.equal(parseArgs(['--tier', 'excerpt']).instruments, null);
    assert.deepEqual(parseArgs(['--tier', 'full', '--instrument', 'drums,bass', '--instrument', 'bass,guitar']).instruments, ['drums', 'bass', 'guitar']);
    assert.throws(() => parseArgs(['--tier', 'excerpt', '--instrument', 'bass,piano']), /piano is not one of/);
    assert.throws(() => parseArgs(['--tier', 'excerpt', '--instrument', ',']), /at least one/);
    assert.throws(() => parseArgs(['--tier', 'excerpt', '--instrument']), /needs a value/);
  });

  test('instrumentReference: the legacy stem\'s file through refStem, any other stem built by the tree\'s runFollowerRef from the import\'s stems', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p8-ref-'));
    try {
      const importDir = path.join(tmp, 'import');
      const outDir = path.join(tmp, 'out', 'bass');
      fs.mkdirSync(path.join(importDir, 'stems'), { recursive: true });
      const frames = 1000;
      for (const [k, name] of ['bass', 'drums', 'guitar', 'other', 'piano', 'vocals'].entries()) {
        const s16 = new Int16Array(2 * frames + 2 * 10); // 10 frames longer than the manifest says
        for (let i = 0; i < s16.length; i++) s16[i] = ((i * (k + 3)) % 2001) - 1000;
        fs.writeFileSync(path.join(importDir, 'stems', `${name}.s16`), Buffer.from(s16.buffer));
      }
      for (const f of ['follower-44100-f1-htdemucs6s.bin', 'follower-44100-f2-htdemucs6s.bin', 'follower-44100-f2-htdemucs6s-bass.bin', 'follower-44100-f2-htdemucs6s-vocals.bin', 'follower-44100-f2-scnet4.bin']) {
        fs.writeFileSync(path.join(importDir, f), f);
      }
      const manifest = {
        songId: 'song', frames, separation: { modelId: 'htdemucs6s' },
        followerRefs: [
          { sr: 44100, featureVersion: 2, modelId: 'htdemucs6s', file: 'analysis/a1/follower-44100-f2-htdemucs6s-vocals.bin', stem: 'vocals' },
          { sr: 44100, featureVersion: 2, modelId: 'htdemucs6s', file: 'analysis/a1/follower-44100-f2-htdemucs6s.bin' },
          { sr: 44100, featureVersion: 1, modelId: 'htdemucs6s', file: 'analysis/a1/follower-44100-f1-htdemucs6s.bin' },
          { sr: 44100, featureVersion: 2, modelId: 'htdemucs6s', file: 'analysis/a1/follower-44100-f2-htdemucs6s-bass.bin', stem: 'bass' },
        ],
      };
      const analysis = { songId: 'song', beats: [] };
      /** @type {any[]} */
      const calls = [];
      const mod = await loadFollower(REPO_ROOT);
      const fake = {
        ...mod,
        /** @param {any} env */
        async runFollowerRef(env) {
          calls.push(env);
          const ch = await env.readStem(env.stem);
          const name = `follower-44100-f2-${env.modelId}-${env.stem}.bin`;
          await env.writeFile(`${env.dir}/${name}`, new Float32Array(ch[1].subarray(0, 4)).buffer);
          return { followerRef: { file: `analysis/a1/${name}`, stem: env.stem }, stem: env.stem };
        },
      };
      // the legacy stem: the import's own .bin of the highest featureVersion, not the lexicographically last
      // file and never another stem's entry; nothing is built
      const legacy = await instrumentReference(fake, { importDir, analysis, manifest, stem: 'guitar', outDir });
      assert.equal(legacy, path.join(importDir, 'follower-44100-f2-htdemucs6s.bin'));
      assert.equal(calls.length, 0);
      assert.ok(!fs.existsSync(outDir));
      await assert.rejects(instrumentReference(fake, { importDir, analysis, manifest: { ...manifest, followerRefs: manifest.followerRefs.filter((r) => r.stem) }, stem: 'guitar', outDir }), /no follower reference of the guitar stem/);

      // a 4-stem model: keys play in the 'other' stem, the legacy one, so the player's reference is the
      // import's stem-less .bin of that model, not another stem's, another model's or another rate's
      const manifest4 = {
        songId: 'song', frames, separation: { modelId: 'scnet4' },
        followerRefs: [
          null,
          { sr: 44100, featureVersion: 2, modelId: 'scnet4', file: 'analysis/a1/follower-44100-f2-scnet4-bass.bin', stem: 'bass' },
          { sr: 44100, featureVersion: 2, modelId: 'scnet4', file: 'analysis/a1/follower-44100-f2-scnet4.bin' },
          { sr: 44100, featureVersion: 1, modelId: 'scnet4', file: 'analysis/a1/follower-44100-f1-scnet4.bin' },
          { sr: 48000, featureVersion: 3, modelId: 'scnet4', file: 'analysis/a1/follower-48000-f3-scnet4.bin' },
          { sr: 44100, featureVersion: 3, modelId: 'htdemucs6s', file: 'analysis/a1/follower-44100-f3-htdemucs6s.bin' },
        ],
      };
      const keysStem = instrumentStem('scnet4', 'keys');
      assert.equal(keysStem, 'other');
      assert.equal(keysStem, mod.legacyRefStem('scnet4'));
      assert.equal(await instrumentReference(fake, { importDir, analysis, manifest: manifest4, stem: keysStem, outDir }), path.join(importDir, 'follower-44100-f2-scnet4.bin'));
      assert.equal(calls.length, 0);
      // legacyRefEntry, the one rule the suite and the UI import's copy share: the same entries
      assert.equal(legacyRefEntry(manifest4, 'scnet4'), manifest4.followerRefs[2]);
      assert.equal(legacyRefEntry(manifest4, 'scnet4', mod.legacyRefStem), manifest4.followerRefs[2]);
      assert.equal(legacyRefEntry(manifest, 'htdemucs6s'), manifest.followerRefs[1]);
      // an explicit legacy stem counts as the legacy stem; no entry, no model: null
      const explicit = { sr: 44100, featureVersion: 2, modelId: 'scnet4', file: 'analysis/a1/x.bin', stem: 'other' };
      assert.equal(legacyRefEntry({ followerRefs: [manifest4.followerRefs[2], explicit] }, 'scnet4'), explicit);
      assert.equal(legacyRefEntry({ ...manifest4, followerRefs: manifest4.followerRefs.slice(0, 2) }, 'scnet4'), null);
      assert.equal(legacyRefEntry({}, 'scnet4'), null);
      assert.equal(legacyRefEntry(manifest4, undefined), null);

      // another stem: built (even when the import lists one for it) from every stem of the import
      const file = await instrumentReference(fake, { importDir, analysis, manifest, stem: 'bass', outDir });
      assert.equal(file, path.join(outDir, 'follower-44100-f2-htdemucs6s-bass.bin'));
      assert.equal(calls.length, 1);
      const env = calls[0];
      assert.deepEqual([env.songId, env.modelId, env.stem, env.frames, env.dir, env.analysisA], ['song', 'htdemucs6s', 'bass', frames, outDir, analysis]);
      assert.deepEqual(Object.keys(env.stemPaths).sort(), ['bass', 'drums', 'guitar', 'other', 'piano', 'vocals']);
      assert.equal(env.stemPaths.piano, path.join(importDir, 'stems', 'piano.s16'));
      // readStem: the planar int16 file × PCM_SCALE, exactly `frames` long
      const ch = env.readStem('drums');
      assert.equal(ch.length, 2);
      assert.equal(ch[0].length, frames);
      const rb = fs.readFileSync(path.join(importDir, 'stems', 'drums.s16'));
      const raw = new Int16Array(rb.buffer.slice(rb.byteOffset, rb.byteOffset + rb.byteLength));
      const total = raw.length / 2;
      for (const i of [0, 1, 517, frames - 1]) {
        assert.equal(ch[0][i], Math.fround(raw[i] * PCM_SCALE));
        assert.equal(ch[1][i], Math.fround(raw[total + i] * PCM_SCALE));
      }
      // what runFollowerRef wrote is in outDir, byte for byte
      const wb = fs.readFileSync(file);
      assert.deepEqual(new Float32Array(wb.buffer.slice(wb.byteOffset, wb.byteOffset + wb.byteLength)), env.readStem('bass')[1].subarray(0, 4));

      // a stem file shorter than the manifest says is refused, and a skipped build is an error
      await assert.rejects(instrumentReference(fake, { importDir, analysis, manifest: { ...manifest, frames: frames + 11 }, stem: 'bass', outDir }), /frames, the manifest says/);
      await assert.rejects(instrumentReference({ ...mod, async runFollowerRef() { return { skipped: true }; } }, { importDir, analysis, manifest, stem: 'bass', outDir }), /built no follower reference/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('the UI import copies the reference legacyRefEntry chooses and has no selection of its own', () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, 'test', 'realsongs', 'ui-import.mjs'), 'utf8');
    assert.match(src, /^import \{ legacyRefEntry \} from '\.\/follow-eval\.mjs';$/m);
    assert.match(src, /const ref = legacyRefEntry\(manifest, manifest\.separation\?\.modelId\);/);
    assert.doesNotMatch(src, /\.followerRefs\b|featureVersion/, 'a second copy of the selection');
  });

  test('loadFollower: a tree without js/contracts/instruments.js takes the legacy stem from instrumentStem(modelId, \'guitar\')', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p8-tree-'));
    try {
      const put = (/** @type {string} */ rel, /** @type {string} */ text) => {
        fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
        fs.writeFileSync(path.join(tmp, rel), text);
      };
      put('js/follow/follower.js', 'export class Follower {}\n');
      put('js/follow/reference.js', 'export function decodeRef() { return null; }\n');
      put('js/analysis/stage-b.js', 'export async function runFollowerRef() { return { tree: \'old\' }; }\n');
      put('js/contracts/stems.js', 'export function instrumentStem(modelId, instrument = \'guitar\') { return `${modelId}:${instrument}`; }\n');
      const old = await loadFollower(tmp);
      assert.equal(old.legacyRefStem('scnet4'), 'scnet4:guitar');
      assert.deepEqual(await old.runFollowerRef({}), { tree: 'old' });
      const now = await loadFollower(REPO_ROOT);
      assert.equal(now.legacyRefStem('htdemucs6s'), 'guitar');
      assert.equal(now.legacyRefStem('scnet4'), 'other');
      assert.equal(typeof now.runFollowerRef, 'function');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
