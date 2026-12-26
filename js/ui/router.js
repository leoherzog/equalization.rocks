// Routing between the four views (ARCHITECTURE.md §2.4), on top of the host's tab and hash owner.
// The host's tabs.js owns the selected tab, the URL hash (`#session/<view>`) and the document title; this module
// turns its route into the showing view. The views are `<section id="library|play|footswitch|bench">` inside the
// panels of the nested tab group `#session-views`. A section is shown only while the Session Musician tab is
// selected and it is the showing view (`hidden` otherwise), so every reader of "is this view visible" can keep
// testing `section.hidden`.
// The default view (no view in the route) is library, or play while a song is open (EV.SONG_OPENED …
// EV.SONG_CLOSED); while the default view is showing it follows those events without writing the hash.
// No DOM access at import time.

import { EV, on } from '../contracts/events.js';
import { SESSION_VIEWS, keepActiveTabInView, navigate, onRoute, setSubLabel } from '../../tabs.js';
import { sessionActive } from './host-tab.js';

/** The views in tab order. */
export const VIEWS = SESSION_VIEWS;

let started = false;
let songOpen = false;
/** @type {string|null} the view that is showing */
let current = null;
/** @type {string|null} the view named by the latest Session route (null: the default view) */
let routeSub = null;
/** @type {any} the nested tab group */
let sessionViews = null;
/** @type {Set<() => void>} */
const viewSubscribers = new Set();

/** @returns {string} the view for a route that names none */
function defaultView() {
  return songOpen ? 'play' : 'library';
}

/** Show `view` only while the Session Musician tab is selected; hide the other three always. */
function syncSections(/** @type {string|null} */ view) {
  const active = sessionActive();
  for (const id of VIEWS) {
    const section = document.getElementById(id);
    if (section) section.hidden = !(active && id === view);
  }
}

function notify() {
  for (const fn of [...viewSubscribers]) fn();
}

/**
 * Show one view and optionally move focus to its heading.
 * @param {string|null} sub the route's view, or null for the default view
 * @param {{ focus?: boolean }} [opts]
 */
function show(sub, { focus = false } = {}) {
  const view = sub !== null && VIEWS.includes(sub) ? sub : defaultView();
  // Set before the tab group answers: its wa-tab-show for our own write must read as an echo.
  current = view;
  if (sessionViews && sessionViews.active !== view) sessionViews.active = view;
  syncSections(view);
  const heading = document.getElementById(`${view}-title`);
  setSubLabel(heading?.textContent?.trim() || null, view);
  notify();
  if (focus) focusHeading(view);
}

/** The Session Musician tab is not selected: every view is hidden; the showing view is kept for the return. */
function hideAll() {
  syncSections(null);
  notify();
}

/**
 * Move focus to the view's heading once its panel has rendered. On a tab, Space, Home and End belong to the
 * tab strip, so the transport keys would be dead until the user moved focus by hand.
 * @param {string} view
 */
async function focusHeading(view) {
  await sessionViews?.updateComplete;
  await new Promise((resolve) => requestAnimationFrame(resolve));
  if (current !== view || !sessionActive()) return;
  document.getElementById(`${view}-title`)?.focus({ preventScroll: true });
}

/** @returns {string|null} the id of the view that is showing */
export function currentView() {
  return current;
}

/**
 * Navigate to a view: writes the hash, shows the view and focuses its heading.
 * @param {string} id one of VIEWS
 */
export function route(id) {
  if (!VIEWS.includes(id)) throw new TypeError(`unknown view: ${String(id)}`);
  navigate('session', id);
}

/**
 * True when the Session Musician tab is selected and `id` is the showing view.
 * @param {string} id
 */
export function viewVisible(id) {
  return sessionActive() && current === id;
}

/**
 * fn() after every view change, and after every show or hide of the host tab. The views restart their
 * animation-frame loops from it. Returns unsubscribe.
 * @param {() => void} fn
 */
export function onViewChange(fn) {
  viewSubscribers.add(fn);
  return () => { viewSubscribers.delete(fn); };
}

/**
 * Start routing. Shows the view for the current route; focus moves only when the user asked for the route.
 * @param {import('../contracts/types.js').AppContext} ctx
 */
export function startRouter(ctx) {
  if (started) return;
  started = true;
  sessionViews = document.getElementById('session-views');
  if (sessionViews) keepActiveTabInView(sessionViews);
  sessionViews?.addEventListener('wa-tab-show', (/** @type {any} */ e) => {
    // The test is "the showing view", not "the route": with no view in the route and a song open, our own
    // `active = 'play'` must not write #session/play.
    if (e.target !== sessionViews || e.detail.name === current) return;
    navigate('session', e.detail.name);
  });
  if (ctx?.bus) {
    // While the default view is showing (no view in the route), it follows the open song.
    on(ctx.bus, EV.SONG_OPENED, () => {
      songOpen = true;
      if (routeSub === null) show(null);
    });
    on(ctx.bus, EV.SONG_CLOSED, () => {
      songOpen = false;
      if (routeSub === null) show(null);
    });
  }
  let first = true;
  onRoute((r, _previous, cause) => {
    let focus = cause !== 'init';
    if (first) {
      first = false;
      // Session was started by a tab pick after the page had opened on another tab: the heading takes focus
      // as after any pick, unless the user has moved focus elsewhere while Session was loading.
      const el = document.activeElement;
      focus &&= !el || el === document.body || el === document.querySelector('#tabs > wa-tab[panel="session"]');
    }
    if (r.tab !== 'session') {
      hideAll();
      return;
    }
    routeSub = r.sub;
    show(r.sub, { focus });
  });
}
