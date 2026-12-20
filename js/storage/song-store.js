// SongStore: the song library in OPFS (ARCHITECTURE.md §2.5, §4.1, §4.2, §4.5, §4.7, §5.1).
//
// Main thread, and the ONLY writer of `songs/<songId>/manifest.json`. Other files of a song are
// written by their owners (mix.s16 by the importer, stems by the separation worker, analysis.json by
// the analysis worker); this module hands out their paths.
//
// - patch() deep-merges into the latest manifest; calls for one song run one after another, so two
//   patches issued in the same tick are both applied.
// - setBusy(songId, true) marks a song held by an import job; delete() and clearAll() then refuse
//   with {ok: false, reason: 'busy'} instead of removing files a worker still has open (§5.1).
// - install(ctx) registers ctx.services.songs and fills store.library once at start; afterwards the
//   importer (S7, the writer of store.library) refreshes it, for example with refreshLibrary().
//
// Events on the SongStore itself: 'change' {songId, kind: 'create'|'patch'|'delete', manifest|null}
// and 'busy' {songId, busy}.
// Pure module: OPFS is reached only inside methods (through the injectable `opfs` module).

import * as realOpfs from './opfs.js';
import { ANALYSIS_VERSION, MANIFEST_SCHEMA, SAMPLE_RATE } from '../contracts/constants.js';
import { MODELS, SEPARATION_MODEL_IDS } from '../contracts/models.js';
import { validateAnalysis, validateManifest } from '../contracts/schema.js';
import { tempoOf } from '../contracts/grid.js';
import { stemsForModel } from '../contracts/stems.js';
import { followerRefFile } from '../contracts/instruments.js';

/** @typedef {import('../contracts/types.js').SongManifest} SongManifest */
/** @typedef {import('../contracts/types.js').SongSummary} SongSummary */
/** @typedef {import('../contracts/types.js').Analysis} Analysis */
/** @typedef {import('../contracts/types.js').AppContext} AppContext */
/** @typedef {import('../contracts/types.js').StemName} StemName */
/** @typedef {import('../contracts/types.js').SeparationModelId} SeparationModelId */

/** Names of the events a SongStore dispatches (CustomEvent, on the store itself). */
export const SONG_STORE_EV = Object.freeze({ CHANGE: 'change', BUSY: 'busy' });

const HEX64 = /^[0-9a-f]{64}$/;
const SONGS = 'songs';
const TAKES = 'takes';

/** @param {unknown} v @returns {v is Record<string, any>} */
function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** @template T @param {T} v @returns {T} */
function clone(v) {
  return v !== null && typeof v === 'object' ? structuredClone(v) : v;
}

/**
 * Deep merge for manifests: plain objects merge key by key, everything else (arrays, null,
 * primitives) replaces. A key whose patch value is `undefined` is deleted (or, with
 * `{undefinedDeletes: false}`, skipped).
 * @param {any} base
 * @param {any} patch
 * @param {{ undefinedDeletes?: boolean }} [opts]
 * @returns {any}
 */
export function mergeDeep(base, patch, opts = {}) {
  if (!isPlainObject(patch)) return clone(patch);
  const undefinedDeletes = opts.undefinedDeletes ?? true;
  /** @type {Record<string, any>} */
  const out = isPlainObject(base) ? { ...base } : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) {
      if (undefinedDeletes) delete out[k];
    } else if (isPlainObject(v) && isPlainObject(out[k])) out[k] = mergeDeep(out[k], v, opts);
    else out[k] = clone(v);
  }
  return out;
}

/** @param {string} songId */
function checkSongId(songId) {
  if (typeof songId !== 'string' || !HEX64.test(songId)) {
    throw new TypeError(`songId must be a lowercase hex SHA-256, got ${JSON.stringify(songId)}`);
  }
}

/** @param {string} message @param {string} name @param {object} [props] */
function namedError(message, name, props = {}) {
  return Object.assign(new Error(message), { name }, props);
}

/**
 * Paths (segment arrays below STORAGE_ROOT, §4.2) of one song's files.
 * @param {string} songId lowercase hex SHA-256
 */
export function songPaths(songId) {
  checkSongId(songId);
  const dir = [SONGS, songId];
  const analysisDir = [...dir, 'analysis', `a${ANALYSIS_VERSION}`];
  /** @param {SeparationModelId} modelId */
  const checkModel = (modelId) => {
    if (!SEPARATION_MODEL_IDS.includes(modelId)) throw new TypeError(`not a separation model id: ${String(modelId)}`);
  };
  /** @param {SeparationModelId} modelId @param {StemName} stem */
  const stem = (modelId, stem) => {
    checkModel(modelId);
    if (!stemsForModel(modelId).includes(stem)) throw new TypeError(`model ${modelId} has no stem ${String(stem)}`);
    return [...dir, 'stems', modelId, `${stem}.s16`];
  };
  return {
    /** `songs/<songId>` */
    dir,
    /** `songs/<songId>/manifest.json` (written only by SongStore) */
    manifest: [...dir, 'manifest.json'],
    /** `songs/<songId>/mix.s16` */
    mix: [...dir, 'mix.s16'],
    /** `songs/<songId>/stems/<modelId>/<stem>.s16` */
    stem,
    /** Every stem file of a model, `{[stem]: path}` in model output order (for sep/separate and io/load-stems). */
    stems: (/** @type {SeparationModelId} */ modelId) => Object.fromEntries(stemsForModel(modelId).map((s) => [s, stem(modelId, s)])),
    /** `songs/<songId>/stems/<modelId>/progress.json` */
    progress: (/** @type {SeparationModelId} */ modelId) => {
      checkModel(modelId);
      return [...dir, 'stems', modelId, 'progress.json'];
    },
    /** `songs/<songId>/analysis/a<ANALYSIS_VERSION>` */
    analysisDir,
    /** `…/analysis.json` (written only by the analysis worker) */
    analysis: [...analysisDir, 'analysis.json'],
    /** `…/beat-logits.f32` */
    beatLogits: [...analysisDir, 'beat-logits.f32'],
    /**
     * `…/follower-<sr>-f<FEATURE_VERSION>-<modelId>.bin` (§4.2) for the legacy stem (stem omitted, or
     * instrumentStem(modelId, 'guitar')), `…-<modelId>-<stem>.bin` for any other stem (followerRefFile).
     */
    followerRef: (/** @type {number} */ sr = SAMPLE_RATE, /** @type {SeparationModelId} */ modelId, /** @type {StemName|undefined} */ stem) => {
      checkModel(modelId);
      return [...analysisDir, followerRefFile(sr, modelId, stem)];
    },
    /** A file named relative to the song directory (manifest `stems[].file`, `followerRefs[].file`, `mix.file`). */
    file: (/** @type {string} */ rel) => realOpfs.segments([...dir, ...String(rel).split('/')]),
    /** `takes` (the takes root, shared by every song) */
    takes: [TAKES],
    /** `takes/<takeId>` */
    take: (/** @type {string} */ takeId) => realOpfs.segments([TAKES, takeId]),
  };
}

/**
 * A fresh manifest with every §4.5 field (statuses `none`, stage B `pending`, empty user prefs).
 * @param {{ songId: string, fileName: string, fileSize: number, fileType?: string, frames: number,
 *           title?: string, durationS?: number, source?: { sampleRate: number, channels: number } }} init
 * @param {string} nowIso
 * @returns {SongManifest}
 */
export function defaultManifest(init, nowIso) {
  const fileName = String(init.fileName ?? '');
  const title = init.title ?? (fileName.replace(/\.[^./\\]*$/, '') || fileName);
  return {
    schema: MANIFEST_SCHEMA,
    songId: init.songId,
    title,
    fileName,
    fileSize: init.fileSize,
    fileType: init.fileType ?? '',
    createdAt: nowIso,
    updatedAt: nowIso,
    durationS: init.durationS ?? init.frames / SAMPLE_RATE,
    frames: init.frames,
    sampleRate: SAMPLE_RATE,
    source: init.source ?? { sampleRate: SAMPLE_RATE, channels: 2 },
    mix: { file: 'mix.s16' },
    separation: {
      status: 'none', modelId: null, modelSha256: null, backend: null, stems: [],
      segmentsDone: 0, segments: 0, seconds: null, rtf: null,
    },
    analysis: { status: 'none', version: ANALYSIS_VERSION, dir: `analysis/a${ANALYSIS_VERSION}`, stageB: 'pending' },
    followerRefs: [],
    user: { meter: null, tempoScale: 1, downbeatShift: 0, tempoPct: 100, mix: null, lastX: 0, countIn: null },
  };
}

/**
 * Cache-validity problems of an analysis for a song (§4.5, §4.7); empty = usable. Checks the
 * version, the schema (`validateAnalysis`), the model SHA-256s against the registry (`linkseg` and
 * `chordmini` may be null; `'truth'` is accepted for synthetic fixtures) and that `stemsModelId`
 * matches the manifest's separation model.
 * @param {any} analysis
 * @param {SongManifest|null} [manifest]
 * @returns {string[]}
 */
export function analysisProblems(analysis, manifest = null) {
  if (!isPlainObject(analysis)) return ['analysis: not an object'];
  if (analysis.version !== ANALYSIS_VERSION) return [`version: ${analysis.version} is not ANALYSIS_VERSION ${ANALYSIS_VERSION}`];
  const problems = validateAnalysis(analysis);
  const models = analysis.inputs?.models ?? {};
  /** @param {'beatthis'|'linkseg'|'chordmini'} id @param {boolean} nullable */
  const sha = (id, nullable) => {
    const v = models[id];
    if (v === MODELS[id].sha256 || v === 'truth' || (nullable && v === null)) return;
    problems.push(`inputs.models.${id}: ${JSON.stringify(v)} is not the registry SHA-256 of ${id}`);
  };
  sha('beatthis', false);
  sha('linkseg', true);
  sha('chordmini', true);
  const stemsModelId = analysis.inputs?.stemsModelId ?? null;
  const sepModel = manifest?.separation?.modelId ?? null;
  if (stemsModelId !== null && stemsModelId !== 'truth' && sepModel !== null && stemsModelId !== sepModel) {
    problems.push(`inputs.stemsModelId: ${stemsModelId} does not match the song's stems (${sepModel})`);
  }
  // Synthetic fixtures carry a non-hash songId; a real (hex) one must be this song's.
  if (manifest && HEX64.test(String(analysis.songId)) && analysis.songId !== manifest.songId) {
    problems.push(`songId: ${analysis.songId} is not this song (${manifest.songId})`);
  }
  return problems;
}

/**
 * Load-time migration (fix round 4): `tempo.songBpm` and `tempo.localBpm` are derived from `beats` and
 * `beatConf` (`tempoOf`, js/contracts/grid.js). Analyses written before fix round 4 stored medians of
 * frame-quantised intervals (180 BPM read as 176.47), so the tempo is recomputed on every load instead
 * of being trusted; for a current analysis this reproduces the stored values exactly. No re-analysis,
 * no re-separation, nothing written. Returns the same object (its `tempo` replaced).
 * @template {{ beats?: unknown, beatConf?: unknown, tempo?: unknown }} A
 * @param {A} analysis a valid Analysis
 * @returns {A}
 */
export function withDerivedTempo(analysis) {
  const beats = /** @type {any} */ (analysis)?.beats;
  if (!Array.isArray(beats) || beats.length < 2) return analysis;
  const conf = /** @type {any} */ (analysis).beatConf;
  /** @type {any} */ (analysis).tempo = tempoOf(beats, Array.isArray(conf) ? conf : null);
  return analysis;
}

/**
 * The derived song tempo of an analysis.json read for a library row, or null when its beats are
 * unusable (the row then falls back to the stored value).
 * @param {any} a
 * @returns {number|null}
 */
function derivedSongBpm(a) {
  const beats = a?.beats;
  if (!Array.isArray(beats) || beats.length < 2 || !beats.every((t, i) => Number.isFinite(t) && (i === 0 || t > beats[i - 1]))) return null;
  const v = tempoOf(beats, Array.isArray(a.beatConf) ? a.beatConf : null).songBpm;
  return Number.isFinite(v) ? v : null;
}

/**
 * The library row status of a manifest (S7 may refine it with its job state).
 * @param {SongManifest} m
 * @param {boolean} busy
 * @returns {'ready'|'importing'|'failed'|'cancelled'|'incomplete'}
 */
function statusOf(m, busy) {
  if (busy) return 'importing';
  const sep = m.separation?.status;
  const an = m.analysis?.status;
  if (sep === 'failed') return 'failed';
  if (sep === 'cancelled') return 'cancelled';
  if (sep === 'done' && (an === 'done' || an === 'stage-a')) return 'ready';
  if (an === 'failed') return 'failed';
  return 'incomplete';
}

export class SongStore extends EventTarget {
  /** @type {typeof realOpfs} */
  #opfs;
  /** @type {() => Date} */
  #now;
  /** @type {Map<string, SongManifest>} */
  #cache = new Map();
  /** @type {Map<string, Promise<unknown>>} */
  #chains = new Map();
  /** @type {Set<string>} */
  #busy = new Set();
  /** @type {AppContext|null} */
  #ctx = null;

  /**
   * @param {{ opfs?: typeof realOpfs, now?: () => Date }} [opts] `opfs`: the module of OPFS helpers
   *   (tests may pass a fake with the same functions); `now`: clock for createdAt/updatedAt
   */
  constructor({ opfs = realOpfs, now = () => new Date() } = {}) {
    super();
    this.#opfs = opfs;
    this.#now = now;
  }

  /**
   * Paths of a song's files (segment arrays below STORAGE_ROOT): `{dir, manifest, mix,
   * stem(modelId, stem), stems(modelId), progress(modelId), analysisDir, analysis, beatLogits,
   * followerRef(sr, modelId, stem?), file(rel), takes, take(takeId)}`.
   * @param {string} songId
   */
  paths(songId) {
    return songPaths(songId);
  }

  /**
   * Run `fn` after every earlier queued operation on the same song.
   * @template T
   * @param {string} songId
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  #enqueue(songId, fn) {
    const prev = this.#chains.get(songId) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    const tail = run.catch(() => {});
    this.#chains.set(songId, tail);
    tail.then(() => { if (this.#chains.get(songId) === tail) this.#chains.delete(songId); });
    return run;
  }

  /**
   * The cached manifest, else the one on disk (null when missing or unreadable). Not a copy.
   * @param {string} songId
   * @returns {Promise<SongManifest|null>}
   */
  async #load(songId) {
    const hit = this.#cache.get(songId);
    if (hit) return hit;
    let m;
    try {
      m = await this.#opfs.readJson(songPaths(songId).manifest);
    } catch (e) {
      console.warn(`songs: unreadable manifest for ${songId}`, e);
      return null;
    }
    if (!isPlainObject(m) || m.songId !== songId) return null;
    const problems = validateManifest(m);
    if (problems.length) console.warn(`songs: manifest of ${songId} has problems`, problems);
    this.#cache.set(songId, m);
    return m;
  }

  /** @param {string} songId @param {'create'|'patch'|'delete'} kind @param {SongManifest|null} manifest */
  #changed(songId, kind, manifest) {
    this.dispatchEvent(new CustomEvent(SONG_STORE_EV.CHANGE, { detail: { songId, kind, manifest: clone(manifest) } }));
  }

  /**
   * A copy of the song's manifest, or null.
   * @param {string} songId
   * @returns {Promise<SongManifest|null>}
   */
  async get(songId) {
    checkSongId(songId);
    const m = await this.#load(songId);
    return m ? clone(m) : null;
  }

  /**
   * Create a song's manifest from `init` (§4.5): `{songId, fileName, fileSize, fileType, frames,
   * source: {sampleRate, channels}}` plus optional `title` (default: file name without extension),
   * `durationS` (default frames / 44100) and any other manifest fields, deep-merged over the defaults
   * (for example `separation: {status: 'running'}`). Throws `SongExistsError` if the song exists
   * (unless `replace`) and a TypeError (with `problems`) if the result fails `validateManifest`.
   * @param {Partial<SongManifest> & { songId: string, fileName: string, fileSize: number, frames: number }} init
   * @param {{ replace?: boolean }} [opts]
   * @returns {Promise<SongManifest>}
   */
  async create(init, { replace = false } = {}) {
    const songId = init?.songId;
    checkSongId(songId);
    return this.#enqueue(songId, async () => {
      const p = songPaths(songId);
      if (!replace && (this.#cache.has(songId) || await this.#opfs.exists(p.manifest))) {
        throw namedError(`song ${songId} already exists`, 'SongExistsError', { songId });
      }
      const nowIso = this.#now().toISOString();
      const m = mergeDeep(defaultManifest(/** @type {any} */ (init), nowIso), init, { undefinedDeletes: false });
      m.schema = MANIFEST_SCHEMA;
      m.songId = songId;
      const problems = validateManifest(m);
      if (problems.length) throw namedError(`invalid manifest for ${songId}: ${problems.join('; ')}`, 'TypeError', { problems });
      await this.#opfs.writeJson(p.manifest, m);
      this.#cache.set(songId, m);
      this.#changed(songId, 'create', m);
      return clone(m);
    });
  }

  /**
   * Deep-merge `partial` into the song's latest manifest (objects merge, arrays and other values
   * replace, `undefined` deletes a key), bump `updatedAt`, validate and write. `partial` may also be
   * a function `(current) => partial` for read-modify-write updates such as appending to
   * `followerRefs`. Calls for one song are serialized. Throws `NotFoundError` for an unknown song and
   * a TypeError (with `problems`) when the result is invalid (nothing is written then).
   * @param {string} songId
   * @param {object|((current: SongManifest) => object)} partial
   * @returns {Promise<SongManifest>}
   */
  async patch(songId, partial) {
    checkSongId(songId);
    return this.#enqueue(songId, async () => {
      const cur = await this.#load(songId);
      if (!cur) throw namedError(`song ${songId} does not exist`, 'NotFoundError', { songId });
      const p = typeof partial === 'function' ? partial(clone(cur)) : partial;
      const next = mergeDeep(cur, p ?? {});
      next.schema = cur.schema;
      next.songId = songId;
      next.createdAt = cur.createdAt;
      next.updatedAt = this.#now().toISOString();
      const problems = validateManifest(next);
      if (problems.length) throw namedError(`invalid manifest patch for ${songId}: ${problems.join('; ')}`, 'TypeError', { problems });
      await this.#opfs.writeJson(songPaths(songId).manifest, next);
      this.#cache.set(songId, next);
      this.#changed(songId, 'patch', next);
      return clone(next);
    });
  }

  /**
   * Summaries of every song directory, sorted by title: `{songId, title, durationS, bpm, modelId,
   * bytes, status}`. `bpm` comes from analysis.json (`tempo.songBpm`), `bytes` is the size of the
   * song directory, `status` is 'importing' (busy), 'ready', 'failed', 'cancelled' or 'incomplete'.
   * A directory with no readable manifest is listed as 'failed' (or 'importing' while busy) so it
   * can still be deleted.
   * @returns {Promise<SongSummary[]>}
   */
  async list() {
    const entries = await this.#opfs.list([SONGS]);
    const ids = entries.filter((e) => e.kind === 'directory' && HEX64.test(e.name)).map((e) => e.name);
    const rows = await Promise.all(ids.map((id) => this.#summary(id)));
    rows.sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }) || (a.songId < b.songId ? -1 : 1));
    return rows;
  }

  /** @param {string} songId @returns {Promise<SongSummary>} */
  async #summary(songId) {
    const p = songPaths(songId);
    const [m, bytes] = await Promise.all([this.#load(songId), this.#opfs.dirSize(p.dir).catch(() => 0)]);
    const busy = this.#busy.has(songId);
    if (!m) {
      return { songId, title: songId.slice(0, 12), durationS: 0, bpm: null, modelId: null, bytes, status: busy ? 'importing' : 'failed' };
    }
    let bpm = null;
    if (m.analysis?.status === 'stage-a' || m.analysis?.status === 'done') {
      try {
        const a = await this.#opfs.readJson(p.analysis);
        const v = derivedSongBpm(a) ?? a?.tempo?.songBpm;
        if (typeof v === 'number' && Number.isFinite(v)) bpm = v;
      } catch { /* unreadable analysis: no tempo shown */ }
    }
    return {
      songId,
      title: m.title,
      durationS: m.durationS,
      bpm,
      modelId: m.separation?.status === 'done' ? m.separation.modelId : null,
      bytes,
      status: statusOf(m, busy),
    };
  }

  /**
   * Mark a song as held (or released) by an import job. While held, delete/clearAll refuse.
   * A flag, not a counter: one `false` releases it.
   * @param {string} songId
   * @param {boolean} busy
   */
  setBusy(songId, busy) {
    checkSongId(songId);
    const was = this.#busy.has(songId);
    if (busy) this.#busy.add(songId);
    else this.#busy.delete(songId);
    if (was !== !!busy) this.dispatchEvent(new CustomEvent(SONG_STORE_EV.BUSY, { detail: { songId, busy: !!busy } }));
  }

  /** @param {string} songId @returns {boolean} */
  isBusy(songId) {
    return this.#busy.has(songId);
  }

  /** Ids of the songs currently marked busy. @returns {string[]} */
  busySongs() {
    return [...this.#busy];
  }

  /**
   * Remove `songs/<songId>/` and the song's takes. Refuses with `{ok: false, reason: 'busy'}` while
   * the song is busy, and gives `{ok: false, reason: 'locked'}` if a worker still holds one of its
   * files open. Otherwise `{ok: true, existed}`.
   * @param {string} songId
   * @returns {Promise<{ ok: true, existed: boolean } | { ok: false, reason: 'busy'|'locked', error?: string }>}
   */
  async delete(songId) {
    checkSongId(songId);
    if (this.#busy.has(songId)) return { ok: false, reason: 'busy' };
    return this.#enqueue(songId, async () => {
      if (this.#busy.has(songId)) return { ok: false, reason: 'busy' };
      let existed;
      try {
        existed = await this.#opfs.remove(songPaths(songId).dir, { recursive: true });
      } catch (e) {
        if (/** @type {any} */ (e)?.name === 'NoModificationAllowedError') {
          this.#cache.delete(songId);
          return { ok: false, reason: 'locked', error: String(/** @type {any} */ (e).message ?? e) };
        }
        throw e;
      }
      this.#cache.delete(songId);
      await this.#removeTakes(new Set([songId]));
      this.#changed(songId, 'delete', null);
      return { ok: true, existed };
    });
  }

  /**
   * Remove every song and their takes; models and self-test results stay ("Clear the stem cache",
   * §4.7). Refuses with `{ok: false, reason: 'busy', busy: songId[]}` while any song is busy.
   * @returns {Promise<{ ok: true, removed: number } | { ok: false, reason: 'busy'|'locked', busy?: string[], locked?: string[], removed: number }>}
   */
  async clearAll() {
    if (this.#busy.size) return { ok: false, reason: 'busy', busy: [...this.#busy], removed: 0 };
    const entries = await this.#opfs.list([SONGS]);
    const ids = entries.filter((e) => e.kind === 'directory' && HEX64.test(e.name)).map((e) => e.name);
    let removed = 0;
    /** @type {string[]} */ const busy = [];
    /** @type {string[]} */ const locked = [];
    for (const id of ids) {
      const r = await this.delete(id);
      if (r.ok) removed++;
      else if (r.reason === 'busy') busy.push(id);
      else locked.push(id);
    }
    if (busy.length) return { ok: false, reason: 'busy', busy, removed };
    if (locked.length) return { ok: false, reason: 'locked', locked, removed };
    // Anything else left below songs/ (stray files, unreadable names) goes too.
    await this.#opfs.remove([SONGS], { recursive: true });
    return { ok: true, removed };
  }

  /** @param {Set<string>} songIds */
  async #removeTakes(songIds) {
    const takes = await this.#opfs.list([TAKES]);
    for (const t of takes) {
      if (t.kind !== 'directory') continue;
      let meta = null;
      try {
        meta = await this.#opfs.readJson([TAKES, t.name, 'meta.json']);
      } catch { /* unreadable meta: keep the take */ }
      if (meta && songIds.has(meta.songId)) await this.#opfs.remove([TAKES, t.name], { recursive: true });
    }
  }

  /**
   * The song's analysis, or null when it is missing or not valid for the current registry and stems
   * (`analysisProblems`, §4.7; the problems are logged with console.warn). Its `tempo` is recomputed
   * from the beats on every load (`withDerivedTempo`, fix round 4).
   * @param {string} songId
   * @returns {Promise<Analysis|null>}
   */
  async loadAnalysis(songId) {
    checkSongId(songId);
    const m = await this.#load(songId);
    if (!m) return null;
    let a;
    try {
      a = await this.#opfs.readJson(songPaths(songId).analysis);
    } catch (e) {
      console.warn(`songs: unreadable analysis.json for ${songId}`, e);
      return null;
    }
    if (a === null) return null;
    const problems = analysisProblems(a, m);
    if (problems.length) {
      console.warn(`songs: cached analysis of ${songId} is not usable`, problems.slice(0, 8));
      return null;
    }
    return withDerivedTempo(a);
  }

  /**
   * Storage use of the origin (`navigator.storage.estimate()`).
   * @returns {Promise<{ usage: number, quota: number }>}
   */
  usage() {
    return this.#opfs.usage();
  }

  /**
   * Re-read every song and write the summaries to `store.library` (when installed).
   * @returns {Promise<SongSummary[]>}
   */
  async refreshLibrary() {
    const rows = await this.list();
    this.#ctx?.store?.set('library', rows);
    return rows;
  }

  /**
   * Register as `ctx.services.songs` and fill `store.library` once.
   * @param {AppContext} ctx
   */
  async install(ctx) {
    this.#ctx = ctx;
    ctx.services.songs = this;
    try {
      await this.refreshLibrary();
    } catch (e) {
      console.warn('songs: could not read the library', e);
    }
  }
}

/**
 * Feature entry point (js/features.js): creates the SongStore, registers `ctx.services.songs` and
 * fills `store.library`.
 * @param {AppContext} ctx
 */
export async function install(ctx) {
  await new SongStore().install(ctx);
}
