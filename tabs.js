// tabs.js: the selected top-level tab, the URL hash and the document title, for every tab.
// Signal Chain, the Mixer and Session Musician read route() and subscribe with onRoute(); none of them reads
// `tabs.active`, the hash or the title on its own. No DOM and no `location` access at import time, so Node
// tests and Session Musician's modules can import it.
// With a mouse the URL is rewritten and Back leaves the site. On a touch screen every tab and view is an entry of the
// history, because there people go back with the system's Back.

import { isCoarse } from './shared/device.js';

export const TABS = Object.freeze(['session', 'signal-chain', 'mixer']);
export const SESSION_VIEWS = Object.freeze(['library', 'play', 'footswitch', 'bench']);
export const LABELS = Object.freeze({ session: 'Session Musician', 'signal-chain': 'Signal Chain', mixer: 'Mixer' });
const SITE_NAME = 'Equalization Rocks!';

/**
 * @typedef {{ tab: string, sub: string|null }} Route
 * @typedef {'init'|'user'|'url'|'code'} Cause
 */

/** @type {Route|null} the route once initTabs() has run */
let state = null;
/** The Session Musician view to return to when its tab is picked again. */
const lastSub = { session: /** @type {string|null} */ (null) };
/** @type {Cause} why the current route is current; what a late subscriber is told */
let lastCause = 'init';
/** @type {string|null} */
let subLabel = null;
/** The Session view that shows, also while the route names none. @type {string|null} */
let shownSub = null;
let staticTitle = '';
/** @type {any} */
let tabsEl = null;
/** @type {any} */
let docRef = null;
/** @type {any} */
let win = null;
/** @type {Set<(route: Route, previous: Route|null, cause: Cause) => void>} */
const subscribers = new Set();

/**
 * '#session/play' → {tab:'session', sub:'play'}; '#mixer' → {tab:'mixer', sub:null}; foreign or empty → null.
 * @param {string} hash
 * @returns {Route|null}
 */
export function parseHash(hash) {
  const text = String(hash ?? '');
  if (!text.startsWith('#')) return null;
  const [name, sub, ...rest] = text.slice(1).split('/');
  if (rest.length) return null;
  if (sub === undefined) return TABS.includes(name) ? { tab: name, sub: null } : null;
  return name === 'session' && SESSION_VIEWS.includes(sub) ? { tab: 'session', sub } : null;
}

/**
 * {tab:'session', sub:'play'} → '#session/play'; {tab:'mixer'} → '#mixer'.
 * @param {{ tab: string, sub?: string|null }} route
 */
export function formatHash(route) {
  return route.tab === 'session' && route.sub ? `#session/${route.sub}` : `#${route.tab}`;
}

/** @returns {Route} what the URL names, or the default tab */
function fromLocation() {
  const h = parseHash((win ?? globalThis).location?.hash ?? '');
  return h ? { tab: h.tab, sub: h.sub } : { tab: 'session', sub: null };
}

/**
 * The current route. Before initTabs() it is parsed lazily from location.hash (default {tab:'session', sub:null}).
 * @returns {Route}
 */
export function route() {
  return state ?? fromLocation();
}

export function activeTab() {
  return route().tab;
}

const same = (/** @type {Route} */ a, /** @type {Route} */ b) => a.tab === b.tab && a.sub === b.sub;

/** Write the title for the current route. While the URL names no state, the static title stays. */
function writeTitle() {
  if (!docRef || !state || !parseHash(win.location.hash)) return;
  docRef.title = [state.tab === 'session' ? subLabel : null, LABELS[state.tab], SITE_NAME].filter(Boolean).join(' · ');
}

/**
 * Make `next` the route: remember it, select its tab, write the title and tell the subscribers.
 * @param {Route} next @param {Cause} cause
 */
function apply(next, cause) {
  const previous = /** @type {Route} */ (state);
  state = next;
  lastCause = cause;
  if (next.tab === 'session') lastSub.session = next.sub;
  // The group answers with a wa-tab-show that names state.tab; onTabShow drops that echo.
  if (tabsEl && tabsEl.active !== next.tab) tabsEl.active = next.tab;
  writeTitle();
  for (const fn of [...subscribers]) fn(next, previous, cause);
}

/** Write the URL for `next`, before it becomes the route. */
function writeUrl(/** @type {Route} */ next) {
  const { history, location } = win;
  const { tab, sub } = /** @type {Route} */ (state);
  // The URL may name no view, and which one that means can change until the user comes back to it.
  const here = formatHash({ tab, sub: sub ?? shownSub });
  const there = formatHash(next);
  if (!isCoarse() || there === here) {
    history.replaceState(history.state, '', there);
    return;
  }
  if (location.hash !== here) history.replaceState(history.state, '', here);
  history.pushState(null, '', there);
}

/** A tab picked by the user in #tabs. Events of a nested tab group bubble through here and are not ours. */
function onTabShow(/** @type {any} */ e) {
  if (e.target !== tabsEl || !state) return;
  const tab = e.detail?.name;
  if (tab === state.tab || !TABS.includes(tab)) return;
  const next = { tab, sub: tab === 'session' ? lastSub.session : null };
  writeUrl(next);
  apply(next, 'user');
}

/** The URL changed: a fragment link, Back or Forward, or a typed address. */
function onHashChange() {
  const hash = win.location.hash;
  const empty = hash === '' || hash === '#';
  // Back to the landing URL is the default route; the URL is left as it is.
  const next = empty ? { tab: 'session', sub: null } : parseHash(hash);
  if (!next) return; // a foreign fragment such as the skip link's #main-content names no state
  if (state && same(next, state)) {
    // A link to the current route changes nothing but the hash, so only the title may be stale.
    if (empty) docRef.title = staticTitle;
    else writeTitle();
    return;
  }
  const dialog = isCoarse() && docRef.querySelector('wa-dialog[open]');
  if (dialog) {
    // Back closes the dialog, and the page stays where it is. An entry that is pushed here, without a touch, would make
    // WebKit skip the one before it at the next Back.
    dialog.open = false;
    win.history.forward();
    return;
  }
  apply(next, 'url');
  if (empty) docRef.title = staticTitle;
}

/**
 * Go to a tab (and Session view). Cause 'code'.
 * @param {string} tab @param {string|null} [sub]
 */
export function navigate(tab, sub = null) {
  if (!TABS.includes(tab)) throw new TypeError(`unknown tab: ${String(tab)}`);
  if (sub !== null && !(tab === 'session' && SESSION_VIEWS.includes(sub))) throw new TypeError(`unknown view: ${String(sub)}`);
  if (!state) throw new Error('navigate() before initTabs()');
  const next = { tab, sub };
  writeUrl(next);
  apply(next, 'code');
}

/**
 * fn(route, previous, cause); cause is 'init' | 'user' | 'url' | 'code'. A subscriber is called once when it joins
 * (or at initTabs() when that has not run yet) with the cause of the latest route change: 'init' when the route
 * has not changed since load. So a late subscriber learns why the current route is current. Returns unsubscribe.
 * @param {(route: Route, previous: Route|null, cause: Cause) => void} fn
 */
export function onRoute(fn) {
  subscribers.add(fn);
  if (state) fn(state, null, lastCause);
  return () => { subscribers.delete(fn); };
}

/**
 * The Session view that shows and its label for the title, or null.
 * @param {string|null} label @param {string|null} [sub]
 */
export function setSubLabel(label, sub = null) {
  subLabel = label || null;
  shownSub = sub;
  writeTitle();
}

/**
 * Keep the active tab of a group in view when its row does not fit: the kit does so for a tab that is picked, but not
 * when the row or its tabs change their width or the row was hidden. Its own scroll container moves, never the page.
 * @param {any} group a wa-tab-group
 */
export function keepActiveTabInView(group) {
  let last = '';
  const observer = new ResizeObserver(() => {
    const { nav, activeTab } = group;
    if (!nav || !activeTab) return;
    // The panels below the row change the height of the group all the time.
    const widths = `${nav.clientWidth} ${nav.scrollWidth}`;
    if (widths === last) return;
    last = widths;
    const row = nav.getBoundingClientRect();
    const tab = activeTab.getBoundingClientRect();
    if (tab.left < row.left) nav.scrollLeft -= row.left - tab.left;
    else if (tab.right > row.right) nav.scrollLeft += tab.right - row.right;
  });
  // The tabs get wider when their font arrives.
  for (const el of [group, ...group.querySelectorAll(':scope > wa-tab')]) observer.observe(el);
}

/**
 * Attach to #tabs and window. Called once by app.js after the host modules are imported.
 * @param {any} [doc] @param {any} [view] the window; tests pass fakes
 */
export function initTabs(doc = document, view = doc.defaultView ?? globalThis) {
  if (state) return;
  docRef = doc;
  win = view;
  tabsEl = doc.getElementById('tabs');
  staticTitle = doc.title;
  // A foreign or empty hash is left exactly as it is: it names no state.
  state = parseHash(win.location.hash) ?? { tab: 'session', sub: null };
  lastSub.session = state.tab === 'session' ? state.sub : null;
  // Session Musician is the first tab, so it needs nothing. Before the group's first update the attribute
  // selects without events, after it with events; no consumer depends on which.
  if (state.tab !== 'session') tabsEl?.setAttribute('active', state.tab);
  tabsEl?.addEventListener('wa-tab-show', onTabShow);
  win.addEventListener('hashchange', onHashChange);
  writeTitle();
  for (const fn of [...subscribers]) fn(state, null, 'init');
}
