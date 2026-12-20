// Replay a stored take through the current follower code (ARCHITECTURE.md §10.2, [GF §9.1]): `fol/replay` feeds
// the take's mic.f32/back.f32 at full speed into a fresh follower restored from follower-state.bin and applies
// every control.json entry (unpacked) at its logged frame, so a replay with the same code reproduces the take's
// follower.json exactly and two replays are always identical. The replayed updates are then scored with the
// take's own ground truth. The reference is the one the take ran against (`refStemOf`: the take's `refStem`, or
// the legacy stem for every take recorded before the instruments round).
//
// Browser only at run time (the follower worker, OPFS); importing it touches no browser global.

import { OP } from '../contracts/messages.js';
import { SAMPLE_RATE } from '../contracts/constants.js';
import { getWorker } from '../util/worker-pool.js';
import * as realOpfs from '../storage/opfs.js';
import { songPaths } from '../storage/song-store.js';
import { readTake, takeDir, scoreParts, encodeJson, unpackControl, refStemOf, TAKE_FILES } from './takes.js';

/** @typedef {import('../contracts/types.js').FollowerUpdate} FollowerUpdate */

/**
 * Compare two update streams in their stored form (take JSON), frame by frame.
 * @param {FollowerUpdate[]} a
 * @param {FollowerUpdate[]} b
 * @returns {{ identical: boolean, compared: number, firstDiff: {index: number, a: any, b: any}|null }}
 */
export function compareUpdates(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (encodeJson(a[i]) !== encodeJson(b[i])) return { identical: false, compared: n, firstDiff: { index: i, a: a[i], b: b[i] } };
  }
  if (a.length !== b.length) return { identical: false, compared: n, firstDiff: { index: n, a: a[n] ?? null, b: b[n] ?? null } };
  return { identical: true, compared: n, firstDiff: null };
}

/**
 * Replay a take with the current follower code and score it.
 * @param {string} takeId
 * @param {{ options?: object, client?: any, opfs?: typeof realOpfs, signal?: AbortSignal }} [o]
 *   options: extra `fol/replay` options (`chunk`, …); client: the follower worker (default: the page's)
 * @returns {Promise<{ updates: FollowerUpdate[], metrics: any, identical: boolean, compared: number,
 *                     firstDiff: object|null, relocations: number, ms: number }>}
 *   `identical`: the replay equals the stored follower.json (in its JSON form) frame for frame
 */
export async function replayTake(takeId, { options = {}, client, opfs = realOpfs, signal } = {}) {
  const parts = await readTake(takeId, opfs);
  const meta = parts.meta;
  if (!meta) throw new Error(`no take ${takeId}`);
  if (!meta.complete) throw new Error(`take ${takeId} is incomplete (it was not stopped)`);
  const w = client ?? getWorker('follower');
  const refPath = songPaths(meta.songId).followerRef(SAMPLE_RATE, meta.refModelId, refStemOf(meta));
  const t0 = performance.now();
  const res = await w.call(OP.FOL_REPLAY, {
    takeId,
    paths: { dir: takeDir(takeId), state: [...takeDir(takeId), TAKE_FILES.state] },
    control: unpackControl(parts.control ?? []),
    options: { firstFrame: meta.firstFrame, refPath, grid: meta.followerGrid, ...options },
  }, signal ? { signal } : undefined);
  const ms = performance.now() - t0;
  const cmp = compareUpdates(res.updates, parts.follower ?? []);
  const { score } = await scoreParts(parts, { opfs, updates: res.updates, relocations: res.relocations });
  return { updates: res.updates, metrics: score, ...cmp, relocations: res.relocations, ms };
}
