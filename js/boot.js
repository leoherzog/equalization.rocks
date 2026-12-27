// Start of Session Musician (ARCHITECTURE.md §2.4, §11.3). The host's app.js imports this module the first time the
// Session Musician tab is the route; nothing of Session loads before that.
// js/gate.js checks the browser, then js/lock.js takes the one-tab lock. A failed check shows the gate inside the
// Session Musician panel only; the other tabs keep working. When everything passes, Session's markup is cloned from
// its template into the panel and ./app.js is imported, so nothing else loads in a rejected browser. Optional APIs
// (WebGPU, MIDI, HID, USB, Bluetooth) degrade in the app.

import { checkBrowser, componentsReady, refusal } from './gate.js';
import { heldByOldPage, onLockLost, takeLock } from './lock.js';

/** sessionStorage key: the reload that "Use it here" makes takes the lock over. */
const TAKE_OVER_KEY = 'session.take-over';
/** How long the theme's stylesheets may keep the app waiting. */
const THEME_WAIT_MS = 2000;
/** When the starting line says that the connection is slow. */
const SLOW_AFTER_MS = 4000;

/** What the gate's buttons do. js/app.js starts once per page, so both begin with a new page. */
const ACTIONS = {
  'take-over': () => {
    sessionStorage.setItem(TAKE_OVER_KEY, '1');
    location.reload();
  },
  reload: () => location.reload(),
};

const $ = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));

/**
 * Show the gate in the Session Musician panel instead of the app. The header, the other tabs and the title
 * are the host's and stay as they are. An app that is already there stays behind the gate, hidden.
 * @param {import('./gate.js').Refusal} refused
 */
function showGate({ reason, missing, title, text, links }) {
  if ($('app')) $('app').hidden = true;
  $('session-loading')?.remove();
  if (!$('gate')) {
    const tpl = /** @type {HTMLTemplateElement} */ ($('tpl-session-gate'));
    $('session-root').prepend(tpl.content.cloneNode(true));
    for (const btn of $('gate').querySelectorAll('wa-button[data-action]')) {
      btn.addEventListener('click', ACTIONS[/** @type {HTMLElement} */ (btn).dataset.action]);
    }
  }
  $('gate-title').textContent = title;
  $('gate-reason').textContent = text;
  // Splitting a song in the Mixer needs a secure origin too, and without AudioWorklet neither tab is sure to work, so
  // nothing is promised there.
  $('gate-other-tabs').hidden = reason === 'insecure' || missing.includes('AudioWorklet');
  $('gate-missing').replaceChildren(...missing.map((name) => Object.assign(document.createElement('li'), { textContent: name })));
  /** @type {HTMLElement} */ ($('gate-missing').closest('wa-details')).hidden = missing.length === 0;
  // The rows are class-less wrappers: `hidden` does not hide an element that has a layout class.
  $('gate-get-browser-row').hidden = !links;
  const action = { locked: 'take-over', moved: 'take-over', old: 'reload', failed: 'reload' }[/** @type {string} */ (reason)];
  for (const btn of $('gate').querySelectorAll('wa-button[data-action]')) {
    /** @type {HTMLElement} */ (btn.parentElement).hidden = /** @type {HTMLElement} */ (btn).dataset.action !== action;
  }
}

/**
 * Start fetching ./app.js and every feature module while the components load. app.js imports the features only
 * once its own imports have run, so without this they are requested last.
 */
async function preloadModules() {
  const { FEATURES } = await import('./features.js');
  document.head.append(...['./app.js', ...FEATURES].map((path) => Object.assign(document.createElement('link'), {
    rel: 'modulepreload', href: new URL(path, import.meta.url).href,
  })));
}

/**
 * Clone Session's markup into the page; resolves when its components are defined (see componentsReady).
 * The app goes into the panel, still hidden; the dialogs go to the body-level overlay container, because a dialog
 * inside an inactive tab panel cannot show.
 */
async function mountSession() {
  const startedAt = performance.now();
  const tpl = /** @type {HTMLTemplateElement} */ ($('tpl-session'));
  const frag = /** @type {DocumentFragment} */ (tpl.content.cloneNode(true));
  const app = /** @type {HTMLElement} */ (frag.getElementById('app'));
  const dialogs = /** @type {HTMLElement} */ (frag.getElementById('session-dialogs'));
  $('session-overlays').append(dialogs);
  // The starting line stays below #app until js/app.js has mounted the views.
  $('session-root').prepend(app);
  // The kit script sets this global on its first line. Without it no component and no theme will come.
  if (!(/** @type {any} */ (window).WebAwesomeKitConfig)) return;
  // The tags to wait for: those in the live clone, plus those that occur only in row templates or are made by JS.
  const tags = new Set();
  for (const root of [app, dialogs]) {
    for (const el of root.querySelectorAll('*')) if (el.localName.startsWith('wa-')) tags.add(el.localName);
    for (const name of (root.dataset.waPreload ?? '').split(/\s+/)) if (name) tags.add(name);
  }
  const slow = setTimeout(() => {
    const line = $('session-loading');
    if (line) line.textContent = 'Slow connection. Still loading the interface…';
  }, SLOW_AFTER_MS);
  // The kit adds its theme stylesheets from script; canvases read colour tokens when they mount, so wait for them too.
  const { whenThemeReady } = await import('./ui/token-color.js');
  await Promise.all([
    componentsReady([...tags]),
    Promise.race([whenThemeReady(), new Promise((r) => setTimeout(r, THEME_WAIT_MS))]),
  ]);
  clearTimeout(slow);
  // How long the components took: two seconds after the others means that a tag never became defined.
  performance.measure('session-mount', { start: startedAt, end: performance.now() });
}

async function boot() {
  const check = await checkBrowser();
  if (!check.ok) {
    showGate(check);
    return;
  }
  const steal = sessionStorage.getItem(TAKE_OVER_KEY) !== null;
  sessionStorage.removeItem(TAKE_OVER_KEY);
  if (!(await takeLock({ steal }))) {
    showGate(refusal(await heldByOldPage() ? 'old' : 'locked'));
    return;
  }
  let moved = false;
  onLockLost(() => {
    moved = true;
    showGate(refusal('moved'));
  });
  try {
    await Promise.all([preloadModules(), mountSession()]);
    if (moved) return;
    $('app').hidden = false;
    await import('./app.js');
  } catch (err) {
    console.error('Session Musician: js/app.js failed to load', err);
    showGate(refusal('failed'));
  }
}

boot();
