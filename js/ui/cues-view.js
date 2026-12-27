// The Cues card on the Play view (ARCHITECTURE.md §2.13, §9.1, §11.2).
//
// - Shows `#cues` while a song is open (like the Transport and Mixer cards).
// - `#cue-status` shows `store.cues.status` ("Next: Chorus 2, lands at bar 13"), written by the cue router
//   as soon as a cue is queued. While nothing cue-related is shown and the improviser is on, it shows its
//   `store.improv.lastDecision` ("Band: repeating the solo section", §9.4), and else on a touch screen the place in the
//   song ("Verse 2, bar 5 of 8"): there the card stays in the window when the readout has scrolled away. For the same
//   reason a touch screen shows here first that the system stopped the sound (`store.audioLife`).
//   The router announces through `#announcer`, so this `<output>` is set to
//   `aria-live="off"` to avoid a second announcement of the same change.
// - The Vamp button is the one toggle: its pressed state follows `store.cues.vamping` through `setPressed`, which
//   puts the look on the wa-button host and `aria-pressed` on the button inside its shadow root.
// - The buttons' events belong to the on-screen footswitch source (js/input/sources/screen.js).
// - `#cue-play` belongs to the Play view (js/ui/play-view.js).
// No DOM access at import time.

import { isCoarse, onCoarseChange } from '../../shared/device.js';
import { AUDIO_TEXT } from '../play/session.js';
import { applyInnerAria, setPressed } from './wa.js';

/** @typedef {import('../contracts/types.js').AppContext} AppContext */

/**
 * The place in the song: "Verse 2, bar 5 of 8" counts within the section; '' before a song has a grid.
 * @param {import('../contracts/grid.js').Grid|null|undefined} grid
 * @param {{ bar: number, section: number }} at `store.transport`
 * @param {boolean} [noBars] the bars are made up (`session.noBars`), so only the part is named
 */
export function placeText(grid, { bar, section }, noBars = false) {
  if (!grid) return '';
  const sec = section >= 0 && section < grid.nSections ? grid.section(section) : { name: '', startBar: 0, endBar: grid.nBars };
  if (noBars) return sec.name;
  const barText = bar < 0 ? 'pickup' : `bar ${bar - sec.startBar + 1} of ${sec.endBar - sec.startBar}`;
  const text = sec.name ? `${sec.name}, ${barText}` : barText;
  return text[0].toUpperCase() + text.slice(1);
}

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
    let text = isCoarse() ? AUDIO_TEXT[store.get('audioLife').state] : '';
    if (!text && typeof cues.status === 'string') text = cues.status;
    if (!text && improv?.enabled && typeof improv.lastDecision === 'string') text = improv.lastDecision;
    if (!text && isCoarse()) {
      const { session } = /** @type {any} */ (ctx.services);
      text = placeText(session?.grid, store.get('transport'), session?.noBars);
    }
    if (status && status.textContent !== text) status.textContent = text;
  };
  const show = (/** @type {any} */ song) => { card.hidden = !song; };

  store.subscribe('cues', render);
  store.subscribe('improv', render);
  store.subscribe('transport', render);
  store.subscribe('audioLife', render);
  onCoarseChange(render);
  store.subscribe('song', show);
  render();
  show(store.get('song'));
}
