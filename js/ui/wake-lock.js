// Keeps the screen on while a song plays or an import runs, since nobody touches the device then (native Screen
// Wake Lock API). The browser drops the lock when the page is hidden, so it is requested again on return.
// A refused or missing wake lock is ignored. No DOM access at import time.

/**
 * Follow `store.transport` and `store.imports` with a screen wake lock. Called once from app.js.
 * @param {{ store: import('../contracts/types.js').Store }} ctx
 * @param {{ wakeLock?: WakeLock, doc?: Document }} [o] stand-ins for tests
 */
export function installWakeLock({ store }, { wakeLock = navigator.wakeLock, doc = document } = {}) {
  if (!wakeLock) return;
  let wanted = false;
  /** @type {WakeLockSentinel|null} */
  let lock = null;

  const isWanted = () => {
    if (doc.visibilityState !== 'visible') return false;
    const { state } = store.get('transport');
    return state === 'playing' || state === 'count-in'
      || Object.values(store.get('imports')).some((/** @type {any} */ job) => job.status === 'queued' || job.status === 'running');
  };
  const release = (/** @type {WakeLockSentinel|null} */ l) => { l?.release().catch(() => {}); };

  // Acts only when the wish changes: the transport is written many times a second, and a refused request is not repeated.
  async function sync() {
    if (isWanted() === wanted) return;
    wanted = !wanted;
    if (!wanted) {
      release(lock);
      lock = null;
      return;
    }
    const l = await wakeLock.request('screen').catch(() => null);
    // The wish may have ended, or been met by a later request, while this one was pending.
    if (wanted && !lock) lock = l;
    else release(l);
  }

  store.subscribe('transport', sync);
  store.subscribe('imports', sync);
  doc.addEventListener('visibilitychange', sync);
}
