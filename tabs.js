// tabs.js: the selected top-level tab, the URL hash and the document title, for every tab.
// Signal Chain, the Mixer and Session Musician read route() and subscribe with onRoute(); none of them reads
// `tabs.active`, the hash or the title on its own. No DOM and no `location` access at import time, so Node
// tests and Session Musician's modules can import it.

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
 * '#session/play' → {tab:'session', sub:'play', legacy:false}; '#play' → {…, legacy:true}; foreign or empty → null.
 * @param {string} hash
 * @returns {(Route & { legacy: boolean })|null}
 */
export function parseHash(hash) {
  const text = String(hash ?? '');
  if (!text.startsWith('#')) return null;
  const [name, sub, ...rest] = text.slice(1).split('/');
  if (rest.length) return null;
  if (sub === undefined) {
    if (TABS.includes(name)) return { tab: name, sub: null, legacy: false };
    // The old Session site used the bare view names; its links and bookmarks keep working.
    if (SESSION_VIEWS.includes(name)) return { tab: 'session', sub: name, legacy: true };
    return null;
  }
  if (name === 'session' && SESSION_VIEWS.includes(sub)) return { tab: 'session', sub, legacy: false };
  return null;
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

/** A tab picked by the user in #tabs. Events of a nested tab group bubble through here and are not ours. */
function onTabShow(/** @type {any} */ e) {
  if (e.target !== tabsEl || !state) return;
  const tab = e.detail?.name;
  if (tab === state.tab || !TABS.includes(tab)) return;
  const next = { tab, sub: tab === 'session' ? lastSub.session : null };
  win.history.replaceState(win.history.state, '', formatHash(next));
  apply(next, 'user');
}

/** The URL changed: a fragment link, Back or Forward, or a typed address. */
function onHashChange() {
  const hash = win.location.hash;
  const empty = hash === '' || hash === '#';
  // Back to the landing URL is the default route; the URL is left as it is.
  const h = empty ? { tab: 'session', sub: null, legacy: false } : parseHash(hash);
  if (!h) return; // a foreign fragment such as the skip link's #main-content names no state
  if (h.legacy) win.history.replaceState(win.history.state, '', formatHash(h));
  const next = { tab: h.tab, sub: h.sub };
  if (state && same(next, state)) {
    // navigate() with push arrives here with the state already set; only the title may be stale.
    if (empty) docRef.title = staticTitle;
    else writeTitle();
    return;
  }
  apply(next, 'url');
  if (empty) docRef.title = staticTitle;
}

/**
 * Go to a tab (and Session view). Writes the URL with replaceState, or adds an entry when push is true. Cause 'code'.
 * @param {string} tab @param {string|null} [sub] @param {{ push?: boolean }} [opts]
 */
export function navigate(tab, sub = null, { push = false } = {}) {
  if (!TABS.includes(tab)) throw new TypeError(`unknown tab: ${String(tab)}`);
  if (sub !== null && !(tab === 'session' && SESSION_VIEWS.includes(sub))) throw new TypeError(`unknown view: ${String(sub)}`);
  if (!state) throw new Error('navigate() before initTabs()');
  const next = { tab, sub };
  const hash = formatHash(next);
  if (!push) win.history.replaceState(win.history.state, '', hash);
  apply(next, 'code');
  // The hashchange this causes finds the state already equal and does nothing.
  if (push && win.location.hash !== hash) win.location.hash = hash;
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
 * The Session view's label for the title, or null.
 * @param {string|null} label
 */
export function setSubLabel(label) {
  subLabel = label || null;
  writeTitle();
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
  const h = parseHash(win.location.hash);
  state = h ? { tab: h.tab, sub: h.sub } : { tab: 'session', sub: null };
  lastSub.session = state.tab === 'session' ? state.sub : null;
  // A foreign or empty hash is left exactly as it is: it names no state.
  if (h?.legacy) win.history.replaceState(win.history.state, '', formatHash(state));
  // Session Musician is the first tab, so it needs nothing. Before the group's first update the attribute
  // selects without events, after it with events; no consumer depends on which.
  if (state.tab !== 'session') tabsEl?.setAttribute('active', state.tab);
  tabsEl?.addEventListener('wa-tab-show', onTabShow);
  win.addEventListener('hashchange', onHashChange);
  writeTitle();
  for (const fn of [...subscribers]) fn(state, null, 'init');
}
