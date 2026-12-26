// On-screen cue buttons as a footswitch source (ARCHITECTURE.md §2.12, §9.1; [IN §6]).
//
// Every `wa-button[data-cue]` under `root` (event delegation, so buttons rendered later work too) feeds the
// manager as source 'screen', deviceKey 'screen', control `cue:<cue>`; they are pre-bound (taps).
//  - Mouse: `pointerdown` (primary button only) is the press, `pointerup`/`pointercancel` of the same pointer the
//    release (the pointer is captured, so a release outside the button counts).
//  - Finger and pen: a swipe that scrolls the page may begin on a button, so press and release go out together on
//    `pointerup`, and only while the finger is still inside the button; the press keeps the time of the `pointerdown`.
//    `pointercancel` (the page scrolls) drops it. Every finger counts, also while another one rests on the glass
//    or on the same button, so these events are `settled` (not debounced).
//  - Keyboard and assistive-technology activation: `click` ONLY when `event.detail === 0`. A mouse click
//    has detail ≥ 1 and was already handled by the pointer events, so one mouse click is one cue, and
//    Enter or Space on a focused button is one cue.
//  - Key auto-repeat is ignored [IN §6]: Enter activates a focused button on every repeat keydown, so a
//    repeat keydown on a cue button is prevented, and a keyboard click while the key repeats is dropped.
//    (Space activates on keyup, so a held Space is one cue anyway.)
//  - Disabled buttons do nothing.
// Vamp on screen is a tap too (a toggle with aria-pressed, which the Cues view owns, §9.1).

import { CUES } from '../../contracts/events.js';

/** @typedef {{ ingest(ev: object): void, releaseAll(pred: (ev: any) => boolean): void }} ManagerLike */

/** Selector of on-screen cue buttons. */
export const CUE_BUTTON = 'wa-button[data-cue]';

/**
 * The cue button an event belongs to, or null (not a cue button, unknown cue, or disabled).
 * @param {EventTarget|null} target
 * @returns {HTMLButtonElement|null}
 */
export function cueButtonOf(target) {
  const el = /** @type {any} */ (target);
  const btn = el && typeof el.closest === 'function' ? el.closest(CUE_BUTTON) : null;
  if (!btn || btn.disabled || !CUES.includes(btn.dataset?.cue)) return null;
  return btn;
}

/**
 * Attach the on-screen source.
 * @param {ManagerLike} manager
 * @param {ParentNode & EventTarget} [root] where to listen (default: document; the footswitch service passes
 *   Session's #app, so nothing outside Session Musician's tab is watched)
 * @returns {() => void} detach
 */
export function attachScreenButtons(manager, root = globalThis.document) {
  /**
   * The pointers on a button, by pointerId; `btn` only for a finger or a pen, whose press has not gone out yet.
   * @type {Map<number, { control: string, time: number, btn: HTMLElement|null }>}
   */
  const active = new Map();
  /** @param {string} cue */
  const base = (cue) => ({ source: 'screen', deviceKey: 'screen', deviceName: 'On-screen buttons', control: `cue:${cue}` });

  const onPointerDown = (/** @type {PointerEvent} */ e) => {
    if (e.button !== 0) return;
    const btn = cueButtonOf(e.target);
    if (!btn) return;
    const b = base(/** @type {string} */ (btn.dataset.cue));
    const touch = e.pointerType === 'touch' || e.pointerType === 'pen';
    active.set(e.pointerId, { control: b.control, time: e.timeStamp, btn: touch ? btn : null });
    try { btn.setPointerCapture?.(e.pointerId); } catch { /* pointer already gone */ }
    if (!touch) manager.ingest({ ...b, value: 1, pressed: true, time: e.timeStamp });
  };
  const onPointerEnd = (/** @type {PointerEvent} */ e) => {
    const p = active.get(e.pointerId);
    if (!p) return;
    active.delete(e.pointerId);
    const b = base(p.control.slice(4));
    if (p.btn) {
      const { left, right, top, bottom } = p.btn.getBoundingClientRect();
      const inside = e.clientX >= left && e.clientX <= right && e.clientY >= top && e.clientY <= bottom;
      if (e.type === 'pointercancel' || !inside) return;
      manager.ingest({ ...b, value: 1, pressed: true, settled: true, time: p.time });
    }
    manager.ingest({ ...b, value: 0, pressed: false, settled: Boolean(p.btn), time: e.timeStamp });
  };
  /** True from a repeat keydown on a cue button until the next keyup. */
  let repeating = false;
  const onKeyDown = (/** @type {KeyboardEvent} */ e) => {
    if (!e.repeat || !cueButtonOf(e.target)) return;
    repeating = true;
    e.preventDefault();                                  // no activation for an auto-repeat
  };
  const onKeyUp = () => { repeating = false; };
  const onClick = (/** @type {MouseEvent} */ e) => {
    if (e.detail !== 0) return;                          // a pointer click: already handled
    if (repeating) return;                               // a keyboard click from auto-repeat
    const btn = cueButtonOf(e.target);
    if (!btn) return;
    const b = base(/** @type {string} */ (btn.dataset.cue));
    manager.ingest({ ...b, value: 1, pressed: true, time: e.timeStamp });
    manager.ingest({ ...b, value: 0, pressed: false, time: e.timeStamp });
  };

  root.addEventListener('pointerdown', /** @type {EventListener} */ (onPointerDown));
  root.addEventListener('pointerup', /** @type {EventListener} */ (onPointerEnd));
  root.addEventListener('pointercancel', /** @type {EventListener} */ (onPointerEnd));
  root.addEventListener('click', /** @type {EventListener} */ (onClick));
  root.addEventListener('keydown', /** @type {EventListener} */ (onKeyDown));
  root.addEventListener('keyup', onKeyUp);
  return () => {
    root.removeEventListener('pointerdown', /** @type {EventListener} */ (onPointerDown));
    root.removeEventListener('pointerup', /** @type {EventListener} */ (onPointerEnd));
    root.removeEventListener('pointercancel', /** @type {EventListener} */ (onPointerEnd));
    root.removeEventListener('click', /** @type {EventListener} */ (onClick));
    root.removeEventListener('keydown', /** @type {EventListener} */ (onKeyDown));
    root.removeEventListener('keyup', onKeyUp);
    active.clear();
  };
}
