// Session Musician's three dialogs are wa-dialog elements (ARCHITECTURE.md §2.4, §11.2). A wa-dialog has no
// returnValue and does not react to forms, so this module gives it a result:
// - A footer button carries data-choice="<value>"; clicking it closes the dialog with that choice. A button that
//   also has data-validate first asks every form control in the dialog to report its validity and keeps the
//   dialog open when one is invalid.
// - The choice is in `dialog.dataset.choice` from the moment the dialog starts to close: '' means dismissed
//   without choosing (Esc, the header's close button, a press on the backdrop, or a close from code).
// - "Closed" means the wa-after-hide event: closing is animated, and `dialog.open` stays true until then.
// - Modals never nest: opening one closes any other open one first.
// The components inside a dialog (selects, details, tooltips) fire wa-show and wa-hide events that bubble, so
// every listener here first checks that the event is the dialog's own.
// No DOM access at import time.

import { setInnerAria } from './wa.js';

/**
 * @typedef {{ onShow: (() => void)[], onClose: ((choice: string) => void)[], next: string|null, closing: boolean,
 *   hiding: Promise<void>|null, hidden: (() => void)|null, waiters: ((choice: string) => void)[] }} ModalState
 */

/** @type {WeakMap<object, ModalState>} */
const states = new WeakMap();

/** Run one hook; a throwing hook must not leave the dialog half closed. */
function run(/** @type {() => void} */ fn) {
  try {
    fn();
  } catch (err) {
    console.error('Session: a dialog hook failed', err);
  }
}

/**
 * Ask every form control in the dialog to show its validation message; true when all are valid. The first
 * invalid one takes the focus so the message is read out.
 * @param {any} dialog
 */
function controlsValid(dialog) {
  let firstInvalid = null;
  for (const el of dialog.querySelectorAll('form *')) {
    if (el.localName === 'wa-button' || el.localName === 'fieldset' || typeof el.reportValidity !== 'function') continue;
    if (!el.reportValidity() && !firstInvalid) firstInvalid = el;
  }
  firstInvalid?.focus?.();
  return firstInvalid === null;
}

/**
 * The state of a dialog; the first call wires its listeners.
 * @param {any} dialog a wa-dialog
 * @returns {ModalState}
 */
function stateOf(dialog) {
  let st = states.get(dialog);
  if (!st) {
    const state = /** @type {ModalState} */ ({
      onShow: [], onClose: [], next: null, closing: false, hiding: null, hidden: null, waiters: [],
    });
    st = state;
    states.set(dialog, state);
    dialog.addEventListener('click', (/** @type {Event} */ e) => {
      const btn = /** @type {any} */ (e.target)?.closest?.('wa-button[data-choice]');
      if (!btn || !dialog.contains(btn) || btn.disabled) return;
      if (btn.hasAttribute('data-validate') && !controlsValid(dialog)) return;
      void closeModal(dialog, btn.dataset.choice ?? '');
    });
    dialog.addEventListener('wa-show', (/** @type {Event} */ e) => {
      if (e.target !== dialog) return;
      dialog.dataset.choice = '';
      for (const fn of state.onShow) run(fn);
    });
    dialog.addEventListener('wa-hide', (/** @type {Event} */ e) => {
      if (e.target !== dialog) return;
      // A second close request while the dialog is already closing (a backdrop press during the animation)
      // must not replace the choice that started the close.
      if (state.closing) return;
      state.closing = true;
      // closeModal left the choice in `next`; a close the user or the component started has none.
      dialog.dataset.choice = state.next ?? '';
      state.next = null;
      if (!state.hiding) state.hiding = new Promise((resolve) => { state.hidden = resolve; });
    });
    dialog.addEventListener('wa-after-hide', (/** @type {Event} */ e) => {
      if (e.target !== dialog || !state.closing) return;
      state.closing = false;
      const choice = dialog.dataset.choice ?? '';
      const done = state.hidden;
      state.hiding = null;
      state.hidden = null;
      for (const fn of state.onClose) run(() => fn(choice));
      for (const resolve of state.waiters.splice(0)) resolve(choice);
      done?.();
    });
  }
  return st;
}

/**
 * Make a wa-dialog report a result (see the top of this file). Calling it again adds the given hooks.
 * @param {any} dialog a wa-dialog
 * @param {{ onShow?: () => void, onClose?: (choice: string) => void }} [hooks] onShow runs when the dialog starts
 *   to open, however it was opened; onClose runs with the choice once it has closed
 */
export function enhanceModal(dialog, { onShow, onClose } = {}) {
  const st = stateOf(dialog);
  if (onShow) st.onShow.push(onShow);
  if (onClose) st.onClose.push(onClose);
}

/**
 * Open a dialog; any other open wa-dialog is closed first (modals never nest).
 * @param {any} dialog a wa-dialog
 * @returns {Promise<string>} the choice, once the dialog has closed again
 */
export async function openModal(dialog) {
  const st = stateOf(dialog);
  if (st.hiding) await st.hiding;
  for (const other of dialog.ownerDocument.querySelectorAll('wa-dialog[open]')) {
    if (other !== dialog) await closeModal(other, '');
  }
  const closed = new Promise((resolve) => { st.waiters.push(resolve); });
  if (!dialog.open) dialog.open = true;
  return closed;
}

/**
 * Close a dialog with a choice.
 * @param {any} dialog a wa-dialog
 * @param {string} [choice] '' when omitted ("dismissed without choosing")
 * @returns {Promise<void>} resolves once the dialog has closed (wa-after-hide); at once when it is not open
 */
export function closeModal(dialog, choice = '') {
  const st = stateOf(dialog);
  if (st.hiding) return st.hiding;
  if (!dialog.open) return Promise.resolve();
  st.next = choice;
  st.hiding = new Promise((resolve) => { st.hidden = resolve; });
  dialog.open = false;
  return st.hiding;
}

/** @type {{ resolve: (ok: boolean) => void } | null} the question that is on screen */
let pendingConfirm = null;

/**
 * Ask a yes/no question with `#confirm-dialog`.
 * Resolves true only when the OK button closed it; Esc, Cancel, the close button, a backdrop press or a newer
 * confirmDialog call resolve false. Opening it closes any other open modal (modals never nest).
 * @param {{ title: string, body?: string, confirmLabel?: string, cancelLabel?: string, danger?: boolean }} opts
 *   danger: OK is drawn as a destructive action and the dialog opens with focus on Cancel (the safe action)
 * @returns {Promise<boolean>}
 */
export async function confirmDialog({ title, body = '', confirmLabel = 'OK', cancelLabel = 'Cancel', danger = false }) {
  const dialog = /** @type {any} */ (document.getElementById('confirm-dialog'));
  if (!dialog) throw new Error('confirmDialog: #confirm-dialog is missing');
  // A newer question replaces the one on screen, which counts as not confirmed.
  /** @type {{ resolve: (ok: boolean) => void }} */
  const entry = { resolve: () => {} };
  const answer = new Promise((resolve) => { entry.resolve = resolve; });
  if (pendingConfirm) pendingConfirm.resolve(false);
  pendingConfirm = entry;
  await closeModal(dialog, '');
  if (pendingConfirm !== entry) return answer; // replaced while the old question was closing
  dialog.label = title;
  const bodyEl = document.getElementById('confirm-body');
  if (bodyEl) bodyEl.textContent = body;
  // The question's consequence is read with the title: focus lands on a button, and a light-DOM id cannot be
  // referenced from the <dialog> in the shadow root, so the text is copied (DESIGN F.0 rule 7).
  void setInnerAria(dialog, { 'aria-description': body || null });
  const ok = dialog.querySelector('wa-button[data-choice="ok"]');
  const cancel = dialog.querySelector('wa-button[data-choice="cancel"]');
  if (ok) {
    ok.textContent = confirmLabel;
    ok.setAttribute('variant', danger ? 'danger' : 'brand');
    ok.toggleAttribute('autofocus', !danger);
  }
  if (cancel) {
    cancel.textContent = cancelLabel;
    cancel.toggleAttribute('autofocus', danger);
  }
  openModal(dialog).then((choice) => {
    if (pendingConfirm === entry) pendingConfirm = null;
    entry.resolve(choice === 'ok');
  });
  return answer;
}
