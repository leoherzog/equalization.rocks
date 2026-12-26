// The guided setup in the Follow card of phones and tablets (ARCHITECTURE.md §8.6): what Follow mode needs to know before
// it starts there, one thing at a time, with the band paused and the microphone open. Headphones, two seconds of
// silence, the round trip through the air on input 1. Or the browser's estimate at any point. The measuring itself is
// `ctx.services.calibration`'s.
//
// Pure at import time.

import { LoopbackError } from '../audio/calibrate.js';
import { inputErrorText } from '../audio/input-service.js';

/** @typedef {'headphones'|'listen'|'measure'} SetupStep */
/**
 * `store.follow.setup`: null while the setup is closed.
 * @typedef {{ step: SetupStep, text: string, error: string|null, busy: boolean }} SetupState
 */
/** What the user can choose: to do what the step asks, or another way on. @typedef {SetupStep|'speaker'|'estimate'} SetupAction */

/** @type {Readonly<Record<SetupStep|'measure-speaker', string>>} */
export const SETUP_TEXT = Object.freeze({
  headphones: 'Use headphones. With the speaker the device hears the band and loses you.',
  listen: 'Press Listen, then stay quiet for 2 seconds.',
  measure: 'Hold one earpiece to the microphone, then press Measure.',
  'measure-speaker': 'Turn the volume up, then press Measure.',
});

/** The button that does what the step asks. @type {Readonly<Record<SetupStep, string>>} */
export const SETUP_BUTTON = Object.freeze({ headphones: 'I use headphones', listen: 'Listen', measure: 'Measure' });

/** @param {unknown} e */
function errorText(e) {
  if (e instanceof LoopbackError) return 'The sound did not come back clearly. Hold it closer to the microphone, turn the volume up, then measure again.';
  return e instanceof Error ? e.message : String(e);
}

/**
 * @param {import('../contracts/types.js').AppContext} ctx
 * @param {{ changed: () => void, done: () => Promise<unknown> }} o `changed`: the state is another one; `done`: a
 *   calibration is there, start Follow mode
 */
export function createFollowSetup(ctx, { changed, done }) {
  const { settings, store } = ctx;
  const services = /** @type {any} */ (ctx.services);
  /** @type {SetupState|null} */
  let state = null;
  /** Keeps the microphone open: iOS asks again for one that was closed for a while. @type {{ close(): void }|null} */
  let chain = null;

  /** @param {SetupStep} step @param {{ text?: string, error?: string|null, busy?: boolean }} [o] */
  function show(step, { text, error = null, busy = false } = {}) {
    const key = step === 'measure' && !settings.get('headphones') ? 'measure-speaker' : step;
    state = { step, text: text ?? SETUP_TEXT[key], error, busy };
    ctx.announce(error ?? state.text);
    changed();
  }

  const setup = {
    get state() { return state; },

    /** Lead the user from the first step on. @param {{ close(): void }} mic an open input chain, closed by close() */
    open(mic) {
      chain?.close();
      chain = mic;
      services.session?.pause?.();
      show(settings.get('headphones') ? 'listen' : 'headphones');
    },

    /** End the setup and what it measures now. */
    close() {
      if (!state) return;
      state = null;
      if (services.calibration.busy) services.calibration.cancel();
      chain?.close();
      chain = null;
      changed();
    },

    /** Do what the user chose. @param {SetupAction} action */
    async act(action) {
      if (!state || state.busy) return;
      const { step } = state;
      const mic = chain;
      const busy = (/** @type {string} */ text) => show(step, { text, busy: true });
      const { calibration, input } = services;
      try {
        if (action === 'headphones' || action === 'speaker') {
          settings.set('headphones', action === 'headphones');
          show('listen');
          return;
        }
        busy('Starting…');
        if (['muted', 'ended'].includes(store.get('input')?.silent)) { // after a call
          await input.reopen().catch((/** @type {unknown} */ e) => { throw new Error(inputErrorText(e)); });
          if (chain !== mic) return;
        }
        if (action === 'listen') {
          busy('Listening to the room…');
          await calibration.measureRoom();
          if (chain === mic) show('measure');
          return;
        }
        if (action === 'estimate') await calibration.useEstimate();
        else {
          busy('Measuring with short sounds: hold still…');
          await calibration.measure({ method: 'acoustic' });
        }
        if (chain !== mic) return;
        await done();
        if (chain === mic) setup.close();
      } catch (e) {
        if (chain === mic) show(step, { error: errorText(e) });
      }
    },
  };
  return setup;
}
