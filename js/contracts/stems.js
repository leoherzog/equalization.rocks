// Stem names and per-model stem sets (ARCHITECTURE.md §2.2, [SEP §2], [ANA §1]).
// Pure module.

import { MODELS } from './models.js';

/** @typedef {import('./types.js').StemName} StemName */
/** @typedef {import('./types.js').ModelId} ModelId */

/** 6-stem model output order (HTDemucs-6s): guitar is output 4 [SEP §2]. @type {readonly StemName[]} */
export const STEMS_6 = Object.freeze(/** @type {StemName[]} */ (['drums', 'bass', 'other', 'vocals', 'guitar', 'piano']));

/** 4-stem model output order (SCNet). @type {readonly StemName[]} */
export const STEMS_4 = Object.freeze(/** @type {StemName[]} */ (['drums', 'bass', 'other', 'vocals']));

/** Every stem name (same as STEMS_6). @type {readonly StemName[]} */
export const STEM_NAMES = STEMS_6;

/** Display names. `piano` is shown as "Keys". @type {Readonly<Record<StemName, string>>} */
export const STEM_LABELS = Object.freeze({
  drums: 'Drums',
  bass: 'Bass',
  other: 'Other',
  vocals: 'Vocals',
  guitar: 'Guitar',
  piano: 'Keys',
});

/**
 * Instrument names accepted besides stem names, and the stem each stands for (instrument → stem; the reverse of
 * STEM_ALIASES in js/contracts/instruments.js).
 */
const INSTRUMENT_ALIASES = Object.freeze({ keys: 'piano' });

/**
 * @param {unknown} s
 * @returns {s is StemName}
 */
export function isStemName(s) {
  return typeof s === 'string' && STEMS_6.includes(/** @type {StemName} */ (s));
}

/**
 * Stems produced by a separation model, in model output order.
 * @param {ModelId} modelId
 * @returns {readonly StemName[]}
 */
export function stemsForModel(modelId) {
  const spec = typeof modelId === 'string' && Object.hasOwn(MODELS, modelId) ? MODELS[modelId] : null;
  if (!spec || spec.kind !== 'separation') throw new TypeError(`not a separation model: ${String(modelId)}`);
  if (spec.stems === 6) return STEMS_6;
  if (spec.stems === 4) return STEMS_4;
  throw new TypeError(`unsupported stem count ${spec.stems} for ${modelId}`);
}

/**
 * The stem that holds the player's instrument: the instrument itself when the model separates it, otherwise
 * `'other'`. On 6-stem models keys → `'piano'`; on 4-stem models guitar and keys → `'other'` (guitar plus keys
 * and synths, §5.3); bass, vocals and drums are stems of every model. 'guitar' is the default instrument, and
 * `instrumentStem(modelId, 'guitar')` is the legacy follower-reference stem (js/contracts/instruments.js).
 * @param {ModelId} modelId
 * @param {string} [instrument] an instrument id (INSTRUMENTS in js/contracts/instruments.js) or a stem name
 * @returns {StemName}
 */
export function instrumentStem(modelId, instrument = 'guitar') {
  const stems = stemsForModel(modelId);
  const name = /** @type {StemName} */ (INSTRUMENT_ALIASES[instrument] ?? instrument);
  return stems.includes(name) ? name : 'other';
}

/**
 * Stems summed into `harm22k` for chords [ANA §1]: 6-stem bass, guitar, piano, other; 4-stem bass, other.
 * @param {ModelId} modelId
 * @returns {StemName[]}
 */
export function harmonicStems(modelId) {
  const stems = stemsForModel(modelId);
  return stems === STEMS_6 ? ['bass', 'guitar', 'piano', 'other'] : ['bass', 'other'];
}

/**
 * Every stem of the model except the instrument stem, in model output order (the band you play with).
 * @param {ModelId} modelId
 * @param {string} [instrument]
 * @returns {StemName[]}
 */
export function backingStems(modelId, instrument = 'guitar') {
  const inst = instrumentStem(modelId, instrument);
  return stemsForModel(modelId).filter((s) => s !== inst);
}
