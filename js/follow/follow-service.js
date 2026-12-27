// Follow mode wiring (ARCHITECTURE.md §2.11, §8.1, §8.6): `ctx.services.follow`.
//
// Owns the preconditions (§8.6 items 1–5), the enable sequence (input chain → capture worklet → follower worker
// `fol/init` → `fol/load` → `fol/configure` → TempoController → `engine.setRateSource`), the forwarding of
// engine events to the follower (`run-start` → `fol/start`, `timemap` → `fol/timemap`, `edge-committed` →
// `fol/edge`, pause/stop → `fol/stop`, κ̂ → `fol/tempo` at 10 Hz), mid-run enable (a synthetic `fol/start` from
// the engine's position plus the current time map), and the way back (rate source removed, learned bias saved
// in the calibration, input released).
//
// Per instrument (§8.6, D27, D31, D33): Follow mode follows the player's instrument, the one the open song was
// opened with (`session.instrument`, else the setting). The reference is the one of the session's instrument stem
// (`findFollowerRef`, `followerRef(sr, modelId, stem)`); a stem that holds almost none of the part blocks it
// ('part-missing'). The bleed, noise floor and learned bias are the instrument's own calibration slot
// (`partCalibration`, `followConfigureArgs`, `saveBias(ms, instrument)`), and a microphone part on speakers without a
// bleed measured for it raises the 'bleed-unmeasured' warning.
//
// It writes `store.follow` (≤ 10 Hz while running, at once on state changes) and emits EV.FOLLOW_STATE. Follower
// updates (50 Hz) and levels (10 Hz) never go on the bus: `onUpdate`, `onLevel` and `latest()` serve them to the
// view, the improviser and the bench; `onControl` gives every controller tick (a take's controller.json).
//
// The guide-track force-mute (§8.6 item 5) is applied by the session and the mixer view from
// `store.follow.enabled` and `settings.headphones`: this service only writes `enabled` (first, before any audio is
// captured, so the guide is muted before the follower listens).
//
// The microphone (§8.6): enable() asks for it when it is not allowed yet, then checks the conditions. On phones and tablets
// a missing measurement opens the guided setup (setup.js, `store.follow.setup`). While nothing comes in
// (`store.input.silent`) the follower is held and the band keeps its tempo.
//
// Browser only at run time; importing it touches no browser global.

import { getDevice } from '../../shared/device.js';
import { holdAwake } from '../../shared/wake-lock.js';
import { EV, ENGINE_EV, emit, on } from '../contracts/events.js';
import { OP, EVT } from '../contracts/messages.js';
import { SAMPLE_RATE, testHooksEnabled } from '../contracts/constants.js';
import {
  INSTRUMENT_LABELS, MIC_INSTRUMENTS, PART_NOUNS, findFollowerRef, normalizeInstrument, partMissing,
} from '../contracts/instruments.js';
import { getWorker } from '../util/worker-pool.js';
import { createCapture } from './capture.js';
import { BLUETOOTH_LATENCY_S, outputLooksBluetooth } from '../audio/context.js';
import { OUTPUT_LATENCY_TOL_S, followConfigureArgs, partCalibration, wake } from '../audio/calibrate.js';
import { inputErrorText } from '../audio/input-service.js';
import { NEEDS_STEMS, NO_BARS } from '../play/bare-grid.js';
import { TempoController, CONTROL, knobParams } from './controller.js';
import { SETUP_TEXT, createFollowSetup } from './setup.js';

/** @typedef {import('../contracts/types.js').AppContext} AppContext */
/** @typedef {import('../contracts/types.js').FollowerUpdate} FollowerUpdate */
/** @typedef {import('../contracts/types.js').FollowLevel} FollowLevel */
/** @typedef {import('../contracts/types.js').JumpEdge} JumpEdge */
/** @typedef {import('../contracts/types.js').Instrument} Instrument */
/** @typedef {import('./controller.js').ControlDiag} ControlDiag */

/**
 * Why follow mode is unavailable (the `#follow-warning` text) or what it warns about while it runs.
 * Typographic apostrophes as in all UI copy. The texts that name the player's part are one instrument's here;
 * `followText` gives every instrument's.
 */
export const FOLLOW_TEXT = Object.freeze({
  'no-song': 'Open a song to use Follow mode.',
  loading: 'The song is still loading.',
  'mix-only': NEEDS_STEMS,
  'no-bars': NO_BARS,
  'no-analysis': 'Follow mode needs the song’s full analysis. Session Musician is finishing it; this takes a few seconds.',
  'analysis-failed': 'Follow mode needs the song’s full analysis, which could not be completed. Reopen the song to try again.',
  'no-reference': 'Follow mode needs the song’s guitar reference, which is not ready yet. Reopen the song to prepare it.',
  'no-input-service': 'Audio input is not available in this version of Session Musician.',
  'no-permission': 'Allow audio input first: Follow mode listens to your instrument.',
  'no-calibration': 'Measure the latency first: Follow mode needs the round trip of this input and output. Open the Test bench and press Measure latency.',
  bluetooth: 'Follow mode is off: this output looks like Bluetooth, whose delay is too long and too unsteady to play along. Use wired headphones.',
  delay: 'The sound comes out late on this output, as with Bluetooth headphones, so Follow mode may lose you. Use wired headphones.',
  speaker: SETUP_TEXT.headphones,
  interrupted: 'Follow mode is waiting for the microphone.',
  'mic-lost': 'Follow mode switched off because the microphone could not be opened again.',
  restarted: 'The audio was restarted. Measure the latency again.',
  'sink-changed': 'Follow mode switched off because the audio output changed. Measure the latency for this output, then switch it on again.',
  'output-changed': 'The audio output is not the one the latency was measured with: its delay or its name has changed (for example Bluetooth headphones instead of wired ones). Measure the latency again for this output on the Test bench, then switch Follow mode on.',
  'input-changed': 'Follow mode switched off because the audio input changed. Measure the latency for this input, then switch it on again.',
  estimate: 'Follow mode is using the browser’s latency estimate, not a measurement: the tempo may drift. Measure the latency on the Test bench.',
  spiral: 'Tempo is drifting: check the latency calibration on the Test bench. The band now leads more.',
  latency: 'The timing is off by more than the latency measurement allows: did the output change, for example to Bluetooth headphones? Session Musician now makes up for the difference and the band leads more. Measure the latency again on the Test bench.',
  takeRecording: 'Follow mode cannot start while a fixed-rate take is recording. Stop the take first.',
  'part-missing': 'This song’s separated Keys stem holds almost none of your part, so Follow mode has nothing to follow. Play along with Follow mode off, or choose another instrument in Settings.',
  'bleed-unmeasured': 'Your vocal mic also hears the band from the speakers, and that bleed has not been measured: Follow mode may take the band for you. Use headphones, or measure the speaker bleed on the Test bench.',
  'instrument-changed': 'Follow mode switched off because your instrument changed.',
});

/**
 * A FOLLOW_TEXT entry for the player's instrument: 'no-reference' names the part's reference,
 * 'part-missing' the instrument's stem, and 'bleed-unmeasured' a drummer's mics or a singer's mic. Every other code is
 * FOLLOW_TEXT's, without the Test bench on phones and tablets, which measure in the Follow card; null for an unknown code.
 * @param {string} code
 * @param {Instrument} instrument
 * @returns {string|null}
 */
export function followText(code, instrument) {
  switch (code) {
    case 'no-reference':
      return `Follow mode needs the song’s ${PART_NOUNS[instrument]} reference, which is not ready yet. Reopen the song to prepare it.`;
    case 'part-missing':
      return `This song’s separated ${INSTRUMENT_LABELS[instrument]} stem holds almost none of your part, so Follow mode has nothing to follow. Play along with Follow mode off, or choose another instrument in Settings.`;
    case 'bleed-unmeasured':
      return instrument === 'drums'
        ? 'Your drum mics also hear the band from the speakers, and that bleed has not been measured: Follow mode may take the band for you. Use headphones, or measure the speaker bleed on the Test bench.'
        : FOLLOW_TEXT['bleed-unmeasured'];
    default: {
      if (!Object.hasOwn(FOLLOW_TEXT, code)) return null;
      const text = FOLLOW_TEXT[/** @type {keyof typeof FOLLOW_TEXT} */ (code)];
      return getDevice().handheld ? text.replace(/ Open the Test bench and press Measure latency\.| on the Test bench/, '') : text;
    }
  }
}

/** State names for the UI (§8.6). */
export const STATE_TEXT = Object.freeze({
  off: 'Off',
  starting: 'Starting…',
  IDLE: 'Listening',
  SETTLE: 'Listening',
  TRACK: 'Locked on',
  SILENT: 'Waiting for you',
  LOST: 'Lost you: holding tempo',
  'band-leads': 'Lost you: holding tempo',
  waiting: 'Waiting for the microphone',
});

/** store.follow is written at most this often while running (plus every state change). */
const STORE_HZ = 10;
/** κ̂ goes to the follower (`fol/tempo`) this often. */
const TEMPO_HZ = 10;
/** The Bluetooth heuristic is retried this often while it reads null (no second of output yet). */
const BT_RETRY_MS = 1100;
/** …at most this many times per trigger. */
const BT_RETRIES = 5;
/** After a `devicechange`, the output is checked again after this long (its reported delay may lag the switch). */
const DEVICE_SETTLE_MS = 1500;
/** Seconds of engine history sent with a synthetic start's time map. */
const TIMEMAP_PAST_S = 5;
/** A synthetic start seeds at the player's extrapolated position when the last lock is at most this old. */
const LOCK_KEEP_S = 15;

/** How long a muted microphone may take to come back after a Play before it is opened again. */
const MUTED_MS = 3000;
/** Above this output latency Follow mode is refused on a phone or tablet that has no measurement for it. */
const LATE_OUTPUT_S = 0.12;
/** What the guided setup on phones and tablets solves. */
const SETUP_CODES = Object.freeze(['no-calibration', 'output-changed']);

/** @param {unknown} e */
const messageOf = (e) => (e instanceof Error ? e.message : String(e));

/**
 * Does the calibration still describe the output in use? The calibration key holds the chosen
 * output (`sinkId`), but "System default" stays '' when the system's default output changes (wired → Bluetooth), so
 * the calibration of the old device would be used silently. The calibration records the output's reported delay
 * (`outputLatency`) and the output's name (`outputLabel`); either one differing from
 * the output now is a different output: wired outputs differ by a few ms, Bluetooth adds 150–250 ms [GF §8]. Unknown
 * values (a delay of 0 before audio flowed, an empty name) never count.
 * @param {any} cal the Calibration
 * @param {{ outputLatency?: number|null, label?: string|null }} now `outputLatency` only once it can be trusted
 * @returns {null | { why: 'latency'|'device', then: number|string, now: number|string }}
 */
export function outputMismatch(cal, { outputLatency = null, label = null } = {}) {
  if (!cal) return null;
  const then = Number(cal.outputLatency);
  if (Number.isFinite(then) && then > 0 && typeof outputLatency === 'number' && Number.isFinite(outputLatency) && outputLatency > 0
    && Math.abs(outputLatency - then) > OUTPUT_LATENCY_TOL_S) {
    return { why: 'latency', then, now: outputLatency };
  }
  const was = cal.outputLabel.trim();
  const is = typeof label === 'string' ? label.trim() : '';
  if (was && is && was !== is) return { why: 'device', then: was, now: is };
  return null;
}

/**
 * What the output's delay says about following on it on a phone or tablet: 'bluetooth' refuses it, 'delay' warns. On a
 * computer everything above 60 ms is taken for Bluetooth (outputLooksBluetooth). Phones have such delays without it, so there
 * a measurement made at this delay settles it, and only more than 120 ms without one refuses.
 * @param {number} latencyS the output latency, once it can be trusted
 * @param {any} cal the calibration, or null
 * @returns {'bluetooth'|'delay'|null}
 */
export function outputDelay(latencyS, cal) {
  if (isMeasured(cal) && Math.abs(cal.outputLatency - latencyS) <= OUTPUT_LATENCY_TOL_S) return null;
  if (latencyS > LATE_OUTPUT_S) return 'bluetooth';
  return latencyS > BLUETOOTH_LATENCY_S ? 'delay' : null;
}

/** Is `cal` a measurement that still counts, not an estimate or one from before a restart of the audio? @param {any} cal */
const isMeasured = (cal) => Boolean(cal) && cal.method !== 'estimate' && !cal.restarted;

/** Two time-map pieces describe the same x(t) and a(t) when they agree to this many seconds. */
const PIECE_EPS_S = 1e-9;

/**
 * Forward only the part of the engine's time map that changed. The engine publishes its map
 * from now − 5 s on after every schedule (§7.4), and in follow mode the rate changes on most ticks, so each
 * `timemap` message repeated about 200 pieces of the one before; the follower worker logs every control message
 * of a take, which grew by about 34 MB per minute. The follower merges a message by replacing its pieces from the
 * message's first t0 on (`Follower#applyTimemap`, `mergeXSegments`), so a message that starts at the first piece
 * that differs from what the follower already holds leaves it with the same map: the pieces before are the ones it
 * has (a piece the engine clipped at now − 5 s is the same function as the follower's longer piece). The trimmer
 * keeps the follower's view with the same merge rule and returns that suffix, or null when nothing changed. Live
 * and replay apply the same trimmed messages, so a replay stays identical to the recording. Pure.
 */
export class TimemapTrimmer {
  constructor() {
    /** @type {number|null} */
    this.runId = null;
    /**
     * The follower's pieces for `runId`, as it merged them, from the latest message's start on (older ones are
     * dropped). @type {import('../contracts/types.js').XSegment[]}
     */
    this.view = [];
    /** Pieces offered and pieces passed on (diagnostics). */
    this.offered = 0;
    this.sent = 0;
  }

  /** Start over (a new run, or the follower's view is unknown): the next message goes whole. */
  reset() {
    this.runId = null;
    this.view = [];
  }

  /**
   * The suffix of `segs` the follower needs, or null when it already holds all of it.
   * @param {number} runId
   * @param {import('../contracts/types.js').XSegment[]} segs the engine's map (sorted by t0, contiguous)
   * @returns {import('../contracts/types.js').XSegment[]|null}
   */
  trim(runId, segs) {
    if (!Array.isArray(segs) || !segs.length) return null;
    this.offered += segs.length;
    let k = 0;
    if (runId === this.runId) {
      // Pieces that end before this message starts are never compared again (messages start at now − 5 s, which
      // only moves on): drop them so the view stays a few seconds long.
      let drop = 0;
      while (drop < this.view.length && this.view[drop].t1 <= segs[0].t0) drop++;
      if (drop) this.view.splice(0, drop);
      const V = this.view;
      let j = 0;
      for (; k < segs.length; k++) {
        const m = segs[k];
        while (j < V.length && V[j].t1 <= m.t0) j++;
        if (j >= V.length || !TimemapTrimmer.covers(V[j], m)) break;
      }
      if (k === segs.length) {
        // Everything matched. When the follower's map also ends there (its last piece is the one holding this
        // message's last piece), nothing changes. When it holds later pieces (the engine dropped planned ones), the
        // full message would have removed them: send the last piece, whose merge removes them the same way.
        if (j >= V.length - 1) return null;
        k = segs.length - 1;
      }
    } else {
      this.runId = runId;
      this.view = [];
    }
    const out = k === 0 ? segs : segs.slice(k);
    this.#merge(out);
    this.sent += out.length;
    return out;
  }

  /**
   * Does the follower's piece `v` hold `m` already (same end, same line on [m.t0, m.t1))?
   * @param {any} v @param {any} m
   */
  static covers(v, m) {
    const sameEnd = v.t1 === m.t1 || Math.abs(v.t1 - m.t1) <= PIECE_EPS_S;
    if (!(v.t0 <= m.t0 + PIECE_EPS_S) || !sameEnd) return false;
    if (v.active !== m.active || v.rate !== m.rate) return false;
    const dt = m.t0 - v.t0;
    const x = v.active ? v.x0 + v.rate * dt : v.x0;
    const a = v.a0 + (v.active ? v.rate * dt : 0);
    return Math.abs(x - m.x0) <= PIECE_EPS_S && Math.abs(a - m.a0) <= PIECE_EPS_S;
  }

  /** The follower's merge: replace from the first t0 on, truncating the piece that straddles it. @param {any[]} segs */
  #merge(segs) {
    const t0 = segs[0].t0;
    const keep = [];
    for (const v of this.view) {
      if (v.t0 >= t0) continue;
      keep.push(v.t1 > t0 ? { ...v, t1: t0 } : v);
    }
    this.view = keep.concat(segs.map((x) => ({ ...x })));
  }
}

/**
 * @typedef {{ ok: boolean, code: string|null, reason: string|null, warning: string|null, warningCodes: string[] }} Availability
 */

/**
 * Register `ctx.services.follow`.
 * @param {AppContext} ctx
 */
export function install(ctx) {
  const svc = createFollowService(ctx);
  /** @type {any} */ (ctx.services).follow = svc;
  svc.start();
}

/**
 * Create the follow service (install() uses this).
 * @param {AppContext} ctx
 * @param {{ getWorker?: (name: string) => any, createCapture?: typeof createCapture,
 *           outputLooksBluetooth?: typeof outputLooksBluetooth, testHooks?: boolean }} [deps] replaceable for tests;
 *   `testHooks` (default: webdriver on localhost) adds `setTestEnabled(on)`
 */
export function createFollowService(ctx, deps = {}) {
  const worker = () => (deps.getWorker ?? getWorker)('follower');
  const capture = deps.createCapture ?? createCapture;
  const looksBluetooth = deps.outputLooksBluetooth ?? outputLooksBluetooth;
  const { store, bus, settings } = ctx;
  const services = /** @type {any} */ (ctx.services);

  const controller = new TempoController({ knob: Number(settings.get('followKnob') ?? CONTROL.knob) });

  /** Is follow mode on (or switching on)? */
  let enabled = false;
  /** 'off' | 'starting' | 'on' | 'stopping' */
  let phase = 'off';
  /** @type {Availability} */
  let avail = { ok: false, code: 'no-song', reason: FOLLOW_TEXT['no-song'], warning: null, warningCodes: [] };
  /** A persistent warning raised while running (spiral guard) or by switching off (sink/input/bluetooth). */
  let notice = /** @type {keyof typeof FOLLOW_TEXT|null} */ (null);
  /** What the current output's delay says (`outputDelay`); undefined = not known yet. */
  let delay = /** @type {ReturnType<typeof outputDelay>|undefined} */ (undefined);
  /** Why the microphone could not be opened for the last enable(), or null. */
  let denied = /** @type {string|null} */ (null);
  /** The microphone is being opened for a Follow mode that is not on yet. closeSetup() ends that wait. */
  let asking = false;
  /** The calibration does not describe the output in use (`outputMismatch`), or null. */
  let outputChanged = /** @type {ReturnType<typeof outputMismatch>} */ (null);
  let btTimer = /** @type {any} */ (null);
  let btTries = 0;
  /** Serializes enable/disable. */
  let queue = Promise.resolve();
  /** Why follow mode is being switched off on the app's behalf (until the next enable), or null. */
  let forcing = /** @type {string|null} */ (null);

  /** @type {null | {
   *   ac: AudioContext, engine: any, chain: any, cap: any, client: any, songId: string, grid: any,
   *   unsubs: (() => void)[], runId: number|null, ticks: number, lastStoreT: number,
   *   pendingSeek: {deltaS: number, t: number} | null, rateSet: boolean, inputSel: string, sinkId: string,
   *   calKey: string, headphones: boolean, instrument: Instrument, rtS: number, held: boolean, mutedTimer: any, sleepAgain: () => void }}
   *   held: the microphone is silent; the follower has no run and the band keeps its tempo */
  let rt = null;

  const setup = createFollowSetup(ctx, { changed: () => publish(true), done: () => svc.enable() });

  /** Only the changed part of each time map goes to the follower (it bounds the take's control log). */
  const trimmer = new TimemapTrimmer();
  /** @param {any} r @param {number} runId @param {any[]} segs */
  function sendTimemap(r, runId, segs) {
    const out = trimmer.trim(runId, segs);
    if (!out) return;
    r.client.call(OP.FOL_TIMEMAP, { runId, segs: out }).catch(() => trimmer.reset());
  }

  /** @type {FollowerUpdate|null} */
  let lastUpdate = null;
  /** @type {FollowLevel|null} */
  let lastLevel = null;
  /** @type {ControlDiag|null} */
  let lastDiag = null;
  /** The last TRACK position while following: `{songId, runId, tCap, refSec, kappa, at}` (for a synthetic start). */
  let lastLock = /** @type {any} */ (null);
  /** The last `fol/start` sent: `{runId, x0, a0, tStart, kappa, synthetic}` (diagnostics, the bench). */
  let lastStart = /** @type {any} */ (null);
  /** @type {Set<(u: FollowerUpdate) => void>} */
  const updateFns = new Set();
  /** @type {Set<(l: FollowLevel) => void>} */
  const levelFns = new Set();
  /** @type {Set<(d: ControlDiag) => void>} */
  const controlFns = new Set();
  /** @type {string} state last published (EV.FOLLOW_STATE) */
  let publishedState = '';
  let publishedEnabled = false;

  // ---------------------------------------------------------------- preconditions (§8.6)

  const session = () => services.session ?? null;
  const calibration = () => services.calibration?.current ?? store.get('calibration') ?? null;
  /** The Follow input channel (a bleed applies only on the channel it was measured on, D33). */
  const inputChannel = () => store.get('input')?.channel ?? null;

  /**
   * The player's instrument: the one the open song was opened with, so Follow mode agrees with the session's
   * stem during a reopen; the setting before a song is open; guitar when neither is valid.
   * @param {any} s the session
   * @returns {Instrument}
   */
  const instrumentOf = (s) => normalizeInstrument(s?.instrument) ?? normalizeInstrument(settings.get('instrument')) ?? 'guitar';

  /** @returns {Availability} */
  function check() {
    const s = session();
    const instrument = instrumentOf(s);
    const no = (/** @type {string} */ code) => ({ ok: false, code, reason: followText(code, instrument), warning: null, warningCodes: [] });
    if (!s || !s.songId) return no('no-song');
    if (!s.loaded || !s.engine?.song) return no('loading');
    if (s.mixOnly) return no('mix-only');
    if (s.noBars) return no('no-bars');
    const stageB = s.analysis?.stageB;
    if (stageB !== 'done') return no(stageB === 'failed' ? 'analysis-failed' : 'no-analysis');
    const m = s.manifest;
    const modelId = m?.separation?.modelId;
    const stem = s.instrumentStem;
    // D31: a stem that holds almost none of the part gives the follower nothing to lock on (it relocates falsely
    // instead), whether or not its reference exists.
    if (partMissing(s.analysis?.intensity, stem)) return no('part-missing');
    if (!findFollowerRef(m?.followerRefs, modelId, stem)) return no(s.busy ? 'no-analysis' : 'no-reference');
    if (!services.input) return no('no-input-service');
    if (!store.get('input')?.granted) return { ...no('no-permission'), ...(denied ? { reason: denied } : {}) };
    const cal = calibration();
    if (!cal) return no('no-calibration');
    if (delay === 'bluetooth') return no('bluetooth');
    if (outputChanged) return no('output-changed');
    const warningCodes = [];
    if (cal.method === 'estimate') warningCodes.push('estimate');
    else if (cal.restarted) warningCodes.push('restarted');
    if (delay) warningCodes.push(delay);
    // The speaker of a phone is nearer to its microphone than the player. Elsewhere a microphone part on speakers hears
    // the band too; without a bleed measured for it on this input the follower may lock onto the band (D33).
    // Non-blocking: the band stays usable.
    if (!settings.get('headphones')) {
      if (getDevice().handheld) warningCodes.push('speaker');
      else if (MIC_INSTRUMENTS.includes(instrument) && partCalibration(cal, instrument, inputChannel()).bleedG == null) warningCodes.push('bleed-unmeasured');
    }
    const warning = warningCodes.map((c) => followText(c, instrument)).join(' ') || null;
    return { ok: true, code: null, reason: null, warning, warningCodes };
  }

  /**
   * The `#follow-warning` text and the FOLLOW_TEXT codes it is made of. A notice hides the availability warning, except the
   * instrument change's: it is about the part just left, so the new part's own warnings follow it (a singer or a
   * drummer on speakers sees the 'bleed-unmeasured' advice before switching Follow mode on again).
   * @returns {{ warning: string|null, warningCodes: string[] }}
   */
  function warnings() {
    if (!notice) return { warning: avail.warning, warningCodes: avail.warningCodes };
    const text = followText(notice, instrumentOf(session()));
    if (notice === 'instrument-changed' && avail.warning) {
      return { warning: `${text} ${avail.warning}`, warningCodes: [notice, ...avail.warningCodes] };
    }
    return { warning: text, warningCodes: [notice] };
  }

  /** Re-evaluate the preconditions and publish them. */
  function refresh() {
    const next = check();
    // The reason too: one code names another part after an instrument change ('no-reference').
    const changed = next.ok !== avail.ok || next.code !== avail.code || next.reason !== avail.reason || next.warning !== avail.warning;
    avail = next;
    // A running follow mode only stops on its own for the reasons §8.6 names (handled where they happen).
    if (changed) publish(true);
  }

  // ---------------------------------------------------------------- store and bus

  /** Beats per minute shown for κ̂ (the player's tempo). */
  function bpm() {
    if (!enabled || phase !== 'on') return null;
    const local = session()?.localBpm?.();
    return local ? controller.kappaHat * local : null;
  }

  /** The display state: off, starting, waiting, or the follower state (band leads shown as such). */
  function displayState() {
    if (!enabled) return 'off';
    if (phase !== 'on') return 'starting';
    if (rt?.held) return 'waiting';
    if (lastDiag?.bandLeads) return 'band-leads';
    return lastUpdate && rt && lastUpdate.runId === rt.runId ? lastUpdate.state : 'IDLE';
  }

  /**
   * Write store.follow; `force` writes even inside the 10 Hz throttle.
   * @param {boolean} force
   */
  function publish(force) {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const st = displayState();
    const stateChanged = st !== publishedState || enabled !== publishedEnabled;
    if (!force && !stateChanged && rt && now - rt.lastStoreT < 1000 / STORE_HZ) return;
    if (rt) rt.lastStoreT = now;
    const u = enabled && phase === 'on' ? lastUpdate : null;
    const state = st === 'off' || st === 'starting' || st === 'waiting' ? 'IDLE' : st === 'band-leads' ? 'TRACK' : st;
    store.set('follow', {
      enabled,
      available: avail.ok,
      startable: startable(),
      setup: setup.state,
      denied,
      reason: avail.ok ? null : avail.reason,
      code: avail.ok ? null : avail.code,
      ...warnings(),
      phase,
      state,
      display: st,
      lostCause: u?.lostCause ?? null,
      conf: u?.conf ?? 0,
      bpm: bpm(),
      kappa: controller.kappaHat,
      levelDb: lastLevel?.levelDb ?? -Infinity,
      bandLeads: Boolean(enabled && lastDiag?.bandLeads),
      x: u && (u.state === 'TRACK' || u.state === 'SETTLE') ? u.refSec : null,
    });
    if (stateChanged) {
      publishedState = st;
      publishedEnabled = enabled;
      emit(bus, EV.FOLLOW_STATE, { state, display: st, conf: u?.conf ?? 0, enabled });
    }
  }

  /** @param {string} message @param {unknown} [detail] */
  function error(message, detail) {
    console.warn(`follow: ${message}`, detail ?? '');
    emit(bus, EV.ERROR, { message, detail: detail instanceof Error ? detail : detail === undefined ? undefined : String(detail), fatal: false });
  }

  // ---------------------------------------------------------------- Bluetooth (§8.6 item 4)

  /** Evaluate the output's delay now, retrying while it cannot tell yet. */
  async function checkBluetooth() {
    clearTimeout(btTimer);
    btTimer = null;
    const ac = rt?.ac ?? /** @type {any} */ (session()?.engine?.context ?? null);
    if (!ac) return;
    const v = looksBluetooth(ac);
    if (v === null) {
      if (btTries++ < BT_RETRIES) btTimer = setTimeout(() => { checkBluetooth(); }, BT_RETRY_MS);
      return;
    }
    btTries = 0;
    services.calibration?.refresh?.(); // the delay is known now, and the calibration may be found by it
    const next = getDevice().handheld ? outputDelay(ac.outputLatency, calibration()) : v ? 'bluetooth' : null;
    if (next !== delay) {
      delay = next;
      refresh();
      if (next === 'bluetooth' && enabled) forceOff('bluetooth');
    }
    if (next !== 'bluetooth') await checkOutput(ac);
  }

  /**
   * Is the calibration still the one of this output (`outputMismatch`)? Runs with the Bluetooth check
   * (at every `playing`, after EV.SINK_CHANGED, after a `devicechange` and when the calibration changes), once the
   * output's delay can be trusted. A mismatch makes follow mode unavailable, and switches it off while it runs.
   * @param {any} ac
   */
  async function checkOutput(ac) {
    const cal = calibration();
    let label = null;
    try {
      label = (await services.calibration?.currentOutputLabel?.()) ?? null;
    } catch (e) {
      console.debug('follow: no output name', e);
    }
    const next = outputMismatch(cal, { outputLatency: typeof ac?.outputLatency === 'number' ? ac.outputLatency : null, label });
    // Back on the calibrated output: the switch-off notice no longer applies. An output without a calibration is another one.
    if (cal && !next && notice === 'output-changed') {
      notice = null;
      publish(true);
    }
    if (JSON.stringify(next) === JSON.stringify(outputChanged)) return;
    outputChanged = next;
    if (next) console.warn('follow: the calibration belongs to another output', next);
    refresh();
    if (next && enabled) forceOff('output-changed');
  }

  function scheduleBluetoothCheck() {
    btTries = 0;
    checkBluetooth().catch((e) => console.warn('follow: Bluetooth check failed', e));
  }

  // ---------------------------------------------------------------- the rate source

  /** @param {import('../contracts/types.js').TickCtx} tc */
  function rateSource(tc) {
    const r = rt;
    // Nothing comes in: the band keeps its tempo, however long that takes.
    if (r?.held) return { rate: controller.kappaHat, seek: null };
    const out = controller.command(r?.grid ? { ...tc, meter: r.grid.meter } : tc);
    lastDiag = out.diag;
    if (out.seek && r) r.pendingSeek = { deltaS: out.seek.deltaS, t: tc.now };
    // The latency guard fires with `spiral` set too; its warning is the more specific one and stays.
    const warn = out.diag.latency ? 'latency' : out.diag.spiral && notice !== 'latency' ? 'spiral' : null;
    if (warn && notice !== warn) {
      notice = warn;
      ctx.announce(followText(warn, r?.instrument ?? 'guitar'));
      publish(true);
    }
    if (r && r.runId !== null && ++r.ticks % Math.max(1, Math.round(1000 / TEMPO_HZ / 25)) === 0) {
      r.client.call(OP.FOL_TEMPO, { kappaHat: controller.kappaHat }).catch(() => {});
    }
    for (const fn of controlFns) {
      try { fn(out.diag); } catch (e) { console.warn('follow: onControl listener failed', e); }
    }
    return { rate: out.rate, seek: out.seek };
  }

  // ---------------------------------------------------------------- follower events

  /** @param {FollowerUpdate} u */
  function onFolUpdate(u) {
    const r = rt;
    if (!r) return;
    const recvT = r.ac.currentTime;
    if (controller.onUpdate(u, recvT)) {
      controller.onSeekApplied(recvT);
      r.pendingSeek = null;
    }
    lastUpdate = u;
    if (u.state === 'TRACK' && !lastDiag?.bandLeads && u.runId === r.runId) {
      // The player's tempo: κ_meas when defined (κ̂ lags a player who keeps changing tempo), else κ̂.
      const km = controller.kappaMeas;
      const kappa = km !== null && Math.abs(km - controller.kappaHat) <= knobParams(controller.knobEff).dKappaMax ? km : controller.kappaHat;
      lastLock = { songId: r.songId, runId: u.runId, tCap: u.tCap, refSec: u.refSec, kappa, at: recvT };
    }
    for (const fn of updateFns) {
      try { fn(u); } catch (e) { console.warn('follow: onUpdate listener failed', e); }
    }
    publish(false);
  }

  /** @param {FollowLevel} l */
  function onFolLevel(l) {
    lastLevel = l;
    for (const fn of levelFns) {
      try { fn(l); } catch (e) { console.warn('follow: onLevel listener failed', e); }
    }
  }

  /** @param {any} d */
  function onFolDiag(d) {
    if (d?.kind === 'overflow' || d?.kind === 'gap') console.debug('follow: capture', d);
  }

  // ---------------------------------------------------------------- engine events

  /**
   * @param {any} r @param {{runId: number, x0: number, a0: number, tStart: number}} d
   * @param {number} [kappa] κ̂'s start value
   * @param {boolean} [synthetic] follow switched on while playing
   * @param {boolean} [resume] the seed is the player's extrapolated position after a recent lock (the
   *   controller may close the band's lag with one catch-up seek, `TempoController.newRun({resume})`)
   */
  function startRun(r, d, kappa = kappaRef(r.engine), synthetic = false, resume = false) {
    r.runId = d.runId;
    r.pendingSeek = null;
    trimmer.reset(); // fol/start clears the follower's time map
    controller.newRun({ kappa, resume });
    lastUpdate = null;
    lastStart = { runId: d.runId, x0: d.x0, a0: d.a0, tStart: d.tStart, kappa, synthetic, resume };
    r.client.call(OP.FOL_START, { runId: d.runId, x0: d.x0, a0: d.a0, tStart: d.tStart }).catch((e) => console.warn('follow: fol/start failed', e));
  }

  /**
   * Where a synthetic start (follow switched on while playing) seeds the follower. Normally the band's position
   * (§8.6). When follow mode ran in this same run until less than LOCK_KEEP_S ago and no jump has happened since,
   * the player's own position is better: the band played at κ_ref meanwhile while the player kept their tempo, and
   * a seed more than about 0.1 s off locks behind or ahead in strummed material. The player's
   * position then is the last locked one extrapolated at the player's tempo then (κ_meas when defined and within
   * Δκmax of κ̂, else κ̂), which also becomes κ̂'s start value, and the run is a resumed one (`resume`).
   * @param {any} r @param {any} engine @param {any} run @param {number} t
   * @returns {{ x0: number, a0: number, tStart: number, kappa: number, resume: boolean }}
   */
  function syntheticStart(r, engine, run, t) {
    const xe = engine.xAtT(t);
    const ae = engine.aPlanAt(t);
    const rtS = r.rtS;
    const L = lastLock;
    const fresh = L && L.songId === r.songId && L.runId === run.runId && t - L.tCap < LOCK_KEEP_S
      && !(engine.log?.edges ?? []).some((e) => e.at > L.at && e.event === ENGINE_EV.EDGE_COMMITTED);
    if (!fresh) return { x0: xe, a0: ae, tStart: t, kappa: kappaRef(engine), resume: false };
    const x0 = L.refSec + L.kappa * (t - L.tCap);
    // The player is at x0 when the band, as heard after the round trip, is at t: tStart = t − RT.
    return { x0, a0: ae + (x0 - xe), tStart: t - rtS, kappa: L.kappa, resume: true };
  }

  /**
   * Is a committed seek edge the controller's own (it remaps), or a user scrub (the player follows the band:
   * forwarded as a navigation edge so the follower transplants)?
   * @param {JumpEdge} edge
   */
  function isControllerSeek(edge) {
    const p = rt?.pendingSeek;
    if (!p) return false;
    return Math.abs((edge.landX - edge.cutX) - p.deltaS) < 1e-3;
  }

  /** @param {any} r */
  function wireEngine(r) {
    const engine = r.engine;
    /** @param {string} name @param {(d: any) => void} fn */
    const listen = (name, fn) => {
      const h = (/** @type {Event} */ e) => { if (rt === r) fn(/** @type {CustomEvent} */ (e).detail); };
      engine.addEventListener(name, h);
      r.unsubs.push(() => engine.removeEventListener(name, h));
    };
    listen(ENGINE_EV.RUN_START, (d) => {
      if (silent()) {
        hold(r);
        void openMicAgain(r);
      } else {
        unhold(r);
        startRun(r, d);
      }
    });
    listen(ENGINE_EV.TIMEMAP, (d) => {
      if (r.runId === null || d.runId !== r.runId) return;
      sendTimemap(r, d.runId, d.segs);
    });
    listen(ENGINE_EV.EDGE_COMMITTED, (d) => {
      const edge = /** @type {JumpEdge} */ (d.edge);
      if (r.runId === null || (edge.runId !== undefined && edge.runId !== r.runId)) return;
      let fwd = edge;
      if (edge.kind === 'seek') {
        if (isControllerSeek(edge)) r.pendingSeek = null;
        else fwd = { ...edge, kind: 'next', reason: 'user-seek' }; // the player follows the band's jump
      }
      r.client.call(OP.FOL_EDGE, { edge: fwd }).catch((e) => console.warn('follow: fol/edge failed', e));
    });
    listen(ENGINE_EV.EDGE_CANCELLED, (d) => {
      const edge = /** @type {JumpEdge} */ (d.edge);
      if (edge.kind === 'seek' && isControllerSeek(edge)) {
        r.pendingSeek = null;
        controller.onSeekRefused(r.ac.currentTime);
      }
    });
    listen(ENGINE_EV.TRANSPORT, (d) => {
      if (d.state === 'paused' || d.state === 'stopped') {
        clearTimeout(r.mutedTimer);
        if (r.runId !== null) r.client.call(OP.FOL_STOP, {}).catch(() => {});
        r.runId = null;
        lastUpdate = null;
        publish(true);
      } else if (d.state === 'playing') {
        scheduleBluetoothCheck();
      }
    });
  }

  // ---------------------------------------------------------------- a silent microphone (§8.6)

  /** Why nothing comes in now, or null. A context that runs is not stopped, whatever was reported last. */
  function silent() {
    const why = store.get('input')?.silent ?? null;
    return why === 'stopped' && rt?.ac.state === 'running' ? null : why;
  }

  /** The follower waits; the band plays on at its tempo. @param {any} r */
  function hold(r) {
    if (r.held) return;
    r.held = true;
    if (r.runId !== null) r.client.call(OP.FOL_STOP, {}).catch(() => {});
    r.runId = null;
    r.pendingSeek = null;
    lastUpdate = null;
    lastDiag = null;
    notice = 'interrupted';
    ctx.announce(FOLLOW_TEXT.interrupted);
    publish(true);
  }

  /** The end of hold(). @param {any} r */
  function unhold(r) {
    clearTimeout(r.mutedTimer);
    if (!r.held) return;
    r.held = false;
    if (notice === 'interrupted') notice = null;
    publish(true);
  }

  /**
   * The band plays but the microphone is silent: open it again, at once when its track has ended, else when the system
   * does not give it back within MUTED_MS.
   * @param {any} r
   */
  async function openMicAgain(r) {
    clearTimeout(r.mutedTimer);
    if (silent() === 'muted') {
      await new Promise((resolve) => { r.mutedTimer = setTimeout(resolve, MUTED_MS); });
    }
    if (rt !== r || !r.held || !['muted', 'ended'].includes(/** @type {string} */ (silent()))) return;
    try {
      await services.input.reopen();
    } catch (e) {
      console.warn('follow: the microphone could not be opened again', e);
      if (rt === r) forceOff('mic-lost');
    }
  }

  /**
   * Follow the run that is playing: a synthetic start at the engine's position, then the current time map (§8.6).
   * @param {any} r
   */
  function joinRun(r) {
    const { engine } = r;
    const run = engine.planner?.run;
    if (!run || (engine.state !== 'playing' && engine.state !== 'count-in')) return;
    const t = r.ac.currentTime;
    const st = engine.state === 'count-in' ? { x0: run.x0, a0: run.a0, tStart: run.tStart, kappa: kappaRef(engine), resume: false } : syntheticStart(r, engine, run, t);
    r.client.call(OP.FOL_TEMPO, { kappaHat: st.kappa }).catch(() => {});
    startRun(r, { runId: run.runId, x0: st.x0, a0: st.a0, tStart: st.tStart }, st.kappa, true, st.resume);
    sendTimemap(r, run.runId, engine.timeMap.toXSegments(t - TIMEMAP_PAST_S, Infinity, { runId: run.runId }));
    scheduleBluetoothCheck();
  }

  /** The κ_ref the controller starts from (the manual tempo). @param {any} engine */
  const kappaRef = (engine) => (Number(engine?.tempoPct) || 100) / 100;

  /**
   * Latency inputs from the calibration and Settings (§8.5). With `bias`, the learned bias's start value is that of
   * the instrument `bias` names (D33; 0 until it has one).
   * @param {any} cal @param {{ bias?: Instrument|null }} [o]
   */
  function applyLatency(cal, { bias = null } = {}) {
    const sr = Number(cal.sampleRate) || SAMPLE_RATE;
    controller.setLatency({
      rtS: Number(cal.rttFrames) / sr,
      engineOffsetS: (Number(cal.engineOffsetMs) || 0) / 1000,
      feelS: (Number(settings.get('feelOffsetMs')) || 0) / 1000,
      bAlgS: 0,
      measured: isMeasured(cal),
      ...(bias ? { biasS: partCalibration(cal, bias).biasMs / 1000 } : {}),
    });
  }

  /**
   * `fol/configure` arguments (§8.6) for the run's instrument on the Follow input (followConfigureArgs).
   * @param {any} cal @param {boolean} headphones @param {Instrument} instrument
   */
  const configureArgs = (cal, headphones, instrument) => followConfigureArgs(cal, headphones, { instrument, channel: inputChannel() });

  // ---------------------------------------------------------------- enable / disable

  /** Does the guided setup lead to a running Follow mode from here? @param {string|null} code */
  const needsSetup = (code) => getDevice().handheld && SETUP_CODES.includes(/** @type {any} */ (code));

  /** May the user switch Follow mode on now? What is missing is then asked for. */
  const startable = () => avail.ok || avail.code === 'no-permission' || needsSetup(avail.code);

  /**
   * Open the microphone, which asks the user the first time. Null when that failed: `denied` says why.
   * @param {AudioContext} ac woken first: without it nobody listens, and the search for the channels hears nothing
   */
  async function openMic(ac) {
    denied = null;
    try {
      await wake(ac);
      const chain = await services.input.openChain(ac);
      services.calibration?.refresh?.(); // the input has its name now
      return chain;
    } catch (e) {
      denied = inputErrorText(e);
      return null;
    }
  }

  /**
   * Open the microphone before Follow mode is on, then check the conditions: the input that was opened decides them. The
   * answer of the user can take any time. Undefined when closeSetup() came meanwhile.
   * @param {AudioContext} ac
   */
  async function askForMic(ac) {
    asking = true;
    const chain = await openMic(ac);
    if (getDevice().handheld) await checkBluetooth();
    refresh();
    if (!asking) {
      chain?.close();
      return undefined;
    }
    asking = false;
    return chain;
  }

  /** @param {{ guide?: boolean }} [o] guide: a phone or tablet without a measurement opens the guided setup */
  async function doEnable({ guide = true } = {}) {
    if (enabled) return true;
    forcing = null;
    const { handheld } = getDevice();
    // A measurement that was just made settles the delay. Not awaited: Safari asks the user again for a microphone that is
    // opened later than in the tap.
    if (handheld) scheduleBluetoothCheck();
    refresh();
    const refuse = (/** @type {string|null} */ text) => {
      ctx.announce(text ?? 'Follow mode is not available.');
      publish(true);
      return false;
    };
    if (!startable()) return refuse(avail.reason);
    // A fixed-rate take owns the follower worker while it records: fol/init would be refused, and the
    // teardown's fol/stop would stop the take's follower.
    if (services.takes?.status?.recording) return refuse(FOLLOW_TEXT.takeRecording);
    const s = session();
    const engine = s.engine;
    /** @type {any} */
    let chain = null;
    if (handheld || !avail.ok) {
      chain = await askForMic(engine.context);
      if (chain === undefined) return false;
      if (chain && guide && needsSetup(avail.code)) {
        notice = null;
        setup.open(chain);
        return false;
      }
      if (!chain || !avail.ok) {
        chain?.close();
        return refuse(denied ?? avail.reason);
      }
    }
    const songId = s.songId;
    const headphones = Boolean(settings.get('headphones'));
    // The run keeps the instrument it started with: its bias is saved for that instrument at the end.
    const instrument = instrumentOf(s);
    notice = null;
    enabled = true; // first: the guide stem is muted before the follower listens (§8.6 item 5)
    phase = 'starting';
    lastUpdate = null;
    lastLevel = null;
    lastDiag = null;
    publish(true);
    /** @type {any} */
    const r = {
      ac: engine.context, engine, chain: null, cap: null, client: worker(), songId, grid: s.grid, unsubs: [], runId: null,
      ticks: 0, lastStoreT: 0, pendingSeek: null, rateSet: false, held: false, mutedTimer: null,
      // On a computer the screen stays on while the band plays, as without Follow mode.
      sleepAgain: handheld ? holdAwake('follow') : () => {},
      inputSel: '', sinkId: String(settings.get('sinkId') ?? ''), calKey: '', headphones, instrument, rtS: 0,
    };
    try {
      r.chain = chain ?? await openMic(r.ac);
      if (!r.chain) throw new Error(/** @type {any} */ (denied));
      // Opening it may have named the input, found its channel, or taken another one because the saved one is gone.
      refresh();
      if (!avail.ok) throw new Error(/** @type {any} */ (avail.reason));
      const cal = calibration();
      r.inputSel = inputSelection();
      r.calKey = services.calibration?.key ?? '';
      r.rtS = (Number(cal.rttFrames) || 0) / (Number(cal.sampleRate) || SAMPLE_RATE);
      r.cap = await capture(r.ac, { instrument: r.chain.mono, backingTap: engine.backingTap });
      await r.client.call(OP.FOL_INIT, { ring: r.cap.ring, sampleRate: r.ac.sampleRate });
      r.inited = true;
      r.cap.start();
      const m = s.manifest;
      const refPath = services.songs.paths(songId).followerRef(SAMPLE_RATE, m.separation.modelId, s.instrumentStem);
      await r.client.call(OP.FOL_LOAD, { refPath, grid: s.grid.toFollowerGrid() });
      await r.client.call(OP.FOL_CONFIGURE, configureArgs(cal, headphones, instrument));
      if (!enabled || session()?.songId !== songId) throw new Error('the song changed while Follow mode was starting');
      controller.setKnob(Number(settings.get('followKnob') ?? CONTROL.knob));
      controller.setMeter(s.grid.meter);
      applyLatency(cal, { bias: instrument });
      controller.reset({ kappa: kappaRef(engine) });
      r.unsubs.push(r.client.on(EVT.FOL_UPDATE, onFolUpdate));
      r.unsubs.push(r.client.on(EVT.FOL_LEVEL, onFolLevel));
      r.unsubs.push(r.client.on(EVT.FOL_DIAG, onFolDiag));
      rt = r;
      wireEngine(r);
      engine.setRateSource(rateSource);
      r.rateSet = true;
      joinRun(r);
      phase = 'on';
      if (silent()) hold(r);
      ctx.announce('Follow mode on: the band follows your tempo and position.');
      publish(true);
      return true;
    } catch (e) {
      await teardown(r);
      enabled = false;
      phase = 'off';
      refresh();
      publish(true);
      error(`Follow mode could not start: ${messageOf(e)}`, e);
      return false;
    }
  }

  /**
   * Undo everything enable() set up.
   * @param {any} r
   */
  async function teardown(r) {
    if (!r) return;
    if (rt === r) rt = null;
    for (const u of r.unsubs.splice(0)) {
      try { u(); } catch { /* already gone */ }
    }
    try {
      if (r.rateSet) r.engine.setRateSource(null); // the engine slews back to κ_ref
    } catch (e) {
      console.warn('follow: could not remove the rate source', e);
    }
    // Only a run that got the worker (fol/init accepted) may stop it: a refused init leaves another user's run alone.
    if (r.client && r.inited) await r.client.call(OP.FOL_STOP, {}).catch(() => {});
    try { r.cap?.dispose(); } catch { /* gone */ }
    try { r.chain?.close(); } catch { /* gone */ }
    clearTimeout(r.mutedTimer);
    r.sleepAgain();
  }

  /**
   * @param {{ reason?: string }} [o] why it switched off (announced; 'user' by default)
   */
  async function doDisable({ reason = 'user' } = {}) {
    setup.close();
    if (!enabled) return;
    const r = rt;
    phase = 'stopping';
    if (notice === 'interrupted') notice = null;
    // The learned bias goes to the calibration of the input/output it was learned with (§8.5 item 5, §10.1), for
    // the instrument it was learned with (D33): the settled-ticks value (controller.storedBiasS), and only when
    // there were enough settled ticks, so the phase lag a run with continual tempo changes leaves in the
    // operational b never becomes the next start value.
    if (r) {
      try {
        const sb = controller.storedBiasS;
        if (sb !== null && services.calibration?.key === r.calKey) services.calibration?.saveBias?.(sb * 1000, r.instrument);
      } catch (e) {
        console.warn('follow: could not save the learned bias', e);
      }
    }
    await teardown(r);
    enabled = false;
    phase = 'off';
    lastUpdate = null;
    lastDiag = null;
    refresh();
    publish(true);
    if (reason === 'user') ctx.announce('Follow mode off: the band keeps the set tempo.');
    else if (notice) ctx.announce(followText(notice, instrumentOf(session())));
  }

  /** @param {() => Promise<any>} fn */
  function serial(fn) {
    const p = queue.then(fn, fn);
    queue = p.then(() => {}, () => {});
    return p;
  }

  /**
   * Switch off on the app's behalf: the output or the input changed (the calibration key changed), Bluetooth, the
   * player's instrument changed (its reference, profile and calibration slot are another part's), or the song went
   * away or changed its grid. All but the last leave a notice in `#follow-warning`. The guided setup ends too.
   * @param {'sink-changed'|'input-changed'|'bluetooth'|'output-changed'|'instrument-changed'|'mic-lost'|'song'} why
   */
  function forceOff(why) {
    if (why === 'song') setup.close();
    if (!enabled) return;
    // The first reason wins: an output change also re-keys the calibration, whose disappearance would otherwise
    // overwrite "the output changed" with "the input changed" before the switch-off has run.
    if (forcing) return;
    forcing = why;
    if (why !== 'song') notice = why;
    serial(() => doDisable({ reason: why })).catch((e) => console.warn('follow: disable failed', e));
  }

  // ---------------------------------------------------------------- settings and calibration while running

  function onHeadphones() {
    const r = rt;
    refresh();
    if (!r || !enabled) return;
    const cal = calibration();
    if (!cal) return;
    r.headphones = Boolean(settings.get('headphones'));
    r.client.call(OP.FOL_CONFIGURE, configureArgs(cal, r.headphones, r.instrument)).catch(() => {});
  }

  function onCalibration() {
    const r = rt;
    const cal = calibration();
    if (r && enabled && phase === 'on') {
      if (!cal) {
        forceOff(inputSelection() === r.inputSel ? 'output-changed' : 'input-changed');
        return;
      }
      applyLatency(cal);
      r.client.call(OP.FOL_CONFIGURE, configureArgs(cal, Boolean(settings.get('headphones')), r.instrument)).catch(() => {});
    }
    // A new calibration (re-measured, or another output's) is compared with the output again.
    outputChanged = null;
    refresh();
    scheduleBluetoothCheck();
  }

  /** The selected input, to notice another one. */
  function inputSelection() {
    const { deviceId, channel, label } = store.get('input') ?? {};
    return JSON.stringify([deviceId, channel, label]);
  }

  function onInput() {
    const r = rt;
    if (denied && store.get('input')?.granted) {
      denied = null;
      publish(true);
    }
    if (r && enabled) {
      if (inputSelection() !== r.inputSel) forceOff('input-changed');
      else if (silent()) hold(r);
      else if (r.held) {
        unhold(r);
        joinRun(r); // when the band played on
      }
    }
    refresh();
  }

  // ---------------------------------------------------------------- wiring

  function start() {
    on(bus, EV.SONG_OPENED, () => {
      if (enabled && rt && session()?.songId !== rt.songId) forceOff('song');
      refresh();
    });
    on(bus, EV.SONG_CLOSED, () => { forceOff('song'); refresh(); });
    on(bus, EV.SINK_CHANGED, () => {
      delay = undefined;
      forceOff('sink-changed');
      refresh();
      scheduleBluetoothCheck();
    });
    on(bus, EV.TRANSPORT, (d) => {
      if (/** @type {any} */ (d)?.state !== 'playing') return;
      setup.close(); // it needs the band paused
      scheduleBluetoothCheck();
    });
    // The run's context was closed.
    on(bus, EV.AUDIO_LIFE, (d) => { if (/** @type {any} */ (d)?.restarted) forceOff('song'); });
    // The system's default output can change under "System default" (sinkId '' stays the same), e.g.
    // Bluetooth headphones connecting: check the output again, at once and once its delay has settled.
    globalThis.navigator?.mediaDevices?.addEventListener?.('devicechange', () => {
      delay = undefined;
      outputChanged = null;
      refresh();
      scheduleBluetoothCheck();
      setTimeout(() => scheduleBluetoothCheck(), DEVICE_SETTLE_MS);
    });
    on(bus, EV.COMMAND, (d) => {
      if (/** @type {any} */ (d)?.command !== 'follow-toggle') return;
      void svc.toggle();
    });
    store.subscribe('input', () => onInput());
    store.subscribe('calibration', () => onCalibration());
    store.subscribe('song', () => refresh());
    settings.subscribe('headphones', () => onHeadphones());
    // A new instrument means another reference, profile and calibration slot: a running Follow mode stops with a
    // notice (also when the stem stays, as for guitar ↔ keys on a 4-stem model, where the session does not
    // reopen). Its notice wins over the reopen's 'song': the session's `loading` event comes later (its open is
    // queued), and forceOff keeps the first reason.
    settings.subscribe('instrument', () => {
      if (enabled) forceOff('instrument-changed');
      refresh();
    });
    settings.subscribe('followKnob', (v) => controller.setKnob(Number(v)));
    settings.subscribe('feelOffsetMs', () => { const cal = calibration(); if (cal && rt) applyLatency(cal); });
    // The session's own events: loading/closed switch off, a stage-B repair finishing makes it available, a regrid
    // reloads the engine with a new grid (the follower's grid is stale then).
    let attached = false;
    const attach = () => {
      const s = session();
      if (!s?.addEventListener || attached) return;
      attached = true;
      s.addEventListener('loading', () => { setup.close(); if (enabled && rt) forceOff('song'); refresh(); });
      s.addEventListener('loaded', () => refresh());
      s.addEventListener('closed', () => { forceOff('song'); refresh(); });
      s.addEventListener('status', () => refresh());
      s.addEventListener('analysis', (/** @type {any} */ e) => {
        if (e.detail?.engine && enabled) forceOff('song');
        refresh();
      });
    };
    attach();
    // The session installs before this service, the calibration service after it: attach late as well.
    queueMicrotask(() => { attach(); refresh(); });
    refresh();
  }

  const svc = {
    start,
    /**
     * Switch follow mode on (resolves true when it runs; false with the reason announced, or with the guided setup open).
     * @param {{ guide?: boolean }} [o] guide: false for a caller outside the Play view, where nobody would see the setup
     */
    enable: (o) => serial(() => doEnable(o)),
    /** Switch follow mode off (saves the learned bias). */
    disable: () => serial(() => doDisable({ reason: 'user' })),
    /** Toggle. The guided setup counts as on: the user has asked for Follow mode. */
    toggle: () => (enabled || setup.state ? svc.disable() : svc.enable()),
    /** Open the guided setup, to measure again on a phone or tablet. */
    openSetup: () => serial(async () => {
      await doDisable({ reason: 'setup' });
      notice = null;
      const chain = await askForMic(await ctx.getAudioContext());
      if (chain) setup.open(chain);
      else if (denied) ctx.announce(denied);
      publish(true);
    }),
    /** What the user chose in the guided setup. @param {import('./setup.js').SetupAction} action */
    setupAction: (action) => setup.act(action),
    /** End the guided setup without Follow mode, also while the user has not allowed the microphone yet. */
    closeSetup: () => {
      asking = false;
      setup.close();
    },
    /** Re-check the preconditions now. */
    refresh,
    /** `{enabled, phase, available, code, reason, warning, warningCodes, state}` */
    get status() {
      return {
        enabled, phase, available: avail.ok, code: avail.ok ? null : avail.code, reason: avail.ok ? null : avail.reason,
        ...warnings(), state: displayState(),
      };
    },
    get enabled() { return enabled; },
    /** The latest follower update (null while not running) and input level. */
    latest() {
      return { update: enabled ? lastUpdate : null, level: enabled ? lastLevel : null };
    },
    /** @param {(u: FollowerUpdate) => void} fn @returns {() => void} */
    onUpdate(fn) { updateFns.add(fn); return () => updateFns.delete(fn); },
    /** @param {(l: FollowLevel) => void} fn @returns {() => void} */
    onLevel(fn) { levelFns.add(fn); return () => levelFns.delete(fn); },
    /** Every controller tick ({t, κ̂, e, b, rate, seek, …}). @param {(d: ControlDiag) => void} fn @returns {() => void} */
    onControl(fn) { controlFns.add(fn); return () => controlFns.delete(fn); },
    /** The controller (read-only use: κ̂, learned bias, diagnostics). */
    get controller() { return controller; },
    /** The last `fol/start` sent (`synthetic`: follow switched on while playing; `resume`: seeded after a recent lock). */
    get lastStart() { return lastStart; },
  };
  // Test hook (only when `navigator.webdriver === true` on localhost, like input's setTestSource): put store.follow
  // in the "following" state without audio, input or calibration, for specs of modules that react to it (the
  // guide-track force-mute, tap tempo). Nothing is captured and no rate source is set; enable()/disable() and the
  // reasons that switch follow off still apply to a real run only. Other code must not write store.follow (§2.3).
  if (deps.testHooks ?? testHooksEnabled()) {
    /** @param {boolean} on */
    /** @type {any} */ (svc).setTestEnabled = (on) => {
      if (rt) throw new Error('follow.setTestEnabled: a real follow run is active');
      enabled = Boolean(on);
      phase = enabled ? 'on' : 'off';
      lastUpdate = null;
      publish(true);
    };
  }
  return svc;
}
