// Integration round 4: songs analysed before the current ANALYSIS_REVISION are re-analysed on open
// (ARCHITECTURE.md §4.7): `an/regrid` from the cached Beat This! logits (grid, sub-frame beats, LinkSeg sections,
// then stage B and the follower reference), never separation. Run: node --test test/unit/reanalyse.test.mjs
//
// The browser side (the open song's automatic regrid, the stems untouched) is checked by the play spec's step
// "an analysis from before this revision is re-run on open".
//
// Instruments round (D27, D29): repairNeeds takes the player's stem, so opening a song with another part repairs
// that part's follower reference and rates; without a stem it is the check from before the round.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { ANALYSIS_REVISION, ANALYSIS_VERSION, FEATURE_VERSION, SAMPLE_RATE } from '../../js/contracts/constants.js';
import { validateAnalysis } from '../../js/contracts/schema.js';
import { MODELS } from '../../js/contracts/models.js';
import { analyseFromLogits } from '../../js/analysis/stage-a.js';
import { analysisOutdated, repairNeeds } from '../../js/play/session.js';

/** A separated song's manifest with a current follower reference and stage B done. */
function manifest(over = {}) {
  return /** @type {any} */ ({
    songId: 'ab'.repeat(32),
    separation: { status: 'done', modelId: 'htdemucs6s' },
    analysis: { status: 'done', version: ANALYSIS_VERSION, dir: `analysis/a${ANALYSIS_VERSION}`, stageB: 'done' },
    followerRefs: [{ sr: SAMPLE_RATE, featureVersion: FEATURE_VERSION, modelId: 'htdemucs6s', file: 'x.bin' }],
    ...over,
  });
}
/** An analysis by the app's own models; `revision` as given (undefined = written before fix round 4). */
function analysis(revision) {
  return /** @type {any} */ ({
    ...(revision === undefined ? {} : { revision }),
    sectionsSource: 'linkseg', stageB: 'done',
    inputs: { stemsModelId: 'htdemucs6s', models: { beatthis: MODELS.beatthis.sha256, linkseg: MODELS.linkseg.sha256, chordmini: MODELS.chordmini.sha256 } },
  });
}

describe('outdated analyses are re-analysed on open (§4.7, integration round 4)', () => {
  test('ANALYSIS_REVISION is 2 (fix round 4); an analysis without a revision is revision 1', () => {
    assert.equal(ANALYSIS_REVISION, 2);
    assert.equal(analysisOutdated(analysis(undefined)), true);
    assert.equal(analysisOutdated(analysis(1)), true);
    assert.equal(analysisOutdated(analysis(ANALYSIS_REVISION)), false);
    assert.equal(analysisOutdated(analysis(ANALYSIS_REVISION + 1)), false, 'a newer revision is never re-run by older code');
    assert.equal(analysisOutdated(null), false, 'no analysis (an import still running) is not an outdated one');
  });

  test('analyses built from a test song\'s truth are never re-run', () => {
    assert.equal(analysisOutdated({ ...analysis(undefined), sectionsSource: 'truth' }), false);
    assert.equal(analysisOutdated({ ...analysis(undefined), inputs: { stemsModelId: 'truth', models: { beatthis: 'truth', linkseg: 'truth', chordmini: 'truth' } } }), false);
  });

  test('repairNeeds: reanalyse only for a separated song with an outdated analysis', () => {
    assert.deepEqual(repairNeeds(manifest(), analysis(undefined)), { stageB: false, followerRef: false, reanalyse: true });
    assert.deepEqual(repairNeeds(manifest(), analysis(ANALYSIS_REVISION)), { stageB: false, followerRef: false, reanalyse: false });
    assert.equal(repairNeeds(manifest({ separation: { status: 'running', modelId: 'htdemucs6s' } }), analysis(undefined)).reanalyse, false, 'never while separation is unfinished');
    // The other repairs are unchanged: an outdated analysis that also lacks stage B and a current reference.
    const both = repairNeeds(manifest({ analysis: { status: 'stage-a', version: 1, dir: 'analysis/a1', stageB: 'pending' }, followerRefs: [] }), analysis(undefined));
    assert.deepEqual(both, { stageB: true, followerRef: true, reanalyse: true });
  });

  test('repairNeeds: reanalyse when the analysis lacks the song\'s stored grid edits', () => {
    const applied = { meter: null, tempoScale: 1, downbeatShift: 0 };
    const need = (user, over = {}) => repairNeeds(manifest({ user }), { ...analysis(ANALYSIS_REVISION), gridFlags: { user: applied }, ...over }).reanalyse;
    assert.equal(need({ ...applied, tempoPct: 90, lastX: 3 }), false);
    assert.equal(need({}), false, 'no stored edits');
    assert.equal(need({ ...applied, tempoScale: 2 }), true);
    assert.equal(need({ ...applied, meter: 3 }), true);
    assert.equal(need({ ...applied, downbeatShift: -1 }), true);
    assert.equal(need({ ...applied, tempoScale: 2 }, { sectionsSource: 'truth' }), false, 'a truth analysis is never re-run');
  });

  test('repairNeeds per stem (instruments round): the reference and the rates of the player\'s stem', () => {
    const legacyEntry = (modelId) => ({ sr: SAMPLE_RATE, featureVersion: FEATURE_VERSION, modelId, file: `analysis/a1/follower-44100-f${FEATURE_VERSION}-${modelId}.bin` });
    const stemEntry = (modelId, stem) => ({ ...legacyEntry(modelId), file: `analysis/a1/follower-44100-f${FEATURE_VERSION}-${modelId}-${stem}.bin`, stem });
    const sep = (modelId) => ({ separation: { status: 'done', modelId }, followerRefs: [legacyEntry(modelId)] });
    /** A current analysis whose stage B wrote the legacy pair; `parts` as given. */
    const withRates = (modelId, parts) => ({
      ...analysis(ANALYSIS_REVISION), inputs: { ...analysis(ANALYSIS_REVISION).inputs, stemsModelId: modelId },
      intensity: {
        stems: ['drums', 'bass'], barDb: [[-20, -20], [-22, -22]], drumOnsetsPerBeat: [],
        instrumentOnsetRate: [3, 4], instrumentActiveFrac: [1, 1], ...(parts ? { parts } : {}),
      },
    });
    const need = (m, a, stem) => repairNeeds(m, a, stem).followerRef;

    // The legacy entry (stem-less) serves the legacy stem: guitar on HTDemucs, other on SCNet (guitar and keys).
    const ht = manifest(sep('htdemucs6s'));
    const htA = withRates('htdemucs6s');
    assert.equal(need(ht, htA, 'guitar'), false, 'htdemucs6s guitar: the legacy entry');
    assert.equal(need(ht, htA, 'bass'), true, 'htdemucs6s bass: no bass entry');
    assert.equal(need(ht, htA, 'piano'), true, 'htdemucs6s keys (piano): no piano entry');
    const full = manifest(sep('htdemucs6s_full'));
    assert.equal(need(full, withRates('htdemucs6s_full'), 'guitar'), false);
    assert.equal(need(full, withRates('htdemucs6s_full'), 'vocals'), true);
    const sc = manifest(sep('scnet4'));
    const scA = withRates('scnet4');
    assert.equal(need(sc, scA, 'other'), false, 'scnet4 other (guitar and keys): the legacy entry');
    assert.equal(need(sc, scA, 'bass'), true, 'scnet4 bass');
    assert.equal(need(sc, scA, 'drums'), true, 'scnet4 drums');

    // A bass entry serves bass only once stage B's intensity table has the bass rates (they cannot be rebuilt from
    // the .bin); it never serves the legacy stem.
    const htBass = manifest({ ...sep('htdemucs6s'), followerRefs: [legacyEntry('htdemucs6s'), stemEntry('htdemucs6s', 'bass')] });
    assert.equal(need(htBass, htA, 'bass'), true, 'a bass entry without intensity.parts.bass');
    const bassRates = { bass: { onsetRate: [5, 6], activeFrac: [0.9, 1] } };
    assert.equal(need(htBass, withRates('htdemucs6s', bassRates), 'bass'), false, 'the entry and parts.bass');
    assert.equal(need(htBass, withRates('htdemucs6s', bassRates), 'vocals'), true, 'another stem still needs its own');
    assert.equal(need(htBass, withRates('htdemucs6s', bassRates), 'guitar'), false);
    // Only a bass entry (no legacy one): guitar needs its reference.
    assert.equal(need(manifest({ ...sep('htdemucs6s'), followerRefs: [stemEntry('htdemucs6s', 'bass')] }), withRates('htdemucs6s', bassRates), 'guitar'), true);
    // Rates are only asked for once stage B is done with an intensity table (otherwise stage B builds them).
    assert.equal(need(htBass, { ...htA, stageB: 'pending', intensity: null }, 'bass'), false);
    assert.equal(need(htBass, analysis(ANALYSIS_REVISION), 'bass'), false, 'stage B done, no intensity table');
    // parts of another stem do not count.
    assert.equal(need(htBass, withRates('htdemucs6s', { vocals: bassRates.bass }), 'bass'), true);

    // An entry of an older FEATURE_VERSION (or another sample rate) serves nothing.
    const old = manifest({ ...sep('htdemucs6s'), followerRefs: [{ ...legacyEntry('htdemucs6s'), featureVersion: 1 }, { ...stemEntry('htdemucs6s', 'bass'), featureVersion: 1 }] });
    assert.equal(need(old, withRates('htdemucs6s', bassRates), 'guitar'), true);
    assert.equal(need(old, withRates('htdemucs6s', bassRates), 'bass'), true);
    assert.equal(need(manifest({ ...sep('htdemucs6s'), followerRefs: [{ ...legacyEntry('htdemucs6s'), sr: 48000 }] }), htA, 'guitar'), true);

    // The call without a stem is the check from before the instruments round (the legacy stem), whatever the rates.
    for (const [m, a] of [[ht, htA], [htBass, htA], [old, htA], [sc, scA], [manifest(), analysis(undefined)], [manifest({ followerRefs: [] }), htA]]) {
      assert.deepEqual(repairNeeds(m, a), repairNeeds(m, a, m.separation.modelId === 'scnet4' ? 'other' : 'guitar'));
      const hasRef = m.followerRefs.some((r) => r.sr === SAMPLE_RATE && r.featureVersion === FEATURE_VERSION && r.modelId === m.separation.modelId);
      assert.equal(repairNeeds(m, a).followerRef, !hasRef);
    }
    assert.equal(repairNeeds(ht, htA, null).followerRef, false, 'null = the legacy stem');
    // Without a separation model only the model-only match applies (no stem to resolve), as before.
    const none = manifest({ separation: { status: 'running', modelId: null }, followerRefs: [] });
    assert.equal(repairNeeds(none, null).followerRef, true);
    assert.equal(repairNeeds(none, null, 'bass').followerRef, true);
    // The other two needs do not depend on the stem.
    assert.deepEqual(repairNeeds(ht, analysis(undefined), 'bass'), { stageB: false, followerRef: true, reanalyse: true });
  });

  test('stage A (and an/regrid, which shares analyseFromLogits) writes the current revision', async () => {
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
    assert.equal(a.revision, ANALYSIS_REVISION);
    assert.equal(analysisOutdated(a), false);
    assert.deepEqual(validateAnalysis(a), []);
  });
});
