// What leaving and returning to the Session Musician tab does (DESIGN decision 5, E.3).
// Only one tab of the page should sound at a time, and nothing Session started should keep listening or
// learning while the user works on Signal Chain or the Mixer. Leaving pauses (the position is kept, as the
// host Mixer's own stop on tab hide does), switches Follow off (the microphone is released), cancels a footswitch
// learn, a calibration and a take (one that is still starting too), closes Settings and Confirm, releases held
// cue keys, and suspends the audio context two seconds later so the stretch nodes stop rendering. Returning only
// resumes the context; nothing restarts by itself, and the steps of a leave not yet run are skipped.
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
  /** Counts leaves and returns: a leave whose number is no longer current stops before its next step. */
  let generation = 0;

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
    const gen = ++generation;
    // The steps await one another (Follow's switch-off can wait behind a model load). If the user comes back
    // meanwhile, the rest is skipped, so it cannot close a dialog or cancel a calibration started after returning.
    const steps = /** @type {[string, () => unknown][]} */ ([
      // The take goes first: a take that is still starting is aborted before it can start playback or open
      // the microphone, which it would otherwise do after the pause below.
      ['cancel the take', () => s.takes?.cancel?.()],
      ['pause the song', () => s.session?.pause()],
      ['switch Follow mode off', async () => {
        if (s.follow?.enabled) await s.follow.disable();
      }],
      ['cancel the footswitch learn', () => {
        if (s.footswitch?.cancelLearn()) ctx.announce('Learning cancelled.');
      }],
      ['cancel the calibration', () => s.calibration?.cancel?.()],
      ['close the open dialog', async () => {
        for (const id of CLOSE_ON_LEAVE) {
          const dialog = /** @type {any} */ (document.getElementById(id));
          if (dialog?.open) await closeModal(dialog, '');
        }
      }],
      ['release the held keys', () => s.footswitch?.releaseKeys?.()],
    ]);
    for (const [what, fn] of steps) {
      if (gen !== generation || sessionActive()) return;
      await attempt(what, fn);
    }
    if (gen !== generation || sessionActive()) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (sessionActive()) return;
      // A failed suspend is harmless (the context keeps running, as before), so it is not reported.
      peekSharedContext()?.suspend().catch(() => {});
    }, SUSPEND_AFTER_MS);
  };

  const ret = () => {
    generation += 1;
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
