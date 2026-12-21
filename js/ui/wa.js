// The one module that knows how the Web Awesome components differ from the native controls they replace
// (ARCHITECTURE.md §11.2). Views read and write controls through it, so a component quirk is handled once:
// - a wa-switch reports its state in `checked`; its `value` is always 'on';
// - a wa-select with nothing selected has the value null, and it ignores <option> children;
// - ARIA attributes on a host do not reach the control inside its shadow root;
// - a wa-progress-bar counts 0 to 100 and still reports 0% while indeterminate.
// No DOM access at import time: every function works on the elements it is given.

const BOOLEAN_HOSTS = new Set(['wa-switch', 'wa-checkbox']);
const TEXT_HOSTS = new Set(['wa-input', 'wa-number-input', 'wa-textarea']);
const CHOICE_HOSTS = new Set(['wa-select', 'wa-radio-group']);
/**
 * What a wa-* host keeps inside for the keyboard: wa-button, wa-input and friends, wa-slider; for wa-dialog the
 * native <dialog> (its outermost element, so it is matched before the buttons inside it).
 */
const INNER = 'dialog, button, a, input, textarea, [role="slider"]';

/**
 * Resolve once every wa-* tag under root is defined, or after timeoutMs.
 * @param {ParentNode} root
 * @param {number} [timeoutMs]
 * @returns {Promise<void>}
 */
export function whenDefinedUnder(root, timeoutMs = 2000) {
  const tags = new Set();
  for (const el of root.querySelectorAll(':not(:defined)')) if (el.localName.startsWith('wa-')) tags.add(el.localName);
  if (tags.size === 0) return Promise.resolve();
  /** @type {ReturnType<typeof setTimeout>|undefined} */
  let timer;
  return Promise.race([
    Promise.all([...tags].map((t) => customElements.whenDefined(t))),
    new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
  ]).then(() => { clearTimeout(timer); });
}

/**
 * A <wa-option value> with its text; replaces `new Option(label, value)` (a wa-select ignores <option>).
 * @param {Document} doc
 * @param {string|number} value
 * @param {string} label
 * @param {{ disabled?: boolean }} [opts]
 */
export function createOption(doc, value, label, { disabled = false } = {}) {
  const option = doc.createElement('wa-option');
  option.setAttribute('value', String(value));
  option.textContent = label;
  if (disabled) option.setAttribute('disabled', '');
  return option;
}

/**
 * Replace a wa-select's options and select `value` (or keep the current one when it still exists; else the first).
 * Skips the DOM write when the items are unchanged, so an open listbox is not rebuilt under the pointer.
 * The value is assigned at once and again after the select has rendered its new options: a value assigned before
 * its option exists does not show.
 * @param {any} select a wa-select
 * @param {{ value: string|number, label: string, disabled?: boolean }[]} items
 * @param {string|number|null} [value]
 * @returns {Promise<string|null>} the value then selected
 */
export async function setOptions(select, items, value) {
  const key = JSON.stringify(items.map((i) => [String(i.value), i.label, Boolean(i.disabled)]));
  if (select.dataset.options !== key) {
    const doc = select.ownerDocument;
    select.replaceChildren(...items.map((i) => createOption(doc, i.value, i.label, { disabled: i.disabled })));
    select.dataset.options = key;
  }
  const has = (/** @type {unknown} */ v) => v !== null && v !== undefined && items.some((i) => String(i.value) === String(v));
  let want = null;
  if (has(value)) want = String(value);
  else if (has(select.value)) want = String(select.value);
  else if (items.length) want = String(items[0].value);
  select.value = want;
  await select.updateComplete;
  select.value = want;
  return select.value ?? null;
}

/**
 * Read a control: a boolean for wa-switch, wa-checkbox and a native checkbox or radio (`checked`); a number for
 * wa-slider; a string for everything else, or null when a wa-select or wa-radio-group has nothing selected.
 * @param {any} el
 * @returns {boolean|number|string|null}
 */
export function readControl(el) {
  const tag = el.localName;
  if (BOOLEAN_HOSTS.has(tag)) return Boolean(el.checked);
  if (tag === 'input' && (el.type === 'checkbox' || el.type === 'radio')) return Boolean(el.checked);
  if (tag === 'wa-slider') return Number(el.value);
  if (el.value === null || el.value === undefined) return CHOICE_HOSTS.has(tag) ? null : '';
  return String(el.value);
}

/**
 * Write a control (the inverse of readControl). Fires no event.
 * @param {any} el
 * @param {unknown} value
 */
export function writeControl(el, value) {
  const tag = el.localName;
  if (BOOLEAN_HOSTS.has(tag) || (tag === 'input' && (el.type === 'checkbox' || el.type === 'radio'))) {
    el.checked = Boolean(value);
  } else if (tag === 'wa-slider') {
    el.value = Number(value);
  } else if (CHOICE_HOSTS.has(tag)) {
    el.value = value === null || value === undefined ? null : String(value);
  } else if (TEXT_HOSTS.has(tag)) {
    el.value = value === null || value === undefined ? '' : String(value);
  } else {
    el.value = String(value ?? '');
  }
}

/**
 * The inner focusable element of a wa-* host (button, a, input, [role=slider]) after definition and first render.
 * @param {any} host
 * @returns {Promise<HTMLElement|null>}
 */
export async function innerControl(host) {
  await customElements.whenDefined(host.localName);
  await host.updateComplete;
  return host.shadowRoot?.querySelector(INNER) ?? null;
}

/** @type {WeakMap<object, { attrs: Map<string, string>, observer: MutationObserver|null }>} */
const innerAria = new WeakMap();

/** @param {any} host */
function applyAria(host) {
  const entry = innerAria.get(host);
  const inner = host.shadowRoot?.querySelector(INNER);
  if (!entry || !inner) return;
  for (const [name, value] of entry.attrs) if (inner.getAttribute(name) !== value) inner.setAttribute(name, value);
}

/**
 * Set (string) or remove (null) attributes on the inner control of a wa-* host. A host does not forward ARIA to
 * the control in its shadow root, and a re-render may replace that control (a button that becomes a link, a
 * template that is drawn again), so the attributes are kept and applied again whenever the shadow tree changes.
 * Keys are full attribute names: { 'aria-pressed': 'true', 'aria-description': null }.
 * @param {any} host
 * @param {Record<string, string|null>} attrs
 * @returns {Promise<void>}
 */
export async function setInnerAria(host, attrs) {
  let entry = innerAria.get(host);
  if (!entry) {
    entry = { attrs: new Map(), observer: null };
    innerAria.set(host, entry);
  }
  /** @type {string[]} */
  const removed = [];
  for (const [name, value] of Object.entries(attrs)) {
    if (value === null || value === undefined) {
      entry.attrs.delete(name);
      removed.push(name);
    } else {
      entry.attrs.set(name, String(value));
    }
  }
  const inner = await innerControl(host);
  if (!inner) return;
  for (const name of removed) if (!entry.attrs.has(name)) inner.removeAttribute(name);
  applyAria(host);
  if (!entry.observer && typeof MutationObserver === 'function' && host.shadowRoot) {
    entry.observer = new MutationObserver(() => applyAria(host));
    entry.observer.observe(host.shadowRoot, { childList: true, subtree: true });
  }
}

/**
 * One pass over root: every data-aria-* attribute of a wa-* host is applied to its inner control. This is how the
 * markup declares, for example, `data-aria-keyshortcuts="Space"` on a wa-button.
 * @param {ParentNode} root
 */
export function applyInnerAria(root) {
  for (const host of root.querySelectorAll('*')) {
    if (!host.localName.startsWith('wa-')) continue;
    /** @type {Record<string, string>} */
    const attrs = {};
    for (const attr of host.attributes) {
      if (attr.name.startsWith('data-aria-')) attrs[attr.name.slice('data-'.length)] = attr.value;
    }
    if (Object.keys(attrs).length) void setInnerAria(host, attrs);
  }
}

/**
 * Take the live region out of a wa-badge. The badge wraps its text in a `role="status"` span in its shadow root, so
 * every change of a status badge would be spoken; where the announcer already speaks the outcome (self-tests) or
 * the table is meant to be silent (footswitch devices), `aria-live="off"` on that span overrides the role's
 * implicit polite live region. The span is static in the badge's template, so setting it once is enough.
 * @param {any} badge a wa-badge
 * @returns {Promise<void>}
 */
export async function quietBadge(badge) {
  await customElements.whenDefined(badge.localName);
  await badge.updateComplete;
  badge.shadowRoot?.querySelector('[role="status"]')?.setAttribute('aria-live', 'off');
}

/**
 * Pressed-state toggle. A wa-button has no pressed state, so the look goes on the host (variant, appearance) and
 * aria-pressed on the button inside, as the host Mixer's Mute and Solo do.
 * @param {any} button a wa-button
 * @param {boolean} on
 * @param {{ onLook?: [string, string], offLook?: [string, string] }} [looks] [variant, appearance] for each state
 * @returns {Promise<void>}
 */
export function setPressed(button, on, { onLook = ['brand', 'accent'], offLook = ['brand', 'outlined'] } = {}) {
  const [variant, appearance] = on ? onLook : offLook;
  button.setAttribute('variant', variant);
  button.setAttribute('appearance', appearance);
  return setInnerAria(button, { 'aria-pressed': on ? 'true' : 'false' });
}

/**
 * Progress as a fraction 0..1, or null for "running, length unknown". An indeterminate bar still reports 0%, so it
 * is hidden from assistive technology then; the text beside it speaks for it.
 * @param {any} bar a wa-progress-bar
 * @param {number|null} fraction
 */
export function setProgress(bar, fraction) {
  if (fraction === null || fraction === undefined || Number.isNaN(fraction)) {
    bar.indeterminate = true;
    bar.setAttribute('aria-hidden', 'true');
    return;
  }
  bar.indeterminate = false;
  bar.value = Math.min(1, Math.max(0, fraction)) * 100;
  bar.removeAttribute('aria-hidden');
}

/**
 * Attach one wa-tooltip to each element matching `selector` under `container`, the first time the pointer or the
 * focus reaches it. A tooltip per row up front would double the elements of a long table.
 * textFor(el) returns the text, or null for no tooltip. The anchor needs an id (a wa-tooltip finds it by `for`).
 * @param {HTMLElement} container
 * @param {string} selector
 * @param {(el: HTMLElement) => string|null} textFor
 * @param {{ placement?: string }} [opts]
 * @returns {() => void} detach
 */
export function lazyTooltip(container, selector, textFor, { placement = 'bottom' } = {}) {
  /** @type {WeakSet<Element>} */
  const done = new WeakSet();
  const onReach = (/** @type {Event} */ e) => {
    const el = /** @type {HTMLElement|null} */ (/** @type {any} */ (e.target)?.closest?.(selector));
    if (!el || !el.id || done.has(el) || !container.contains(el)) return;
    const text = textFor(el);
    if (text === null || text === undefined || text === '') return;
    done.add(el);
    const tip = container.ownerDocument.createElement('wa-tooltip');
    tip.setAttribute('for', el.id);
    tip.setAttribute('placement', placement);
    tip.textContent = text;
    container.append(tip);
  };
  container.addEventListener('pointerover', onReach);
  container.addEventListener('focusin', onReach);
  return () => {
    container.removeEventListener('pointerover', onReach);
    container.removeEventListener('focusin', onReach);
  };
}

/**
 * One row of a readout list: <div class="wa-split"><dt class="wa-caption-m">term</dt><dd>value</dd></div>.
 * @param {Document} doc
 * @param {string} term
 * @param {string} value
 */
export function readoutRow(doc, term, value) {
  const row = doc.createElement('div');
  row.className = 'wa-split';
  const dt = doc.createElement('dt');
  dt.className = 'wa-caption-m';
  dt.textContent = term;
  const dd = doc.createElement('dd');
  dd.textContent = value;
  row.append(dt, dd);
  return row;
}

/**
 * Write text, skipped when it is already there (every write costs a style pass, and a live region would repeat).
 * @param {{ textContent: string|null }} el
 * @param {string} text
 */
export function setText(el, text) {
  if (el.textContent !== text) el.textContent = text;
}
