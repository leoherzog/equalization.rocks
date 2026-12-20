// Bus event names and payload vocabularies (ARCHITECTURE.md §3.6, §7.8, §9.1, §11.4).
// Pure module: `emit`/`on` touch only the EventTarget they are given.

/** Bus events on `ctx.bus` (§3.6). High-rate data never goes on the bus. */
export const EV = Object.freeze({
  SONG_OPENED: 'song-opened',          // {songId}                               S8
  SONG_CLOSED: 'song-closed',          // {songId}                               S8
  IMPORT_PROGRESS: 'import-progress',  // {jobId, songId?, stage, value, max, label}  S7
  IMPORT_DONE: 'import-done',          // {jobId, songId}                        S7
  IMPORT_FAILED: 'import-failed',      // {jobId, error}                         S7
  TRANSPORT: 'transport',              // {state, x, t}                          S8
  SECTION: 'section',                  // {index, section}                       S8
  EDGE_COMMITTED: 'edge-committed',    // {edge}                                 S8
  EDGE_PASSED: 'edge-passed',          // {edge}                                 S8
  EDGE_CANCELLED: 'edge-cancelled',    // {edge} (edge.reason: too-late | superseded | budget)  S8
  SINK_CHANGED: 'sink-changed',        // {sinkId}                               S6 context.js
  COMMAND: 'command',                  // {command: Command}                     F4
  CUE: 'cue',                          // CueEvent                               N1 (or N2's screen fallback)
  CUE_QUEUED: 'cue-queued',            // {cue, edgeId, label, atBar}            N2
  CUE_REJECTED: 'cue-rejected',        // {cue, reason}                          N2
  FOLLOW_STATE: 'follow-state',        // {state, conf, enabled}                 R3
  CALIBRATION: 'calibration',          // {calibration}                          B1
  SETTINGS_CHANGED: 'settings-changed',// {key, value}                           F4
  ERROR: 'error',                      // {message, detail?, fatal}              anyone
});

/** Events of `PlaybackEngine` (an EventTarget of its own, §7.8); S8 re-emits some on the bus. */
export const ENGINE_EV = Object.freeze({
  RUN_START: 'run-start',              // {runId, x0, a0, tStart}
  TRANSPORT: 'transport',              // {state}
  EDGE_COMMITTED: 'edge-committed',    // {edge}
  EDGE_PASSED: 'edge-passed',          // {edge}
  EDGE_CANCELLED: 'edge-cancelled',    // {edge}
  TIMEMAP: 'timemap',                  // {runId, segs: XSegment[]} after every schedule
  SECTION: 'section',                  // {index}
  BAR_AHEAD: 'bar-ahead',              // {bar, tBar, x} once per bar line, 0.5–0.6 s ahead
});

/** Events of `FootswitchManager` (N1, [IN §7]). */
export const FOOTSWITCH_EV = Object.freeze({
  RAW: 'raw',                          // RawSwitchEvent
  CUE: 'cue',                          // CueEvent
});

/** Cue vocabulary [IN §7], §9.1. */
export const CUES = Object.freeze(['again', 'next', 'previous', 'vamp', 'out', 'start-stop', 'tap-tempo', 'count-in']);
/** Navigation cues handled by the cue router (N2). */
export const NAV_CUES = Object.freeze(['again', 'next', 'previous', 'vamp', 'out']);
/** Transport cues owned by SongSession (S8) in every state. */
export const TRANSPORT_CUES = Object.freeze(['start-stop', 'tap-tempo', 'count-in']);
/** `CueEvent.phase` values. */
export const CUE_PHASES = Object.freeze(['tap', 'hold-start', 'hold-end']);

/** Keyboard-shortcut commands (§11.4), the `detail.command` of `EV.COMMAND`. */
export const COMMANDS = Object.freeze([
  'play-pause', 'to-start', 'loop-section', 'tempo-up', 'tempo-down', 'tempo-up-5', 'tempo-down-5',
  'follow-toggle', 'count-in-toggle', 'guide-toggle',
]);

/** `JumpEdge.kind` values (§2.3). */
export const EDGE_KINDS = Object.freeze(['again', 'next', 'previous', 'vamp', 'out', 'loop', 'seek', 'improv', 'end']);
/** Navigation edge kinds: the follower transplants through them; a seek is refused while one is pending (§7.4, §8.3). */
export const NAV_EDGE_KINDS = Object.freeze(['again', 'next', 'previous', 'vamp', 'out', 'loop', 'improv']);
/** `JumpEdge.status` values. */
export const EDGE_STATUS = Object.freeze(['requested', 'ready', 'committed', 'passed', 'cancelled']);
/**
 * Reasons for cancelled or refused edges (§3.6, §7.3, §7.4). The last four are the engine planner's own
 * cancel reasons (S6 `CANCEL_REASON`): pause/stop/song load, the section loop switched off or changed,
 * `cancelEdges()` without a reason, and a seek landing outside the song.
 */
export const EDGE_REASON = Object.freeze({
  TOO_LATE: 'too-late',
  SUPERSEDED: 'superseded',
  BUDGET: 'budget',
  NAV_PENDING: 'nav-pending',
  STOPPED: 'stopped',
  LOOP_OFF: 'loop-off',
  CANCELLED: 'cancelled',
  OUT_OF_RANGE: 'out-of-range',
});
/** Stem policies of a jump (§7.3). */
export const STEM_POLICIES = Object.freeze(['xfade', 'duck']);

/** `store.transport.state` and engine transport states. */
export const TRANSPORT_STATES = Object.freeze(['stopped', 'count-in', 'playing', 'paused']);

const KNOWN_EVENTS = new Set([...Object.values(EV), ...Object.values(ENGINE_EV), ...Object.values(FOOTSWITCH_EV)]);

/** @param {string} name */
function assertKnown(name) {
  if (!KNOWN_EVENTS.has(name)) throw new TypeError(`unknown event name: ${String(name)} (add it to js/contracts/events.js)`);
}

/**
 * Dispatch `new CustomEvent(name, {detail})` on `bus`. Throws a TypeError for names that are not
 * defined in this module (EV, ENGINE_EV or FOOTSWITCH_EV), so typos fail loudly.
 * @param {EventTarget} bus
 * @param {string} name
 * @param {unknown} [detail]
 * @returns {boolean} the result of dispatchEvent
 */
export function emit(bus, name, detail) {
  assertKnown(name);
  return bus.dispatchEvent(new CustomEvent(name, { detail }));
}

/**
 * Listen for `name` on `bus`; `fn` receives `(detail, event)`.
 * @template T
 * @param {EventTarget} bus
 * @param {string} name
 * @param {(detail: T, event: CustomEvent<T>) => void} fn
 * @param {AddEventListenerOptions} [options]
 * @returns {() => void} unsubscribe
 */
export function on(bus, name, fn, options) {
  assertKnown(name);
  const handler = (/** @type {Event} */ e) => fn(/** @type {CustomEvent<T>} */ (e).detail, /** @type {CustomEvent<T>} */ (e));
  bus.addEventListener(name, handler, options);
  return () => bus.removeEventListener(name, handler, options);
}
