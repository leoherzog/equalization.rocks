// T1 (fix round 4): song tempo, local tempo and beat length from frame-quantised beats.
// Run: node --test test/unit/grid-tempo.test.mjs
//
// Beat times come from the DBN on the 20 ms Beat This! frame grid. Before fix round 4 the tempo was
// a median of inter-beat intervals and snapped to a few values (an exact 180 BPM click read as
// 176.47 BPM). These tests go through the public paths every consumer uses: `buildGrid().tempo`
// (analysis.json), `Grid.beatLenAt` (planner, cue router, follower, controller), the planner's
// count-in, `tapTempoPct` with the session's local tempo, and `SongStore.loadAnalysis`/`list` for
// songs analysed before the fix.
//
// Optional data (each test skips, visibly, when its variable is unset):
// - SESSION_TESTSONGS: the synthetic songs' truth.json (`drift`, `waltz`, `basic`, ARCHITECTURE.md §13.3).
// - SESSION_REALSONGS: real multitrack songs prepared like the synthetic ones (truth.json with click
//   beats). The browser import of a full-tier song is SESSION_REALSONGS_IMPORT, else the newest import the
//   real-song suite wrote (tools/run-realsong-tests.mjs --tier full; analysis.json and beat-logits.f32 as the
//   app wrote them to OPFS); its truth is the song whose truth.json has the same songId (test/realsongs/
//   songs.mjs `songImport`). No song name, tempo or path is written here, and nothing from these songs is
//   ever copied into the repository (integration round 4).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { Grid } from '../../js/contracts/grid.js';
import { validateAnalysis } from '../../js/contracts/schema.js';
import { ANALYSIS_VERSION } from '../../js/contracts/constants.js';
import { MODELS } from '../../js/contracts/models.js';
import * as gridBuild from '../../js/analysis/grid-build.js';
import * as stageA from '../../js/analysis/stage-a.js';
import { dbnDownbeats } from '../../js/analysis/dbn.js';
import { Planner } from '../../js/engine/planner.js';
import { TimeMap } from '../../js/engine/timemap.js';
import { tapTempoPct } from '../../js/play/session.js';
import { SongStore } from '../../js/storage/song-store.js';
import { songImport, importSkipReason, truthBpm } from '../realsongs/songs.mjs';

const { buildGrid, beatFMeasure } = gridBuild;
const FPS = 50;
const FIX = new URL('../fixtures/analysis-a/', import.meta.url);

/** Quantise a time to the 20 ms analysis frame grid, as the DBN reports beats. @param {number} t */
const quantise = (t) => Math.round(t * FPS) / FPS;
const relErr = (/** @type {number} */ v, /** @type {number} */ ref) => Math.abs(v / ref - 1);
/** @param {ArrayLike<number>} a */
function median(a) {
  const s = Array.from(a).sort((x, y) => x - y);
  const n = s.length;
  return n % 2 ? s[n >> 1] : 0.5 * (s[n / 2 - 1] + s[n / 2]);
}

/**
 * A full stage-A Analysis around `buildGrid`'s output (one section), valid for `validateAnalysis`.
 * @param {ReturnType<typeof buildGrid>} g @param {number} duration @param {string} [songId]
 */
function asAnalysis(g, duration, songId = 'grid-tempo') {
  return {
    schema: 1, version: ANALYSIS_VERSION, songId, durationS: duration,
    inputs: { stemsModelId: null, models: { beatthis: 'truth', linkseg: null, chordmini: null } },
    beats: g.beats, beatInBar: g.beatInBar, beatConf: g.beatConf, meter: g.meter,
    pickupBeats: g.pickupBeats, bars: g.bars, tempo: g.tempo,
    gridFlags: { uncertain: false, fMeasure: 1, nearBound: false, user: g.user },
    sections: [{ i: 0, startBar: 0, endBar: g.bars.length, start: g.bars[0].start, end: duration, label: 'unknown', group: 'A', name: 'Section A' }],
    sectionsSource: 'foote', stageB: 'pending', chords: null, key: null, jump: null, intensity: null,
  };
}

/**
 * The grid stage A would build from frame-quantised beat times (4/4 from the first beat, no logits).
 * @param {number[]} times unquantised beat times @param {number} duration
 */
function quantisedGrid(times, duration) {
  const beats = times.map(quantise);
  const g = buildGrid({ beats, beatInBar: beats.map((_, j) => (j % 4) + 1), meter: 4, beatL: null, duration }, {});
  return { g, analysis: asAnalysis(g, duration), grid: new Grid(asAnalysis(g, duration)) };
}

/** Beat times of a steady tempo. @param {number} bpm @param {number} n @param {number} t0 */
const steady = (bpm, n, t0) => Array.from({ length: n }, (_, k) => t0 + (k * 60) / bpm);

/**
 * The `drift` test song's tempo curve (tools/make-test-song.py `bpm_at`): 112 BPM, a raised-cosine
 * ramp to 124 over bars 8–24, hold, a ramp to 116 over bars 32–48, hold; 4/4, 56 bars.
 * @param {number} b fractional beat
 */
function driftBpm(b) {
  const rc = (u) => 0.5 - 0.5 * Math.cos(Math.PI * Math.min(1, Math.max(0, u)));
  return 112 + (124 - 112) * rc((b - 32) / 64) + (116 - 124) * rc((b - 128) / 64);
}

/** Beat times of a tempo curve: t(k) = ∫₀ᵏ 60 / bpm(b) db (trapezoid, 1/512 beat). @param {(b: number) => number} bpmAt */
function curveTimes(bpmAt, nBeats, t0) {
  const out = [t0];
  let t = t0;
  const step = 1 / 512;
  for (let k = 0; k < nBeats - 1; k++) {
    for (let i = 0; i < 512; i++) {
      const b = k + i * step;
      t += 0.5 * (60 / bpmAt(b) + 60 / bpmAt(b + step)) * step;
    }
    out.push(t);
  }
  return out;
}

/** The round-3 values, to simulate an analysis.json written before the fix (medians of intervals). */
function round3Tempo(beats) {
  const ibi = beats.slice(1).map((t, i) => t - beats[i]);
  const localBpm = beats.map((_, j) => Math.round((60 / median(ibi.slice(Math.max(0, j - 4), Math.min(beats.length - 1, j + 4)))) * 1e4) / 1e4);
  return { songBpm: Math.round((60 / median(ibi)) * 1e4) / 1e4, localBpm };
}

// =============================================================================================
describe('steady tempos quantised to 20 ms frames', () => {
  // 180 BPM = 16.67 frames, 128 = 23.44, 97 = 30.93, 96 = 31.25: none is a whole number of frames.
  for (const bpm of [180, 128, 97, 96]) {
    test(`${bpm} BPM: songBpm within 0.2 %, every localBpm and Grid.beatLenAt within 0.5 %`, () => {
      let worstSong = 0;
      let worstLocal = 0;
      let worstLen = 0;
      // Several phases of the beat train against the frame grid; ≈ 2 min of beats each.
      for (const phase of [0, 0.0031, 0.0077, 0.0113, 0.0149, 0.0187]) {
        const n = Math.round((120 * bpm) / 60);
        const { g, analysis, grid } = quantisedGrid(steady(bpm, n, 0.3 + phase), 0.3 + (n * 60) / bpm + 1);
        assert.deepEqual(validateAnalysis(analysis), []);
        worstSong = Math.max(worstSong, relErr(g.tempo.songBpm, bpm));
        for (const v of g.tempo.localBpm) worstLocal = Math.max(worstLocal, relErr(v, bpm));
        for (let j = 0; j < grid.nBeats; j++) {
          for (const x of [grid.beatTime(j), grid.beatTime(j) + 0.37 * (60 / bpm)]) worstLen = Math.max(worstLen, relErr(grid.beatLenAt(x), 60 / bpm));
        }
        // Grid and analysis.json agree: localBpm[j] = 60 / beatLenAt(beat j) up to the 1e-4 BPM rounding.
        for (let j = 0; j < grid.nBeats; j++) assert.ok(Math.abs(60 / grid.beatLenAt(grid.beatTime(j)) - g.tempo.localBpm[j]) <= 0.6e-4);
      }
      console.debug(`${bpm} BPM: worst songBpm error ${(100 * worstSong).toFixed(4)} %, localBpm ${(100 * worstLocal).toFixed(3)} %, beatLenAt ${(100 * worstLen).toFixed(3)} %`);
      assert.ok(worstSong <= 0.002, `songBpm off by ${(100 * worstSong).toFixed(3)} %`);
      assert.ok(worstLocal <= 0.005, `a localBpm is off by ${(100 * worstLocal).toFixed(3)} %`);
      assert.ok(worstLen <= 0.005, `a beat length is off by ${(100 * worstLen).toFixed(3)} %`);
    });
  }

  test('an exact grid (120 BPM = 25 frames) keeps exact values', () => {
    const { g, grid } = quantisedGrid(steady(120, 100, 0.5), 52);
    assert.equal(g.tempo.songBpm, 120);
    assert.ok(g.tempo.localBpm.every((v) => v === 120));
    assert.equal(grid.beatLenAt(10.2), 0.5);
  });
});

// =============================================================================================
describe('tempo changes', () => {
  test('112 → 124 → 116 BPM ramps (the drift curve): every localBpm and beatLenAt within 0.5 % of the curve; songBpm = the median tempo', () => {
    const nBeats = 224;
    const times = curveTimes(driftBpm, nBeats, 0.4);
    let worst = 0;
    let worstSong = 0;
    for (const phase of [0, 0.0043, 0.0091, 0.0137]) {
      const { g, grid } = quantisedGrid(times.map((t) => t + phase), times[nBeats - 1] + 2);
      for (let j = 0; j < nBeats; j++) {
        const truth = driftBpm(j);
        worst = Math.max(worst, relErr(g.tempo.localBpm[j], truth), relErr(60 / grid.beatLenAt(grid.beatTime(j) + 0.01), truth));
      }
      // Song tempo of a varying song: the median tempo, as the truth's 60 / median interval.
      const truthSong = 60 / median(times.slice(1).map((t, i) => t - times[i]));
      worstSong = Math.max(worstSong, relErr(g.tempo.songBpm, truthSong));
    }
    console.debug(`drift curve: worst localBpm/beatLenAt error ${(100 * worst).toFixed(3)} %, songBpm ${(100 * worstSong).toFixed(3)} %`);
    assert.ok(worst <= 0.005, `local tempo off by ${(100 * worst).toFixed(3)} %`);
    assert.ok(worstSong <= 0.002, `songBpm off by ${(100 * worstSong).toFixed(3)} %`);
  });

  test('a tempo step (120 → 90 BPM) and a dropped beat are not smeared over the window', () => {
    const times = [];
    for (let k = 0, t = 0.5; k < 200; k++) { times.push(t); t += k < 100 ? 0.5 : 60 / 90; }
    const { grid } = quantisedGrid(times, times[199] + 2);
    for (let j = 0; j < 200; j++) {
      const truth = j < 100 ? 120 : 90; // beat 100 starts the 90 BPM part
      assert.ok(relErr(60 / grid.beatLenAt(grid.beatTime(j)), truth) <= 0.005, `beat ${j}: ${60 / grid.beatLenAt(grid.beatTime(j))} BPM`);
    }
    const dropped = steady(180, 300, 0.3).filter((_, k) => k !== 150);
    const d = quantisedGrid(dropped, 102);
    for (let j = 0; j < dropped.length; j++) assert.ok(relErr(d.g.tempo.localBpm[j], 180) <= 0.005, `beat ${j}: ${d.g.tempo.localBpm[j]}`);
    assert.ok(relErr(d.g.tempo.songBpm, 180) <= 0.002, `songBpm ${d.g.tempo.songBpm}`);
  });

  test('beats without confidence (a break, a ring-out) take the tempo of the confident beats around them', () => {
    // 180 BPM; through beats 100–130 the DBN guessed with no evidence (confidence 0.05): 2 % fast for 15
    // beats, then 2 % slow back onto the grid.
    const beats = steady(180, 300, 0.3).map((t, k) => {
      const d = k <= 100 || k >= 130 ? 0 : k <= 115 ? -(0.02 / 3) * (k - 100) : -(0.02 / 3) * (130 - k);
      return quantise(t + d);
    });
    const conf = beats.map((_, k) => (k > 100 && k < 130 ? 0.05 : 0.98));
    const g = buildGrid({ beats, beatInBar: beats.map((_, j) => (j % 4) + 1), meter: 4, beatL: null, duration: 102 }, {});
    const a = { ...asAnalysis(g, 102), beatConf: conf };
    const withConf = new Grid(a);
    const noConf = new Grid({ ...a, beatConf: undefined });
    for (const j of [104, 108, 111, 119, 122, 126]) {
      assert.ok(relErr(60 / withConf.beatLenAt(beats[j]), 180) <= 0.01, `beat ${j} with confidences: ${60 / withConf.beatLenAt(beats[j])}`);
    }
    assert.ok(relErr(60 / noConf.beatLenAt(beats[108]), 180) > 0.015, 'without confidences the guessed beats set the tempo');
    assert.deepEqual(Array.from({ length: 300 }, (_, j) => 60 / withConf.beatLenAt(beats[j])).filter((v) => relErr(v, 180) > 0.01), []);
  });
});

// =============================================================================================
describe('count-in and tap tempo on a 180 BPM grid', () => {
  test('a 1-bar 4/4 count-in is spaced 0.3333 s ± 1 ms and ends one beat before the start beat', () => {
    const { grid } = quantisedGrid(steady(180, 360, 0.3), 122);
    for (const x0Beat of [0, 33, 34, 35, 101, 202, 300]) {
      const planner = new Planner({ grid, timeMap: new TimeMap(), latencyS: 0.15 });
      const x0 = grid.beatTime(x0Beat);
      const res = planner.play({ now: 0, x0, countInBars: 1 });
      assert.equal(res.clicks.length, 4);
      for (let k = 1; k < 4; k++) {
        const gap = res.clicks[k].t - res.clicks[k - 1].t;
        assert.ok(Math.abs(gap - 1 / 3) <= 0.001, `start at beat ${x0Beat}: click gap ${gap}`);
      }
      const last = res.runStart.tStart - res.clicks[3].t;
      assert.ok(Math.abs(last - 1 / 3) <= 0.001, `last click ${last} s before the start`);
      assert.ok(Math.abs(res.runStart.tStart - res.clicks[0].t - 4 / 3) <= 0.004, 'the bar of clicks lasts 4 beats');
    }
  });

  test('tapping exactly 180 BPM sets 100 % ± 0.3 % everywhere on the grid (also at 80 %: 144 BPM)', () => {
    const { grid } = quantisedGrid(steady(180, 360, 0.3), 122);
    const taps = Array.from({ length: 8 }, (_, k) => 1000 + (k * 1000) / 3);
    const taps144 = Array.from({ length: 8 }, (_, k) => 1000 + (k * 60000) / 144);
    for (let j = 0; j < grid.nBeats; j += 7) {
      // SongSession.localBpm(): 60 / grid.beatLenAt(position).
      const localBpm = 60 / grid.beatLenAt(grid.beatTime(j) + 0.05);
      const pct = tapTempoPct(taps, localBpm, 90);
      assert.ok(pct !== null && Math.abs(pct - 100) <= 0.3, `beat ${j}: tapped 180 BPM → ${pct} % (local ${localBpm})`);
      assert.equal(tapTempoPct(taps144, localBpm, 100), 80, `beat ${j}: 144 BPM → 80 %`);
    }
  });
});

// =============================================================================================
describe('songs analysed before the fix (load-time migration)', () => {
  /** A minimal in-memory OPFS with the functions SongStore uses. */
  function memoryOpfs() {
    /** @type {Map<string, string>} */
    const files = new Map();
    const key = (/** @type {string[]} */ p) => p.join('/');
    return {
      files,
      async readJson(p) { const v = files.get(key(p)); return v === undefined ? null : JSON.parse(v); },
      async writeJson(p, obj) { files.set(key(p), JSON.stringify(obj)); },
      async exists(p) { const k = key(p); return files.has(k) || [...files.keys()].some((f) => f.startsWith(`${k}/`)); },
      async list(p) {
        const k = `${key(p)}/`;
        const names = new Map();
        for (const f of files.keys()) {
          if (!f.startsWith(k)) continue;
          const rest = f.slice(k.length).split('/');
          names.set(rest[0], rest.length > 1 ? 'directory' : 'file');
        }
        return [...names].map(([name, kind]) => ({ name, kind }));
      },
      async dirSize() { return 0; },
      async remove(p) { const k = key(p); for (const f of [...files.keys()]) if (f === k || f.startsWith(`${k}/`)) files.delete(f); return true; },
      async usage() { return { usage: 0, quota: 0 }; },
    };
  }

  /** A song whose stored analysis.json carries the round-3 tempo values. */
  async function storeWith(analysis, songId, modelId = null) {
    const opfs = memoryOpfs();
    const songs = new SongStore({ opfs: /** @type {any} */ (opfs) });
    await songs.create({
      songId, fileName: 'song.wav', fileSize: 10, fileType: 'audio/wav', frames: Math.round(analysis.durationS * 44100),
      source: { sampleRate: 44100, channels: 2 }, analysis: { status: 'done', stageB: 'done' },
      ...(modelId ? { separation: { status: 'done', modelId, modelSha256: MODELS[modelId].sha256, backend: 'webgpu',
        stems: ['drums', 'bass', 'other', 'vocals', 'guitar', 'piano'].map((name) => ({ name, file: `stems/${modelId}/${name}.s16` })),
        segmentsDone: 1, segments: 1, seconds: 1, rtf: 0.1 } } : {}),
    });
    await opfs.writeJson(songs.paths(songId).analysis, analysis);
    return songs;
  }

  test('a stored analysis with median tempo values (176.47 for 180 BPM) loads with the corrected tempo; the library row too', async () => {
    const songId = 'ab'.repeat(32);
    const { analysis } = quantisedGrid(steady(180, 360, 0.3), 122);
    const old = { ...analysis, songId, tempo: round3Tempo(analysis.beats) };
    assert.equal(old.tempo.songBpm, 176.4706, 'the simulated round-3 value');
    assert.deepEqual(validateAnalysis(old), []);
    const songs = await storeWith(old, songId);
    const a = await songs.loadAnalysis(songId);
    assert.ok(a, 'the stored analysis is still usable (no re-analysis)');
    assert.ok(relErr(a.tempo.songBpm, 180) <= 0.002, `loaded songBpm ${a.tempo.songBpm}`);
    assert.ok(a.tempo.localBpm.every((v) => relErr(v, 180) <= 0.005), 'loaded localBpm');
    assert.deepEqual(validateAnalysis(a), []);
    const row = (await songs.list()).find((r) => r.songId === songId);
    assert.ok(row && relErr(row.bpm, 180) <= 0.002, `library row ${row?.bpm}`);
    // A Grid built from the loaded analysis (as SongSession.open does) has corrected beat lengths.
    assert.ok(relErr(new Grid(a).beatLenAt(50), 1 / 3) <= 0.005);
    // Idempotent for a current analysis: what buildGrid stored is what a load derives.
    const cur = await storeWith({ ...analysis, songId }, songId);
    assert.deepEqual((await cur.loadAnalysis(songId)).tempo, analysis.tempo);
  });

  // The real song's import with the tempo a round-3 import stored: the median of intervals of beats on the
  // 20 ms frame grid (the stored beats are kept: the load-time migration derives the tempo from them).
  const realImport = songImport('full', ['analysis.json']);
  test('a real song imported before the fix shows the corrected tempo after reload', { skip: realImport ? false : importSkipReason('full', ['analysis.json']) }, async () => {
    const { song, dir } = /** @type {NonNullable<typeof realImport>} */ (realImport);
    const bpm = truthBpm(song.truth);
    const current = JSON.parse(readFileSync(path.join(dir, 'analysis.json'), 'utf8'));
    const stored = { ...current, tempo: round3Tempo(current.beats.map(quantise)) };
    assert.deepEqual(validateAnalysis(stored), []);
    assert.ok(relErr(stored.tempo.songBpm, bpm) > 0.005, `the simulated round-3 tempo ${stored.tempo.songBpm} is off the click's ${bpm.toFixed(3)}`);
    const songs = await storeWith(stored, stored.songId, stored.inputs.stemsModelId ?? 'htdemucs6s');
    const a = await songs.loadAnalysis(stored.songId);
    assert.ok(a, 'usable');
    const row = (await songs.list()).find((r) => r.songId === stored.songId);
    console.debug(`real song: stored songBpm ${stored.tempo.songBpm}, loaded ${a.tempo.songBpm}, library row ${row?.bpm}, click ${bpm.toFixed(3)}`);
    assert.ok(relErr(a.tempo.songBpm, bpm) <= 0.002 && relErr(row.bpm, bpm) <= 0.002);
  });
});

// =============================================================================================
describe('synthetic test songs: stage-A grid from the Beat This! logits against the truth tempo', () => {
  const SONGS = process.env.SESSION_TESTSONGS;
  for (const song of ['basic', 'drift', 'waltz']) {
    test(`${song}: songBpm and every localBpm within 0.5 % of truth.json's tempo curve`, { skip: SONGS ? false : 'SESSION_TESTSONGS is not set' }, () => {
      const truth = JSON.parse(readFileSync(path.join(/** @type {string} */ (SONGS), song, 'truth.json'), 'utf8'));
      const b = readFileSync(new URL(`dbn-logits-${song}.f32`, FIX));
      const { beatL, downL } = stageA.deinterleaveLogits(new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)));
      const duration = beatL.length / FPS;
      const { grid } = stageA.beatGridFromLogits({ beatL, downL, duration, user: null });
      const tb = truth.beats;
      const truthSong = 60 / median(tb.slice(1).map((t, i) => t - tb[i]));
      // Local truth at an estimated beat: the tempo curve at the nearest truth beat (beats inside the music).
      let worst = 0;
      let n = 0;
      for (let j = 0; j < grid.beats.length; j++) {
        const t = grid.beats[j];
        if (t < tb[0] - 0.1 || t > tb.at(-1) + 0.1) continue;
        let k = 0;
        while (k + 1 < tb.length && Math.abs(tb[k + 1] - t) < Math.abs(tb[k] - t)) k++;
        worst = Math.max(worst, relErr(grid.tempo.localBpm[j], truth.tempoCurve.bpm[k]));
        n++;
      }
      console.debug(`${song}: songBpm ${grid.tempo.songBpm} (truth ${truthSong.toFixed(4)}), worst localBpm error ${(100 * worst).toFixed(3)} % over ${n} beats`);
      assert.ok(relErr(grid.tempo.songBpm, truthSong) <= 0.005, `songBpm ${grid.tempo.songBpm} vs ${truthSong}`);
      assert.ok(worst <= 0.005, `localBpm off by ${(100 * worst).toFixed(3)} %`);
    });
  }
});

// =============================================================================================
describe('real song with a click track (SESSION_REALSONGS)', () => {
  const NEED = ['analysis.json', 'beat-logits.f32'];
  const imp = songImport('full', NEED);
  const skip = imp ? false : importSkipReason('full', NEED);

  test('click track: the grid recomputed from analysis.json and from beat-logits.f32; refinement lowers |beat − click|', { skip }, () => {
    const { song, dir } = /** @type {NonNullable<typeof imp>} */ (imp);
    const stored = JSON.parse(readFileSync(path.join(dir, 'analysis.json'), 'utf8'));
    const clicks = song.truth.beats;
    const lb = readFileSync(path.join(dir, 'beat-logits.f32'));
    const { beatL, downL } = stageA.deinterleaveLogits(new Float32Array(lb.buffer.slice(lb.byteOffset, lb.byteOffset + lb.byteLength)));
    const BPM = 60 / median(clicks.slice(1).map((t, i) => t - clicks[i]));
    assert.ok(relErr(BPM, truthBpm(song.truth)) < 1e-4, `click tempo ${BPM}`);

    // The logits file is the one this analysis came from: the DBN reproduces the stored beats of a round-3
    // import (frame grid), and the DBN plus the sub-frame refinement those of an import by the current code.
    const dbn = dbnDownbeats(beatL, downL);
    const onFrames = stored.beats.every((/** @type {number} */ t) => Math.abs(t * FPS - Math.round(t * FPS)) < 1e-6);
    const expected = onFrames ? dbn.beats : stageA.beatGridFromLogits({ beatL, downL, duration: stored.durationS, user: null }).grid.beats;
    assert.equal(expected.length, stored.beats.length);
    assert.ok(Array.from(expected).every((t, j) => Math.abs(t - stored.beats[j]) < 1e-6), `${onFrames ? 'DBN' : 'refined DBN'} beats = stored beats`);

    const inSpan = (/** @type {number} */ t) => t >= clicks[0] && t <= clicks.at(-1);
    /** @param {ArrayLike<number>} beats @param {{ songBpm: number, localBpm: number[] }} tempo */
    const score = (beats, tempo) => {
      const within = tempo.localBpm.filter((v) => relErr(v, BPM) <= 0.01).length / tempo.localBpm.length;
      const spanIdx = Array.from(beats, (t, j) => j).filter((j) => inSpan(beats[j]));
      const withinSpan = spanIdx.filter((j) => relErr(tempo.localBpm[j], BPM) <= 0.01).length / spanIdx.length;
      const offs = Array.from(beats).filter(inSpan).map((t) => {
        let k = 0;
        while (k + 1 < clicks.length && Math.abs(clicks[k + 1] - t) <= Math.abs(clicks[k] - t)) k++;
        return Math.abs(t - clicks[k]);
      });
      const lo = clicks[0] + 1;
      const hi = clicks.at(-1);
      return {
        songBpm: tempo.songBpm, within, withinSpan,
        F: beatFMeasure(beats, clicks), // whole song: beats after the click ends count as false positives
        Fspan: beatFMeasure(Array.from(beats).filter((t) => t >= lo && t <= hi), clicks.filter((t) => t >= lo && t <= hi)),
        medAbsMs: 1000 * median(offs),
      };
    };
    const fmt = (/** @type {any} */ s) => `songBpm ${s.songBpm}, localBpm within 1 %: ${(100 * s.within).toFixed(2)} % (click span ${(100 * s.withinSpan).toFixed(2)} %), F ${s.F.toFixed(4)} (click span ${s.Fspan.toFixed(4)}), median |beat − click| ${s.medAbsMs.toFixed(2)} ms`;
    const check = (/** @type {string} */ name, /** @type {any} */ s) => {
      assert.ok(relErr(s.songBpm, BPM) <= 0.002, `${name}: songBpm ${s.songBpm}`);
      assert.ok(s.within >= 0.99, `${name}: ${(100 * s.within).toFixed(2)} % of localBpm within 1 %`);
      assert.ok(s.F >= 0.98 && s.Fspan >= 0.98, `${name}: F ${s.F} / ${s.Fspan}`);
    };
    // (1) The stored analysis' own beats: the grid a reload of the old import derives.
    const fromJson = score(stored.beats, gridBuild.buildGrid({ beats: stored.beats, beatInBar: stored.beatInBar, meter: stored.meter, beatL, duration: stored.durationS }, {}).tempo);
    console.debug(`stored analysis.json (round 3: songBpm ${stored.tempo.songBpm}): ${fmt(fromJson)}`);
    check('analysis.json', fromJson);
    // (2) The whole stage-A grid from the logits (DBN, sub-frame refinement, grid), as a new import builds
    // it, against the same grid on the unrefined frame-grid beats.
    const { grid } = stageA.beatGridFromLogits({ beatL, downL, duration: stored.durationS, user: null });
    const refined = score(grid.beats, grid.tempo);
    const unrefined = score(dbn.beats, gridBuild.buildGrid({ beats: dbn.beats, beatInBar: dbn.beatInBar, meter: dbn.meter, beatL, duration: stored.durationS }, {}).tempo);
    console.debug(`stage A, unrefined beats: ${fmt(unrefined)}`);
    console.debug(`stage A, refined beats:   ${fmt(refined)}`);
    check('refined', refined);
    check('unrefined', unrefined);
    assert.ok(refined.medAbsMs < unrefined.medAbsMs, `refinement: ${refined.medAbsMs} ms vs ${unrefined.medAbsMs} ms`);
    assert.ok(refined.F >= unrefined.F && refined.Fspan >= unrefined.Fspan, 'refinement does not lower the F-measure');
  });
});
