// The Cues card on the Play view (ARCHITECTURE.md §2.13, §9.1, §11.2, [UI §3f]).
//
// - Shows `#cues` while a song is open (like the Transport and Mixer cards).
// - `#cue-status` shows `store.cues.status` ("Next: Chorus 2, lands at bar 13"), written by the cue router
//   as soon as a cue is queued. The router announces through `#announcer`, so this `<output>` is set to
//   `aria-live="off"` to avoid a second announcement of the same change.
// - The Vamp button is the one toggle: its pressed state follows `store.cues.vamping` through `setPressed`, which
//   puts the look on the wa-button host and `aria-pressed` on the button inside its shadow root.
// - The buttons' events belong to N1's on-screen source (`wa-button[data-cue]`, §2.12) when
//   `ctx.services.footswitch` exists. Without it this view emits `EV.CUE` taps itself: `pointerdown` (primary
//   button) is the press, and a `click` counts only when `event.detail === 0` (keyboard or assistive
//   technology), so one mouse click is one cue; key auto-repeat is ignored. Events from inside a wa-button are
//   retargeted to the host, so the delegated lookup names the host tag.
// - `#improvise` (the switch inside the card) is N3's. While nothing cue-related is shown and the improviser is
//   on, `#cue-status` shows N3's `store.improv.lastDecision` ("Band: repeating the solo section", §9.4).
// No DOM access at import time.

import { EV, NAV_CUES, emit } from '../contracts/events.js';
import { applyInnerAria, setPressed } from './wa.js';

/** @typedef {import('../contracts/types.js').AppContext} AppContext */

/**
 * Emit `EV.CUE` taps from the card's buttons (only used when the footswitch service is missing).
 * @param {AppContext} ctx
 * @param {HTMLElement} card
 * @returns {() => void} detach
 */
export function attachFallbackButtons(ctx, card) {
  /** @param {EventTarget|null} target @returns {any} a wa-button host, or null */
  const buttonOf = (target) => {
    const el = /** @type {any} */ (target);
    const btn = el && typeof el.closest === 'function' ? el.closest('wa-button[data-cue]') : null;
    if (!btn || btn.disabled || !card.contains(btn) || !NAV_CUES.includes(btn.dataset.cue)) return null;
    return btn;
  };
  /** @param {any} btn @param {number} time */
  const tap = (btn, time) => emit(ctx.bus, EV.CUE, { cue: btn.dataset.cue, phase: 'tap', time, source: 'screen', deviceKey: 'screen' });
  let repeating = false;
  const onPointerDown = (/** @type {PointerEvent} */ e) => {
    if (e.button !== 0 || e.isPrimary === false) return;
    const btn = buttonOf(e.target);
    if (btn) tap(btn, e.timeStamp);
  };
  const onClick = (/** @type {MouseEvent} */ e) => {
    if (e.detail !== 0 || repeating) return;
    const btn = buttonOf(e.target);
    if (btn) tap(btn, e.timeStamp);
  };
  const onKeyDown = (/** @type {KeyboardEvent} */ e) => {
    if (!e.repeat || !buttonOf(e.target)) return;
    repeating = true;
    e.preventDefault();
  };
  const onKeyUp = () => { repeating = false; };
  card.addEventListener('pointerdown', onPointerDown);
  card.addEventListener('click', onClick);
  card.addEventListener('keydown', onKeyDown);
  card.addEventListener('keyup', onKeyUp);
  return () => {
    card.removeEventListener('pointerdown', onPointerDown);
    card.removeEventListener('click', onClick);
    card.removeEventListener('keydown', onKeyDown);
    card.removeEventListener('keyup', onKeyUp);
  };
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
    let text = typeof cues.status === 'string' ? cues.status : '';
    if (!text && improv?.enabled && typeof improv.lastDecision === 'string') text = improv.lastDecision;
    if (status && status.textContent !== text) status.textContent = text;
  };
  const show = (/** @type {any} */ song) => { card.hidden = !song; };

  store.subscribe('cues', render);
  store.subscribe('improv', render);
  store.subscribe('song', show);
  if (!/** @type {any} */ (ctx.services).footswitch) attachFallbackButtons(ctx, card);
  render();
  show(store.get('song'));
}
