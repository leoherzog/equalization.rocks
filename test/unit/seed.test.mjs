// The seeded songs of the browser tests (test/browser/seed.js) against the rules for real ones.
//   node --test test/unit/seed.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeSeed } from '../browser/seed.js';
import { validateManifest } from '../../js/contracts/schema.js';
import { decodeRef } from '../../js/follow/reference.js';
import { s16Bytes } from '../../js/storage/pcm-file.js';
import { SongStore, analysisProblems, mixReady, songPaths } from '../../js/storage/song-store.js';

/** The manifest that `songs.create()` makes of the seed. */
async function manifestOf(seed) {
  const store = new SongStore({ opfs: /** @type {any} */ ({ exists: async () => false, writeJson: async () => {} }) });
  return store.create(seed.init);
}
const sizeOf = (seed, path) => seed.files.find(([p]) => p.join('/') === path.join('/'))?.[1].size;

test('ready: a valid manifest and analysis, every stem, and the follower reference', async () => {
  const seed = await makeSeed();
  const m = await manifestOf(seed);
  assert.deepEqual(validateManifest(m), []);
  assert.deepEqual(analysisProblems(seed.analysis, m), []);
  assert.equal(m.title, 'Seed');
  assert.equal(m.durationS, 32);
  assert.equal(m.separation.status, 'done');
  assert.equal(m.analysis.stageB, 'done');
  const paths = songPaths(seed.songId);
  assert.equal(sizeOf(seed, paths.mix), s16Bytes(m.frames, 2));
  for (const s of m.separation.stems) assert.equal(sizeOf(seed, paths.file(s.file)), s16Bytes(m.frames, 2), s.name);
  assert.equal(m.followerRefs.length, 1);
  const [, ref] = seed.files.find(([p]) => p.join('/') === paths.file(m.followerRefs[0].file).join('/'));
  assert.ok(decodeRef(ref));
});

test('stage-a: a valid manifest and analysis without stems, chords or jump points', async () => {
  const seed = await makeSeed({ title: 'Bars only', state: 'stage-a' });
  const m = await manifestOf(seed);
  assert.deepEqual(validateManifest(m), []);
  assert.deepEqual(analysisProblems(seed.analysis, m), []);
  assert.equal(m.separation.status, 'none');
  assert.deepEqual([m.analysis.status, m.analysis.stageB, seed.analysis.stageB], ['stage-a', 'pending', 'pending']);
  assert.deepEqual([seed.analysis.chords, seed.analysis.key, seed.analysis.jump, seed.analysis.intensity], [null, null, null, null]);
  assert.deepEqual(seed.files.map(([p]) => p.at(-1)), ['mix.s16']);
});

test('mix-only: a valid manifest whose separation was skipped, and an analysis with chords that is ready to play', async () => {
  const seed = await makeSeed({ title: 'Full mix', state: 'mix-only' });
  const m = await manifestOf(seed);
  assert.deepEqual(validateManifest(m), []);
  assert.deepEqual(analysisProblems(seed.analysis, m), []);
  assert.deepEqual([m.separation.status, m.separation.modelId, m.separation.stems], ['skipped', null, []]);
  assert.deepEqual([m.analysis.status, m.analysis.stageB, seed.analysis.inputs.stemsModelId], ['stage-a', 'pending', 'mix']);
  assert.deepEqual(seed.files.map(([p]) => p.at(-1)), ['mix.s16']);
  assert.equal(mixReady(m, { analysis: seed.analysis, mixBytes: sizeOf(seed, songPaths(seed.songId).mix) }), true);
});

test('another length and title: still valid, with the right file size and an id of its own', async () => {
  const seed = await makeSeed({ title: 'Longer', seconds: 70 });
  const m = await manifestOf(seed);
  assert.deepEqual([...validateManifest(m), ...analysisProblems(seed.analysis, m)], []);
  assert.equal(m.durationS, 70);
  assert.equal(seed.analysis.bars.length, 35);
  assert.equal(sizeOf(seed, songPaths(seed.songId).mix), s16Bytes(m.frames, 2));
  assert.notEqual(seed.songId, (await makeSeed({ state: 'stage-a' })).songId);
  await assert.rejects(makeSeed({ seconds: 33 }), RangeError);
});
