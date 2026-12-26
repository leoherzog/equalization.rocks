// What the user pressed last: a finger, a pen, a mouse or a key. A tooltip that explains a control on hover would
// lie over it after a touch, so the Mixer asks here before it makes one, and CSS reads html[data-by-touch].

/** @typedef {'touch'|'pen'|'mouse'|'key'} InputMode */

/** @type {InputMode} */
let last = 'mouse';

/** The input of the last press; 'mouse' before the first one. @returns {InputMode} */
export function lastInput() {
  return last;
}

/**
 * Follow the presses of the page. Called once by app.js.
 * @param {Window & typeof globalThis} [target]
 * @returns {() => void} stop following
 */
export function installInputMode(target = globalThis) {
  const abort = new AbortController();
  const options = { capture: true, signal: abort.signal };
  const set = (/** @type {InputMode} */ input) => {
    last = input;
    target.document.documentElement.toggleAttribute('data-by-touch', input === 'touch');
  };
  target.addEventListener('pointerdown', (e) => set(/** @type {InputMode} */ (e.pointerType || 'mouse')), options);
  target.addEventListener('keydown', () => set('key'), options);
  return () => abort.abort();
}
