// The play session: one open song, its stems, grid and engine (ARCHITECTURE.md §2.10, §7.5–7.7, §9.1, §11.4).
//
// `SongSession` (registered as `ctx.services.session`):
// - open(songId): manifest and analysis through `ctx.services.songs`, one Pcm per stem filled by the io worker
//   (`io/load-stems`), a `Grid`, the engine (created once per AudioContext) and `engine.load(...)`. The previous
//   song's Pcm references are dropped first (the engine unloads them), so they can be collected.
// - Repair on open: when stage B is pending or failed, or no follower reference matches (44100, FEATURE_VERSION,
//   modelId, the player's stem), the importer's `repair(songId, {stem})` runs in the background ("Finishing
//   analysis…") and the analysis is re-read when it resolves; playback continues meanwhile. An analysis that
//   lacks the song's grid edits is updated by a regrid instead. A song with no usable analysis at all
//   is repaired before it can play.
// - Without stems (`mixOnly`): before its separation is done, or when it is skipped, a song plays `mix.s16` as one
//   track, "Full mix", as soon as its bars and chords are known. The engine holds it in the lane `other` with no
//   instrument stem; that stays in here, the views read `mixOnly`. There is no part to mute, no guide, no reference and
//   no repair, and the mix is not saved. `loadStems()` opens the song again with its stems, at the same place. A song
//   whose bars could not be found (`noBars`) plays on a made-up grid (js/play/bare-grid.js), which only seeks and loops.
// - Your instrument (D26-D32): the song is opened with the normalized `settings.instrument`
//   (`instrument`, also `store.song.instrument`) and its stem (`instrumentStem`). Changing the setting reopens the
//   song (the Pcm is reused, also after two quick changes; the overview is recomputed without the new part) unless
//   the stem stays the same (SCNet guitar ↔ keys: both are "Other") or a newer open or close is already queued
//   (it reads the setting itself). Song data is keyed by the stem: the repair builds that stem's follower
//   reference and rates (`an/follower-ref`, about 0.5–1 s; never stage B), and nav reads that stem's rates
//   (`navRates`). A switch while a repair runs checks again when it ends. A
//   reopen that fails at its checks gives one alert and is not retried: a loaded song keeps its old part (a regrid
//   of it still applies), and a failed open that leaves a song unloaded (its superseded reopen or first open) closes it.
// - Transport: play (with the effective count-in) / pause / stop / to start / seek, tempo, the section loop,
//   the mix (instrument stem muted at −12 dB by default; force-muted while Follow mode runs without headphones,
//   §8.6), the transport cues `start-stop`, `count-in`, `tap-tempo` (§9.1) and the keyboard commands (§11.4).
// - What the system does to the sound (§15.6): a call or another app that stops the audio context pauses the song at the
//   place that was heard (`engine.halt()`), and only Play starts it again. When Play cannot wake the context the song stays
//   paused and the status says why. `store.audioLife` and EV.AUDIO_LIFE tell the views.
// - Persists `user.tempoPct`, `user.countIn`, `user.mix` and `user.lastX` into the manifest (debounced). A mix
//   records its part as `user.mixPart`; opened with another part, the rows of both parts take their defaults, so your
//   new part is muted and the old one plays (D32). On a phone or tablet the place also goes to js/play/restore.js.
// - Writes the store paths `song`, `transport` (10 Hz), `mix`, `loop`, `countIn` (the effective value) and `audioLife`, and
//   emits `song-opened`/`song-closed`, `transport`, `section` and the engine's edge events on the bus.
// Session events (on the SongSession itself): 'status' {text}, 'loading' {songId, title}, 'loaded' {songId},
// 'analysis' {songId, engine}, 'peaks' {songId}, 'closed' {songId}.
// The pure helpers at the top are exported for tests; nothing touches browser globals at import time.

import { claimMedia, ensureRunning, suspendOwn, usePlayback, watchContext } from '../../shared/audio-session.js';
import { getDevice } from '../../shared/device.js';
import { heldElsewhere, holdPlaying } from '../../shared/heavy-lock.js';
import { closeSharedContext, sinkSwitching, sleepSharedContext, wakeSharedContext } from '../audio/context.js';
import { PCM_SCALE, SAMPLE_RATE } from '../contracts/constants.js';
import { ENGINE_EV, EV, TRANSPORT_CUES, emit, on } from '../contracts/events.js';
import { Grid } from '../contracts/grid.js';
import {
  INSTRUMENT_LABELS, PART_NOUNS, followerRefMissing, normalizeInstrument, partMissing,
} from '../contracts/instruments.js';
import { OP } from '../contracts/messages.js';
import { SEPARATION_MODEL_IDS } from '../contracts/models.js';
import { createPcm, pcmViews } from '../contracts/sab-layouts.js';
import { STEMS_6, STEM_LABELS, instrumentStem as instrumentStemFor, stemsForModel } from '../contracts/stems.js';
import { median } from '../dsp/stats.js';
import { PlaybackEngine } from '../engine/engine.js';
import { wasReported } from '../import/pipeline.js';
import { onLockAsked } from '../lock.js';
import { NO_ANALYSIS } from '../storage/song-store.js';
import { sessionActive } from '../ui/host-tab.js';
import { getWorker } from '../util/worker-pool.js';
import { NEEDS_STEMS, NO_BARS, bareAnalysis } from './bare-grid.js';
import { savePlace, savedPlace } from './restore.js';

/** @typedef {import('../contracts/types.js').AppContext} AppContext */
/** @typedef {import('../contracts/types.js').StemName} StemName */
/** @typedef {import('../contracts/types.js').SongManifest} SongManifest */
/** @typedef {import('../contracts/types.js').Analysis} Analysis */
/** @typedef {import('../contracts/types.js').Pcm} Pcm */
/** @typedef {import('../contracts/types.js').Instrument} Instrument */
/** @typedef {{ mute: boolean, solo: boolean, volDb: number }} StemMix */
/** @typedef {{ enabled: boolean, bars: number }} CountIn */
/** @typedef {{ min: Float32Array, max: Float32Array, peak: number, durationS: number }} Peaks */

/** Number of min/max bins of the waveform overview (§2.10). */
const PEAK_BINS = 2000;
/** The instrument stem's default guide volume (§7.5). */
export const GUIDE_VOL_DB = -12;
/** Manual tempo range in percent (§7.4). */
const TEMPO_RANGE = Object.freeze([50, 150]);
/** Below this tempo the transport shows a warning (§2.10). */
export const TEMPO_WARN_PCT = 75;
/** Taps further apart than this start a new tap-tempo sequence. */
const TAP_RESET_MS = 2000;
/** store.transport refresh period (≤ 10 Hz, §2.3). */
const TRANSPORT_MS = 100;
/** Debounce of manifest writes (each patch rewrites the manifest). */
const PERSIST_MS = 400;
/** Stage B states that a repair on open can fix (§4.7). */
const REPAIRABLE_STAGE_B = new Set(['pending', 'failed']);
/** What the views say for each `store.audioLife`. */
export const AUDIO_TEXT = Object.freeze({
  running: '',
  interrupted: 'Another app or a call stopped the sound. Press Play to go on.',
  blocked: 'The device is still using the audio. End the call or the other sound, then press Play.',
});
/** Status lines about the audio; the next Play clears them. */
const BLOCKED = AUDIO_TEXT.blocked;
const RESTARTED = 'The audio was restarted. If the sound is still late, close this tab and open the page in a new one.';
/** The status lines that are announced as well, for the other views and tabs. */
export const ANNOUNCED = Object.freeze([BLOCKED, RESTARTED]);
/** Android: more underruns than this within the time count as a sound that crackles. */
const CRACKLE = Object.freeze({ underruns: 3, withinMs: 10000 });

/** @param {number} v @param {number} lo @param {number} hi */
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

/**
 * The effective count-in (§7.6): the song's override when set, else the Settings defaults.
 * @param {{ countIn?: CountIn | null } | null | undefined} user manifest.user
 * @param {{ countIn: boolean, countInBars: number }} defaults Settings values
 * @returns {CountIn}
 */
function effectiveCountIn(user, defaults) {
  const o = user?.countIn;
  if (o && typeof o === 'object') return { enabled: Boolean(o.enabled), bars: o.bars === 2 ? 2 : 1 };
  return { enabled: Boolean(defaults.countIn), bars: defaults.countInBars === 2 ? 2 : 1 };
}

/**
 * Default mix of a stem: the instrument stem is muted at −12 dB (a quiet guide when unmuted), the rest at 0 dB.
 * @param {StemName} stem
 * @param {StemName|null} instrument
 * @returns {StemMix}
 */
function defaultStemMix(stem, instrument) {
  return stem === instrument ? { mute: true, solo: false, volDb: GUIDE_VOL_DB } : { mute: false, solo: false, volDb: 0 };
}

/**
 * The song's mix: the saved `user.mix` entry of each stem, else its default. A mix saved for another part
 * (`savedPart`, D32) keeps every row except the old and the new part's, which take their
 * defaults: your new part starts muted as a guide and the old one plays like any backing stem. With the same part
 * every saved row applies.
 * @param {readonly StemName[]} stems
 * @param {StemName|null} instrument
 * @param {Partial<Record<StemName, Partial<StemMix>>> | null | undefined} saved
 * @param {StemName|null} savedPart the part the mix was saved for (`user.mixPart`), which may be a stem the current
 *   model lacks (the song was separated again); null without a saved mix
 * @returns {Record<StemName, StemMix>}
 */
export function songMix(stems, instrument, saved, savedPart) {
  const swapped = savedPart !== instrument;
  /** @type {Record<string, StemMix>} */
  const out = {};
  for (const s of stems) {
    const d = defaultStemMix(s, instrument);
    const v = swapped && (s === savedPart || s === instrument) ? undefined : saved?.[s];
    out[s] = {
      mute: typeof v?.mute === 'boolean' ? v.mute : d.mute,
      solo: typeof v?.solo === 'boolean' ? v.solo : d.solo,
      volDb: typeof v?.volDb === 'number' && Number.isFinite(v.volDb) ? clamp(v.volDb, -60, 6) : d.volDb,
    };
  }
  return /** @type {Record<StemName, StemMix>} */ (out);
}

/**
 * Tempo in percent from tapped times (§9.1 `tap-tempo`): the median inter-tap interval against the local BPM.
 * A tapped tempo is folded by ×2 or ÷2 to the candidate nearest the current tempo (players often tap half or
 * double time). Needs at least three taps.
 * @param {number[]} tapsMs tap times in ms, ascending
 * @param {number} localBpm the song's local tempo at the position
 * @param {number} [currentPct] the current tempo in percent
 * @returns {number|null} integer percent in [50, 150], or null when it cannot be computed
 */
export function tapTempoPct(tapsMs, localBpm, currentPct = 100) {
  if (tapsMs.length < 3 || !(localBpm > 0)) return null;
  const iv = [];
  for (let i = 1; i < tapsMs.length; i++) iv.push(tapsMs[i] - tapsMs[i - 1]);
  const med = median(iv);
  if (!(med > 0)) return null;
  const pct = (100 * 60000) / med / localBpm;
  const cands = [pct, pct * 2, pct / 2].filter((p) => p >= TEMPO_RANGE[0] - 0.5 && p <= TEMPO_RANGE[1] + 0.5);
  if (!cands.length) return null;
  cands.sort((a, b) => Math.abs(a - currentPct) - Math.abs(b - currentPct));
  return clamp(Math.round(cands[0]), TEMPO_RANGE[0], TEMPO_RANGE[1]);
}

/** @param {Analysis} analysis */
const fromTruth = (analysis) => analysis.sectionsSource === 'truth' || analysis.inputs?.models?.beatthis === 'truth';

/**
 * Whether the song's grid edits (meter, tempo scale, downbeat shift) are not in its analysis: the page closed
 * while the beat grid was being updated. Analyses built from a song's truth are never re-run.
 * @param {SongManifest} manifest
 * @param {Analysis|null} analysis
 */
export function gridEditsPending(manifest, analysis) {
  const applied = analysis?.gridFlags?.user;
  const wanted = manifest.user;
  if (!applied || !wanted || fromTruth(/** @type {Analysis} */ (analysis))) return false;
  return (wanted.meter ?? null) !== applied.meter || (wanted.tempoScale ?? 1) !== applied.tempoScale
    || (wanted.downbeatShift ?? 0) !== applied.downbeatShift;
}

/**
 * Whether a song needs a repair job on open (§2.10, §4.7), and why. `regrid`: the analysis lacks the song's grid
 * edits, so `an/regrid` re-runs the grid, sections and stage B from the cached logits (never separation); it also
 * covers the other two. `followerRef` (D27, D29): the player's stem has no usable reference (`followerRefMissing`).
 * @param {SongManifest} manifest
 * @param {Analysis|null} analysis
 * @param {StemName} stem the player's stem
 * @returns {{ stageB: boolean, followerRef: boolean, regrid: boolean }}
 */
export function repairNeeds(manifest, analysis, stem) {
  const mB = manifest.analysis?.stageB;
  const aB = analysis?.stageB;
  // Chords from the full mix (`stemsModelId: 'mix'`) are not those of the stems.
  const stageB = REPAIRABLE_STAGE_B.has(String(mB)) || (aB !== undefined && aB !== 'done') || analysis?.inputs?.stemsModelId === 'mix';
  const regrid = manifest.separation?.status === 'done' && gridEditsPending(manifest, analysis);
  return { stageB, followerRef: followerRefMissing(manifest, analysis, stem), regrid };
}

/**
 * Min/max overview of the mono sum of `views` (§2.10 `peaks`). Yields to the event loop between slices when
 * `yieldFn` is given, so a long song does not block the page.
 * @param {Int16Array[][]} views per stem, planar channels of int16 × PCM_SCALE
 * @param {number} frames
 * @param {{ bins?: number, yieldFn?: (() => Promise<void>) | null, isStale?: () => boolean }} [o]
 * @returns {Promise<Peaks|null>} null when `isStale()` became true
 */
export async function computePeaks(views, frames, { bins = PEAK_BINS, yieldFn = null, isStale = () => false } = {}) {
  const min = new Float32Array(bins);
  const max = new Float32Array(bins);
  let peak = 0;
  const chans = views.flat();
  // Σ over stems of the channel mean, (L + R) / 2 per stem, from the int16 sum that the loop makes.
  const scale = PCM_SCALE * (chans.length ? views.length / chans.length : 1);
  const sliceFrames = 1 << 18;
  let done = 0;
  for (let b = 0; b < bins; b++) {
    const f0 = Math.floor((b * frames) / bins);
    const f1 = Math.max(f0 + 1, Math.floor(((b + 1) * frames) / bins));
    let lo = Infinity;
    let hi = -Infinity;
    for (let f = f0; f < f1 && f < frames; f++) {
      let s = 0;
      for (let c = 0; c < chans.length; c++) s += chans[c][f];
      if (s < lo) lo = s;
      if (s > hi) hi = s;
    }
    if (lo === Infinity) { lo = 0; hi = 0; }
    lo *= scale;
    hi *= scale;
    min[b] = lo;
    max[b] = hi;
    peak = Math.max(peak, -lo, hi);
    done += f1 - f0;
    if (yieldFn && done >= sliceFrames) {
      done = 0;
      await yieldFn();
      if (isStale()) return null;
    }
  }
  return { min, max, peak, durationS: frames / SAMPLE_RATE };
}

/**
 * Tell from the number of underruns so far, asked about once a second, whether the sound crackles.
 * @returns {(underruns: number, nowMs: number) => boolean}
 */
export function crackleTest() {
  /** @type {{ n: number, t: number }[]} */
  const seen = [];
  return (n, t) => {
    seen.push({ n, t });
    while (t - seen[0].t > CRACKLE.withinMs) seen.shift();
    return n - seen[0].n > CRACKLE.underruns;
  };
}

const sleep = (/** @type {number} */ ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
/** Let the page breathe between slices of work. */
const yieldToPage = () => sleep(0);

const ACTIVE_JOB = new Set(['queued', 'running', 'paused', 'cancelling']);
/** The importer's jobs that are not over. @param {any} importer @returns {any[]} */
const activeJobs = (importer) => (importer?.jobs?.() ?? []).filter((/** @type {any} */ j) => ACTIVE_JOB.has(j.status));

/** @param {unknown} e */
const isAbort = (e) => /** @type {any} */ (e)?.name === 'AbortError';

/** @param {unknown} e */
const messageOf = (e) => (e instanceof Error ? e.message : String(e));

export class SongSession extends EventTarget {
  /** @type {AppContext} */ #ctx;
  /** @type {PlaybackEngine|null} */ #engine = null;
  /** @type {Promise<PlaybackEngine>|null} */ #enginePromise = null;
  /** @type {string|null} */ #songId = null;
  /** @type {string|null} the song the latest open() asked for (null after close()), until that request settles */
  #wanted = null;
  /** @type {SongManifest|null} */ #manifest = null;
  /** @type {Analysis|null} */ #analysis = null;
  /** @type {Grid|null} */ #grid = null;
  /** @type {Partial<Record<StemName, Pcm>>|null} */ #pcm = null;
  /** @type {string|null} the song `#pcm` holds, so a reopen still counts as one while it is reloading */
  #pcmSong = null;
  /** @type {StemName[]} */ #stems = [];
  /** @type {StemName|null} */ #instrument = null;
  /** @type {Instrument|null} the normalized `settings.instrument` the song was opened with */ #instrumentId = null;
  /** The song plays as one full mix. */ #mixOnly = false;
  /** Its bars are not known: `#analysis` is made up. */ #noBars = false;
  /** @type {Peaks|null} */ #peaks = null;
  /** @type {Record<string, StemMix>} */ #mix = {};
  #loaded = false;
  /** The play() still waiting to start, or null; pause() and stop() clear it. @type {object|null} */
  #starting = null;
  #gen = 0;
  /**
   * Counts the times the session left the song it held (`#leave`: an open past its checks, `#unpublish`). A job of
   * the open song (a regrid) is stale once it moves. Unlike `#gen`, a request that fails at its checks leaves the
   * song as it was and does not move it.
   */
  #epoch = 0;
  /** @type {Promise<unknown>} */ #queue = Promise.resolve();
  #status = '';
  /** @type {Promise<unknown>|null} */ #repair = null;
  /** @type {string|null} */ #repairSong = null;
  /** @type {string|null} a song reopened while its repair (or a regrid) ran: its repair run checks its needs again */
  #recheck = null;
  #regridding = false;
  /** @type {(() => void)[]} woken when the transport stops playing, on open() and close(), and by `#leave` (`#whenIdle`) */
  #idleWaiters = [];
  /** @type {number[]} */ #taps = [];
  /** @type {Record<string, any>} */ #pendingUser = {};
  /** @type {string|null} */ #pendingSong = null;
  /** @type {any} */ #persistTimer = null;
  /** @type {Promise<unknown>} */ #persisting = Promise.resolve();
  /** @type {any} */ #transportTimer = null;
  /** @type {string} */ #lastTransport = '';
  /** Bytes of the stems in memory. */ #heldBytes = 0;
  /** Tells the importer that they are gone. */ #letGo = () => {};
  /** The audio context that `watch()` follows. @type {AudioContext|null} */ #watched = null;
  /** Ends that. */
  #unwatch = () => {};
  /** The media controls of Android. @type {ReturnType<typeof claimMedia>} */
  #media;
  /** @type {ReturnType<typeof setTimeout>|undefined} */ #sleepTimer;
  /** @type {ReturnType<typeof setInterval>|undefined} */ #crackleTimer;
  /** The crackling was told once in this page. */ #crackled = false;
  /** The band has played since the context last started, so its output may be another one by now. */ #outputOld = false;
  /** Ends the repair that an open waits for on a phone or tablet. @type {(() => void)|null} */
  #cancelRepair = null;
  #forcedApplied = false;
  #reloading = false;
  /** @type {string} */ #busState = 'stopped';

  /** @param {AppContext} ctx */
  constructor(ctx) {
    super();
    this.#ctx = ctx;
    // The buttons stay while another tool shows, where the song must not start: nothing there shows or stops it.
    const here = (/** @type {() => void} */ fn) => () => { if (sessionActive()) fn(); };
    const cue = (/** @type {string} */ name) => here(() => emit(ctx.bus, EV.CUE, { cue: name, phase: 'tap', time: performance.now(), source: 'media' }));
    this.#media = claimMedia({
      title: '', onPlay: here(() => { void this.play(); }), onPause: () => this.pause(), onStop: () => this.#onMediaStop(),
      onNext: cue('next'), onPrevious: cue('previous'),
    });
  }

  // ------------------------------------------------------------------ getters

  /** The open song as in `store.song`, or null. */
  get song() { return this.#ctx.store.get('song'); }
  /** Song id of the open (or opening) song. */
  get songId() { return this.#songId; }
  /** A copy of the open song's manifest as last read. */
  get manifest() { return this.#manifest ? structuredClone(this.#manifest) : null; }
  /** @returns {Grid|null} */
  get grid() { return this.#loaded ? this.#grid : null; }
  /** Null also while the bars of the open song are not known. @returns {Analysis|null} */
  get analysis() { return this.#loaded && !this.#noBars ? this.#analysis : null; }
  /** True while the open song plays as one full mix, without stems. */
  get mixOnly() { return this.#loaded && this.#mixOnly; }
  /** True while the bars of the open song are not known: `grid` then only divides it into equal parts. */
  get noBars() { return this.#loaded && this.#noBars; }
  /** Whether the open song has your part as a stem. */
  get canMutePart() { return this.#instrument !== null; }
  /** The playback engine (created on the first open; null before). */
  get engine() { return this.#engine; }
  /** Waveform overview of the backing (2,000 min/max bins), null until computed. */
  get peaks() { return this.#loaded ? this.#peaks : null; }
  /** True once the open song is loaded into the engine and can play. */
  get loaded() { return this.#loaded; }
  /** Text shown in `#play-status` ('' when idle). */
  get status() { return this.#status; }
  /** True while a repair or regrid job for the open song runs. */
  get busy() { return Boolean(this.#repair) || this.#regridding; }
  /** True while a regrid job runs. */
  get regridding() { return this.#regridding; }
  /** The stems of the open song (model order). */
  get stems() { return [...this.#stems]; }
  /** The instrument stem of the open song (null when none is open). */
  get instrumentStem() { return this.#instrument; }
  /**
   * The player's instrument the open song was opened with (the normalized setting, D26); null when no song is
   * open, so readers fall back to Settings. Follow mode, the mixer and the bench read it rather than Settings, so
   * they agree with `instrumentStem` during a reopen.
   * @returns {Instrument|null}
   */
  get instrument() { return this.#instrumentId; }
  /** True while the instrument stem is force-muted (Follow mode without headphones, §8.6). */
  get guideForced() {
    return Boolean(this.#ctx.store.get('follow')?.enabled) && !this.#ctx.settings.get('headphones');
  }
  /** The open song and the place that is heard, or where the next Play starts; null when no song is open or it reloads. */
  get place() {
    const st = this.#reloading ? null : this.position();
    return st && { songId: /** @type {string} */ (this.#songId), x: Math.max(0, Math.round(st.x * 1000) / 1000) };
  }
  /** Bytes of the stems in memory. */
  heldBytes() { return this.#heldBytes; }
  /** Promise of the operations queued so far (open, close, reload). */
  get settled() { return this.#queue.then(() => {}, () => {}); }

  // ------------------------------------------------------------------ wiring

  /** Subscribe to the bus, the store and Settings (called once by install). */
  start() {
    const { bus, store, settings } = this.#ctx;
    on(bus, EV.COMMAND, (d) => this.#onCommand(/** @type {any} */ (d)?.command));
    on(bus, EV.CUE, (d) => this.#onCue(/** @type {any} */ (d)));
    let followed = false;
    store.subscribe('follow', (follow) => {
      this.#applyGuideForce();
      if (follow?.enabled && !followed) void wakeSharedContext(); // it may sleep since a pause
      followed = Boolean(follow?.enabled);
    });
    settings.subscribe('headphones', () => this.#applyGuideForce());
    settings.subscribe('countIn', () => this.#publishCountIn());
    settings.subscribe('countInBars', () => this.#publishCountIn());
    settings.subscribe('clickVolume', (v) => this.#engine?.setClickVolume(/** @type {number} */ (v)));
    settings.subscribe('defaultXfadeMs', (v) => this.#engine?.planner?.setDefaultXfadeMs(/** @type {number} */ (v)));
    settings.subscribe('instrument', (v) => this.#instrumentChanged(v, { announce: true }));
    const songs = /** @type {any} */ (this.#ctx.services).songs;
    songs?.addEventListener?.('change', (/** @type {CustomEvent} */ e) => {
      if (e.detail?.kind === 'delete' && e.detail.songId === this.#songId) this.close().catch(() => {});
    });
    if (typeof addEventListener === 'function') {
      addEventListener('pagehide', () => { this.#rememberPosition(); this.#flushPersist(); });
    }
    globalThis.navigator?.mediaDevices?.addEventListener?.('devicechange', () => this.#outputChanged());
    // Another page wants to run Session: save the place first, then let the song go. js/app.js ends the rest.
    onLockAsked(async () => {
      this.#rememberPosition();
      this.#starting = null;
      this.#engine?.halt();
      await this.flush();
      await this.close();
    });
  }

  /**
   * `settings.instrument` changed (D32), or (`announce` false) the latest open settled with the open song still
   * on an older part. With no song: nothing. The same stem (SCNet guitar ↔ keys), or a song without stems, only renames
   * the part; another stem, or a song still loading (it read the old setting), reopens the song. A newer open or close that is
   * already queued reads the setting itself when it runs, so the song it supersedes is not reopened.
   * @param {unknown} v the new setting
   * @param {{ announce: boolean }} o
   */
  #instrumentChanged(v, { announce }) {
    const songId = this.#songId;
    if (!songId) return;
    const id = normalizeInstrument(v) ?? 'guitar';
    if (this.#wanted === songId) {
      const modelId = this.#manifest?.separation.modelId;
      const next = this.#loaded && !this.#mixOnly && modelId ? instrumentStemFor(/** @type {any} */ (modelId), id) : null;
      if (this.mixOnly || (next !== null && next === this.#instrument)) {
        // SCNet guitar ↔ keys: the same "Other" stem, reference, rates and mix, so only the part's name changes.
        this.#instrumentId = id;
        const store = this.#ctx.store;
        const cur = store.get('song');
        if (cur?.songId === songId) store.set('song', { ...cur, instrument: id });
      } else {
        this.#peaks = null; // the overview is the backing without your part
        this.open(songId).catch((e) => { if (!wasReported(e)) this.#error('Could not reopen the song', e); });
      }
    }
    if (announce) this.#ctx.announce(`Your part is now ${INSTRUMENT_LABELS[id]}.`);
  }

  // ------------------------------------------------------------------ the audio context (§15.6)

  /**
   * Follow what the system does to the shared context, also while no song is open: the Test bench uses it then.
   * @param {AudioContext} ac
   */
  watch(ac) {
    if (ac === this.#watched) return;
    this.#unwatch();
    this.#watched = ac;
    /** The last stop was for a switch of the output: neither it nor the start after it comes from the system. */
    let switched = false;
    const off = watchContext(ac, {
      onExternalStop: (state) => {
        if (state === 'closed') return; // js/app.js closes it when another page runs Session
        switched = sinkSwitching();
        if (switched) return;
        this.#starting = null;
        this.#engine?.halt();
        this.#setAudioLife({ state: 'interrupted' });
      },
      onRemotePlay: () => {
        if (switched) return;
        this.#outputOld = false; // the context has just started
        if (sessionActive()) void this.play({ countIn: false });
        else void sleepSharedContext();
      },
    });
    const onState = () => {
      if (ac.state !== 'running') return;
      this.#outputOld = false;
      if (this.#status === BLOCKED) this.#setStatus('');
      this.#setAudioLife({ state: 'running' });
      this.#sleepLater();
    };
    ac.addEventListener('statechange', onState);
    this.#unwatch = () => {
      off();
      ac.removeEventListener('statechange', onState);
      this.#watched = null;
    };
    onState();
  }

  /**
   * Android: a call or another app has taken the sound from the page, while the context runs on. It is put to sleep, so
   * that whatever wakes it next also ends the state that is told here.
   */
  #onMediaStop() {
    const refused = this.#isStarting; // Play was pressed during the call
    this.#starting = null;
    this.#engine?.halt();
    this.#media.setState('paused');
    if (refused) this.#block();
    else this.#setAudioLife({ state: 'interrupted' });
    void sleepSharedContext();
  }

  /** A Play found the audio taken. */
  #block() {
    this.#setStatus(BLOCKED);
    this.#ctx.announce(BLOCKED);
    this.#setAudioLife({ state: 'blocked' });
  }

  /**
   * Tell the views, once per change; a restart and the crackling count as one.
   * @param {import('../contracts/types.js').AudioLife} life
   */
  #setAudioLife(life) {
    const { store, bus } = this.#ctx;
    if (!life.restarted && !life.crackling && life.state === store.get('audioLife')?.state) return;
    store.set('audioLife', life);
    emit(bus, EV.AUDIO_LIFE, life);
  }

  /** Whether Follow mode, a take or a calibration needs the context, also while the song is paused. */
  #contextInUse() {
    const s = /** @type {any} */ (this.#ctx.services);
    const take = s.takes?.status;
    return Boolean(s.follow?.enabled || take?.busy || take?.recording || s.calibration?.busy);
  }

  /** On a phone or tablet, suspend the context some time after the band has stopped: other apps get their sound back. */
  #sleepLater() {
    clearTimeout(this.#sleepTimer);
    const { handheld, limits } = getDevice();
    if (!handheld || !limits.suspendAfterMs || this.playing || this.#isStarting) return;
    this.#sleepTimer = setTimeout(() => {
      if (this.#contextInUse()) this.#sleepLater();
      else void sleepSharedContext();
    }, limits.suspendAfterMs);
  }

  /**
   * Whether the place on the screen may be wrong by the latency of an output that is not in use any more. WebKit reads the
   * latency only when a context starts, and it matters only where the engine must subtract it (js/engine/heard-clock.js).
   */
  #latencyOld() {
    const engine = this.#engine;
    return Boolean(this.#outputOld && engine?.heardClock?.early && engine.context.state === 'running'
      && getDevice().handheld && !this.#contextInUse());
  }

  /** Headphones came or went. */
  async #outputChanged() {
    this.#outputOld = true;
    if (this.playing || this.#isStarting || !this.#latencyOld()) return;
    const ac = /** @type {AudioContext} */ (this.#engine?.context);
    await suspendOwn(ac);
    await ensureRunning(ac);
  }

  /** Android: when the sound crackles with the small buffer, tell the views, once per page. @param {boolean} plays */
  #listenForCrackles(plays) {
    clearInterval(this.#crackleTimer);
    const ac = /** @type {any} */ (this.#engine?.context);
    if (!plays || this.#crackled || !getDevice().android || !ac?.playbackStats || this.#ctx.settings.get('audioBuffer') !== 'fast') return;
    const crackles = crackleTest();
    this.#crackleTimer = setInterval(() => {
      if (!crackles(ac.playbackStats.underrunEvents, performance.now())) return;
      clearInterval(this.#crackleTimer);
      this.#crackled = true;
      this.#setAudioLife({ state: 'running', crackling: true });
    }, 1000);
  }

  /**
   * For "Sound is late or gone?": throw the audio context away with everything on it, and load the song into a new one,
   * paused at its place. A round trip measured before does not count any more.
   * @returns {Promise<boolean>} whether the song, if one was open, is there again
   */
  async restartAudio() {
    const s = /** @type {any} */ (this.#ctx.services);
    const fade = this.playing ? (this.#engine?.planner?.lSched ?? 0) + 0.05 : 0;
    this.pause();
    await Promise.allSettled([s.takes?.cancel?.(), s.calibration?.cancel?.(), s.follow?.enabled && s.follow.disable()]);
    await sleep(fade * 1000); // by the clock of the page: the one of the context may stand still
    await this.#enqueue(async () => {
      const engine = this.#engine;
      this.#engine = null;
      this.#enginePromise = null;
      this.#unwatch();
      this.#media.release();
      // Not awaited: the nodes go with their context, and on one that stands still they never answer.
      engine?.dispose().catch(() => {});
      await closeSharedContext();
      this.#setAudioLife({ state: 'running', restarted: true });
    });
    if (this.#wanted) {
      const opened = this.open(this.#wanted);
      const gen = this.#gen;
      try {
        await opened;
      } catch (e) {
        if (!wasReported(e)) this.#error('Could not restart the audio', e);
        // An open that fails at its first checks leaves the song as it was, but nothing plays it any more.
        if (!this.#engine && gen === this.#gen) await this.close();
        return false;
      }
    }
    this.#setStatus(RESTARTED);
    this.#ctx.announce(RESTARTED);
    return true;
  }

  // ------------------------------------------------------------------ open / close

  /**
   * Open a song: load its stems and analysis into the engine. Resolves once it can play. Calls are queued; a
   * newer open supersedes an older one still loading (the older one then resolves without loading).
   * @param {string} songId
   * @returns {Promise<void>}
   */
  open(songId) {
    const gen = ++this.#gen;
    this.#wanted = songId;
    for (const w of this.#idleWaiters.splice(0)) w(); // a regrid waiting for the pause checks again (it gives up at #leave)
    this.#cancelRepair?.();
    return this.#enqueue(async () => {
      let failed = false;
      try {
        await this.#open(songId, gen);
      } catch (e) {
        failed = true;
        throw e;
      } finally {
        if (gen === this.#gen) {
          // A failed request whose song is still the open one stopped at its checks, before it left the song (gone
          // from the library, not separated any more, an unknown model), or after the song was loaded again. Still
          // loaded, the song keeps the part it has and gets back the overview an instrument change dropped.
          // A failed request that leaves a song unloaded (the song's own open or reopen superseded while it loaded,
          // then this request for it or for another song failed at its checks): nothing will finish that load, so the
          // song is closed, as when a reopen fails while it loads.
          const openSongFailed = failed && songId === this.#songId;
          const closeLeftover = failed && this.#songId !== null && !this.#loaded;
          if (closeLeftover) {
            this.#setStatus('');
            this.#unpublish(this.#songId, { silent: true });
          } else if (openSongFailed && !this.#peaks) {
            this.#computePeaks(gen);
          }
          // Settled as the latest request: from now on the open song is the target. An open of another song that
          // failed before it left the open song skipped that song's instrument change, so the change applies now.
          // Not after a failed request for the open song itself: that request was the change, and repeating it
          // would only fail again, a read and an error on every turn without end.
          this.#wanted = this.#songId;
          const setting = this.#ctx.settings.get('instrument');
          if (!openSongFailed && this.#loaded && this.#instrumentId !== (normalizeInstrument(setting) ?? 'guitar')) {
            this.#instrumentChanged(setting, { announce: false });
          }
          // Last, so an open() asked while the engine lets go is not overwritten above (#wanted).
          if (closeLeftover) await this.#releaseAfterFailure();
        }
      }
    });
  }

  /**
   * Open the song again with its stems, paused at the same place and with the same loop.
   * @returns {Promise<void>}
   */
  async loadStems() {
    const songId = this.#songId;
    if (!songId || !this.mixOnly) return;
    const loop = this.#ctx.store.get('loop');
    this.pause();
    await this.open(songId);
    if (loop.enabled && this.#songId === songId) await this.setLoop(loop);
  }

  /**
   * Close the open song: persist, stop, release the stems.
   * @returns {Promise<void>}
   */
  close() {
    this.#gen += 1;
    this.#wanted = null;
    for (const w of this.#idleWaiters.splice(0)) w();
    this.#cancelRepair?.();
    return this.#enqueue(() => this.#close());
  }

  /** @param {string} text */
  #setStatus(text) {
    if (!text && this.noBars) text = NO_BARS;
    if (text === this.#status) return;
    this.#status = text;
    this.dispatchEvent(new CustomEvent('status', { detail: { text } }));
  }

  /** @param {string} message @param {unknown} err */
  #error(message, err) {
    console.warn(`session: ${message}`, err);
    emit(this.#ctx.bus, EV.ERROR, { message: `${message}: ${messageOf(err)}`, detail: err instanceof Error ? err : String(err), fatal: false });
  }

  /** Create the engine once per AudioContext (§2.10). @param {StemName|null} instrument */
  #ensureEngine(instrument) {
    if (!this.#enginePromise) {
      this.#enginePromise = (async () => {
        const ac = await this.#ctx.getAudioContext();
        const engine = await PlaybackEngine.create(ac, {
          stems: [...STEMS_6], instrumentStem: instrument, settings: this.#ctx.settings, bus: this.#ctx.bus,
        });
        this.#wireEngine(engine);
        this.watch(ac);
        this.#engine = engine;
        return engine;
      })();
      this.#enginePromise.catch(() => { this.#enginePromise = null; });
    }
    return this.#enginePromise;
  }

  /** Re-emit engine events on the bus (§3.6) and follow the transport state. @param {PlaybackEngine} engine */
  #wireEngine(engine) {
    const bus = this.#ctx.bus;
    engine.addEventListener(ENGINE_EV.TRANSPORT, (e) => this.#onEngineTransport(/** @type {CustomEvent} */ (e).detail.state));
    engine.addEventListener(ENGINE_EV.SECTION, (e) => {
      const index = /** @type {CustomEvent} */ (e).detail.index;
      if (!this.#loaded || !this.#grid) return;
      const section = index >= 0 && index < this.#grid.nSections ? { ...this.#grid.section(index) } : null;
      emit(bus, EV.SECTION, { index, section });
    });
    for (const [name, ev] of [
      [ENGINE_EV.EDGE_COMMITTED, EV.EDGE_COMMITTED], [ENGINE_EV.EDGE_PASSED, EV.EDGE_PASSED], [ENGINE_EV.EDGE_CANCELLED, EV.EDGE_CANCELLED],
    ]) {
      engine.addEventListener(name, (e) => { if (this.#loaded) emit(bus, ev, { edge: /** @type {CustomEvent} */ (e).detail.edge }); });
    }
  }

  /**
   * Engine transport changes → store.transport now, and `transport` on the bus once per actual change.
   * @param {string} state
   */
  #onEngineTransport(state) {
    const engine = this.#engine;
    if (!engine || !this.#songId) return;
    const plays = state === 'playing' || state === 'count-in';
    this.#outputOld ||= plays;
    this.#media.setState(plays ? 'playing' : 'paused');
    this.#sleepLater();
    this.#listenForCrackles(plays);
    if (this.#loaded) this.#publishTransport(true);
    if (state !== this.#busState) {
      this.#busState = state;
      const st = this.position() ?? engine.audibleState();
      emit(this.#ctx.bus, EV.TRANSPORT, { state, x: st.x, t: st.t });
    }
    if ((state === 'paused' || state === 'stopped') && this.#loaded && !this.#reloading) this.#rememberPosition();
    if (!plays) for (const w of this.#idleWaiters.splice(0)) w();
  }

  /** Resolves once the transport is neither playing nor counting in (at once when it is not). */
  #whenIdle() {
    const st = this.#engine?.state;
    if (st !== 'playing' && st !== 'count-in') return Promise.resolve();
    return new Promise((resolve) => { this.#idleWaiters.push(resolve); });
  }

  /**
   * @param {string} songId
   * @param {number} gen
   */
  async #open(songId, gen) {
    if (gen !== this.#gen) return;
    const { store } = this.#ctx;
    const songs = /** @type {any} */ (this.#ctx.services).songs;
    const importer = /** @type {any} */ (this.#ctx.services).importer;
    if (!songs) throw new Error('song storage is not available');
    const stale = () => gen !== this.#gen;

    // Pending user fields of the open song reach the manifest before anything is read back.
    if (this.#songId && this.#loaded) this.#rememberPosition();
    await this.#flushPersist();
    if (stale()) return;

    let manifest = /** @type {SongManifest|null} */ (await songs.get(songId));
    if (!manifest) throw Object.assign(new Error('this song is no longer in the library'), { name: 'NotFoundError' });
    const separated = manifest.separation?.status === 'done' && Boolean(manifest.separation.modelId);
    // A queued repair or regrid is fine; an import still writes the stems.
    const importing = activeJobs(importer).some((j) => j.songId === songId && j.kind !== 'repair' && j.kind !== 'regrid');
    // A song that is open with its stems keeps them.
    const mixOnly = (!separated || importing) && (this.#songId !== songId || this.#mixOnly);
    const playable = mixOnly ? await songs.mixReady?.(songId) : separated;
    if (stale()) return;
    if (!playable) {
      throw new Error(`“${manifest.title}” is ${importing ? 'still importing.' : 'not separated yet. Resume its import first.'}`);
    }
    // Checked before anything is published: a model this version does not know (a newer manifest) has no stems.
    if (!mixOnly && !SEPARATION_MODEL_IDS.includes(/** @type {any} */ (manifest.separation.modelId))) {
      throw new Error(`“${manifest.title}” was separated with a model this version does not know (${manifest.separation.modelId}).`);
    }

    // Leave the previous song. A reopen superseded while it reloaded (two quick instrument changes) left the song
    // unloaded but its Pcm in place: that is still a reopen, not a new song.
    const previous = this.#songId;
    const reopen = previous === songId && (this.#loaded || (this.#pcm !== null && this.#pcmSong === songId));
    if (previous && !reopen) this.#unpublish(previous);
    this.#leave();
    this.#songId = songId;
    this.#mixOnly = mixOnly;
    this.#loaded = false;
    this.#stopTransportTimer();
    this.#setStatus(`Loading “${manifest.title}”…`);
    this.dispatchEvent(new CustomEvent('loading', { detail: { songId, title: manifest.title } }));

    const modelId = mixOnly ? null : /** @type {any} */ (manifest.separation.modelId);
    const named = new Set((manifest.separation.stems ?? []).map((s) => s.name));
    const stems = /** @type {StemName[]} */ (mixOnly ? ['other'] : stemsForModel(modelId).filter((s) => !named.size || named.has(s)));
    const instrumentId = normalizeInstrument(this.#ctx.settings.get('instrument')) ?? 'guitar';
    const instrument = mixOnly ? null : instrumentStemFor(modelId, instrumentId);

    try {
      // The analysis: a song without a usable one is repaired before it can play. A phone or tablet has no memory for a
      // repair beside the stems, so there every repair comes first. While the importer or the Mixer works it waits for the
      // next open.
      let analysis = /** @type {Analysis|null} */ (await songs.loadAnalysis(songId));
      if (stale()) return;
      const noBars = !analysis && manifest.analysis?.error === NO_ANALYSIS;
      if (noBars) analysis = bareAnalysis(songId, manifest.durationS);
      const { light } = getDevice().limits;
      const before = instrument && analysis && !noBars && light && importer?.repair && !activeJobs(importer).length
        && !await heldElsewhere();
      if (stale()) return;
      const bytes = stems.length * 2 * manifest.frames * Int16Array.BYTES_PER_ELEMENT;
      const needs = before ? repairNeeds(manifest, analysis, instrument) : null;
      if (!analysis || needs?.regrid || needs?.stageB || needs?.followerRef) {
        if (!importer?.repair) throw new Error('the analysis is missing and cannot be repaired here');
        if (light) {
          await this.#release();
          if (stale()) return;
          this.#hold(bytes);
          this.#cancelRepair = () => importer.cancelSong(songId);
        }
        const status = analysis ? 'Finishing analysis…' : `Analysing “${manifest.title}”…`;
        this.#setStatus(status);
        const onWait = (/** @type {string|null} */ why) => { if (!stale()) this.#setStatus(why ?? status); };
        try {
          await (needs?.regrid ? importer.regrid(songId, { stem: instrument }) : importer.repair(songId, { stem: instrument, onWait }));
        } catch (e) {
          // Without the repair the song still plays with the analysis that it has.
          if (!analysis) throw e;
          if (!isAbort(e) && !wasReported(e)) this.#error('Could not finish the analysis', e);
        } finally {
          this.#cancelRepair = null;
        }
        if (stale()) return;
        manifest = await songs.get(songId) ?? manifest;
        analysis = await songs.loadAnalysis(songId) ?? analysis;
        if (!analysis) throw new Error('the analysis could not be repaired');
        this.#setStatus(`Loading “${manifest.title}”…`);
      }
      const grid = new Grid(analysis);

      const engine = await this.#ensureEngine(instrument);
      if (stale()) return;

      // Stems: reuse the loaded Pcm when the same song is reopened; otherwise release the old ones first.
      let pcm = reopen && this.#pcm && Object.keys(this.#pcm).join() === stems.join() ? this.#pcm : null;
      // The overview is the backing without your part: another part needs a new one.
      if (pcm && instrument !== this.#instrument) this.#peaks = null;
      if (!pcm) {
        await this.#release();
        if (stale()) return;
        this.#hold(bytes);
        await importer?.makeRoom?.();
        if (stale()) return;
        /** @type {Partial<Record<StemName, Pcm>>} */
        const targets = {};
        for (const s of stems) targets[s] = createPcm(manifest.frames, 2, undefined, { format: 's16' });
        const allPaths = mixOnly ? { other: songs.paths(songId).mix } : songs.paths(songId).stems(modelId);
        /** @type {Record<string, string[]>} */
        const paths = {};
        for (const s of stems) paths[s] = allPaths[s];
        await getWorker('io').call(OP.IO_LOAD_STEMS, { paths, frames: manifest.frames, targets });
        if (stale()) return;
        pcm = targets;
      }

      await engine.load({ pcm, grid, analysis, durationS: manifest.durationS, instrumentStem: instrument });
      if (stale()) return;

      this.#manifest = manifest;
      this.#analysis = analysis;
      this.#grid = grid;
      this.#pcm = pcm;
      this.#pcmSong = songId;
      this.#stems = stems;
      this.#instrument = instrument;
      this.#instrumentId = instrumentId;
      this.#noBars = noBars;
      this.#taps = [];

      const user = manifest.user ?? /** @type {any} */ ({});
      engine.setTempo(clamp(Math.round(user.tempoPct ?? 100), TEMPO_RANGE[0], TEMPO_RANGE[1]));
      // A saved mix is one of stems; the full mix always starts at 0 dB.
      this.#mix = songMix(stems, instrument, mixOnly ? null : user.mix, user.mixPart);
      // #effectiveMix already applies the forced guide mute, so record the state it applied: a later
      // Follow-off must lift it even when no other follow write came in between.
      this.#forcedApplied = this.guideForced;
      for (const s of stems) engine.setStem(s, this.#effectiveMix(s));
      engine.setClickVolume(this.#ctx.settings.get('clickVolume'));
      engine.setLoop(null);
      const lastX = savedPlace(songId) ?? (Number(user.lastX) || 0);
      if (lastX > 0 && lastX < manifest.durationS - 1) await engine.seek(lastX, { quantize: 'none' });
      if (stale()) return;

      this.#loaded = true;
      store.set('song', {
        songId, title: manifest.title, modelId, instrument: instrumentId, instrumentStem: instrument, stems: [...stems],
        stageB: manifest.analysis?.stageB ?? analysis.stageB, durationS: manifest.durationS, mixOnly,
      });
      this.#media.setTitle(manifest.title);
      store.set('mix', structuredClone(this.#mix));
      store.set('loop', { enabled: false, fromSection: null, toSection: null });
      this.#publishCountIn();
      this.#publishTransport(true);
      this.#startTransportTimer();
      this.#setStatus('');
      emit(this.#ctx.bus, EV.SONG_OPENED, { songId });
      this.#onEngineTransport(engine.state);
      this.dispatchEvent(new CustomEvent('loaded', { detail: { songId } }));

      if (!this.#peaks) this.#computePeaks(gen);
      else this.dispatchEvent(new CustomEvent('peaks', { detail: { songId } }));
      if (!light && !noBars) await this.#maybeRepair(gen);
    } catch (e) {
      if (!stale()) {
        this.#setStatus('');
        this.#songId = this.#loaded ? this.#songId : null;
        if (!this.#loaded) {
          this.#unpublish(songId, { silent: true });
          await this.#releaseAfterFailure();
        }
      }
      throw e;
    }
  }

  async #close() {
    const songId = this.#songId;
    if (!songId) return;
    this.#rememberPosition();
    this.#flushPersist();
    this.#unpublish(songId);
    await this.#release();
  }

  /** Release the engine's song and the stems (and the overview of them): no song is open any more. */
  async #release() {
    if (this.#engine?.song) await this.#engine.unload();
    this.#pcm = null;
    this.#pcmSong = null;
    this.#peaks = null;
    this.#hold(0);
  }

  /** Say how much memory the stems take: an import and a split make room for them (§15.1). @param {number} bytes 0: none */
  #hold(bytes) {
    this.#letGo();
    this.#heldBytes = bytes;
    this.#letGo = bytes ? holdPlaying('session', bytes, () => this.close()) : () => {};
  }

  /** `#release` after a failed open: an unload that fails is logged, so the alert names the open's own error. */
  async #releaseAfterFailure() {
    try {
      await this.#release();
    } catch (err) {
      console.warn('Session: could not release the engine after a failed open', err);
    }
  }

  /** The session leaves the song it holds: its jobs are stale (`#epoch`), and a regrid waiting for a pause gives up. */
  #leave() {
    this.#epoch++;
    for (const w of this.#idleWaiters.splice(0)) w();
  }

  /**
   * Forget the open song (store, events, timers). The engine is unloaded by the caller.
   * @param {string} songId
   * @param {{ silent?: boolean }} [o]
   */
  #unpublish(songId, { silent = false } = {}) {
    const wasLoaded = this.#loaded;
    this.#leave();
    if (this.playing || this.#isStarting) this.#engine?.stop();
    this.#starting = null;
    this.#loaded = false;
    this.#stopTransportTimer();
    this.#songId = null;
    this.#busState = 'stopped';
    this.#manifest = null;
    this.#analysis = null;
    this.#grid = null;
    // Both describe the open song: with none, Follow mode and the bench fall back to the setting (a reopen of
    // the loaded song does not come through here, so it still compares against the stem it had).
    this.#instrument = null;
    this.#instrumentId = null;
    this.#mixOnly = false;
    this.#noBars = false;
    this.#mix = {};
    this.#taps = [];
    const { store, settings } = this.#ctx;
    store.set('song', null);
    store.set('mix', {});
    store.set('loop', { enabled: false, fromSection: null, toSection: null });
    store.set('countIn', { enabled: settings.get('countIn'), bars: settings.get('countInBars') });
    store.set('transport', { state: 'stopped', x: 0, a: 0, bar: 0, beat: 0, section: -1, rate: 1, tempoPct: 100 });
    this.#lastTransport = '';
    this.#setStatus('');
    this.#media.release();
    if (!silent && wasLoaded) emit(this.#ctx.bus, EV.SONG_CLOSED, { songId });
    this.dispatchEvent(new CustomEvent('closed', { detail: { songId } }));
  }

  /** @param {number} gen */
  async #computePeaks(gen) {
    const pcm = this.#pcm;
    const songId = this.#songId;
    if (!pcm || !this.#manifest) return;
    const backing = this.#stems.filter((s) => s !== this.#instrument);
    const views = (backing.length ? backing : this.#stems).map((s) => pcmViews(/** @type {Pcm} */ (pcm[s])));
    try {
      const peaks = await computePeaks(views, this.#manifest.frames, {
        yieldFn: yieldToPage, isStale: () => gen !== this.#gen || this.#pcm !== pcm,
      });
      // A reopen (another part) keeps the Pcm, so the generation also has to match: the reopen computes its own.
      if (!peaks || this.#pcm !== pcm || gen !== this.#gen) return;
      this.#peaks = peaks;
      this.dispatchEvent(new CustomEvent('peaks', { detail: { songId } }));
    } catch (e) {
      console.warn('session: waveform overview failed', e);
    }
  }

  /**
   * Repair on open (§2.10): runs in the background; the analysis is re-read when it resolves.
   * @param {number} gen
   */
  async #maybeRepair(gen) {
    const importer = /** @type {any} */ (this.#ctx.services).importer;
    const manifest = this.#manifest;
    const songId = this.#songId;
    const stem = this.#instrument;
    if (!importer?.repair || !manifest || !songId || !stem) return;
    if (this.#repair && this.#repairSong === songId) {
      // Reopened while its repair still runs. After a switch to another part that repair may not cover the new
      // stem, so the run checks again when it ends (D32).
      this.#recheck = songId;
      this.#setStatus('Finishing analysis…');
      return;
    }
    if (gen !== this.#gen) return;
    const needs = repairNeeds(manifest, this.#analysis, stem);
    if (!needs.stageB && !needs.followerRef && !needs.regrid) return;
    if (activeJobs(importer).some((j) => j.songId === songId && (j.kind === 'repair' || j.kind === 'regrid'))) {
      this.#recheck = songId;
      return;
    }
    if (needs.regrid) {
      // Re-run from the cached logits in the background, exactly as the grid tools do. Never re-separates. The old
      // analysis stays usable after a failure and the next open tries again.
      this.regrid({}, { auto: true }).catch((e) => {
        if (!isAbort(e)) console.warn(`Session: could not update the beat grid of ${songId}`, e);
      });
      return;
    }
    const job = importer.repair(songId, { stem });
    const current = () => this.#songId === songId && this.#loaded;
    const run = (async () => {
      try {
        const r = await job;
        // Stale only once the song is left (queued, so not during the reload): a request that fails at its checks
        // meanwhile moves #gen but must not undo the reload, or "ready" would be said for a reference the session
        // does not hold. Nothing is said when the song's data is gone.
        const applied = await this.#enqueue(() => (current()
          ? this.#reloadAnalysis(this.#gen, { engine: false, stale: () => !current() })
          : false));
        if (!current() || !applied) return;
        // Say what ran: after a switch of part usually only the part's follower reference (D32). Not "ready" for a
        // part absent from its stem: Follow mode refuses that part ('part-missing', D31).
        const ran = Array.isArray(r?.ran) ? r.ran : [];
        if (r?.stageB === 'done' && ran.includes('stage-b')) this.#ctx.announce('Analysis finished: chords and jump points are ready.');
        else if (ran.includes('follower-ref') && this.#instrument === stem
          && !partMissing(this.#analysis?.intensity, stem)) {
          this.#ctx.announce(`Follow mode is ready for your ${PART_NOUNS[this.#instrumentId ?? 'guitar']} part.`);
        }
      } catch (e) {
        if (current() && !isAbort(e) && !wasReported(e)) this.#error('Could not finish the analysis', e);
      } finally {
        if (this.#repair === run) {
          this.#repair = null;
          this.#repairSong = null;
        }
        if (current() && !this.#regridding) this.#setStatus('');
        // Reopened with another part while this ran: that part may still need its reference. The same part again
        // needs nothing new (and a failed repair is not retried).
        if (this.#recheck === songId) {
          this.#recheck = null;
          if (current() && this.#instrument !== stem) {
            this.#maybeRepair(this.#gen).catch((e) => this.#error('Could not finish the analysis', e));
          }
        }
      }
    })();
    this.#repair = run;
    this.#repairSong = songId;
    // Only now: 'status' listeners (Follow mode) read `busy`, which must already say that the repair runs, or they
    // tell the player to reopen the song for a reference that is being built. `run` awaits the job first, so its
    // `finally` cannot clear the status before this.
    this.#setStatus('Finishing analysis…');
  }

  /**
   * Run `fn` after every queued open/close/reload.
   * @template T
   * @param {() => T | Promise<T>} fn
   * @returns {Promise<T>}
   */
  #enqueue(fn) {
    const p = this.#queue.then(fn);
    this.#queue = p.catch(() => {});
    return p;
  }

  /**
   * Re-read the manifest and the analysis of the open song. With `engine: true` (after a regrid) the engine
   * reloads the song with the new grid (stopping playback) and the position is kept; otherwise the grid is
   * kept when the beats and sections did not change, so playback continues. `stale` (default: a newer request,
   * `#gen`) is asked after the reads and after the engine load; `defer`, once before anything changes, gives up
   * without changing anything. Resolves true when the new analysis is in place.
   * @param {number} gen
   * @param {{ engine: boolean, stale?: () => boolean, defer?: () => boolean }} o
   * @returns {Promise<boolean>}
   */
  async #reloadAnalysis(gen, { engine: reloadEngine, stale = () => gen !== this.#gen, defer = () => false }) {
    const songs = /** @type {any} */ (this.#ctx.services).songs;
    const songId = this.#songId;
    const engine = this.#engine;
    if (!songId || !engine || !this.#pcm) return false;
    const manifest = await songs.get(songId);
    const analysis = /** @type {Analysis|null} */ (await songs.loadAnalysis(songId));
    if (stale() || !manifest || !analysis || defer()) return false;
    const sameGrid = JSON.stringify([analysis.beats, analysis.beatInBar, analysis.sections, analysis.meter])
      === JSON.stringify([this.#analysis?.beats, this.#analysis?.beatInBar, this.#analysis?.sections, this.#analysis?.meter]);
    let gridChanged = false;
    if (reloadEngine || !sameGrid) {
      const x = (this.position() ?? engine.audibleState()).x;
      const grid = new Grid(analysis);
      this.#reloading = true;
      try {
        await engine.load({ pcm: this.#pcm, grid, analysis, durationS: manifest.durationS, instrumentStem: this.#instrument });
        if (stale()) return false;
        this.#grid = grid;
        for (const s of this.#stems) engine.setStem(s, this.#effectiveMix(s));
        engine.setLoop(null);
        if (x > 0) await engine.seek(Math.min(x, manifest.durationS - 1), { quantize: 'none' });
      } finally {
        this.#reloading = false;
      }
      this.#ctx.store.set('loop', { enabled: false, fromSection: null, toSection: null });
      gridChanged = true;
    }
    this.#manifest = manifest;
    this.#analysis = analysis;
    const cur = this.#ctx.store.get('song');
    if (cur?.songId === songId) this.#ctx.store.set('song', { ...cur, stageB: manifest.analysis?.stageB ?? analysis.stageB });
    this.#publishTransport(true);
    this.dispatchEvent(new CustomEvent('analysis', { detail: { songId, engine: gridChanged } }));
    return true;
  }

  // ------------------------------------------------------------------ store

  #startTransportTimer() {
    this.#stopTransportTimer();
    this.#transportTimer = setInterval(() => this.#publishTransport(false), TRANSPORT_MS);
  }

  #stopTransportTimer() {
    if (this.#transportTimer !== null) clearInterval(this.#transportTimer);
    this.#transportTimer = null;
  }

  /** Write `store.transport` (≤ 10 Hz) from the engine. @param {boolean} force */
  #publishTransport(force) {
    const engine = this.#engine;
    const st = this.position();
    if (!engine || !st) return;
    const tr = {
      state: engine.state, x: Math.round(st.x * 1000) / 1000, a: Math.round(st.a * 1000) / 1000,
      bar: st.bar, beat: st.beat, section: st.section, rate: Math.round(st.rate * 10000) / 10000, tempoPct: engine.tempoPct,
    };
    const key = JSON.stringify(tr);
    if (!force && key === this.#lastTransport) return;
    this.#lastTransport = key;
    this.#ctx.store.set('transport', tr);
  }

  #publishCountIn() {
    const s = this.#ctx.settings;
    const user = this.#manifest?.user ?? null;
    const countIn = effectiveCountIn(user, { countIn: s.get('countIn'), countInBars: s.get('countInBars') });
    this.#ctx.store.set('countIn', { ...countIn, enabled: countIn.enabled && !this.noBars });
  }

  // ------------------------------------------------------------------ persistence

  /** @param {Record<string, any>} patch fields of manifest.user */
  #persistUser(patch) {
    const songId = this.#songId;
    if (!songId || !this.#manifest) return;
    this.#manifest = { ...this.#manifest, user: { ...this.#manifest.user, ...structuredClone(patch) } };
    if (this.#pendingSong && this.#pendingSong !== songId) this.#flushPersist();
    this.#pendingSong = songId;
    Object.assign(this.#pendingUser, structuredClone(patch));
    if (this.#persistTimer !== null) clearTimeout(this.#persistTimer);
    this.#persistTimer = setTimeout(() => this.#flushPersist(), PERSIST_MS);
  }

  /** Write the pending user fields now. @returns {Promise<unknown>} */
  #flushPersist() {
    if (this.#persistTimer !== null) clearTimeout(this.#persistTimer);
    this.#persistTimer = null;
    const songId = this.#pendingSong;
    const user = this.#pendingUser;
    this.#pendingSong = null;
    this.#pendingUser = {};
    if (!songId || !Object.keys(user).length) return this.#persisting;
    const songs = /** @type {any} */ (this.#ctx.services).songs;
    this.#persisting = this.#persisting.then(() => songs.patch(songId, { user })).catch((e) => {
      if (/** @type {any} */ (e)?.name !== 'NotFoundError') console.warn('session: could not save the song settings', e);
    });
    return this.#persisting;
  }

  /** Resolves once every pending manifest write has finished (tests, the grid tools). */
  async flush() {
    await this.#flushPersist();
  }

  /** Save the resume position as `user.lastX`, and for the next start of the page (js/play/restore.js). */
  #rememberPosition() {
    const place = this.place;
    if (!place || !this.#manifest) return;
    savePlace(place.songId, place.x);
    if (place.x !== this.#manifest.user?.lastX) this.#persistUser({ lastX: place.x });
  }

  // ------------------------------------------------------------------ transport

  /** @returns {PlaybackEngine|null} the engine when a song is loaded */
  #ready() {
    return this.#loaded && !this.#reloading && this.#engine ? this.#engine : null;
  }

  /**
   * Where the transport is, for displays and store.transport: the audible position (engine.audibleState(),
   * §7.7) while playing or counting in, and the resume position while paused or stopped, so a pause, a
   * seek or "To start" shows at once instead of after the scheduling lead.
   * @returns {ReturnType<PlaybackEngine['audibleState']> | null}
   */
  position() {
    const engine = this.#engine;
    const grid = this.#grid;
    if (!engine || !this.#loaded || !grid) return null;
    const st = engine.audibleState();
    const state = engine.state;
    if (state !== 'paused' && state !== 'stopped') return st;
    const x = engine.planner?.resumeX ?? st.x;
    if (x === st.x) return st;
    const mp = grid.musicalPos(x);
    return { ...st, state, x, a: x, bar: mp.bar, beat: mp.beat, section: grid.sectionAt(x) };
  }

  /** True while playing or counting in. */
  get playing() {
    const st = this.#engine?.state;
    return this.#loaded && (st === 'playing' || st === 'count-in');
  }

  /** True while a play, or the restart of a seek, is waiting to start. */
  get #isStarting() {
    return this.#starting !== null || this.#engine?.starting === true;
  }

  /**
   * Play from the current position with the effective count-in (§7.6). Resolves null when it did not start:
   * already playing or starting, paused, stopped or closed first, or the system keeps the audio (§15.6).
   * @param {{ countIn?: boolean | CountIn }} [o]
   */
  async play({ countIn } = {}) {
    const engine = this.#ready();
    if (!engine || this.playing || this.#isStarting) return null;
    const start = {};
    this.#starting = start;
    clearTimeout(this.#sleepTimer);
    if (this.#status === BLOCKED || this.#status === RESTARTED) this.#setStatus('');
    try {
      const ac = /** @type {AudioContext} */ (engine.context);
      // At once, while the user's tap still counts.
      this.#media.setState('playing');
      usePlayback();
      if (this.#latencyOld()) await suspendOwn(ac);
      const state = await ensureRunning(ac);
      if (this.#starting !== start || this.#ready() !== engine) return null;
      if (state !== 'running') {
        this.#block();
        return null;
      }
      const ci = countIn === undefined ? this.#ctx.store.get('countIn') : countIn;
      return await engine.play({ countIn: typeof ci === 'boolean' ? { enabled: ci, bars: this.#ctx.store.get('countIn').bars } : ci });
    } catch (e) {
      this.#error('Could not start playback', e);
      return null;
    } finally {
      if (this.#starting === start) this.#starting = null;
      if (!this.playing && !this.#isStarting) {
        this.#media.setState('paused');
        this.#sleepLater();
      }
    }
  }

  /** Pause (the next play resumes here). A play that is still starting is cancelled. */
  pause() {
    this.#starting = null;
    this.#ready()?.pause();
  }

  /** Stop: the next play starts at the beginning. */
  stop() {
    const engine = this.#ready();
    if (!engine) return;
    this.#starting = null;
    engine.stop();
    this.#publishTransport(true);
    this.#rememberPosition();
  }

  /** Play or pause; a press while playback is still starting cancels the start. */
  togglePlay() {
    if (!this.#ready()) {
      this.#ctx.announce('No song is open. Choose one under Songs.');
      return Promise.resolve(null);
    }
    if (this.playing || this.#isStarting) {
      this.pause();
      return Promise.resolve(null);
    }
    return this.play();
  }

  /** Back to the start: stopped/paused → position 0; playing → a seek to 0. */
  async toStart() {
    const engine = this.#ready();
    if (!engine) return;
    await engine.toStart();
    this.#publishTransport(true);
    if (!this.playing) this.#rememberPosition();
  }

  /**
   * Move to song position x (scrubber, timeline, section buttons).
   * @param {number} x
   * @param {{ quantize?: 'none'|'beat'|'bar' }} [o]
   */
  async seek(x, { quantize = 'beat' } = {}) {
    const engine = this.#ready();
    if (!engine || !Number.isFinite(x)) return null;
    const r = await engine.seek(clamp(x, 0, this.#manifest?.durationS ?? x), { quantize: this.playing ? quantize : 'none' });
    this.#publishTransport(true);
    if (!this.playing) this.#rememberPosition();
    return r;
  }

  /** Jump to the start of section i (at the next bar line while playing). @param {number} i */
  seekToSection(i) {
    const grid = this.grid;
    if (!grid || !(i >= 0 && i < grid.nSections)) return Promise.resolve(null);
    return this.seek(grid.section(i).start, { quantize: 'bar' });
  }

  /**
   * Manual tempo κ_ref in percent (50–150), persisted per song.
   * @param {number} pct
   */
  setTempo(pct) {
    const engine = this.#ready();
    if (!engine || !Number.isFinite(pct)) return;
    const v = clamp(Math.round(pct), TEMPO_RANGE[0], TEMPO_RANGE[1]);
    if (v === engine.tempoPct) return;
    engine.setTempo(v);
    this.#publishTransport(true);
    this.#persistUser({ tempoPct: v });
  }

  /** Tempo ±delta percent (keyboard), announced. @param {number} delta */
  nudgeTempo(delta) {
    const engine = this.#ready();
    if (!engine) return;
    this.setTempo(engine.tempoPct + delta);
    this.#ctx.announce(`Tempo ${engine.tempoPct}%`);
  }

  /** Local tempo (BPM) of the song at the current position; null when its bars are not known. */
  localBpm() {
    const grid = this.grid;
    const engine = this.#ready();
    if (!grid || !engine || this.#noBars) return null;
    const x = this.position()?.x ?? 0;
    const len = grid.beatLenAt(x);
    return len > 0 ? 60 / len : null;
  }

  /**
   * Edit the song's count-in override (§7.6); the effective value goes to `store.countIn`.
   * @param {{ enabled?: boolean, bars?: number }} patch
   */
  setCountIn(patch) {
    if (!this.#loaded || !this.#manifest || this.#noBars) return;
    const cur = this.#ctx.store.get('countIn');
    const next = {
      enabled: patch.enabled === undefined ? Boolean(cur.enabled) : Boolean(patch.enabled),
      bars: patch.bars === undefined ? cur.bars : Number(patch.bars) === 2 ? 2 : 1,
    };
    this.#persistUser({ countIn: next });
    this.#publishCountIn();
  }

  /** Count-in on/off for this song (`C`, the `count-in` cue). */
  toggleCountIn() {
    if (!this.#loaded) return;
    if (this.#noBars) {
      this.#ctx.announce(NO_BARS);
      return;
    }
    const enabled = !this.#ctx.store.get('countIn').enabled;
    this.setCountIn({ enabled });
    this.#ctx.announce(enabled ? 'Count-in on' : 'Count-in off');
  }

  /**
   * The section loop: `{enabled, fromSection, toSection}` (sections inclusive). Turning it on, or moving it,
   * while the position is outside the range moves the position to the loop start (at the next bar line while
   * playing).
   * @param {{ enabled?: boolean, fromSection?: number|null, toSection?: number|null }} patch
   */
  async setLoop(patch) {
    const engine = this.#ready();
    const grid = this.grid;
    if (!engine || !grid || !grid.nSections) return;
    const cur = this.#ctx.store.get('loop');
    const pos = this.position() ?? engine.audibleState();
    const here = clamp(pos.section, 0, grid.nSections - 1);
    const enabled = patch.enabled ?? cur.enabled;
    let from = patch.fromSection ?? cur.fromSection ?? here;
    let to = patch.toSection ?? cur.toSection ?? from;
    from = clamp(Math.round(from), 0, grid.nSections - 1);
    to = clamp(Math.round(to), 0, grid.nSections - 1);
    if (to < from) {
      if (patch.fromSection !== undefined && patch.toSection === undefined) to = from;
      else from = to;
    }
    this.#ctx.store.set('loop', { enabled: Boolean(enabled), fromSection: from, toSection: to });
    if (!enabled) {
      engine.setLoop(null);
      return;
    }
    const a = grid.section(from);
    const b = grid.section(to);
    engine.setLoop({ fromBar: a.startBar, toBar: b.endBar });
    const x = pos.x;
    const x0 = grid.barStart(a.startBar);
    const x1 = grid.barStart(Math.min(b.endBar, grid.nBars));
    if (x < x0 - 1e-3 || x >= x1 - 0.05) await this.seek(x0, { quantize: 'bar' });
  }

  /** `L`: loop the current section, or switch the loop off. @param {boolean} [on] */
  async toggleLoopSection(on = !this.#ctx.store.get('loop').enabled) {
    const engine = this.#ready();
    const grid = this.grid;
    if (!engine || !grid || !grid.nSections) return;
    if (!on) {
      await this.setLoop({ enabled: false });
      this.#ctx.announce('Loop off');
      return;
    }
    const i = clamp((this.position() ?? engine.audibleState()).section, 0, grid.nSections - 1);
    await this.setLoop({ enabled: true, fromSection: i, toSection: i });
    this.#ctx.announce(`Looping ${grid.section(i).name}`);
  }

  // ------------------------------------------------------------------ mix

  /** The mix the engine gets: the user's, with the guide forced off when needed. @param {StemName} stem */
  #effectiveMix(stem) {
    const m = this.#mix[stem] ?? defaultStemMix(stem, this.#instrument);
    if (stem === this.#instrument && this.guideForced) return { ...m, mute: true };
    return { ...m };
  }

  /**
   * Mute, solo or volume of one stem (persisted per song, except for the full mix).
   * @param {StemName} stem
   * @param {Partial<StemMix>} patch
   */
  setStem(stem, patch) {
    const engine = this.#ready();
    if (!engine || !this.#stems.includes(stem)) return;
    const cur = this.#mix[stem] ?? defaultStemMix(stem, this.#instrument);
    const next = { ...cur };
    if (patch.mute !== undefined) next.mute = Boolean(patch.mute);
    if (patch.solo !== undefined) next.solo = Boolean(patch.solo);
    if (patch.volDb !== undefined && Number.isFinite(patch.volDb)) next.volDb = clamp(Number(patch.volDb), -60, 6);
    this.#mix = { ...this.#mix, [stem]: next };
    engine.setStem(stem, this.#effectiveMix(stem));
    this.#ctx.store.set('mix', structuredClone(this.#mix));
    // The mix remembers its part (D32).
    if (!this.#mixOnly) this.#persistUser({ mix: structuredClone(this.#mix), mixPart: this.#instrument });
  }

  /** `M`: mute or unmute your part (the guide track). */
  toggleGuide() {
    const inst = this.#instrument;
    if (!this.#ready()) return;
    if (!inst) {
      this.#ctx.announce(NEEDS_STEMS);
      return;
    }
    const label = STEM_LABELS[inst];
    if (this.guideForced) {
      this.#ctx.announce(`${label} stays muted while Follow mode runs without headphones.`);
      return;
    }
    const mute = !(this.#mix[inst]?.mute ?? true);
    this.setStem(inst, { mute });
    this.#ctx.announce(mute ? `${label} muted` : `${label} unmuted`);
  }

  /** Apply or lift the forced guide mute (§8.6) when Follow mode or the headphones setting changes. */
  #applyGuideForce() {
    const engine = this.#ready();
    const inst = this.#instrument;
    if (!engine || !inst) return;
    const forced = this.guideForced;
    if (forced === this.#forcedApplied) return;
    this.#forcedApplied = forced;
    engine.setStem(inst, this.#effectiveMix(inst));
  }

  // ------------------------------------------------------------------ grid

  /**
   * Grid tools (§2.10): patch `manifest.user` (meter, tempoScale, downbeatShift), run the importer's regrid job,
   * then reload the session with the new grid. On failure the user fields are restored. `auto`:
   * the grid edits an earlier session stored but did not finish applying (§4.7), with an empty patch; the new grid
   * then waits for a pause.
   * @param {{ meter?: 3|4|null, tempoScale?: 1|2|0.5, downbeatShift?: number }} patch
   * @param {{ auto?: boolean }} [opts]
   */
  async regrid(patch, { auto = false } = {}) {
    const songs = /** @type {any} */ (this.#ctx.services).songs;
    const importer = /** @type {any} */ (this.#ctx.services).importer;
    const songId = this.#songId;
    if (!this.#loaded || !songId || !this.#manifest || this.#regridding) return null;
    if (!importer?.regrid) throw new Error('the beat grid cannot be updated here');
    // The job is for the song as loaded now: stale once the session leaves it (another song, a reopen past its
    // checks, a close). A request that failed at its checks (§2.10) left the song as it was, so the job still applies.
    const epoch = this.#epoch;
    const current = () => this.#epoch === epoch && this.#loaded;
    const u = this.#manifest.user;
    const prev = { meter: u.meter ?? null, tempoScale: u.tempoScale ?? 1, downbeatShift: u.downbeatShift ?? 0 };
    this.#regridding = true;
    this.#setStatus('Updating the beat grid…');
    this.dispatchEvent(new CustomEvent('regrid', { detail: { songId, running: true, auto } }));
    try {
      await this.#flushPersist();
      if (Object.keys(patch).length) await songs.patch(songId, { user: patch });
      let r;
      try {
        r = await importer.regrid(songId, { stem: this.#instrument });
      } catch (e) {
        await songs.patch(songId, { user: prev }).catch(() => {});
        throw e;
      }
      if (!current()) return r;
      // The automatic update never stops the music: loading the new grid stops the engine, so it waits until
      // the player pauses or stops, and gives up the load if they play again before it.
      // open() and close() wake the wait so it checks again; it ends when the session leaves the song (#leave). A
      // request that failed at its checks left the song playing, so the wait goes on.
      const playing = () => this.#engine?.state === 'playing' || this.#engine?.state === 'count-in';
      const waits = () => auto && playing();
      let applied = false;
      for (;;) {
        if (waits()) {
          this.#setStatus('Analysis updated: the new beat grid applies when you pause.');
          while (current() && playing()) await this.#whenIdle();
        }
        if (!current()) return r;
        // Stale only once the session leaves the song: a request that fails at its checks during the reload
        // (it moves #gen) does not undo it. `deferred` keeps why it gave up: a pause landing just after it
        // must load on the next turn, not end the job.
        let deferred = false;
        const defer = () => (deferred = waits());
        applied = await this.#enqueue(() => (current() && !defer()
          ? this.#reloadAnalysis(this.#gen, { engine: true, stale: () => !current(), defer })
          : false));
        if (applied || !current() || !deferred) break;
      }
      // Nothing loaded (the session left the song, or its data is gone): nothing to announce.
      if (!applied) return r;
      const grid = this.#grid;
      if (grid) this.#ctx.announce(`Beat grid updated: ${grid.nBars} bars of ${grid.meter}.`);
      return r;
    } finally {
      this.#regridding = false;
      if (current()) this.#setStatus(this.#repair ? 'Finishing analysis…' : '');
      this.dispatchEvent(new CustomEvent('regrid', { detail: { songId, running: false, auto } }));
    }
  }

  // ------------------------------------------------------------------ commands and cues

  /** @param {string} command */
  #onCommand(command) {
    switch (command) {
      case 'play-pause': this.togglePlay(); break;
      case 'to-start': this.toStart(); break;
      case 'loop-section': this.toggleLoopSection(); break;
      case 'tempo-up': this.nudgeTempo(1); break;
      case 'tempo-down': this.nudgeTempo(-1); break;
      case 'tempo-up-5': this.nudgeTempo(5); break;
      case 'tempo-down-5': this.nudgeTempo(-5); break;
      case 'count-in-toggle': this.toggleCountIn(); break;
      case 'guide-toggle': this.toggleGuide(); break;
      default: break; // follow-toggle belongs to follow-service.js
    }
  }

  /** Transport cues (§9.1): every state, `tap` phase only. @param {any} cue */
  #onCue(cue) {
    if (!cue || !TRANSPORT_CUES.includes(cue.cue)) return;
    if (cue.phase && cue.phase !== 'tap') return;
    if (cue.cue === 'start-stop') this.togglePlay();
    else if (cue.cue === 'count-in') this.toggleCountIn();
    else if (cue.cue === 'tap-tempo') this.tap(Number.isFinite(cue.time) ? cue.time : undefined);
  }

  /**
   * One tap-tempo tap (§9.1): stopped, three or more taps set the tempo; playing with Follow mode off they
   * nudge it halfway toward the tapped tempo; ignored in Follow mode.
   * @param {number} [timeMs] performance.now() time of the tap
   * @returns {number|null} the new tempo in percent, or null
   */
  tap(timeMs) {
    const engine = this.#ready();
    if (!engine) return null;
    if (this.#ctx.store.get('follow')?.enabled) return null;
    if (this.noBars) {
      this.#ctx.announce(NO_BARS);
      return null;
    }
    const t = timeMs ?? (typeof performance !== 'undefined' ? performance.now() : Date.now());
    const last = this.#taps[this.#taps.length - 1];
    if (last !== undefined && (t - last > TAP_RESET_MS || t <= last)) this.#taps = [];
    this.#taps.push(t);
    if (this.#taps.length > 8) this.#taps.shift();
    const bpm = this.localBpm();
    const target = bpm ? tapTempoPct(this.#taps, bpm, engine.tempoPct) : null;
    if (target === null) return null;
    const next = this.playing ? Math.round(engine.tempoPct + (target - engine.tempoPct) / 2) : target;
    this.setTempo(next);
    this.#ctx.announce(`Tempo ${engine.tempoPct}%`);
    return engine.tempoPct;
  }
}

/**
 * Feature entry point (js/features.js): registers `ctx.services.session`.
 * @param {AppContext} ctx
 */
export function install(ctx) {
  const session = new SongSession(ctx);
  session.start();
  /** @type {any} */ (ctx.services).session = session;
}
