// Keyboard source: keyboard-emulating pedals (page turners) and the computer keyboard
// (ARCHITECTURE.md §2.12, §11.4; [IN §6]).
//
// Listens on `window` in the CAPTURE phase, so a bound key is claimed (preventDefault) before
// js/ui/shortcuts.js sees it (shortcuts ignores defaultPrevented events). Binds on `e.code` (the
// physical key, independent of layout), falling back to `e.key`.
//
// Rules (decideKey below is the pure version, unit-tested):
//  - Never: IME composition, Ctrl/Meta/Alt chords, lone modifier keys, anything typed into an editable
//    control (text-like inputs, textarea, select, contenteditable), and any key while a dialog is open
//    (native or wa-dialog, as js/ui/shortcuts.js) — not even during learn, except Escape (below).
//  - During learn: Escape cancels the learn wherever focus is (it is not learned and not prevented, so
//    an open dialog still closes); Tab is never learned (no keyboard trap); Enter and Space are not learned when the
//    target is inside the mapping table or a learn control (so they still operate the focused control);
//    every other key is learned (claimed and prevented).
//  - Outside learn: only bound keys are claimed and prevented, and a bound key is left to the focused
//    control when that control uses it natively (Space/Enter on a button, checkbox, radio, summary or
//    link; Home, End, PageUp, PageDown and arrows on a range or slider; Home, End and arrows on a tab; arrows on
//    a radio).
//  - A claimed keydown's keyup is always claimed too (release, preventDefault), wherever focus went.
//    Auto-repeat keydowns of a claimed key are prevented and dropped (keyup is the release).
//  - Unbound keys can still be reported to the raw monitor (`monitor()` true): they are ingested as
//    'raw' only and never prevented.
//  - Window blur and a hidden page release every held key (no stuck vamp).
//  - Session Musician is one tab of the host page: nothing is claimed, learned or monitored unless `active()`
//    says its tab is the selected one (DESIGN E.2). A key claimed before the tab was left still releases.
//  - Every test looks at the element that really has focus (innerTarget: the inner control of a Web Awesome
//    host), and a bound key pressed inside an open popup (the header theme menu, a wa-select) is left to it.

import { dialogOpen as anyDialogOpen, inPopup, innerTarget, pathElements } from '../../ui/key-target.js';

/** @typedef {{ ingest(ev: object): void, releaseAll(pred: (ev: any) => boolean): void,
 *              isBound(source: string, control: string, deviceKey?: string): boolean,
 *              readonly learning: boolean, cancelLearn(reason?: unknown): boolean }} ManagerLike */

/** Lone modifier and lock keys: never a cue. */
export const MODIFIER_CODES = Object.freeze(new Set([
  'ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight',
  'CapsLock', 'NumLock', 'ScrollLock', 'Fn', 'FnLock', 'OSLeft', 'OSRight',
  'Shift', 'Control', 'Alt', 'Meta', 'OS',
]));

const NON_TEXT_INPUTS = new Set(['button', 'checkbox', 'radio', 'range', 'submit', 'reset', 'file', 'color', 'image', 'hidden']);
const ACTIVATE_KEYS = new Set(['Space', 'Enter', 'NumpadEnter']);
const RANGE_KEYS = new Set(['Home', 'End', 'PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
const ARROW_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
const ACTIVATE_ROLES = new Set(['button', 'checkbox', 'switch', 'radio', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'option', 'link']);
const RANGE_ROLES = new Set(['slider', 'spinbutton', 'scrollbar']);

/**
 * True for elements that take typed text (every key belongs to them): text-like inputs, textarea,
 * select and contenteditable. Works on any element-like object (pure).
 * @param {any} el
 */
export function isEditable(el) {
  if (!el || typeof el !== 'object' || el.nodeType !== 1) return false;
  if (el.isContentEditable) return true;
  const tag = String(el.localName ?? '').toLowerCase();
  if (tag === 'textarea' || tag === 'select') return true;
  if (tag === 'input') return !NON_TEXT_INPUTS.has(String(el.type ?? 'text').toLowerCase());
  return false;
}

/**
 * True when the focused element uses `code` itself, so a bound key is left to it (§2.12).
 * @param {any} el the event target
 * @param {string} code KeyboardEvent.code
 */
export function controlUsesKey(el, code) {
  if (!el || typeof el !== 'object' || el.nodeType !== 1) return false;
  const tag = String(el.localName ?? '').toLowerCase();
  const type = tag === 'input' ? String(el.type ?? 'text').toLowerCase() : '';
  const role = String(el.getAttribute?.('role') ?? '').toLowerCase();
  if (ACTIVATE_KEYS.has(code)) {
    if (tag === 'button' || tag === 'summary') return true;
    if (tag === 'a' && el.hasAttribute?.('href')) return true;
    if (tag === 'input' && ['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'color', 'image'].includes(type)) return true;
    if (ACTIVATE_ROLES.has(role)) return true;
  }
  if (RANGE_KEYS.has(code)) {
    if (type === 'range' || RANGE_ROLES.has(role)) return true;
  }
  // A tab list moves to its first or last tab on Home and End (Session's own view tabs, the host's tabs).
  if ((code === 'Home' || code === 'End') && role === 'tab') return true;
  if (ARROW_KEYS.has(code)) {
    if (type === 'radio' || role === 'radio' || role === 'tab' || role === 'option' || role === 'radiogroup' || role === 'tablist' || role === 'listbox') return true;
  }
  return false;
}

/** The control id of a key event: `key:<code>` (falling back to `key:<key>`). @param {{ code?: string, key?: string }} e */
export const keyControl = (e) => `key:${e.code || e.key}`;

/** Open dialogs, native or Web Awesome. */
const OPEN_DIALOG = 'wa-dialog[open], dialog[open]';

/**
 * True while a dialog is open: the target is inside an open dialog, or the document has one open (every
 * dialog of the app is modal). Kept for its callers and tests; the document test is key-target.js's.
 * Pure with element-like and document-like objects.
 * @param {any} target @param {any} [doc]
 */
export function dialogOpen(target, doc) {
  if (target && typeof target.closest === 'function' && target.closest(OPEN_DIALOG)) return true;
  return Boolean(doc) && anyDialogOpen(doc);
}

/**
 * Decide what the keyboard source does with a keydown.
 * @param {{ code?: string, key?: string, isComposing?: boolean, ctrlKey?: boolean, metaKey?: boolean, altKey?: boolean,
 *           target?: any }} e
 * @param {{ learning: boolean, bound: boolean, inLearnControls: boolean, inDialog?: boolean, inPopup?: boolean }} state
 *   `inLearnControls`: the target is inside the mapping table or is a learn control; `inDialog`: a
 *   dialog is open (dialogOpen()); `inPopup`: the key comes from inside an open popup (inPopup()), which uses
 *   every key itself
 * @returns {'ignore'|'cancel-learn'|'learn'|'claim'|'monitor'}
 */
export function decideKey(e, { learning, bound, inLearnControls, inDialog = false, inPopup: popup = false }) {
  if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return 'ignore';
  const code = e.code || e.key || '';
  if (!code || MODIFIER_CODES.has(code)) return 'ignore';
  if (learning && code === 'Escape') return 'cancel-learn';
  if (inDialog || isEditable(e.target)) return 'ignore';
  if (learning) {
    if (code === 'Tab') return 'ignore';
    if (ACTIVATE_KEYS.has(code) && inLearnControls) return 'ignore';
    return 'learn';
  }
  if (!bound) return 'monitor';
  if (popup || controlUsesKey(e.target, code)) return 'ignore';
  return 'claim';
}

/** Selector of the mapping table and its learn controls (Enter/Space there are never learned). Matched on every
 *  element of the composed path, so a learn button that is a wa-button host still counts. */
export const LEARN_CONTROLS = '#mapping, [data-learn], [data-clear]';

/**
 * Attach the keyboard source.
 * @param {ManagerLike} manager
 * @param {{ target?: EventTarget, doc?: Document, monitor?: () => boolean, learnControls?: string,
 *           onCancelLearn?: () => void, active?: () => boolean }} [opts]
 *   `monitor()`: report unbound keys to the raw monitor; `onCancelLearn`: called on Escape during learn
 *   (default: manager.cancelLearn()); `active()`: whether Session Musician's tab is the selected one.
 * @returns {(() => void) & { releaseKeys: () => void }} detach, carrying `releaseKeys()` (release every held key)
 */
export function attachKeyboard(manager, {
  target = globalThis.window, doc = globalThis.document, monitor = () => false, learnControls = LEARN_CONTROLS,
  onCancelLearn, active = () => true,
} = {}) {
  /** codes whose keydown was claimed, so their keyup is claimed too */
  const claimed = new Set();
  const base = { source: 'keyboard', deviceKey: 'keyboard', deviceName: 'Keyboard' };

  const onKeyDown = (/** @type {KeyboardEvent} */ e) => {
    const control = keyControl(e);
    const code = e.code || e.key;
    if (claimed.has(code)) {                             // auto-repeat (or a lost keyup) of a claimed key
      e.preventDefault();
      if (e.repeat) return;
    }
    if (!active()) return;
    const t = /** @type {any} */ (innerTarget(e));
    const path = pathElements(e);
    if (!path.length && t) path.push(t);
    const inLearnControls = path.some((el) => typeof el.closest === 'function' && el.closest(learnControls));
    const fields = {
      code: e.code, key: e.key, isComposing: e.isComposing, ctrlKey: e.ctrlKey, metaKey: e.metaKey, altKey: e.altKey, target: t,
    };
    const action = decideKey(fields, {
      learning: manager.learning, bound: manager.isBound('keyboard', control, 'keyboard'), inLearnControls,
      inDialog: dialogOpen(t, doc), inPopup: inPopup(e),
    });
    if (action === 'ignore') return;
    if (action === 'cancel-learn') {
      if (e.repeat) return;
      if (onCancelLearn) onCancelLearn();
      else manager.cancelLearn();
      return;
    }
    if (action === 'monitor') {
      if (!e.repeat && monitor()) manager.ingest({ ...base, control, value: 1, pressed: true, time: e.timeStamp, monitorOnly: true });
      return;
    }
    e.preventDefault();
    if (e.repeat) return;
    claimed.add(code);
    manager.ingest({ ...base, control, value: 1, pressed: true, time: e.timeStamp });
  };

  const onKeyUp = (/** @type {KeyboardEvent} */ e) => {
    const code = e.code || e.key;
    const control = keyControl(e);
    if (claimed.has(code)) {
      claimed.delete(code);
      e.preventDefault();
      manager.ingest({ ...base, control, value: 0, pressed: false, time: e.timeStamp });
      return;
    }
    if (!active()) return;
    const t = innerTarget(e);
    if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey || MODIFIER_CODES.has(code) || isEditable(t) || dialogOpen(t, doc)) return;
    if (!manager.isBound('keyboard', control, 'keyboard') && monitor()) {
      manager.ingest({ ...base, control, value: 0, pressed: false, time: e.timeStamp, monitorOnly: true });
    }
  };

  const releaseKeys = () => {
    claimed.clear();
    manager.releaseAll((ev) => ev.source === 'keyboard');
  };
  const onVisibility = () => { if (doc?.hidden) releaseKeys(); };

  target.addEventListener('keydown', onKeyDown, { capture: true });
  target.addEventListener('keyup', onKeyUp, { capture: true });
  target.addEventListener('blur', releaseKeys);
  doc?.addEventListener('visibilitychange', onVisibility);
  const detach = () => {
    target.removeEventListener('keydown', onKeyDown, { capture: true });
    target.removeEventListener('keyup', onKeyUp, { capture: true });
    target.removeEventListener('blur', releaseKeys);
    doc?.removeEventListener('visibilitychange', onVisibility);
  };
  return Object.assign(detach, { releaseKeys });
}
