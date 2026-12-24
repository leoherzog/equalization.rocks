// Unit tests for js/input/footswitch-manager.js ([IN §7] cases plus the three §2.12 changes), the
// default bindings, the keyboard and on-screen sources, and the footswitch service's bus/store wiring
// (ARCHITECTURE.md §2.12, §9.3, §12 N1). Timers and the clock are simulated.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { FootswitchManager, HOLD_MS_RANGE, LATCH_WINDOW_MS, STORAGE_KEY, latchEligible, normalizeBinding } from '../../js/input/footswitch-manager.js';
import {
  DEFAULT_BINDINGS, KEYBOARD_DEFAULTS, SCREEN_BINDINGS, actionOptions, describeBinding, describeControl, describeEvent, keyLabel,
} from '../../js/input/default-bindings.js';
import { attachKeyboard, controlUsesKey, decideKey, dialogOpen, isEditable } from '../../js/input/sources/keyboard.js';
import { attachScreenButtons, CUE_BUTTON } from '../../js/input/sources/screen.js';
import { BUILTIN_DEVICES, createFootswitchService, toBusCue } from '../../js/input/footswitch-service.js';
import { CUES, EV } from '../../js/contracts/events.js';
import { LS, TIMING } from '../../js/contracts/constants.js';

class FakeClock {
  now = 0;
  #q = [];
  #id = 0;
  setTimeout = (fn, ms) => { const id = ++this.#id; this.#q.push({ id, at: this.now + Math.max(0, ms), fn }); return id; };
  clearTimeout = (id) => { this.#q = this.#q.filter((t) => t.id !== id); };
  get pending() { return this.#q.length; }
  advance(ms) {
    const end = this.now + ms;
    for (;;) {
      this.#q.sort((a, b) => a.at - b.at || a.id - b.id);
      const t = this.#q[0];
      if (!t || t.at > end) break;
      this.#q.shift();
      this.now = t.at;
      t.fn();
    }
    this.now = end;
  }
}
const flush = async (n = 3) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const mapStorage = (init) => {
  const m = new Map(init ? [[STORAGE_KEY, JSON.stringify(init)]] : []);
  return { map: m, writes: 0, getItem(k) { return m.has(k) ? m.get(k) : null; }, setItem(k, v) { this.writes++; m.set(k, String(v)); } };
};

/** A manager with a fake clock, the given bindings and a cue recorder. */
function setup(bindings = [], opts = {}) {
  const clock = new FakeClock();
  const storage = opts.storage ?? mapStorage({ version: 1, holdMs: 450, bindings });
  const mgr = new FootswitchManager({ storage, now: () => clock.now, timers: clock, ...opts.mgr });
  const cues = [];
  const raws = [];
  mgr.addEventListener('cue', (e) => cues.push(e.detail));
  mgr.addEventListener('raw', (e) => raws.push(e.detail));
  /** ingest at the clock's current time (advance first) */
  const send = (ev) => mgr.ingest({ deviceName: 'Dev', value: ev.pressed ? 127 : 0, time: clock.now, ...ev });
  const at = (ms, ev) => { clock.advance(ms - clock.now); send(ev); };
  const seen = () => cues.map((c) => [c.cue, c.phase, c.time]);
  return { clock, storage, mgr, cues, raws, send, at, seen };
}
const cc = (pressed, n = 80) => ({ source: 'midi', deviceKey: 'midi:Acme:FS', control: `cc:1:${n}`, pressed });
const key = (code, pressed) => ({ source: 'keyboard', deviceKey: 'keyboard', control: `key:${code}`, pressed });
const B = (source, deviceKey, control, tap, hold = null, extra = {}) => ({ id: `${source}:${deviceKey}:${control}`, source, deviceKey, control, tap, hold, ...extra });
const CC80 = (tap, hold = null, extra) => B('midi', 'midi:Acme:FS', 'cc:1:80', tap, hold, extra);

describe('FootswitchManager: debounce and taps [IN §7]', () => {
  test('4 ms chatter (127/0/127) collapses to one tap', () => {
    const { at, seen, clock } = setup([CC80('next')]);
    at(0, cc(true));
    at(2, cc(false));
    at(4, cc(true));
    clock.advance(100);
    at(200, cc(false));
    clock.advance(100);
    assert.deepEqual(seen(), [['next', 'tap', 0]]);
  });

  test('a 15 ms tap registers (tap-only fires on press; both-cue fires the tap on release)', () => {
    const a = setup([CC80('next')]);
    a.at(0, cc(true));
    a.at(15, cc(false));
    a.clock.advance(100);
    assert.deepEqual(a.seen(), [['next', 'tap', 0]]);
    const b = setup([CC80('next', 'vamp')]);
    b.at(0, cc(true));
    b.at(15, cc(false));                                 // inside the 25 ms window: re-checked at 25
    b.clock.advance(100);
    assert.deepEqual(b.seen(), [['next', 'tap', TIMING.debounceMs]]);
  });

  test('repeated identical states are dropped (key repeat, CC streams)', () => {
    const { at, seen, clock } = setup([CC80('next')]);
    at(0, cc(true));
    at(50, cc(true));
    at(60, cc(true));
    clock.advance(500);
    assert.deepEqual(seen(), [['next', 'tap', 0]]);
  });

  test('every ingest is reported as raw, bound or not', () => {
    const { send, raws } = setup([]);
    send(cc(true, 1));
    send(cc(false, 1));
    assert.deepEqual(raws.map((r) => [r.control, r.pressed]), [['cc:1:1', true], ['cc:1:1', false]]);
  });
});

describe('FootswitchManager: hold rules (§2.12 change 2)', () => {
  test('both tap and hold: short press → tap on release, long press → hold-start at 450 ms and hold-end on release', () => {
    const { at, seen, clock } = setup([CC80('next', 'vamp')]);
    at(0, cc(true));
    at(200, cc(false));
    at(1000, cc(true));
    clock.advance(449);
    assert.deepEqual(seen(), [['next', 'tap', 200]], 'nothing at 449 ms');
    clock.advance(1);
    assert.deepEqual(seen().at(-1), ['vamp', 'hold-start', 1450]);
    at(3000, cc(false));
    assert.deepEqual(seen(), [['next', 'tap', 200], ['vamp', 'hold-start', 1450], ['vamp', 'hold-end', 3000]]);
  });

  test('hold-only binding: hold-start on the settled press (no 450 ms wait), hold-end on release', () => {
    const { at, seen, cues } = setup([B('keyboard', 'keyboard', 'key:KeyV', null, 'vamp')]);
    at(100, key('KeyV', true));
    assert.deepEqual(seen(), [['vamp', 'hold-start', 100]], 'fired synchronously on the press');
    at(130, key('KeyV', false));
    assert.deepEqual(seen(), [['vamp', 'hold-start', 100], ['vamp', 'hold-end', 130]]);
    assert.equal(cues[0].source, 'keyboard');
    // A hold-only press that is released within the debounce window still ends (at the settle time).
    const s = setup([B('keyboard', 'keyboard', 'key:KeyV', null, 'vamp')]);
    s.at(0, key('KeyV', true));
    s.at(10, key('KeyV', false));
    s.clock.advance(50);
    assert.deepEqual(s.seen(), [['vamp', 'hold-start', 0], ['vamp', 'hold-end', 25]]);
  });

  test('a non-vamp cue bound only to a long press fires when the hold threshold is reached, not on the press', () => {
    // Architect decision (N2): "Long press" of next/out/… waits for holdMs; vamp keeps hold-start on the press.
    const { at, seen, clock, cues } = setup([B('keyboard', 'keyboard', 'key:KeyK', null, 'out'), CC80(null, 'next')]);
    at(100, key('KeyK', true));
    assert.deepEqual(seen(), [], 'nothing on the press');
    clock.advance(449);
    assert.deepEqual(seen(), [], 'nothing at 449 ms');
    clock.advance(1);
    assert.deepEqual(seen(), [['out', 'hold-start', 550]], 'hold-start at press + holdMs');
    at(800, key('KeyK', false));
    assert.deepEqual(seen(), [['out', 'hold-start', 550], ['out', 'hold-end', 800]]);
    assert.deepEqual(toBusCue(cues[0]), { cue: 'out', phase: 'tap', time: 550, source: 'keyboard', deviceKey: 'keyboard' }, 'the bus tap comes at the threshold');
    assert.equal(toBusCue(cues[1]), null);
    // A short long-press fires nothing at all (a 40 ms press of K, as the verifier measured).
    at(2000, key('KeyK', true));
    at(2040, key('KeyK', false));
    clock.advance(1000);
    assert.equal(seen().length, 2, `a short press fired ${JSON.stringify(seen().slice(2))}`);
    // The same for a pedal (MIDI CC), and the vamp hold-only rule is unchanged.
    at(5000, cc(true));
    clock.advance(450);
    at(6000, cc(false));
    assert.deepEqual(seen().slice(2), [['next', 'hold-start', 5450], ['next', 'hold-end', 6000]]);
    const v = setup([B('keyboard', 'keyboard', 'key:KeyV', null, 'vamp')]);
    v.at(100, key('KeyV', true));
    assert.deepEqual(v.seen(), [['vamp', 'hold-start', 100]]);
  });

  test('hold-start of a hold-only binding is debounced like any press (chatter → one hold)', () => {
    const { at, seen, clock } = setup([B('keyboard', 'keyboard', 'key:KeyV', null, 'vamp')]);
    at(0, key('KeyV', true));
    at(3, key('KeyV', false));
    at(6, key('KeyV', true));
    clock.advance(100);
    assert.deepEqual(seen(), [['vamp', 'hold-start', 0]]);
  });

  test('the hold time follows holdMs (setHoldMs clamps to 200–1000 and saves)', () => {
    const { mgr, at, seen, clock, storage } = setup([CC80('next', 'out')]);
    assert.equal(mgr.setHoldMs(300), 300);
    assert.equal(JSON.parse(storage.map.get(STORAGE_KEY)).holdMs, 300);
    at(0, cc(true));
    clock.advance(300);
    assert.deepEqual(seen(), [['out', 'hold-start', 300]]);
    assert.equal(mgr.setHoldMs(5), HOLD_MS_RANGE[0]);
    assert.equal(mgr.setHoldMs(99999), HOLD_MS_RANGE[1]);
    assert.equal(mgr.setHoldMs(NaN), HOLD_MS_RANGE[1], 'invalid input keeps the value');
  });

  test('releaseAll ends a stuck hold (blur, disconnect) and leaves other devices alone', () => {
    const { mgr, at, seen, clock } = setup([CC80('next', 'vamp'), B('keyboard', 'keyboard', 'key:KeyV', null, 'vamp')]);
    at(0, cc(true));
    clock.advance(600);
    at(600, key('KeyV', true));
    assert.deepEqual(seen(), [['vamp', 'hold-start', 450], ['vamp', 'hold-start', 600]]);
    clock.advance(100);
    mgr.releaseAll((ev) => ev.source === 'midi');
    assert.deepEqual(seen().at(-1), ['vamp', 'hold-end', 700]);
    assert.equal(seen().length, 3, 'the keyboard hold is still held');
    mgr.releaseAll(() => true);
    assert.deepEqual(seen().at(-1), ['vamp', 'hold-end', 700]);
    assert.equal(seen().length, 4);
    mgr.releaseAll(() => true);
    assert.equal(seen().length, 4, 'nothing held: nothing happens');
  });
});

describe('FootswitchManager: triggers [IN §7]', { timeout: 10_000 }, () => {
  test('Program Change is a trigger: every message is a tap, debounced', () => {
    const { at, seen } = setup([B('midi', 'midi:Acme:FS', 'pc:1:5', 'next')]);
    const pc = { source: 'midi', deviceKey: 'midi:Acme:FS', control: 'pc:1:5', pressed: true, trigger: true };
    at(0, pc);
    at(10, pc);                                          // inside 25 ms: dropped
    at(100, pc);
    assert.deepEqual(seen(), [['next', 'tap', 0], ['next', 'tap', 100]]);
  });

  test('latching CC bound with trigger: 127 and 0 are both taps', () => {
    const { at, seen } = setup([CC80('vamp', null, { trigger: true })]);
    at(0, cc(true));
    at(5000, cc(false));
    at(9000, cc(true));
    assert.deepEqual(seen(), [['vamp', 'tap', 0], ['vamp', 'tap', 5000], ['vamp', 'tap', 9000]]);
  });

  test('a synthetic release never fires a trigger tap', async () => {
    const { mgr, at, seen, clock } = setup([]);
    const learned = mgr.learn('next');
    at(0, cc(true));                                     // pressed and never released: latched down
    await flush();
    clock.advance(2000);
    const r = await learned;
    assert.equal(r.trigger, true, 'no release in 1.5 s → trigger');
    mgr.releaseAll(() => true);                          // the latched-down state is released silently
    assert.deepEqual(seen(), []);
    at(3000, cc(false));                                 // the next real message is a tap
    assert.deepEqual(seen(), [['next', 'tap', 3000]]);
  });
});

describe('FootswitchManager: lookup', () => {
  test("a device's own binding wins over '*'; '*' matches any device; another device's binding does not", () => {
    const { send, seen } = setup([
      B('midi', '*', 'cc:1:80', 'again'),
      B('midi', 'midi:Acme:FS', 'cc:1:80', 'next'),
      B('ble-midi', 'ble-midi:FS', 'cc:1:81', 'out'),
    ]);
    send(cc(true));
    send({ ...cc(true), deviceKey: 'midi:Other' });
    send({ source: 'midi', deviceKey: 'midi:Acme:FS', control: 'cc:1:81', pressed: true });
    assert.deepEqual(seen().map((s) => s[0]), ['next', 'again']);
  });

  test('isBound and bindingsFor', () => {
    const { mgr } = setup([CC80('next'), B('keyboard', 'keyboard', 'key:KeyN', 'next')]);
    assert.equal(mgr.isBound('keyboard', 'key:KeyN', 'keyboard'), true);
    assert.equal(mgr.isBound('keyboard', 'key:KeyM', 'keyboard'), false);
    assert.equal(mgr.isBound('midi', 'cc:1:80'), true);
    assert.deepEqual(mgr.bindingsFor('next').map((b) => b.control), ['cc:1:80', 'key:KeyN'], 'screen bindings excluded');
    assert.deepEqual(mgr.bindingsFor('next', { includeFixed: true }).map((b) => b.control), ['cc:1:80', 'key:KeyN', 'cue:next']);
  });
});

describe('FootswitchManager: learn (§2.12 change 3)', { timeout: 10_000 }, () => {
  test('latchEligible: MIDI/BLE-MIDI CC and PC, HID, USB only', () => {
    assert.equal(latchEligible({ source: 'midi', control: 'cc:1:80' }), true);
    assert.equal(latchEligible({ source: 'ble-midi', control: 'pc:2:3' }), true);
    assert.equal(latchEligible({ source: 'hid', control: 'r0:b0:m1:v1' }), true);
    assert.equal(latchEligible({ source: 'usb', control: 'r1:b0:m1:v1' }), true);
    assert.equal(latchEligible({ source: 'midi', control: 'note:1:60' }), false);
    assert.equal(latchEligible({ source: 'keyboard', control: 'key:KeyN' }), false);
    assert.equal(latchEligible({ source: 'screen', control: 'cue:next' }), false);
  });

  test('learnNext resolves with the next press from any source (releases do not count)', async () => {
    const { mgr, at } = setup([]);
    const p = mgr.learnNext();
    assert.equal(mgr.learning, true);
    at(0, cc(false, 9));
    at(100, key('KeyN', true));
    const ev = await p;
    assert.equal(ev.control, 'key:KeyN');
    assert.equal(mgr.learning, false);
  });

  test('keyboard: no latch detection; a key held for 3 s during learn of a hold cue binds as a hold', async () => {
    const { mgr, at, seen, clock, storage } = setup([]);
    const p = mgr.learn('vamp', { mode: 'hold' });
    at(0, key('KeyH', true));
    const r = await p;                                   // resolves at the press: no 1.5 s wait
    assert.equal(clock.now, 0);
    assert.equal(r.trigger, false);
    assert.deepEqual({ ...r.binding }, { id: 'keyboard:keyboard:key:KeyH', source: 'keyboard', deviceKey: 'keyboard', control: 'key:KeyH', tap: null, hold: 'vamp' });
    clock.advance(3000);
    at(3000, key('KeyH', false));
    assert.deepEqual(seen(), [], 'the learned press fires neither hold-start nor hold-end');
    const stored = JSON.parse(storage.map.get(STORAGE_KEY)).bindings.find((b) => b.control === 'key:KeyH');
    assert.equal(stored.hold, 'vamp');
    assert.equal(stored.trigger, undefined);
    at(4000, key('KeyH', true));
    at(4500, key('KeyH', false));
    assert.deepEqual(seen(), [['vamp', 'hold-start', 4000], ['vamp', 'hold-end', 4500]]);
  });

  test('MIDI notes: no latch detection either', async () => {
    const n = setup([]);
    const q = n.mgr.learn('again');
    n.at(0, { source: 'midi', deviceKey: 'midi:A', control: 'note:1:60', pressed: true });
    const r = await q;
    assert.equal(r.trigger, false);
    assert.equal(n.clock.now, 0);
  });

  test('MIDI CC: release within 1.5 s → momentary; none → latching trigger (hold mode falls back to tap)', async () => {
    const a = setup([]);
    const p = a.mgr.learn('next');
    a.at(0, cc(true));
    await flush();
    a.at(1400, cc(false));
    a.clock.advance(30);
    const r = await p;
    assert.equal(r.trigger, false);
    assert.equal(r.binding.trigger, undefined);
    const b = setup([]);
    const q = b.mgr.learn('vamp', { mode: 'hold' });
    b.at(0, cc(true));
    await flush();
    b.clock.advance(LATCH_WINDOW_MS);
    const r2 = await q;
    assert.equal(r2.trigger, true);
    assert.deepEqual([r2.binding.tap, r2.binding.hold, r2.binding.trigger], ['vamp', null, true], 'a latched vamp toggles');
    b.at(3000, cc(false));                               // the latch releases: a tap
    assert.deepEqual(b.seen(), [['vamp', 'tap', 3000]]);
  });

  test('Program Change learns as a trigger at once', async () => {
    const { mgr, at, clock } = setup([]);
    const p = mgr.learn('out');
    at(0, { source: 'midi', deviceKey: 'midi:A', control: 'pc:1:3', pressed: true, trigger: true });
    const r = await p;
    assert.equal(r.trigger, true);
    assert.equal(clock.now, 0);
  });

  test('re-learning a latching pedal ignores its stored trigger flag (measured afresh)', async () => {
    const { mgr, at, clock } = setup([CC80('next', null, { trigger: true })]);
    const p = mgr.learn('next');
    at(0, cc(true));
    await flush();
    at(300, cc(false));
    clock.advance(30);
    const r = await p;
    assert.equal(r.trigger, false);
    assert.equal(mgr.bindingsFor('next')[0].trigger, undefined);
    // ... and a pedal that still latches is detected again (no release within 1.5 s).
    const s2 = setup([CC80('next', null, { trigger: true })]);
    const q = s2.mgr.learn('next');
    s2.at(0, cc(true));
    await flush();
    s2.clock.advance(LATCH_WINDOW_MS);
    const r2 = await q;
    assert.equal(r2.trigger, true);
    assert.equal(s2.mgr.bindingsFor('next')[0].trigger, true);
  });

  test('cancelLearn rejects with AbortError and binds nothing; an AbortSignal works too', async () => {
    const { mgr, at, storage } = setup([]);
    const before = storage.writes;
    const p = mgr.learn('next');
    assert.equal(mgr.cancelLearn(), true);
    await assert.rejects(p, (e) => e.name === 'AbortError');
    assert.equal(mgr.learning, false);
    at(0, key('KeyN', true));
    assert.equal(mgr.isBound('keyboard', 'key:KeyN'), false);
    assert.equal(storage.writes, before);
    const ac = new AbortController();
    const q = mgr.learn('next', { signal: ac.signal });
    ac.abort();
    await assert.rejects(q, (e) => e.name === 'AbortError');
    await assert.rejects(mgr.learn('bogus'), TypeError);
  });

  test('a newer learn supersedes the running one', async () => {
    const { mgr, at } = setup([]);
    const a = mgr.learn('next');
    const b = mgr.learn('again');
    await assert.rejects(a, (e) => e.name === 'AbortError');
    at(0, key('KeyA', true));
    assert.equal((await b).binding.tap, 'again');
    assert.equal(mgr.learning, false);
  });

  test('no cues fire while learning; a hold that began before the learn still ends', async () => {
    const { mgr, at, seen, clock } = setup([B('keyboard', 'keyboard', 'key:KeyV', null, 'vamp'), B('keyboard', 'keyboard', 'key:PageDown', 'next')]);
    at(0, key('KeyV', true));
    const p = mgr.learn('out');
    at(100, key('KeyV', false));                         // hold-end still fires
    at(200, key('KeyB', true));                          // learned
    await p;
    assert.deepEqual(seen(), [['vamp', 'hold-start', 0], ['vamp', 'hold-end', 100]]);
    // During a CC latch window other inputs fire nothing either.
    const q = mgr.learn('again');
    at(300, cc(true));
    await flush();
    at(400, key('PageDown', true));
    clock.advance(LATCH_WINDOW_MS);
    await q;
    assert.deepEqual(seen().length, 2);
  });

  test('slots: learning onto a control replaces that slot only; tap + hold on one pedal; other bindings stay', async () => {
    const { mgr, at, clock } = setup([B('keyboard', 'keyboard', 'key:PageDown', 'next')]);
    let p = mgr.learn('next');
    at(0, cc(true));
    await flush();
    at(100, cc(false));
    clock.advance(30);
    await p;
    p = mgr.learn('vamp', { mode: 'hold' });
    at(1000, cc(true));
    await flush();
    at(1100, cc(false));
    clock.advance(30);
    await p;
    const b = mgr.bindings.find((x) => x.control === 'cc:1:80');
    assert.deepEqual([b.tap, b.hold], ['next', 'vamp']);
    assert.deepEqual(mgr.bindingsFor('next').map((x) => x.control), ['key:PageDown', 'cc:1:80']);
    // Learning another cue as tap on the same pedal replaces its tap cue.
    p = mgr.learn('again');
    at(2000, cc(true));
    await flush();
    at(2100, cc(false));
    clock.advance(30);
    await p;
    assert.deepEqual([b.tap, b.hold], ['again', 'vamp']);
    assert.deepEqual(mgr.bindingsFor('next').map((x) => x.control), ['key:PageDown']);
  });

  test('an on-screen cue button never resolves a learn: it fires its own tap and its binding never changes', async () => {
    const { mgr, at, seen, clock, storage } = setup([]);
    const screen = (cue, pressed) => ({ source: 'screen', deviceKey: 'screen', control: `cue:${cue}`, pressed });
    const screenBindings = () => mgr.bindings.filter((b) => b.source === 'screen').map((b) => ({ ...b }));
    const canonical = SCREEN_BINDINGS.map((b) => ({ ...b }));
    assert.deepEqual(screenBindings(), canonical);
    assert.equal(mgr.isLearnable(screen('next', true)), false);
    assert.equal(mgr.isLearnable(key('KeyN', true)), true);
    // Learn Vamp as "Hold to loop", then click the on-screen Vamp and Next buttons.
    const p = mgr.learn('vamp', { mode: 'hold' });
    at(0, screen('vamp', true));
    at(80, screen('vamp', false));
    at(200, screen('next', true));
    at(260, screen('next', false));
    clock.advance(LATCH_WINDOW_MS * 2);
    await flush();
    assert.equal(mgr.learning, true, 'the screen presses did not resolve the learn');
    assert.deepEqual(seen(), [['vamp', 'tap', 0], ['next', 'tap', 200]], 'the buttons kept working as taps');
    assert.deepEqual(screenBindings(), canonical, 'no screen binding changed');
    // The next pedal or key press resolves the learn as usual.
    at(4000, key('KeyH', true));
    const r = await p;
    assert.equal(r.binding.control, 'key:KeyH');
    assert.deepEqual([r.binding.tap, r.binding.hold], [null, 'vamp']);
    at(4100, key('KeyH', false));
    assert.deepEqual(screenBindings(), canonical);
    const stored = JSON.parse(storage.map.get(STORAGE_KEY)).bindings.filter((b) => b.source === 'screen');
    assert.deepEqual(stored, canonical, 'the saved screen bindings are unchanged');
    // Learn Again: a click on the on-screen Next is still Next, and the learn waits on.
    const q = mgr.learn('again');
    at(5000, screen('next', true));
    at(5050, screen('next', false));
    clock.advance(100);
    assert.equal(mgr.learning, true);
    assert.deepEqual(seen().at(-1), ['next', 'tap', 5000]);
    mgr.cancelLearn();
    await assert.rejects(q, (e) => e.name === 'AbortError');
    assert.deepEqual(screenBindings(), canonical);
    // During a CC latch window an on-screen button fires too, and the CC learn completes normally.
    const w = mgr.learn('next');
    at(6000, cc(true));
    await flush();
    at(6100, screen('out', true));
    at(6150, screen('out', false));
    at(6400, cc(false));
    clock.advance(30);
    const r2 = await w;
    assert.deepEqual([r2.binding.control, r2.binding.tap, r2.trigger], ['cc:1:80', 'next', false]);
    assert.deepEqual(seen().at(-1), ['out', 'tap', 6100]);
    assert.deepEqual(screenBindings(), canonical);
  });

  test('learnNext never resolves with an on-screen button press', async () => {
    const { mgr, at } = setup([]);
    const p = mgr.learnNext();
    at(0, { source: 'screen', deviceKey: 'screen', control: 'cue:out', pressed: true });
    at(50, { source: 'screen', deviceKey: 'screen', control: 'cue:out', pressed: false });
    at(80, { source: 'screen', deviceKey: 'screen', control: 'cue:next', pressed: true, trigger: true });   // the edge-only path too
    assert.equal(mgr.learning, true);
    at(100, { source: 'midi', deviceKey: 'midi:A', control: 'note:1:60', pressed: true });
    assert.equal((await p).control, 'note:1:60');
  });

  test("anyDevice stores '*'", async () => {
    const { mgr, at } = setup([]);
    const p = mgr.learn('next', { anyDevice: true });
    at(0, { source: 'midi', deviceKey: 'midi:A', control: 'note:1:60', pressed: true });
    assert.equal((await p).binding.deviceKey, '*');
  });
});

describe('FootswitchManager: storage, defaults, clear, setMode', { timeout: 10_000 }, () => {
  test('nothing saved → keyboard defaults + screen bindings; holdMs 450', () => {
    const mgr = new FootswitchManager({ storage: mapStorage() });
    assert.equal(mgr.holdMs, 450);
    assert.deepEqual(mgr.bindings.map((b) => [b.source, b.control, b.tap, b.hold]), DEFAULT_BINDINGS.map((b) => [b.source, b.control, b.tap, b.hold]));
    assert.deepEqual(KEYBOARD_DEFAULTS.map((b) => [b.control, b.tap ?? b.hold]), [
      ['key:PageUp', 'again'], ['key:PageDown', 'next'], ['key:End', 'out'], ['key:KeyV', 'vamp'], ['key:KeyT', 'tap-tempo']]);
    assert.equal(KEYBOARD_DEFAULTS.find((b) => b.control === 'key:KeyV').hold, 'vamp', 'V is a hold');
    assert.deepEqual(SCREEN_BINDINGS.map((b) => b.control), CUES.map((c) => `cue:${c}`));
  });

  test('round trip through an injected storage', async () => {
    const storage = mapStorage();
    const a = new FootswitchManager({ storage });
    a.setHoldMs(600);
    const clock = new FakeClock();
    const b0 = new FootswitchManager({ storage, timers: clock, now: () => clock.now });
    const p = b0.learn('next');
    b0.ingest({ ...cc(true, 64), deviceName: 'FS-1', value: 127, time: 0 });
    await flush();
    b0.ingest({ ...cc(false, 64), deviceName: 'FS-1', value: 0, time: 100 });
    clock.advance(200);
    await p;
    const saved = JSON.parse(storage.map.get(STORAGE_KEY));
    assert.equal(saved.version, 1);
    assert.equal(saved.holdMs, 600);
    const b = new FootswitchManager({ storage });
    assert.equal(b.holdMs, 600);
    assert.deepEqual(b.bindings, b0.bindings);
    assert.deepEqual(b.bindings.find((x) => x.control === 'cc:1:64'), {
      id: 'midi:midi:Acme:FS:cc:1:64', source: 'midi', deviceKey: 'midi:Acme:FS', control: 'cc:1:64', tap: 'next', hold: null, deviceName: 'FS-1',
    });
  });

  test('load repairs changed screen bindings: every on-screen button is a tap of its own cue again', async () => {
    const clock = new FakeClock();
    const storage = mapStorage({ version: 1, holdMs: 450, bindings: [
      B('screen', 'screen', 'cue:vamp', null, 'vamp'),
      B('screen', 'screen', 'cue:next', 'again'),
      B('screen', '*', 'cue:out', 'next'),
      B('keyboard', 'keyboard', 'key:KeyN', 'next'),
    ] });
    const mgr = new FootswitchManager({ storage, timers: clock, now: () => clock.now });
    const byControl = (a, b) => a.control.localeCompare(b.control);
    assert.deepEqual(mgr.bindings.filter((b) => b.source === 'screen').sort(byControl), SCREEN_BINDINGS.map((b) => ({ ...b })).sort(byControl));
    assert.deepEqual(mgr.bindings.map((b) => `${b.deviceKey}|${b.control}`).slice(0, 3), ['screen|cue:vamp', 'screen|cue:next', 'keyboard|key:KeyN'],
      'repaired in place; the any-device copy is dropped');
    assert.deepEqual(mgr.bindings.filter((b) => b.source !== 'screen').map((b) => b.control), ['key:KeyN']);
    assert.deepEqual(mgr.bindingsFor('next').map((b) => b.control), ['key:KeyN'], 'no stray screen binding listed');
    const cues = [];
    mgr.addEventListener('cue', (e) => cues.push([e.detail.cue, e.detail.phase]));
    const send = (control, pressed, time) => mgr.ingest({ source: 'screen', deviceKey: 'screen', control, pressed, value: pressed ? 1 : 0, time });
    send('cue:vamp', true, 0);
    send('cue:vamp', false, 100);
    send('cue:next', true, 200);
    send('cue:next', false, 300);
    send('cue:out', true, 400);
    send('cue:out', false, 500);
    clock.advance(600);
    assert.deepEqual(cues, [['vamp', 'tap'], ['next', 'tap'], ['out', 'tap']]);
  });

  test('saved empty bindings stay empty (no defaults) but the screen buttons stay bound', () => {
    const mgr = new FootswitchManager({ storage: mapStorage({ version: 1, holdMs: 450, bindings: [] }) });
    assert.deepEqual(mgr.bindings.map((b) => b.source), SCREEN_BINDINGS.map(() => 'screen'));
  });

  test('corrupt or foreign records fall back to the defaults; bad entries are dropped; holdMs clamped', (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    const bad = { getItem: () => '{not json', setItem() {} };
    assert.equal(new FootswitchManager({ storage: bad }).bindings.length, DEFAULT_BINDINGS.length);
    assert.equal(new FootswitchManager({ storage: mapStorage({ version: 2, bindings: [] }) }).bindings.length, DEFAULT_BINDINGS.length);
    const mgr = new FootswitchManager({
      storage: mapStorage({ version: 1, holdMs: 50, bindings: [{ source: 'midi', deviceKey: 'x', control: 'cc:1:1', tap: 'nope' }, { source: '', control: 'a', tap: 'next' }, CC80('next', 'vamp', { trigger: true })] }),
    });
    assert.equal(mgr.holdMs, HOLD_MS_RANGE[0]);
    const kept = mgr.bindings.filter((b) => b.source !== 'screen');
    assert.deepEqual(kept.map((b) => [b.control, b.tap, b.hold, b.trigger]), [['cc:1:80', 'next', null, true]], 'a trigger cannot hold');
    assert.equal(normalizeBinding(null), null);
    const throwing = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } };
    const m2 = new FootswitchManager({ storage: throwing });
    assert.equal(m2.save(), false, 'a refusing storage does not throw');
    assert.equal(warn.mock.callCount(), 1);
    assert.equal(new FootswitchManager({ storage: null }).bindings.length, DEFAULT_BINDINGS.length, 'no storage at all');
  });

  test('clear removes a cue from pedals and keys, never from the screen buttons', () => {
    const { mgr, storage } = setup([CC80('next', 'vamp'), B('keyboard', 'keyboard', 'key:PageDown', 'next')]);
    assert.equal(mgr.clear('next'), 2);
    assert.deepEqual(mgr.bindingsFor('next'), []);
    assert.deepEqual(mgr.bindingsFor('next', { includeFixed: true }).map((b) => b.control), ['cue:next']);
    assert.deepEqual(mgr.bindings.find((b) => b.control === 'cc:1:80').hold, 'vamp', 'the other slot stays');
    assert.equal(JSON.parse(storage.map.get(STORAGE_KEY)).bindings.some((b) => b.control === 'key:PageDown'), false);
    assert.equal(mgr.clear('next'), 0);
  });

  test('setMode moves a cue between slots when the slot is free, and never holds a latching pedal', () => {
    const { mgr } = setup([CC80('vamp'), B('keyboard', 'keyboard', 'key:KeyX', 'next', 'vamp'), B('midi', 'm', 'pc:1:1', 'vamp', null, { trigger: true })]);
    const r = mgr.setMode('vamp', 'hold');
    assert.equal(r.moved, 1);
    assert.deepEqual(r.blocked.map((b) => b.control), ['pc:1:1']);
    assert.deepEqual([mgr.bindings[0].tap, mgr.bindings[0].hold], [null, 'vamp']);
    const r2 = mgr.setMode('next', 'hold');
    assert.deepEqual([r2.moved, r2.blocked.map((b) => b.control)], [0, ['key:KeyX']], 'hold slot taken by vamp');
  });
});

describe('default-bindings: labels and descriptions', () => {
  test('key labels and control descriptions', () => {
    assert.deepEqual(['KeyN', 'Digit7', 'Numpad5', 'ArrowLeft', 'PageDown', 'Space'].map(keyLabel), ['N', '7', 'Num 5', '←', 'PageDown', 'Space']);
    assert.deepEqual(describeControl('keyboard', 'key:KeyN'), { kbd: 'N' });
    assert.deepEqual(describeControl('midi', 'cc:1:80'), { samp: 'CC 80 ≥ 64 · ch 1' });
    assert.deepEqual(describeControl('midi', 'cc:1:80', { trigger: true }), { samp: 'CC 80 (latching) · ch 1' });
    assert.deepEqual(describeControl('midi', 'pc:2:5'), { samp: 'PC 5 · ch 2' });
    assert.deepEqual(describeControl('midi', 'note:1:60'), { samp: 'Note 60 · ch 1' });
    assert.deepEqual(describeControl('hid', 'r0:b2:m4:v4'), { samp: 'report 0, byte 2 bit 0x04' });
    assert.deepEqual(describeControl('usb', 'r1:b0:m255:v30'), { samp: 'endpoint 1, byte 0 = 0x1E' });
    assert.equal(describeEvent({ source: 'midi', control: 'cc:1:80', value: 127, pressed: true }), 'CC 80 = 127 · ch 1');
    assert.equal(describeEvent({ source: 'keyboard', control: 'key:PageDown', pressed: false }), 'PageDown up');
    assert.deepEqual(describeBinding(CC80('next', 'out', { deviceName: 'FS-1-WL' }), 'out'), { samp: 'CC 80 ≥ 64 · ch 1', note: 'long press · FS-1-WL' });
    assert.deepEqual(describeBinding(B('keyboard', 'keyboard', 'key:KeyV', null, 'vamp'), 'vamp'), { kbd: 'V', note: '' });
    assert.deepEqual(actionOptions('vamp').map((o) => o.value), ['hold', 'tap']);
    assert.deepEqual(actionOptions('next').map((o) => o.value), ['tap', 'hold']);
  });
});

// ---- keyboard source ----

const el = (localName, { type, role, contentEditable = false, href } = {}) => ({
  nodeType: 1, localName, type, isContentEditable: contentEditable,
  getAttribute: (n) => (n === 'role' ? role ?? null : null),
  hasAttribute: (n) => n === 'href' && href !== undefined,
});

describe('keyboard source rules (§2.12)', () => {
  const learn = (code, target = el('body'), inLearnControls = false) => decideKey({ code, target }, { learning: true, bound: false, inLearnControls });
  const play = (code, target = el('body'), bound = true) => decideKey({ code, target }, { learning: false, bound, inLearnControls: false });

  test('editable targets: every key belongs to them, even during learn', () => {
    for (const t of [el('input', { type: 'search' }), el('input', { type: 'number' }), el('input', {}), el('textarea'), el('select'), el('div', { contentEditable: true })]) {
      assert.equal(isEditable(t), true);
      assert.equal(play('PageDown', t), 'ignore');
      assert.equal(learn('KeyN', t), 'ignore');
    }
    for (const t of [el('input', { type: 'range' }), el('input', { type: 'checkbox' }), el('button'), el('body')]) assert.equal(isEditable(t), false);
  });

  test('learn: Escape cancels (wherever focus is), Tab is never learned, Enter/Space on learn controls are not learned', () => {
    assert.equal(learn('Escape'), 'cancel-learn');
    assert.equal(learn('Escape', el('input', { type: 'number' })), 'cancel-learn');
    assert.equal(learn('Tab'), 'ignore');
    assert.equal(learn('Enter', el('button'), true), 'ignore');
    assert.equal(learn('Space', el('button'), true), 'ignore');
    assert.equal(learn('Enter', el('body'), false), 'learn');
    assert.equal(learn('KeyN', el('button'), true), 'learn');
    assert.equal(learn('PageDown'), 'learn');
    assert.equal(learn('ShiftLeft'), 'ignore', 'lone modifiers are never learned');
    assert.equal(decideKey({ code: 'KeyN', ctrlKey: true }, { learning: true, bound: false, inLearnControls: false }), 'ignore');
    assert.equal(decideKey({ code: 'KeyN', isComposing: true }, { learning: true, bound: false, inLearnControls: false }), 'ignore');
  });

  test('outside learn: unbound keys are only monitored; bound keys are claimed unless the focused control uses them', () => {
    assert.equal(play('KeyQ', el('body'), false), 'monitor');
    assert.equal(play('PageDown'), 'claim');
    assert.equal(play('PageDown', el('input', { type: 'range' })), 'ignore');
    assert.equal(play('End', el('div', { role: 'slider' })), 'ignore');
    assert.equal(play('ArrowLeft', el('input', { type: 'radio' })), 'ignore');
    assert.equal(play('Space', el('button')), 'ignore');
    assert.equal(play('Enter', el('summary')), 'ignore');
    assert.equal(play('Enter', el('a', { href: '#x' })), 'ignore');
    assert.equal(play('Space', el('input', { type: 'checkbox' })), 'ignore');
    assert.equal(play('PageDown', el('button')), 'claim', 'a button does not use PageDown');
    assert.equal(play('KeyV', el('input', { type: 'range' })), 'claim');
    assert.equal(controlUsesKey(el('a'), 'Enter'), false, 'a link without href');
    assert.equal(decideKey({ code: 'PageDown', altKey: true }, { learning: false, bound: true, inLearnControls: false }), 'ignore');
  });

  test('an open dialog: no cue, learn or monitor; Escape still cancels a learn ([UI §3f])', () => {
    const inDialog = (code, learning, bound = true) => decideKey({ code, target: el('input', { type: 'radio' }) }, { learning, bound, inLearnControls: false, inDialog: true });
    assert.equal(inDialog('PageDown', false), 'ignore');
    assert.equal(inDialog('KeyT', false), 'ignore');
    assert.equal(inDialog('KeyQ', false, false), 'ignore', 'not even the raw monitor');
    assert.equal(inDialog('KeyN', true, false), 'ignore', 'not learned');
    assert.equal(inDialog('Escape', true, false), 'cancel-learn');
    const node = (inside) => ({ closest: (sel) => (sel === 'wa-dialog[open], dialog[open]' && inside ? {} : null) });
    const doc = (open) => ({ querySelector: (sel) => (sel === 'wa-dialog[open], dialog[open]' && open ? {} : null) });
    assert.equal(dialogOpen(node(true), doc(false)), true);
    assert.equal(dialogOpen(node(false), doc(true)), true);
    assert.equal(dialogOpen(node(false), doc(false)), false);
    assert.equal(dialogOpen(null, undefined), false);
  });

  test('Home and End belong to a focused tab; an open popup keeps every bound key', () => {
    assert.equal(play('End', el('div', { role: 'tab' })), 'ignore', 'End on a tab moves to the last tab');
    assert.equal(play('Home', el('div', { role: 'tab' })), 'ignore');
    assert.equal(play('PageDown', el('div', { role: 'tab' })), 'claim');
    assert.equal(decideKey({ code: 'PageDown', target: el('button') }, { learning: false, bound: true, inLearnControls: false, inPopup: true }), 'ignore');
    assert.equal(decideKey({ code: 'KeyQ', target: el('button') }, { learning: false, bound: false, inLearnControls: false, inPopup: true }), 'monitor');
  });
});

/** A fake window: keydown/keyup Events with KeyboardEvent fields, dispatched on an EventTarget. */
function fakeWindow() {
  const win = new EventTarget();
  const doc = new EventTarget();
  doc.hidden = false;
  let t = 0;
  const fire = (type, code, extra = {}) => {
    const e = new Event(type, { cancelable: true });
    Object.assign(e, { code, key: code, repeat: false, isComposing: false, ctrlKey: false, metaKey: false, altKey: false, ...extra });
    Object.defineProperty(e, 'timeStamp', { value: extra.time ?? (t += 100) });
    win.dispatchEvent(e);
    return e;
  };
  return { win, doc, fire };
}

describe('attachKeyboard with a fake window', { timeout: 10_000 }, () => {
  test('bound keys are claimed on keydown and keyup; repeats dropped; unbound keys untouched', () => {
    const clock = new FakeClock();
    const mgr = new FootswitchManager({ storage: mapStorage(), timers: clock, now: () => clock.now });
    const cues = [];
    mgr.addEventListener('cue', (e) => cues.push([e.detail.cue, e.detail.phase, e.detail.time]));
    const { win, doc, fire } = fakeWindow();
    const detach = attachKeyboard(mgr, { target: win, doc });
    const down = fire('keydown', 'PageDown', { time: 1000 });
    assert.equal(down.defaultPrevented, true);
    assert.equal(fire('keydown', 'PageDown', { repeat: true, time: 1030 }).defaultPrevented, true);
    assert.equal(fire('keyup', 'PageDown', { time: 1100 }).defaultPrevented, true);
    assert.equal(fire('keydown', 'KeyQ', { time: 1200 }).defaultPrevented, false, 'unbound: left alone');
    assert.equal(fire('keydown', 'Tab', { time: 1300 }).defaultPrevented, false);
    // V is a hold: hold-start at once, hold-end on keyup.
    fire('keydown', 'KeyV', { time: 2000 });
    fire('keydown', 'KeyV', { time: 2030, repeat: true });
    fire('keyup', 'KeyV', { time: 2600 });
    assert.deepEqual(cues, [['next', 'tap', 1000], ['vamp', 'hold-start', 2000], ['vamp', 'hold-end', 2600]]);
    // Blur releases a held key (the synthetic release is stamped with the manager's clock).
    fire('keydown', 'KeyV', { time: 3000 });
    clock.advance(3100);
    win.dispatchEvent(new Event('blur'));
    assert.deepEqual(cues.at(-1)[1], 'hold-end');
    detach();
    assert.equal(fire('keydown', 'PageDown', { time: 5000 }).defaultPrevented, false, 'detached');
  });

  test('learn through the window: Escape cancels, Tab passes, any other key is learned', async () => {
    const mgr = new FootswitchManager({ storage: mapStorage() });
    const { win, doc, fire } = fakeWindow();
    let cancelled = 0;
    attachKeyboard(mgr, { target: win, doc, onCancelLearn: () => { cancelled++; mgr.cancelLearn(); } });
    const p = mgr.learn('next');
    const esc = fire('keydown', 'Escape');
    assert.equal(esc.defaultPrevented, false, 'Escape is not prevented (an open dialog still closes)');
    await assert.rejects(p, (e) => e.name === 'AbortError');
    assert.equal(cancelled, 1);
    const q = mgr.learn('next');
    assert.equal(fire('keydown', 'Tab').defaultPrevented, false);
    assert.equal(mgr.learning, true);
    assert.equal(fire('keydown', 'KeyN').defaultPrevented, true);
    const r = await q;
    assert.equal(r.binding.control, 'key:KeyN');
    fire('keyup', 'KeyN');
  });

  test('while a dialog is open bound keys are left alone; a key held before it opened still releases', async () => {
    const clock = new FakeClock();
    const mgr = new FootswitchManager({ storage: mapStorage(), timers: clock, now: () => clock.now });
    const cues = [];
    mgr.addEventListener('cue', (e) => cues.push([e.detail.cue, e.detail.phase]));
    const raws = [];
    mgr.addEventListener('raw', (e) => raws.push(e.detail.control));
    const { win, doc, fire } = fakeWindow();
    let open = false;
    doc.querySelector = (sel) => (sel === 'wa-dialog[open], dialog[open]' && open ? {} : null);
    attachKeyboard(mgr, { target: win, doc, monitor: () => true });
    fire('keydown', 'KeyV', { time: 1000 });             // vamp hold starts, then a dialog opens
    open = true;
    assert.equal(fire('keydown', 'PageDown', { time: 1100 }).defaultPrevented, false);
    fire('keyup', 'PageDown', { time: 1150 });
    assert.equal(fire('keydown', 'KeyT', { time: 1200 }).defaultPrevented, false);
    fire('keyup', 'KeyT', { time: 1250 });
    fire('keydown', 'KeyQ', { time: 1300 });
    assert.equal(fire('keyup', 'KeyV', { time: 1400 }).defaultPrevented, true, 'the claimed key releases');
    assert.deepEqual(cues, [['vamp', 'hold-start'], ['vamp', 'hold-end']]);
    assert.deepEqual(raws, ['key:KeyV', 'key:KeyV'], 'nothing else reached the manager');
    // Escape during a learn still cancels it (and is not prevented, so the dialog closes too).
    const p = mgr.learn('next');
    const esc = fire('keydown', 'Escape', { time: 1500 });
    assert.equal(esc.defaultPrevented, false);
    await assert.rejects(p, (e) => e.name === 'AbortError');
    // Dialog closed: cue keys work again.
    open = false;
    clock.advance(2000);
    assert.equal(fire('keydown', 'PageDown', { time: 2000 }).defaultPrevented, true);
    assert.deepEqual(cues.at(-1), ['next', 'tap']);
  });

  test('composed path: the inner control decides; learn buttons are found through their host', async () => {
    const mgr = new FootswitchManager({ storage: mapStorage() });
    const cues = [];
    mgr.addEventListener('cue', (e) => cues.push(e.detail.cue));
    const { win, doc, fire } = fakeWindow();
    attachKeyboard(mgr, { target: win, doc });
    const inner = (localName, attrs = {}) => ({ nodeType: 1, localName, ...attrs, getAttribute: (k) => attrs[k] ?? null, closest: () => null });
    const host = (localName, attrs = {}) => ({ ...inner(localName, attrs), closest: (sel) => (attrs.learn && sel.includes('[data-learn]') ? {} : null) });
    const path = (...els) => ({ composedPath: () => els });
    // A wa-input's inner text field owns every key; the bare host would not.
    assert.equal(fire('keydown', 'PageDown', path(inner('input', { type: 'search' }), host('wa-input'))).defaultPrevented, false);
    // An open theme menu keeps the key; once it is closed the same key on its trigger is a cue again.
    const menu = (open) => ({ ...host('wa-dropdown'), open });
    assert.equal(fire('keydown', 'PageDown', path(inner('button'), host('wa-button'), menu(true))).defaultPrevented, false);
    assert.deepEqual(cues, []);
    assert.equal(fire('keydown', 'PageDown', path(inner('button'), host('wa-button'), menu(false))).defaultPrevented, true);
    fire('keyup', 'PageDown');
    assert.deepEqual(cues, ['next']);
    // During a learn, Space on a learn button that is a wa-button host is not learned.
    const p = mgr.learn('again');
    assert.equal(fire('keydown', 'Space', path(inner('button'), host('wa-button', { learn: true }))).defaultPrevented, false);
    assert.equal(mgr.learning, true);
    mgr.cancelLearn();
    await assert.rejects(p, (e) => e.name === 'AbortError');
  });

  test('active(): nothing is claimed, learned or monitored on another tab; a key claimed before still releases', async () => {
    const clock = new FakeClock();
    const mgr = new FootswitchManager({ storage: mapStorage(), timers: clock, now: () => clock.now });
    const cues = [];
    mgr.addEventListener('cue', (e) => cues.push([e.detail.cue, e.detail.phase]));
    const raws = [];
    mgr.addEventListener('raw', (e) => raws.push(e.detail.control));
    const { win, doc, fire } = fakeWindow();
    let active = true;
    const detach = attachKeyboard(mgr, { target: win, doc, monitor: () => true, active: () => active });
    fire('keydown', 'KeyV', { time: 1000 });             // vamp held, then the tab is left
    active = false;
    assert.equal(fire('keydown', 'PageDown', { time: 1100 }).defaultPrevented, false);
    fire('keyup', 'PageDown', { time: 1150 });
    fire('keydown', 'KeyQ', { time: 1200 });
    fire('keyup', 'KeyQ', { time: 1250 });
    assert.equal(fire('keyup', 'KeyV', { time: 1400 }).defaultPrevented, true, 'the claimed key releases');
    assert.deepEqual(cues, [['vamp', 'hold-start'], ['vamp', 'hold-end']]);
    assert.deepEqual(raws, ['key:KeyV', 'key:KeyV']);
    const p = mgr.learn('next');
    assert.equal(fire('keydown', 'KeyN', { time: 1500 }).defaultPrevented, false, 'not learned on another tab');
    assert.equal(mgr.learning, true);
    mgr.cancelLearn();
    await assert.rejects(p, (e) => e.name === 'AbortError');
    // releaseKeys() on the detach function lets go of a held key.
    active = true;
    clock.advance(2000);
    fire('keydown', 'KeyV', { time: 3000 });
    clock.advance(1100);
    assert.equal(typeof detach.releaseKeys, 'function');
    detach.releaseKeys();
    assert.deepEqual(cues.at(-1), ['vamp', 'hold-end']);
    assert.equal(fire('keyup', 'KeyV', { time: 3200 }).defaultPrevented, false, 'already released');
    detach();
  });

  test('monitor(): unbound keys reach the raw monitor but are not prevented', () => {
    const mgr = new FootswitchManager({ storage: mapStorage() });
    const raws = [];
    mgr.addEventListener('raw', (e) => raws.push(e.detail.control));
    const { win, doc, fire } = fakeWindow();
    let visible = false;
    attachKeyboard(mgr, { target: win, doc, monitor: () => visible });
    fire('keydown', 'KeyQ');
    assert.deepEqual(raws, []);
    visible = true;
    assert.equal(fire('keydown', 'KeyQ').defaultPrevented, false);
    fire('keyup', 'KeyQ');
    assert.deepEqual(raws, ['key:KeyQ', 'key:KeyQ']);
  });
});

// ---- screen source ----

function fakeRoot() {
  const root = new EventTarget();
  const button = (cue, { disabled = false } = {}) => ({
    disabled, dataset: { cue }, captured: [],
    closest(sel) { return sel === CUE_BUTTON ? this : null; },
    setPointerCapture(id) { this.captured.push(id); },
  });
  const fire = (type, target, extra = {}) => {
    const e = new Event(type, { cancelable: true });
    Object.defineProperty(e, 'target', { value: target });
    Object.defineProperty(e, 'timeStamp', { value: extra.time ?? 0 });
    Object.assign(e, { button: 0, isPrimary: true, pointerId: 1, detail: 1, ...extra });
    root.dispatchEvent(e);
  };
  return { root, button, fire };
}

describe('attachScreenButtons with a fake root', () => {
  test('one mouse click = one cue; keyboard activation (click detail 0) = one cue; disabled and right buttons do nothing', () => {
    const clock = new FakeClock();
    const mgr = new FootswitchManager({ storage: mapStorage(), timers: clock, now: () => clock.now });
    const cues = [];
    mgr.addEventListener('cue', (e) => cues.push([e.detail.cue, e.detail.phase, e.detail.source]));
    const { root, button, fire } = fakeRoot();
    attachScreenButtons(mgr, root);
    const next = button('next');
    fire('pointerdown', next, { time: 0 });
    fire('pointerup', {}, { time: 80 });                 // released outside the button: still the release
    fire('click', next, { detail: 1, time: 80 });
    assert.deepEqual(cues, [['next', 'tap', 'screen']]);
    assert.deepEqual(next.captured, [1]);
    // The detail rule itself: a pointer click (detail ≥ 1) is ignored whenever it arrives, even outside
    // the debounce window of the pointer events.
    clock.advance(200);
    fire('click', next, { detail: 1, time: 200 });
    fire('click', next, { detail: 2, time: 260 });
    clock.advance(100);
    assert.deepEqual(cues, [['next', 'tap', 'screen']]);
    clock.advance(200);
    fire('click', next, { detail: 0, time: 500 });       // Enter / Space / AT
    clock.advance(100);
    assert.deepEqual(cues, [['next', 'tap', 'screen'], ['next', 'tap', 'screen']]);
    fire('pointerdown', button('out', { disabled: true }), { time: 700 });
    fire('click', button('out', { disabled: true }), { detail: 0, time: 700 });
    fire('pointerdown', next, { time: 800, button: 2 });
    fire('pointerdown', button('bogus'), { time: 900 });
    fire('pointerdown', { closest: () => null }, { time: 950 });
    assert.equal(cues.length, 2);
    // Vamp on screen is a tap (toggle); a cancelled pointer releases.
    fire('pointerdown', button('vamp'), { time: 1000, pointerId: 7 });
    fire('pointercancel', {}, { time: 1200, pointerId: 7 });
    assert.deepEqual(cues.at(-1), ['vamp', 'tap', 'screen']);
  });

  test('a held Enter on a focused cue button is one cue: repeat keydowns are prevented and their clicks dropped', () => {
    const clock = new FakeClock();
    const mgr = new FootswitchManager({ storage: mapStorage(), timers: clock, now: () => clock.now });
    const cues = [];
    mgr.addEventListener('cue', (e) => cues.push([e.detail.cue, e.detail.phase]));
    const { root, button, fire } = fakeRoot();
    attachScreenButtons(mgr, root);
    const again = button('again');
    fire('keydown', again, { key: 'Enter', repeat: false, time: 0 });
    fire('click', again, { detail: 0, time: 0 });         // the first keydown activates
    const prevented = [];
    for (let i = 1; i <= 6; i++) {
      clock.advance(83);
      const e = new Event('keydown', { cancelable: true });
      Object.defineProperty(e, 'target', { value: again });
      Object.assign(e, { key: 'Enter', repeat: true });
      root.dispatchEvent(e);
      prevented.push(e.defaultPrevented);
      fire('click', again, { detail: 0, time: i * 83 });  // a browser that still activates on repeat
    }
    fire('keyup', again, { key: 'Enter', time: 600 });
    clock.advance(200);
    assert.deepEqual(prevented, [true, true, true, true, true, true]);
    assert.deepEqual(cues, [['again', 'tap']]);
    fire('click', again, { detail: 0, time: 900 });       // the next activation after the release counts
    clock.advance(200);
    assert.deepEqual(cues, [['again', 'tap'], ['again', 'tap']]);
  });
});

// ---- service ----

function fakeStore() {
  const data = {};
  return { data, set(path, v) { data[path] = v; }, get(path) { return data[path]; } };
}

describe('footswitch service: bus, store and availability', { timeout: 10_000 }, () => {
  test('toBusCue: vamp keeps its phases; long-press cues become a tap at hold-start; their hold-end is dropped', () => {
    const d = (cue, phase) => ({ cue, phase, time: 5, source: 'midi', deviceKey: 'k', binding: {} });
    assert.deepEqual(toBusCue(d('vamp', 'hold-start')), { cue: 'vamp', phase: 'hold-start', time: 5, source: 'midi', deviceKey: 'k' });
    assert.deepEqual(toBusCue(d('vamp', 'hold-end')).phase, 'hold-end');
    assert.deepEqual(toBusCue(d('out', 'hold-start')), { cue: 'out', phase: 'tap', time: 5, source: 'midi', deviceKey: 'k' });
    assert.equal(toBusCue(d('out', 'hold-end')), null);
    assert.equal(toBusCue(d('next', 'tap')).phase, 'tap');
  });

  test('cues reach the bus as EV.CUE; raw input updates the devices table; learn publishes its state', async () => {
    const bus = new EventTarget();
    const store = fakeStore();
    const { win, doc, fire } = fakeWindow();
    doc.getElementById = () => null;
    store.set('song', { songId: 'x' });
    const announced = [];
    const svc = createFootswitchService({ bus, store, announce: (m) => announced.push(m) }, { storage: mapStorage(), nav: {}, win, doc });
    svc.start();
    const cues = [];
    bus.addEventListener(EV.CUE, (e) => cues.push(e.detail));
    fire('keydown', 'PageDown', { time: 100 });
    fire('keyup', 'PageDown', { time: 200 });
    assert.deepEqual(cues, [{ cue: 'next', phase: 'tap', time: 100, source: 'keyboard', deviceKey: 'keyboard' }]);
    await flush();
    assert.deepEqual(store.data.footswitch.devices.map((d) => [d.key, d.last]), [['keyboard', 'PageDown up'], ['screen', '']]);
    assert.deepEqual(BUILTIN_DEVICES.map((d) => d.key), ['keyboard', 'screen']);
    const p = svc.learn('again');
    await flush();
    assert.equal(store.data.footswitch.learning, 'again');
    assert.deepEqual(svc.learnState, { cue: 'again', mode: 'tap', stage: 'press' });
    fire('keydown', 'Escape');
    await assert.rejects(p, (e) => e.name === 'AbortError');
    await flush();
    assert.equal(store.data.footswitch.learning, null);
    assert.deepEqual(announced, ['Learning cancelled.']);
    const q = svc.learn('again');
    fire('keydown', 'KeyA', { time: 900 });
    fire('keyup', 'KeyA', { time: 950 });
    assert.equal((await q).binding.control, 'key:KeyA');
    fire('keydown', 'KeyA', { time: 2000 });
    assert.deepEqual(cues.at(-1), { cue: 'again', phase: 'tap', time: 2000, source: 'keyboard', deviceKey: 'keyboard' });
    assert.equal(svc.modeFor('vamp'), 'hold');
    assert.equal(svc.modeFor('next'), 'tap');
    svc.stop();
  });

  test('on another tab every cue is dropped (pedals too); releaseKeys() lets go of held keys; screen buttons watch #app', () => {
    const bus = new EventTarget();
    const { win, doc, fire } = fakeWindow();
    const app = new EventTarget();
    doc.getElementById = (id) => (id === 'app' ? app : null);
    let active = true;
    const clock = new FakeClock();
    const manager = new FootswitchManager({ storage: mapStorage(), timers: clock, now: () => clock.now });
    const store = fakeStore();
    store.set('song', { songId: 'x' });
    const svc = createFootswitchService({ bus, store }, { storage: mapStorage(), nav: {}, win, doc, manager, active: () => active });
    svc.start();
    const cues = [];
    bus.addEventListener(EV.CUE, (e) => cues.push([e.detail.cue, e.detail.phase, e.detail.source]));
    // A cue injected straight into the manager, as a pedal source does (no window key event involved).
    const pedal = (pressed, time) => { clock.advance(time - clock.now); svc.manager.ingest({ source: 'keyboard', deviceKey: 'keyboard', deviceName: 'Pedal', control: 'key:PageDown', value: pressed ? 1 : 0, pressed, time }); };
    pedal(true, 100);
    pedal(false, 150);
    assert.deepEqual(cues, [['next', 'tap', 'keyboard']]);
    active = false;
    pedal(true, 1000);
    pedal(false, 1050);
    assert.equal(fire('keydown', 'PageUp', { time: 1100 }).defaultPrevented, false, 'keys are not claimed');
    assert.equal(cues.length, 1, 'a cue injected through the manager is dropped');
    active = true;
    clock.advance(2000 - clock.now);
    fire('keydown', 'KeyV', { time: 2000 });
    clock.advance(500);
    svc.releaseKeys();
    assert.deepEqual(cues.slice(-2).map((c) => c[1]), ['hold-start', 'hold-end']);
    // The on-screen source listens on #app, not on the document.
    const button = { disabled: false, dataset: { cue: 'out' }, closest(sel) { return sel === CUE_BUTTON ? this : null; } };
    const click = new Event('click');
    Object.defineProperty(click, 'target', { value: button });
    Object.assign(click, { detail: 0 });
    Object.defineProperty(click, 'timeStamp', { value: 3000 });
    clock.advance(3000 - clock.now);
    app.dispatchEvent(click);
    assert.deepEqual(cues.at(-1), ['out', 'tap', 'screen']);
    svc.stop();
  });

  test('keys are claimed only while a song is open or the Footswitch view shows', () => {
    const { win, doc, fire } = fakeWindow();
    const view = { hidden: true };
    doc.getElementById = (id) => (id === 'footswitch' ? view : null);
    const store = fakeStore();
    const svc = createFootswitchService({ bus: new EventTarget(), store }, { storage: mapStorage(), nav: {}, win, doc, active: () => true });
    svc.start();
    const claimed = (code, time) => {
      const down = fire('keydown', code, { time }).defaultPrevented;
      fire('keyup', code, { time: time + 50 });
      return down;
    };
    for (const code of ['PageUp', 'PageDown', 'End']) assert.equal(claimed(code, 100), false, `${code} without a song`);
    view.hidden = false;
    assert.equal(claimed('PageDown', 1000), true, 'on the Footswitch view');
    view.hidden = true;
    store.set('song', { songId: 'x' });
    assert.equal(claimed('PageDown', 2000), true, 'with a song open');
    svc.stop();
  });

  test('availability: every opt-in source disabled with a reason when its API is missing', async () => {
    const svc = createFootswitchService({ bus: new EventTarget() }, { storage: mapStorage(), nav: {}, win: null, doc: null });
    const a = await svc.availability();
    assert.deepEqual(Object.fromEntries(Object.entries(a).map(([k, v]) => [k, [v.available, v.reason]])), {
      midi: [false, 'Web MIDI is not available in this browser.'],
      'ble-midi': [false, 'Web Bluetooth is not available in this browser.'],
      hid: [false, 'WebHID is not available in this browser.'],
      usb: [false, 'WebUSB is not available in this browser.'],
    });
    assert.deepEqual(svc.syncAvailability('hid'), { available: false, reason: 'WebHID is not available in this browser.', hint: a.hid.hint });
    const nav = {
      requestMIDIAccess() {}, permissions: { query: async () => ({ state: 'denied' }) },
      bluetooth: { requestDevice() {}, getAvailability: async () => true }, hid: { requestDevice() {} }, usb: { requestDevice() {} },
    };
    const b = await createFootswitchService({ bus: new EventTarget() }, { storage: mapStorage(), nav, win: null, doc: null }).availability();
    assert.deepEqual([b.midi.available, b['ble-midi'].available, b.hid.available, b.usb.available], [false, true, true, true]);
    assert.match(b.midi.reason, /blocked for this site/);
    assert.ok(b.hid.hint.length > 10);
  });

  test('connect: a closed chooser is not an error; MIDI with no inputs explains what to do', async () => {
    const storage = mapStorage();
    storage.setItem(LS.footswitchLastBle, 'FS-1-WL');
    const svc = createFootswitchService({ bus: new EventTarget(), store: fakeStore() }, { storage, nav: {}, win: null, doc: null });
    const notFound = Object.assign(new Error('User cancelled the requestDevice() chooser.'), { name: 'NotFoundError' });
    assert.deepEqual(await svc.connect('hid', { request: Promise.reject(notFound) }), { ok: false, cancelled: true, message: notFound.message });
    const denied = Object.assign(new Error('denied'), { name: 'SecurityError' });
    const r = await svc.connect('midi', { request: Promise.reject(denied) });
    assert.equal(r.cancelled, false);
    assert.match(r.message, /refused/);
    const m = await svc.connect('midi', { request: Promise.resolve({ inputs: new Map(), onstatechange: null }) });
    assert.equal(m.ok, true);
    assert.match(m.message, /no MIDI input is connected yet/);
    assert.equal(svc.lastBle, 'FS-1-WL');
    assert.equal(svc.bleConnected, false);
  });
});

describe('module purity (§0.2)', () => {
  test('every N1 module imports in Node with browser globals trapped', () => {
    const ROOT = fileURLToPath(new URL('../../', import.meta.url));
    const modules = [
      'js/input/footswitch-manager.js', 'js/input/ble-midi.js', 'js/input/raw-byte-decoder.js', 'js/input/default-bindings.js',
      'js/input/footswitch-service.js', 'js/input/sources/keyboard.js', 'js/input/sources/screen.js', 'js/input/sources/midi.js',
      'js/input/sources/ble-midi.js', 'js/input/sources/hid.js', 'js/input/sources/usb.js', 'js/ui/footswitch-view.js',
    ];
    const trapped = ['window', 'document', 'navigator', 'location', 'localStorage', 'sessionStorage', 'self',
      'AudioContext', 'performance', 'setTimeout', 'addEventListener', 'matchMedia'];
    const urls = modules.map((m) => new URL(m, `file://${ROOT}`).href);
    const code = `
      for (const name of ${JSON.stringify(trapped)}) {
        Object.defineProperty(globalThis, name, { configurable: true, get() { throw new Error('touched ' + name + ' at import time'); } });
      }
      const out = [];
      for (const u of ${JSON.stringify(urls)}) { const m = await import(u); out.push(Object.keys(m).length); }
      process.stdout.write(JSON.stringify(out));
    `;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
    assert.equal(r.status, 0, r.stderr);
    const counts = JSON.parse(r.stdout);
    assert.equal(counts.length, modules.length);
    assert.ok(counts.every((n) => n > 0));
  });

  test('no console.log in shipped N1 code', async () => {
    const { readFileSync } = await import('node:fs');
    const ROOT = new URL('../../', import.meta.url);
    for (const f of ['js/input/footswitch-manager.js', 'js/input/ble-midi.js', 'js/input/raw-byte-decoder.js', 'js/input/default-bindings.js',
      'js/input/footswitch-service.js', 'js/input/sources/keyboard.js', 'js/input/sources/screen.js', 'js/input/sources/midi.js',
      'js/input/sources/ble-midi.js', 'js/input/sources/hid.js', 'js/input/sources/usb.js', 'js/ui/footswitch-view.js']) {
      assert.doesNotMatch(readFileSync(new URL(f, ROOT), 'utf8'), /console\.log\(/, f);
    }
  });
});
