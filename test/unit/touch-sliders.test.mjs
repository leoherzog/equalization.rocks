// The touch guard of the sliders and the record of the last input (shared/) with fake pointers and fake sliders.
// Run: node --test test/unit/touch-sliders.test.mjs
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { installInputMode, lastInput } from '../../shared/input-mode.js';
import { installTouchSliders, isSliderDragging, onStep } from '../../shared/touch-sliders.js';

/** A stand-in for wa-slider: a track of 100 x 100 px at 0, 0, so 1 px is 1 % of the range, and the kit's nodes. */
class Slider extends EventTarget {
  localName = 'wa-slider';
  attributes = new Set();
  dataset = {};
  log = [];
  writes = 0;
  #value;

  constructor({ min = 0, max = 100, step = 1, value = 50, orientation = 'horizontal', direction = 'ltr', tap = null, disabled = false, lacks = '' } = {}) {
    super();
    Object.assign(this, { min, max, step, orientation, direction, disabled });
    this.#value = value;
    if (tap) this.dataset.tap = tap;
    const rect = { left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 };
    this.nodes = {
      '[part~="slider"]': { id: 'slider' },
      '[id="track"][part~="track"]': { id: 'track', getBoundingClientRect: () => rect },
      '[part~="thumb"]': { id: 'thumb' },
      '[id="hint"]': { id: 'hint' },
      '[part~="tooltip"]': { open: false },
    };
    this.box = this.nodes['[part~="slider"]'];
    this.hint = this.nodes['[id="hint"]'];
    this.bubble = this.nodes['[part~="tooltip"]'];
    delete this.nodes[lacks];
    this.shadowRoot = { querySelector: (selector) => this.nodes[selector] ?? null };
    for (const type of ['slider-drag-start', 'input', 'change', 'slider-drag-end']) {
      this.addEventListener(type, (e) => {
        assert.ok(e.bubbles && e.composed, `${type} leaves the shadow root and bubbles`);
        this.log.push(type === 'input' || type === 'change' ? `${type} ${this.value}` : type);
      });
    }
  }

  get value() { return this.#value; }
  set value(v) { this.#value = v; this.writes += 1; }
  hasAttribute(name) { return this.attributes.has(name); }
  toggleAttribute(name, on) { this.attributes[on ? 'add' : 'delete'](name); }
  matches(selector) {
    if (this.kitDrags === undefined) throw new SyntaxError(selector);
    return this.kitDrags;
  }
}

/** A window that takes listeners, with the guard installed. `page` counts what reaches the page beside the slider. */
function rig() {
  const page = { presses: [], cleared: 0 };
  const win = Object.assign(new EventTarget(), {
    getComputedStyle: (el) => ({ direction: el.direction }),
    getSelection: () => ({ removeAllRanges: () => { page.cleared += 1; } }),
    PointerEvent: class extends Event {
      constructor(type, { pointerId, pointerType, ...init }) { super(type, init); Object.assign(this, { pointerId, pointerType }); }
    },
    document: { documentElement: { dispatchEvent: (e) => page.presses.push(`${e.type} ${e.pointerType} ${e.pointerId} ${e.bubbles}`) } },
  });
  const off = installTouchSliders(win);
  /** Send an event that meets `slider`, on its drag part unless `on` names the nodes. Returns whether the kit gets it. */
  const send = (type, slider, { id = 1, x = 0, y = 0, pointerType = 'touch', on = [slider?.box], time } = {}) => {
    const e = new Event(type, { bubbles: true });
    let kit = true;
    if (time !== undefined) Object.defineProperty(e, 'timeStamp', { value: time });
    Object.defineProperties(e, {
      pointerId: { value: id }, pointerType: { value: pointerType }, clientX: { value: x }, clientY: { value: y },
      composedPath: { value: () => [...on, slider, win].filter(Boolean) },
      stopPropagation: { value: () => { kit = false; } },
    });
    win.dispatchEvent(e);
    return kit;
  };
  /** A finger that goes through `points` ([x, y] from its start) and ends with `last`. */
  const trace = (slider, points, { x = 0, y = 0, last = 'pointerup', ...o } = {}) => {
    send('pointerdown', slider, { ...o, x, y });
    for (const [dx, dy] of points) send('pointermove', slider, { ...o, x: x + dx, y: y + dy });
    const [dx, dy] = points.at(-1) ?? [0, 0];
    // Chromium gives a pointercancel no place.
    send(last, slider, last === 'pointercancel' ? { ...o } : { ...o, x: x + dx, y: y + dy });
  };
  return { win, off, send, trace, page };
}

describe('a finger on a slider', () => {
  test('drags along the axis after 6 px, from the value the slider has then, and sends the events in order', () => {
    const { send } = rig();
    const s = new Slider();
    assert.equal(send('pointerdown', s, { x: 80 }), false, 'the kit does not see the pointerdown');
    assert.equal(send('touchstart', s, { x: 80 }), false, 'nor the touchstart');
    s.value = 40; // the song moves on while the finger rests
    send('pointermove', s, { x: 85 });
    assert.deepEqual([s.value, s.log], [40, []], '5 px do nothing');
    send('pointermove', s, { x: 90 });
    assert.deepEqual([s.value, s.log, isSliderDragging(s), s.bubble.open], [50, ['slider-drag-start', 'input 50'], true, true]);
    send('pointermove', s, { x: 70 });
    assert.equal(send('pointerup', s, { x: 70 }), true, 'only the start is taken from the kit');
    assert.deepEqual([s.value, isSliderDragging(s), s.bubble.open], [30, false, false]);
    assert.deepEqual(s.log.slice(2), ['input 30', 'change 30', 'slider-drag-end']);
    send('pointermove', s, { x: 20 });
    assert.equal(s.value, 30, 'the finger is forgotten');
  });

  test('that goes across the slider changes nothing, and the scroll that follows cancels it', () => {
    const { send } = rig();
    for (const [orientation, x, y] of [['horizontal', 9, -30], ['vertical', -30, 9]]) {
      const s = new Slider({ orientation, tap: 'set' });
      send('pointerdown', s);
      send('pointermove', s, { x, y });
      send('pointercancel', s, { x, y });
      assert.deepEqual([s.writes, s.log], [0, []], orientation);
    }
  });

  test('that sets out along the slider and then goes across leaves the value it found', () => {
    const { trace } = rig();
    const arc = [[3, -1], [7, -4], [9, -9], [10, -18], [10, -40], [6, -200]];
    for (const tap of [null, 'set']) {
      const s = new Slider({ tap });
      trace(s, arc, { last: 'pointercancel' });
      assert.deepEqual([s.value, s.log], [50, ['slider-drag-start', 'input 57', 'input 59', 'input 60', 'input 56', 'input 50', 'slider-drag-end']]);
      assert.deepEqual([isSliderDragging(s), s.bubble.open], [false, false]);
    }
    const band = new Slider({ orientation: 'vertical' });
    trace(band, arc.map(([x, y]) => [y, x]), { last: 'pointercancel' });
    assert.deepEqual([band.value, band.log.at(-2), band.log.includes('change 50')], [50, 'input 50', false], 'a row that scrolls sideways');
  });

  test('up is more on a vertical slider, and left is more in a right-to-left page', () => {
    const { send } = rig();
    for (const [o, to] of [[{ orientation: 'vertical' }, { y: -20 }], [{ direction: 'rtl' }, { x: -20 }]]) {
      const s = new Slider(o);
      send('pointerdown', s);
      send('pointermove', s, to);
      assert.equal(s.value, 70, JSON.stringify(o));
    }
  });

  test('two fingers move two sliders; a second finger on one slider is ignored', () => {
    const { send } = rig();
    const [a, b] = [new Slider(), new Slider()];
    send('pointerdown', a, { id: 1 });
    send('pointerdown', b, { id: 2 });
    assert.equal(send('pointerdown', a, { id: 3 }), false);
    send('pointermove', a, { id: 1, x: 10 });
    send('pointermove', b, { id: 2, x: -20 });
    send('pointermove', a, { id: 3, x: 40 });
    send('pointerup', a, { id: 3, x: 40 });
    assert.deepEqual([a.value, b.value, isSliderDragging(a), isSliderDragging(b)], [60, 30, true, true]);
    send('pointerup', a, { id: 1, x: 10 });
    assert.deepEqual([isSliderDragging(a), isSliderDragging(b)], [false, true]);
  });

  test('stops moving a slider that is disabled meanwhile', () => {
    const { send } = rig();
    const s = new Slider();
    send('pointerdown', s);
    send('pointermove', s, { x: 10 });
    s.disabled = true;
    send('pointermove', s, { x: 30 });
    send('pointerup', s, { x: 30 });
    assert.deepEqual([s.value, s.log.at(-1), isSliderDragging(s)], [60, 'slider-drag-end', false]);
  });

  test('a cancelled drag keeps its value and says so', () => {
    const { send } = rig();
    const s = new Slider();
    send('pointerdown', s);
    send('pointermove', s, { x: 10 });
    send('pointercancel', s, { x: 0 });
    assert.deepEqual([s.value, s.log], [60, ['slider-drag-start', 'input 60', 'change 60', 'slider-drag-end']]);
  });

  test('a drag back to the first value ends without a change event', () => {
    const { send } = rig();
    const s = new Slider();
    send('pointerdown', s);
    send('pointermove', s, { x: 10 });
    send('pointermove', s, { x: 0 });
    send('pointerup', s, { x: 0 });
    assert.deepEqual(s.log, ['slider-drag-start', 'input 60', 'input 50', 'slider-drag-end']);
  });

  test('a tap sets the value under the finger where data-tap asks for it, and only there', () => {
    const { send } = rig();
    const tap = (s, x, y, up = { x, y }) => {
      send('pointerdown', s, { x, y });
      send('pointerup', s, up);
      return [s.value, ...s.log];
    };
    assert.deepEqual(tap(new Slider(), 80, 20), [50]);
    assert.deepEqual(tap(new Slider({ tap: 'set' }), 80, 20), [80, 'input 80', 'change 80']);
    assert.deepEqual(tap(new Slider({ tap: 'set', direction: 'rtl' }), 80, 20), [20, 'input 20', 'change 20']);
    assert.deepEqual(tap(new Slider({ tap: 'set', orientation: 'vertical' }), 80, 10), [90, 'input 90', 'change 90']);
    assert.deepEqual(tap(new Slider({ tap: 'set' }), 50, 20), [50], 'the same value again');
    assert.deepEqual(tap(new Slider({ tap: 'set' }), 80, 20, { x: 80, y: -10 }), [50], 'a finger that went away is no tap');
    const s = new Slider({ tap: 'set' });
    send('pointerdown', s, { x: 80, y: 20 });
    send('pointercancel', s, { x: 83, y: 25 });
    assert.deepEqual([s.value, s.log], [50, []], 'nor is one that the browser takes for a scroll');
  });

  test('a tap that rolls along the slider sets the value under the finger, but the thumb moves by those px', () => {
    const { trace } = rig();
    const roll = [[3, 1], [6, 1], [8, 2]];
    const s = new Slider({ tap: 'set' });
    trace(s, roll, { x: 80 });
    assert.deepEqual([s.value, s.log.slice(-3)], [88, ['input 88', 'change 88', 'slider-drag-end']]);
    assert.equal(s.log.filter((l) => l.startsWith('change')).length, 1);
    for (const [o, on, points] of [
      [{ tap: 'set' }, 'thumb', roll], // from the left edge of the thumb
      [{}, 'box', roll], // no tap here
      [{ tap: 'set' }, 'box', [[16, 0], [8, 0]]], // went too far for a tap
    ]) {
      const other = new Slider(o);
      trace(other, points, { x: 35, on: on === 'thumb' ? [other.nodes['[part~="thumb"]'], other.box] : [other.box] });
      assert.equal(other.value, 58, JSON.stringify([o, on, points]));
    }
  });

  test('a finger that stops the gliding page is no tap, but it may drag', () => {
    const { win, send, trace } = rig();
    win.dispatchEvent(new Event('scroll'));
    const now = performance.now();
    const s = new Slider({ tap: 'set' });
    trace(s, [], { x: 80, time: now + 60 });
    assert.deepEqual([s.value, s.log], [50, []]);
    trace(s, [[20, 0]], { x: 60, time: now + 60 });
    assert.equal(s.value, 70);
    trace(s, [], { x: 80, time: now + 200 });
    assert.equal(s.value, 80);
  });

  test('is a press beside the slider for the rest of the page, which closes an open menu', () => {
    const { send, page } = rig();
    const s = new Slider();
    send('pointerdown', s, { id: 7 });
    send('pointerdown', s, { id: 8, on: [s.hint, s.box] });
    send('pointerdown', s, { id: 9, pointerType: 'mouse' });
    assert.deepEqual(page.presses, ['pointerdown touch 7 true', 'pointerdown touch 8 true']);
  });

  test('on the hint, the labels under the track or the label moves nothing, and the kit does not jump either', () => {
    const { send } = rig();
    const s = new Slider({ tap: 'set' });
    for (const on of [[s.hint, s.box], [{ id: 'references' }, s.box], [{ id: 'label' }]]) {
      assert.equal(send('pointerdown', s, { on }), false);
      send('pointermove', s, { on, x: 30 });
      send('pointerup', s, { on, x: 0 });
    }
    assert.deepEqual([s.writes, s.log], [0, []]);
  });
});

describe('what stays with the kit', () => {
  test('the mouse', () => {
    const { send } = rig();
    const s = new Slider({ tap: 'set' });
    for (const type of ['pointerdown', 'pointermove', 'pointerup']) {
      assert.equal(send(type, s, { x: 90, pointerType: 'mouse' }), true, type);
    }
    assert.equal(s.writes, 0);
  });

  test('a pen is a finger, and selects no text as it drags', () => {
    const { send, page } = rig();
    const s = new Slider();
    assert.equal(send('pointerdown', s, { pointerType: 'pen' }), false);
    send('pointermove', s, { x: 10, pointerType: 'pen' });
    assert.deepEqual([s.value, page.cleared], [60, 1]);
  });

  test('a disabled slider, other elements, and everything after off()', () => {
    const { send, off } = rig();
    const s = new Slider({ disabled: true });
    assert.equal(send('pointerdown', s), true);
    send('pointermove', s, { x: 30 });
    assert.equal(s.writes, 0);
    assert.equal(send('pointerdown', null, { on: [{ localName: 'button' }] }), true);
    off();
    assert.equal(send('pointerdown', new Slider()), true);
  });

  test('a slider whose inner nodes have other names, with one warning', (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    const { send } = rig();
    for (const lacks of ['[part~="slider"]', '[id="track"][part~="track"]', '[part~="thumb"]', '[id="hint"]']) {
      const s = new Slider({ lacks });
      assert.equal(send('pointerdown', s, { on: [{ id: 'thumb' }] }), true, lacks);
      assert.equal(send('touchstart', s, { on: [{ id: 'thumb' }] }), true, lacks);
      send('pointermove', s, { x: 30 });
      assert.equal(s.writes, 0, lacks);
    }
    assert.equal(warn.mock.callCount(), 1);
  });
});

test('onStep: whole steps from min, never above the last one, without rounding noise', () => {
  assert.equal(onStep({ min: -60, max: 6, step: 0.5 }, -12.3), -12.5);
  assert.equal(onStep({ min: 0.1, max: 5, step: 0.1 }, 0.31), 0.3);
  assert.equal(onStep({ min: 0, max: 1.05, step: 0.1 }, 3), 1);
  assert.equal(onStep({ min: 10, max: 1000, step: 10 }, -4), 10);
});

test('isSliderDragging: the mark of a finger, else the state of the kit, else no', () => {
  const s = new Slider();
  assert.equal(isSliderDragging(s), false, 'a browser without :state()');
  s.kitDrags = true;
  assert.equal(isSliderDragging(s), true);
  s.kitDrags = false;
  assert.equal(isSliderDragging(s), false);
});

test('lastInput and html[data-by-touch] follow pointers and keys', () => {
  let marked = false;
  const win = Object.assign(new EventTarget(), {
    document: { documentElement: { toggleAttribute: (name, on) => { assert.equal(name, 'data-by-touch'); marked = on; } } },
  });
  const off = installInputMode(win);
  const press = (type, pointerType) => {
    win.dispatchEvent(Object.assign(new Event(type), { pointerType }));
    return [lastInput(), marked];
  };
  assert.equal(lastInput(), 'mouse');
  assert.deepEqual(press('pointerdown', 'touch'), ['touch', true]);
  assert.deepEqual(press('keydown'), ['key', false]);
  assert.deepEqual(press('pointerdown', 'pen'), ['pen', false]);
  assert.deepEqual(press('pointerdown', 'mouse'), ['mouse', false]);
  off();
  assert.deepEqual(press('pointerdown', 'touch'), ['mouse', false]);
});
