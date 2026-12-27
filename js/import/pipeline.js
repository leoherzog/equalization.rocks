// Import pipeline: the §5.1 stage machine and the FIFO job queue (ARCHITECTURE.md §2.9, §5.1, §4.7).
//
//   hash → decode → model → (separate ∥ analyze-a) → analyze-b → save
//
// A phone or tablet (`limits.light`) does one heavy thing at a time, in one worker with one heap: `importPlan()` gives the
// order, and js/import/lifecycle.js says when a step may run. There the song goes through `mix.s16`, never as floats
// between threads, and a picked file is first copied to the inbox (js/import/inbox.js). There the chords come from the full
// mix first, so that the song can be played while it is separated, or without its stems when nothing separates it
// (`separation.status: 'skipped'`).
//
// Every job that needs a separation or analysis worker runs from one FIFO queue, one at a time, because
// each job gets fresh worker instances (ORT fixes its WASM thread count once per worker and WASM memory
// never shrinks, §2.2) and terminates them when it ends. Job kinds:
// - `import`  (importFile): a picked or dropped file. The song id is the SHA-256 of its bytes. A song that
//             is already complete finishes at once; an incomplete one is resumed from what is on disk.
// - `resume`  (resume): continue a song from `mix.s16` and `progress.json`; the original file is needed
//             only when `mix.s16` is missing (it is then checked against the song id).
// - `repair`  (repair): stage B and/or the follower reference of a separated song (SongSession calls it on open).
// - `regrid`  (regrid): `an/regrid` with the manifest's grid edits; also of a song that plays as one full mix.
// - `task`    (exclusive): any other worker job (self-tests, benchmarks) that must not overlap an import.
// Stage B, `an/regrid` and `an/follower-ref` build the follower reference and part rates of one stem, the
// player's (D28): the job's `stem` when the caller gives one the model has, otherwise the stem of
// Settings → Your instrument, resolved once per job (#jobStem). The seam backing does not depend on it,
// so an instrument change never needs stage B: a repair then runs only `an/follower-ref` for that stem.
// While a job holds a song, `songs.setBusy(songId, true)` keeps it from being deleted; Delete and "Clear the
// stem cache" cancel the job first and wait until it has closed its files (cancel/cancelSong/cancelAll).
//
// On a desktop the separation pauses between segments while the transport is in `count-in` or `playing` and
// `settings.pauseSeparationWhilePlaying` is on (`sep/throttle`, §3.1).
//
// Store paths written here: `imports` (one entry per queued, running or failed job) and `library`.
// Bus events: EV.IMPORT_PROGRESS, EV.IMPORT_DONE, EV.IMPORT_FAILED (a cancel is an IMPORT_FAILED with
// `cancelled: true`). The manifest is written only through `ctx.services.songs` (§2.5).
// No DOM or worker access at import time.

import { audioAccept } from '../../shared/accept.js';
import { clearKills, lastKill } from '../../shared/attempts.js';
import { getDevice, LIMITS } from '../../shared/device.js';
import { heapOwner, setHeapOwner, withHeavyLock } from '../../shared/heavy-lock.js';
import { WARM, paceOf, timeLeft } from '../../shared/pace.js';
import { LS, SAMPLE_RATE } from '../contracts/constants.js';
import { EV, emit } from '../contracts/events.js';
import { MODELS, modelSource } from '../contracts/models.js';
import { OP, WORKER } from '../contracts/messages.js';
import { stemsForModel, instrumentStem } from '../contracts/stems.js';
import { mergeFollowerRefs, followerRefMissing, normalizeInstrument } from '../contracts/instruments.js';
import { holdsLock, onLockAsked } from '../lock.js';
import * as separationPolicy from '../separation/policy.js';
import { sha256Hex } from '../storage/hash.js';
import { deleteModel, isNoFile, missingModels } from '../storage/model-cache.js';
import * as realOpfs from '../storage/opfs.js';
import { s16Bytes } from '../storage/pcm-file.js';
import { NO_ANALYSIS } from '../storage/song-store.js';
import { freshWorker, getWorker, terminateWorker } from '../util/worker-pool.js';
import { fmtBpm, fmtBytes, fmtPct } from '../ui/format.js';
import { checkLength, decodeFile, isAudioFile, pcmFromS16 } from './decode.js';
import { Inbox } from './inbox.js';
import { awakeWhilePicking, Lifecycle, PLAYING } from './lifecycle.js';

/** @typedef {import('../contracts/types.js').AppContext} AppContext */
/** @typedef {import('../contracts/types.js').SongManifest} SongManifest */
/** @typedef {import('../contracts/types.js').Pcm} Pcm */
/** @typedef {import('../contracts/types.js').RpcClient} RpcClient */
/** @typedef {import('../contracts/types.js').StemName} StemName */
/** @typedef {import('../contracts/types.js').ModelId} ModelId */
/** @typedef {import('../contracts/types.js').SepRung} SepRung */
/** @typedef {import('./inbox.js').InboxEntry} InboxEntry */
/** @typedef {'import'|'resume'|'repair'|'regrid'|'task'} JobKind */
/** @typedef {'queued'|'running'|'cancelling'|'done'|'failed'|'cancelled'} JobStatus */
/** @typedef {'waiting'|'running'|'paused'|'done'|'skipped'|'failed'|'cancelled'} StageState */
/** @typedef {{ state: StageState, value: number|null, max: number, label: string }} StageInfo  value null = indeterminate */

/** The §5.1 stage ids, in order (the `li[data-stage]` values of `#tpl-import-job`). */
export const STAGES = Object.freeze(['hash', 'decode', 'model', 'separate', 'analyze-a', 'analyze-b', 'save']);

/** Display names of the separation models. */
export const MODEL_NAMES = Object.freeze({ htdemucs6s: 'HTDemucs', htdemucs6s_full: 'HTDemucs', scnet4: 'SCNet' });

/** Stage announcements (stage changes are announced, percentages are not). */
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

/** What an analysis needs, and what is left of it after stage A. @type {ModelId[]} */
const CHORD_MODELS = ['chordmini', 'cqtplan'];
/** @type {ModelId[]} */
const ANALYSIS_MODELS = ['beatthis', 'linkseg', ...CHORD_MODELS];
/** Limits of LinkSeg that no song meets: the sections come from Foote's method, which needs no model. */
const NO_LINKSEG = Object.freeze({ whole: 0, window: 0, hop: 0 });

/** Why an import on a phone waits (js/import/lifecycle.js). */
const PAUSED = Object.freeze({
  lock: 'Paused', repair: 'Paused for the open song', asked: 'Waiting for the Mixer',
  tab: 'Waiting for another tab. Close it to go on here.', playing: 'Paused while you play',
  open: 'Paused while a song is open', hidden: 'Paused in the background',
});
const PLAY_MIX = 'You can play the full mix now: press Play beside the song.';
export const CANNOT_SPLIT = 'This device does not separate songs by itself.';
const OUT_OF_MEMORY = 'This device ran out of memory while splitting.';
const NEW_TAB = 'Close this tab and open the site again, then press Resume.';

/** Minimum interval between two progress publications of one stage (download and segment events). */
const PUBLISH_MS = 150;
/** How long a cancelled job may take to settle before its workers are terminated. */
const CANCEL_GRACE_MS = 20000;
/** The same where the page gets no second worker: it is ended only when the longest segment would be over. */
const CANCEL_GRACE_ONLY_WORKER_MS = 120000;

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

/**
 * The steps of an import, in order; the names are those of the functions in `#runImport`. A desktop separates and analyses
 * side by side in two workers. A device with little memory does one thing after the other, so that all of it fits into
 * the heap of one worker; only a download runs beside the analysis.
 * @param {{ tier: import('../../shared/device.js').Tier, needSep: boolean, needA: boolean }} o
 * @returns {string[]}
 */
export function importPlan({ tier, needSep, needA }) {
  const both = needSep && needA;
  const steps = LIMITS[tier].light
    ? ['decode', 'ask-download', needA && (both ? 'fetch+stage-a' : 'stage-a'), needSep && 'mix-chords', needSep && 'separate', 'stage-b']
    : ['decode', needSep && 'model', 'analysis-worker', both ? 'separate+stage-a' : needSep ? 'separate' : needA && 'stage-a', 'stage-b'];
  return /** @type {string[]} */ (steps.filter(Boolean));
}

/**
 * The size of the missing files that a way to go on needs.
 * @param {ModelId[]} missing @param {SepRung|null} way null when nothing is separated @param {(rung: SepRung) => ModelId} modelForRung
 */
const missingBytes = (missing, way, modelForRung) => missing
  .filter((id) => ANALYSIS_MODELS.includes(id) || (way && id === modelForRung(way)))
  .reduce((sum, id) => sum + MODELS[id].bytes, 0);

/**
 * The question before the first download: the ways to go on, each with the size of its missing files.
 * @param {{ missing: ModelId[], rung: SepRung|null, ways: (SepRung|null)[], modelForRung: (rung: SepRung) => ModelId }} o
 *  rung: the way without a question; ways: those that fit on the disk
 * @returns {{ rung: SepRung|null, bytes: number, label: string, hint?: string }[]|null} null when `rung` fits and has all its files
 */
export function downloadQuestion({ missing, rung, ways, modelForRung }) {
  if (ways.includes(rung) && !missingBytes(missing, rung, modelForRung)) return null;
  return ways.map((way) => {
    const bytes = missingBytes(missing, way, modelForRung);
    const name = way === 'cpu6' ? 'Six stems' : way === 'cpu4' ? 'Four stems' : rung ? 'Full mix only' : 'Continue';
    const label = `${name}${bytes ? ` (${fmtBytes(bytes)})` : ''}`;
    return { rung: way, bytes, label, ...(way === 'cpu4' && { hint: 'Guitar and piano stay together in Other.' }) };
  });
}

/** Write a file above 1 MB in the io worker. @param {string[]} path @param {ArrayBuffer|Blob} data */
const writeInWorker = (path, data) => (data instanceof ArrayBuffer
  ? getWorker(WORKER.IO).call(OP.IO_WRITE, { path, buffer: data }, { transfer: [data] })
  : getWorker(WORKER.IO).call(OP.IO_WRITE, { path, file: data }));

/** @param {unknown} e */
const isAbort = (e) => /** @type {any} */ (e)?.name === 'AbortError';
/** Whether the job makes a song, and does not work for one that is there. @param {{ kind: JobKind }} job */
const isWhole = ({ kind }) => kind === 'import' || kind === 'resume';
/** @param {unknown} e */
const messageOf = (e) => (e instanceof Error ? e.message : String(e ?? 'Unknown error'));
/** @param {string} message */
const abortError = (message = 'Cancelled') => new DOMException(message, 'AbortError');
/** @param {string} name */
const titleOf = (name) => String(name ?? '').replace(/\.[^./\\]*$/, '') || String(name ?? '');
/** @param {string|null} id */
const modelName = (id) => /** @type {any} */ (MODEL_NAMES)[id ?? ''] ?? id;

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
 *   received?: Promise<InboxEntry|null>, inbox?: InboxEntry|null, bytes?: ArrayBuffer[],
 *   waiting?: string|null, onWait?: (why: string|null) => void, idle?: boolean, note?: string, onSaved?: () => void, again?: boolean,
 *   question?: { text: string, options: NonNullable<ReturnType<typeof downloadQuestion>> }|null,
 *   answer?: (rung: SepRung|null) => void, pace?: { at: number, first: number, last: number[] }|null,
 *   promise: Promise<any>, resolve: (v: any) => void, reject: (e: any) => void,
 *   ended: Promise<void>, end: () => void, startedAt: number,
 * }} Job  again: "Try again" for the bars of a song that plays without them
 */

/**
 * What one import knows; `#runImport` makes it and its steps fill it in.
 * @typedef {{
 *   songId: string, policy: string, mixOk: boolean, manifest: SongManifest|null, frames: number, pcm: Pcm|null, init: any,
 *   rung: SepRung|null, needSep: boolean, needA: boolean, fetched: Promise<void>|null, separated: any, stageB: string|null,
 *   stop: AbortController, noChords: unknown, skipped: boolean,
 * }} ImportState
 *  mixOk: `mix.s16` was there already; pcm, init: desktop only. Phone or tablet only: rung; fetched, and stop that ends it;
 *  noChords: why the full mix gave none; skipped: nothing separates the song
 */

export class ImportPipeline extends EventTarget {
  /** @type {AppContext} */ #ctx;
  /** @type {any} */ #songs;
  /** @type {typeof realOpfs} */ #opfs;
  /** @type {{ freshWorker: typeof freshWorker, terminateWorker: typeof terminateWorker }} */ #workers;
  /** Throws when another tab runs Session Musician; the song store checks that itself. @type {() => void} */ #check;
  /** @type {(path: string[], data: ArrayBuffer|Blob) => Promise<unknown>} */ #write;
  /** @type {typeof missingModels} */ #missingModels;
  /** @type {any} js/separation/policy.js */ #policy;
  /** @type {import('../../shared/device.js').Device} */ #device = getDevice();
  /** On a phone or tablet: when a heavy step may run. @type {Lifecycle|null} */ #life = null;
  /** The worker of a phone or tablet. @type {RpcClient|null} */ #importWorker = null;
  /** @type {number|null} */ #threads = null;
  /** Its heap is full, and this page may not make another one: what the user reads then. @type {string|null} */ #heapFull = null;
  /** @type {Inbox} */ #inbox;
  /** Files that an earlier page, or a failed import, left in the inbox. @type {Map<string, InboxEntry>} */ #left = new Map();
  /** The song in whose import an earlier page died. @type {{ songId: string, step: string }|null} */ #killed = null;
  /** The analysis of the open song, while an import waits for it. @type {Promise<void>|null} */ #lent = null;
  /** Another tab takes over: the files stay for it. */ #leaving = false;
  /** @type {{ accepts(file: File): boolean, handle(file: File): unknown }[]} */ #handlers = [];
  /** @type {Job[]} */ #queue = [];
  /** @type {Job|null} */ #current = null;
  /** @type {Map<string, Job>} jobs that are queued, running or failed (not yet dismissed) */ #jobs = new Map();
  #paused = false;
  #persistAsked = false;
  /** @type {Promise<any>|null} */ #refreshing = null;
  #refreshAgain = false;
  /** @type {any} */ #refreshTimer = null;
  /** @type {{ songId: string, fileName: string, title: string } | null} */ #fileRequest = null;
  /** @type {{ input: HTMLInputElement|null, help: HTMLElement|null, card: HTMLElement|null, helpText: string, stayAwake?: () => () => void }} */
  #dom = { input: null, help: null, card: null, helpText: '' };

  /**
   * @param {AppContext} ctx needs `store`, `bus`, `settings`, `announce` and `services.songs`
   * @param {{ opfs?: typeof realOpfs, workers?: { freshWorker: typeof freshWorker, terminateWorker: typeof terminateWorker },
   *           write?: (path: string[], data: ArrayBuffer|Blob) => Promise<unknown>, mayWrite?: () => boolean,
   *           missing?: typeof missingModels, policy?: any, quietMs?: number }} [opts] stand-ins for tests
   */
  constructor(ctx, {
    opfs = realOpfs, workers = { freshWorker, terminateWorker }, write = writeInWorker, mayWrite = holdsLock,
    missing = missingModels, policy = separationPolicy, quietMs,
  } = {}) {
    super();
    this.#ctx = ctx;
    this.#songs = /** @type {any} */ (ctx.services).songs;
    if (!this.#songs) throw new Error('import: ctx.services.songs is missing (install js/storage/song-store.js first)');
    this.#opfs = opfs;
    this.#workers = workers;
    this.#check = () => { if (!mayWrite()) throw abortError('Another page runs Session Musician now'); };
    this.#write = async (path, data) => {
      this.#check();
      return write(path, data);
    };
    this.#missingModels = missing;
    this.#policy = policy;
    this.#inbox = new Inbox({ opfs, write: this.#write, check: this.#check });
    if (this.#device.limits.light) this.#life = new Lifecycle({ store: ctx.store, limits: this.#device.limits, quietMs });
    this.#paused = this.#wantPaused();
    ctx.store.subscribe('transport', () => this.#onTransport());
    ctx.settings.subscribe?.('pauseSeparationWhilePlaying', () => this.#onTransport());
    ctx.settings.subscribe?.('modelPolicy', () => {
      // The newer choice counts, also after a death in the separation.
      this.#choose(null);
      if (lastKill('import')?.step !== 'separation') return;
      clearKills('import');
      if (this.#killed?.step === 'separation') this.#killed = null;
      this.refreshLibrary();
    });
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

  /** Whether this device can separate songs. */
  get canSplit() {
    return !this.#life || this.#rung() !== null;
  }

  /**
   * Imports that wait for a tap: files in the inbox of a phone or tablet, and songs that are not finished. One that plays as
   * the full mix, because nothing separates it, is.
   * @returns {{ songId: string|null, inboxId: string|null, title: string, stage: string, killed: string|null, seconds?: number|null, lighter?: boolean }[]}
   *  stage: what comes next; killed: the step in which the page died; lighter: a lighter way to separate is left
   */
  resumable() {
    const files = [...this.#left.values()].filter((e) => ![...this.#jobs.values()].some((j) => j.inbox?.id === e.id && j.status !== 'failed'))
      .map((e) => ({ songId: null, inboxId: e.id, title: titleOf(e.name), stage: 'decode', killed: e.died ? 'decode' : null, seconds: e.seconds }));
    const songs = (this.#ctx.store.get('library') ?? [])
      .filter((/** @type {any} */ r) => (['failed', 'cancelled', 'incomplete'].includes(r.status) || r.error === NO_ANALYSIS)
        && !(r.skipped && r.mixReady) && !this.busy(r.songId))
      .map((/** @type {any} */ r) => ({
        songId: r.songId, inboxId: null, title: r.title, stage: r.stage, killed: this.#killed?.songId === r.songId ? this.#killed?.step ?? null : null,
        lighter: this.#killed?.songId === r.songId && this.#killed?.step === 'separation' && this.#rung() !== null,
      }));
    return [...files, ...songs];
  }

  /**
   * Go on with an import: a file in the inbox, a song that is not finished (with the lighter model after a death in the
   * separation), that was not separated or that has no bars, or a job that waits because a song is open, which is then
   * closed. Call from a user gesture.
   * @param {string} id songId, inboxId or jobId
   */
  async continueJob(id) {
    const job = [...this.#jobs.values()].find((j) => (j.id === id || j.songId === id) && j.status === 'running');
    if (job) {
      await this.#closeSong();
      return;
    }
    const entry = this.#left.get(id);
    if (entry?.died) return;
    if (entry) {
      const file = await this.#inbox.open(entry);
      this.#dropFailed((j) => j.inbox?.id === id);
      this.#enqueue(this.#newJob('import', { file, inbox: entry, received: Promise.resolve(entry), fileName: entry.name, title: titleOf(entry.name) }));
    } else if (await this.needsFile(id)) this.askForFile(id);
    else {
      const m = await this.#songs.get(id);
      const again = ['done', 'skipped'].includes(m.separation.status) && m.analysis.error === NO_ANALYSIS;
      if (again) {
        if (this.#ctx.store.get('song')?.songId === id) await this.#closeSong(); // it plays without its bars
      } else if (lastKill('import')?.step === 'separation' && (m.separation.status === 'skipped' || this.#killed?.songId === id) && !this.#rung()) {
        clearKills('import');
      }
      this.#killed = null;
      /** @type {Job} */ (this.#jobs.get(this.resume(id))).again = again;
    }
  }

  /** Forget a file in the inbox. @param {string} inboxId */
  async discard(inboxId) {
    this.#left.delete(inboxId);
    this.#dropFailed((j) => j.inbox?.id === inboxId);
    await this.#inbox.remove(inboxId);
    this.refreshLibrary();
  }

  /** The answer to a job's question before the first download. @param {string} jobId @param {SepRung|null} rung */
  answer(jobId, rung) {
    this.#jobs.get(jobId)?.answer?.(rung);
  }

  /**
   * Let another feature take a kind of file that is picked or dropped here.
   * @param {{ accepts(file: File): boolean, handle(file: File): unknown }} handler
   */
  registerFileHandler(handler) {
    this.#handlers.push(handler);
  }

  /**
   * Queue the continuation of an incomplete song from what is on this device (`mix.s16`,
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
   * @param {{ stem?: StemName|null, onWait?: (why: string|null) => void }} [opts] stem: the player's instrument stem;
   *   absent, or a stem the song's model lacks, means the stem of the instrument setting when the job runs. onWait: on a
   *   phone or tablet, why the job waits, or null when it goes on
   * @returns {Promise<{ songId: string, stageB: string, followerRef: object|null, ran: string[] }>}
   */
  repair(songId, { stem, onWait } = {}) {
    const row = this.#libraryRow(songId);
    return this.#enqueue(this.#newJob('repair', { songId, stem, onWait, fileName: row?.fileName ?? '', title: row?.title ?? songId.slice(0, 12) })).promise;
  }

  /**
   * Queue `an/regrid` with the manifest's `user` grid edits (SongSession patches them first). Resolves with the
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
      this.#forgetFile(job);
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
      const grace = this.#device.beforeSafari273 ? CANCEL_GRACE_ONLY_WORKER_MS : CANCEL_GRACE_MS;
      /** @type {any} */ let timer;
      const wait = () => {
        const due = Date.now() + grace;
        timer = setTimeout(() => {
          if (job === this.#current && this.#lent) return; // it has stopped and waits for the analysis of the open song
          if (Date.now() - due > 1000) return wait(); // the system had stopped the page, and the worker with it
          console.warn(`import: job ${job.id} did not stop within ${grace} ms; terminating its workers`);
          this.#terminate(job, true);
        }, grace);
      };
      wait();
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
    const letSleep = this.#dom.stayAwake?.();
    try {
      input?.showPicker();
    } catch {
      letSleep?.();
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

  // ---- DOM wiring (#library-card, #song-file) -----------------------------------------------------------

  /**
   * Wire the file input and the drop target `#library-card`. Safe to call once per document.
   * @param {Document} doc
   */
  attach(doc) {
    const input = /** @type {HTMLInputElement|null} */ (doc.getElementById('song-file'));
    const help = doc.getElementById('song-file-help');
    const card = doc.getElementById('library-card');
    this.#dom = { input, help, card, helpText: help?.textContent ?? '' };
    if (input) {
      input.accept = audioAccept();
      if (this.#device.handheld) this.#dom.stayAwake = awakeWhilePicking(input);
    }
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
    if (request && !this.#handlers.some((h) => h.accepts(files[0]))) {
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
    this.#endFileRequest();
    const own = files.filter((f) => {
      const handler = this.#handlers.find((h) => h.accepts(f));
      handler?.handle(f);
      return !handler;
    });
    const bad = own.filter((f) => !isAudioFile(f));
    for (const f of own.filter((x) => isAudioFile(x))) this.importFile(f);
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

  // ---- start and end of the page --------------------------------------------------------------------------

  /**
   * What an earlier page left: files in the inbox, and the song in whose import the page died. The step of that death is not
   * done in the same way again (§15.3).
   */
  async recover() {
    if (!this.#life && !this.#device.handheld) return;
    const kill = lastKill('import');
    const rows = await this.#songs.list();
    for (const r of rows) {
      const m = await this.#songs.get(r.songId).catch(() => null);
      if (m?.analysis.again) await this.#endAgain(r.songId, r.mixReady);
    }
    for (const entry of await this.#inbox.list()) {
      if (entry.decoding) {
        entry.decoding = false;
        entry.died = kill?.step === 'decode';
        await this.#inbox.update(entry);
      }
      this.#left.set(entry.id, entry);
    }
    if (kill?.step === 'decode') clearKills('import');
    else if (kill) {
      const died = (/** @type {SongManifest} */ m) => (kill.step === 'separation' ? m.separation.status === 'running'
        : m.analysis.status === 'running' || m.analysis.stageB === 'running');
      const songs = (await Promise.all(rows.map((/** @type {any} */ r) => this.#songs.get(r.songId).catch(() => null)))).filter((m) => m && died(m));
      const song = songs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
      if (song) this.#killed = { songId: song.songId, step: kill.step };
      if (song && kill.step === 'analysis' && kill.count > 1) {
        const status = await this.#songs.loadAnalysis(song.songId) ? 'done' : 'failed';
        await this.#songs.patch(song.songId, { analysis: { status, stageB: 'failed', error: NO_ANALYSIS } });
      }
      if (song && kill.step === 'separation' && !this.#rung() && await this.#songs.mixReady(song.songId)) {
        this.#killed = null;
        await this.#skip(song.songId);
      }
    }
  }

  /** "Try again" for the bars is over, or its page was closed in it. Without them the song plays as before. @param {string} songId @param {boolean} found */
  async #endAgain(songId, found) {
    await this.#songs.patch(songId, { analysis: { again: undefined, ...(found ? {} : { error: NO_ANALYSIS }) } }).catch(() => {});
  }

  /** A song comes into the memory: a phone's import saves its segment and gives up its model first. */
  makeRoom() {
    return this.#life?.makeRoom();
  }

  /** Another tab takes over: save what the running import has. Its files stay, so that the other tab can go on. */
  async save() {
    this.#leaving = true;
    if (this.#life) return this.#life.save();
    const job = this.#current;
    if (!job?.sep || job.stages.separate.state !== 'running') return undefined; // a paused one has saved its segment
    return Promise.race([this.#holdSeparation(job, job.sep, true, 'hidden'), job.ended]);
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
    if (isWhole(job)) job.promise.catch(() => {}); // reported through the bus instead
    job.ended = new Promise((resolve) => { job.end = resolve; });
    return job;
  }

  /** @param {Job} job */
  #enqueue(job) {
    if (job.songId) this.#dropFailed((j) => j.songId === job.songId);
    this.#queue.push(job);
    this.#jobs.set(job.id, job);
    if (job.file && !job.received && this.#device.handheld) {
      job.received = this.#receive(job.file); // now, not when its turn comes
      job.received.catch(() => {}); // the job reports it
    }
    this.#publish(job, 'hash');
    if (isWhole(job)) {
      // The song and an import do not fit into a phone together, but for the full mix of the same song.
      const open = this.#ctx.store.get('song');
      if (open?.mixOnly && open.songId === job.songId) this.#life?.goOn();
      else if (this.#life && this.#device.limits.whilePlaying !== 'pause') void this.#closeSong();
    } else if (job.kind !== 'task') this.#askTurn();
    if (job.songId) this.#scheduleRefresh(0);
    queueMicrotask(() => this.#pump());
    return job;
  }

  /** Copy a picked file to the inbox of a phone or tablet. @param {File} file @returns {Promise<InboxEntry|null>} */
  async #receive(file) {
    const seconds = await checkLength(file);
    return this.#device.handheld ? this.#inbox.add(file, seconds) : null;
  }

  /** The job does not need its file in the inbox any more. @param {Job} job */
  async #forgetFile(job) {
    if (this.#leaving) return; // the tab that takes over goes on with it
    const entry = job.inbox ?? await job.received?.catch(() => null);
    if (!entry) return;
    job.inbox = null;
    this.#left.delete(entry.id);
    await this.#inbox.remove(entry.id).catch((e) => console.warn('import: could not remove a file from the inbox', e));
  }

  /** Close the open song for an import. */
  async #closeSong() {
    if (this.#ctx.store.get('song')) await /** @type {any} */ (this.#ctx.services).session?.close?.();
    this.#life?.goOn();
  }

  /** On a phone the analysis of the open song does not wait for an import: that stops and lends the device. */
  #askTurn() {
    if (!this.#life || !this.#current || !isWhole(this.#current)) return;
    this.#life.set('repair', true);
    if (this.#current.idle) this.#lend();
  }

  /** Run the analysis jobs in the queue while the current import waits. */
  #lend() {
    const run = async () => {
      for (;;) {
        const i = this.#queue.findIndex((j) => j.kind === 'repair' || j.kind === 'regrid');
        if (i < 0) return;
        await this.#runJob(this.#queue.splice(i, 1)[0]);
      }
    };
    this.#lent ??= run().finally(() => {
      this.#lent = null;
      this.#life?.set('repair', false);
    });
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
    if (isWhole(job)) this.#ctx.announce(`Importing “${job.title}”.`);
    /** @type {any} */ let result;
    /** @type {unknown} */ let error = null;
    try {
      if (job.kind === 'task') result = await withHeavyLock('import', () => /** @type {any} */ (job.fn)({ signal: job.ctrl.signal }), { signal: job.ctrl.signal });
      else if (job.kind === 'repair') result = await this.#runRepair(job);
      else if (job.kind === 'regrid') result = await this.#runRegrid(job);
      else result = await this.#runImport(job);
    } catch (e) {
      error = e;
    }
    if (job.again) await this.#endAgain(/** @type {string} */ (job.songId), error === null);
    // Clean up before anything is announced: workers gone, song released, library current.
    if (job === this.#current) await this.#lent;
    this.#terminate(job);
    // After a death of the page the next import starts in the normal way again, unless this one left out what died.
    const left = { analysis: result?.warning === NO_ANALYSIS, separation: result?.skipped, decode: false };
    const died = lastKill('import')?.step;
    if (this.#life && isWhole(job) && error === null && !(died && left[died])) clearKills('import');
    this.#release(job);
    if (job.kind !== 'task') await this.refreshLibrary();
    const cancelled = error !== null && job.ctrl.signal.aborted && isAbort(error);
    if (error === null || cancelled || ['DecodeError', 'SongTooLongError'].includes(/** @type {any} */ (error).name)) await this.#forgetFile(job);
    else if (job.inbox) this.#left.set(job.inbox.id, job.inbox);
    if (error === null) {
      job.status = 'done';
      job.result = result;
      this.#drop(job);
      if (job.kind !== 'task') {
        emit(this.#ctx.bus, EV.IMPORT_DONE, { jobId: job.id, songId: job.songId, kind: job.kind, ...result });
        if (isWhole(job) && result.warning === NO_ANALYSIS && !result.skipped && this.#libraryRow(result.songId)?.status !== 'ready') {
          this.#ctx.announce(`The stems of “${job.title}” are ready, but this device could not find its bars and chords.`);
        } else if (isWhole(job)) this.#ctx.announce(result.warning ? `Ready to play: “${job.title}” (${result.warning}).` : `Ready to play: “${job.title}”.`);
      }
      job.resolve(result);
    } else if (cancelled) {
      job.status = 'cancelled';
      this.#drop(job);
      markReported(error);
      if (job.kind !== 'task') {
        emit(this.#ctx.bus, EV.IMPORT_PROGRESS, { jobId: job.id, songId: job.songId, stage: job.stage, state: 'cancelled', value: 0, max: 1, label: 'Cancelled' });
        emit(this.#ctx.bus, EV.IMPORT_FAILED, { jobId: job.id, songId: job.songId, kind: job.kind, error: 'Cancelled', cancelled: true });
        if (isWhole(job)) this.#ctx.announce(`Import of “${job.title}” cancelled.`);
      }
      job.reject(error);
    } else {
      job.status = 'failed';
      job.waiting = null;
      job.error = this.#errorText(job, error);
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

  /** What the user reads. A full disk has one name in every browser (js/storage/opfs.js). @param {Job} job @param {unknown} error */
  #errorText(job, error) {
    const { name, sizes } = /** @type {any} */ (error) ?? {};
    if (name !== 'QuotaExceededError') return messageOf(error);
    // The last answer brought a download that does not fit, so the next try asks again.
    const smaller = this.#life && job.stages.model?.state === 'running' && this.#choice() === 'cpu6';
    if (smaller) this.#choose(null);
    const next = job.kind === 'repair' || job.kind === 'regrid' ? 'open this one again'
      : job.songId && this.#libraryRow(job.songId) ? 'press Resume' : job.inbox ? 'press Continue' : 'choose the file again';
    return `Not enough storage${sizes ? `: ${sizes}` : ''}. Delete a song${smaller ? `, or ${next} and choose a smaller download` : ` and ${next}`}.${realOpfs.mixerSpace()}`;
  }

  /** Dismiss failed jobs that a new job replaces. @param {(job: Job) => boolean} which */
  #dropFailed(which) {
    for (const j of [...this.#jobs.values()]) if (j.status === 'failed' && which(j)) this.#drop(j);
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

  /** End the job's workers. @param {Job} job @param {boolean} [stuck] one does not answer */
  #terminate(job, stuck = false) {
    if (job.sep) this.#workers.terminateWorker('separation');
    if (job.an) this.#workers.terminateWorker('analysis');
    job.sep = null;
    job.an = null;
    if (this.#importWorker && job.kind !== 'task') this.#endImportWorker(stuck);
  }

  /**
   * The one worker of a phone or tablet. On iOS before Safari 27.3 an ended worker may keep its memory, so a page makes
   * only one there and keeps it for the next import.
   * @param {number|null} [threads] a worker keeps the thread count of its first model, so another count needs a new one
   * @returns {RpcClient}
   */
  #lightWorker(threads = null) {
    if (this.#heapFull) throw new Error(this.#heapFull);
    const { beforeSafari273 } = this.#device;
    const worker = this.#importWorker;
    // The other heap may be one of the Mixer.
    if ((worker?.closed && beforeSafari273) || (threads && heapOwner() === 'mixer')) throw new Error(NEW_TAB);
    if (threads) setHeapOwner('import');
    if (worker && !worker.closed) {
      this.#threads ??= threads;
      if (beforeSafari273 || !threads || threads === this.#threads) return worker;
      this.#workers.terminateWorker(WORKER.IMPORT);
    }
    this.#threads = threads;
    this.#importWorker = this.#workers.freshWorker(WORKER.IMPORT);
    return this.#importWorker;
  }

  /** @param {boolean} [force] */
  #endImportWorker(force = false) {
    if (this.#device.beforeSafari273 && !force) {
      const release = this.#importWorker?.call(OP.SEP_RELEASE, {});
      release?.catch((e) => console.warn('import: sep/release failed', e));
      return;
    }
    this.#workers.terminateWorker(WORKER.IMPORT);
    if (!this.#device.beforeSafari273) this.#importWorker = null;
  }

  /** Give up the model of the import worker, and with 'end' the worker. One that only downloads has none. @param {'release'|'end'} how */
  async #dropModel(how) {
    if (this.#threads === null) return;
    const worker = this.#importWorker;
    await worker?.call(OP.SEP_RELEASE, {});
    if (how === 'end') this.#endImportWorker();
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
    // The beat grid of the open full mix can be rebuilt while the import of that song waits.
    if (![...this.#jobs.values()].some((j) => j.held && j.songId === job.songId)) this.#songs.setBusy(job.songId, false);
  }

  // ---- publishing ------------------------------------------------------------------------------------

  /** @param {Job} job */
  #snapshot(job) {
    return {
      // 'paused' lets the screen go off (js/ui/wake-lock.js); while a song plays, that holds it. A tab that the phone has
      // stopped can keep the lock for ever.
      jobId: job.id, kind: job.kind,
      status: job.status === 'running' && (job.question || ['playing', 'open', 'tab'].includes(job.waiting ?? '')) ? 'paused' : job.status,
      fileName: job.fileName, title: job.title, songId: job.songId, inboxId: job.inbox?.id ?? null,
      stage: job.stage, value: job.value ?? 0, max: job.max ?? 1, label: job.label ?? '',
      stages: Object.fromEntries(STAGES.map((s) => [s, { ...job.stages[s] }])),
      ...(job.error ? { error: job.error } : {}),
      ...(this.#life || this.#device.handheld ? { // the choice under "This device" can give a computer the lighter way
        question: job.question ?? null, note: job.note ?? '', songOpen: job.waiting === 'open',
        keepOpen: job.status === 'running' && !job.waiting && !job.question,
      } : {}),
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
    if (!isWhole(job)) return;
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
      let m = null;
      try {
        m = await this.#songs.get(r.songId);
      } catch { /* unreadable manifest: no file name */ }
      const stage = m?.separation.status === 'done' || m?.analysis.status === 'none' ? 'analysis' : 'separation';
      return { ...r, fileName: m?.fileName ?? '', stage, error: m?.analysis.error ?? m?.separation.error };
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
    if (this.#life || this.#leaving || want === this.#paused) return;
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
    // Stage B is finished here on a phone, because it does not fit beside the loaded song.
    return this.#stemsValid(m, policy) && await this.#stemFilesOk(m) && !!(await this.#songs.loadAnalysis(m.songId))
      && !(this.#life && ['pending', 'running'].includes(m.analysis.stageB));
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

    // 1. hash
    if (job.file) {
      this.#stage(job, 'hash', { state: 'running', value: null, label: 'Reading the file' });
      job.inbox = await (job.received ?? this.#receive(job.file));
      if (job.inbox) job.file = await this.#inbox.open(job.inbox);
      const bytes = await job.file.arrayBuffer();
      signal.throwIfAborted();
      const id = await sha256Hex(bytes);
      signal.throwIfAborted();
      if (job.songId && id !== job.songId) throw new FileMismatchError(job.file.name, job.fileName);
      job.songId = id;
      job.bytes = [bytes];
      this.#stage(job, 'hash', { state: 'done', label: fmtBytes(job.file.size) });
    } else {
      this.#stage(job, 'hash', { state: 'skipped', label: 'Not needed' });
    }
    const songId = /** @type {string} */ (job.songId);
    this.#dropFailed((j) => j.songId === songId);
    this.#hold(job);
    let manifest = await songs.get(songId);
    if (job.again) {
      const status = await songs.loadAnalysis(songId) ? 'stage-a' : 'none';
      manifest = await songs.patch(songId, { analysis: { status, stageB: 'pending', error: undefined, again: true } });
    }
    if (manifest) {
      job.title = manifest.title;
      job.fileName ||= manifest.fileName;
    }
    // On a phone the ladder chooses the model (js/separation/policy.js), so stems of any model count.
    const policy = this.#life ? 'auto' : this.#ctx.settings.get('modelPolicy') ?? 'auto';

    // Already complete (separated, valid analysis): nothing to do; stage-B gaps are repaired on open.
    if (manifest && await this.#isComplete(manifest, policy)) {
      await this.#repairAnalysisStatus(manifest);
      for (const s of ['decode', 'model', 'separate', 'analyze-a', 'analyze-b']) this.#stage(job, s, { state: 'skipped', label: 'Already done' });
      this.#stage(job, 'save', { state: 'done', label: 'Already on this device' });
      return { songId, already: true };
    }

    // What is left (§4.7): with a new mix everything.
    const mixOk = !!manifest && await this.#mixOk(manifest);
    /** @type {ImportState} */
    const s = {
      songId, policy, mixOk, manifest, frames: manifest?.frames ?? 0, pcm: null, init: null, rung: null, separated: null,
      needSep: !(mixOk && this.#stemsValid(manifest, policy) && await this.#stemFilesOk(manifest)),
      needA: !(mixOk && await songs.loadAnalysis(songId)),
      fetched: null, stageB: null, stop: new AbortController(), noChords: null, skipped: false,
    };
    // The page died twice in this analysis. The rest of the song goes on without it.
    const noAnalysis = !!this.#life && s.needSep && manifest?.analysis.error === NO_ANALYSIS;

    /** @type {Record<string, () => Promise<unknown>>} the steps of `importPlan()` */
    const steps = {
      decode: () => this.#decode(job, s),
      model: () => this.#initSeparation(job, s),
      'analysis-worker': () => this.#initAnalysis(job, s),
      'separate+stage-a': () => this.#besides(job, [this.#separate(job, s), this.#stageA(job, s)], s),
      separate: () => (this.#life ? this.#separateLight(job, s) : this.#besides(job, [this.#separate(job, s)], s)),
      'stage-a': () => (this.#life ? this.#stageA(job, s) : this.#besides(job, [this.#stageA(job, s)], s)),
      'ask-download': () => this.#askDownload(job, s),
      'fetch+stage-a': () => this.#besideFetch(job, s, () => this.#stageA(job, s)),
      'mix-chords': () => this.#besideFetch(job, s, () => this.#mixChords(job, s)),
      'stage-b': () => this.#stageBIfNeeded(job, s),
    };
    const { tier } = this.#device;
    for (const step of importPlan({ tier, needSep: s.needSep, needA: s.needA && !noAnalysis })) {
      if (noAnalysis && step === 'mix-chords') continue;
      if ((noAnalysis || s.skipped) && step === 'stage-b') continue;
      await steps[step]();
      signal.throwIfAborted();
      if (step === 'decode') {
        if (!s.needSep) this.#stage(job, 'model', { state: 'skipped', label: 'Not needed' });
        if (!s.needSep) this.#stage(job, 'separate', { state: 'skipped', label: 'Already done' });
        if (!s.needA) this.#stage(job, 'analyze-a', { state: 'skipped', label: 'Already done' });
        if (noAnalysis) for (const id of ['analyze-a', 'analyze-b']) this.#stage(job, id, { state: 'skipped', label: NO_ANALYSIS });
      }
    }
    if (job.an) this.#workers.terminateWorker('analysis');
    job.an = null;

    // 6. save
    this.#stage(job, 'save', { state: 'running', value: null, label: '' });
    await this.refreshLibrary();
    this.#stage(job, 'save', { state: 'done', label: '' });
    const { separated: sep } = s;
    return {
      songId,
      stageB: s.stageB ?? 'pending',
      ...(s.skipped ? { skipped: true } : {}),
      ...(noAnalysis ? { warning: NO_ANALYSIS } : s.skipped ? { warning: 'full mix only' }
        : s.stageB === 'failed' ? { warning: 'chords and jump points are missing' } : {}),
      separation: sep ? {
        modelId: sep.modelId, backend: sep.backend, segments: sep.segments, segmentsRun: sep.segmentsRun,
        firstSegment: sep.firstSegment, resumed: sep.resumed, rtf: sep.rtf, seconds: sep.seconds,
      } : null,
    };
  }

  /** 2. decode, or read the saved mix: a resume never needs the original file. @param {Job} job @param {ImportState} s */
  async #decode(job, s) {
    const { signal } = job.ctrl;
    const { songId, manifest } = s;
    const paths = this.#songs.paths(songId);
    if (s.mixOk) {
      if (!this.#life) {
        this.#stage(job, 'decode', { state: 'running', value: null, label: 'Reading the saved mix' });
        const buf = await this.#opfs.readFile(paths.mix);
        signal.throwIfAborted();
        s.pcm = pcmFromS16(buf, s.frames);
      }
      job.file = null;
      job.bytes = [];
      await this.#forgetFile(job);
      this.#stage(job, 'decode', { state: 'done', label: 'From this device' });
      return;
    }
    const { file } = job;
    if (!file) throw new NeedsFileError(songId, manifest?.fileName ?? job.fileName);
    this.#stage(job, 'decode', { state: 'running', value: null, label: '' });
    const decode = async () => {
      if (job.inbox) await this.#inbox.update({ ...job.inbox, decoding: true }); // a page that dies here never decodes it again
      const d = await decodeFile(file, { bytes: job.bytes, float: !this.#life, signal });
      signal.throwIfAborted();
      // Stems and analysis that belong to an earlier, lost mix are not trusted with a newly decoded one.
      this.#check();
      await this.#opfs.remove([...paths.dir, 'stems'], { recursive: true }).catch(() => {});
      await this.#opfs.remove([...paths.dir, 'analysis'], { recursive: true }).catch(() => {});
      await this.#write(paths.mix, d.s16);
      // No abort check between the mix and the manifest: from here on the song can always be resumed.
      s.manifest = await this.#songs.create({
        songId, fileName: file.name, fileSize: file.size, fileType: file.type ?? '', frames: d.frames,
        source: { sampleRate: d.sourceRate, channels: d.sourceChannels },
        ...(manifest ? { title: manifest.title, user: manifest.user } : {}),
      }, { replace: true }); // a manifest that exists but could not be read is replaced too
      s.pcm = d.pcm;
      s.frames = d.frames;
      return `${Math.round(d.durationS)} s · ${d.sourceRate / 1000} kHz`;
    };
    const label = await (this.#life ? this.#life.heavy({ kind: 'decode', start: decode }, this.#turns(job, () => 'decode')) : decode());
    job.title = /** @type {SongManifest} */ (s.manifest).title;
    job.file = null;
    await this.#forgetFile(job);
    if (!this.#persistAsked) {
      this.#persistAsked = true;
      this.#opfs.persist().catch(() => {});
    }
    this.#stage(job, 'decode', { state: 'done', label });
    this.refreshLibrary(); // the row appears, marked as importing
  }

  /** 3. model: a fresh separation worker for this job. @param {Job} job @param {ImportState} s */
  async #initSeparation(job, s) {
    const { signal } = job.ctrl;
    this.#stage(job, 'model', { state: 'running', value: null, label: 'Checking for the model' });
    job.sep = this.#workers.freshWorker('separation');
    let downloaded = false;
    const init = await job.sep.call(OP.SEP_INIT, { policy: s.policy, modelSource: modelSource() }, {
      signal,
      onEvent: (/** @type {any} */ d) => { if (this.#onModelDownload(job, d)) downloaded = true; },
    });
    signal.throwIfAborted();
    this.#stage(job, 'model', {
      state: 'done',
      label: `${downloaded ? 'Downloaded' : 'Ready'}: ${modelName(init.modelId)} on ${init.backend === 'webgpu' ? 'the graphics processor' : 'the CPU'}`,
    });
    s.init = init;
    await this.#startsSeparation(s, init);
  }

  /** A download event of the separation model. @param {Job} job @param {any} d sep/progress @returns {boolean} it was one */
  #onModelDownload(job, d) {
    if (d?.phase !== 'download') return false;
    this.#stage(job, 'model', { state: 'running', value: d.loaded, max: d.total || 1, label: `${fmtBytes(d.loaded)} of ${fmtBytes(d.total)}` }, { throttle: true });
    return true;
  }

  /** @param {ImportState} s @param {{ modelId: string, backend: string }} init sep/init result */
  async #startsSeparation(s, { modelId, backend }) {
    s.manifest = await this.#songs.patch(s.songId, (/** @type {SongManifest} */ cur) => ({
      separation: {
        status: 'running', modelId, modelSha256: /** @type {any} */ (MODELS)[modelId]?.sha256 ?? null, backend, error: undefined,
        ...(cur.separation.modelId !== modelId ? { stems: [], segmentsDone: 0, segments: 0, seconds: null, rtf: null } : {}),
      },
    }));
  }

  /** The analysis worker of a desktop. @param {Job} job @param {ImportState} s */
  async #initAnalysis(job, s) {
    job.an = this.#workers.freshWorker('analysis');
    await job.an.call(OP.AN_INIT, { modelSource: modelSource(), numThreads: s.init?.backend === 'wasm' ? 2 : 4 }, { signal: job.ctrl.signal });
  }

  /**
   * 4. separate ∥ analyze-a. Only the running tasks hold the decoded mix from here on, so it is released as soon as they
   * have finished (§5.1 step 6), before stage B.
   * @param {Job} job @param {Promise<unknown>[]} tasks @param {ImportState} s
   */
  async #besides(job, tasks, s) {
    s.pcm = null;
    const results = await Promise.allSettled(tasks);
    job.ctrl.signal.throwIfAborted();
    for (const r of results) if (r.status === 'rejected') throw r.reason;
  }

  /**
   * The separation of an import or resume on a desktop, streaming stems into OPFS (§5.1 step 4). Re-runs once on the
   * WASM path after a gpu-mismatch (§5.2 step 2). Terminates the separation worker when it ends.
   * @param {Job} job @param {ImportState} s
   */
  async #separate(job, s) {
    const { songId, pcm, frames, policy } = s;
    const { signal } = job.ctrl;
    const paths = this.#songs.paths(songId);
    let modelId = s.init.modelId;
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
      await this.#separationFailed(job, songId, e);
      throw e;
    } finally {
      // Its WASM heap never shrinks (§5.1 step 5): the worker goes as soon as the separation ends.
      if (job.sep) this.#workers.terminateWorker('separation');
      job.sep = null;
    }
    await this.#separationDone(job, s, res);
  }

  /** Record a separation that failed or was cancelled. @param {Job} job @param {string} songId @param {unknown} e */
  async #separationFailed(job, songId, e) {
    const cancelled = isAbort(e) && job.ctrl.signal.aborted;
    await this.#songs.patch(songId, {
      separation: {
        status: cancelled ? 'cancelled' : 'failed', segmentsDone: Math.min(job.segDone, job.segTotal), segments: job.segTotal,
        error: cancelled ? undefined : messageOf(e),
      },
    }).catch((/** @type {unknown} */ err) => console.warn('import: could not record the separation state', err));
    this.#stage(job, 'separate', { state: cancelled ? 'cancelled' : 'failed', label: cancelled ? 'Cancelled' : messageOf(e) });
  }

  /** Record the stems. @param {Job} job @param {ImportState} s @param {any} res sep/separate result */
  async #separationDone(job, s, res) {
    const { songId } = s;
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
    s.separated = res;
  }

  // ---- phones and tablets (§15.3) ------------------------------------------------------------------------------

  /**
   * What the job does while a heavy step of it waits.
   * @param {Job} job @param {() => string} stageId @param {boolean} [serves] it works for the open song
   * @returns {import('./lifecycle.js').HeavyOptions}
   */
  #turns(job, stageId, serves = false) {
    const wait = (/** @type {import('./lifecycle.js').Why|'tab'} */ why) => {
      job.waiting = why;
      if (job.pace) job.pace.at = 0;
      this.#stage(job, stageId(), { state: 'paused', label: PAUSED[why] });
      job.onWait?.(PAUSED[why]);
      if (why === 'repair') this.#lend();
    };
    return {
      signal: job.ctrl.signal,
      serves,
      onWait: (holder) => wait(holder ? 'asked' : 'tab'),
      onPause: wait,
      onGo: () => {
        if (!job.waiting) return;
        job.waiting = null;
        this.#stage(job, stageId(), { state: 'running', label: 'Continuing' });
        job.onWait?.(null);
      },
    };
  }

  /** The way to separate a song here: Settings, the last answer and the last death decide. @returns {SepRung|null} */
  #rung() {
    const rung = this.#policy.startRung({
      tier: this.#device.tier, instrument: normalizeInstrument(this.#ctx.settings.get('instrument')) ?? 'guitar',
      policy: this.#ctx.settings.get('modelPolicy') ?? 'auto', kill: lastKill('import'), choice: this.#choice(),
    });
    // A way that killed the page is not tried again, also when the record of the death is gone.
    if (rung && lastKill('import')?.step === 'separation') this.#choose(rung);
    return rung;
  }

  /** The way that the user, or a full heap, chose before. @returns {string|null} */
  #choice() {
    try {
      return localStorage.getItem(LS.rung);
    } catch {
      return null; // site data is blocked
    }
  }

  /** @param {SepRung|null} rung null forgets the choice */
  #choose(rung) {
    try {
      if (rung) localStorage.setItem(LS.rung, rung);
      else localStorage.removeItem(LS.rung);
    } catch { /* site data is blocked: the choice counts for this song */ }
  }

  /**
   * Before the first download on a phone or tablet: is there space for the models and the stems, and does the user want it?
   * @param {Job} job @param {ImportState} s
   */
  async #askDownload(job, s) {
    const status = (job.kind === 'resume' && s.manifest?.separation.status) || 'none';
    // "Try again" in Songs, for the bars and chords of a song that stays one full mix
    const noStems = status === 'skipped' && !(await this.#songs.loadAnalysis(s.songId))?.chords;
    if (s.needSep && !noStems) {
      s.rung = this.#rung();
      // "Separate anyway" in Songs, and what it has begun
      if (status !== 'none' && lastKill('import')?.step !== 'separation') s.rung ??= 'cpu4';
    }
    const { rung } = s;
    const { modelForRung } = this.#policy;
    const missing = await this.#missingModels([
      ...(rung ? /** @type {ModelId[]} */ ([modelForRung('cpu6'), modelForRung('cpu4')]) : []),
      ...(s.needA ? ANALYSIS_MODELS : CHORD_MODELS),
    ]);
    const choice = rung && this.#choice();
    const small = choice === 'cpu4' || this.#device.tier === 'mini';
    const ways = await this.#waysThatFit(s, missing, !rung ? [null] : small ? ['cpu4', null] : ['cpu6', 'cpu4', null]);
    const options = downloadQuestion({ missing, rung, ways, modelForRung });
    if (!options || (choice && ways.includes(rung))) return;
    const why = !s.needSep || noStems ? '' : !rung ? CANNOT_SPLIT : ways[0] === null ? 'There is not enough storage for the stems.'
      : !small && !ways.includes('cpu6') ? 'There is not enough storage for six stems.' : '';
    s.rung = await this.#ask(job, options, why);
    if (s.rung && ways.includes('cpu6') && ways.includes('cpu4')) this.#choose(s.rung);
    // The part of a larger download that did not fit takes the space of this one.
    const six = modelForRung('cpu6');
    if (s.rung !== 'cpu6' && missing.includes(six)) await deleteModel(six, { opfs: this.#opfs });
  }

  /**
   * Those of the ways to go on for whose missing models and stems there is space. In WebKit, whose numbers are estimates, all.
   * @param {ImportState} s @param {ModelId[]} missing @param {(SepRung|null)[]} ways
   */
  async #waysThatFit(s, missing, ways) {
    const { usage, quota } = await this.#opfs.usage();
    if (!quota || this.#device.webkit) return ways;
    const { modelForRung } = this.#policy;
    const begun = await this.#opfs.dirSize([...this.#songs.paths(s.songId).dir, 'stems']);
    const need = (/** @type {SepRung|null} */ way) => missingBytes(missing, way, modelForRung)
      + (way ? Math.max(0, stemsForModel(modelForRung(way)).length * s16Bytes(s.frames, 2) - begun) : 0);
    const free = Math.max(0, quota - usage);
    const fit = ways.filter((way) => need(way) <= free);
    if (fit.length) return fit;
    const sizes = `this song needs ${fmtBytes(Math.min(...ways.map(need)))}, and ${fmtBytes(free)} are free`;
    throw Object.assign(new DOMException(sizes, 'QuotaExceededError'), { sizes });
  }

  /**
   * The question for the analysis of a song that is open. The user is in Play then, so a message leads to it.
   * @param {Job} job @param {ModelId[]} ids what the analysis needs
   */
  async #askModels(job, ids) {
    if (!this.#device.limits.askDownload) return;
    const { modelForRung } = this.#policy;
    const options = downloadQuestion({ missing: await this.#missingModels(ids), rung: null, ways: [null], modelForRung });
    if (!options) return;
    emit(this.#ctx.bus, EV.ERROR, { message: `The analysis of “${job.title}” needs a download. Go on with it in Songs.`, fatal: false });
    await this.#ask(job, options);
  }

  /**
   * Show a question in the job's card and wait for the answer.
   * @param {Job} job @param {NonNullable<ReturnType<typeof downloadQuestion>>} options @param {string} [why]
   * @returns {Promise<SepRung|null>}
   */
  async #ask(job, options, why = '') {
    const { signal } = job.ctrl;
    signal.throwIfAborted(); // cancelled while the files on the disk were looked up
    const before = job.stages.model;
    const answer = Promise.withResolvers();
    job.answer = answer.resolve;
    const cancel = () => answer.reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    const download = options.some((o) => o.bytes);
    const mobileData = download && /** @type {any} */ (navigator).connection?.type === 'cellular';
    const text = [why, download && 'Session Musician has to download its models once.', mobileData && 'You are on mobile data.'].filter(Boolean).join(' ');
    job.question = { text, options };
    this.#stage(job, 'model', { state: 'paused', value: 0, label: 'Waiting for your answer' });
    this.#ctx.announce(`“${job.title}” waits for your answer. ${text}`);
    try {
      return await this.#idle(job, answer.promise);
    } finally {
      signal.removeEventListener('abort', cancel);
      job.question = null;
      this.#stage(job, 'model', before);
    }
  }

  /** Wait for something that needs little of the device: the open song may use it meanwhile. @template T @param {Job} job @param {Promise<T>} wait */
  async #idle(job, wait) {
    job.idle = true;
    if (this.#queue.some((j) => j.kind === 'repair' || j.kind === 'regrid')) this.#lend();
    try {
      return await wait;
    } finally {
      job.idle = false;
    }
  }

  /**
   * Download the model of a rung. It goes on where it stopped when the worker ends for a song that plays.
   * @param {Job} job @param {SepRung} rung @param {AbortSignal} [signal]
   */
  async #fetch(job, rung, signal = job.ctrl.signal) {
    let downloaded = false;
    this.#stage(job, 'model', { state: 'running', value: null, label: 'Checking for the model' });
    for (;;) {
      const worker = this.#lightWorker();
      try {
        await worker.call(OP.SEP_FETCH, { rung, modelSource: modelSource() }, {
          signal, onEvent: (/** @type {any} */ d) => { if (this.#onModelDownload(job, d)) downloaded = true; },
        });
        break;
      } catch (e) {
        if (signal.aborted || !worker.closed || worker === this.#importWorker) throw e;
      }
    }
    this.#stage(job, 'model', { state: 'done', label: `${downloaded ? 'Downloaded' : 'Ready'}: ${modelName(this.#policy.modelForRung(rung))}` });
  }

  /** An analysis step with the download of the separation model beside it. @param {Job} job @param {ImportState} s @param {() => Promise<unknown>} step */
  async #besideFetch(job, s, step) {
    if (s.rung) s.fetched ??= this.#fetch(job, s.rung, AbortSignal.any([job.ctrl.signal, s.stop.signal]));
    s.fetched?.catch(() => {}); // the separation reports it
    try {
      await step();
    } catch (e) {
      s.stop.abort();
      await s.fetched?.catch(() => {});
      throw e;
    }
  }

  /**
   * The chords, key and jump points of the full mix: with them the song can be played before it is separated. Without them
   * the separation goes on, and stage B tries again.
   * @param {Job} job @param {ImportState} s
   */
  async #mixChords(job, s) {
    if ((await this.#songs.loadAnalysis(s.songId))?.chords) {
      job.note = PLAY_MIX;
      return;
    }
    const { stageB, error } = await this.#stageB(job, /** @type {SongManifest} */ (await this.#songs.get(s.songId)), true);
    s.noChords = error;
    if (stageB !== 'failed') {
      await this.refreshLibrary();
      job.note = PLAY_MIX;
      this.#ctx.announce(`“${job.title}” can be played now, as the full mix.`);
    }
    job.stages['analyze-b'] = { state: 'waiting', value: 0, max: 1, label: '' };
    this.#stage(job, 'model', {});
  }

  /** Nothing separates the song. @param {string} songId */
  #skip(songId) {
    return this.#songs.patch(songId, {
      separation: { status: 'skipped', modelId: null, modelSha256: null, backend: null, stems: [], segmentsDone: 0, segments: 0, seconds: null, rtf: null, error: undefined },
    });
  }

  /**
   * Wait for the separation model that is downloaded beside the analysis. When only that is left to do, the memory of the
   * analysis goes.
   * @param {Job} job @param {Promise<void>} fetched
   */
  async #arrival(job, fetched) {
    const { whilePlaying } = this.#device.limits;
    const onTheWay = await Promise.race([fetched, true]);
    if (onTheWay && whilePlaying !== 'pause') await this.#dropModel(/** @type {'release'|'end'} */ (whilePlaying));
    await this.#idle(job, fetched);
  }

  /**
   * The separation on a phone or tablet, from `mix.s16` on the disk. When the memory runs out it goes on with the next way of
   * the ladder: in a new worker, or, where that cannot be had, in a new page. Without a way the song stays one full mix.
   * @param {Job} job @param {ImportState} s
   */
  async #separateLight(job, s) {
    const { songId, frames } = s;
    const { limits } = this.#device;
    const paths = this.#songs.paths(songId);
    const onEvent = (/** @type {any} */ d) => this.#onSepProgress(job, d);
    try {
      for (;;) {
        const { rung } = s;
        if (!rung) {
          if (!(await this.#songs.mixReady(songId))) throw s.noChords ?? new Error(CANNOT_SPLIT);
          await this.#skip(songId);
          s.skipped = true;
          for (const id of ['model', 'separate']) this.#stage(job, id, { state: 'skipped', label: 'Not separated' });
          this.#stage(job, 'analyze-b', { state: 'skipped', label: 'From the full mix' });
          return;
        }
        const modelId = this.#policy.modelForRung(rung);
        try {
          await (s.fetched ? this.#arrival(job, s.fetched) : this.#fetch(job, rung));
          await this.#startsSeparation(s, { modelId, backend: 'wasm' });
          await this.#removeOtherStems(songId, modelId);
          this.#stage(job, 'separate', { state: 'running', value: 0, max: 1, label: 'Starting' });
          const res = await /** @type {Lifecycle} */ (this.#life).heavy({
            kind: 'separation',
            rung,
            start: async (signal) => {
              const worker = this.#lightWorker(limits.threads);
              await worker.call(OP.SEP_THROTTLE, { paused: false }); // a step that ended in a pause leaves it to the worker
              await worker.call(OP.SEP_INIT, {
                profile: 'light', rung, modelSource: modelSource(), numThreads: limits.threads, maxPages: limits.maxPages,
              }, { signal, onEvent });
              return worker.call(OP.SEP_SEPARATE, {
                songId, modelId, frames, mixPath: paths.mix, paths: { stems: paths.stems(modelId), progress: paths.progress(modelId) }, resume: true,
              }, { signal, onEvent });
            },
            hold: (paused, reason) => this.#holdSeparation(job, this.#importWorker, paused, reason),
            drop: (how) => this.#dropModel(how),
          }, this.#turns(job, () => 'separate'));
          await this.#separationDone(job, s, res);
          return;
        } catch (e) {
          if (/** @type {any} */ (e)?.name !== 'LowMemoryError') throw e;
          const next = this.#policy.afterLowMemory(rung, this.#device);
          const spent = /** @type {any} */ (e).workerSpent !== false; // false: only the download was too large for it
          this.#heapFull = spent && next.needs === 'page' ? `${OUT_OF_MEMORY} ${NEW_TAB}${next.rung ? ' It goes on with the lighter model.' : ''}` : null;
          if (spent && !this.#heapFull) this.#endImportWorker(true);
          Object.assign(s, { rung: next.rung, fetched: null });
          job.pace = null;
          if (!next.rung) continue;
          this.#choose(next.rung);
          if (this.#heapFull) continue; // the next worker says that a new page is needed
          job.note = `${OUT_OF_MEMORY} It goes on with the lighter model.`;
          this.#ctx.announce(job.note);
        }
      }
    } catch (e) {
      if (s.rung) await this.#separationFailed(job, songId, e); // without a way nothing was tried
      throw e;
    }
  }

  /**
   * Stop a separation after its segment, or let it go on. Settles when the segment is on the disk.
   * @param {Job} job @param {RpcClient|null} worker @param {boolean} paused @param {'playing'|'hidden'} reason
   */
  async #holdSeparation(job, worker, paused, reason) {
    const saved = Promise.withResolvers();
    job.onSaved = () => saved.resolve(undefined);
    await worker?.call(OP.SEP_THROTTLE, { paused, reason });
    if (paused) await saved.promise;
  }

  /**
   * An analysis op: in the analysis worker of a desktop, or as a heavy step of a phone or tablet. When the page died in an
   * analysis, the next one takes less memory: one thread, and sections without LinkSeg.
   * @param {Job} job @param {string} op @param {any} args @param {'analyze-a'|'analyze-b'|null} stageId null for an/regrid
   * @returns {Promise<any>}
   */
  #analyse(job, op, args, stageId) {
    const onEvent = (/** @type {any} */ d) => this.#onAnProgress(job, d, stageId);
    if (!this.#life) return /** @type {RpcClient} */ (job.an).call(op, args, { signal: job.ctrl.signal, onEvent });
    const { limits } = this.#device;
    return this.#life.heavy({
      kind: 'analysis',
      start: async (signal) => {
        const careful = lastKill('import')?.step === 'analysis';
        const numThreads = careful ? 1 : limits.threads;
        const worker = this.#lightWorker(numThreads);
        await worker.call(OP.AN_THROTTLE, { paused: false }); // as in the separation
        await worker.call(OP.AN_INIT, {
          modelSource: modelSource(), numThreads, profile: 'light', maxPages: limits.maxPages, beatFrames: limits.beatFrames,
          linkseg: careful ? NO_LINKSEG : limits.linkseg,
        }, { signal });
        return worker.call(op, args, { signal, onEvent });
      },
      hold: async (paused) => this.#importWorker?.call(OP.AN_THROTTLE, { paused }),
      drop: (how) => this.#dropModel(how),
    }, this.#turns(job, () => job.anStage, job.kind === 'repair' || job.kind === 'regrid'));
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
        const pace = this.#life ? paceOf(job.pace ??= { at: 0, first: 0, last: [] }, d.segments - d.segment) : { seconds: d.etaS, warm: false };
        if (pace.warm) job.note = WARM;
        const eta = Number.isFinite(pace.seconds) && d.segment < d.segments ? ` · ${timeLeft(pace.seconds)}` : '';
        this.#stage(job, 'separate', { state: 'running', value: d.segment, max: d.segments, label: `Segment ${d.segment} of ${d.segments}${eta}` }, { phase: d.phase });
        break;
      }
      case 'paused':
        job.onSaved?.();
        if (!this.#life) this.#stage(job, 'separate', { state: 'paused', value: st.value, label: 'Paused while the song plays' }, { phase: d.phase });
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
      this.#check();
      for (const e of await this.#opfs.list(dir)) {
        if (e.kind === 'directory' && e.name !== keep) await this.#opfs.remove([...dir, e.name], { recursive: true });
      }
    } catch (e) {
      console.warn('import: could not remove old stems', e);
    }
  }

  /**
   * Stage A (§5.1 step 4); stores `analysis.status = 'stage-a'`. On a phone or tablet the worker reads the mix from the disk.
   * @param {Job} job @param {{ songId: string, manifest: SongManifest|null, pcm: Pcm|null, frames: number }} song
   * @param {boolean} [again] the song has an analysis: it stays valid until the worker replaces it as its last step
   */
  async #stageA(job, { songId, manifest, pcm, frames }, again = false) {
    const { signal } = job.ctrl;
    const paths = this.#songs.paths(songId);
    job.anStage = 'analyze-a';
    this.#stage(job, 'analyze-a', { state: 'running', value: 0, max: 1, label: '' });
    if (!again) await this.#songs.patch(songId, { analysis: { status: 'running', error: undefined } });
    try {
      const a = await this.#analyse(job, OP.AN_STAGE_A, {
        songId, ...(this.#life ? { mixPath: paths.mix } : { pcm }), frames, dir: paths.analysisDir, user: manifest?.user,
      }, 'analyze-a');
      await this.#songs.patch(songId, { analysis: { status: 'stage-a', stageB: 'pending', error: undefined } });
      this.refreshLibrary(); // tempo and sections can show already
      const bpm = a?.tempo?.songBpm;
      this.#stage(job, 'analyze-a', { state: 'done', label: `${Number.isFinite(bpm) ? fmtBpm(bpm) : ''}${a?.sections?.length ? ` · ${a.sections.length} sections` : ''}` });
      return a;
    } catch (e) {
      const cancelled = isAbort(e) && signal.aborted;
      if (!again) await this.#songs.patch(songId, { analysis: cancelled ? { status: 'none' } : { status: 'failed', error: messageOf(e) } })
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
   * @param {Job} job @param {ImportState} s
   */
  async #stageBIfNeeded(job, s) {
    const m = /** @type {SongManifest} */ (await this.#songs.get(s.songId));
    const a = await this.#songs.loadAnalysis(m.songId);
    const needB = s.separated || m.analysis.stageB !== 'done' || a?.stageB !== 'done' || a?.inputs?.stemsModelId !== m.separation.modelId;
    if (!needB) this.#stage(job, 'analyze-b', { state: 'skipped', label: 'Already done' });
    s.stageB = needB ? (await this.#stageB(job, m)).stageB : 'done';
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
   * degrade, §5.1), but for a model file that did not arrive in an import on a phone or tablet: Resume gets it.
   * @param {Job} job @param {SongManifest} m
   * @param {boolean} [mix] from the full mix, before the stems or without them: stage B is still to do then
   * @returns {Promise<{ stageB: string, followerRef: any, error?: unknown }>}
   */
  async #stageB(job, m, mix = false) {
    const { signal } = job.ctrl;
    const songId = m.songId;
    const source = this.#stageBSource(job, m, mix);
    const done = mix ? { status: 'stage-a', stageB: 'pending' } : { status: 'done', stageB: 'done' };
    job.anStage = 'analyze-b';
    this.#stage(job, 'analyze-b', { state: 'running', value: 0, max: 1, label: '' });
    await this.#songs.patch(songId, { analysis: { stageB: 'running' } });
    try {
      const r = await this.#analyse(job, OP.AN_STAGE_B, { songId, ...source, frames: m.frames, dir: this.#songs.paths(songId).analysisDir }, 'analyze-b');
      await this.#songs.patch(songId, (/** @type {SongManifest} */ cur) => ({
        analysis: { ...done, error: undefined },
        followerRefs: mergeFollowerRefs(cur.followerRefs, r?.followerRef ?? null),
      }));
      const key = r?.key ? `${['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'][r.key.tonic]} ${r.key.mode}` : '';
      this.#stage(job, 'analyze-b', { state: 'done', label: key ? `Key: ${key}` : '' });
      return { stageB: done.stageB, followerRef: r?.followerRef ?? null };
    } catch (e) {
      const cancelled = isAbort(e) && signal.aborted;
      const over = cancelled || (this.#life && isWhole(job) && isNoFile(e));
      if (over || mix) {
        await this.#songs.patch(songId, { analysis: { status: 'stage-a', stageB: 'pending' } }).catch(() => {});
        this.#stage(job, 'analyze-b', { state: cancelled ? 'cancelled' : 'failed', label: cancelled ? 'Cancelled' : messageOf(e) });
        if (over) throw e;
        console.warn('import: no chords from the full mix', e);
        return { stageB: 'failed', followerRef: null, error: e };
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

  /**
   * What the chords, the jump points and the player's reference come from: the stems, or without them the full mix, which
   * has no part of the player.
   * @param {Job} job @param {SongManifest} m @param {boolean} mix
   */
  #stageBSource(job, m, mix) {
    const paths = this.#songs.paths(m.songId);
    if (mix) return { modelId: 'mix', stem: null, stemPaths: { mix: paths.mix } };
    const modelId = /** @type {any} */ (m.separation.modelId);
    return { modelId, stem: this.#jobStem(job, modelId), stemPaths: paths.stems(modelId) };
  }

  // ---- repair and regrid -----------------------------------------------------------------------------

  /**
   * Common start of repair/regrid: hold the song, check it is separated (a regrid also takes one that plays as the full
   * mix), start a 4-thread analysis worker (on a phone or tablet the import worker does it, `#analyse`).
   * @param {Job} job
   */
  async #analysisJobStart(job) {
    const { signal } = job.ctrl;
    const songId = /** @type {string} */ (job.songId);
    this.#hold(job);
    const m = await this.#songs.get(songId);
    if (!m) throw Object.assign(new Error(`song ${songId} does not exist`), { name: 'NotFoundError' });
    job.title = m.title;
    if (m.separation.status !== 'done' && !(job.kind === 'regrid' && await this.#songs.mixReady(songId))) {
      throw new Error('the song is not separated yet; resume its import first');
    }
    for (const s of ['hash', 'decode', 'model', 'separate']) this.#stage(job, s, { state: 'skipped', label: 'Not needed' });
    if (!this.#life) {
      job.an = this.#workers.freshWorker('analysis');
      await job.an.call(OP.AN_INIT, { modelSource: modelSource(), numThreads: 4 }, { signal });
      signal.throwIfAborted();
    }
    return m;
  }

  /** The mix of a song for stage A; a phone or tablet reads it in the worker. @param {Job} job @param {SongManifest} m @returns {Promise<Pcm|null>} */
  async #savedMix(job, m) {
    if (!(await this.#mixOk(m))) throw new NeedsFileError(m.songId, m.fileName);
    if (this.#life) return null;
    const pcm = pcmFromS16(await this.#opfs.readFile(this.#songs.paths(m.songId).mix), m.frames);
    job.ctrl.signal.throwIfAborted();
    return pcm;
  }

  /** @param {Job} job */
  async #runRepair(job) {
    let m = await this.#analysisJobStart(job);
    const songId = m.songId;
    const modelId = /** @type {any} */ (m.separation.modelId);
    const paths = this.#songs.paths(songId);
    /** @type {string[]} */ const ran = [];
    let a = await this.#songs.loadAnalysis(songId);
    if (m.analysis.error === NO_ANALYSIS) {
      // The page died in it twice. Only "Try again" in Songs starts it once more.
      if (!a) throw new Error(NO_ANALYSIS);
      return { songId, stageB: m.analysis.stageB, followerRef: null, ran };
    }
    // No stem term (D28): stage B is a property of the song, and an instrument change needs only the
    // follower reference below.
    const needB = !a || m.analysis.stageB !== 'done' || a.stageB !== 'done' || a.inputs?.stemsModelId !== modelId;
    if (needB) await this.#askModels(job, a ? CHORD_MODELS : ANALYSIS_MODELS);
    if (!a) {
      a = await this.#stageA(job, { songId, manifest: m, pcm: await this.#savedMix(job, m), frames: m.frames });
      ran.push('stage-a');
      m = /** @type {SongManifest} */ (await this.#songs.get(songId));
    } else {
      this.#stage(job, 'analyze-a', { state: 'skipped', label: 'Already done' });
    }
    let b = { stageB: m.analysis.stageB, followerRef: /** @type {any} */ (null) };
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
      job.anStage = 'analyze-b';
      const r = await this.#analyse(job, OP.AN_FOLLOWER_REF, {
        songId, modelId, stem, stemPaths: paths.stems(modelId), frames: m.frames, sr: SAMPLE_RATE, dir: paths.analysisDir,
      }, 'analyze-b');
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
    const mix = m.separation.status !== 'done';
    const paths = this.#songs.paths(songId);
    if (!(await this.#mixOk(m))) throw new NeedsFileError(songId, m.fileName);
    const noBeats = await this.#opfs.fileSize(paths.beatLogits) === null;
    await this.#askModels(job, noBeats ? ANALYSIS_MODELS : ['linkseg', ...CHORD_MODELS]);
    if (noBeats) {
      // No cached logits (stage A never finished): a full stage A with the user's grid edits, then stage B.
      const again = Boolean(await this.#songs.loadAnalysis(songId));
      const a = await this.#stageA(job, { songId, manifest: m, pcm: await this.#savedMix(job, m), frames: m.frames }, again);
      const b = await this.#stageB(job, /** @type {SongManifest} */ (await this.#songs.get(songId)), mix);
      this.#stage(job, 'save', { state: 'done', label: '' });
      return { songId, stageB: b.stageB, followerRef: b.followerRef, beats: a.beats.length };
    }
    job.anStage = 'analyze-a';
    this.#stage(job, 'analyze-a', { state: 'running', value: null, label: 'Rebuilding the beat grid' });
    // No 'running' in the manifest: the old analysis stays valid until the worker replaces it as its last step, so
    // a page that closes meanwhile leaves a song that still plays.
    /** @type {any} */ let r;
    try {
      r = await this.#analyse(job, OP.AN_REGRID, {
        songId, dir: paths.analysisDir, ...this.#stageBSource(job, m, mix), frames: m.frames, mixPath: paths.mix, user: m.user,
      }, null);
    } catch (e) {
      const cancelled = isAbort(e) && signal.aborted;
      this.#stage(job, job.anStage, { state: cancelled ? 'cancelled' : 'failed', label: cancelled ? 'Cancelled' : messageOf(e) });
      throw e;
    }
    const stageB = mix ? 'pending' : 'done';
    await this.#songs.patch(songId, (/** @type {SongManifest} */ cur) => ({
      analysis: { status: mix ? 'stage-a' : 'done', stageB, error: undefined },
      followerRefs: mergeFollowerRefs(cur.followerRefs, r.followerRef ?? null),
    }));
    this.#stage(job, 'analyze-a', { state: 'done', label: `${r.beats?.length ?? 0} beats` });
    this.#stage(job, 'analyze-b', { state: 'done', label: '' });
    this.#stage(job, 'save', { state: 'done', label: '' });
    return { songId, stageB, followerRef: r.followerRef ?? null, beats: r.beats?.length ?? 0 };
  }
}

/**
 * Feature entry point (js/features.js): registers `ctx.services.importer`, wires `#song-file` and the
 * `#library-card` drop target, and writes `store.library`.
 * @param {AppContext} ctx
 */
export async function install(ctx) {
  const pipeline = new ImportPipeline(ctx);
  /** @type {any} */ (ctx.services).importer = pipeline;
  if (typeof document !== 'undefined') pipeline.attach(document);
  onLockAsked(() => pipeline.save());
  await pipeline.recover().catch((e) => console.warn('import: could not look for unfinished imports', e));
  await pipeline.refreshLibrary();
}
