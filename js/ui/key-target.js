// Who really receives a key, for Session's window-level key listeners (DESIGN E.2).
// At a window listener an event that started inside a shadow root is retargeted to the custom-element host
// (a wa-button, wa-switch, wa-slider…), so the "is this a text field / a button" tests must look at the inner
// element instead. Web Awesome's shadow roots are open, so composedPath() reaches it during dispatch.
// Pure: no browser globals at import, element-like fakes work in Node tests.

/** @param {any} n */
const isElement = (n) => Boolean(n && typeof n === 'object' && n.nodeType === 1);

/**
 * The event's path from the innermost node outwards. composedPath() is filled only during dispatch; outside it
 * (or on a fake) the target and its parents stand in.
 * @param {any} e
 * @returns {any[]}
 */
function pathOf(e) {
  const path = typeof e?.composedPath === 'function' ? e.composedPath() : [];
  if (path.length) return path;
  const out = [];
  for (let n = e?.target; n; n = n.parentNode ?? n.host ?? null) out.push(n);
  return out;
}

/**
 * The element that really has focus for this event: composedPath()[0] when it is an element, else e.target.
 * @param {any} e
 */
export function innerTarget(e) {
  const first = typeof e?.composedPath === 'function' ? e.composedPath()[0] : null;
  return isElement(first) ? first : e?.target ?? null;
}

/**
 * True while a native or Web Awesome modal dialog is open.
 * @param {any} [doc]
 */
export function dialogOpen(doc = globalThis.document) {
  return doc?.querySelector?.('wa-dialog[open], dialog[open]') != null;
}

const MENU_ROLES = new Set(['menu', 'listbox']);

/**
 * True when the event comes from inside a popup owner that handles its own keys: an open wa-dropdown or
 * wa-popover, any wa-select (a focused select owns every key, as a native select does), or an element with role
 * menu or listbox. A closed dropdown does not count: after a theme is picked focus returns to the trigger inside
 * #theme-dropdown, and Session's keys must work there again.
 * @param {any} e
 */
export function inPopup(e) {
  for (const el of pathOf(e)) {
    if (!isElement(el)) continue;
    const tag = String(el.localName ?? '').toLowerCase();
    if ((tag === 'wa-dropdown' || tag === 'wa-popover') && el.open === true) return true;
    if (tag === 'wa-select') return true;
    const role = String(el.getAttribute?.('role') ?? '').toLowerCase();
    if (MENU_ROLES.has(role)) return true;
  }
  return false;
}

/**
 * Every element on the event's path, innermost first (for selector tests that must see through shadow roots).
 * @param {any} e
 * @returns {any[]}
 */
export function pathElements(e) {
  return pathOf(e).filter(isElement);
}
