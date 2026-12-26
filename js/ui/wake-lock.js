// Keeps the screen on while a song plays or an import runs, since nobody touches the device then. On a phone or tablet
// it stays on for some minutes after a stop too: the player reads the chords. No DOM access at import time.

import { getDevice } from '../../shared/device.js';
import { holdAwake } from '../../shared/wake-lock.js';

/**
 * Follow `store.transport` and `store.imports` with a screen wake lock. Called once from app.js.
 * @param {{ store: import('../contracts/types.js').Store }} ctx
 * @param {{ hold?: typeof holdAwake, afterStopMs?: number }} [o] stand-ins for tests
 */
export function installWakeLock({ store }, { hold = holdAwake, afterStopMs = getDevice().limits.awakeAfterStopMs } = {}) {
  /**
   * Hold while the value at `path` wants it, and `afterMs` longer.
   * @param {string} path
   * @param {(value: any) => boolean} isWanted
   * @param {number} afterMs
   */
  function follow(path, isWanted, afterMs) {
    /** @type {(() => void)|null} */
    let release = null;
    /** @type {any} */
    let timer = null;
    // Acts only when the wish changes: the transport is written many times a second.
    store.subscribe(path, (value) => {
      if (isWanted(value)) {
        clearTimeout(timer);
        timer = null;
        release ??= hold(path);
      } else if (release && timer === null) {
        const end = () => {
          release?.();
          release = timer = null;
        };
        if (afterMs) timer = setTimeout(end, afterMs);
        else end();
      }
    });
  }

  follow('transport', ({ state }) => state === 'playing' || state === 'count-in', afterStopMs);
  follow('imports', (jobs) => {
    const states = Object.values(jobs).map((job) => job.status);
    // What is queued behind a paused import waits with it.
    return states.includes('running') || (states.includes('queued') && !states.includes('paused'));
  }, 0);
}
