// Follower profiles per instrument stem (instruments round, ARCHITECTURE.md D30): the few follower settings that
// differ between parts, as overrides of the default (today's guitar constants).
//
// - Profiles are keyed by the reference's stem, not by the instrument: keys (the `piano` stem) uses the default,
//   and SCNet's shared `other` reference fits guitar and keys alike.
// - The live side reads the profile only from the reference header (`meta.profile`, written by computeReference
//   for a named profile), through `profileOfRef`, as it already reads `meta.onsetScaleFloor`. Live and reference
//   therefore always agree, also while Settings change under a running song.
// - A change to the default path (the `id: 'default'` values or the code they select) changes every guitar
//   reference: it needs a FEATURE_VERSION bump.
// - A change to a named profile needs a bump only to rebuild the existing references of that stem: each header
//   carries the numbers it was built with.
//
// Measured on separated stems with drift takes (ARCHITECTURE.md §8.3 as built, D30):
// - bass: onset compression c_b = o_b^0.15 on F only (its own p95 history and floor; the onset picker stays
//   uncompressed) against the re-entry onsets of a stem the separation gates between notes, plus the coarse
//   "incumbent hole" guard (no relocation while the follower's own reference passage is mostly inactive);
// - drums: a 0.5 s gate hold on both sides (the gate otherwise closes between hits) plus dead reckoning (gated and
//   onset-free frames in TRACK/SETTLE advance at the anchor tempo);
// - vocals: a −30/−36 dB gate on both sides for soft syllables and phrase tails, with the live level floor raised
//   to −30 dB so the gate's absolute opening level stays at −60 dB.
// Applied to guitar's one-part take (within a click), the vocal gate and the drum hold cost 7–9 points on the
// excerpt (93.3 → 84.4 / 85.9 %). The bass profile would instead help it (93.3 → 96.7 % on the excerpt, 95.6 →
// 99.2 % on the full song), but adopting it changes every guitar reference: a FEATURE_VERSION 3 candidate
// (ARCHITECTURE.md §14.4 item 4). So the profiles stay per stem.
//
// Pure module: no window, document, navigator or Web Audio at import time.

import { GATE } from './gate.js';

/**
 * @typedef {object} FollowProfile
 * @property {string} id  the stem of a named profile, or 'default'
 * @property {number} onsetPow  F's onset compression exponent (1 = none), 0 < p ≤ 1
 * @property {number} coarseIncMinActive  coarse guard: no relocation while less than this share of the
 *   incumbent's reference passage is active (0 = off)
 * @property {number} gateOpenDb  gate opening level relative to the playing level (reference and live)
 * @property {number} gateCloseDb  gate closing level relative to the playing level (reference and live)
 * @property {number} gateHoldS  the gate closes only after this long below its closing level (reference and live)
 * @property {number} liveLpFloorDb  lower bound of the live gate's playing-level tracker
 * @property {number|null} deadReckonOnsetMax  dead reckoning: an open frame whose live onset sum is below this
 *   advances at the anchor tempo, as gated frames do (null = off)
 */

/** The default profile: today's follower (guitar, keys, other). */
export const FOLLOW_DEFAULTS = Object.freeze({
  id: 'default',
  onsetPow: 1,
  coarseIncMinActive: 0,
  gateOpenDb: GATE.openDb,
  gateCloseDb: GATE.closeDb,
  gateHoldS: 0,
  liveLpFloorDb: GATE.lpFloorDb,
  deadReckonOnsetMax: /** @type {number|null} */ (null),
});

/** Overrides of the default per reference stem. */
export const FOLLOW_PROFILES = Object.freeze({
  bass: { onsetPow: 0.15, coarseIncMinActive: 0.7 },
  drums: { gateHoldS: 0.5, deadReckonOnsetMax: 0.2 },
  vocals: { gateOpenDb: -30, gateCloseDb: -36, liveLpFloorDb: -30 },
});
for (const p of Object.values(FOLLOW_PROFILES)) Object.freeze(p);

/**
 * The resolved profile of a reference stem: the default with the stem's overrides (id = the stem), or the default.
 * @param {string|null|undefined} stem
 * @returns {Readonly<FollowProfile>}
 */
export function followProfile(stem) {
  const own = typeof stem === 'string' && Object.hasOwn(FOLLOW_PROFILES, stem) ? /** @type {Record<string, object>} */ (FOLLOW_PROFILES)[stem] : null;
  return Object.freeze({ ...FOLLOW_DEFAULTS, ...(own ?? {}), id: own ? /** @type {string} */ (stem) : 'default' });
}

/**
 * The profile a reference was built with (its header's `profile`; a header without one is the default, as every
 * reference written before the instruments round).
 * @param {any} meta  the decoded header (`ref.meta`)
 * @returns {Readonly<FollowProfile>}
 */
export function profileOfRef(meta) {
  return Object.freeze({ ...FOLLOW_DEFAULTS, ...(meta?.profile ?? {}) });
}
