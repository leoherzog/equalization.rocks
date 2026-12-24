// Browser gate of Session Musician (ARCHITECTURE.md §11.3). The host's app.js imports this module the
// first time the Session Musician tab is the route; nothing of Session loads before that.
// Checks run in this order and the first failure decides what the gate says:
//   1. insecure context  2. brand  3. cross-origin isolation  4. blocking features  5. one-tab Web Lock
// A failed check shows the gate inside the Session Musician panel only; the other tabs keep working. When
// everything passes, Session's markup is cloned from its template into the panel and ./app.js is imported, so
// nothing else loads in a rejected browser. Optional APIs (WebGPU, MIDI, HID, USB, Bluetooth) degrade in the app.

const DEV_URL = 'http://localhost:8642/';
const LOCK_NAME = 'session-app';
/** How long a page waits for the lock to be released (a reload of the same tab) before giving up. */
const LOCK_GRACE_MS = 1500;

const TEXT = Object.freeze({
  insecureTitle: 'Open Session Musician from its dev server',
  insecureReason: `Session Musician needs a secure origin. Open ${DEV_URL} on this computer.`,
  brandTitle: 'Session Musician runs in Google Chrome or Microsoft Edge',
  brandReason: 'Session Musician is built and tested for Chrome and Edge only. Open this page in one of them to continue. '
    + 'Browsers on iPhone and iPad cannot run it, Chrome and Edge included.',
  isolationTitle: 'The server is misconfigured',
  isolationReason: 'Session Musician needs cross-origin isolation. Start it with the project’s dev server (tools/serve.py).',
  // The same two gates on the published site, where the dev server means nothing to a visitor.
  insecureTitlePublic: 'Session Musician needs a secure connection',
  insecureReasonPublic: 'Open this page over https:// to continue.',
  isolationReasonPublic: 'Session Musician needs cross-origin isolation, but this server does not send the COOP and COEP headers '
    + 'that turn it on.',
  oldTitle: 'Please update your browser',
  oldReason: 'This version of Chrome or Edge is too old for Session Musician.',
  lockTitle: 'Session Musician is already open',
  lockReason: 'Session Musician is already open in another tab. Close it there, then reload.',
  failedTitle: 'Session Musician failed to start',
  failedReason: 'Session Musician could not load. Reload the page; if this keeps happening, check the console.',
});

/**
 * Show the gate in the Session Musician panel instead of the app. The header, the other tabs and the title
 * are the host's and stay as they are.
 * @param {{ title: string, reason: string, missing?: string[], getBrowser?: boolean, otherTabs?: boolean }} opts
 *   `otherTabs`: say that Signal Chain and the Mixer work here
 */
function showGate({ title, reason, missing = [], getBrowser = false, otherTabs = true }) {
  const $ = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));
  if (!$('gate')) {
    const tpl = /** @type {HTMLTemplateElement} */ ($('tpl-session-gate'));
    $('session-root').replaceChildren(tpl.content.cloneNode(true));
  }
  $('gate-title').textContent = title;
  $('gate-reason').textContent = reason;
  $('gate-other-tabs').hidden = !otherTabs;
  $('gate-missing').replaceChildren(...missing.map((name) => Object.assign(document.createElement('li'), { textContent: name })));
  const details = /** @type {HTMLElement|null} */ ($('gate-missing').closest('wa-details'));
  if (details) details.hidden = missing.length === 0;
  // The row is a class-less wrapper: `hidden` does not hide an element that has a layout class.
  $('gate-get-browser-row').hidden = !getBrowser;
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
 * Clone Session's markup into the page; resolves when its components are defined or after 2 s.
 * The app goes into the panel; the dialogs go to the body-level overlay container, because a dialog inside
 * an inactive tab panel cannot show.
 */
async function mountSession() {
  const startedAt = performance.now();
  const tpl = /** @type {HTMLTemplateElement} */ (document.getElementById('tpl-session'));
  const frag = /** @type {DocumentFragment} */ (tpl.content.cloneNode(true));
  const app = /** @type {HTMLElement} */ (frag.getElementById('app'));
  const dialogs = /** @type {HTMLElement} */ (frag.getElementById('session-dialogs'));
  /** @type {HTMLElement} */ (document.getElementById('session-overlays')).append(dialogs);
  // #app is still hidden. The starting line stays below it until js/app.js has mounted the views.
  /** @type {HTMLElement} */ (document.getElementById('session-root')).prepend(app);
  // The tags to wait for: those in the live clone, plus those that occur only in row templates or are made by JS.
  const pending = new Set();
  for (const root of [app, dialogs]) {
    for (const el of root.querySelectorAll(':not(:defined)')) if (el.localName.startsWith('wa-')) pending.add(el.localName);
    for (const name of (root.dataset.waPreload ?? '').split(/\s+/)) if (name) pending.add(name);
  }
  // The kit adds its theme stylesheets from script; canvases read colour tokens when they mount, so wait for them too.
  const { whenThemeReady } = await import('./ui/token-color.js');
  await Promise.race([
    Promise.all([whenThemeReady(), ...[...pending].map((t) => customElements.whenDefined(t))]),
    new Promise((r) => setTimeout(r, 2000)),
  ]);
  app.hidden = false;
  // How long the components took: near two seconds means a tag never became defined (seen in the timeline).
  performance.measure('session-mount', { start: startedAt, end: performance.now() });
}

/** @returns {string[]} browser brands (Chromium-only API; empty elsewhere) */
function brands() {
  return navigator.userAgentData?.brands?.map((b) => b.brand) ?? [];
}

/** Whether the page comes from this computer. */
function isLocal() {
  return ['localhost', '127.0.0.1'].includes(location.hostname);
}

/**
 * Whether the page looks like the dev server (this computer, or a LAN address with the server's explicit port)
 * rather than the published site on the default port, so the gate can name tools/serve.py.
 */
function isDevServer() {
  return isLocal() || location.port !== '';
}

/** Brand check (§11.3): Chrome or Edge, or Chromium under automation on localhost (Playwright's CfT). */
function brandOk() {
  const b = brands();
  if (b.includes('Google Chrome') || b.includes('Microsoft Edge')) return true;
  return b.includes('Chromium') && navigator.webdriver === true && isLocal();
}

/** Informational list for the brand gate: what this browser lacks of what Session uses. */
function optionalMissing() {
  const features = [
    ['Cross-origin isolation (server COOP/COEP headers)', globalThis.crossOriginIsolated === true],
    ['WebGPU (fast stem separation)', 'gpu' in navigator],
    ['Web MIDI', 'requestMIDIAccess' in navigator],
    ['Web Bluetooth', 'bluetooth' in navigator],
    ['WebHID', 'hid' in navigator],
    ['WebUSB', 'usb' in navigator],
    ['Origin private file system (stem cache)', typeof navigator.storage?.getDirectory === 'function'],
  ];
  return features.filter(([, ok]) => !ok).map(([name]) => /** @type {string} */ (name));
}

/** The blocking feature list (§11.3); returns the names of the missing ones. */
function blockingMissing() {
  const features = [
    ['SharedArrayBuffer', typeof SharedArrayBuffer === 'function'],
    ['AudioWorklet', typeof AudioWorkletNode === 'function'],
    ['Origin private file system', typeof navigator.storage?.getDirectory === 'function'],
    // Invoker commands arrived in 135; the test stands for that version floor.
    ['Chrome or Edge 135 or later', 'commandForElement' in HTMLButtonElement.prototype],
    ['Web Locks', typeof navigator.locks?.request === 'function'],
  ];
  return features.filter(([, ok]) => !ok).map(([name]) => /** @type {string} */ (name));
}

/**
 * Take the one-tab lock and hold it for the page's lifetime. A tab being reloaded may still hold it for
 * a moment, so an unavailable lock is waited for briefly before the page gives up.
 * @returns {Promise<boolean>} true when this page holds the lock
 */
function acquireLock() {
  return new Promise((resolve) => {
    // The signal ends only a pending request; a granted lock is not affected by it.
    navigator.locks.request(LOCK_NAME, { signal: AbortSignal.timeout(LOCK_GRACE_MS) }, () => {
      resolve(true);
      return new Promise(() => {}); // never settles: the lock is released when the page goes away
    }).catch(() => resolve(false));
  });
}

async function boot() {
  if (!globalThis.isSecureContext) {
    // Splitting a song in the Mixer needs a secure origin too, so nothing is promised for the other tabs.
    showGate(isDevServer()
      ? { title: TEXT.insecureTitle, reason: TEXT.insecureReason, otherTabs: false }
      : { title: TEXT.insecureTitlePublic, reason: TEXT.insecureReasonPublic, otherTabs: false });
    return;
  }
  if (!brandOk()) {
    showGate({ title: TEXT.brandTitle, reason: TEXT.brandReason, missing: optionalMissing(), getBrowser: true });
    return;
  }
  if (!globalThis.crossOriginIsolated) {
    showGate({ title: TEXT.isolationTitle, reason: isDevServer() ? TEXT.isolationReason : TEXT.isolationReasonPublic });
    return;
  }
  const missing = blockingMissing();
  if (missing.length) {
    showGate({ title: TEXT.oldTitle, reason: TEXT.oldReason, missing, getBrowser: true });
    return;
  }
  if (!(await acquireLock())) {
    showGate({ title: TEXT.lockTitle, reason: TEXT.lockReason });
    return;
  }
  try {
    await Promise.all([preloadModules(), mountSession()]);
    await import('./app.js');
  } catch (err) {
    console.error('Session Musician: js/app.js failed to load', err);
    showGate({ title: TEXT.failedTitle, reason: TEXT.failedReason });
  }
}

boot();
