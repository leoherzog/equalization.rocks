// repairNeeds: what a song needs when it is opened (ARCHITECTURE.md §2.10, §4.7): stage B, the follower reference and
// rates of the player's stem (D27, D29), or a regrid that applies stored grid edits from the cached Beat This! logits,
// never separation. Run: node --test test/unit/repair-needs.test.mjs
//
// The browser side (the open song's automatic regrid, the stems untouched) is checked by the play spec's step
// "stored grid edits that never reached the analysis are applied on open".

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { ANALYSIS_VERSION, FEATURE_VERSION, SAMPLE_RATE } from '../../js/contracts/constants.js';
import { validateAnalysis } from '../../js/contracts/schema.js';
import { MODELS } from '../../js/contracts/models.js';
import { analyseFromLogits } from '../../js/analysis/stage-a.js';
import { repairNeeds } from '../../js/play/session.js';

/** A follower-reference entry. */
const entry = (modelId, stem) => ({ sr: SAMPLE_RATE, featureVersion: FEATURE_VERSION, modelId, stem, file: 'x.bin' });
/** A separated song's manifest with a current guitar reference and stage B done. */
function manifest(over = {}) {
  return /** @type {any} */ ({
    songId: 'ab'.repeat(32),
    separation: { status: 'done', modelId: 'htdemucs6s' },
    analysis: { status: 'done', version: ANALYSIS_VERSION, dir: `analysis/a${ANALYSIS_VERSION}`, stageB: 'done' },
    followerRefs: [entry('htdemucs6s', 'guitar')],
    user: {},
    ...over,
  });
}
/** An analysis by the app's own models with no grid edits applied. */
function analysis(over = {}) {
  return /** @type {any} */ ({
    sectionsSource: 'linkseg', stageB: 'done', gridFlags: { user: { meter: null, tempoScale: 1, downbeatShift: 0 } },
    inputs: { stemsModelId: 'htdemucs6s', models: { beatthis: MODELS.beatthis.sha256, linkseg: MODELS.linkseg.sha256, chordmini: MODELS.chordmini.sha256 } },
    ...over,
  });
}

describe('what a song needs on open (§4.7)', () => {
  test('nothing for a finished song; stage B and the reference for an unfinished one', () => {
    assert.deepEqual(repairNeeds(manifest(), analysis(), 'guitar'), { stageB: false, followerRef: false, regrid: false });
    const unfinished = manifest({ analysis: { status: 'stage-a', version: 1, dir: 'analysis/a1', stageB: 'pending' }, followerRefs: [] });
    assert.deepEqual(repairNeeds(unfinished, analysis({ stageB: 'pending' }), 'guitar'), { stageB: true, followerRef: true, regrid: false });
  });

  test('stage B of the stems when the chords are those of the full mix', () => {
    const inputs = { ...analysis().inputs, stemsModelId: 'mix' };
    const pending = manifest({ analysis: { ...manifest().analysis, status: 'stage-a', stageB: 'pending' }, followerRefs: [] });
    assert.deepEqual(repairNeeds(pending, analysis({ stageB: 'pending', inputs }), 'guitar'), { stageB: true, followerRef: true, regrid: false });
    // Also where only the file says it.
    assert.equal(repairNeeds(manifest(), analysis({ inputs }), 'guitar').stageB, true);
  });

  test('a regrid when the analysis lacks the song\'s stored grid edits', () => {
    const applied = { meter: null, tempoScale: 1, downbeatShift: 0 };
    const need = (user, over = {}, man = {}) => repairNeeds(manifest({ user, ...man }), analysis(over), 'guitar').regrid;
    assert.equal(need({ ...applied, tempoPct: 90, lastX: 3 }), false);
    assert.equal(need({}), false, 'no stored edits');
    assert.equal(need({ ...applied, tempoScale: 2 }), true);
    assert.equal(need({ ...applied, meter: 3 }), true);
    assert.equal(need({ ...applied, downbeatShift: -1 }), true);
    assert.equal(need({ ...applied, tempoScale: 2 }, { sectionsSource: 'truth' }), false, 'a truth analysis is never re-run');
    assert.equal(need({ ...applied, tempoScale: 2 }, {}, { separation: { status: 'running', modelId: 'htdemucs6s' } }), false, 'never while separation is unfinished');
  });

  test('the reference and the rates of the player\'s stem', () => {
    const rates = { onsetRate: [3, 4], activeFrac: [1, 1] };
    const withRates = (...stems) => analysis({
      intensity: { stems: ['drums', 'bass'], barDb: [[-20, -20], [-22, -22]], drumOnsetsPerBeat: [], parts: Object.fromEntries(stems.map((s) => [s, rates])) },
    });
    const man = (modelId, ...refs) => manifest({ separation: { status: 'done', modelId }, followerRefs: refs });
    const need = (m, a, stem) => repairNeeds(m, a, stem).followerRef;

    for (const [modelId, stem] of [['htdemucs6s', 'guitar'], ['htdemucs6s_full', 'guitar'], ['scnet4', 'other']]) {
      const m = man(modelId, entry(modelId, stem));
      assert.equal(need(m, withRates(stem), stem), false, `${modelId} ${stem}`);
      for (const other of ['bass', 'vocals', 'drums']) assert.equal(need(m, withRates(stem), other), true, `${modelId} ${other}: no entry`);
    }

    // An entry serves its stem only once the intensity table has that stem's rates (they cannot be rebuilt from the
    // .bin).
    const both = man('htdemucs6s', entry('htdemucs6s', 'guitar'), entry('htdemucs6s', 'bass'));
    assert.equal(need(both, withRates('guitar'), 'bass'), true, 'a bass entry without intensity.parts.bass');
    assert.equal(need(both, withRates('bass'), 'guitar'), true, 'a guitar entry without intensity.parts.guitar');
    for (const s of ['guitar', 'bass']) assert.equal(need(both, withRates('guitar', 'bass'), s), false, `${s}: the entry and its rates`);
    assert.equal(need(both, withRates('guitar', 'bass'), 'vocals'), true, 'another stem still needs its own');
    // Rates are only asked for once stage B is done with an intensity table (otherwise stage B builds them).
    assert.equal(need(both, analysis({ stageB: 'pending', intensity: null }), 'bass'), false);
    assert.equal(need(both, analysis(), 'bass'), false, 'stage B done, no intensity table');

    // An entry of another FEATURE_VERSION or sample rate serves nothing.
    for (const over of [{ featureVersion: 1 }, { sr: 48000 }]) {
      assert.equal(need(man('htdemucs6s', { ...entry('htdemucs6s', 'guitar'), ...over }), withRates('guitar'), 'guitar'), true, JSON.stringify(over));
    }
  });

  test('stage A (and an/regrid, which shares analyseFromLogits) writes a valid analysis with the grid edits it applied', async () => {
    // 30 s of a 120 BPM click in the logits (one beat every 25 frames, downbeats every 4), a silent mix, and a
    // LinkSeg session that is unavailable (Foote fallback): enough for a valid stage-A analysis.
    const T = 30 * 50;
    const beatL = new Float32Array(T).fill(-8);
    const downL = new Float32Array(T).fill(-8);
    for (let f = 10, k = 0; f < T; f += 25, k++) {
      beatL[f] = 6;
      if (k % 4 === 0) downL[f] = 6;
    }
    const { analysis: a } = await analyseFromLogits({
      ort: null, getSession: async () => { throw new Error('no LinkSeg here'); }, songId: 'cd'.repeat(32),
      mix22k: new Float32Array(30 * 22050), beatL, downL, duration: 30, user: null,
    });
    assert.deepEqual(a.gridFlags.user, { meter: null, tempoScale: 1, downbeatShift: 0 });
    assert.deepEqual(validateAnalysis(a), []);
  });
});
