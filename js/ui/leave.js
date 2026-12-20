// What leaving and returning to the Session Musician tab does (DESIGN decision 5, E.3).
// Only one tab of the page should sound at a time, and nothing Session started should keep listening or
// learning while the user works on Signal Chain or the Mixer. Leaving pauses (the position is kept, as the
// host Mixer's own stop on tab hide does), switches Follow off (the microphone is released), cancels a footswitch
// learn, a calibration and a take, closes Settings and Confirm, releases held cue keys, and suspends the audio
// context two seconds later so the stretch nodes stop rendering. Returning only resumes the context; nothing
// restarts by itself.
// Not touched: imports and analysis (they keep running and announce through the body-level announcer),
// footswitch device connections, the one-tab lock, and the visibilitychange and pagehide handling.
// No DOM access at import time.

import { EV, emit } from '../contracts/events.js';
import { peekSharedContext } from '../audio/context.js';
import { onSessionTab, sessionActive } from './host-tab.js';
import { closeModal } from './modal.js';

/** How long after leaving the audio context is suspended. */
export const SUSPEND_AFTER_MS = 2000;

/** The dialogs that leaving closes; #error-dialog stays, its message still matters on return. */
const CLOSE_ON_LEAVE = Object.freeze(['settings', 'confirm-dialog']);

/**
 * Wire what leaving and returning to the Session Musician tab does. Called once from app.js after the features
 * mount.
 * @param {import('../contracts/types.js').AppContext} ctx
 * @returns {() => void} uninstall
 */
export function installLeave(ctx) {
  /** @type {ReturnType<typeof setTimeout>|null} */
  let timer = null;

  /** Run one step; a throw is reported as a non-fatal error and the next step still runs. */
  const attempt = async (/** @type {string} */ what, /** @type {() => unknown} */ fn) => {
    try {
      await fn();
    } catch (err) {
      emit(ctx.bus, EV.ERROR, {
        message: `Leaving Session Musician: could not ${what}.`,
        detail: err instanceof Error ? err : String(err),
        fatal: false,
      });
    }
  };

  const leave = async () => {
    const s = /** @type {any} */ (ctx.services);
    await attempt('pause the song', () => s.session?.pause());
    await attempt('switch Follow me off', async () => {
      if (s.follow?.enabled) await s.follow.disable();
    });
    await attempt('cancel the footswitch learn', () => {
      if (s.footswitch?.cancelLearn()) ctx.announce('Learning cancelled.');
    });
    await attempt('cancel the calibration', () => s.calibration?.cancel?.());
    await attempt('cancel the take', () => s.takes?.cancel?.());
    await attempt('close the open dialog', async () => {
      for (const id of CLOSE_ON_LEAVE) {
        const dialog = /** @type {any} */ (document.getElementById(id));
        if (dialog?.open) await closeModal(dialog, '');
      }
    });
    await attempt('release the held keys', () => s.footswitch?.releaseKeys?.());
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (sessionActive()) return;
      // A failed suspend is harmless (the context keeps running, as before), so it is not reported.
      peekSharedContext()?.suspend().catch(() => {});
    }, SUSPEND_AFTER_MS);
  };

  const ret = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    // Every audio start resumes explicitly too; this brings back a context that the timer suspended.
    peekSharedContext()?.resume().catch(() => {});
  };

  const off = onSessionTab((active) => {
    if (active) ret();
    else void leave();
  });
  return () => {
    off();
    if (timer) clearTimeout(timer);
    timer = null;
  };
}
