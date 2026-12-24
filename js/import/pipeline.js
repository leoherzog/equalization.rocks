// Import pipeline: the §5.1 stage machine and the FIFO job queue (ARCHITECTURE.md §2.9, §5.1, §4.7).
//
//   hash → decode → model → (separate ∥ analyze-a) → analyze-b → save
//
// Every job that needs a separation or analysis worker runs from one FIFO queue, one at a time, because
// each job gets fresh worker instances (ORT fixes its WASM thread count once per worker and WASM memory
// never shrinks, §2.2) and terminates them when it ends. Job kinds:
// - `import`  (importFile): a picked or dropped file. The song id is the SHA-256 of its bytes. A song that
//             is already complete finishes at once; an incomplete one is resumed from what is on disk.
// - `resume`  (resume): continue a song from `mix.s16` and `progress.json`; the original file is needed
//             only when `mix.s16` is missing (it is then checked against the song id).
// - `repair`  (repair): stage B and/or the follower reference of a separated song (S8 calls it on open).
// - `regrid`  (regrid): `an/regrid` with the manifest's grid edits.
// - `task`    (exclusive): any other worker job (self-tests, benchmarks) that must not overlap an import.
// Stage B, `an/regrid` and `an/follower-ref` build the follower reference and part rates of one stem, the
// player's (D28): the job's `stem` when the caller gives one the model has, otherwise the stem of
// Settings → Your instrument, resolved once per job (#jobStem). The seam backing does not depend on it,
// so an instrument change never needs stage B: a repair then runs only `an/follower-ref` for that stem.
// While a job holds a song, `songs.setBusy(songId, true)` keeps it from being deleted; Delete and "Clear the
// stem cache" cancel the job first and wait until it has closed its files (cancel/cancelSong/cancelAll).
//
// The separation pauses between segments while the transport is in `count-in` or `playing` and
// `settings.pauseSeparationWhilePlaying` is on (`sep/throttle`, §3.1).
//
// Store paths written here: `imports` (one entry per queued, running or failed job) and `library`.
// Bus events: EV.IMPORT_PROGRESS, EV.IMPORT_DONE, EV.IMPORT_FAILED (a cancel is an IMPORT_FAILED with
// `cancelled: true`). The manifest is written only through `ctx.services.songs` (§2.5).
// No DOM or worker access at import time.

import { SAMPLE_RATE } from '../contracts/constants.js';
import { EV, emit } from '../contracts/events.js';
import { MODELS, modelSource } from '../contracts/models.js';
import { OP } from '../contracts/messages.js';
import { stemsForModel, instrumentStem } from '../contracts/stems.js';
import { mergeFollowerRefs, followerRefMissing, normalizeInstrument } from '../contracts/instruments.js';
import { sha256Hex } from '../storage/hash.js';
import * as realOpfs from '../storage/opfs.js';
import { s16Bytes } from '../storage/pcm-file.js';
import { freshWorker, terminateWorker } from '../util/worker-pool.js';
import { fmtBpm, fmtBytes, fmtPct } from '../ui/format.js';
import { decodeFile, isAudioFile, pcmFromS16 } from './decode.js';

/** @typedef {import('../contracts/types.js').AppContext} AppContext */
/** @typedef {import('../contracts/types.js').SongManifest} SongManifest */
/** @typedef {import('../contracts/types.js').Pcm} Pcm */
/** @typedef {import('../contracts/types.js').RpcClient} RpcClient */
/** @typedef {import('../contracts/types.js').StemName} StemName */
/** @typedef {'import'|'resume'|'repair'|'regrid'|'task'} JobKind */
/** @typedef {'queued'|'running'|'cancelling'|'done'|'failed'|'cancelled'} JobStatus */
/** @typedef {'waiting'|'running'|'paused'|'done'|'skipped'|'failed'|'cancelled'} StageState */
/** @typedef {{ state: StageState, value: number|null, max: number, label: string }} StageInfo  value null = indeterminate */

/** The §5.1 stage ids, in order (the `li[data-stage]` values of `#tpl-import-job`). */
export const STAGES = Object.freeze(['hash', 'decode', 'model', 'separate', 'analyze-a', 'analyze-b', 'save']);

/** Transport states in which the separation is paused (§3.1). */
const PLAYING = new Set(['count-in', 'playing']);

/** Display names of the separation models. */
export const MODEL_NAMES = Object.freeze({ htdemucs6s: 'HTDemucs', htdemucs6s_full: 'HTDemucs', scnet4: 'SCNet' });

/** Stage announcements (stage changes are announced, percentages are not, [UI §3b]). */
const ANNOUNCE = Object.freeze({
  decode: 'Decoding audio.',
  model: 'Preparing the separation model.',
  separate: 'Separating stems.',
  'analyze-a': 'Finding beats, bars and sections.',
  'analyze-b': 'Finding chords, key and jump points.',
  save: 'Saving.',
});

const AN_A_STEPS = ['beats', 'dbn', 'sections'];
const AN_B_STEPS = ['chords', 'jump', 'intensity', 'follower-ref'];
const AN_LABELS = Object.freeze({
  beats: 'Finding beats', dbn: 'Finding bars', sections: 'Finding sections', chords: 'Finding chords',
  jump: 'Finding jump points', intensity: 'Measuring each stem', 'follower-ref': 'Preparing Follow mode',
});
const MODEL_LABELS = Object.freeze({
  beatthis: 'the beat model', linkseg: 'the section model', chordmini: 'the chord model', cqtplan: 'the chord model',
});

/** Minimum interval between two progress publications of one stage (download and segment events). */
const PUBLISH_MS = 150;
/** How long a cancelled job may take to settle before its workers are terminated. */
const CANCEL_GRACE_MS = 20000;

// ---------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------

/** The file picked or dropped is not audio (its type and extension say so). */
export class NotAudioError extends TypeError {
  /** @param {string} fileName */
  constructor(fileName) {
    super(`“${fileName}” is not an audio file. Choose an MP3, M4A, AAC, WAV, FLAC, Ogg or Opus file.`);
    this.name = 'NotAudioError';
    this.fileName = fileName;
  }
}

/** A resume needs the original file because `mix.s16` is missing or incomplete. */
export class NeedsFileError extends Error {
  /** @param {string} songId @param {string} [fileName] */
  constructor(songId, fileName = '') {
    super(`To finish this import, choose ${fileName ? `“${fileName}”` : 'the original file'} again.`);
    this.name = 'NeedsFileError';
    this.songId = songId;
  }
}

/** The file given to resume a song is a different file (its SHA-256 is not the song id). */
export class FileMismatchError extends Error {
  /** @param {string} fileName @param {string} expectedName */
  constructor(fileName, expectedName = '') {
    let what = `“${fileName}” is a different file`;
    if (expectedName && expectedName !== fileName) what += ` from “${expectedName}”`;
    else if (expectedName) what = `This “${fileName}” is a different file with the same name (its contents differ)`;
    super(`${what}. Choose the original file to resume.`);
    this.name = 'FileMismatchError';
  }
}

/** @param {unknown} e */
const isAbort = (e) => /** @type {any} */ (e)?.name === 'AbortError';
/** @param {unknown} e */
const messageOf = (e) => (e instanceof Error ? e.message : String(e ?? 'Unknown error'));
/** @param {string} message */
const abortError = (message = 'Cancelled') => new DOMException(message, 'AbortError');
/** @param {AbortSignal} signal */
function throwIfAborted(signal) {
  if (signal.aborted) throw signal.reason instanceof Error || signal.reason instanceof DOMException ? signal.reason : abortError();
}
/** @param {string} name */
const titleOf = (name) => String(name ?? '').replace(/\.[^./\\]*$/, '') || String(name ?? '');
/** @param {number} s */
const fmtEta = (s) => (s >= 90 ? `about ${Math.round(s / 60)} min left` : `about ${Math.max(1, Math.round(s))} s left`);

// ---------------------------------------------------------------------------------------------
// ImportPipeline
// ---------------------------------------------------------------------------------------------

let jobCounter = 0;

/** @type {WeakSet<object>} job errors the user already knows about: an alert was raised, or they cancelled */
const reported = new WeakSet();
/** @param {unknown} e */
const markReported = (e) => { if (e instanceof Object) reported.add(e); };

/**
 * Whether a job's rejection needs no alert of its own: the pipeline raised one, or the job was cancelled.
 * @param {unknown} e
 */
export const wasReported = (e) => e instanceof Object && reported.has(e);

/**
 * @typedef {{
 *   id: string, kind: JobKind, status: JobStatus, file: File|null, fileName: string, title: string,
 *   songId: string|null, ctrl: AbortController, stages: Record<string, StageInfo>,
 *   stage: string, value: number|null, max: number, label: string, error?: string,
 *   sep: RpcClient|null, an: RpcClient|null, held: boolean, segDone: number, segTotal: number,
 *   lastPublish: Record<string, number>, timers: Record<string, any>, phase?: string,
 *   anStage: string, fn?: (opts: {signal: AbortSignal}) => any, result?: any, stem?: StemName|null,
 *   promise: Promise<any>, resolve: (v: any) => void, reject: (e: any) => void,
 *   ended: Promise<void>, end: () => void, startedAt: number,
 * }} Job
 */

export class ImportPipeline extends EventTarget {
  /** @type {AppContext} */ #ctx;
  /** @type {any} */ #songs;
  /** @type {typeof realOpfs} */ #opfs;
  /** @type {{ freshWorker: typeof freshWorker, terminateWorker: typeof terminateWorker }} */ #workers;
  /** @type {Job[]} */ #queue = [];
  /** @type {Job|null} */ #current = null;
  /** @type {Map<string, Job>} jobs that are queued, running or failed (not yet dismissed) */ #jobs = new Map();
  #paused = false;
  #persistAsked = false;
  /** @type {Promise<any>|null} */ #refreshing = null;
  #refreshAgain = false;
  /** @type {any} */ #refreshTimer = null;
  /** @type {{ songId: string, fileName: string, title: string } | null} */ #fileRequest = null;
  /** @type {{ input: HTMLInputElement|null, help: HTMLElement|null, card: HTMLElement|null, helpText: string }} */
  #dom = { input: null, help: null, card: null, helpText: '' };

  /**
   * @param {AppContext} ctx needs `store`, `bus`, `settings`, `announce` and `services.songs`
   * @param {{ opfs?: typeof realOpfs, workers?: { freshWorker: typeof freshWorker, terminateWorker: typeof terminateWorker } }} [opts]
   */
  constructor(ctx, { opfs = realOpfs, workers = { freshWorker, terminateWorker } } = {}) {
    super();
    this.#ctx = ctx;
    this.#songs = /** @type {any} */ (ctx.services).songs;
    if (!this.#songs) throw new Error('import: ctx.services.songs is missing (install js/storage/song-store.js first)');
    this.#opfs = opfs;
    this.#workers = workers;
    this.#paused = this.#wantPaused();
    ctx.store.subscribe('transport', () => this.#onTransport());
    ctx.settings.subscribe?.('pauseSeparationWhilePlaying', () => this.#onTransport());
    this.#songs.addEventListener?.('change', (/** @type {CustomEvent} */ e) => {
      if (e.detail?.kind === 'patch') this.#scheduleRefresh();
      else this.refreshLibrary();
    });
  }

  // ---- public API ------------------------------------------------------------------------------

  /**
   * Queue the import of a picked or dropped file. Throws NotAudioError when the file is not audio.
   * @param {File} file
   * @returns {string} jobId
   */
  importFile(file) {
    if (!file || typeof file.arrayBuffer !== 'function') throw new TypeError('importFile needs a File');
    if (!isAudioFile(file)) throw new NotAudioError(file.name);
    return this.#enqueue(this.#newJob('import', { file, fileName: file.name, title: titleOf(file.name) })).id;
  }

  /**
   * Queue the continuation of an incomplete song from what is on this computer (`mix.s16`,
   * `progress.json`, a valid stage-A analysis). `file` is needed only when `mix.s16` is missing
   * (see needsFile); its SHA-256 must equal `songId`.
   * @param {string} songId
   * @param {File} [file]
   * @returns {string} jobId
   */
  resume(songId, file) {
    const row = this.#libraryRow(songId);
    return this.#enqueue(this.#newJob('resume', {
      songId, file: file ?? null, fileName: file?.name ?? row?.fileName ?? '', title: row?.title ?? titleOf(file?.name ?? songId.slice(0, 12)),
    })).id;
  }

  /**
   * Queue a repair of a separated song (§4.7): stage A from `mix.s16` when the analysis is missing or
   * invalid, stage B when `analysis.stageB` is not 'done', and the follower reference of the job's stem
   * when it is missing (followerRefMissing: no manifest entry for (44100, FEATURE_VERSION, modelId, stem), or
   * stage B is done without that stem's per-bar rates). The stem never makes stage B run: an instrument
   * change needs only `an/follower-ref`. `ran` lists what ran: 'stage-a', 'stage-b', 'follower-ref'.
   * Uses a fresh 4-thread analysis worker.
   * @param {string} songId
   * @param {{ stem?: StemName|null }} [opts] the player's instrument stem; absent, or a stem the song's
   *   model lacks, means the stem of the instrument setting when the job runs
   * @returns {Promise<{ songId: string, stageB: string, followerRef: object|null, ran: string[] }>}
   */
  repair(songId, { stem } = {}) {
    const row = this.#libraryRow(songId);
    return this.#enqueue(this.#newJob('repair', { songId, stem, fileName: row?.fileName ?? '', title: row?.title ?? songId.slice(0, 12) })).promise;
  }

  /**
   * Queue `an/regrid` with the manifest's `user` grid edits (S8 patches them first). Resolves with the
   * new stage-B status and follower reference once `analysis.json` has been rewritten. Stage B on the
   * new grid builds the reference and part rates of the job's stem only; other stems' rates are dropped
   * with the old grid and rebuilt by a repair when the player switches to them.
   * @param {string} songId
   * @param {{ stem?: StemName|null }} [opts] as for repair()
   * @returns {Promise<{ songId: string, stageB: string, followerRef: object|null, beats: number }>}
   */
  regrid(songId, { stem } = {}) {
    const row = this.#libraryRow(songId);
    return this.#enqueue(this.#newJob('regrid', { songId, stem, fileName: row?.fileName ?? '', title: row?.title ?? songId.slice(0, 12) })).promise;
  }

  /**
   * Run `fn` from the job queue, so it never overlaps an import (for other users of the per-job
   * separation/analysis workers: self-tests, benchmarks). `fn` manages its own workers.
   * @template T
   * @param {string} name
   * @param {(opts: { signal: AbortSignal }) => Promise<T>} fn
   * @returns {Promise<T>}
   */
  exclusive(name, fn) {
    return this.#enqueue(this.#newJob('task', { title: String(name ?? 'task'), fn })).promise;
  }

  /**
   * Cancel a queued or running job (or dismiss a failed one). Resolves once the job has stopped:
   * its RPCs have settled (the workers have closed their files), the workers are terminated and the
   * song is no longer busy. A cancelled import keeps its partial files for resume().
   * @param {string} jobId
   * @returns {Promise<void>}
   */
  cancel(jobId) {
    const job = this.#jobs.get(jobId);
    if (!job) return Promise.resolve();
    if (job.status === 'queued') {
      this.#queue = this.#queue.filter((j) => j !== job);
      job.status = 'cancelled';
      this.#drop(job);
      const error = abortError('Cancelled before it started');
      markReported(error);
      job.reject(error);
      job.end();
      if (job.kind !== 'task') emit(this.#ctx.bus, EV.IMPORT_FAILED, { jobId: job.id, songId: job.songId, kind: job.kind, error: 'Cancelled', cancelled: true });
      return job.ended;
    }
    if (job.status === 'failed') {
      this.#drop(job);
      return Promise.resolve();
    }
    if (job.status === 'running') {
      job.status = 'cancelling';
      this.#publish(job, job.stage);
      job.ctrl.abort(abortError('Cancelled'));
      // A worker that never answers (crashed after its first reply) must not block Delete forever.
      const timer = setTimeout(() => {
        console.warn(`import: job ${job.id} did not stop within ${CANCEL_GRACE_MS} ms; terminating its workers`);
        this.#terminate(job);
      }, CANCEL_GRACE_MS);
      job.ended.finally(() => clearTimeout(timer));
    }
    return job.ended;
  }

  /**
   * Cancel every job that holds `songId` (queued, running or failed). Resolves when they have stopped.
   * @param {string} songId
   */
  async cancelSong(songId) {
    const jobs = [...this.#jobs.values()].filter((j) => j.songId === songId);
    await Promise.all(jobs.map((j) => this.cancel(j.id)));
  }

  /** Cancel every queued and running job (Settings → Clear the stem cache). */
  async cancelAll() {
    for (const j of [...this.#queue]) this.cancel(j.id);
    await Promise.all([...this.#jobs.values()].filter((j) => j.status !== 'failed').map((j) => this.cancel(j.id)));
  }

  /**
   * Whether a queued or running job holds the song.
   * @param {string} songId
   */
  busy(songId) {
    for (const j of this.#jobs.values()) if (j.songId === songId && (j.status === 'queued' || j.status === 'running' || j.status === 'cancelling')) return true;
    return false;
  }

  /**
   * Whether resuming the song needs the original file (`mix.s16` missing or of the wrong size, or no
   * manifest at all).
   * @param {string} songId
   * @returns {Promise<boolean>}
   */
  async needsFile(songId) {
    const m = await this.#songs.get(songId);
    return !m || !(await this.#mixOk(m));
  }

  /**
   * Ask the user for a song's original file with `#song-file` (when needsFile is true). The picked file's
   * SHA-256 is checked against `songId`; a match resumes the song, a mismatch marks the field invalid.
   * Call from a user gesture (it opens the file picker).
   * @param {string} songId
   */
  askForFile(songId) {
    const row = this.#libraryRow(songId);
    this.#fileRequest = { songId, fileName: row?.fileName ?? '', title: row?.title ?? '' };
    const { input, help } = this.#dom;
    if (help) help.textContent = `To finish importing “${row?.title ?? 'this song'}”, choose ${row?.fileName ? `“${row.fileName}”` : 'its file'} again.`;
    input?.removeAttribute('aria-invalid');
    try {
      input?.showPicker();
    } catch {
      input?.focus(); // no user activation left: the helper text says what to do
    }
  }

  /** Snapshots of the jobs that are queued, running or failed, in queue order. */
  jobs() {
    return [...this.#jobs.values()].filter((j) => j.kind !== 'task').map((j) => this.#snapshot(j));
  }

  /** Resolves when the queue is empty and no job runs. */
  async whenIdle() {
    while (this.#current || this.#queue.length) await (this.#current?.ended ?? Promise.resolve());
  }

  /**
   * Re-read the songs and write `store.library` (`SongSummary` rows plus `fileName`). Concurrent calls
   * are coalesced; the returned promise settles after a read that started after the call.
   * @returns {Promise<any[]>}
   */
  refreshLibrary() {
    if (this.#refreshing) {
      this.#refreshAgain = true;
      return this.#refreshing;
    }
    this.#refreshing = (async () => {
      let rows = [];
      let races = 0;
      try {
        do {
          this.#refreshAgain = false;
          try {
            rows = await this.#rows();
          } catch (e) {
            // A song folder removed while it was being read (Delete, Clear the stem cache): read again.
            if (/** @type {any} */ (e)?.name !== 'NotFoundError' || ++races > 3) throw e;
            this.#refreshAgain = true;
            continue;
          }
          this.#ctx.store.set('library', rows);
        } while (this.#refreshAgain);
      } catch (e) {
        console.warn('import: could not read the library', e);
      } finally {
        this.#refreshing = null;
      }
      return rows;
    })();
    return this.#refreshing;
  }

  // ---- DOM wiring (#import, #song-file) -----------------------------------------------------------

  /**
   * Wire the file input and the drop target of `#import` [UI §3b]. Safe to call once per document.
   * @param {Document} doc
   */
  attach(doc) {
    const input = /** @type {HTMLInputElement|null} */ (doc.getElementById('song-file'));
    const help = doc.getElementById('song-file-help');
    const card = doc.getElementById('import');
    this.#dom = { input, help, card, helpText: help?.textContent ?? '' };
    // No aria-invalid until a bad file is chosen: an aria-invalid="false" would claim something about a file input
    // nobody has used yet.
    input?.removeAttribute('aria-invalid');
    input?.addEventListener('change', () => {
      const files = [...(input.files ?? [])];
      input.value = ''; // choosing the same file again fires 'change' again
      if (files.length) this.#onFiles(files);
    });
    input?.addEventListener('cancel', () => this.#endFileRequest());
    if (card) {
      const hasFiles = (/** @type {DragEvent} */ e) => [...(e.dataTransfer?.types ?? [])].includes('Files');
      const over = (/** @type {DragEvent} */ e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
        card.dataset.dropping = '';
      };
      card.addEventListener('dragenter', over);
      card.addEventListener('dragover', over);
      card.addEventListener('dragleave', (e) => {
        if (!card.contains(/** @type {Node|null} */ (e.relatedTarget))) delete card.dataset.dropping;
      });
      card.addEventListener('drop', (e) => {
        e.preventDefault();
        delete card.dataset.dropping;
        const files = [...(e.dataTransfer?.files ?? [])];
        if (files.length) this.#onFiles(files);
      });
    }
  }

  /** @param {File[]} files */
  async #onFiles(files) {
    const request = this.#fileRequest;
    if (request) {
      this.#fileRequest = null;
      const file = files[0];
      try {
        const id = await sha256Hex(await file.arrayBuffer());
        if (id !== request.songId) throw new FileMismatchError(file.name, request.fileName);
        this.#clearInvalid();
        this.resume(request.songId, file);
      } catch (e) {
        this.#setInvalid(messageOf(e));
      }
      return;
    }
    const bad = files.filter((f) => !isAudioFile(f));
    for (const f of files.filter((x) => isAudioFile(x))) this.importFile(f);
    if (bad.length) this.#setInvalid(new NotAudioError(bad[0].name).message);
    else this.#clearInvalid();
  }

  /** @param {string} message */
  #setInvalid(message) {
    const { input, help } = this.#dom;
    input?.setAttribute('aria-invalid', 'true');
    if (help) help.textContent = message;
    this.#ctx.announce(message);
  }

  #clearInvalid() {
    const { input, help, helpText } = this.#dom;
    input?.removeAttribute('aria-invalid');
    if (help) help.textContent = helpText;
  }

  #endFileRequest() {
    if (!this.#fileRequest) return;
    this.#fileRequest = null;
    this.#clearInvalid();
  }

  // ---- queue ---------------------------------------------------------------------------------------

  /**
   * @param {JobKind} kind
   * @param {Partial<Job>} init
   * @returns {Job}
   */
  #newJob(kind, init) {
    /** @type {any} */
    const job = {
      id: `job-${++jobCounter}`, kind, status: 'queued', file: null, fileName: '', title: '', songId: null,
      ctrl: new AbortController(), stages: {}, stage: 'hash', value: 0, max: 1, label: 'Waiting',
      sep: null, an: null, held: false, segDone: 0, segTotal: 0, lastPublish: {}, timers: {}, anStage: 'analyze-a',
      startedAt: 0, ...init,
    };
    for (const s of STAGES) job.stages[s] = { state: 'waiting', value: 0, max: 1, label: '' };
    job.promise = new Promise((resolve, reject) => { job.resolve = resolve; job.reject = reject; });
    if (kind === 'import' || kind === 'resume') job.promise.catch(() => {}); // reported through the bus instead
    job.ended = new Promise((resolve) => { job.end = resolve; });
    return job;
  }

  /** @param {Job} job */
  #enqueue(job) {
    if (job.songId) this.#dropFailed(job.songId);
    this.#queue.push(job);
    this.#jobs.set(job.id, job);
    this.#publish(job, 'hash');
    if (job.songId) this.#scheduleRefresh(0);
    queueMicrotask(() => this.#pump());
    return job;
  }

  #pump() {
    if (this.#current || !this.#queue.length) return;
    const job = /** @type {Job} */ (this.#queue.shift());
    this.#current = job;
    this.#runJob(job).finally(() => {
      this.#current = null;
      this.#pump();
    });
  }

  /** @param {Job} job */
  async #runJob(job) {
    job.status = 'running';
    job.startedAt = performance.now();
    this.#publish(job, 'hash');
    if (job.kind === 'import' || job.kind === 'resume') this.#ctx.announce(`Importing “${job.title}”.`);
    /** @type {any} */ let result;
    /** @type {unknown} */ let error = null;
    try {
      if (job.kind === 'task') result = await /** @type {any} */ (job.fn)({ signal: job.ctrl.signal });
      else if (job.kind === 'repair') result = await this.#runRepair(job);
      else if (job.kind === 'regrid') result = await this.#runRegrid(job);
      else result = await this.#runImport(job);
    } catch (e) {
      error = e;
    }
    // Clean up before anything is announced: workers gone, song released, library current.
    this.#terminate(job);
    this.#release(job);
    if (job.kind !== 'task') await this.refreshLibrary();
    const cancelled = error !== null && job.ctrl.signal.aborted && isAbort(error);
    if (error === null) {
      job.status = 'done';
      job.result = result;
      this.#drop(job);
      if (job.kind !== 'task') {
        emit(this.#ctx.bus, EV.IMPORT_DONE, { jobId: job.id, songId: job.songId, kind: job.kind, ...result });
        if (job.kind === 'import' || job.kind === 'resume') {
          this.#ctx.announce(result?.warning ? `Ready to play: “${job.title}” (${result.warning}).` : `Ready to play: “${job.title}”.`);
        }
      }
      job.resolve(result);
    } else if (cancelled) {
      job.status = 'cancelled';
      this.#drop(job);
      markReported(error);
      if (job.kind !== 'task') {
        emit(this.#ctx.bus, EV.IMPORT_PROGRESS, { jobId: job.id, songId: job.songId, stage: job.stage, state: 'cancelled', value: 0, max: 1, label: 'Cancelled' });
        emit(this.#ctx.bus, EV.IMPORT_FAILED, { jobId: job.id, songId: job.songId, kind: job.kind, error: 'Cancelled', cancelled: true });
        if (job.kind === 'import' || job.kind === 'resume') this.#ctx.announce(`Import of “${job.title}” cancelled.`);
      }
      job.reject(error);
    } else {
      job.status = 'failed';
      job.error = messageOf(error);
      console.warn(`import: job ${job.id} (${job.kind}) failed`, error);
      if (job.kind === 'task') this.#drop(job);
      else {
        for (const st of Object.values(job.stages)) if (st.state === 'running' || st.state === 'paused') Object.assign(st, { state: 'failed', label: job.error });
        this.#publish(job, job.stage);
        emit(this.#ctx.bus, EV.IMPORT_FAILED, { jobId: job.id, songId: job.songId, kind: job.kind, error: job.error });
        const what = job.kind === 'repair' ? 'finish the analysis of' : job.kind === 'regrid' ? 'update the beat grid of' : 'import';
        emit(this.#ctx.bus, EV.ERROR, { message: `Could not ${what} “${job.title}”: ${job.error}`, detail: error instanceof Error ? error : String(error), fatal: false });
        markReported(error);
      }
      job.reject(error);
    }
    job.end();
  }

  /** Dismiss the failed jobs of a song: a new job for it replaces them. @param {string} songId */
  #dropFailed(songId) {
    for (const j of [...this.#jobs.values()]) if (j.status === 'failed' && j.songId === songId) this.#drop(j);
  }

  /** Remove a finished, cancelled or dismissed job from the job list and from `store.imports`. @param {Job} job */
  #drop(job) {
    for (const t of Object.values(job.timers)) clearTimeout(t);
    job.timers = {};
    this.#jobs.delete(job.id);
    if (job.kind === 'task') return;
    this.#ctx.store.update('imports', (o) => {
      const copy = { ...(o ?? {}) };
      delete copy[job.id];
      return copy;
    });
  }

  /** @param {Job} job */
  #terminate(job) {
    if (job.sep) this.#workers.terminateWorker('separation');
    if (job.an) this.#workers.terminateWorker('analysis');
    job.sep = null;
    job.an = null;
  }

  /** Mark the job's song busy (delete and clearAll refuse while it is). @param {Job} job */
  #hold(job) {
    if (!job.songId || job.held) return;
    this.#songs.setBusy(job.songId, true);
    job.held = true;
  }

  /** @param {Job} job */
  #release(job) {
    if (!job.held || !job.songId) return;
    job.held = false;
    this.#songs.setBusy(job.songId, false);
  }

  // ---- publishing ------------------------------------------------------------------------------------

  /** @param {Job} job */
  #snapshot(job) {
    return {
      jobId: job.id, kind: job.kind, status: job.status, fileName: job.fileName, title: job.title, songId: job.songId,
      stage: job.stage, value: job.value ?? 0, max: job.max ?? 1, label: job.label ?? '',
      stages: Object.fromEntries(STAGES.map((s) => [s, { ...job.stages[s] }])),
      ...(job.error ? { error: job.error } : {}),
    };
  }

  /**
   * Write the job to `store.imports` and emit EV.IMPORT_PROGRESS for `stageId`.
   * @param {Job} job @param {string} stageId @param {string} [phase]
   */
  #publish(job, stageId, phase) {
    if (job.kind === 'task' || !this.#jobs.has(job.id)) return;
    job.lastPublish[stageId] = performance.now();
    if (job.timers[stageId]) {
      clearTimeout(job.timers[stageId]);
      delete job.timers[stageId];
    }
    this.#ctx.store.set(`imports.${job.id}`, this.#snapshot(job));
    const st = job.stages[stageId] ?? { state: 'waiting', value: 0, max: 1, label: '' };
    emit(this.#ctx.bus, EV.IMPORT_PROGRESS, {
      jobId: job.id, songId: job.songId ?? undefined, kind: job.kind, status: job.status, stage: stageId,
      state: st.state, value: st.value ?? 0, max: st.max, label: st.label, ...(phase ? { phase } : {}),
    });
  }

  /**
   * Update one stage of a job and publish it. Stage starts are announced (imports and resumes only).
   * `throttle` limits same-state updates (downloads, segments) to one per PUBLISH_MS, with a trailing one.
   * @param {Job} job @param {string} id @param {Partial<StageInfo>} patch
   * @param {{ throttle?: boolean, phase?: string }} [opts]
   */
  #stage(job, id, patch, { throttle = false, phase } = {}) {
    const prev = job.stages[id];
    const next = { ...prev, ...patch };
    if (next.state === 'done' || next.state === 'skipped') {
      next.max = next.max || 1;
      next.value = next.max;
    }
    job.stages[id] = next;
    job.stage = id;
    job.value = next.value;
    job.max = next.max;
    job.label = next.label;
    if (next.state === 'running' && prev.state !== 'running' && prev.state !== 'paused') this.#announceStage(job, id);
    if (throttle && prev.state === next.state) {
      const since = performance.now() - (job.lastPublish[id] ?? 0);
      if (since < PUBLISH_MS) {
        job.timers[id] ??= setTimeout(() => {
          delete job.timers[id];
          this.#publish(job, id, phase);
        }, PUBLISH_MS - since);
        return;
      }
    }
    this.#publish(job, id, phase);
  }

  /** @param {Job} job @param {string} id */
  #announceStage(job, id) {
    if (job.kind !== 'import' && job.kind !== 'resume') return;
    if (id === 'analyze-a' && ['running', 'paused'].includes(job.stages.separate.state)) {
      this.#ctx.announce('Separating stems and finding beats, bars and sections.');
    } else if (ANNOUNCE[/** @type {keyof typeof ANNOUNCE} */ (id)]) {
      this.#ctx.announce(ANNOUNCE[/** @type {keyof typeof ANNOUNCE} */ (id)]);
    }
  }

  // ---- library ----------------------------------------------------------------------------------------

  /** @param {number} [ms] */
  #scheduleRefresh(ms = 400) {
    if (this.#refreshTimer) return;
    this.#refreshTimer = setTimeout(() => {
      this.#refreshTimer = null;
      this.refreshLibrary();
    }, ms);
  }

  async #rows() {
    const rows = await this.#songs.list();
    return Promise.all(rows.map(async (/** @type {any} */ r) => {
      let fileName = '';
      try {
        fileName = (await this.#songs.get(r.songId))?.fileName ?? '';
      } catch { /* unreadable manifest: no file name */ }
      return { ...r, fileName };
    }));
  }

  /** @param {string} songId */
  #libraryRow(songId) {
    const rows = this.#ctx.store.get('library') ?? [];
    return rows.find((/** @type {any} */ r) => r.songId === songId) ?? null;
  }

  // ---- transport throttle (§3.1, §5.1 step 4) --------------------------------------------------

  #wantPaused() {
    let on = true;
    try {
      on = this.#ctx.settings.get('pauseSeparationWhilePlaying') !== false;
    } catch { /* unknown setting: default on */ }
    return on && PLAYING.has(this.#ctx.store.get('transport')?.state);
  }

  #onTransport() {
    const want = this.#wantPaused();
    if (want === this.#paused) return;
    this.#paused = want;
    const job = this.#current;
    if (!job?.sep) return;
    job.sep.call(OP.SEP_THROTTLE, { paused: want }).catch((e) => { if (!isAbort(e)) console.warn('import: sep/throttle failed', e); });
    if (!want && job.stages.separate.state === 'paused') this.#stage(job, 'separate', { state: 'running', label: 'Continuing' });
  }

  /** Send the current throttle state to a fresh separation worker. @param {Job} job */
  async #applyThrottle(job) {
    if (this.#paused && job.sep) await job.sep.call(OP.SEP_THROTTLE, { paused: true });
  }

  // ---- checks (§4.7) ------------------------------------------------------------------------------------

  /** @param {SongManifest} m */
  async #mixOk(m) {
    try {
      return (await this.#opfs.fileSize(this.#songs.paths(m.songId).mix)) === s16Bytes(m.frames, 2);
    } catch {
      return false;
    }
  }

  /**
   * Stems valid for the requested policy (§4.7): separation done, registry SHA-256, every stem listed.
   * @param {SongManifest} m @param {string} policy
   */
  #stemsValid(m, policy) {
    const s = /** @type {any} */ (m.separation);
    const spec = s?.modelId ? /** @type {any} */ (MODELS)[s.modelId] : null;
    if (s?.status !== 'done' || !spec || s.modelSha256 !== spec.sha256) return false;
    if (policy === 'scnet4' && s.modelId !== 'scnet4') return false;
    if (policy === 'htdemucs6s' && !String(s.modelId).startsWith('htdemucs6s')) return false;
    return stemsForModel(s.modelId).every((n) => s.stems.some((/** @type {any} */ x) => x.name === n));
  }

  /** Every stem file of the manifest exists with `frames × 4` bytes. @param {SongManifest} m */
  async #stemFilesOk(m) {
    const p = this.#songs.paths(m.songId);
    const want = s16Bytes(m.frames, 2);
    try {
      const sizes = await Promise.all(m.separation.stems.map((st) => this.#opfs.fileSize(p.file(st.file))));
      return sizes.length > 0 && sizes.every((n) => n === want);
    } catch {
      return false;
    }
  }

  /** @param {SongManifest} m @param {string} policy */
  async #isComplete(m, policy) {
    return this.#stemsValid(m, policy) && await this.#stemFilesOk(m) && !!(await this.#songs.loadAnalysis(m.songId));
  }

  /**
   * Make the manifest agree with a valid analysis.json when a job that was interrupted or failed left another
   * status; the library would otherwise offer Resume for a song that has everything.
   * @param {SongManifest} m
   */
  async #repairAnalysisStatus(m) {
    if (m.analysis.status === 'done' || m.analysis.status === 'stage-a') return;
    const stageB = (await this.#songs.loadAnalysis(m.songId))?.stageB ?? 'pending';
    await this.#songs.patch(m.songId, { analysis: { status: stageB === 'pending' ? 'stage-a' : 'done', stageB, error: undefined } });
  }

  // ---- import / resume ------------------------------------------------------------------------------

  /** @param {Job} job */
  async #runImport(job) {
    const { signal } = job.ctrl;
    const songs = this.#songs;
    let bytes = /** @type {ArrayBuffer|null} */ (null);

    // 1. hash
    if (job.file) {
      this.#stage(job, 'hash', { state: 'running', value: null, label: 'Reading the file' });
      bytes = await job.file.arrayBuffer();
      throwIfAborted(signal);
      const id = await sha256Hex(bytes);
      throwIfAborted(signal);
      if (job.songId && id !== job.songId) throw new FileMismatchError(job.file.name, job.fileName);
      job.songId = id;
      this.#stage(job, 'hash', { state: 'done', label: fmtBytes(job.file.size) });
    } else {
      this.#stage(job, 'hash', { state: 'skipped', label: 'Not needed' });
    }
    const songId = /** @type {string} */ (job.songId);
    this.#dropFailed(songId);
    this.#hold(job);
    const paths = songs.paths(songId);
    let manifest = await songs.get(songId);
    if (manifest) {
      job.title = manifest.title;
      job.fileName ||= manifest.fileName;
    }
    const policy = this.#ctx.settings.get('modelPolicy') ?? 'auto';

    // Already complete (separated, valid analysis): nothing to do; stage-B gaps are repaired on open.
    if (manifest && await this.#isComplete(manifest, policy)) {
      await this.#repairAnalysisStatus(manifest);
      for (const s of ['decode', 'model', 'separate', 'analyze-a', 'analyze-b']) this.#stage(job, s, { state: 'skipped', label: 'Already done' });
      this.#stage(job, 'save', { state: 'done', label: 'Already on this computer' });
      return { songId, already: true };
    }

    // 2. decode (or read the saved mix: a resume never needs the original file)
    /** @type {Pcm|null} */ let pcm;
    let frames;
    if (manifest && await this.#mixOk(manifest)) {
      this.#stage(job, 'decode', { state: 'running', value: null, label: 'Reading the saved mix' });
      const buf = await this.#opfs.readFile(paths.mix);
      throwIfAborted(signal);
      frames = manifest.frames;
      pcm = pcmFromS16(buf, frames);
      this.#stage(job, 'decode', { state: 'done', label: 'From this computer' });
    } else {
      if (!job.file) throw new NeedsFileError(songId, manifest?.fileName ?? job.fileName);
      this.#stage(job, 'decode', { state: 'running', value: null, label: '' });
      const file = job.file;
      const d = await decodeFile(file, { bytes: /** @type {ArrayBuffer} */ (bytes), signal });
      bytes = null;
      throwIfAborted(signal);
      // Stems and analysis that belong to an earlier, lost mix are not trusted with a newly decoded one.
      await this.#opfs.remove([...paths.dir, 'stems'], { recursive: true }).catch(() => {});
      await this.#opfs.remove([...paths.dir, 'analysis'], { recursive: true }).catch(() => {});
      await this.#opfs.writeFile(paths.mix, d.s16);
      // No abort check between the mix and the manifest: from here on the song can always be resumed.
      manifest = await songs.create({
        songId, fileName: file.name, fileSize: file.size, fileType: file.type ?? '', frames: d.frames,
        source: { sampleRate: d.sourceRate, channels: d.sourceChannels },
        ...(manifest ? { title: manifest.title, user: manifest.user } : {}),
      }, { replace: true }); // a manifest that exists but could not be read is replaced too
      job.title = /** @type {SongManifest} */ (manifest).title;
      pcm = d.pcm;
      frames = d.frames;
      if (!this.#persistAsked) {
        this.#persistAsked = true;
        this.#opfs.persist().catch(() => {});
      }
      this.#stage(job, 'decode', { state: 'done', label: `${Math.round(d.durationS)} s · ${d.sourceRate / 1000} kHz` });
      this.refreshLibrary(); // the row appears, marked as importing
      throwIfAborted(signal);
    }
    manifest = /** @type {SongManifest} */ (manifest);

    // What is left (§4.7)
    const needSep = !(this.#stemsValid(manifest, policy) && await this.#stemFilesOk(manifest));
    const needA = !(await songs.loadAnalysis(songId));

    // 3. model: fresh workers for this job
    /** @type {any} */ let init = null;
    if (needSep) {
      this.#stage(job, 'model', { state: 'running', value: null, label: 'Checking for the model' });
      job.sep = this.#workers.freshWorker('separation');
      let downloaded = false;
      init = await job.sep.call(OP.SEP_INIT, { policy, modelSource: modelSource() }, {
        signal,
        onEvent: (/** @type {any} */ d) => {
          if (d?.phase !== 'download') return;
          downloaded = true;
          this.#stage(job, 'model', { state: 'running', value: d.loaded, max: d.total || 1, label: `${fmtBytes(d.loaded)} of ${fmtBytes(d.total)}` }, { throttle: true });
        },
      });
      throwIfAborted(signal);
      const name = /** @type {any} */ (MODEL_NAMES)[init.modelId] ?? init.modelId;
      this.#stage(job, 'model', {
        state: 'done',
        label: `${downloaded ? 'Downloaded' : 'Ready'}: ${name} on ${init.backend === 'webgpu' ? 'the graphics processor' : 'the CPU'}`,
      });
      const prior = manifest.separation;
      manifest = await songs.patch(songId, {
        separation: {
          status: 'running', modelId: init.modelId, modelSha256: /** @type {any} */ (MODELS)[init.modelId]?.sha256 ?? null, backend: init.backend,
          error: undefined,
          ...(prior.modelId !== init.modelId ? { stems: [], segmentsDone: 0, segments: 0, seconds: null, rtf: null } : {}),
        },
      });
    } else {
      this.#stage(job, 'model', { state: 'skipped', label: 'Not needed' });
    }
    job.an = this.#workers.freshWorker('analysis');
    await job.an.call(OP.AN_INIT, { modelSource: modelSource(), numThreads: init?.backend === 'wasm' ? 2 : 4 }, { signal });
    throwIfAborted(signal);

    // 4. separate ∥ analyze-a. Only the two tasks hold the decoded mix from here on, so it is released
    // as soon as both have finished (§5.1 step 6), before stage B.
    const parallel = Promise.allSettled([
      needSep ? this.#separate(job, init, manifest, /** @type {Pcm} */ (pcm), frames, policy) : Promise.resolve(this.#stage(job, 'separate', { state: 'skipped', label: 'Already done' })),
      needA ? this.#stageA(job, manifest, /** @type {Pcm} */ (pcm), frames) : Promise.resolve(this.#stage(job, 'analyze-a', { state: 'skipped', label: 'Already done' })),
    ]);
    pcm = null;
    const [sr, ar] = await parallel;
    throwIfAborted(signal);
    for (const r of [sr, ar]) if (r.status === 'rejected') throw r.reason;
    const sepRes = needSep ? /** @type {PromiseFulfilledResult<any>} */ (sr).value : null;

    // 5. analyze-b (the separation worker is already gone)
    manifest = await songs.get(songId);
    const b = await this.#stageBIfNeeded(job, /** @type {SongManifest} */ (manifest), needSep);
    this.#workers.terminateWorker('analysis');
    job.an = null;

    // 6. save
    this.#stage(job, 'save', { state: 'running', value: null, label: '' });
    await this.refreshLibrary();
    this.#stage(job, 'save', { state: 'done', label: '' });
    return {
      songId,
      stageB: b.stageB,
      ...(b.stageB === 'failed' ? { warning: 'chords and jump points are missing' } : {}),
      separation: sepRes ? {
        modelId: sepRes.modelId, backend: sepRes.backend, segments: sepRes.segments, segmentsRun: sepRes.segmentsRun,
        firstSegment: sepRes.firstSegment, resumed: sepRes.resumed, rtf: sepRes.rtf, seconds: sepRes.seconds,
      } : null,
    };
  }

  /**
   * The separation of an import or resume, streaming stems into OPFS (§5.1 step 4). Re-runs once on the
   * WASM path after a gpu-mismatch (§5.2 step 2). Terminates the separation worker when it ends.
   * @param {Job} job @param {any} init sep/init result @param {SongManifest} manifest @param {Pcm} pcm
   * @param {number} frames @param {string} policy
   */
  async #separate(job, init, manifest, pcm, frames, policy) {
    const { signal } = job.ctrl;
    const songId = manifest.songId;
    const paths = this.#songs.paths(songId);
    let modelId = init.modelId;
    this.#stage(job, 'separate', { state: 'running', value: 0, max: 1, label: 'Starting' });
    const onEvent = (/** @type {any} */ d) => this.#onSepProgress(job, d);
    const args = (/** @type {string} */ id, /** @type {boolean} */ resume) => ({
      songId, modelId: id, frames, pcm, paths: { stems: paths.stems(id), progress: paths.progress(id) }, resume,
    });
    /** @type {any} */ let res;
    try {
      await this.#applyThrottle(job);
      try {
        // resume: true is safe on a fresh song (no progress.json → a fresh run).
        res = await /** @type {RpcClient} */ (job.sep).call(OP.SEP_SEPARATE, args(modelId, true), { signal, onEvent });
      } catch (e) {
        if (!(/** @type {any} */ (e)?.name === 'GpuMismatchError' || /** @type {any} */ (e)?.reason === 'gpu-mismatch')) throw e;
        console.warn('import: the graphics processor gave a different result on the check run; separating again on the CPU', e);
        await this.#songs.patch(songId, { separation: { status: 'failed', error: 'gpu-mismatch' } });
        this.#stage(job, 'separate', { state: 'running', value: 0, max: 1, label: 'The graphics processor gave inconsistent results; separating again on the CPU' });
        job.sep = this.#workers.freshWorker('separation');
        const init2 = await job.sep.call(OP.SEP_INIT, { policy, modelSource: modelSource(), backend: 'wasm' }, { signal, onEvent });
        modelId = init2.modelId;
        await this.#songs.patch(songId, {
          separation: { status: 'running', modelId, modelSha256: /** @type {any} */ (MODELS)[modelId]?.sha256 ?? null, backend: init2.backend, error: undefined },
        });
        await this.#applyThrottle(job);
        res = await job.sep.call(OP.SEP_SEPARATE, args(modelId, false), { signal, onEvent });
      }
    } catch (e) {
      const cancelled = isAbort(e) && signal.aborted;
      await this.#songs.patch(songId, {
        separation: {
          status: cancelled ? 'cancelled' : 'failed', segmentsDone: Math.min(job.segDone, job.segTotal), segments: job.segTotal,
          error: cancelled ? undefined : messageOf(e),
        },
      }).catch((/** @type {unknown} */ err) => console.warn('import: could not record the separation state', err));
      this.#stage(job, 'separate', { state: cancelled ? 'cancelled' : 'failed', label: cancelled ? 'Cancelled' : messageOf(e) });
      throw e;
    } finally {
      // Its WASM heap never shrinks (§5.1 step 5): the worker goes as soon as the separation ends.
      if (job.sep) this.#workers.terminateWorker('separation');
      job.sep = null;
    }
    const stems = stemsForModel(res.modelId).map((name) => ({ name, file: `stems/${res.modelId}/${name}.s16` }));
    await this.#songs.patch(songId, {
      separation: {
        status: 'done', modelId: res.modelId, modelSha256: /** @type {any} */ (MODELS)[res.modelId].sha256, backend: res.backend, stems,
        segmentsDone: res.segments, segments: res.segments, seconds: res.seconds ?? null, rtf: res.rtf ?? null, error: undefined,
      },
    });
    await this.#removeOtherStems(songId, res.modelId);
    this.#stage(job, 'separate', {
      state: 'done',
      label: `${stems.length} stems · ${typeof res.rtf === 'number' ? `${(1 / Math.max(res.rtf, 1e-6)).toFixed(1)}× real time` : ''}`,
    });
    return res;
  }

  /** @param {Job} job @param {any} d sep/progress */
  #onSepProgress(job, d) {
    const st = job.stages.separate;
    switch (d?.phase) {
      case 'download':
        this.#stage(job, 'separate', { state: 'running', value: d.loaded, max: d.total || 1, label: `Downloading the model: ${fmtBytes(d.loaded)} of ${fmtBytes(d.total)}` }, { throttle: true, phase: d.phase });
        break;
      case 'parity':
        this.#stage(job, 'separate', { state: 'running', value: d.segment, max: d.segments || 1, label: 'Checking the graphics processor (first use only)' }, { phase: d.phase });
        break;
      case 'prepare':
        job.segTotal = d.segments ?? job.segTotal;
        job.segDone = d.segment ?? job.segDone;
        this.#stage(job, 'separate', { state: 'running', value: job.segDone, max: job.segTotal || 1, label: 'Preparing' }, { phase: d.phase });
        break;
      case 'separate': {
        job.segDone = d.segment;
        job.segTotal = d.segments;
        const eta = Number.isFinite(d.etaS) && d.segment < d.segments ? ` · ${fmtEta(d.etaS)}` : '';
        this.#stage(job, 'separate', { state: 'running', value: d.segment, max: d.segments, label: `Segment ${d.segment} of ${d.segments}${eta}` }, { phase: d.phase });
        break;
      }
      case 'paused':
        this.#stage(job, 'separate', { state: 'paused', value: st.value, label: 'Paused while the song plays' }, { phase: d.phase });
        break;
      case 'spot-check':
        this.#stage(job, 'separate', { state: 'running', label: 'Checking the result' }, { phase: d.phase });
        break;
      case 'finalize':
        this.#stage(job, 'separate', { state: 'running', value: d.segments ?? st.max, max: d.segments ?? st.max, label: 'Finishing' }, { phase: d.phase });
        break;
      default:
        break;
    }
  }

  /** Remove stem folders of other models (an earlier policy or a failed model) after a separation. */
  async #removeOtherStems(/** @type {string} */ songId, /** @type {string} */ keep) {
    const dir = [...this.#songs.paths(songId).dir, 'stems'];
    try {
      for (const e of await this.#opfs.list(dir)) {
        if (e.kind === 'directory' && e.name !== keep) await this.#opfs.remove([...dir, e.name], { recursive: true });
      }
    } catch (e) {
      console.warn('import: could not remove old stems', e);
    }
  }

  /**
   * Stage A in the job's analysis worker (§5.1 step 4); stores `analysis.status = 'stage-a'`.
   * @param {Job} job @param {SongManifest} manifest @param {Pcm} pcm @param {number} frames
   */
  async #stageA(job, manifest, pcm, frames) {
    const { signal } = job.ctrl;
    const songId = manifest.songId;
    const paths = this.#songs.paths(songId);
    job.anStage = 'analyze-a';
    this.#stage(job, 'analyze-a', { state: 'running', value: 0, max: 1, label: '' });
    await this.#songs.patch(songId, { analysis: { status: 'running', error: undefined } });
    try {
      const a = await /** @type {RpcClient} */ (job.an).call(OP.AN_STAGE_A, {
        songId, pcm, frames, dir: paths.analysisDir, user: manifest.user,
      }, { signal, onEvent: (/** @type {any} */ d) => this.#onAnProgress(job, d, 'analyze-a') });
      await this.#songs.patch(songId, { analysis: { status: 'stage-a', stageB: 'pending', error: undefined } });
      this.refreshLibrary(); // tempo and sections can show already
      const bpm = a?.tempo?.songBpm;
      this.#stage(job, 'analyze-a', { state: 'done', label: `${Number.isFinite(bpm) ? fmtBpm(bpm) : ''}${a?.sections?.length ? ` · ${a.sections.length} sections` : ''}` });
      return a;
    } catch (e) {
      const cancelled = isAbort(e) && signal.aborted;
      await this.#songs.patch(songId, { analysis: cancelled ? { status: 'none' } : { status: 'failed', error: messageOf(e) } })
        .catch((/** @type {unknown} */ err) => console.warn('import: could not record the analysis state', err));
      this.#stage(job, 'analyze-a', { state: cancelled ? 'cancelled' : 'failed', label: cancelled ? 'Cancelled' : messageOf(e) });
      throw e;
    }
  }

  /**
   * an/progress → the analyze-a or analyze-b stage (downloads go to the stage that is running).
   * @param {Job} job @param {any} d @param {'analyze-a'|'analyze-b'|null} fixed
   */
  #onAnProgress(job, d, fixed) {
    if (!d || d.info) return; // the final diagnostics event of stage A / regrid
    let id = fixed;
    if (!id) {
      // an/regrid runs stage A's grid and then stage B in one call.
      if (AN_B_STEPS.includes(d.stage) && job.anStage === 'analyze-a') {
        job.anStage = 'analyze-b';
        this.#stage(job, 'analyze-a', { state: 'done', label: 'Beat grid rebuilt' });
      }
      id = /** @type {any} */ (job.anStage);
    }
    const stageId = /** @type {'analyze-a'|'analyze-b'} */ (id);
    if (d.stage === 'download') {
      const what = /** @type {any} */ (MODEL_LABELS)[d.model] ?? 'a model';
      this.#stage(job, stageId, { state: 'running', value: d.value, max: d.max || 1, label: `Downloading ${what}: ${fmtBytes(d.value)} of ${fmtBytes(d.max)}` }, { throttle: true });
      return;
    }
    const steps = stageId === 'analyze-a' ? AN_A_STEPS : AN_B_STEPS;
    const i = steps.indexOf(d.stage);
    if (i < 0) return;
    const frac = d.max > 0 ? Math.min(1, d.value / d.max) : 0;
    const overall = (i + frac) / steps.length;
    this.#stage(job, stageId, { state: 'running', value: overall, max: 1, label: `${AN_LABELS[/** @type {keyof typeof AN_LABELS} */ (d.stage)]} · ${fmtPct(overall)}` }, { throttle: true });
  }

  /**
   * Run stage B unless the analysis already has it for these stems (§5.1 step 5).
   * @param {Job} job @param {SongManifest} m @param {boolean} separatedNow
   * @returns {Promise<{ stageB: string, followerRef: object|null }>}
   */
  async #stageBIfNeeded(job, m, separatedNow) {
    const a = await this.#songs.loadAnalysis(m.songId);
    const needB = separatedNow || m.analysis.stageB !== 'done' || a?.stageB !== 'done' || a?.inputs?.stemsModelId !== m.separation.modelId;
    if (!needB) {
      this.#stage(job, 'analyze-b', { state: 'skipped', label: 'Already done' });
      return { stageB: 'done', followerRef: null };
    }
    return this.#stageB(job, m);
  }

  /**
   * The instrument stem a job builds the follower reference and part rates for (D28): the stem the caller
   * gave, when the song's model has it, otherwise the stem of Settings → Your instrument. It is resolved
   * once, when the job first needs it, and kept on the job, so every step of one job (stage B, the
   * follower-reference check after it, `an/follower-ref`) uses the same stem even when the setting changes
   * while the job runs.
   * @param {Job} job @param {any} modelId the song's separation model
   * @returns {StemName}
   */
  #jobStem(job, modelId) {
    if (job.stem && stemsForModel(modelId).includes(job.stem)) return job.stem;
    const instrument = normalizeInstrument(this.#ctx.settings.get('instrument')) ?? 'guitar';
    job.stem = instrumentStem(modelId, instrument);
    return job.stem;
  }

  /**
   * an/stage-b for the job's stem. A failure does not fail the job (playback works; navigation and Follow
   * degrade, §5.1).
   * @param {Job} job @param {SongManifest} m
   * @returns {Promise<{ stageB: string, followerRef: any }>}
   */
  async #stageB(job, m) {
    const { signal } = job.ctrl;
    const songId = m.songId;
    const modelId = /** @type {any} */ (m.separation.modelId);
    const paths = this.#songs.paths(songId);
    const stem = this.#jobStem(job, modelId);
    job.anStage = 'analyze-b';
    this.#stage(job, 'analyze-b', { state: 'running', value: 0, max: 1, label: '' });
    await this.#songs.patch(songId, { analysis: { stageB: 'running' } });
    try {
      const r = await /** @type {RpcClient} */ (job.an).call(OP.AN_STAGE_B, {
        songId, modelId, stem, stemPaths: paths.stems(modelId), frames: m.frames, dir: paths.analysisDir,
      }, { signal, onEvent: (/** @type {any} */ d) => this.#onAnProgress(job, d, 'analyze-b') });
      await this.#songs.patch(songId, (/** @type {SongManifest} */ cur) => ({
        analysis: { status: 'done', stageB: 'done', error: undefined },
        followerRefs: mergeFollowerRefs(cur.followerRefs, r?.followerRef ?? null),
      }));
      const key = r?.key ? `${['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'][r.key.tonic]} ${r.key.mode}` : '';
      this.#stage(job, 'analyze-b', { state: 'done', label: key ? `Key: ${key}` : '' });
      return { stageB: 'done', followerRef: r?.followerRef ?? null };
    } catch (e) {
      if (isAbort(e) && signal.aborted) {
        await this.#songs.patch(songId, { analysis: { status: 'stage-a', stageB: 'pending' } }).catch(() => {});
        this.#stage(job, 'analyze-b', { state: 'cancelled', label: 'Cancelled' });
        throw e;
      }
      console.warn('import: stage B failed; the song plays without chords and jump points', e);
      await this.#songs.patch(songId, { analysis: { status: 'done', stageB: 'failed', error: messageOf(e) } })
        .catch((/** @type {unknown} */ err) => console.warn('import: could not record the stage-B state', err));
      this.#stage(job, 'analyze-b', { state: 'failed', label: `Failed: ${messageOf(e)}` });
      emit(this.#ctx.bus, EV.ERROR, {
        message: `Chords, key and jump points could not be found for “${job.title}”. The song plays; Session Musician tries again when you open it.`,
        detail: e instanceof Error ? e : String(e),
        fatal: false,
      });
      return { stageB: 'failed', followerRef: null };
    }
  }

  // ---- repair and regrid -----------------------------------------------------------------------------

  /**
   * Common start of repair/regrid: hold the song, check it is separated, start a 4-thread analysis worker.
   * @param {Job} job
   */
  async #analysisJobStart(job) {
    const { signal } = job.ctrl;
    const songId = /** @type {string} */ (job.songId);
    this.#hold(job);
    const m = await this.#songs.get(songId);
    if (!m) throw Object.assign(new Error(`song ${songId} does not exist`), { name: 'NotFoundError' });
    job.title = m.title;
    if (m.separation.status !== 'done' || !m.separation.modelId) throw new Error('the song is not separated yet; resume its import first');
    for (const s of ['hash', 'decode', 'model', 'separate']) this.#stage(job, s, { state: 'skipped', label: 'Not needed' });
    job.an = this.#workers.freshWorker('analysis');
    await job.an.call(OP.AN_INIT, { modelSource: modelSource(), numThreads: 4 }, { signal });
    throwIfAborted(signal);
    return m;
  }

  /** @param {Job} job */
  async #runRepair(job) {
    const { signal } = job.ctrl;
    let m = await this.#analysisJobStart(job);
    const songId = m.songId;
    const modelId = /** @type {any} */ (m.separation.modelId);
    const paths = this.#songs.paths(songId);
    /** @type {string[]} */ const ran = [];
    let a = await this.#songs.loadAnalysis(songId);
    if (!a) {
      if (!(await this.#mixOk(m))) throw new NeedsFileError(songId, m.fileName);
      const pcm = pcmFromS16(await this.#opfs.readFile(paths.mix), m.frames);
      throwIfAborted(signal);
      a = await this.#stageA(job, m, pcm, m.frames);
      ran.push('stage-a');
      m = /** @type {SongManifest} */ (await this.#songs.get(songId));
    } else {
      this.#stage(job, 'analyze-a', { state: 'skipped', label: 'Already done' });
    }
    let b = { stageB: m.analysis.stageB, followerRef: /** @type {any} */ (null) };
    // No stem term (D28): stage B is a property of the song, and an instrument change needs only the
    // follower reference below.
    const needB = ran.length > 0 || m.analysis.stageB !== 'done' || a?.stageB !== 'done' || a?.inputs?.stemsModelId !== modelId;
    if (needB) {
      b = await this.#stageB(job, m);
      ran.push('stage-b');
    } else {
      this.#stage(job, 'analyze-b', { state: 'skipped', label: 'Already done' });
    }
    m = /** @type {SongManifest} */ (await this.#songs.get(songId));
    a = await this.#songs.loadAnalysis(songId);
    const stem = this.#jobStem(job, modelId);
    if (followerRefMissing(m, a, stem) && b.stageB === 'done' && !ran.includes('stage-b')) {
      this.#stage(job, 'analyze-b', { state: 'running', value: null, label: 'Preparing Follow mode' });
      const r = await /** @type {RpcClient} */ (job.an).call(OP.AN_FOLLOWER_REF, {
        songId, modelId, stem, stemPaths: paths.stems(modelId), frames: m.frames, sr: SAMPLE_RATE, dir: paths.analysisDir,
      }, { signal, onEvent: (/** @type {any} */ d) => this.#onAnProgress(job, d, 'analyze-b') });
      await this.#songs.patch(songId, (/** @type {SongManifest} */ cur) => ({ followerRefs: mergeFollowerRefs(cur.followerRefs, r.followerRef) }));
      b.followerRef = r.followerRef;
      ran.push('follower-ref');
      this.#stage(job, 'analyze-b', { state: 'done', label: '' });
    }
    this.#stage(job, 'save', { state: 'done', label: '' });
    return { songId, stageB: b.stageB, followerRef: b.followerRef, ran };
  }

  /** @param {Job} job */
  async #runRegrid(job) {
    const { signal } = job.ctrl;
    const m = await this.#analysisJobStart(job);
    const songId = m.songId;
    const modelId = /** @type {any} */ (m.separation.modelId);
    const paths = this.#songs.paths(songId);
    if (!(await this.#mixOk(m))) throw new NeedsFileError(songId, m.fileName);
    if (await this.#opfs.fileSize(paths.beatLogits) === null) {
      // No cached logits (stage A never finished): a full stage A with the user's grid edits, then stage B.
      const pcm = pcmFromS16(await this.#opfs.readFile(paths.mix), m.frames);
      throwIfAborted(signal);
      const a = await this.#stageA(job, m, pcm, m.frames);
      const b = await this.#stageB(job, /** @type {SongManifest} */ (await this.#songs.get(songId)));
      this.#stage(job, 'save', { state: 'done', label: '' });
      return { songId, stageB: b.stageB, followerRef: b.followerRef, beats: a.beats.length };
    }
    job.anStage = 'analyze-a';
    this.#stage(job, 'analyze-a', { state: 'running', value: null, label: 'Rebuilding the beat grid' });
    // No 'running' in the manifest: the old analysis stays valid until the worker replaces it as its last step, so
    // a page that closes meanwhile leaves a song that still plays.
    /** @type {any} */ let r;
    try {
      r = await /** @type {RpcClient} */ (job.an).call(OP.AN_REGRID, {
        songId, dir: paths.analysisDir, modelId, stem: this.#jobStem(job, modelId), stemPaths: paths.stems(modelId), frames: m.frames, mixPath: paths.mix, user: m.user,
      }, { signal, onEvent: (/** @type {any} */ d) => this.#onAnProgress(job, d, null) });
    } catch (e) {
      const cancelled = isAbort(e) && signal.aborted;
      this.#stage(job, job.anStage, { state: cancelled ? 'cancelled' : 'failed', label: cancelled ? 'Cancelled' : messageOf(e) });
      throw e;
    }
    await this.#songs.patch(songId, (/** @type {SongManifest} */ cur) => ({
      analysis: { status: 'done', stageB: 'done', error: undefined },
      followerRefs: mergeFollowerRefs(cur.followerRefs, r.followerRef ?? null),
    }));
    this.#stage(job, 'analyze-a', { state: 'done', label: `${r.beats?.length ?? 0} beats` });
    this.#stage(job, 'analyze-b', { state: 'done', label: '' });
    this.#stage(job, 'save', { state: 'done', label: '' });
    return { songId, stageB: 'done', followerRef: r.followerRef ?? null, beats: r.beats?.length ?? 0 };
  }
}

/**
 * Feature entry point (js/features.js): registers `ctx.services.importer`, wires `#song-file` and the
 * `#import` drop target, and writes `store.library`.
 * @param {AppContext} ctx
 */
export async function install(ctx) {
  const pipeline = new ImportPipeline(ctx);
  /** @type {any} */ (ctx.services).importer = pipeline;
  if (typeof document !== 'undefined') pipeline.attach(document);
  await pipeline.refreshLibrary();
}
