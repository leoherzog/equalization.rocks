// App keyboard shortcuts (ARCHITECTURE.md §2.4, §11.4). They emit EV.COMMAND {command}; SongSession and Follow mode act.
//
// - Listens on `window` keydown in the bubble phase and matches `e.code`, so Shift+[ still works. Session Musician
//   is one tab of the host page: the listeners do nothing (and prevent nothing) unless `active()` says its tab is
//   the selected one, so Space on Signal Chain's player or on a Mixer button stays theirs.
// - The tests look at the element that really has focus (innerTarget: inside a Web Awesome control that is
//   the inner <input>, <button> or role element of its shadow root, not the host the window sees).
// - Ignores: events already defaultPrevented (the footswitch keyboard source claims bound cue keys in
//   the capture phase), auto-repeat, IME composition, modifiers other than Shift, editable targets
//   (text inputs, textarea, select, contenteditable), any open dialog (native or wa-dialog) and keys inside an
//   open popup (the header theme menu, any wa-select, role menu or listbox). An auto-repeat of a key that
//   would be a shortcut emits nothing but is still preventDefault()ed (a held Space must not scroll).
// - Space, Home and End are left to a focused button, checkbox, radio, range, select, summary, tab, combobox
//   or menu item.
// - `settings.letterShortcuts` off leaves the single-character keys alone (WCAG 2.1.4); Space and Home stay.
// - Every handled key is preventDefault()ed; the keyup of a handled Space is swallowed too, otherwise a
//   button that gained focus meanwhile would "click" on keyup.
// The helpers are pure (no browser globals at import) so other modules (the footswitch's keyboard source) can share
// the same rules.

import { COMMANDS, EV, emit } from '../contracts/events.js';
import { dialogOpen as anyDialogOpen, inPopup, innerTarget } from './key-target.js';
import { setInnerAria } from './wa.js';

/** @typedef {import('../contracts/types.js').Command} Command */

/** `e.code` → command; brackets are [unshifted, with Shift]. */
const CODE_COMMANDS = Object.freeze({
  Space: ['play-pause', 'play-pause'],
  Home: ['to-start', 'to-start'],
  KeyL: ['loop-section', 'loop-section'],
  BracketLeft: ['tempo-down', 'tempo-down-5'],
  BracketRight: ['tempo-up', 'tempo-up-5'],
  KeyC: ['count-in-toggle', 'count-in-toggle'],
  KeyM: ['guide-toggle', 'guide-toggle'],
  KeyF: ['follow-toggle', 'follow-toggle'],
});

for (const pair of Object.values(CODE_COMMANDS)) {
  for (const c of pair) if (!COMMANDS.includes(c)) throw new Error(`shortcuts: unknown command ${c}`);
}

/** The keys that `settings.letterShortcuts` switches off: every shortcut that types a character. */
const LETTER_CODES = new Set(Object.keys(CODE_COMMANDS).filter((code) => code !== 'Space' && code !== 'Home'));

/** The `data-aria-keyshortcuts` values of the controls that those keys drive. */
const LETTER_HINTS = Object.freeze(['L', 'C', 'F', '[ ]']);

/** Keys a focused control uses itself (§11.4). */
const NATIVE_KEYS = Object.freeze(['Space', 'Home', 'End']);

const NON_TEXT_INPUTS = new Set(['checkbox', 'radio', 'range', 'button', 'submit', 'reset', 'file', 'color', 'image', 'hidden']);
const KEY_USING_INPUTS = new Set(['checkbox', 'radio', 'range', 'button', 'submit', 'reset', 'file', 'color', 'image']);
const KEY_USING_ROLES = new Set(['button', 'checkbox', 'switch', 'radio', 'slider', 'spinbutton', 'tab', 'combobox', 'menuitem']);

/**
 * The command for a key event, or null when the key is not an app shortcut.
 * @param {{ code: string, shiftKey?: boolean }} e
 * @returns {Command|null}
 */
export function commandForKey(e) {
  const pair = Object.hasOwn(CODE_COMMANDS, e.code) ? CODE_COMMANDS[e.code] : null;
  return pair ? /** @type {Command} */ (pair[e.shiftKey ? 1 : 0]) : null;
}

/**
 * True for elements that take typed text: text-like inputs, textarea, select and contenteditable.
 * @param {any} el the event target
 */
export function isEditableTarget(el) {
  if (!el || typeof el !== 'object' || el.nodeType !== 1) return false;
  if (el.isContentEditable) return true;
  const tag = el.localName;
  if (tag === 'textarea' || tag === 'select') return true;
  if (tag === 'input') return !NON_TEXT_INPUTS.has(String(el.type).toLowerCase());
  return false;
}

/**
 * True when a focused control uses `code` itself: Space, Home and End on a button, checkbox, radio,
 * range, select or summary (and their ARIA-role equivalents).
 * @param {any} el the event target
 * @param {string} code KeyboardEvent.code
 */
export function usesKeyNatively(el, code) {
  if (!NATIVE_KEYS.includes(code)) return false;
  if (!el || typeof el !== 'object' || el.nodeType !== 1) return false;
  const tag = el.localName;
  if (tag === 'button' || tag === 'select' || tag === 'summary') return true;
  if (tag === 'input' && KEY_USING_INPUTS.has(String(el.type).toLowerCase())) return true;
  const role = el.getAttribute?.('role');
  return Boolean(role && KEY_USING_ROLES.has(role));
}

/**
 * Whether a keydown should be left alone (not an app shortcut in this situation). The control tests look at
 * innerTarget(e), and a key from inside an open popup is left to it.
 * @param {KeyboardEvent} e
 * @param {{ dialogOpen?: boolean }} [state]
 */
export function shouldIgnore(e, { dialogOpen = false } = {}) {
  if (e.defaultPrevented || e.repeat || e.isComposing) return true;
  if (e.ctrlKey || e.altKey || e.metaKey) return true;
  if (dialogOpen) return true;
  const target = innerTarget(e);
  if (isEditableTarget(target)) return true;
  if (usesKeyNatively(target, e.code)) return true;
  if (inPopup(e)) return true;
  return false;
}

/**
 * Announce the letter keys on their controls only while they work. Call it after the views have mounted, because
 * they copy every declared key hint to its inner control.
 * @param {import('../contracts/types.js').AppContext} ctx
 */
export function installShortcutHints(ctx) {
  const hosts = LETTER_HINTS.flatMap((keys) => [...document.querySelectorAll(`#app [data-aria-keyshortcuts="${keys}"]`)]);
  const sync = (/** @type {boolean} */ on) => {
    for (const host of hosts) void setInnerAria(host, { 'aria-keyshortcuts': on ? host.getAttribute('data-aria-keyshortcuts') : null });
  };
  ctx.settings.subscribe('letterShortcuts', sync);
  if (!ctx.settings.get('letterShortcuts')) sync(false);
}

/**
 * Install the shortcut listeners on `window`.
 * @param {import('../contracts/types.js').AppContext} ctx
 * @param {{ active?: () => boolean }} [opts] `active()`: whether Session Musician's tab is the selected one
 * @returns {() => void} uninstall
 */
export function installShortcuts(ctx, { active = () => true } = {}) {
  let swallowSpaceUp = false;
  const onKeyDown = (/** @type {KeyboardEvent} */ e) => {
    if (!active()) return;
    const command = commandForKey(e);
    if (!command) return;
    if (LETTER_CODES.has(e.code) && !ctx.settings.get('letterShortcuts')) return;
    const dialogOpen = anyDialogOpen(document);
    if (e.repeat) {
      // Auto-repeat of a key that would be a shortcut: no second command, but still preventDefault() so
      // a held Space does not scroll the page, and keep a pending Space keyup swallowed.
      const first = {
        code: e.code, target: e.target, composedPath: () => e.composedPath(), defaultPrevented: e.defaultPrevented, repeat: false,
        isComposing: e.isComposing, ctrlKey: e.ctrlKey, altKey: e.altKey, metaKey: e.metaKey,
      };
      if (!shouldIgnore(/** @type {any} */ (first), { dialogOpen })) e.preventDefault();
      return;
    }
    if (e.code === 'Space') swallowSpaceUp = false;
    if (shouldIgnore(e, { dialogOpen })) return;
    e.preventDefault();
    if (e.code === 'Space') swallowSpaceUp = true;
    emit(ctx.bus, EV.COMMAND, { command });
  };
  const onKeyUp = (/** @type {KeyboardEvent} */ e) => {
    if (e.code !== 'Space') return;
    if (!active()) {
      swallowSpaceUp = false;
      return;
    }
    if (swallowSpaceUp) e.preventDefault();
    swallowSpaceUp = false;
  };
  addEventListener('keydown', onKeyDown);
  addEventListener('keyup', onKeyUp, { capture: true });
  return () => {
    removeEventListener('keydown', onKeyDown);
    removeEventListener('keyup', onKeyUp, { capture: true });
  };
}
