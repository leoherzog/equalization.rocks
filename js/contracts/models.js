// Model registry (ARCHITECTURE.md §2.2). The data lives in models.json so that
// tools/fetch-models.py can read it; this module adds the id and URL/path helpers.
// Pure module: browser globals are read only inside modelUrl()/modelSource().

import data from './models.json' with { type: 'json' };
import { LS } from './constants.js';

/** @typedef {import('./types.js').ModelId} ModelId */
/** @typedef {import('./types.js').ModelSpec} ModelSpec */

/**
 * Every registry entry, keyed by id, with `id` added to each spec. Deeply frozen.
 * @type {Readonly<Record<ModelId, Readonly<ModelSpec>>>}
 */
export const MODELS = Object.freeze(Object.fromEntries(
  Object.entries(data).map(([id, spec]) => [id, Object.freeze({ id, ...spec })]),
));

/** All model ids in registry order. @type {readonly ModelId[]} */
export const MODEL_IDS = Object.freeze(Object.keys(MODELS));

/** Ids of the separation models (`kind === 'separation'`). @type {readonly ModelId[]} */
export const SEPARATION_MODEL_IDS = Object.freeze(MODEL_IDS.filter((id) => MODELS[id].kind === 'separation'));

/**
 * @param {string} id
 * @returns {id is ModelId}
 */
export function isModelId(id) {
  return typeof id === 'string' && Object.hasOwn(MODELS, id);
}

/**
 * Look up a spec by id; throws for unknown ids.
 * @param {ModelId|string} id
 * @returns {Readonly<ModelSpec>}
 */
export function getModel(id) {
  if (!isModelId(id)) throw new TypeError(`unknown model id: ${String(id)}`);
  return MODELS[id];
}

/** @param {ModelSpec|ModelId} spec */
function resolve(spec) {
  return typeof spec === 'string' ? getModel(spec) : spec;
}

/**
 * Path of a model below `$S/models` and below `/_models/`: `${repo}@${rev}/${file}`, with the real
 * `/` in `repo` (the layout tools/fetch-models.py writes and tools/serve.py serves).
 * @param {ModelSpec|ModelId} spec
 * @returns {string}
 */
export function localModelPath(spec) {
  const s = resolve(spec);
  return `${s.repo}@${s.rev}/${s.file}`;
}

/**
 * OPFS path of the cached model bytes below STORAGE_ROOT (§4.2): `['models', '<repo with / → ~>@<rev>', file]`.
 * The JSON record lives next to it as `<file>.json`.
 * @param {ModelSpec|ModelId} spec
 * @returns {string[]}
 */
export function modelOpfsPath(spec) {
  const s = resolve(spec);
  return ['models', `${s.repo.replaceAll('/', '~')}@${s.rev}`, s.file];
}

/**
 * Download URL of a model.
 * - `'hf'`: `https://huggingface.co/${repo}/resolve/${rev}/${file}` (pinned commit)
 * - `'local'`: `${origin}/_models/${repo}@${rev}/${file}` (tools/serve.py --models-dir)
 * @param {ModelSpec|ModelId} spec
 * @param {'hf'|'local'} [source]
 * @param {string} [origin] defaults to `location.origin` of the calling window or worker
 * @returns {string}
 */
export function modelUrl(spec, source = 'hf', origin = globalThis.location?.origin) {
  const s = resolve(spec);
  if (source === 'hf') return `https://huggingface.co/${s.repo}/resolve/${s.rev}/${s.file}`;
  if (source === 'local') {
    if (!origin || origin === 'null') throw new Error('modelUrl(local): no origin available; pass one explicitly');
    return `${origin}/_models/${localModelPath(s)}`;
  }
  throw new TypeError(`unknown model source: ${String(source)}`);
}

/**
 * Where the main thread fetches models from: `'local'` when the page URL has `?models=local` or
 * `localStorage[LS.modelSource] === 'local'`, else `'hf'`. Workers receive the value as an argument.
 * @returns {'hf'|'local'}
 */
export function modelSource() {
  try {
    const search = globalThis.location?.search;
    if (search && new URLSearchParams(search).get('models') === 'local') return 'local';
  } catch { /* no location: fall through */ }
  try {
    if (globalThis.localStorage?.getItem(LS.modelSource) === 'local') return 'local';
  } catch { /* storage blocked or absent */ }
  return 'hf';
}
