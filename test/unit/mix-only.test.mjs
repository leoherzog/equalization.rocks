// A song that plays as one full mix, before its stems exist or without them (ARCHITECTURE.md §2.10, §5.1, §6.3).
//   node --test test/unit/mix-only.test.mjs   (the chords of the test songs: SESSION_MODELS and SESSION_TESTSONGS)
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { runStageB, mixJump } from '../../js/analysis/stage-b.js';
import { Grid } from '../../js/contracts/grid.js';
import { MODELS, localModelPath } from '../../js/contracts/models.js';
import { validateAnalysis } from '../../js/contracts/schema.js';
import { createFollowService } from '../../js/follow/follow-service.js';
import { NEEDS_STEMS, NO_BARS, bareAnalysis } from '../../js/play/bare-grid.js';
import { createSettings } from '../../js/state/settings.js';
import { createStore } from '../../js/state/store.js';
import { NO_ANALYSIS, analysisProblems, mixReady } from '../../js/storage/song-store.js';
import { mixOnlyText } from '../../js/ui/mixer-view.js';
import { ORT_BUILDS, importOrt } from '../../js/util/ort.js';
import { makeSeed } from '../browser/seed.js';

describe('mixReady', () => {
  const FRAMES = 44100;
  const chords = { inputs: { stemsModelId: 'mix' } };
  const manifest = (analysis, separation = { status: 'none', modelId: null }) => ({ songId: 'ab'.repeat(32), frames: FRAMES, analysis, separation });
  const files = (over = {}) => ({ analysis: null, mixBytes: FRAMES * 4, ...over });

  test('bars and chords, from the mix or from stems, and a whole mix', async () => {
    const { analysis, init } = await makeSeed({ state: 'mix-only' });
    const m = { ...manifest(init.analysis, init.separation), songId: analysis.songId };
    assert.equal(mixReady(m, files({ analysis })), true);
    assert.equal(mixReady(m, files({ analysis, mixBytes: FRAMES * 4 - 2 })), false, 'a mix that was cut off');
    assert.equal(mixReady(m, files({ analysis, mixBytes: null })), false, 'no mix');
    assert.equal(mixReady(m, files({ analysis: { ...analysis, chords: null } })), false, 'no chords yet');
    assert.equal(mixReady({ ...m, analysis: { status: 'running' } }, files({ analysis })), false, 'stage A runs again');
    assert.equal(mixReady({ ...m, separation: { status: 'running', modelId: 'htdemucs6s' } }, files({ analysis })), true, 'while it is separated');
    assert.equal(mixReady(m, files({ analysis: { ...analysis, version: 0 } })), false, 'an analysis of another version');
    const ready = await makeSeed();
    assert.equal(mixReady({ ...manifest(ready.init.analysis, ready.init.separation), songId: ready.songId }, files({ analysis: ready.analysis })), true);
  });

  test('without bars only after the second death in the analysis', () => {
    assert.equal(mixReady(manifest({ status: 'failed' }), files()), false);
    assert.equal(mixReady(manifest({ status: 'failed', error: 'no beats' }), files()), false);
    assert.equal(mixReady(manifest({ status: 'failed', error: NO_ANALYSIS }), files()), true);
    assert.equal(mixReady(manifest({ status: 'failed', error: NO_ANALYSIS }), files({ mixBytes: 0 })), false);
  });

  test('chords from the mix stay valid beside stems, whose own stage B is still to come', async () => {
    const { analysis } = await makeSeed({ state: 'mix-only' });
    const m = { ...manifest({}, { status: 'done', modelId: 'scnet4' }), songId: analysis.songId };
    assert.deepEqual(analysisProblems(analysis, m), []);
    assert.equal(analysisProblems({ ...analysis, inputs: { ...analysis.inputs, stemsModelId: 'htdemucs6s' } }, m).length, 1);
  });
});

describe('the bare grid', () => {
  test('equal parts of 16 s over the whole song, which a Grid takes and nothing shows as beats', () => {
    for (const durationS of [2, 16, 100.3, 247]) {
      const a = bareAnalysis('x', durationS);
      assert.deepEqual(validateAnalysis(a).filter((p) => !/^(gridFlags|sectionsSource|inputs|tempo)/.test(p)), [], `${durationS} s`);
      assert.deepEqual([a.sections[0].start, a.sections.at(-1).end, a.bars.at(-1).end], [0, durationS, durationS]);
      for (const [i, s] of a.sections.entries()) {
        assert.equal(s.name, `Part ${i + 1}`);
        if (i < a.sections.length - 1) assert.equal(s.end - s.start, 16);
      }
      assert.deepEqual([a.chords, a.key, a.jump, a.tempo], [null, null, null, undefined]);
      const grid = new Grid(a);
      assert.equal(grid.nBars, a.bars.length);
      assert.equal(grid.sectionAt(durationS - 0.01), a.sections.length - 1);
    }
  });
});

describe('the note in the Stems card', () => {
  const text = (o) => mixOnlyText({ waiting: false, skipped: true, canSplit: true, chords: true, ...o });

  test('promises stems only while an import works on them', () => {
    for (const skipped of [true, false]) assert.match(text({ waiting: true, skipped }), /^The stems are not ready yet\./);
    assert.match(text({ waiting: true, playStops: true }), /^The stems are made while the song is paused\./);
    assert.match(text({ waiting: true, playStops: true, stopped: true }), /^The stems wait while this song is open\./);
    assert.equal(text({ skipped: false }), 'The import of this song is not finished. “Resume” under Songs makes the stems.');
  });

  test('names the button that Songs has', () => {
    assert.match(text(), /“Separate anyway” under Songs splits it\.$/);
    assert.match(text({ canSplit: false }), /“Separate anyway” under Songs tries four stems\. A computer can make them too: /);
    for (const canSplit of [true, false]) assert.match(text({ canSplit, chords: false }), /“Try again” under Songs looks for its bars and chords\.$/);
  });
});

describe('Follow mode', () => {
  test('says why it is off, before it looks at the analysis', () => {
    const session = { songId: 's', loaded: true, engine: { song: {} }, analysis: { stageB: 'pending' }, instrument: 'guitar', mixOnly: true, noBars: false, addEventListener() {} };
    const ctx = { store: createStore(), settings: createSettings({ storage: null }), bus: new EventTarget(), announce() {}, services: { session } };
    const follow = createFollowService(/** @type {any} */ (ctx));
    const answer = () => {
      follow.refresh();
      const { available, code, reason } = follow.status;
      return [available, code, reason];
    };
    assert.deepEqual(answer(), [false, 'mix-only', NEEDS_STEMS]);
    Object.assign(session, { mixOnly: false, noBars: true });
    assert.deepEqual(answer(), [false, 'no-bars', NO_BARS]);
    session.noBars = false;
    assert.equal(answer()[1], 'no-analysis');
  });
});

describe('stage B on the mix', () => {
  test('mixJump: every q rises by the same factor, and what is then above 1 goes', () => {
    const jump = {
      version: 1, tau: 2, edges: [{ from: 4, to: 0, d: 1, q: 0.5 }, { from: 4, to: 8, d: 1.8, q: 0.9 }],
      vampQ: { 1: [null, 0.85], 2: [null, null], 4: [null, 1.7] }, againQ: [0.85, null], nextQ: [null, 1.7], outQ: [0, null],
    };
    assert.deepEqual(mixJump(jump), {
      version: 1, tau: 1.7, edges: [{ from: 4, to: 0, d: 1, q: 0.5882 }],
      vampQ: { 1: [null, 1], 2: [null, null], 4: [null, 2] }, againQ: [1, null], nextQ: [null, 2], outQ: [0, null],
    });
  });

  // The three test songs with the bars of their truth, so that only the chord model runs.
  const { SESSION_MODELS: models, SESSION_TESTSONGS: songs } = process.env;
  const file = (id) => path.join(models, localModelPath(MODELS[id]));
  const skip = models && songs && [ORT_BUILDS.wasm.localPath, localModelPath(MODELS.chordmini)].every((p) => fs.existsSync(path.join(models, p)))
    ? false : 'SESSION_MODELS or SESSION_TESTSONGS is not set';

  /** The channels of a 16-bit stereo WAV file. */
  function readWav(name) {
    const b = fs.readFileSync(name);
    let at = 12;
    while (b.toString('latin1', at, at + 4) !== 'data') at += 8 + b.readUInt32LE(at + 4);
    assert.equal(b.readUInt16LE(34), 16, `${name} has 16 bits`);
    const n = b.readUInt32LE(at + 4) / 4;
    return [0, 1].map((c) => Float32Array.from({ length: n }, (_, i) => b.readInt16LE(at + 8 + 4 * i + 2 * c) / 32768));
  }

  test('the test songs: at least 98 % of the chords, the key, and jump points', { skip }, async (t) => {
    const { fetch } = globalThis;
    globalThis.fetch = async () => new Response(fs.readFileSync(path.join(models, ORT_BUILDS.wasm.localPath)));
    try {
      const ort = await importOrt({ build: 'wasm' });
      ort.env.wasm.numThreads = 1;
      ort.env.logLevel = 'error';
      const session = await ort.InferenceSession.create(new Uint8Array(fs.readFileSync(file('chordmini'))), { executionProviders: ['wasm'], logSeverityLevel: 3 });
      for (const song of ['basic', 'drift', 'waltz']) {
        const truth = JSON.parse(fs.readFileSync(path.join(songs, song, 'truth-analysis.json'), 'utf8'));
        const mix = readWav(path.join(songs, song, 'mix.wav'));
        const read = [];
        const b = await runStageB({
          songId: truth.songId, modelId: 'mix', stem: null, stemPaths: { mix: ['mix.s16'] }, frames: mix[0].length, dir: ['a'], analysisA: truth, ort,
          getSession: async () => session, getModelBytes: async (id) => new Uint8Array(fs.readFileSync(file(id))),
          readStem: async (name) => { read.push(name); return mix; }, writeFile: async () => assert.fail('no follower reference'),
        });
        const same = b.chords.beatTriad.filter((c, i) => c?.root === truth.chords.beatTriad[i]?.root && c?.q === truth.chords.beatTriad[i]?.q).length;
        const share = same / b.chords.beatTriad.length;
        t.diagnostic(`${song}: ${(100 * share).toFixed(1)} % of the chords, ${b.jump.edges.length} jump points`);
        assert.ok(share >= 0.98, `${song}: ${share}`);
        assert.deepEqual([b.key.tonic, b.key.mode], [truth.key.tonic, truth.key.mode], song);
        assert.ok(b.jump.edges.length >= 10 && b.jump.edges.every((e) => e.q <= 1), `${song}: ${b.jump.edges.length} jump points`);
        assert.deepEqual([read, b.intensity, b.followerRef], [['mix'], null, null], song);
        const { chords, key, jump, intensity } = b;
        const analysis = { ...truth, chords, key, jump, intensity, stageB: 'pending', inputs: { ...truth.inputs, stemsModelId: 'mix' } };
        assert.deepEqual(validateAnalysis(analysis), [], song);
      }
    } finally {
      globalThis.fetch = fetch;
    }
  });
});
