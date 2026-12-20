// "Your instrument" and the song data keyed by its stem (ARCHITECTURE.md §2.2, §4.4, §4.5; instruments
// round D26, D27, D29, D31). Each instrument maps to a stem through instrumentStem(); follower references,
// per-bar part rates and part presence are keyed by that stem. The legacy stem, instrumentStem(modelId,
// 'guitar') (guitar on 6-stem models, other on 4-stem), keeps today's reference file name, its stem-less
// manifest entry and the instrumentOnsetRate/instrumentActiveFrac pair, so guitar songs stay byte-identical.
// Pure module.

import { FEATURE_VERSION, SAMPLE_RATE } from './constants.js';
import { instrumentStem, stemsForModel } from './stems.js';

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

// Stem names accepted as an instrument value, and the instrument each stands for (stem → instrument; stems.js's
// INSTRUMENT_ALIASES is the reverse direction). 'piano' is the stem's name; Settings may have stored it from an
// early build, and it means keys.
const STEM_ALIASES = Object.freeze({ piano: 'keys' });

/**
 * The instrument id for a stored or submitted value: a member of INSTRUMENTS, 'piano' as 'keys', otherwise
 * undefined (so the setting falls back to its default and `settings.set()` throws).
 * @param {unknown} v
 * @returns {Instrument|undefined}
 */
export function normalizeInstrument(v) {
  if (typeof v !== 'string') return undefined;
  const id = Object.hasOwn(STEM_ALIASES, v) ? STEM_ALIASES[/** @type {'piano'} */ (v)] : v;
  return INSTRUMENTS.includes(/** @type {Instrument} */ (id)) ? /** @type {Instrument} */ (id) : undefined;
}

/**
 * The stem every follower reference was built from before this round: guitar on 6-stem models, other on
 * 4-stem models. It keeps the unsuffixed file name, the stem-less entry and the legacy rate pair.
 * @param {SeparationModelId} modelId
 * @returns {StemName}
 */
export function legacyRefStem(modelId) {
  return instrumentStem(modelId, 'guitar');
}

/**
 * The stem of a manifest `followerRefs` entry (absent `stem` = the legacy stem). An explicit `stem` is
 * returned as is; throws for a stem-less entry without a separation model.
 * @param {{ modelId: SeparationModelId, stem?: StemName }} entry
 * @returns {StemName}
 */
export function refStem(entry) {
  return entry.stem ?? legacyRefStem(entry.modelId);
}

/** refStem, or undefined when the entry is malformed. @param {any} entry @returns {StemName|undefined} */
function tryRefStem(entry) {
  try {
    return refStem(entry);
  } catch {
    return undefined;
  }
}

/**
 * The stem a follower-reference job or file is for: `stem`, or the legacy stem when it is undefined or null,
 * checked against the model's stems. Throws RangeError when the model has no such stem (an instrument id such
 * as 'keys' is not a stem) and TypeError when `modelId` is not a separation model. Stage B's job stem
 * (resolveStem) delegates to it, adding only a 'stage B:' prefix to the RangeError's message, so a job, its file
 * name and its manifest entry name the same stem.
 * @param {SeparationModelId} modelId
 * @param {StemName|null|undefined} stem
 * @returns {StemName}
 */
export function resolveRefStem(modelId, stem) {
  const stems = stemsForModel(modelId);
  const s = stem ?? legacyRefStem(modelId);
  if (!stems.includes(s)) throw new RangeError(`model ${modelId} has no stem ${String(stem)}`);
  return s;
}

/**
 * File name of a follower reference in the analysis directory (§4.2): `follower-<sr>-f<FEATURE_VERSION>-
 * <modelId>.bin` for the legacy stem, today's name, and `…-<modelId>-<stem>.bin` for any other stem.
 * Throws RangeError when the model has no such stem.
 * @param {number} sr
 * @param {SeparationModelId} modelId
 * @param {StemName|null} [stem] undefined or null = the legacy stem
 * @returns {string}
 */
export function followerRefFile(sr, modelId, stem) {
  const s = resolveRefStem(modelId, stem);
  const base = `follower-${sr}-f${FEATURE_VERSION}-${modelId}`;
  return s === legacyRefStem(modelId) ? `${base}.bin` : `${base}-${s}.bin`;
}

/**
 * A manifest `followerRefs` entry. The legacy stem's entry has no `stem` key, exactly as before this round
 * (test/browser/analysis-b.html pins its JSON); any other stem's entry ends with `stem`.
 * @param {number} sr
 * @param {SeparationModelId} modelId
 * @param {StemName|null|undefined} stem undefined or null = the legacy stem
 * @param {string} file relative to the song directory
 * @returns {FollowerRef}
 */
export function followerRefEntry(sr, modelId, stem, file) {
  const s = resolveRefStem(modelId, stem);
  /** @type {FollowerRef} */
  const entry = { sr, featureVersion: FEATURE_VERSION, modelId, file };
  if (s !== legacyRefStem(modelId)) entry.stem = s;
  return entry;
}

/**
 * The first `followerRefs` entry for (sr, featureVersion, modelId, stem), or null. A malformed entry never
 * matches, and an unknown model matches nothing.
 * @param {readonly any[]|null|undefined} refs
 * @param {SeparationModelId|null|undefined} modelId
 * @param {StemName|null} [stem] undefined or null = the legacy stem
 * @param {{ sr?: number, featureVersion?: number }} [o] defaults: SAMPLE_RATE and FEATURE_VERSION
 * @returns {FollowerRef|null}
 */
export function findFollowerRef(refs, modelId, stem, { sr = SAMPLE_RATE, featureVersion = FEATURE_VERSION } = {}) {
  if (!Array.isArray(refs)) return null;
  // The model is checked even when a stem is given: an entry of an unknown model must not match, or
  // followerRefMissing would go on to partRates, which throws for it.
  let legacy;
  try {
    legacy = legacyRefStem(/** @type {SeparationModelId} */ (modelId));
  } catch {
    return null;
  }
  const want = stem ?? legacy;
  for (const r of refs) {
    if (r === null || typeof r !== 'object') continue;
    if (r.sr === sr && r.featureVersion === featureVersion && r.modelId === modelId && tryRefStem(r) === want) return r;
  }
  return null;
}

/**
 * `followerRefs` with `ref` replacing any entry of the same (sr, featureVersion, modelId, stem): the other
 * entries in order, then `ref`. A ref whose stem cannot be resolved (stem-less, without a separation model)
 * replaces every entry of its (sr, featureVersion, modelId), as the model-only merge before this round did.
 * A null ref returns a copy of the list.
 * @param {readonly any[]|null|undefined} list
 * @param {FollowerRef|null|undefined} ref
 * @returns {any[]}
 */
export function mergeFollowerRefs(list, ref) {
  const all = Array.isArray(list) ? list : [];
  if (!ref) return [...all];
  const stem = tryRefStem(ref);
  /** @param {any} r */
  const same = (r) => r !== null && typeof r === 'object' && r.sr === ref.sr && r.featureVersion === ref.featureVersion &&
    r.modelId === ref.modelId && (stem === undefined || tryRefStem(r) === stem);
  return [...all.filter((r) => !same(r)), ref];
}

/**
 * Per-bar rates of a stem's follower reference: the legacy stem's live in the instrumentOnsetRate/
 * instrumentActiveFrac pair, any other stem's in `intensity.parts[stem]`. Null unless both arrays are there.
 * @param {Intensity|null|undefined} intensity
 * @param {StemName|null|undefined} stem undefined or null = the legacy stem
 * @param {SeparationModelId} modelId
 * @returns {PartRates|null}
 */
export function partRates(intensity, stem, modelId) {
  if (!intensity) return null;
  const legacy = legacyRefStem(modelId);
  const s = stem ?? legacy;
  const src = s === legacy
    ? { onsetRate: intensity.instrumentOnsetRate, activeFrac: intensity.instrumentActiveFrac }
    : (intensity.parts && Object.hasOwn(intensity.parts, s) ? intensity.parts[s] : null);
  return src && Array.isArray(src.onsetRate) && Array.isArray(src.activeFrac) ? { onsetRate: src.onsetRate, activeFrac: src.activeFrac } : null;
}

/**
 * The intensity table with one stem's rates merged in, keeping the other stems' parts (`an/follower-ref`).
 * For the legacy stem it writes the pair exactly as before this round (`{...intensity, instrumentOnsetRate,
 * instrumentActiveFrac}`, missing rates as null) and never a `parts` entry. For any other stem it writes
 * `parts[stem]` when both arrays are given, otherwise returns the intensity unchanged. Null intensity → null.
 * @param {Intensity|null|undefined} intensity
 * @param {StemName|null|undefined} stem undefined or null = the legacy stem
 * @param {SeparationModelId} modelId
 * @param {{ onsetRate?: number[]|null, activeFrac?: number[]|null }|null} [rates]
 * @returns {Intensity|null}
 */
export function mergePartRates(intensity, stem, modelId, rates) {
  if (!intensity) return null;
  const { onsetRate, activeFrac } = rates ?? {};
  const legacy = legacyRefStem(modelId);
  const s = stem ?? legacy;
  if (s === legacy) return { ...intensity, instrumentOnsetRate: onsetRate ?? null, instrumentActiveFrac: activeFrac ?? null };
  if (Array.isArray(onsetRate) && Array.isArray(activeFrac)) return { ...intensity, parts: { ...intensity.parts, [s]: { onsetRate, activeFrac } } };
  return intensity;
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
 * The part-missing rule (D31): true when `stem` is not the legacy stem and partPresence says the part is absent
 * from it. The legacy stem (guitar, and keys on 4-stem models) is exempt, unknown presence is not missing, and
 * an unknown model never is. Every place that refuses or flags an absent part (Follow mode, bench takes, the
 * repair announcement, the mixer note, analysisForPart) should ask this rather than repeat the rule, so a
 * per-song stem override (§14.4 item 2) changes one function.
 * @param {Intensity|null|undefined} intensity
 * @param {StemName|null|undefined} stem undefined or null = the legacy stem
 * @param {SeparationModelId|null|undefined} modelId
 * @returns {boolean}
 */
export function partMissing(intensity, stem, modelId) {
  let legacy;
  try {
    legacy = legacyRefStem(/** @type {SeparationModelId} */ (modelId));
  } catch {
    return false;
  }
  return (stem ?? legacy) !== legacy && partPresence(intensity, /** @type {StemName} */ (stem)).present === false;
}

/**
 * True when a stem's follower reference has to be (re)built (§4.7 repair): the manifest has no entry for it
 * at today's sample rate and FEATURE_VERSION, or stage B is done with an intensity table that lacks the
 * stem's per-bar rates (rates cannot be rebuilt from the `.bin`). For a song imported before this round and
 * its legacy stem this is exactly the old model-only check.
 * @param {SongManifest} manifest
 * @param {Analysis|null|undefined} analysis
 * @param {StemName|null|undefined} stem undefined or null = the legacy stem
 * @returns {boolean}
 */
export function followerRefMissing(manifest, analysis, stem) {
  const modelId = manifest?.separation?.modelId;
  if (!findFollowerRef(manifest?.followerRefs ?? [], modelId, stem)) return true;
  return analysis?.stageB === 'done' && Boolean(analysis.intensity) &&
    partRates(analysis.intensity, stem, /** @type {SeparationModelId} */ (modelId)) === null;
}

/**
 * The analysis as nav sees it for the player's part (D29): the same object for the legacy stem (or without
 * an intensity table); otherwise a shallow copy whose instrumentOnsetRate/instrumentActiveFrac pair holds the
 * part's rates, or null when they are missing or the part is absent from its stem (partMissing; nav then
 * degrades as for a song without a reference).
 * @param {Analysis|null|undefined} analysis
 * @param {StemName|null|undefined} stem undefined or null = the legacy stem
 * @param {SeparationModelId} modelId
 * @returns {Analysis|null|undefined}
 */
export function analysisForPart(analysis, stem, modelId) {
  if (!analysis?.intensity) return analysis;
  const legacy = legacyRefStem(modelId);
  const s = stem ?? legacy;
  if (s === legacy) return analysis;
  const rates = partRates(analysis.intensity, s, modelId);
  const use = rates && !partMissing(analysis.intensity, s, modelId) ? rates : null;
  return {
    ...analysis,
    intensity: { ...analysis.intensity, instrumentOnsetRate: use?.onsetRate ?? null, instrumentActiveFrac: use?.activeFrac ?? null },
  };
}
