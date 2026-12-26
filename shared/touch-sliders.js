// Fingers and pens on every wa-slider of the site. The kit puts the value under the finger on contact, follows one
// finger at a time and never lets the page scroll. Here a slider moves only once a finger has gone SLOP px along it,
// from the value it had; each finger has its own slider; and a finger that goes across it scrolls the page
// (`touch-action` in styles.css). The mouse and the keyboard stay with the kit.
//
// A dragged slider carries `data-dragging` and sends slider-drag-start, input, change (if the value differs in the
// end) and slider-drag-end. A tap sets the value on [data-tap="set"] and does nothing on every other slider.
//
// The kit's own nodes are found by id and part. If an update renames one, the guard leaves the slider to the kit.

/** How far a finger goes along a slider before it moves it, in px. */
const SLOP = 6;
/** The most a finger may stray in a tap, in px. */
const TAP = 15;
/** The kit's nodes that a drag, a tap and the touch rules of styles.css need. */
const NODES = ['[part~="slider"]', '[id="track"][part~="track"]', '[part~="thumb"]', '[id="hint"]'];

/** True while a finger, a pen or the kit (for the mouse) drags the slider. @param {Element} slider */
export function isSliderDragging(slider) {
  if (slider.hasAttribute('data-dragging')) return true;
  try {
    return slider.matches(':state(dragging)');
  } catch {
    return false; // no :state() in this browser
  }
}

/** The nearest value the slider can have: whole steps from `min`, as the kit rounds. @param {any} slider @param {number} value */
export function onStep({ min, max, step }, value) {
  const last = Math.floor((max - min) / step + 1e-9);
  const n = Math.min(last, Math.max(0, Math.round((value - min) / step)));
  return Number((min + n * step).toFixed(6));
}

/** @param {any} slider @param {string} type */
function send(slider, type) {
  slider.dispatchEvent(new Event(type, { bubbles: true, composed: true }));
}

/** @param {any} slider @param {number} value @returns {boolean} whether it changed */
function setValue(slider, value) {
  const v = onStep(slider, value);
  if (v === slider.value) return false;
  slider.value = v;
  send(slider, 'input');
  return true;
}

/** The value bubble of a slider with `with-tooltip`. @param {any} slider @param {boolean} open */
function showBubble(slider, open) {
  const bubble = slider.shadowRoot.querySelector('[part~="tooltip"]');
  if (bubble) bubble.open = open;
}

/**
 * Take fingers and pens away from the kit's sliders. Called once by app.js.
 * @param {Window & typeof globalThis} [target]
 * @returns {() => void} give them back
 */
export function installTouchSliders(target = globalThis) {
  /**
   * The fingers on a slider, by pointerId. `from` is the value where the drag began, null before that.
   * @type {Map<number, { slider: any, track: Element, x: number, y: number, vertical: boolean, rtl: boolean, from: number|null }>}
   */
  const fingers = new Map();
  let warned = false;

  /** The slider that an event meets, its track, and whether the finger is on the part that drags; null for the kit. */
  const meet = (/** @type {Event} */ e) => {
    const path = /** @type {any[]} */ (e.composedPath());
    const slider = path.find((n) => n.localName === 'wa-slider');
    if (!slider?.shadowRoot || slider.disabled) return null;
    const [box, track, ...rest] = NODES.map((selector) => slider.shadowRoot.querySelector(selector));
    if (!box || !track || rest.includes(null)) {
      if (!warned) console.warn('wa-slider has changed inside: touch works as the kit does it (shared/touch-sliders.js)');
      warned = true;
      return null;
    }
    // The help text and the labels under the track lie inside the box.
    const drags = path.includes(box) && !path.some((n) => n.id === 'hint' || n.id === 'references');
    return { slider, track, drags };
  };

  /** How far the finger is from its start, along the slider (towards max) and across it. */
  const travel = (/** @type {any} */ finger, /** @type {PointerEvent} */ e) => {
    const dx = e.clientX - finger.x;
    const dy = e.clientY - finger.y;
    return finger.vertical ? { along: -dy, across: dx } : { along: finger.rtl ? -dx : dx, across: dy };
  };

  const down = (/** @type {PointerEvent} */ e) => {
    const at = e.pointerType === 'mouse' ? null : meet(e);
    if (!at) return;
    // Other listeners of the window still get the event; the kit's, further in, do not.
    e.stopPropagation();
    const { slider, track, drags } = at;
    if (!drags || [...fingers].some(([id, f]) => id !== e.pointerId && f.slider === slider)) return;
    fingers.set(e.pointerId, {
      slider, track, x: e.clientX, y: e.clientY, from: null,
      vertical: slider.orientation === 'vertical', rtl: target.getComputedStyle(slider).direction === 'rtl',
    });
  };

  // The kit starts a drag on touchstart as well.
  const touch = (/** @type {TouchEvent} */ e) => {
    if (meet(e)) e.stopPropagation();
  };

  const move = (/** @type {PointerEvent} */ e) => {
    const finger = fingers.get(e.pointerId);
    if (!finger) return;
    const { slider, track, vertical } = finger;
    const { along, across } = travel(finger, e);
    if (finger.from === null) {
      // A finger that goes more across than along is about to scroll.
      if (Math.abs(along) < SLOP || Math.abs(along) < Math.abs(across)) return;
      finger.from = slider.value;
      slider.toggleAttribute('data-dragging', true);
      send(slider, 'slider-drag-start');
    }
    const { width, height } = track.getBoundingClientRect();
    setValue(slider, finger.from + (along / (vertical ? height : width)) * (slider.max - slider.min));
    showBubble(slider, true);
  };

  // A drag that the browser cancels (a call, a system gesture) keeps its value, like one that ends.
  const end = (/** @type {PointerEvent} */ e) => {
    const finger = fingers.get(e.pointerId);
    if (!finger) return;
    fingers.delete(e.pointerId);
    const { slider, from } = finger;
    if (from !== null) {
      showBubble(slider, false);
      slider.toggleAttribute('data-dragging', false);
      if (slider.value !== from) send(slider, 'change');
      send(slider, 'slider-drag-end');
      return;
    }
    if (e.type === 'pointercancel' || slider.dataset.tap !== 'set') return;
    const { along, across } = travel(finger, e);
    if (Math.hypot(along, across) > TAP) return;
    const { left, right, bottom, width, height } = finger.track.getBoundingClientRect();
    const share = finger.vertical ? (bottom - e.clientY) / height
      : (finger.rtl ? right - e.clientX : e.clientX - left) / width;
    if (setValue(slider, slider.min + share * (slider.max - slider.min))) send(slider, 'change');
  };

  const abort = new AbortController();
  const options = { capture: true, passive: true, signal: abort.signal };
  target.addEventListener('pointerdown', down, options);
  target.addEventListener('touchstart', touch, options);
  target.addEventListener('pointermove', move, options);
  target.addEventListener('pointerup', end, options);
  target.addEventListener('pointercancel', end, options);
  return () => abort.abort();
}
