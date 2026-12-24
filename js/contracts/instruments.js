// "Your instrument" and the song data keyed by its stem (ARCHITECTURE.md §2.2, §4.4, §4.5;
// D26, D27, D29, D31). Each instrument maps to a stem through instrumentStem(); follower references,
// per-bar part rates and part presence are keyed by that stem, and every caller names it.
// Pure module.

import { FEATURE_VERSION, SAMPLE_RATE } from './constants.js';
import { isStemName, stemsForModel } from './stems.js';

/** @typedef {import('./types.js').Instrument} Instrument */
/** @typedef {import('./types.js').StemName} StemName */
/** @typedef {import('./types.js').SeparationModelId} SeparationModelId */
/** @typedef {import('./types.js').FollowerRef} FollowerRef */
/** @typedef {import('./types.js').Intensity} Intensity */
/** @typedef {import('./types.js').PartRates} PartRates */
/** @typedef {import('./types.js').Analysis} Analysis */
/** @typedef {import('./types.js').SongManifest} SongManifest */

/** Every instrument, in Settings order. @type {readonly Instrument[]} */
export const INSTRUMENTS = Object.freeze(/** @type {Instrument[]} */ (['guitar', 'bass', 'keys', 'vocals', 'drums']));

/** Display names. @type {Readonly<Record<Instrument, string>>} */
export const INSTRUMENT_LABELS = Object.freeze({ guitar: 'Guitar', bass: 'Bass', keys: 'Keys', vocals: 'Vocals', drums: 'Drums' });

/** The noun before "part" in UI text ("your vocal part"). @type {Readonly<Record<Instrument, string>>} */
export const PART_NOUNS = Object.freeze({ guitar: 'guitar', bass: 'bass', keys: 'keys', vocals: 'vocal', drums: 'drum' });

/** Instruments played into a microphone, so the speakers bleed into the input (D33). @type {readonly Instrument[]} */
export const MIC_INSTRUMENTS = Object.freeze(/** @type {Instrument[]} */ (['vocals', 'drums']));

/**
 * Part presence rule (D31): a stem holds the part when it is within `withinDb` of the loudest stem in at least
 * `minShare` of the bars whose loudest stem reaches `silentDb`.
 */
export const PART_PRESENCE = Object.freeze({ withinDb: 30, minShare: 0.1, silentDb: -60 });

/**
 * A stored or submitted instrument value when it is a member of INSTRUMENTS, otherwise undefined (so the
 * setting falls back to its default and `settings.set()` throws).
 * @param {unknown} v
 * @returns {Instrument|undefined}
 */
export function normalizeInstrument(v) {
  return INSTRUMENTS.includes(/** @type {Instrument} */ (v)) ? /** @type {Instrument} */ (v) : undefined;
}

/**
 * `stem`, checked against the model's stems. Throws RangeError when the model has no such stem (an absent stem,
 * or an instrument id such as 'keys') and TypeError when `modelId` is not a separation model.
 * @param {SeparationModelId} modelId
 * @param {StemName} stem
 * @returns {StemName}
 */
export function checkStem(modelId, stem) {
  if (!stemsForModel(modelId).includes(stem)) throw new RangeError(`model ${modelId} has no stem ${String(stem)}`);
  return stem;
}

/**
 * File name of a stem's follower reference in the analysis directory (§4.2):
 * `follower-<sr>-f<FEATURE_VERSION>-<modelId>-<stem>.bin`. Throws as checkStem does.
 * @param {number} sr
 * @param {SeparationModelId} modelId
 * @param {StemName} stem
 * @returns {string}
 */
export function followerRefFile(sr, modelId, stem) {
  return `follower-${sr}-f${FEATURE_VERSION}-${modelId}-${checkStem(modelId, stem)}.bin`;
}

/**
 * A manifest `followerRefs` entry. Throws as checkStem does.
 * @param {number} sr
 * @param {SeparationModelId} modelId
 * @param {StemName} stem
 * @param {string} file relative to the song directory
 * @returns {FollowerRef}
 */
export function followerRefEntry(sr, modelId, stem, file) {
  return { sr, featureVersion: FEATURE_VERSION, modelId, stem: checkStem(modelId, stem), file };
}

/** The key of a `followerRefs` entry. @param {any} a @param {any} b */
const sameRef = (a, b) => a?.sr === b.sr && a.featureVersion === b.featureVersion && a.modelId === b.modelId && a.stem === b.stem;

/**
 * The first `followerRefs` entry for (sr, featureVersion, modelId, stem), or null. Throws TypeError without a
 * stem name.
 * @param {readonly any[]|null|undefined} refs
 * @param {SeparationModelId|null|undefined} modelId
 * @param {StemName} stem
 * @param {{ sr?: number, featureVersion?: number }} [o] defaults: SAMPLE_RATE and FEATURE_VERSION
 * @returns {FollowerRef|null}
 */
export function findFollowerRef(refs, modelId, stem, { sr = SAMPLE_RATE, featureVersion = FEATURE_VERSION } = {}) {
  if (!isStemName(stem)) throw new TypeError(`findFollowerRef: not a stem: ${String(stem)}`);
  return (refs ?? []).find((r) => sameRef(r, { sr, featureVersion, modelId, stem })) ?? null;
}

/**
 * `followerRefs` with `ref` replacing any entry of the same (sr, featureVersion, modelId, stem): the other
 * entries in order, then `ref`. A null ref returns a copy of the list.
 * @param {readonly any[]|null|undefined} list
 * @param {FollowerRef|null|undefined} ref
 * @returns {any[]}
 */
export function mergeFollowerRefs(list, ref) {
  return ref ? [...(list ?? []).filter((r) => !sameRef(r, ref)), ref] : [...(list ?? [])];
}

/**
 * Per-bar rates of a stem's follower reference (`intensity.parts[stem]`), or null when the reference was not built.
 * @param {Intensity|null|undefined} intensity
 * @param {StemName} stem
 * @returns {PartRates|null}
 */
export function partRates(intensity, stem) {
  return intensity?.parts?.[stem] ?? null;
}

/**
 * The intensity table with one stem's rates in `parts[stem]`, keeping the other stems' parts. Null intensity → null.
 * @param {Intensity|null|undefined} intensity
 * @param {StemName} stem
 * @param {PartRates} rates
 * @returns {Intensity|null}
 */
export function mergePartRates(intensity, stem, { onsetRate, activeFrac }) {
  return intensity ? { ...intensity, parts: { ...intensity.parts, [stem]: { onsetRate, activeFrac } } } : null;
}

/**
 * Whether a stem holds a part (D31), from the per-bar stem levels: `share` is the fraction of non-silent bars
 * (loudest stem ≥ silentDb) where the stem is within `withinDb` of the loudest, rounded to 3 decimals, and
 * `present` is share ≥ minShare. Both are null when the intensity, its barDb or the stem's row is missing,
 * or when no bar is loud enough to count.
 * @param {Intensity|null|undefined} intensity
 * @param {StemName} stem
 * @param {Partial<typeof PART_PRESENCE>} [o]
 * @returns {{ present: boolean|null, share: number|null }}
 */
export function partPresence(intensity, stem, o = PART_PRESENCE) {
  const { withinDb, minShare, silentDb } = { ...PART_PRESENCE, ...o };
  const unknown = { present: null, share: null };
  const rows = intensity?.barDb;
  if (!Array.isArray(rows) || !Array.isArray(intensity?.stems)) return unknown;
  const k = intensity.stems.indexOf(stem);
  const row = k >= 0 ? rows[k] : null;
  if (!Array.isArray(row)) return unknown;
  let counted = 0;
  let within = 0;
  for (let b = 0; b < row.length; b++) {
    let loudest = -Infinity;
    for (const r of rows) {
      const v = Array.isArray(r) ? r[b] : undefined;
      if (typeof v === 'number' && v > loudest) loudest = v;
    }
    if (!(loudest >= silentDb)) continue;
    counted++;
    if (row[b] >= loudest - withinDb) within++;
  }
  if (!counted) return unknown;
  const share = Math.round((within / counted) * 1000) / 1000;
  return { present: share >= minShare, share };
}

/**
 * The part-missing rule (D31): true when partPresence says the part is absent from `stem`; unknown presence is not
 * missing. Every place that refuses or flags an absent part (Follow mode, bench takes, the repair announcement, the
 * mixer note, navRates) asks this rather than repeat the rule, so a per-song stem override (§14.4 item 2) changes
 * one function.
 * @param {Intensity|null|undefined} intensity
 * @param {StemName} stem
 * @returns {boolean}
 */
export function partMissing(intensity, stem) {
  return partPresence(intensity, stem).present === false;
}

/**
 * True when a stem's follower reference has to be (re)built (§4.7 repair): the manifest has no entry for it
 * at today's sample rate and FEATURE_VERSION, or stage B is done with an intensity table that lacks the
 * stem's per-bar rates (rates cannot be rebuilt from the `.bin`).
 * @param {SongManifest} manifest
 * @param {Analysis|null|undefined} analysis
 * @param {StemName} stem
 * @returns {boolean}
 */
export function followerRefMissing(manifest, analysis, stem) {
  if (!findFollowerRef(manifest.followerRefs, manifest.separation.modelId, stem)) return true;
  return analysis?.stageB === 'done' && Boolean(analysis.intensity) && partRates(analysis.intensity, stem) === null;
}

/**
 * The part rates nav uses (D29): the player's stem's, or null when they are missing or the part is absent from its
 * stem (nav then degrades as for a song without a reference).
 * @param {Intensity|null|undefined} intensity
 * @param {StemName|null|undefined} stem null = no player's stem
 * @returns {PartRates|null}
 */
export function navRates(intensity, stem) {
  return stem && !partMissing(intensity, stem) ? partRates(intensity, stem) : null;
}
