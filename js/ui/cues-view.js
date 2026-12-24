// The Cues card on the Play view (ARCHITECTURE.md §2.13, §9.1, §11.2).
//
// - Shows `#cues` while a song is open (like the Transport and Mixer cards).
// - `#cue-status` shows `store.cues.status` ("Next: Chorus 2, lands at bar 13"), written by the cue router
//   as soon as a cue is queued. The router announces through `#announcer`, so this `<output>` is set to
//   `aria-live="off"` to avoid a second announcement of the same change.
// - The Vamp button is the one toggle: its pressed state follows `store.cues.vamping` through `setPressed`, which
//   puts the look on the wa-button host and `aria-pressed` on the button inside its shadow root.
// - The buttons' events belong to the on-screen footswitch source (js/input/sources/screen.js).
// - `#improvise` (the switch inside the card) is the improviser's. While nothing cue-related is shown and the improviser is
//   on, `#cue-status` shows its `store.improv.lastDecision` ("Band: repeating the solo section", §9.4).
// No DOM access at import time.

import { applyInnerAria, setPressed } from './wa.js';

/** @typedef {import('../contracts/types.js').AppContext} AppContext */

/**
 * Bind the Cues card.
 * @param {AppContext} ctx
 */
export function mount(ctx) {
  const card = document.getElementById('cues');
  if (!card) return;
  const status = document.getElementById('cue-status');
  status?.setAttribute('aria-live', 'off');
  const vamp = card.querySelector('wa-button[data-cue="vamp"]');
  const { store } = ctx;
  // The key hints are declared as data-aria-keyshortcuts on the hosts; this copies them to the inner buttons.
  applyInnerAria(card);
  /** @type {boolean|null} */
  let pressed = null;

  const render = () => {
    const cues = store.get('cues') ?? {};
    const improv = store.get('improv');
    const vamping = cues.vamping === true;
    // Only on a change: setPressed rewrites two host attributes, which re-renders the button.
    if (vamp && vamping !== pressed) {
      pressed = vamping;
      void setPressed(vamp, vamping);
    }
    let text = typeof cues.status === 'string' ? cues.status : '';
    if (!text && improv?.enabled && typeof improv.lastDecision === 'string') text = improv.lastDecision;
    if (status && status.textContent !== text) status.textContent = text;
  };
  const show = (/** @type {any} */ song) => { card.hidden = !song; };

  store.subscribe('cues', render);
  store.subscribe('improv', render);
  store.subscribe('song', show);
  render();
  show(store.get('song'));
}
