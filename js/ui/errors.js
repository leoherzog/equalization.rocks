// User-facing errors (ARCHITECTURE.md §2.4, §3.6): every EV.ERROR {message, detail?, fatal} ends here.
// fatal → #error-dialog (Close / Reload Session); otherwise a dismissible <article role="alert"> in
// #alerts at the top of #app. No DOM access at import time.

import { EV, on } from '../contracts/events.js';
import { openModal } from './modal.js';
import { currentView } from './router.js';

const MAX_ALERTS = 5;

/**
 * Normalise an EV.ERROR detail.
 * @param {any} d
 * @returns {{ message: string, detail: string, fatal: boolean, title: string }}
 */
export function normalizeError(d) {
  const message = String((d && typeof d === 'object' ? d.message : d) ?? '').trim() || 'Something went wrong.';
  const raw = d && typeof d === 'object' ? d.detail : undefined;
  let detail = '';
  if (raw instanceof Error) detail = raw.stack || `${raw.name}: ${raw.message}`;
  else if (typeof raw === 'string') detail = raw;
  else if (raw !== undefined && raw !== null) {
    try {
      detail = JSON.stringify(raw, null, 2);
    } catch {
      detail = String(raw);
    }
  }
  const title = d && typeof d === 'object' && typeof d.title === 'string' && d.title.trim()
    ? d.title.trim() : 'Session stopped working';
  return { message, detail, fatal: Boolean(d && typeof d === 'object' && d.fatal), title };
}

/** @param {string} text */
function detailsBlock(text) {
  const details = document.createElement('details');
  const summary = document.createElement('summary');
  summary.textContent = 'Technical details';
  const pre = document.createElement('pre');
  pre.textContent = text;
  details.append(summary, pre);
  return details;
}

/**
 * Show EV.ERROR events.
 * @param {import('../contracts/types.js').AppContext} ctx
 * @returns {() => void} uninstall
 */
export function installErrors(ctx) {
  const alerts = document.getElementById('alerts');
  const dialog = /** @type {HTMLDialogElement|null} */ (document.getElementById('error-dialog'));

  function addAlert({ message, detail }) {
    if (!alerts) return;
    for (const existing of alerts.querySelectorAll('article[role="alert"]')) {
      if (/** @type {HTMLElement} */ (existing).dataset.message === message) {
        const n = Number(/** @type {HTMLElement} */ (existing).dataset.count || '1') + 1;
        /** @type {HTMLElement} */ (existing).dataset.count = String(n);
        const count = existing.querySelector('[data-field="count"]');
        if (count) count.textContent = ` (${n}×)`;
        return;
      }
    }
    const article = document.createElement('article');
    article.setAttribute('role', 'alert');
    article.dataset.message = message;
    const p = document.createElement('p');
    const text = document.createElement('span');
    text.textContent = message;
    const count = document.createElement('small');
    count.dataset.field = 'count';
    p.append(text, count);
    article.append(p);
    if (detail) article.append(detailsBlock(detail));
    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'secondary outline';
    dismiss.dataset.action = 'dismiss-alert';
    dismiss.textContent = 'Dismiss';
    article.append(dismiss);
    alerts.prepend(article);
    const all = alerts.querySelectorAll('article[role="alert"]');
    for (let i = MAX_ALERTS; i < all.length; i++) all[i].remove();
  }

  const onDismiss = (/** @type {Event} */ e) => {
    const btn = /** @type {Element} */ (e.target).closest?.('button[data-action="dismiss-alert"]');
    if (!btn) return;
    const article = btn.closest('article[role="alert"]');
    const hadFocus = article?.contains(document.activeElement);
    article?.remove();
    if (hadFocus) {
      const next = alerts?.querySelector('button[data-action="dismiss-alert"]');
      const heading = document.getElementById(`${currentView()}-title`);
      /** @type {HTMLElement|null} */ (next ?? heading)?.focus();
    }
  };
  alerts?.addEventListener('click', onDismiss);

  function showFatal({ message, detail, title }) {
    if (!dialog) return addAlert({ message, detail });
    if (dialog.open) return addAlert({ message, detail }); // keep the first (root-cause) error on screen
    const titleEl = document.getElementById('error-title');
    const bodyEl = document.getElementById('error-body');
    if (titleEl) titleEl.textContent = title;
    if (bodyEl) bodyEl.textContent = message;
    const slot = dialog.querySelector('[data-field="detail"]');
    if (slot) slot.replaceChildren(...(detail ? [detailsBlock(detail)] : []));
    openModal(dialog);
  }

  const onClose = () => {
    if (dialog?.returnValue === 'reload') location.reload();
  };
  dialog?.addEventListener('close', onClose);

  const off = on(ctx.bus, EV.ERROR, (d) => {
    const err = normalizeError(d);
    if (err.fatal) showFatal(err);
    else addAlert(err);
  });

  return () => {
    off();
    alerts?.removeEventListener('click', onDismiss);
    dialog?.removeEventListener('close', onClose);
  };
}
