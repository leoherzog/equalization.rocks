// Back to the song after the page was closed (ARCHITECTURE.md §15.6). A phone or tablet closes pages that it does not show
// and pages that need too much memory, so there the page writes two records into localStorage:
// - `session.open.v1` `{songId, x, at}`: the song and the place, at every pause, whenever the page is hidden, and every five
//   seconds while the band plays
// - `session.opening.v1` `{songId, at}`: a song is being loaded while the page shows. When this one is left over at the next
//   start, the load has ended the page.
// Registered as `ctx.services.restore`:
// - pending() → `{songId, title, x}` or null: the song to offer as "Continue with <title>", while no song is open
// - open(): show Play and open that song at its place, paused; resolves whether it could
// A page that starts at `#session/play` without a leftover mark opens the song by itself, and sound still starts only with
// Play. Every other start offers it. On a computer nothing is written, offered or opened.
// A page without the one-tab lock writes nothing: another page has the song now. No browser globals at import time.

import { getDevice } from '../../shared/device.js';
import { navigate, route } from '../../tabs.js';
import { LS } from '../contracts/constants.js';
import { EV, emit, on } from '../contracts/events.js';
import { wasReported } from '../import/pipeline.js';
import { holdsLock } from '../lock.js';

/** How often the place is written while the band plays. */
const SAVE_MS = 5000;

/** @param {string} key @returns {any} the record, or null */
function read(key) {
  try {
    return JSON.parse(globalThis.localStorage.getItem(key) ?? 'null');
  } catch {
    return null; // site data is blocked, or the text is damaged
  }
}

/** @param {string} key @param {object|null} value null removes it */
function write(key, value) {
  if (!getDevice().handheld || !holdsLock()) return;
  try {
    if (value) globalThis.localStorage.setItem(key, JSON.stringify(value));
    else globalThis.localStorage.removeItem(key);
  } catch { /* site data is blocked or full */ }
}

/** Remember the song and the place. @param {string} songId @param {number} x */
export function savePlace(songId, x) {
  write(LS.open, { songId, x, at: Date.now() });
}

/** The place remembered for a song, or null. @param {string} songId @returns {number|null} */
export function savedPlace(songId) {
  const saved = getDevice().handheld ? read(LS.open) : null;
  return saved?.songId === songId && Number.isFinite(saved.x) ? saved.x : null;
}

/**
 * Feature entry point (js/features.js): registers `ctx.services.restore`.
 * @param {import('../contracts/types.js').AppContext} ctx
 */
export function install(ctx) {
  const { bus, store } = ctx;
  const session = /** @type {any} */ (ctx.services).session;
  const { handheld } = getDevice();
  const at = route();
  /** The page is about to open the song by itself. From 'loading' on, `session.songId` says so. */
  let starting = handheld && at.tab === 'session' && at.sub === 'play' && !read(LS.opening);
  /** The song that is being loaded. @type {string|null} */
  let loading = null;

  const saved = () => {
    if (!handheld || store.get('song') || session.songId) return null;
    const record = read(LS.open);
    const row = record && store.get('library').find((/** @type {any} */ r) => r.songId === record.songId);
    return row?.status === 'ready' || row?.mixReady ? { songId: row.songId, title: row.title, x: record.x } : null;
  };

  const open = async () => {
    const song = saved();
    if (!song) return false;
    try {
      if (route().sub !== 'play') navigate('session', 'play');
      await session.open(song.songId);
    } catch (err) {
      if (!wasReported(err)) {
        const message = err instanceof Error ? err.message : String(err);
        emit(bus, EV.ERROR, { message: `“${song.title}”: ${message}`, detail: err instanceof Error ? err : message, fatal: false });
      }
    }
    return session.loaded && session.songId === song.songId;
  };

  /** @type {any} */ (ctx.services).restore = { pending: () => (starting ? null : saved()), open };
  if (!handheld) return;

  const save = () => {
    const place = session.place;
    if (place) savePlace(place.songId, place.x);
  };
  /** @type {ReturnType<typeof setInterval>|undefined} */
  let timer;
  on(bus, EV.TRANSPORT, (/** @type {any} */ d) => {
    clearInterval(timer);
    if (d.state !== 'playing' && d.state !== 'count-in') return;
    save();
    timer = setInterval(save, SAVE_MS);
  });
  /** Not on a hidden page: the system ends those for reasons of its own. */
  const mark = () => write(LS.opening, loading && !document.hidden ? { songId: loading, at: Date.now() } : null);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) save();
    if (loading) mark();
  });

  session.addEventListener('loading', (/** @type {CustomEvent} */ e) => {
    starting = false;
    loading = e.detail.songId;
    mark();
  });
  const loaded = () => {
    if (!loading) return;
    loading = null;
    mark();
  };
  session.addEventListener('loaded', loaded);
  session.addEventListener('closed', loaded);
  addEventListener('pagehide', loaded); // left by the player: the load did not end the page

  // After every feature is there, so that each hears of the song. A user who has gone to another view by then is left there.
  if (!starting) return;
  void /** @type {any} */ (ctx).ready.then(() => route().sub === 'play' && open()).finally(() => {
    starting = false;
    // No song came: the views that wait for one ask pending() again.
    if (!session.songId) store.update('song', (song) => song);
  });
}
