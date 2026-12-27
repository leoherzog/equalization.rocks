// Who really receives a key, for Session's window-level key listeners.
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

const NON_TEXT_INPUTS = new Set(['button', 'checkbox', 'radio', 'range', 'submit', 'reset', 'file', 'color', 'image', 'hidden']);

/**
 * True for elements that take typed text (every key belongs to them): text-like inputs, textarea,
 * select and contenteditable. Works on any element-like object (pure).
 * @param {any} el
 */
export function isEditable(el) {
  if (!isElement(el)) return false;
  if (el.isContentEditable) return true;
  const tag = String(el.localName ?? '').toLowerCase();
  if (tag === 'textarea' || tag === 'select') return true;
  if (tag === 'input') return !NON_TEXT_INPUTS.has(String(el.type ?? 'text').toLowerCase());
  return false;
}

/** Whether the key went to a control without the focus: assistive technology moves a slider with such keys. @param {any} e */
function sentPastFocus(e) {
  const inner = innerTarget(e);
  let focused = inner?.ownerDocument?.activeElement;
  while (focused?.shadowRoot?.activeElement) focused = focused.shadowRoot.activeElement;
  return Boolean(focused) && inner !== focused;
}

/**
 * Whether the control that a key goes to keeps the keys that it uses. A slider, a button or a closed select that a
 * finger or a pen touched last does not: nobody types on it, and a pedal must work right after a touch. A text field
 * and an open popup always do, a control without the focus, and every control after a mouse or the keyboard.
 * @param {any} e
 * @param {{ lastInput: import('../../shared/input-mode.js').InputMode }} how what gave the control the focus
 * @returns {boolean}
 */
export function ownsKeys(e, { lastInput }) {
  if ((lastInput !== 'touch' && lastInput !== 'pen') || sentPastFocus(e)) return true;
  // The text field inside a wa-select only shows the choice.
  const select = pathElements(e).find((el) => String(el.localName).toLowerCase() === 'wa-select');
  if (select) return select.open === true;
  return inPopup(e) || isEditable(innerTarget(e));
}
