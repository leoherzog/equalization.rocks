// User-facing errors (ARCHITECTURE.md §2.4, §3.6): every EV.ERROR {message, detail?, fatal} ends here.
// fatal → #error-dialog (Close / Reload the page), which sits at body level and so shows on any tab; otherwise a
// dismissible <wa-callout role="alert"> in #alerts at the top of #app, also announced when another tab is
// selected. A message that says "reload" comes with a button for it: a page on the Home Screen has none of its own.
// Each error is also kept for the report under Settings. No DOM access at import time.

import { EV, on } from '../contracts/events.js';
import { noteError } from './device-report.js';
import { enhanceModal, openModal } from './modal.js';
import { currentView } from './router.js';
import { sessionActive } from './host-tab.js';
import { setInnerAria } from './wa.js';

const MAX_ALERTS = 5;
/** A repeated alert stops collecting details at this length. */
const MAX_DETAIL_CHARS = 10000;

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
    ? d.title.trim() : 'Session Musician stopped working';
  return { message, detail, fatal: Boolean(d && typeof d === 'object' && d.fatal), title };
}

const ALERT = 'wa-callout[role="alert"]';
const DISMISS = 'wa-button[data-action="dismiss-alert"]';
const RELOAD = 'wa-button[data-action="reload"]';

/** @param {string} text */
function detailsBlock(text) {
  const details = document.createElement('wa-details');
  details.setAttribute('summary', 'Technical details');
  details.setAttribute('appearance', 'plain');
  const pre = document.createElement('pre');
  pre.dataset.field = 'detail';
  pre.textContent = text;
  details.append(pre);
  return details;
}

/**
 * Show EV.ERROR events.
 * @param {import('../contracts/types.js').AppContext} ctx
 * @returns {() => void} uninstall
 */
export function installErrors(ctx) {
  const alerts = document.getElementById('alerts');
  const dialog = /** @type {any} */ (document.getElementById('error-dialog'));
  if (dialog) enhanceModal(dialog);

  function addAlert({ message, detail }) {
    // An alert inside the hidden Session Musician panel is not spoken: on another tab (an import that fails in
    // the background) the message goes to the body-level announcer too. The callout waits for the return.
    if (!sessionActive()) ctx.announce?.(message);
    if (!alerts) return;
    for (const existing of /** @type {NodeListOf<HTMLElement>} */ (alerts.querySelectorAll(ALERT))) {
      if (existing.dataset.message === message) {
        const n = Number(existing.dataset.count || '1') + 1;
        existing.dataset.count = String(n);
        const count = /** @type {HTMLElement|null} */ (existing.querySelector('[data-field="count"]'));
        if (count) {
          count.textContent = `×${n}`;
          count.hidden = false;
        }
        const pre = existing.querySelector('pre[data-field="detail"]');
        const known = pre?.textContent ?? '';
        if (pre && detail && !known.includes(detail) && known.length < MAX_DETAIL_CHARS) pre.textContent = `${known}\n\n${detail}`;
        return;
      }
    }
    const callout = document.createElement('wa-callout');
    callout.setAttribute('variant', 'danger');
    callout.setAttribute('size', 's');
    callout.setAttribute('role', 'alert');
    callout.dataset.message = message;
    callout.dataset.count = '1';
    const icon = document.createElement('wa-icon');
    icon.slot = 'icon';
    icon.setAttribute('name', 'circle-exclamation');
    const row = document.createElement('div');
    row.className = 'wa-flank:end wa-gap-s';
    const main = document.createElement('div');
    main.className = 'wa-stack wa-gap-2xs';
    const p = document.createElement('p');
    const text = document.createElement('span');
    text.dataset.field = 'message';
    text.textContent = message;
    const count = document.createElement('wa-badge');
    count.setAttribute('variant', 'neutral');
    count.setAttribute('pill', '');
    count.dataset.field = 'count';
    count.hidden = true;
    p.append(text, ' ', count);
    main.append(p);
    if (/\breload\b/i.test(message)) {
      const reload = document.createElement('wa-button');
      reload.setAttribute('size', 's');
      reload.dataset.action = 'reload';
      reload.textContent = 'Reload the page';
      const actions = document.createElement('div');
      actions.append(reload);
      main.append(actions);
    }
    if (detail) main.append(detailsBlock(detail));
    const dismiss = document.createElement('wa-button');
    dismiss.setAttribute('size', 's');
    dismiss.setAttribute('appearance', 'plain');
    dismiss.dataset.action = 'dismiss-alert';
    dismiss.textContent = 'Dismiss';
    row.append(main, dismiss);
    callout.append(icon, row);
    alerts.prepend(callout);
    const all = alerts.querySelectorAll(ALERT);
    for (let i = MAX_ALERTS; i < all.length; i++) all[i].remove();
  }

  const onClick = (/** @type {Event} */ e) => {
    const target = /** @type {Element} */ (e.target);
    if (target.closest?.(RELOAD)) location.reload();
    const btn = target.closest?.(DISMISS);
    if (!btn) return;
    const callout = btn.closest(ALERT);
    const hadFocus = callout?.contains(document.activeElement);
    callout?.remove();
    if (hadFocus) {
      const next = alerts?.querySelector(DISMISS);
      const heading = document.getElementById(`${currentView()}-title`);
      /** @type {HTMLElement|null} */ (next ?? heading)?.focus();
    }
  };
  alerts?.addEventListener('click', onClick);

  function showFatal({ message, detail, title }) {
    if (!dialog) return addAlert({ message, detail });
    if (dialog.open) return addAlert({ message, detail }); // keep the first (root-cause) error on screen
    dialog.label = title;
    const bodyEl = document.getElementById('error-body');
    if (bodyEl) bodyEl.textContent = message;
    void setInnerAria(dialog, { 'aria-description': message }); // read with the title
    const slot = dialog.querySelector('[data-field="detail"]');
    if (slot) slot.replaceChildren(...(detail ? [detailsBlock(detail)] : []));
    openModal(dialog).then((choice) => {
      if (choice === 'reload') location.reload();
    });
  }

  const off = on(ctx.bus, EV.ERROR, (d) => {
    const err = normalizeError(d);
    noteError(err);
    if (err.fatal) showFatal(err);
    else addAlert(err);
  });

  return () => {
    off();
    alerts?.removeEventListener('click', onClick);
  };
}
