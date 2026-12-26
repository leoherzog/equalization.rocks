// Composition root (ARCHITECTURE.md §2.1, §2.4).
// Builds one AppContext, wires the shell (errors, dialogs, settings, shortcuts, router) and then loads
// every feature module in js/features.js: all `install(ctx)` in order, then all `mount(ctx)` in order.
// boot.js imports this module only after the browser gate has passed.

import { peekSharedContext } from './audio/context.js';
import { testHooksEnabled } from './contracts/constants.js';
import { EV, emit } from './contracts/events.js';
import { WORKER } from './contracts/messages.js';
import { FEATURES } from './features.js';
import { holdsLock, onLockLost } from './lock.js';
import { createStore } from './state/store.js';
import { createSettings } from './state/settings.js';
import { createAnnouncer } from './ui/announcer.js';
import { installErrors } from './ui/errors.js';
import { sessionActive } from './ui/host-tab.js';
import { installLeave } from './ui/leave.js';
import { closeModal } from './ui/modal.js';
import { startRouter } from './ui/router.js';
import { installSettingsView } from './ui/settings-view.js';
import { installShortcutHints, installShortcuts } from './ui/shortcuts.js';
import { installWakeLock } from './ui/wake-lock.js';
import { terminateWorker } from './util/worker-pool.js';

/**
 * @typedef {import('./contracts/types.js').AppContext} AppContext
 * @typedef {'loaded'|'broken'} FeatureStatus
 */

/** Absolute URL prefixes of Session's own code. A bare '/js/' substring is not enough: the kit's and CDN stack
 *  frames contain it too. */
const BASE = new URL('../', import.meta.url).href;
const SESSION_ROOTS = Object.freeze(['js/', 'workers/', 'worklets/', 'vendor/signalsmith-stretch/'].map((d) => BASE + d));

/**
 * Whether an uncaught error belongs to Session Musician (and so becomes an alert in its tab): its file or a stack
 * frame lies under one of Session's roots. Errors of the host page and the kit stay in the console. An error with
 * neither a file nor a stack cannot be placed: it counts only while Session's tab is the selected one.
 * @param {string|undefined|null} filename @param {unknown} stack
 */
function isSessionError(filename, stack) {
  const file = typeof filename === 'string' ? filename : '';
  const text = typeof stack === 'string' ? stack : '';
  if (!file && !text) return sessionActive();
  return SESSION_ROOTS.some((root) => file.startsWith(root) || text.includes(root));
}

/**
 * Neutral starting values for every store path (§2.3), so readers never see `undefined` for a path
 * nothing has written yet. Each path still has exactly one writer.
 * @param {import('./contracts/types.js').SettingsValues} settings
 */
function initialState(settings) {
  return {
    library: [],
    imports: {},
    song: null,
    transport: { state: 'stopped', x: 0, a: 0, bar: 0, beat: 0, section: -1, rate: 1, tempoPct: 100 },
    mix: {},
    loop: { enabled: false, fromSection: null, toSection: null },
    countIn: { enabled: settings.countIn, bars: settings.countInBars },
    input: { granted: false, deviceId: '', label: '', channel: 0, channels: 0 },
    follow: { enabled: false, available: false, reason: null, state: 'IDLE', lostCause: null, conf: 0, bpm: null, kappa: 1, levelDb: -Infinity },
    calibration: null,
    cues: { pending: [], vamping: false },
    improv: { enabled: false, intensity: 0, lastDecision: '' },
    footswitch: { devices: [], learning: null },
    audioLife: { state: 'running' },
  };
}

/**
 * Report a broken feature module: console.error plus a non-fatal EV.ERROR.
 * @param {AppContext} ctx @param {string} path @param {string} phase @param {unknown} err
 */
function reportBroken(ctx, path, phase, err) {
  console.error(`Session: feature ${path} failed (${phase})`, err);
  emit(ctx.bus, EV.ERROR, {
    message: 'Part of Session Musician failed to start.',
    detail: `${path.replace(/^\.\//, 'js/')} (${phase})\n${err instanceof Error ? err.stack || err.message : String(err)}`,
    fatal: false,
  });
}

/**
 * Import one feature module.
 * @param {string} path FEATURES entry
 * @returns {Promise<{status: 'loaded', mod: any} | {status: 'broken', error: unknown}>}
 */
async function loadFeature(path) {
  try {
    return { status: 'loaded', mod: await import(new URL(path, import.meta.url).href) };
  } catch (error) {
    return { status: 'broken', error };
  }
}

/**
 * Let the song store write only while this page holds the lock. A page that was stopped for a while still has the old
 * manifests in memory and would write them over what another page has saved since.
 * @param {any} songs ctx.services.songs
 */
function guardSongs(songs) {
  for (const name of ['create', 'patch', 'delete', 'clearAll']) {
    const write = songs[name].bind(songs);
    songs[name] = async (/** @type {unknown[]} */ ...args) => {
      if (!holdsLock()) throw new DOMException('Another page runs Session Musician now', 'AbortError');
      return write(...args);
    };
  }
}

/**
 * How long the jobs may take to end, once the lock is lost, before their workers go: less than the second that
 * js/lock.js gives this page before the lock is stolen.
 */
const STOP_MS = 700;

/**
 * Another page runs Session Musician now: end everything here that sounds, listens or touches OPFS. The views stay,
 * hidden behind the gate. An import can be resumed from its files.
 * @param {AppContext & { ready: Promise<void> }} ctx
 */
async function stopFeatures(ctx) {
  await ctx.ready;
  const endWorkers = () => { for (const name of Object.values(WORKER)) terminateWorker(name); };
  // Without the lock the other page uses the files already, so no worker may finish what it was writing.
  if (!holdsLock()) endWorkers();
  const s = /** @type {any} */ (ctx.services);
  const steps = [
    () => s.session?.pause(),
    () => s.takes?.cancel(),
    () => s.calibration?.cancel(),
    () => s.follow?.enabled && s.follow.disable(),
    () => s.footswitch?.stop(),
    () => s.importer?.cancelAll(),
    async () => {
      await s.session?.close();
      await s.session?.flush(); // the position is on the disk
      await s.session?.engine?.dispose();
    },
    ...[...document.querySelectorAll('#session-dialogs > wa-dialog')].map((dialog) => () => closeModal(dialog)),
  ];
  const stopped = Promise.all(steps.map(async (fn) => {
    try {
      await fn();
    } catch (err) {
      console.warn('Session: a step of stopping failed', err);
    }
  }));
  await Promise.race([stopped, new Promise((r) => setTimeout(r, STOP_MS))]);
  endWorkers();
  await peekSharedContext()?.close();
}

/**
 * Build the AppContext, wire the shell and load the features.
 * @returns {AppContext & { ready: Promise<void>, features: Record<string, FeatureStatus> }}
 */
function start() {
  const bus = new EventTarget();
  const settings = createSettings();
  const announce = createAnnouncer(document.getElementById('announcer') ?? { textContent: '' });
  /** @type {Record<string, FeatureStatus>} */
  const features = {};
  const ctx = {
    store: createStore(initialState(settings.snapshot())),
    bus,
    services: {},
    settings,
    announce,
    getAudioContext: async () => {
      const ac = await (await import('./audio/context.js')).getSharedContext(ctx.settings.snapshot());
      ctx.services.session?.watch(ac);
      return ac;
    },
    /** status of every FEATURES entry once known: 'loaded' | 'broken' */
    features,
    /** @type {Promise<void>} settles when every feature's install and mount have run */
    ready: /** @type {Promise<void>} */ (Promise.resolve()),
  };

  // Uncaught errors reach the user as non-fatal alerts (the console keeps the original). The guard stops
  // a throwing EV.ERROR listener from feeding itself.
  let reporting = false;
  const toBus = (/** @type {string} */ message, /** @type {unknown} */ detail) => {
    if (reporting) return;
    reporting = true;
    try {
      emit(bus, EV.ERROR, { message, detail, fatal: false });
    } finally {
      reporting = false;
    }
  };
  // Only Session's own errors: the host page and the kit share the window.
  addEventListener('error', (e) => {
    if (/ResizeObserver loop/.test(e.message ?? '')) return;
    if (!isSessionError(e.filename, e.error?.stack)) return;
    toBus(e.message || 'Unexpected error.', e.error ?? undefined);
  });
  addEventListener('unhandledrejection', (e) => {
    const reason = e.reason;
    if (!isSessionError('', reason?.stack)) return;
    toBus(reason instanceof Error ? reason.message : String(reason ?? 'Unexpected error.'),
      reason instanceof Error ? reason : undefined);
  });
  // No Session form ever navigates or submits: its buttons act on click. Only Session's own containers are
  // watched, so a future host form keeps working.
  const cancelSubmit = (/** @type {Event} */ e) => e.preventDefault();
  document.getElementById('app')?.addEventListener('submit', cancelSubmit);
  document.getElementById('session-overlays')?.addEventListener('submit', cancelSubmit);
  // A file dropped outside the import card must not navigate the page away; only while Session's tab shows,
  // so the host's own drop zones and default behaviour are left alone on the other tabs.
  const guardDrop = (/** @type {DragEvent} */ e) => { if (sessionActive()) e.preventDefault(); };
  addEventListener('dragover', guardDrop);
  addEventListener('drop', guardDrop);

  installErrors(ctx);
  installSettingsView(ctx);
  const offShortcuts = installShortcuts(ctx, { active: sessionActive });
  startRouter(ctx);
  installWakeLock(ctx);

  ctx.ready = (async () => {
    const loaded = await Promise.all(FEATURES.map((path) => loadFeature(path)));
    const mods = [];
    FEATURES.forEach((path, i) => {
      const r = loaded[i];
      features[path] = r.status;
      if (r.status === 'broken') reportBroken(ctx, path, 'import', r.error);
      else mods.push({ path, mod: r.mod });
    });
    const installed = [];
    for (const { path, mod } of mods) {
      try {
        await mod.install?.(ctx);
        installed.push({ path, mod });
      } catch (err) {
        features[path] = 'broken';
        reportBroken(ctx, path, 'install', err);
      }
    }
    if (ctx.services.songs) guardSongs(ctx.services.songs);
    for (const { path, mod } of installed) {
      try {
        await mod.mount?.(ctx);
      } catch (err) {
        features[path] = 'broken';
        reportBroken(ctx, path, 'mount', err);
      }
    }
    installShortcutHints(ctx);
    document.getElementById('session-loading')?.remove();
    installLeave(ctx);
  })();
  onLockLost(() => {
    offShortcuts();
    return stopFeatures(ctx);
  });
  // Test hook (§12): automation on localhost only. `ctx.ready` settles once every install and mount has run.
  if (testHooksEnabled()) /** @type {any} */ (globalThis).__session = ctx;
  return ctx;
}

start();
