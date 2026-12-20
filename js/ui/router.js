// Hash routing between the four views ([UI §6.1], ARCHITECTURE.md §2.4).
// Views are `#app > section` elements switched with `hidden`; the header links get aria-current="page" (on
// narrow screens they sit in the #nav-menu popover, which a click on a link or the Settings button closes);
// navigating moves focus to the view's `<h1 id="<view>-title" tabindex="-1">` and updates the title.
// The default view (empty or unknown hash) is #library, or #play while a song is open
// (EV.SONG_OPENED … EV.SONG_CLOSED); while the default view is showing it follows those events.
// No DOM access at import time.

import { EV, on } from '../contracts/events.js';

/** The views in header order. */
export const VIEWS = Object.freeze(['library', 'play', 'footswitch', 'bench']);

const APP_NAME = 'Session';

let started = false;
let songOpen = false;
/** @type {string|null} */
let current = null;

/** @returns {string} the default view for an empty or unknown hash */
function defaultView() {
  return songOpen ? 'play' : 'library';
}

/** @param {string} hash e.g. '#play' @returns {string|null} */
function viewFromHash(hash) {
  const id = String(hash ?? '').replace(/^#/, '');
  return VIEWS.includes(id) ? id : null;
}

/**
 * Show one view, update the nav and optionally move focus to its heading.
 * @param {string} id view id
 * @param {{ focus?: boolean }} [opts]
 */
function show(id, { focus = false } = {}) {
  const view = VIEWS.includes(id) ? id : defaultView();
  for (const section of document.querySelectorAll('#app > section')) {
    /** @type {HTMLElement} */ (section).hidden = section.id !== view;
  }
  for (const a of document.querySelectorAll('body > header nav a[href^="#"]')) {
    if (/** @type {HTMLAnchorElement} */ (a).hash === `#${view}`) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  const heading = document.getElementById(`${view}-title`);
  const name = heading?.textContent?.trim();
  document.title = name ? `${name} · ${APP_NAME}` : APP_NAME;
  current = view;
  if (focus) heading?.focus();
}

/** @returns {string|null} the id of the view that is showing */
export function currentView() {
  return current;
}

/**
 * Navigate to a view: updates the hash (one history entry), shows the view and focuses its heading.
 * @param {string} id one of VIEWS
 */
export function route(id) {
  if (!VIEWS.includes(id)) throw new TypeError(`unknown view: ${String(id)}`);
  if (location.hash === `#${id}`) show(id, { focus: true });
  else location.hash = `#${id}`; // hashchange → show(…, {focus: true})
}

/**
 * Start routing. Shows the view for the current hash without moving focus (initial page load).
 * @param {import('../contracts/types.js').AppContext} ctx
 */
export function startRouter(ctx) {
  if (started) return;
  started = true;
  addEventListener('hashchange', () => show(viewFromHash(location.hash) ?? defaultView(), { focus: true }));
  // Narrow screens: the main links sit in a popover (app.css rule 22); choosing one closes it.
  const menu = document.getElementById('nav-menu');
  menu?.addEventListener('click', (e) => {
    if (/** @type {Element} */ (e.target).closest?.('a, button') && menu.matches?.(':popover-open')) menu.hidePopover();
  });
  if (ctx?.bus) {
    // While the default view is showing (no view in the hash), it follows the open song.
    on(ctx.bus, EV.SONG_OPENED, () => {
      songOpen = true;
      if (!viewFromHash(location.hash)) show(defaultView());
    });
    on(ctx.bus, EV.SONG_CLOSED, () => {
      songOpen = false;
      if (!viewFromHash(location.hash)) show(defaultView());
    });
  }
  show(viewFromHash(location.hash) ?? defaultView());
}
