// The sound of the page as the system sees it (ARCHITECTURE.md §15.6): the kind of audio session, waking and
// suspending a context, telling the app's own stops from those of the system (a call, Siri, another app), and the
// media controls. The whole page has one audio session, so all tools go through this module. Pure at import time.

import { getDevice } from './device.js';
import { note } from './flight-log.js';

// ---- the kind of audio session (WebKit) -------------------------------------------------------

/** Everybody who uses the microphone now. */
const micHolds = new Set();

/** Play through the silent switch of an iPhone. Before each new or resumed context; keeps a held microphone. */
export function usePlayback() {
  const session = globalThis.navigator?.audioSession;
  if (session) session.type = micHolds.size ? 'play-and-record' : 'playback';
}

/**
 * Allow the microphone beside the playback. Call it before `getUserMedia()`, which WebKit refuses with
 * `InvalidStateError` while the type is 'playback'.
 * @returns {() => void} release, safe to call twice
 */
export function holdMic() {
  const hold = {};
  micHolds.add(hold);
  usePlayback();
  return () => {
    if (micHolds.delete(hold)) usePlayback();
  };
}

// ---- the state of a context -------------------------------------------------------------------

/** After a touch or key on the page a context that starts was woken by it, not by the system's Play button. */
const GESTURE_MS = 1000;
const GESTURES = ['pointerdown', 'pointerup', 'keydown'];
let lastGesture = -Infinity;
const onGesture = () => { lastGesture = performance.now(); };

/**
 * @typedef {{ onExternalStop?: (state: string) => void, onRemotePlay?: () => void, onRecovered?: () => void }} Watcher
 * @typedef {{ state: string, ran: boolean, own: boolean, asked: boolean, off: boolean, stopped: boolean, watchers: Set<Watcher> }} Track
 *  the last seen state; ran = it was running before; own = the app asked for the coming stop, asked = for the coming
 *  start; off = the app's last wish was a suspend; stopped = the system stopped it
 */
/** @type {WeakMap<BaseAudioContext, Track>} */
const tracks = new WeakMap();

/** @param {BaseAudioContext} ctx @returns {Track} */
function track(ctx) {
  let t = tracks.get(ctx);
  if (!t) {
    const running = ctx.state === 'running';
    t = { state: ctx.state, ran: running, own: false, asked: false, off: false, stopped: false, watchers: new Set() };
    tracks.set(ctx, t);
    ctx.addEventListener('statechange', () => onStateChange(ctx, /** @type {Track} */ (t)));
    for (const type of GESTURES) globalThis.addEventListener?.(type, onGesture, true);
  }
  return t;
}

/** @param {BaseAudioContext} ctx @param {Track} t */
function onStateChange(ctx, t) {
  const from = t.state;
  const to = /** @type {string} */ (ctx.state);
  const { ran, asked, stopped } = t;
  const own = t.own || t.off;
  t.state = to;
  if (to === 'running') Object.assign(t, { ran: true, own: false, asked: false, stopped: false });
  if (from === to) return;
  note('audio', { from, to, own, asked });
  if (from === 'running') {
    t.own = false;
    t.stopped = !own;
    if (!own) for (const w of [...t.watchers]) w.onExternalStop?.(to);
  } else if (to === 'running') {
    const woken = asked || performance.now() - lastGesture < GESTURE_MS;
    if (from === 'interrupted' || (woken && stopped)) for (const w of [...t.watchers]) w.onRecovered?.();
    // A new context starts by itself where the page may play sound, so only one that ran before can be a remote Play.
    else if (!woken && ran) for (const w of [...t.watchers]) w.onRemotePlay?.();
  }
}

/** Wait for `promise`, which never rejects, but not longer than `ms`. @param {Promise<any>} promise @param {number} ms */
function settled(promise, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    promise.then(() => {
      clearTimeout(timer);
      resolve(undefined);
    });
  });
}

/**
 * Wake a context. `resume()` may never settle while a call or another app has the audio, so this waits `timeoutMs`
 * at most and answers with the state that is there then. The call to `resume()` is made at once, in the user's tap.
 * @param {AudioContext} ctx
 * @param {{ timeoutMs?: number }} [o]
 * @returns {Promise<'running'|'interrupted'|'suspended'|'closed'>}
 */
export async function ensureRunning(ctx, { timeoutMs = 3000 } = {}) {
  const t = track(ctx);
  t.off = false;
  // WebKit and Firefox say 'running' until a suspend has taken effect: a Play in that time needs its resume() too.
  if (ctx.state !== 'closed' && (ctx.state !== 'running' || t.own)) {
    t.asked = true;
    await settled(ctx.resume().catch(() => { t.asked = false; }), timeoutMs);
  }
  return /** @type {any} */ (ctx.state);
}

/**
 * Suspend a context because the app wants it: no external stop for its watchers. While the context is interrupted
 * the promise of `suspend()` may stay open, so nobody waits for it then.
 * @param {AudioContext} ctx
 */
export async function suspendOwn(ctx) {
  const t = track(ctx);
  const running = ctx.state === 'running';
  t.off = true;
  t.own ||= running; // Chrome changes the state at once and sends the event later: a second call keeps the mark
  const done = ctx.suspend().catch(() => { t.own = false; });
  if (running) await settled(done, 1000);
}

/**
 * Tell what the system does to a context:
 * - `onExternalStop(state)`: it stopped ('suspended', 'interrupted' or 'closed') and the app did not ask
 * - `onRemotePlay()`: the system's Play button started it
 * - `onRecovered()`: it runs again after an external stop, by itself or after a touch on the page; start no sound
 * End the watch before you close the context yourself.
 * @param {AudioContext} ctx
 * @param {Watcher} watcher
 * @returns {() => void} off
 */
export function watchContext(ctx, watcher) {
  const { watchers } = track(ctx);
  const own = { ...watcher };
  watchers.add(own);
  return () => { watchers.delete(own); };
}

// ---- media controls ---------------------------------------------------------------------------

/**
 * Where a silent looping <audio> plays beside the sound. Android gives Web Audio alone neither audio focus nor media
 * controls. On iOS its effect on the silent switch and the route is unknown until a test on a device.
 */
const ANCHOR = Object.freeze({ android: true, ios: false });

/**
 * @typedef {{ title: string, onPlay?: () => void, onPause?: () => void, onStop?: () => void, onNext?: () => void,
 *             onPrevious?: () => void }} MediaClaim
 *  onPause: the user's Pause button; onStop: a call or another app has stopped the silent element (without it: onPause)
 */

/** The claim that the controls belong to: the one that played last. @type {MediaClaim|null} */
let owner = null;
/** The one silent element of the page. @type {HTMLAudioElement|null} */
let anchor = null;
/** Shall it play? Its events are compared with this wish, to tell the app's changes from those of the system. */
let wanted = false;
/** The system paused it, so the system may also start it again. */
let pausedBySystem = false;

/** Ten seconds of silence as a WAV file: 8 kHz, mono, 8 bit. */
function silence() {
  const frames = 80000;
  const bytes = new Uint8Array(44 + frames).fill(128);
  const view = new DataView(bytes.buffer);
  const text = (/** @type {number} */ at, /** @type {string} */ s) => bytes.set([...s].map((c) => c.charCodeAt(0)), at);
  text(0, 'RIFF');
  view.setUint32(4, 36 + frames, true);
  text(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // channels
  view.setUint32(24, 8000, true); // frames per second
  view.setUint32(28, 8000, true); // bytes per second
  view.setUint16(32, 1, true); // bytes per frame
  view.setUint16(34, 8, true); // bits per sample
  text(36, 'data');
  view.setUint32(40, frames, true);
  return new Blob([bytes], { type: 'audio/wav' });
}

function makeAnchor() {
  const el = new Audio(URL.createObjectURL(silence()));
  el.loop = true;
  el.addEventListener('pause', () => {
    if (!wanted || !el.paused) return;
    note('media', 'paused by the system');
    wanted = false;
    pausedBySystem = true;
    (owner?.onStop ?? owner?.onPause)?.();
  });
  el.addEventListener('play', () => {
    if (wanted || el.paused) return;
    // Chrome starts the element again when a call or another sound is over. That is no wish of the user, and sound
    // that starts by itself is worse than one tap.
    el.pause();
    if (!pausedBySystem) owner?.onPlay?.();
  });
  return el;
}

/** @param {'playing'|'paused'|'none'} state */
function showState(state) {
  globalThis.navigator.mediaSession.playbackState = state;
  wanted = state === 'playing';
  if (wanted) {
    pausedBySystem = false;
    anchor ??= makeAnchor();
    anchor.play().catch((/** @type {Error} */ e) => note('media', e.name));
  } else {
    anchor?.pause();
  }
}

/** Give the controls to a claim, or to nobody. @param {MediaClaim|null} claim */
function setOwner(claim) {
  owner = claim;
  const session = globalThis.navigator.mediaSession;
  session.metadata = claim && new MediaMetadata({ title: claim.title });
  const handlers = { play: claim?.onPlay, pause: claim?.onPause, nexttrack: claim?.onNext, previoustrack: claim?.onPrevious };
  for (const [action, handler] of Object.entries(handlers)) {
    try {
      session.setActionHandler(/** @type {any} */ (action), handler ? () => handler() : null);
    } catch { /* this browser does not know the action */ }
  }
}

/** An audible `<audio>` of the page plays: the media controls leave the last claim, and the browser works them for it. */
export function releaseMedia() {
  if (!owner) return;
  showState('none');
  setOwner(null);
}

/**
 * Show a title with Play, Pause, Next and Previous in the media controls of the system. The controls follow the claim
 * that played last. Call `setState('playing')` in the user's tap. Does nothing on desktop and where `ANCHOR` is off.
 * @param {MediaClaim} o
 * @returns {{ setState(state: 'playing'|'paused'|'none'): void, setTitle(title: string): void, release(): void }}
 */
export function claimMedia({ title, onPlay, onPause, onStop, onNext, onPrevious }) {
  const { ios, android } = getDevice();
  if (!globalThis.navigator?.mediaSession || !((android && ANCHOR.android) || (ios && ANCHOR.ios))) {
    return { setState() {}, setTitle() {}, release() {} };
  }
  /** @type {MediaClaim} */
  const claim = { title, onPlay, onPause, onStop, onNext, onPrevious };
  return {
    setState(state) {
      if (owner !== claim) {
        if (state !== 'playing') return;
        setOwner(claim);
      }
      showState(state);
    },
    setTitle(text) {
      claim.title = text;
      if (owner === claim) globalThis.navigator.mediaSession.metadata = new MediaMetadata({ title: text });
    },
    release() {
      if (owner === claim) releaseMedia();
    },
  };
}
