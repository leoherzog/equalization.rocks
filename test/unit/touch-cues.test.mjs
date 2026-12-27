// Unit tests for cues on touch devices (ARCHITECTURE.md §2.12, §9.1, §9.3, §11.4): fingers on the cue buttons, the
// keys of page-turner pedals, who gets a key after a touch, and the texts of the Footswitch view on a phone.
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { CUES } from '../../js/contracts/events.js';
import { DEFAULT_BINDINGS, PAGE_TURNER_BINDINGS, defaultBindings, setupLine } from '../../js/input/default-bindings.js';
import { FootswitchManager, STORAGE_KEY } from '../../js/input/footswitch-manager.js';
import { REFUSED_KEY, createFootswitchService, missingText } from '../../js/input/footswitch-service.js';
import { hidSystemReason } from '../../js/input/sources/hid.js';
import { attachKeyboard } from '../../js/input/sources/keyboard.js';
import { CUE_BUTTON, attachScreenButtons } from '../../js/input/sources/screen.js';
import { ownsKeys } from '../../js/ui/key-target.js';
import { setDevice } from '../../shared/device.js';

const INPUTS = ['touch', 'pen', 'mouse', 'key'];

const mapStorage = (bindings) => {
  const m = new Map(bindings ? [[STORAGE_KEY, JSON.stringify({ version: 1, holdMs: 450, bindings })]] : []);
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v) };
};
const record = (mgr) => {
  const cues = [];
  mgr.addEventListener('cue', (e) => cues.push([e.detail.cue, e.detail.phase, e.detail.time]));
  return cues;
};
/** The keys of each cue, as { next: ['PageDown', …], … }. */
const keysOf = (bindings) => Object.fromEntries(CUES.map((cue) => [cue,
  bindings.filter((b) => b.source === 'keyboard' && (b.tap === cue || b.hold === cue)).map((b) => b.control.slice(4))]));

/** An event with these fields, sent to `target`; returns it. */
function send(target, type, fields) {
  const e = new Event(type, { cancelable: true });
  for (const [name, value] of Object.entries(fields)) Object.defineProperty(e, name, { value });
  target.dispatchEvent(e);
  return e;
}

// ---- elements as the key tests see them, innermost first ----

const el = (localName, attrs = {}) => ({
  nodeType: 1, localName, ...attrs, getAttribute: (k) => attrs[k] ?? null, hasAttribute: (k) => k in attrs, closest: () => null,
});
const PATHS = {
  slider: [el('div', { role: 'slider' }), el('wa-slider')],
  button: [el('button', { type: 'button' }), el('wa-button')],
  switch: [el('input', { type: 'checkbox', role: 'switch' }), el('wa-switch')],
  tab: [el('wa-tab', { role: 'tab' })],
  'closed select': [el('input', { type: 'text', role: 'combobox' }), el('wa-select', { open: false })],
  'open select': [el('input', { type: 'text', role: 'combobox' }), el('wa-select', { open: true })],
  'closed menu': [el('button', { type: 'button' }), el('wa-button'), el('wa-dropdown', { open: false })],
  'open menu': [el('button', { type: 'button' }), el('wa-button'), el('wa-dropdown', { open: true })],
  'text field': [el('input', { type: 'search' }), el('wa-input')],
  'number field': [el('input', { type: 'number' }), el('wa-number-input')],
  page: [el('body')],
};
const composed = (name) => ({ composedPath: () => PATHS[name], target: PATHS[name].at(-1) });

describe('screen: a finger gives its cue on release', () => {
  /** A cue button of 100 × 50 px at 10, 10, and the pointer events on it. */
  function screen() {
    const root = new EventTarget();
    const mgr = new FootswitchManager({ storage: mapStorage() });
    attachScreenButtons(mgr, root);
    const button = (cue) => ({
      dataset: { cue }, disabled: false, closest(sel) { return sel === CUE_BUTTON ? this : null; },
      getBoundingClientRect: () => ({ left: 10, right: 110, top: 10, bottom: 60 }),
    });
    const pointer = (type, target, timeStamp, fields) => send(root, type, {
      target, timeStamp, button: 0, isPrimary: true, pointerId: 1, pointerType: 'touch', clientX: 50, clientY: 40, ...fields,
    });
    const click = (target, timeStamp, detail = 1) => send(root, 'click', { target, timeStamp, detail });
    return { cues: record(mgr), next: button('next'), again: button('again'), pointer, click };
  }

  for (const pointerType of ['touch', 'pen']) {
    test(`${pointerType}: nothing on the way down; one cue on release, with the time of the press`, () => {
      const { cues, next, pointer, click } = screen();
      pointer('pointerdown', next, 1000, { pointerType });
      assert.deepEqual(cues, []);
      pointer('pointerup', next, 1080, { pointerType });
      click(next, 1120);                                 // the browser sends it after every tap
      assert.deepEqual(cues, [['next', 'tap', 1000]]);
    });
  }

  test('a finger that leaves the button, or that starts to scroll the page, gives none', () => {
    const { cues, next, pointer } = screen();
    pointer('pointerdown', next, 1000);
    pointer('pointerup', next, 1200, { clientY: 160 });
    pointer('pointerdown', next, 2000);
    pointer('pointercancel', next, 2050);
    pointer('pointerup', next, 2060);
    assert.deepEqual(cues, []);
    pointer('pointerdown', next, 3000);
    pointer('pointerup', next, 3100, { clientX: 109, clientY: 12 });
    assert.deepEqual(cues, [['next', 'tap', 3000]], 'still inside, at the edge');
  });

  test('a second finger works while the first one rests on the glass, or on another button', () => {
    const { cues, next, again, pointer } = screen();
    pointer('pointerdown', { closest: () => null }, 900);
    pointer('pointerdown', next, 1000, { pointerId: 2, isPrimary: false });
    pointer('pointerup', next, 1050, { pointerId: 2, isPrimary: false });
    assert.deepEqual(cues, [['next', 'tap', 1000]]);
    pointer('pointerdown', again, 2000, { pointerId: 3 });
    pointer('pointerdown', next, 2100, { pointerId: 4, isPrimary: false });
    pointer('pointerup', next, 2150, { pointerId: 4, isPrimary: false });
    pointer('pointerup', again, 2900, { pointerId: 3 });
    assert.deepEqual(cues.slice(1), [['next', 'tap', 2100], ['again', 'tap', 2000]]);
  });

  test('two fingers that drum on one button: each gives its cue, with the time of its press', () => {
    /** The cues of two fingers on Again, down and up at these times. */
    const drum = ([downA, upA], [downB, upB]) => {
      const { cues, again, pointer } = screen();
      const touch = (type, time, pointerId) => ({ time, send: () => pointer(type, again, time, { pointerId, isPrimary: pointerId === 1 }) });
      [touch('pointerdown', downA, 1), touch('pointerup', upA, 1), touch('pointerdown', downB, 2), touch('pointerup', upB, 2)]
        .sort((a, b) => a.time - b.time).forEach((e) => e.send());
      return cues.map(([cue, , time]) => [cue, time]);
    };
    assert.deepEqual(drum([1000, 1150], [1100, 1200]), [['again', 1000], ['again', 1100]], 'overlapping');
    assert.deepEqual(drum([1000, 1150], [1160, 1230]), [['again', 1000], ['again', 1160]], 'one lands as the other lifts');
    assert.deepEqual(drum([1000, 1200], [1100, 1190]), [['again', 1100], ['again', 1000]], 'the second lifts first');
  });

  test('a click without detail that a screen reader sends right after its tap is no second cue', () => {
    const { cues, next, pointer, click } = screen();
    pointer('pointerdown', next, 1000);
    pointer('pointerup', next, 1001);
    click(next, 1002, 0);
    assert.deepEqual(cues, [['next', 'tap', 1000]]);
  });

  test('the mouse gives its cue on the way down, wherever it lets go', () => {
    const { cues, next, pointer } = screen();
    pointer('pointerdown', next, 1000, { pointerType: 'mouse' });
    assert.deepEqual(cues, [['next', 'tap', 1000]]);
    pointer('pointerup', next, 1100, { pointerType: 'mouse', clientY: 500 });
    pointer('pointerdown', next, 2000, { pointerType: 'mouse', button: 2 });
    assert.equal(cues.length, 1);
  });
});

describe('the keys of a page turner', () => {
  const TODAY = { again: ['PageUp'], next: ['PageDown'], out: ['End'], vamp: ['KeyV'], 'tap-tempo': ['KeyT'] };
  const WITH_ARROWS = { ...TODAY, again: ['PageUp', 'ArrowLeft', 'ArrowUp'], next: ['PageDown', 'ArrowRight', 'ArrowDown'] };
  const some = (keys) => Object.fromEntries(Object.entries(keys).filter(([, codes]) => codes.length));
  /** The service on a page whose main pointer is a finger, or not. */
  const service = (t, coarse, storage = mapStorage()) => {
    t.after(() => { delete globalThis.matchMedia; });
    globalThis.matchMedia = (query) => ({ matches: query === '(pointer: coarse)' && coarse, addEventListener() {}, removeEventListener() {} });
    return createFootswitchService({ bus: new EventTarget() }, { storage, nav: {}, win: null, doc: null });
  };

  test('nothing saved: the arrows are cue keys on a touch device only', (t) => {
    assert.deepEqual(some(keysOf(service(t, false).manager.bindings)), TODAY);
    assert.deepEqual(some(keysOf(service(t, true).manager.bindings)), WITH_ARROWS);
    assert.equal(defaultBindings({ touch: false }), DEFAULT_BINDINGS);
  });

  test('saved bindings are never changed, also an empty list', (t) => {
    const saved = defaultBindings({ touch: false }).filter((b) => b.control === 'key:PageDown');
    assert.deepEqual(some(keysOf(service(t, true, mapStorage(saved)).manager.bindings)), { next: ['PageDown'] });
    assert.deepEqual(some(keysOf(service(t, true, mapStorage([])).manager.bindings)), {});
  });

  test('pagePreset() sets the same keys on any device, takes them from other cues, keeps the rest and is saved', (t) => {
    const storage = mapStorage();
    const svc = service(t, false, storage);
    svc.pagePreset();
    assert.deepEqual(some(keysOf(svc.manager.bindings)), WITH_ARROWS);
    svc.manager.bind([{ ...PAGE_TURNER_BINDINGS[2], tap: 'out' }]);
    svc.clear('next');
    svc.pagePreset();
    assert.deepEqual(some(keysOf(svc.manager.bindings)), WITH_ARROWS);
    svc.pagePreset();
    assert.deepEqual(some(keysOf(new FootswitchManager({ storage }).bindings)), WITH_ARROWS, 'saved, each key once');
    assert.equal(svc.manager.bindingsFor('next', { includeFixed: true }).filter((b) => b.source === 'screen').length, 1);
  });
});

describe('ownsKeys: who gets a key', () => {
  const ALWAYS = ['open select', 'open menu', 'text field', 'number field'];
  for (const name of Object.keys(PATHS)) {
    test(name, () => {
      for (const lastInput of INPUTS) {
        const touched = lastInput === 'touch' || lastInput === 'pen';
        assert.equal(ownsKeys(composed(name), { lastInput }), ALWAYS.includes(name) || !touched, `after ${lastInput}`);
      }
    });
  }
});

describe('keyboard: a pedal after a touch', () => {
  /** A window with the keyboard source, the arrows bound, and the focus on one of PATHS. */
  function keyboard(bindings = defaultBindings({ touch: true })) {
    const win = new EventTarget();
    const mgr = new FootswitchManager({ storage: mapStorage(), defaults: bindings });
    let refused = 0;
    attachKeyboard(mgr, { target: win, doc: new EventTarget(), onRefused: () => { refused++; } });
    let time = 0;
    const press = (pointerType) => send(win, 'pointerdown', { pointerType });
    /** A keydown on the focused control: did it become a cue, and was it kept from the control? */
    const down = (code, on, repeat = false) => {
      let kept = false;
      const e = send(win, 'keydown', {
        code, key: code, repeat, timeStamp: time += 50, ...composed(on), stopPropagation: () => { kept = true; },
      });
      return { cue: e.defaultPrevented, kept };
    };
    const up = (code, on) => send(win, 'keyup', { code, key: code, timeStamp: time += 50, ...composed(on) });
    const key = (code, on = 'page') => {
      const result = down(code, on);
      up(code, on);
      return result;
    };
    return { mgr, cues: record(mgr), press, down, key, refused: () => refused };
  }

  test('after a finger the arrows and PageDown go to the cue and not to the slider, the button or the select', () => {
    const { cues, press, key } = keyboard();
    press('touch');
    for (const on of ['slider', 'closed select', 'button', 'tab']) {
      for (const code of ['ArrowRight', 'PageDown']) assert.deepEqual(key(code, on), { cue: true, kept: true }, `${code} on a ${on}`);
    }
    assert.deepEqual(cues.map((c) => c[0]), Array(8).fill('next'));
  });

  test('a key that assistive technology sends to a slider moves the slider; one of a pedal goes to the focus', () => {
    const { cues, press, key } = keyboard();
    const [thumb, slider] = PATHS.slider;
    const body = PATHS.page[0];
    const page = { activeElement: body };
    thumb.ownerDocument = page;
    body.ownerDocument = page;
    press('touch');
    try {
      assert.deepEqual(key('ArrowRight', 'slider'), { cue: false, kept: false });
      assert.deepEqual(key('ArrowRight', 'page'), { cue: true, kept: true });
      page.activeElement = { ...slider, shadowRoot: { activeElement: thumb } };
      assert.deepEqual(key('ArrowRight', 'slider'), { cue: true, kept: true });
      assert.equal(cues.length, 2);
    } finally {
      delete thumb.ownerDocument;
      delete body.ownerDocument;
    }
  });

  test('an auto-repeat of such a key stays away from the slider too', () => {
    const { cues, press, down } = keyboard();
    press('touch');
    down('ArrowRight', 'slider');
    assert.deepEqual(down('ArrowRight', 'slider', true), { cue: true, kept: true });
    assert.equal(cues.length, 1);
  });

  test('after the mouse, or when Tab moved the focus, the control keeps its keys', () => {
    const { cues, press, key } = keyboard();
    press('mouse');
    assert.deepEqual(key('ArrowRight', 'slider'), { cue: false, kept: false });
    assert.deepEqual(key('PageDown', 'closed select'), { cue: false, kept: false });
    press('touch');
    key('Tab', 'button');
    assert.deepEqual(key('ArrowRight', 'slider'), { cue: false, kept: false });
    assert.deepEqual(cues, []);
    assert.deepEqual(key('PageDown', 'button'), { cue: true, kept: false }, 'a button does not use PageDown');
  });

  test('a text field and an open list keep every key, whatever came last', () => {
    const { cues, press, key } = keyboard();
    for (const pointerType of ['touch', 'pen', 'mouse']) {
      press(pointerType);
      for (const on of ['text field', 'number field', 'open select', 'open menu']) {
        for (const code of ['ArrowLeft', 'PageDown', 'KeyT']) assert.equal(key(code, on).cue, false, `${code} in the ${on}`);
      }
    }
    assert.deepEqual(cues, []);
  });

  test('learn takes Space and Enter once no button has the focus, and a volume key is refused', async () => {
    for (const code of ['Space', 'Enter']) {
      const { mgr, key, refused } = keyboard();
      const learned = mgr.learn('next');
      for (const volume of ['AudioVolumeUp', 'VolumeDown']) assert.equal(key(volume).cue, false, `${volume} still does its work`);
      assert.equal(refused(), 2);
      assert.equal(mgr.learning, true, 'the learn waits on');
      assert.equal(key(code).cue, true);
      assert.equal((await learned).binding.control, `key:${code}`);
    }
  });

  test('a volume key during a learn: the service says so and the learn waits on', async () => {
    const said = [];
    const win = new EventTarget();
    const doc = Object.assign(new EventTarget(), { getElementById: (id) => (id === 'footswitch' ? { hidden: false } : null) });
    const svc = createFootswitchService({ bus: new EventTarget(), announce: (m) => said.push(m) }, { storage: mapStorage(), nav: {}, win, doc, active: () => true });
    svc.start();
    const learned = svc.learn('next');
    send(win, 'keydown', { code: 'AudioVolumeUp', key: 'AudioVolumeUp', timeStamp: 1, ...composed('page') });
    assert.deepEqual(said, ['This key is not available to web pages.']);
    assert.equal(svc.learnState.stage, 'refused');
    svc.cancelLearn();
    await assert.rejects(learned, { name: 'AbortError' });
    svc.stop();
  });
});

describe('Vamp on a pedal that types its key in one go', () => {
  const vamp = (code, source = 'keyboard') => ({ source, deviceKey: source, control: `${source === 'keyboard' ? 'key' : 'note'}:${code}`, tap: null, hold: 'vamp' });
  /** One press of `ms` on the mocked clock. */
  function press(t, binding, ms) {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const mgr = new FootswitchManager({ storage: mapStorage([binding]) });
    const cues = record(mgr);
    const ev = { source: binding.source, deviceKey: binding.deviceKey, control: binding.control, value: 1 };
    mgr.ingest({ ...ev, pressed: true, time: 1000 });
    t.mock.timers.tick(ms);
    mgr.ingest({ ...ev, pressed: false, time: 1000 + ms });
    t.mock.timers.tick(100);
    return cues;
  }

  test('released within 40 ms: one tap, which toggles', (t) => {
    assert.deepEqual(press(t, vamp('KeyH'), 2), [['vamp', 'tap', 1000]]);
  });
  test('just under 40 ms is still a tap', (t) => {
    assert.deepEqual(press(t, vamp('KeyH'), 39), [['vamp', 'tap', 1000]]);
  });
  test('held longer: a hold with the time of the press', (t) => {
    assert.deepEqual(press(t, vamp('KeyH'), 60), [['vamp', 'hold-start', 1000], ['vamp', 'hold-end', 1060]]);
  });
  test('V keeps "while held", however short', (t) => {
    assert.deepEqual(press(t, vamp('KeyV'), 30), [['vamp', 'hold-start', 1000], ['vamp', 'hold-end', 1030]]);
  });
  test('a MIDI pedal starts its hold at once', (t) => {
    assert.deepEqual(press(t, vamp('1:60', 'midi'), 30), [['vamp', 'hold-start', 1000], ['vamp', 'hold-end', 1030]]);
  });
  test('a release that a busy page sees before its own timer is still a hold', () => {
    const mgr = new FootswitchManager({ storage: mapStorage([vamp('KeyH')]) });
    const cues = record(mgr);
    const ev = { source: 'keyboard', deviceKey: 'keyboard', control: 'key:KeyH', value: 1 };
    mgr.ingest({ ...ev, pressed: true, time: 1000 });
    mgr.ingest({ ...ev, pressed: false, time: 1500 });
    assert.deepEqual(cues, [['vamp', 'hold-start', 1000], ['vamp', 'hold-end', 1500]]);
  });
});

describe('texts for a phone', () => {
  const input = (source, control) => ({ source, deviceKey: source, control, value: 1, pressed: true, time: 0 });
  const NOTHING = "Nothing arrived. Press the pedal's mode switch and try again.";

  test('Set up a pedal: the last input with its cue, or what to try', () => {
    assert.equal(setupLine({}), 'Last input: none yet');
    assert.equal(setupLine({ input: input('keyboard', 'key:ArrowRight'), cue: 'next' }), 'Last input: ArrowRight, Next');
    assert.equal(setupLine({ input: input('midi', 'note:1:60'), cue: 'again', late: true }), 'Last input: Note 60 · ch 1, Again');
    assert.match(setupLine({ input: input('keyboard', 'key:Enter') }), /^Last input: Enter, no cue\. Choose Learn/);
    assert.equal(setupLine({ input: input('keyboard', 'key:Space') }), 'Last input: Space, Play / pause. Choose Learn beside a cue to change it.');
    assert.equal(setupLine({ input: input('keyboard', 'key:Space'), cue: 'next' }), 'Last input: Space, Next');
    assert.equal(setupLine({ late: true }), NOTHING);
    assert.equal(setupLine({ late: true, webkit: true }),
      `${NOTHING} Since iOS 18.4 a pedal that also sends MIDI may send no keys: turn its MIDI off, or choose its keyboard-only mode.`);
  });

  test('the sentence for missing APIs names what is missing', () => {
    assert.equal(missingText(['midi', 'ble-midi', 'hid', 'usb']), 'This browser cannot connect MIDI, Bluetooth, HID or USB pedals. Pedals that type keys work.');
    assert.equal(missingText(['ble-midi', 'hid']), 'This browser cannot connect Bluetooth or HID pedals. Pedals that type keys work.');
    assert.equal(missingText(['hid']), 'This browser cannot connect HID pedals. Pedals that type keys work.');
    assert.equal(REFUSED_KEY, 'This key is not available to web pages.');
  });

  /** Chrome's navigator on a system. */
  const chrome = (platform, platformVersion) => ({
    requestMIDIAccess() {}, hid: { requestDevice() {} }, usb: { requestDevice() {} }, bluetooth: { requestDevice() {} },
    userAgentData: { platform, getHighEntropyValues: async (names) => (assert.deepEqual(names, ['platformVersion']), { platformVersion }) },
  });

  test('HID pedals wait for Android 17', async () => {
    assert.equal(await hidSystemReason(chrome('Android', '16.0.0')), 'Android can use these pedals from version 17 on.');
    assert.equal(await hidSystemReason(chrome('Android', '17.0.0')), null);
    assert.equal(await hidSystemReason(chrome('Android', '')), null, 'unknown: the user may try');
    assert.equal(await hidSystemReason(chrome('macOS', '15.0.0')), null);
    assert.equal(await hidSystemReason({}), null);
    const svc = createFootswitchService({ bus: new EventTarget() }, { storage: mapStorage(), nav: chrome('Android', '16.0.0'), win: null, doc: null });
    const { hid, usb } = await svc.availability();
    assert.deepEqual([hid.available, usb.available], [false, true]);
  });

  afterEach(() => setDevice(null));

  test('the MIDI hint on Android sends Bluetooth pedals to the next button', () => {
    const hint = () => createFootswitchService({ bus: new EventTarget() }, { storage: mapStorage(), nav: chrome('Android', '16'), win: null, doc: null }).syncAvailability('midi').hint;
    setDevice(/** @type {any} */ ({ android: true }));
    assert.equal(hint(), 'MIDI: for USB-MIDI pedals. For Bluetooth MIDI use the next button.');
    setDevice(/** @type {any} */ ({ android: false }));
    assert.match(hint(), /Audio MIDI Setup/);
  });
});
