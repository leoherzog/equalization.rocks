// PlaybackEngine (ARCHITECTURE.md §7, public API §7.8): Planner + TimeMap + StretchBank + Mixer +
// Click + Scheduler. Arrange in source time, stretch afterwards: every stem has one Signalsmith node
// that plays song and clip audio according to the time map the planner writes; jumps are changes of
// each node's input position into pre-rendered crossfade clips (§7.3).
//
// Create once per AudioContext with `await PlaybackEngine.create(ctx, {stems, instrumentStem})`, then
// `load()` a song. The engine ticks itself from a worker-timed Scheduler; tests on an
// OfflineAudioContext pass `{autoTick: false, now: () => virtualTime}` and call `tick(now)` directly.

import { DEFAULT_SETTINGS, SAMPLE_RATE } from '../contracts/constants.js';
import { ENGINE_EV, EV, emit } from '../contracts/events.js';
import { pcmViews } from '../contracts/sab-layouts.js';
import { STEMS_6 } from '../contracts/stems.js';
import { TimeMap, HISTORY_S } from './timemap.js';
import { ClipAllocator, clipKey, viewReader } from './splicer.js';
import { Planner, CANCEL_REASON } from './planner.js';
import { StretchBank } from './stretch-bank.js';
import { Mixer } from './mixer.js';
import { Click } from './click.js';
import { Scheduler } from './scheduler.js';

/** @typedef {import('../contracts/types.js').StemName} StemName */
/** @typedef {import('../contracts/types.js').Pcm} Pcm */
/** @typedef {import('../contracts/types.js').JumpEdge} JumpEdge */
/** @typedef {import('../contracts/types.js').TimeSegment} TimeSegment */
/** @typedef {import('../contracts/types.js').AudibleState} AudibleState */
/** @typedef {import('../contracts/grid.js').Grid} Grid */
/** @typedef {import('./planner.js').PlanResult} PlanResult */
/** @typedef {import('./splicer.js').Clip} Clip */

/** Entries kept per engine log list (segments, edges, clicks, clips) for the bench. */
export const LOG_CAP = 20000;
/** History sent with each `timemap` event (recent past, for the follower's re-seed). */
const TIMEMAP_PAST_S = 5;

/**
 * @param {any} settings a Settings service (`get(key)`), a plain values object, or undefined
 * @param {string} key
 */
function settingOf(settings, key) {
  if (settings && typeof settings.get === 'function') {
    const v = settings.get(key);
    if (v !== undefined) return v;
  } else if (settings && key in settings) return settings[key];
  return /** @type {any} */ (DEFAULT_SETTINGS)[key];
}

export class PlaybackEngine extends EventTarget {
  /** @type {BaseAudioContext} */ #ctx;
  /** @type {StretchBank} */ #bank;
  /** @type {Mixer} */ #mixer;
  /** @type {Click} */ #click;
  #timeMap = new TimeMap();
  /** @type {Planner|null} */ #planner = null;
  /** @type {ClipAllocator|null} */ #alloc = null;
  /** @type {Map<string, Clip>} */ #cache = new Map();
  #clipSeq = 0;
  /** @type {Scheduler|null} */ #scheduler = null;
  #autoTick;
  /** @type {(() => number)|null} */ #clock;
  #settings;
  /** @type {EventTarget|null} */ #bus;
  /** @type {{ pcm: Partial<Record<StemName, Pcm>>, grid: Grid, analysis: any, durationS: number, frames: number,
   *           stems: StemName[], read: import('./splicer.js').SongReader } | null} */ #song = null;
  #tempoPct = 100;
  /** @type {import('./planner.js').RateSource|null} */ #rateSource = null;
  /** @type {number|null} */ #lastStopT = null;
  #resetPending = false;
  /** @type {Promise<void>|null} */ #resetting = null;
  #loading = false;
  #seekInFlight = false;
  /** Counts pauses, stops, loads and unloads: a start that awaited across one does not play. */ #transportGen = 0;
  /** The #transportGen of the start in progress, or -1. */ #startGen = -1;
  #section = -1;
  #lastPrune = -Infinity;
  /** @type {Set<Promise<unknown>>} */ #appends = new Set();
  /** @type {{ segments: (TimeSegment & { sentAt: number })[], edges: (JumpEdge & { event: string, at: number })[],
   *           clicks: { t: number, accent: boolean }[], clips: { id: string, key: string, seek: boolean, vStart: number, vEnd: number }[],
   *           resets: number[] }} */ #log = { segments: [], edges: [], clicks: [], clips: [], resets: [] };
  #fatal = false;

  /**
   * Use `PlaybackEngine.create()`.
   * @param {BaseAudioContext} ctx
   * @param {{ instrumentStem: StemName|null, settings?: any, bus?: EventTarget|null, autoTick: boolean, now?: (() => number)|null,
   *           destination?: AudioNode }} o
   */
  constructor(ctx, { instrumentStem, settings, bus = null, autoTick, now = null, destination }) {
    super();
    this.#ctx = ctx;
    this.#settings = settings;
    this.#bus = bus;
    this.#autoTick = autoTick;
    this.#clock = now;
    this.#mixer = new Mixer(ctx, { instrumentStem, destination: destination ?? ctx.destination });
    this.#click = new Click(ctx, this.#mixer.clickIn, { gain: settingOf(settings, 'clickVolume') });
    this.#bank = /** @type {any} */ (null);
  }

  /**
   * Create the engine for a context: loads the stretcher module and creates one node per stem, one
   * after another (§2.10).
   * @param {BaseAudioContext} ctx
   * @param {{ stems?: StemName[], instrumentStem?: StemName|null, settings?: any, bus?: EventTarget|null,
   *           autoTick?: boolean, now?: (() => number)|null, destination?: AudioNode }} [o]
   *   `autoTick` (default: true for a real AudioContext) starts the worker-timed scheduler; `now`
   *   replaces ctx.currentTime as the engine's clock (offline tests).
   * @returns {Promise<PlaybackEngine>}
   */
  static async create(ctx, { stems = STEMS_6, instrumentStem = 'guitar', settings, bus = null, autoTick, now = null, destination } = {}) {
    const offline = typeof OfflineAudioContext !== 'undefined' && ctx instanceof OfflineAudioContext;
    const engine = new PlaybackEngine(ctx, { instrumentStem, settings, bus, autoTick: autoTick ?? !offline, now, destination });
    engine.#bank = await StretchBank.create(ctx, {
      onNode: (stem, node) => engine.#mixer.connectSource(stem, node),
      onError: ({ stem, event }) => engine.#onProcessorError(stem, event),
    });
    await engine.#bank.ensureNodes(stems);
    return engine;
  }

  // ------------------------------------------------------------------ getters

  /** Stretcher latency (max node.latency() after configure). */
  get latencyS() { return this.#bank.latencyS; }
  /** Mono backing tap for capture input 1 (§7.2). */
  get backingTap() { return this.#mixer.backingTap; }
  /** @returns {TimeMap} */
  get timeMap() { return this.#timeMap; }
  /** Segments, edges, clicks, clips and bank resets, for the bench (capped at LOG_CAP each). */
  get log() { return this.#log; }
  /** Clip budget of the current bank load (§7.3). */
  get clipBudget() {
    const a = this.#alloc;
    return {
      clips: a?.clips ?? 0, seekClips: a?.seekClips ?? 0, maxClips: a?.maxClips ?? 0, maxSeekClips: a?.maxSeekClips ?? 0,
      cached: this.#cache.size, resetPending: this.#resetPending,
    };
  }
  /** Transport state: 'stopped' | 'count-in' | 'playing' | 'paused'. */
  get state() { return this.#planner?.state ?? 'stopped'; }
  /** True while a play() or a seek()'s restart is still waiting to start; pause() and stop() cancel it. */
  get starting() { return this.#startGen === this.#transportGen; }
  /** The planner (read-only use: run, edges, constants). */
  get planner() { return this.#planner; }
  get mixer() { return this.#mixer; }
  get bank() { return this.#bank; }
  get click() { return this.#click; }
  get context() { return this.#ctx; }
  /** The loaded song: `{grid, analysis, durationS, frames, stems}` or null. */
  get song() {
    const s = this.#song;
    return s ? { grid: s.grid, analysis: s.analysis, durationS: s.durationS, frames: s.frames, stems: [...s.stems] } : null;
  }
  get tempoPct() { return this.#tempoPct; }
  /** processorerror events seen (each is fatal for playback). */
  get processorErrors() { return this.#bank.processorErrors; }
  get scheduler() { return this.#scheduler; }

  // ------------------------------------------------------------------ helpers

  #now() { return this.#clock ? this.#clock() : this.#ctx.currentTime; }

  /** @param {string} name @param {any} detail */
  #emit(name, detail) { emit(this, name, detail); }

  /** @param {any[]} list @param {any} item */
  #push(list, item) {
    list.push(item);
    if (list.length > LOG_CAP) list.splice(0, list.length - LOG_CAP);
  }

  /** @param {StemName} stem @param {Event} event */
  #onProcessorError(stem, event) {
    this.#fatal = true;
    const message = 'Audio engine stopped; reload';
    console.warn(`PlaybackEngine: processorerror in the ${stem} stretcher`, event);
    if (this.#bus) emit(this.#bus, EV.ERROR, { message, detail: `processorerror (${stem})`, fatal: true });
  }

  /** @param {unknown} err */
  #onAppendError(err) {
    console.warn('PlaybackEngine: clip append failed', err);
    if (this.#bus) emit(this.#bus, EV.ERROR, { message: 'Audio engine stopped; reload', detail: String(/** @type {any} */ (err)?.message ?? err), fatal: true });
  }

  /** Synchronous clip provider for the planner: cache, allocate, build, post to every node. */
  #provideClip = (/** @type {import('./planner.js').ClipRequest} */ req) => {
    const song = /** @type {NonNullable<typeof this.song>} */ (this.#song);
    const alloc = /** @type {ClipAllocator} */ (this.#alloc);
    const key = clipKey(req);
    if (!req.seek) {
      const hit = this.#cache.get(key);
      if (hit) return hit;
    }
    const clip = alloc.make(req, song.read, { stems: song.stems, id: `c${++this.#clipSeq}`, seek: req.seek });
    if (!clip) {
      this.#resetPending = true;
      return null;
    }
    const p = this.#bank.appendClip(clip);
    this.#appends.add(p);
    p.then(() => this.#appends.delete(p), (err) => {
      this.#appends.delete(p);
      this.#onAppendError(err);
    });
    if (!req.seek) this.#cache.set(key, clip);
    this.#push(this.#log.clips, { id: clip.id, key: clip.key, seek: clip.seek, vStart: clip.vStart, vEnd: clip.vEnd });
    return clip;
  };

  /** Wait (real time) until the context passes t; immediate for offline/virtual clocks. @param {number} t */
  async #waitUntil(t) {
    if (this.#clock || typeof OfflineAudioContext !== 'undefined' && this.#ctx instanceof OfflineAudioContext) return;
    while (this.#ctx.state === 'running' && this.#ctx.currentTime < t) {
      await new Promise((r) => setTimeout(r, Math.max(5, (t - this.#ctx.currentTime) * 1000)));
    }
  }

  // ------------------------------------------------------------------ song

  /**
   * Load a song into the engine (stops playback first). The bank empties every node and adds the new
   * stems; nodes of stems the song lacks stay inactive (§2.10).
   * Loads and unloads run one at a time. Resolves with the bank's report (dropBuffers replies,
   * buffered ends, inactive stems).
   * @param {{ pcm: Partial<Record<StemName, Pcm>>, grid: Grid, analysis?: any, durationS?: number, instrumentStem?: StemName|null }} song
   * @returns {Promise<import('./stretch-bank.js').LoadReport>}
   */
  load(song) {
    const p = this.#songQueue.then(() => this.#load(song));
    this.#songQueue = p.then(() => {}, () => {});
    return p;
  }

  /** @type {Promise<void>} loads and unloads run one at a time */
  #songQueue = Promise.resolve();

  /**
   * @param {{ pcm: Partial<Record<StemName, Pcm>>, grid: Grid, analysis?: any, durationS?: number, instrumentStem?: StemName|null }} o
   * @returns {Promise<import('./stretch-bank.js').LoadReport>}
   */
  async #load({ pcm, grid, analysis = null, durationS, instrumentStem }) {
    if (!pcm || !grid) throw new TypeError('PlaybackEngine.load: pcm and grid required');
    const stems = /** @type {StemName[]} */ (Object.keys(pcm));
    if (!stems.length) throw new TypeError('PlaybackEngine.load: no stems');
    this.#loading = true;
    this.#transportGen += 1;
    try {
      if (this.state === 'playing' || this.state === 'count-in') {
        this.stop();
        await this.#waitUntil((this.#lastStopT ?? 0) + this.latencyS);
      }
      await this.#resetting;
      const frames = /** @type {Pcm} */ (pcm[stems[0]]).frames;
      const report = await this.#bank.loadSong(pcm);
      /** @type {Partial<Record<StemName, Float32Array[]>>} */
      const views = {};
      for (const s of stems) views[s] = pcmViews(/** @type {Pcm} */ (pcm[s]));
      const dur = durationS ?? frames / SAMPLE_RATE;
      this.#song = { pcm, grid, analysis, durationS: dur, frames, stems, read: viewReader(views) };
      this.#alloc = new ClipAllocator({ songFrames: frames, sampleRate: SAMPLE_RATE });
      this.#cache.clear();
      this.#resetPending = false;
      this.#section = -1;
      if (instrumentStem !== undefined) this.#mixer.setInstrumentStem(instrumentStem);
      const xfadeMs = settingOf(this.#settings, 'defaultXfadeMs');
      if (!this.#planner) {
        this.#planner = new Planner({
          grid, timeMap: this.#timeMap, latencyS: this.latencyS, durationS: dur,
          settings: { defaultXfadeMs: xfadeMs }, clipProvider: this.#provideClip,
        });
      } else {
        this.#planner.setLatency(this.latencyS);
        if (xfadeMs > 0) this.#planner.setDefaultXfadeMs(xfadeMs);
        for (const e of this.#planner.load({ grid, durationS: dur })) this.#edgeEvent('edge-cancelled', e);
      }
      this.#planner.setTempo(this.#tempoPct / 100);
      if (this.#rateSource && !this.#planner.hasRateSource) this.#planner.setRateSource(this.#rateSource);
      if (this.#autoTick && !this.#scheduler) {
        this.#scheduler = new Scheduler({ ctx: this.#ctx, onTick: (now) => this.tick(now) });
        this.#scheduler.start();
      }
      this.#emit(ENGINE_EV.TRANSPORT, { state: 'stopped' });
      return report;
    } finally {
      this.#loading = false;
    }
  }

  /** Stop and release the song's buffers (nodes stay, inactive and empty). */
  unload() {
    const p = this.#songQueue.then(() => this.#unload());
    this.#songQueue = p.then(() => {}, () => {});
    return p;
  }

  async #unload() {
    this.#transportGen += 1;
    if (this.state === 'playing' || this.state === 'count-in') {
      this.stop();
      await this.#waitUntil((this.#lastStopT ?? 0) + this.latencyS);
    }
    await this.#resetting;
    await this.#bank.unload();
    this.#song = null;
    this.#alloc = null;
    this.#cache.clear();
  }

  /** Stop the scheduler and the song (the nodes stay with the context). */
  async dispose() {
    this.#scheduler?.dispose();
    this.#scheduler = null;
    await this.unload();
  }

  // ------------------------------------------------------------------ transport

  /**
   * Start playing (§7.4 step 5). `countIn` may be a boolean or `{enabled, bars}`; the defaults come
   * from Settings (`countIn`, `countInBars`). Resolves null when already playing, or when a pause(), stop(),
   * load() or unload() came before the start.
   * @param {{ x0?: number, countIn?: boolean | { enabled: boolean, bars: number }, countInBars?: number, tStart?: number }} [o]
   * @returns {Promise<{ runId: number, x0: number, tStart: number } | null>}
   */
  async play({ x0, countIn, countInBars, tStart } = {}) {
    if (!this.#planner || !this.#song) throw new Error('PlaybackEngine.play: no song loaded');
    if (this.#fatal) throw new Error('Audio engine stopped; reload');
    if (this.state === 'playing' || this.state === 'count-in') return null;
    const gen = this.#transportGen;
    this.#startGen = gen;
    try {
      await this.#maybeReset(false);
      if (this.#resetting) await this.#resetting;
    } finally {
      if (this.#startGen === gen) this.#startGen = -1;
    }
    // Either can have changed during the awaits: a second play() has started, or the start was cancelled.
    if (gen !== this.#transportGen || this.state === 'playing' || this.state === 'count-in') return null;
    let enabled;
    let bars;
    if (countIn && typeof countIn === 'object') {
      enabled = countIn.enabled;
      bars = countIn.bars;
    } else {
      enabled = countIn ?? settingOf(this.#settings, 'countIn');
      bars = countInBars ?? settingOf(this.#settings, 'countInBars');
    }
    const now = this.#now();
    this.#mixer.resetDucks(now);
    const res = this.#planner.play({ now, x0, tStart, countInBars: enabled ? Math.max(1, Math.round(bars || 1)) : 0 });
    this.#apply(res, now);
    const rs = /** @type {NonNullable<PlanResult['runStart']>} */ (res.runStart);
    return { runId: rs.runId, x0: rs.x0, tStart: rs.tStart };
  }

  /**
   * Pause with a 15 ms master fade at tC (§7.4 step 7); play() resumes from the paused x. Also cancels a start
   * in progress.
   */
  pause() {
    this.#transportGen += 1;
    if (!this.#planner) return;
    const now = this.#now();
    this.#click.cancelAfter(now);
    this.#apply(this.#planner.pause(now), now);
  }

  /** Stop: like pause, and the next play() starts at x = 0. */
  stop() {
    this.#transportGen += 1;
    if (!this.#planner) return;
    const now = this.#now();
    this.#click.cancelAfter(now);
    this.#apply(this.#planner.stop(now), now);
  }

  /** Back to the start: stopped/paused → x0 = 0; playing → a seek edge to 0. */
  toStart() {
    if (!this.#planner) return Promise.resolve(null);
    if (this.state === 'playing' || this.state === 'count-in') return this.seek(0, { quantize: 'none' });
    this.#planner.resumeX = 0;
    return Promise.resolve({ ok: true, moved: true });
  }

  /**
   * User scrub (§7.8): stopped/paused → moves x0; playing → a `seek` edge (cut at the next reachable
   * beat/bar/position, land on x snapped to the grid). When the clip budget is spent it restarts
   * playback at x instead, unless a pause or stop comes first.
   * @param {number} x
   * @param {{ quantize?: 'none'|'beat'|'bar' }} [o]
   */
  async seek(x, { quantize = 'beat' } = {}) {
    if (!this.#planner) return { ok: false, reason: CANCEL_REASON.STOPPED };
    const now = this.#now();
    const r = this.#planner.seekTo(x, { quantize }, now);
    for (const e of r.cancelled ?? []) this.#edgeEvent('edge-cancelled', e);
    if (r.ok && r.edge) {
      this.#push(this.#log.edges, { ...r.edge, event: 'requested', at: now });
      await this.#settleAppends();
      return r;
    }
    if (!r.ok && r.reason === CANCEL_REASON.BUDGET) {
      this.pause();
      const gen = this.#transportGen;
      this.#startGen = gen;
      try {
        // Moved before the waits, so a stop or another seek during them decides the position.
        this.#planner.seekTo(x, { quantize }, now);
        await this.#waitUntil((this.#lastStopT ?? now) + this.latencyS);
        await this.#maybeReset(true);
      } finally {
        if (this.#startGen === gen) this.#startGen = -1;
      }
      if (gen !== this.#transportGen) return { ok: true, moved: true };
      await this.play({ countIn: false });
      return { ok: true, restarted: true };
    }
    return r;
  }

  /** @param {number} tempoPct manual tempo κ_ref × 100 (50–150) */
  setTempo(tempoPct) {
    if (!Number.isFinite(tempoPct)) throw new TypeError(`setTempo: bad value ${tempoPct}`);
    this.#tempoPct = Math.min(150, Math.max(50, tempoPct));
    this.#planner?.setTempo(this.#tempoPct / 100);
  }

  /**
   * Follow-mode rate source (Phase 2): `(tickCtx) => {rate, seek?}`, called synchronously every tick;
   * null slews back to κ_ref.
   * @param {import('./planner.js').RateSource|null} fn
   */
  setRateSource(fn) {
    this.#rateSource = fn;
    this.#planner?.setRateSource(fn);
  }

  /**
   * Phase 1 section loop.
   * @param {{ fromBar: number, toBar: number } | null} range
   */
  setLoop(range) {
    if (!this.#planner) return;
    for (const e of this.#planner.setLoop(range)) this.#edgeEvent('edge-cancelled', e);
  }

  /** @param {StemName} stem @param {{ mute?: boolean, solo?: boolean, volDb?: number }} patch */
  setStem(stem, patch) { this.#mixer.setStem(stem, patch); }

  /**
   * @param {Partial<Record<StemName, number>>} targetsDb
   * @param {number} atT
   * @param {number} rampS
   */
  setIntensity(targetsDb, atT, rampS) { this.#mixer.setIntensity(targetsDb, atT, rampS); }

  /** @param {number} g click level 0…1 */
  setClickVolume(g) { this.#click.setGain(g); }

  // ------------------------------------------------------------------ edges

  async #settleAppends() {
    if (this.#appends.size) await Promise.allSettled([...this.#appends]);
  }

  /**
   * Request a jump edge in bar form `{kind, cutBar, landBar, quality, xfadeS?, stemPolicy?}` or
   * seconds form `{kind, cutX, landX, …}` (§7.4). Resolves once the clip is in every node.
   * @param {import('../contracts/types.js').EdgeRequest} req
   * @returns {Promise<{ ok: true, edge: JumpEdge } | { ok: false, reason: string, earliestBar?: number }>}
   */
  async requestEdge(req) {
    if (!this.#planner || this.#loading) return { ok: false, reason: CANCEL_REASON.STOPPED };
    const now = this.#now();
    const r = this.#planner.requestEdge(req, now);
    if (!r.ok) {
      if (r.reason === CANCEL_REASON.BUDGET) this.#resetPending = true;
      return r;
    }
    this.#push(this.#log.edges, { ...r.edge, event: 'requested', at: now });
    await this.#settleAppends();
    return r;
  }

  /**
   * Follow-mode seek (§7.4): refused with `nav-pending` while a navigation edge is pending.
   * @param {{ deltaS: number, quantize?: 'beat'|'bar' }} o
   * @returns {Promise<{ ok: true, edge: JumpEdge } | { ok: false, reason: string, earliestBar?: number }>}
   */
  async requestSeek({ deltaS, quantize = 'beat' }) {
    if (!this.#planner || this.#loading) return { ok: false, reason: CANCEL_REASON.STOPPED };
    const now = this.#now();
    const r = this.#planner.requestSeek({ deltaS, quantize }, now);
    if (!r.ok) {
      if (r.reason === CANCEL_REASON.BUDGET) this.#resetPending = true;
      return r;
    }
    this.#push(this.#log.edges, { ...r.edge, event: 'requested', at: now });
    await this.#settleAppends();
    return r;
  }

  /**
   * Cancel requested/ready edges matching `pred` (committed edges are final).
   * @param {(e: JumpEdge) => boolean} pred
   * @param {string} [reason]
   * @returns {JumpEdge[]}
   */
  cancelEdges(pred, reason = CANCEL_REASON.CANCELLED) {
    if (!this.#planner) return [];
    const out = this.#planner.cancelEdges(pred, reason);
    for (const e of out) this.#edgeEvent('edge-cancelled', e);
    return out;
  }

  /** @param {{ xfadeS?: number }} [o] @returns {number} */
  earliestCutBar({ xfadeS } = {}) {
    if (!this.#planner) return 0;
    return this.#planner.earliestCutBar({ xfadeS }, this.#now());
  }

  // ------------------------------------------------------------------ position

  /** The context time being heard now (getOutputTimestamp, extrapolated to performance.now()). */
  audibleTime() {
    if (this.#clock) return this.#clock();
    const ctx = /** @type {AudioContext} */ (this.#ctx);
    if (typeof ctx.getOutputTimestamp === 'function') {
      const ts = ctx.getOutputTimestamp();
      if (ts && /** @type {number} */ (ts.contextTime) > 0 && /** @type {number} */ (ts.performanceTime) > 0) {
        const t = /** @type {number} */ (ts.contextTime) + (performance.now() - /** @type {number} */ (ts.performanceTime)) / 1000;
        return Math.min(t, ctx.currentTime);
      }
    }
    return Math.max(0, ctx.currentTime - (ctx.baseLatency || 0) - (ctx.outputLatency || 0));
  }

  /**
   * Context time at which a `performance.now()` timestamp is heard [IN §10].
   * @param {number} perfMs
   */
  contextTimeAt(perfMs) {
    const ctx = /** @type {AudioContext} */ (this.#ctx);
    if (!this.#clock && typeof ctx.getOutputTimestamp === 'function') {
      const ts = ctx.getOutputTimestamp();
      if (ts && /** @type {number} */ (ts.performanceTime) > 0) return /** @type {number} */ (ts.contextTime) + (perfMs - /** @type {number} */ (ts.performanceTime)) / 1000;
    }
    return this.audibleTime() + (perfMs - performance.now()) / 1000;
  }

  /**
   * Where the listener is now (§7.7).
   * @returns {AudibleState}
   */
  audibleState() {
    const t = this.audibleTime();
    const planner = this.#planner;
    const song = this.#song;
    if (!planner || !song) return { t, x: 0, a: 0, bar: -1, beat: 0, section: -1, rate: this.#tempoPct / 100, state: 'stopped', runId: 0 };
    const run = planner.run;
    const state = planner.state;
    const p = this.#timeMap.at(t);
    let x;
    let a;
    let shown = /** @type {AudibleState['state']} */ (state);
    const halted = state === 'stopped' || state === 'paused';
    if (!run || !p.seg || (halted && (this.#lastStopT === null || t >= this.#lastStopT))) {
      x = planner.resumeX;
      a = x;
    } else {
      x = Math.min(Math.max(p.x, 0), song.durationS);
      a = p.a;
      if (!halted && t < run.tStart) shown = 'count-in';
    }
    const grid = song.grid;
    const mp = grid.musicalPos(x);
    return {
      t, x, a, bar: mp.bar, beat: mp.beat, section: grid.sectionAt(x),
      rate: p.seg ? p.rate : planner.kappaRef, state: shown, runId: run?.runId ?? 0,
    };
  }

  /** Planned arrangement position at context time t. @param {number} t */
  aPlanAt(t) { return this.#timeMap.at(t).a; }

  /** Context time of arrangement position a in the current run (null outside it). @param {number} a */
  tForA(a) {
    const run = this.#planner?.run;
    return run ? this.#timeMap.tForA(a, run.runId) : null;
  }

  /** Song position at context time t. @param {number} t */
  xAtT(t) { return this.#timeMap.at(t).x; }

  // ------------------------------------------------------------------ the tick

  /**
   * One scheduler tick (called every 25 ms by the Scheduler; tests call it directly).
   * @param {number} [now]
   * @returns {PlanResult|null}
   */
  tick(now = this.#now()) {
    const planner = this.#planner;
    if (!planner || this.#loading) return null;
    const res = planner.tick(now);
    this.#apply(res, now);
    if (res.seek && !this.#seekInFlight) {
      this.#seekInFlight = true;
      this.requestSeek(res.seek).finally(() => { this.#seekInFlight = false; });
    }
    if (planner.state === 'playing' || planner.state === 'count-in') {
      const idx = this.audibleState().section;
      if (idx !== this.#section) {
        this.#section = idx;
        this.#emit(ENGINE_EV.SECTION, { index: idx });
      }
    }
    if (now - this.#lastPrune > 1) {
      this.#lastPrune = now;
      // Keep the clips of edges that are not passed or cancelled: a ready edge's clip has no segment yet.
      const live = this.#planner?.edges.filter((e) => e.clipId && (e.status === 'requested' || e.status === 'ready' || e.status === 'committed')) ?? [];
      this.#timeMap.prune(now - HISTORY_S, new Set(live.map((e) => /** @type {string} */ (e.clipId))));
    }
    this.#maybeReset(false);
    return res;
  }

  /**
   * Reset the bank once the clip budget is spent and the transport has stopped (§7.3).
   * @param {boolean} force reset even if the budget is not flagged
   */
  #maybeReset(force) {
    if (!(force || this.#resetPending) || this.#resetting || !this.#song) return this.#resetting ?? Promise.resolve();
    const st = this.state;
    if (st === 'playing' || st === 'count-in') return Promise.resolve();
    const now = this.#now();
    if (!force && this.#lastStopT !== null && now < this.#lastStopT + this.latencyS) return Promise.resolve();
    this.#resetPending = false;
    this.#resetting = (async () => {
      try {
        await this.#settleAppends();
        await this.#bank.reset();
        this.#alloc?.reset();
        this.#cache.clear();
        this.#push(this.#log.resets, now);
      } finally {
        this.#resetting = null;
      }
    })();
    return this.#resetting;
  }

  /** @param {string} name @param {JumpEdge} edge */
  #edgeEvent(name, edge) {
    this.#push(this.#log.edges, { ...edge, event: name, at: this.#now() });
    this.#emit(name, { edge });
  }

  /**
   * Apply a planner result: segments to the nodes, fades, ducks, clicks, events.
   * @param {PlanResult} res
   * @param {number} now
   */
  #apply(res, now) {
    if (res.segments.length) {
      this.#bank.schedule(res.segments);
      for (const s of res.segments) this.#push(this.#log.segments, { ...s, sentAt: now });
    }
    for (const f of res.fades) {
      let t = f.t;
      // A fade-in must not uncover the tail the stretchers emit for ≈ latency after going inactive.
      if (f.toGain > 0 && this.#lastStopT !== null) t = Math.max(t, this.#lastStopT + this.latencyS);
      this.#mixer.fadeMaster(t, f.toGain, f.s);
    }
    const stems = this.#song?.stems ?? [];
    for (const d of res.ducks) if (stems.includes(d.stem)) this.#mixer.duck(d.stem, d);
    if (res.clicks.length) {
      this.#click.schedule(res.clicks);
      for (const c of res.clicks) this.#push(this.#log.clicks, c);
    }
    if (res.tStop !== null) this.#lastStopT = res.tStop;
    else if (res.transport === 'stopped') this.#lastStopT = now;
    if (res.runStart) {
      this.#section = -1;
      this.#emit(ENGINE_EV.RUN_START, { ...res.runStart });
    }
    for (const e of res.requested) this.#push(this.#log.edges, { ...e, event: 'requested', at: now });
    for (const e of res.commits) this.#edgeEvent(ENGINE_EV.EDGE_COMMITTED, e);
    for (const e of res.passed) this.#edgeEvent(ENGINE_EV.EDGE_PASSED, e);
    for (const e of res.cancelled) this.#edgeEvent(ENGINE_EV.EDGE_CANCELLED, e);
    if (res.segments.length) {
      const run = this.#planner?.run;
      if (run) this.#emit(ENGINE_EV.TIMEMAP, { runId: run.runId, segs: this.#timeMap.toXSegments(now - TIMEMAP_PAST_S, Infinity, { runId: run.runId }) });
    }
    for (const b of res.barsAhead) this.#emit(ENGINE_EV.BAR_AHEAD, b);
    if (res.budget) this.#resetPending = true;
    if (res.transport) this.#emit(ENGINE_EV.TRANSPORT, { state: res.transport });
  }

  /** Resolves once every node has processed every message so far (offline tests call it before rendering). */
  async flush() {
    await this.#settleAppends();
    await this.#resetting;
    await this.#bank.flush();
  }
}
