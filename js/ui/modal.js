// femto modals ([UI §6.2], ARCHITECTURE.md §2.4): `.modal-is-*` animation classes on <html>, Esc, overlay
// clicks, `method="dialog"` forms and invoker commands (`<button commandfor="ID" command="show-modal">`).
//
// Rules this module enforces:
// - Modals never nest: opening one closes any other open modal first (femto's classes are global).
// - `openModal` resets `dialog.returnValue` to '' before `showModal()`, and `closeModal(dialog, value)`
//   always calls `dialog.close(value ?? '')`. Neither `showModal()` nor `close(undefined)` resets
//   returnValue, so without this an Esc after an earlier Save/OK would read as 'save'/'ok'.
// - femto's <dialog> is itself the full-viewport overlay, so `closedby="any"` never fires: a press that
//   starts and ends on the dialog element (outside its <article>) closes it.
// No DOM access at import time.

/** @param {HTMLDialogElement} dialog */
const otherOpen = (dialog) => [...document.querySelectorAll('dialog[open]')].some((d) => d !== dialog);

const settle = () => new Promise((resolve) => {
  const reduced = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  setTimeout(resolve, reduced ? 0 : 400); // femto's documented animation length
});

/** @type {WeakMap<HTMLDialogElement, Promise<void>>} close animations in flight */
const closing = new WeakMap();
/** @type {WeakSet<HTMLDialogElement>} */
const enhanced = new WeakSet();

function clearRootState() {
  const html = document.documentElement;
  html.classList.remove('modal-is-open', 'modal-is-opening', 'modal-is-closing');
  html.style.removeProperty('--femto-scrollbar-width');
}

/**
 * Open a dialog as a femto modal (closing any other open modal first).
 * @param {HTMLDialogElement} dialog
 * @returns {Promise<void>} resolves when the opening animation has finished
 */
export async function openModal(dialog) {
  const inflight = closing.get(dialog);
  if (inflight) await inflight;
  if (dialog.open) return;
  for (const other of document.querySelectorAll('dialog[open]')) {
    if (other !== dialog) await closeModal(/** @type {HTMLDialogElement} */ (other));
  }
  if (dialog.open) return;
  const html = document.documentElement;
  const scrollbar = innerWidth - html.clientWidth;
  if (scrollbar > 0) html.style.setProperty('--femto-scrollbar-width', `${scrollbar}px`);
  dialog.returnValue = '';
  html.classList.add('modal-is-open', 'modal-is-opening');
  dialog.showModal();
  await settle();
  html.classList.remove('modal-is-opening');
}

/**
 * Close a modal with femto's closing animation.
 * @param {HTMLDialogElement} dialog
 * @param {string} [returnValue] '' when omitted ("dismissed without choosing")
 * @returns {Promise<void>} resolves once `dialog.close()` has been called
 */
export function closeModal(dialog, returnValue) {
  const inflight = closing.get(dialog);
  if (inflight) return inflight;
  if (!dialog.open) return Promise.resolve();
  const html = document.documentElement;
  const done = (async () => {
    html.classList.add('modal-is-closing');
    await settle();
    html.classList.remove('modal-is-closing', 'modal-is-opening');
    if (!otherOpen(dialog)) {
      html.classList.remove('modal-is-open');
      html.style.removeProperty('--femto-scrollbar-width');
    }
    closing.delete(dialog);
    dialog.close(returnValue ?? '');
  })();
  closing.set(dialog, done);
  return done;
}

/**
 * Wire a <dialog> for femto: invoker commands, Esc, overlay clicks and `method="dialog"` forms.
 * Idempotent.
 * @param {HTMLDialogElement} dialog
 */
export function enhanceModal(dialog) {
  if (enhanced.has(dialog)) return;
  enhanced.add(dialog);
  // Invoker commands: the `command` event is cancelable; run femto's animated path instead.
  dialog.addEventListener('command', (event) => {
    const cmd = /** @type {any} */ (event).command;
    if (cmd === 'show-modal') {
      event.preventDefault();
      openModal(dialog);
    } else if (cmd === 'close' || cmd === 'request-close') {
      event.preventDefault();
      closeModal(dialog, '');
    }
  });
  // Esc (and other close requests): animate. If the browser does not let us cancel (repeated Esc
  // without user activation), the dialog closes natively and the `close` handler below tidies up.
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    closeModal(dialog, '');
  });
  // Overlay clicks: only when the press also started on the overlay, so a text-selection drag that
  // ends outside the card does not close it.
  let pressedOverlay = false;
  dialog.addEventListener('pointerdown', (event) => {
    pressedOverlay = event.target === dialog;
  });
  dialog.addEventListener('click', (event) => {
    if (pressedOverlay && event.target === dialog) closeModal(dialog, '');
    pressedOverlay = false;
  });
  // <form method="dialog"> would close instantly; animate instead and keep the submitter's value.
  dialog.addEventListener('submit', (event) => {
    const form = /** @type {HTMLFormElement} */ (event.target);
    if (form.method !== 'dialog') return;
    event.preventDefault();
    closeModal(dialog, /** @type {SubmitEvent} */ (event).submitter?.getAttribute('value') ?? '');
  });
  // Any close that bypassed closeModal must not leave the page inert behind femto's root classes.
  dialog.addEventListener('close', () => {
    if (!closing.has(dialog) && !otherOpen(dialog)) clearRootState();
  });
}

/**
 * Enhance every <dialog> under `root`.
 * @param {ParentNode} [root]
 */
export function enhanceAll(root = document) {
  for (const d of root.querySelectorAll('dialog')) enhanceModal(/** @type {HTMLDialogElement} */ (d));
}

/** @type {{ resolve: (ok: boolean) => void, onClose: () => void } | null} */
let pendingConfirm = null;

/**
 * Ask a yes/no question with `#confirm-dialog`.
 * Resolves true only when the OK button closed it; Esc, Cancel, an overlay click or a newer
 * confirmDialog call resolve false. Opening it closes any other open modal (modals never nest).
 * @param {{ title: string, body?: string, confirmLabel?: string, cancelLabel?: string, danger?: boolean }} opts
 *   danger: the dialog opens with focus on Cancel (the safe action) instead of OK
 * @returns {Promise<boolean>}
 */
export async function confirmDialog({ title, body = '', confirmLabel = 'OK', cancelLabel = 'Cancel', danger = false }) {
  const dialog = /** @type {HTMLDialogElement|null} */ (document.getElementById('confirm-dialog'));
  if (!dialog) throw new Error('confirmDialog: #confirm-dialog is missing');
  enhanceModal(dialog);
  if (pendingConfirm) {
    const prev = pendingConfirm;
    pendingConfirm = null;
    dialog.removeEventListener('close', prev.onClose);
    prev.resolve(false);
  }
  if (dialog.open || closing.has(dialog)) await closeModal(dialog, '');
  const titleEl = document.getElementById('confirm-title');
  const bodyEl = document.getElementById('confirm-body');
  if (titleEl) titleEl.textContent = title;
  if (bodyEl) bodyEl.textContent = body;
  const ok = /** @type {HTMLButtonElement|null} */ (dialog.querySelector('button[value="ok"]'));
  const cancel = /** @type {HTMLButtonElement|null} */ (dialog.querySelector('button[value="cancel"]'));
  if (ok) {
    ok.textContent = confirmLabel;
    ok.autofocus = !danger;
  }
  if (cancel) {
    cancel.textContent = cancelLabel;
    cancel.autofocus = danger;
  }
  return new Promise((resolve) => {
    const entry = {
      resolve,
      onClose: () => {
        if (dialog.open) return; // a stale close event from before this dialog was reopened
        dialog.removeEventListener('close', entry.onClose);
        if (pendingConfirm === entry) pendingConfirm = null;
        resolve(dialog.returnValue === 'ok');
      },
    };
    pendingConfirm = entry;
    dialog.addEventListener('close', entry.onClose);
    openModal(dialog);
  });
}
