// Fingers and pens on every wa-slider of the site. The kit puts the value under the finger on contact, follows one
// finger at a time and never lets the page scroll. Here a slider moves only once a finger has gone SLOP px along it,
// from the value it had; each finger has its own slider; and a finger that goes across it scrolls the page
// (`touch-action` in styles.css). The mouse and the keyboard stay with the kit.
//
// A dragged slider carries `data-dragging` and sends slider-drag-start, input, change (if the value differs in the
// end) and slider-drag-end. A tap sets the value on [data-tap="set"] and does nothing on every other slider; nor does
// one that stops a gliding page.
//
// The kit's own nodes are found by id and part. If an update renames one, the guard leaves the slider to the kit.

/** How far a finger goes along a slider before it moves it, in px. */
const SLOP = 6;
/** The most a finger may stray in a tap, in px. */
const TAP = 15;
/** A finger that lands this soon after the page moved stops its glide, in ms. */
const GLIDE = 100;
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
   * The fingers on a slider, by pointerId. `from` is the value where the drag began, null before that; `far` the
   * farthest a finger has been from its start; `crosses` whether it is at least as far across the slider as along it;
   * `taps` whether it sets the value if it stays near.
   * @type {Map<number, { slider: any, track: Element, x: number, y: number, vertical: boolean, rtl: boolean,
   *   onThumb: boolean, taps: boolean, from: number|null, far: number, crosses: boolean }>}
   */
  const fingers = new Map();
  let warned = false;
  /** When the page last moved. */
  let scrolled = -Infinity;

  /**
   * The slider that an event meets, its track, and whether the finger is on the part that drags and on the thumb;
   * null for the kit.
   */
  const meet = (/** @type {Event} */ e) => {
    const path = /** @type {any[]} */ (e.composedPath());
    const slider = path.find((n) => n.localName === 'wa-slider');
    if (!slider?.shadowRoot || slider.disabled) return null;
    const [box, track, thumb, hint] = NODES.map((selector) => slider.shadowRoot.querySelector(selector));
    if (!box || !track || !thumb || !hint) {
      if (!warned) console.warn('wa-slider has changed inside: touch works as the kit does it (shared/touch-sliders.js)');
      warned = true;
      return null;
    }
    // The help text and the labels under the track lie inside the box.
    const drags = path.includes(box) && !path.some((n) => n.id === 'hint' || n.id === 'references');
    return { slider, track, drags, onThumb: path.includes(thumb) };
  };

  /** Note where the finger is now. Returns how far that is from its start along the slider, towards max. */
  const follow = (/** @type {any} */ finger, /** @type {PointerEvent} */ e) => {
    const dx = e.clientX - finger.x;
    const dy = e.clientY - finger.y;
    const along = finger.vertical ? -dy : finger.rtl ? -dx : dx;
    finger.far = Math.max(finger.far, Math.hypot(dx, dy));
    finger.crosses = Math.abs(finger.vertical ? dx : dy) >= Math.abs(along);
    return along;
  };

  const down = (/** @type {PointerEvent} */ e) => {
    const at = e.pointerType === 'mouse' ? null : meet(e);
    if (!at) return;
    // Other listeners of the window still get the event; the kit's, further in, do not. The one with which the kit
    // closes an open menu gets a press beside the slider instead.
    e.stopPropagation();
    target.document.documentElement.dispatchEvent(new target.PointerEvent('pointerdown', {
      bubbles: true, pointerId: e.pointerId, pointerType: e.pointerType, isPrimary: e.isPrimary,
    }));
    const { slider, track, drags, onThumb } = at;
    if (!drags || [...fingers].some(([id, f]) => id !== e.pointerId && f.slider === slider)) return;
    fingers.set(e.pointerId, {
      slider, track, onThumb, x: e.clientX, y: e.clientY, from: null, far: 0, crosses: false,
      taps: slider.dataset.tap === 'set' && e.timeStamp - scrolled > GLIDE,
      vertical: slider.orientation === 'vertical', rtl: target.getComputedStyle(slider).direction === 'rtl',
    });
  };

  // The kit starts a drag on touchstart as well.
  const touch = (/** @type {TouchEvent} */ e) => {
    if (meet(e)) e.stopPropagation();
  };

  const move = (/** @type {PointerEvent} */ e) => {
    const finger = fingers.get(e.pointerId);
    if (!finger || finger.slider.disabled) return;
    const { slider, track, vertical } = finger;
    const along = follow(finger, e);
    // A pen drags like a mouse, so it would select the texts around the slider.
    target.getSelection()?.removeAllRanges();
    if (finger.from === null) {
      // A finger that goes more across than along is about to scroll.
      if (Math.abs(along) < SLOP || finger.crosses) return;
      finger.from = slider.value;
      // Beside the thumb a few px are still a tap that rolled; the thumb itself was moved by them.
      if (finger.onThumb) finger.taps = false;
      slider.toggleAttribute('data-dragging', true);
      send(slider, 'slider-drag-start');
    }
    const { width, height } = track.getBoundingClientRect();
    setValue(slider, finger.from + (along / (vertical ? height : width)) * (slider.max - slider.min));
    showBubble(slider, true);
  };

  const end = (/** @type {PointerEvent} */ e) => {
    const finger = fingers.get(e.pointerId);
    if (!finger) return;
    fingers.delete(e.pointerId);
    const { slider, track, vertical, rtl, from } = finger;
    const before = from ?? slider.value;
    if (e.type === 'pointercancel') {
      // The page scrolls with a finger that began along the slider and then went across: nothing was set. A drag that
      // a call or a system gesture cancels keeps its value, like one that ends.
      if (from !== null && finger.crosses) setValue(slider, from);
    } else {
      follow(finger, e);
      if (finger.taps && finger.far <= TAP) {
        const { left, right, bottom, width, height } = track.getBoundingClientRect();
        const share = vertical ? (bottom - e.clientY) / height : (rtl ? right - e.clientX : e.clientX - left) / width;
        setValue(slider, slider.min + share * (slider.max - slider.min));
      }
    }
    if (from !== null) {
      showBubble(slider, false);
      slider.toggleAttribute('data-dragging', false);
    }
    if (slider.value !== before) send(slider, 'change');
    if (from !== null) send(slider, 'slider-drag-end');
  };

  const abort = new AbortController();
  const options = { capture: true, passive: true, signal: abort.signal };
  target.addEventListener('pointerdown', down, options);
  target.addEventListener('touchstart', touch, options);
  target.addEventListener('pointermove', move, options);
  target.addEventListener('pointerup', end, options);
  target.addEventListener('pointercancel', end, options);
  // Only the page's own scroll event bubbles as far as the window; a row or a strip that scrolls does not count.
  target.addEventListener('scroll', (e) => { scrolled = e.timeStamp; }, { passive: true, signal: abort.signal });
  return () => abort.abort();
}
