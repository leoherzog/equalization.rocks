// One screen wake lock for the whole page (native Screen Wake Lock API, ARCHITECTURE.md §15.6). The browser drops it when
// the page is hidden, so it is asked for again on return. Pure at import time.

import { note } from './flight-log.js';

const holds = new Set();
/** @type {WakeLockSentinel|null} */
let sentinel = null;
let asking = false;

const GESTURES = ['pointerup', 'keydown'];

/** Ask for the lock or give it up, so that it is there exactly while somebody holds it and the page is visible. */
async function sync() {
  const wanted = () => holds.size > 0 && document.visibilityState === 'visible';
  if (!wanted()) {
    const old = sentinel;
    sentinel = null;
    old?.release().catch(() => {});
    return;
  }
  if (sentinel || asking) return;
  asking = true;
  try {
    const lock = await navigator.wakeLock.request('screen');
    sentinel = lock;
    lock.addEventListener('release', () => {
      if (sentinel !== lock) return;
      sentinel = null; // dropped by the system
      sync();
    });
  } catch (e) {
    // WebKit wants a fresh tap for the first lock, and a file picker uses it up: ask again at the next one.
    note('wake-lock', /** @type {Error} */ (e).name);
    for (const type of GESTURES) globalThis.addEventListener(type, retry, true);
  }
  asking = false;
  if (sentinel && !wanted()) sync();
}

function retry() {
  for (const type of GESTURES) globalThis.removeEventListener(type, retry, true);
  sync();
}

/**
 * Keep the screen on until the release. A missing API is ignored.
 * @param {string} reason who asks, for debugging
 * @returns {() => void} release, safe to call twice
 */
export function holdAwake(reason) {
  if (!globalThis.navigator?.wakeLock || !globalThis.document) return () => {};
  const hold = { reason };
  holds.add(hold);
  document.addEventListener('visibilitychange', sync);
  sync();
  return () => {
    if (holds.delete(hold)) sync();
  };
}
