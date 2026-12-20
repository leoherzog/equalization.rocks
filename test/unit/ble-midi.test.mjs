// Unit tests for the BLE-MIDI parser (js/input/ble-midi.js) and the two MIDI sources that use the MIDI
// mapping: Web MIDI (js/input/sources/midi.js) and Web Bluetooth BLE-MIDI (js/input/sources/ble-midi.js),
// driven through fake navigator objects (ARCHITECTURE.md §2.12, §12 N1; [IN §2, §3]).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { createBleMidiState, midiMessageLength, parseBleMidiPacket } from '../../js/input/ble-midi.js';
import { attachMidi, midiDeviceKey, midiToSwitch, midiUnavailableReason } from '../../js/input/sources/midi.js';
import {
  BLE_MIDI_IO, BLE_MIDI_SERVICE, bleDeviceKey, bleRequestOptions, bleUnavailableReason, connectBleMidi,
} from '../../js/input/sources/ble-midi.js';
import { FootswitchManager } from '../../js/input/footswitch-manager.js';
import { LS } from '../../js/contracts/constants.js';

/** Parse one packet given as bytes. */
const parse = (bytes, st = createBleMidiState()) => parseBleMidiPacket(new DataView(Uint8Array.from(bytes).buffer), st)
  .map((m) => ({ t: m.t, data: [...m.data] }));
/** BLE-MIDI header with timestamp-high `h`, timestamp byte with timestamp-low `l`. */
const H = (h) => 0x80 | (h & 0x3F);
const T = (l) => 0x80 | (l & 0x7F);

/** Deterministic timers and clock for the manager. */
class FakeClock {
  now = 0;
  #q = [];
  #id = 0;
  setTimeout = (fn, ms) => { const id = ++this.#id; this.#q.push({ id, at: this.now + Math.max(0, ms), fn }); return id; };
  clearTimeout = (id) => { this.#q = this.#q.filter((t) => t.id !== id); };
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
const flush = () => new Promise((r) => setImmediate(r));
const mapStorage = () => {
  const m = new Map();
  return { map: m, getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) };
};

describe('midiMessageLength', () => {
  test('channel voice, system common and real-time lengths', () => {
    const cases = [
      [0x00, 0], [0x7F, 0], [0x80, 3], [0x9F, 3], [0xA3, 3], [0xB0, 3], [0xC5, 2], [0xD0, 2], [0xE1, 3],
      [0xF1, 2], [0xF2, 3], [0xF3, 2], [0xF4, 1], [0xF5, 1], [0xF6, 1], [0xF8, 1], [0xFA, 1], [0xFE, 1], [0xFF, 1],
    ];
    for (const [status, len] of cases) assert.equal(midiMessageLength(status), len, `status 0x${status.toString(16)}`);
  });
});

describe('parseBleMidiPacket [IN §3]', () => {
  test('single message: timestamp from header high bits and timestamp low bits', () => {
    assert.deepEqual(parse([H(5), T(1), 0x90, 60, 127]), [{ t: (5 << 7) | 1, data: [0x90, 60, 127] }]);
    assert.deepEqual(parse([H(0), T(0), 0xC2, 7]), [{ t: 0, data: [0xC2, 7] }]);
  });

  test('several full messages, each with its own timestamp', () => {
    assert.deepEqual(parse([H(1), T(10), 0x90, 60, 100, T(20), 0x80, 60, 0]), [
      { t: 138, data: [0x90, 60, 100] },
      { t: 148, data: [0x80, 60, 0] },
    ]);
  });

  test('running status without a timestamp byte shares the previous timestamp', () => {
    assert.deepEqual(parse([H(0), T(3), 0xB0, 80, 127, 81, 0, 82, 64]), [
      { t: 3, data: [0xB0, 80, 127] },
      { t: 3, data: [0xB0, 81, 0] },
      { t: 3, data: [0xB0, 82, 64] },
    ]);
  });

  test('running status with its own timestamp byte', () => {
    assert.deepEqual(parse([H(2), T(3), 0xB0, 80, 127, T(9), 80, 0]), [
      { t: 259, data: [0xB0, 80, 127] },
      { t: 265, data: [0xB0, 80, 0] },
    ]);
  });

  test('running status carries over to the next packet', () => {
    const st = createBleMidiState();
    parse([H(0), T(1), 0x92, 64, 90], st);
    assert.deepEqual(parse([H(0), T(2), 64, 0], st), [{ t: 2, data: [0x92, 64, 0] }]);
  });

  test('timestamp low wrap inside a packet increments the high part', () => {
    assert.deepEqual(parse([H(3), T(126), 0x90, 60, 1, T(2), 0x80, 60, 0]), [
      { t: (3 << 7) | 126, data: [0x90, 60, 1] },
      { t: (4 << 7) | 2, data: [0x80, 60, 0] },
    ]);
  });

  test('the 13-bit timestamp wraps from 8191 to 0', () => {
    assert.deepEqual(parse([H(63), T(127), 0xB0, 1, 2, T(0), 0xB0, 1, 3]), [
      { t: 8191, data: [0xB0, 1, 2] },
      { t: 0, data: [0xB0, 1, 3] },
    ]);
  });

  test('interleaved real-time bytes are emitted and keep running status', () => {
    assert.deepEqual(parse([H(0), T(1), 0xB0, 80, 127, T(2), 0xF8, 81, 0, T(4), 0xFE, T(5), 82, 1]), [
      { t: 1, data: [0xB0, 80, 127] },
      { t: 2, data: [0xF8] },
      { t: 2, data: [0xB0, 81, 0] },
      { t: 4, data: [0xFE] },
      { t: 5, data: [0xB0, 82, 1] },
    ]);
  });

  test('SysEx across two packets is emitted once, when F7 arrives', () => {
    const st = createBleMidiState();
    assert.deepEqual(parse([H(0), T(1), 0xF0, 0x7D, 0x01, 0x02], st), []);
    assert.ok(st.sysex, 'SysEx stays open between packets');
    assert.deepEqual(parse([H(0), 0x03, 0x04, T(9), 0xF7], st), [{ t: 9, data: [0xF0, 0x7D, 1, 2, 3, 4, 0xF7] }]);
    assert.equal(st.sysex, null);
    // SysEx cleared running status: a following data byte is stray.
    assert.deepEqual(parse([H(0), T(10), 60, 0], st), []);
  });

  test('real-time inside an open SysEx does not end it', () => {
    const st = createBleMidiState();
    assert.deepEqual(parse([H(0), T(1), 0xF0, 0x10, T(2), 0xF8, 0x11], st), [{ t: 2, data: [0xF8] }]);
    assert.deepEqual(parse([H(0), T(3), 0xF7], st), [{ t: 3, data: [0xF0, 0x10, 0x11, 0xF7] }]);
  });

  test('another status aborts an open SysEx; system common clears running status', () => {
    const st = createBleMidiState();
    parse([H(0), T(1), 0xF0, 0x10], st);
    assert.deepEqual(parse([H(0), T(2), 0x90, 60, 100], st), [{ t: 2, data: [0x90, 60, 100] }]);
    assert.equal(st.sysex, null);
    assert.deepEqual(parse([H(0), T(3), 0xF3, 5, 61, 0], st), [{ t: 3, data: [0xF3, 5] }]);
    assert.equal(st.runningStatus, 0);
  });

  test('header-only and too-short packets yield nothing', () => {
    assert.deepEqual(parse([]), []);
    assert.deepEqual(parse([H(0)]), []);
    assert.deepEqual(parse([H(0), T(0)]), []);
  });

  test('a malformed header yields nothing and leaves the state alone', () => {
    const st = createBleMidiState();
    assert.deepEqual(parse([0x00, T(1), 0x90, 60, 127], st), []);
    assert.deepEqual(parse([0xC0, T(1), 0x90, 60, 127], st), []);
    assert.deepEqual(parse([0x40, T(1), 0x90, 60, 127], st), []);
    assert.deepEqual(st, createBleMidiState());
  });

  test('a message cut off at the end of the packet is dropped', () => {
    assert.deepEqual(parse([H(0), T(1), 0x90, 60]), []);
    assert.deepEqual(parse([H(0), T(1), 0xB0, 80, 127, 81]), [{ t: 1, data: [0xB0, 80, 127] }]);
  });
});

describe('midiToSwitch [IN §2]', () => {
  const port = { manufacturer: 'Acme', name: 'FS-1' };
  test('Note On is a press, Note Off and Note On velocity 0 are releases', () => {
    assert.deepEqual(midiToSwitch([0x90, 60, 100], 5, port), {
      source: 'midi', deviceKey: 'midi:Acme:FS-1', deviceName: 'FS-1', time: 5, control: 'note:1:60', value: 100, pressed: true,
    });
    assert.equal(midiToSwitch([0x80, 60, 64], 6, port).pressed, false);
    const z = midiToSwitch([0x93, 60, 0], 7, port);
    assert.equal(z.pressed, false);
    assert.equal(z.control, 'note:4:60');
  });
  test('CC uses the sustain convention (≥ 64 pressed) for any controller', () => {
    assert.equal(midiToSwitch([0xB0, 80, 64], 0, port).pressed, true);
    assert.equal(midiToSwitch([0xB0, 80, 63], 0, port).pressed, false);
    assert.deepEqual(midiToSwitch([0xBF, 7, 127], 0, port).control, 'cc:16:7');
  });
  test('Program Change is a trigger (tap only)', () => {
    assert.deepEqual(midiToSwitch([0xC0, 5], 9, port), {
      source: 'midi', deviceKey: 'midi:Acme:FS-1', deviceName: 'FS-1', time: 9, control: 'pc:1:5', value: 127, pressed: true, trigger: true,
    });
  });
  test('clock, active sensing, SysEx, pitch bend, data bytes and short messages are ignored', () => {
    for (const d of [[0xF8], [0xFE], [0xF0, 1, 0xF7], [0xE0, 0, 64], [0xA0, 60, 1], [0x40], [], [0x90, 60], [0xB0, 1], [0xC0]]) {
      assert.equal(midiToSwitch(d, 0, port), null, JSON.stringify(d));
    }
  });
  test('device key and unavailable reason', () => {
    assert.equal(midiDeviceKey({ manufacturer: null, name: 'X' }), 'midi::X');
    assert.equal(midiUnavailableReason({}), 'Web MIDI is not available in this browser.');
    assert.equal(midiUnavailableReason({ requestMIDIAccess() {} }), null);
  });
});

/** A fake MIDIInput / MIDIAccess pair. */
function fakeMidi(inputs) {
  const access = { inputs: new Map(inputs.map((i) => [i.id, i])), onstatechange: null };
  return access;
}
function fakeInput(id, name, manufacturer = 'Acme') {
  return { id, name, manufacturer, type: 'input', state: 'connected', onmidimessage: null, closed: 0, close() { this.closed++; return Promise.resolve(); } };
}
const recorder = () => {
  const events = [];
  const released = [];
  return { events, released, ingest: (ev) => events.push(ev), releaseAll: (pred) => released.push(pred) };
};

describe('attachMidi with a fake Web MIDI', { timeout: 10_000 }, () => {
  test('without a prompt it attaches only when the permission is already granted', async () => {
    let requested = 0;
    const nav = {
      permissions: { query: async ({ name }) => ({ state: name === 'midi' ? 'prompt' : 'denied' }) },
      requestMIDIAccess: async () => { requested++; return fakeMidi([]); },
    };
    assert.equal(await attachMidi(recorder(), { nav }), null);
    assert.equal(requested, 0, 'no surprise prompt on load');
    assert.equal(await attachMidi(recorder(), { nav: {} }), null, 'no Web MIDI → null');
  });

  test('granted: hooks every input, maps messages, handles hot-plug and close', async () => {
    const a = fakeInput('a', 'FS-1');
    const access = fakeMidi([a]);
    const nav = { permissions: { query: async () => ({ state: 'granted' }) }, requestMIDIAccess: async (opts) => { assert.equal(opts, undefined, 'no sysex'); return access; } };
    const m = recorder();
    const connected = [];
    const disconnected = [];
    const got = await attachMidi(m, { nav, hooks: { onConnect: (d) => connected.push(d), onDisconnect: (k) => disconnected.push(k) } });
    assert.equal(got, access);
    assert.deepEqual(connected.map((d) => [d.key, d.name, d.source, d.status]), [['midi:Acme:FS-1', 'FS-1', 'midi', 'Connected']]);
    a.onmidimessage({ data: Uint8Array.of(0xB0, 80, 127), timeStamp: 12.5 });
    a.onmidimessage({ data: Uint8Array.of(0xF8), timeStamp: 13 });
    assert.deepEqual(m.events.map((e) => [e.control, e.pressed, e.time]), [['cc:1:80', true, 12.5]]);
    // Hot-plug: a new input is hooked; a disconnected one releases its controls.
    const b = fakeInput('b', 'FS-2');
    access.onstatechange({ port: b });
    assert.equal(typeof b.onmidimessage, 'function');
    access.onstatechange({ port: { ...a, state: 'disconnected' } });
    assert.deepEqual(disconnected, ['midi:Acme:FS-1']);
    assert.equal(m.released.length, 1);
    assert.equal(m.released[0]({ deviceKey: 'midi:Acme:FS-1' }), true);
    assert.equal(m.released[0]({ deviceKey: 'midi:Acme:FS-2' }), false);
    // Output ports are ignored.
    access.onstatechange({ port: { type: 'output', state: 'connected' } });
    // close() stops listening and is not undone by a later state change.
    connected[0].close();
    assert.equal(a.onmidimessage, null);
    assert.equal(a.closed, 1);
    access.onstatechange({ port: a });
    assert.equal(a.onmidimessage, null);
  });

  test('a request promise from the click handler is used as is (prompt path)', async () => {
    const access = fakeMidi([fakeInput('a', 'Pedal')]);
    const nav = { requestMIDIAccess: () => { throw new Error('must not be called again'); } };
    assert.equal(await attachMidi(recorder(), { nav, request: Promise.resolve(access) }), access);
  });

  test('end to end: a momentary CC learned through the manager fires a tap', async () => {
    const clock = new FakeClock();
    const mgr = new FootswitchManager({ storage: mapStorage(), now: () => clock.now, timers: clock, defaults: [], fixed: [] });
    const a = fakeInput('a', 'FS-1');
    await attachMidi(mgr, { nav: {}, request: Promise.resolve(fakeMidi([a])) });
    const cues = [];
    mgr.addEventListener('cue', (e) => cues.push(e.detail));
    const learned = mgr.learn('next');
    a.onmidimessage({ data: Uint8Array.of(0xB0, 80, 127), timeStamp: 0 });
    await flush();
    clock.advance(100);
    a.onmidimessage({ data: Uint8Array.of(0xB0, 80, 0), timeStamp: 100 });
    clock.advance(30);
    const r = await learned;
    assert.equal(r.trigger, false, 'released within 1.5 s: momentary');
    assert.equal(r.binding.control, 'cc:1:80');
    clock.advance(1000);
    a.onmidimessage({ data: Uint8Array.of(0xB0, 80, 127), timeStamp: clock.now });
    assert.deepEqual(cues.map((c) => [c.cue, c.phase]), [['next', 'tap']]);
  });
});

describe('connectBleMidi with a fake Web Bluetooth', { timeout: 10_000 }, () => {
  /** Builds a fake BluetoothDevice whose characteristic records the call order. */
  function fakeBle(name = 'FS-1-WL') {
    const calls = [];
    const listeners = {};
    const chr = {
      value: null,
      _l: [],
      addEventListener(type, fn) { if (type === 'characteristicvaluechanged') this._l.push(fn); },
      removeEventListener(type, fn) { this._l = this._l.filter((f) => f !== fn); },
      readValue: async () => { calls.push('readValue'); throw new Error('read not permitted'); },
      startNotifications: async () => { calls.push('startNotifications'); },
      send(bytes, timeStamp) {
        this.value = new DataView(Uint8Array.from(bytes).buffer);
        for (const fn of this._l) fn({ target: this, timeStamp });
      },
    };
    let failConnects = 0;
    const device = {
      id: 'dev1', name,
      gatt: {
        connected: false,
        connect: async () => {
          calls.push('connect');
          if (failConnects > 0) { failConnects--; throw new Error('out of range'); }
          return { getPrimaryService: async (uuid) => { assert.equal(uuid, BLE_MIDI_SERVICE); return { getCharacteristic: async (c) => { assert.equal(c, BLE_MIDI_IO); return chr; } }; } };
        },
        disconnect: () => { calls.push('disconnect'); [...(listeners.gattserverdisconnected ?? [])].forEach((fn) => fn()); },
      },
      addEventListener(type, fn) { (listeners[type] ??= []).push(fn); },
      removeEventListener(type, fn) { listeners[type] = (listeners[type] ?? []).filter((f) => f !== fn); },
      listenerCount: (type) => (listeners[type] ?? []).length,
      drop() { [...(listeners.gattserverdisconnected ?? [])].forEach((fn) => fn()); },
      failNext(n) { failConnects = n; },
    };
    return { device, chr, calls };
  }

  test('request options, availability and device key', async () => {
    assert.deepEqual(bleRequestOptions(), { filters: [{ services: [BLE_MIDI_SERVICE] }] });
    assert.deepEqual(bleRequestOptions({ showAll: true }), { acceptAllDevices: true, optionalServices: [BLE_MIDI_SERVICE] });
    assert.deepEqual(bleRequestOptions({ name: 'FS-1' }), { filters: [{ name: 'FS-1' }], optionalServices: [BLE_MIDI_SERVICE] });
    assert.equal(BLE_MIDI_SERVICE, BLE_MIDI_SERVICE.toLowerCase());
    assert.equal(await bleUnavailableReason({}), 'Web Bluetooth is not available in this browser.');
    assert.equal(await bleUnavailableReason({ bluetooth: { requestDevice() {}, getAvailability: async () => false } }),
      'Bluetooth is off, or this computer has no Bluetooth adapter.');
    assert.equal(await bleUnavailableReason({ bluetooth: { requestDevice() {}, getAvailability: async () => true } }), null);
    assert.equal(bleDeviceKey({ name: '', id: 'x' }), 'ble-midi:x');
  });

  test('reads once before notifications, maps packets, remembers the name, reconnects the same object', async () => {
    const { device, chr, calls } = fakeBle();
    const storage = mapStorage();
    const m = recorder();
    const status = [];
    const waits = [];
    const got = await connectBleMidi(m, {
      request: Promise.resolve(device), nav: {}, storage, hooks: { onConnect: (d) => status.push(d.status) },
      wait: async (ms) => { waits.push(ms); },
    });
    assert.equal(got, device);
    assert.deepEqual(calls, ['connect', 'readValue', 'startNotifications'], 'readValue (pairing) before startNotifications');
    assert.equal(storage.map.get(LS.footswitchLastBle), 'FS-1-WL');
    assert.deepEqual(status, ['Connected']);
    // A CC press and a running-status release in one packet, plus clock (ignored).
    chr.send([H(0), T(1), 0xB0, 80, 127, T(2), 0xF8, 80, 0], 42);
    assert.deepEqual(m.events.map((e) => [e.source, e.deviceKey, e.deviceName, e.control, e.pressed, e.time]), [
      ['ble-midi', 'ble-midi:FS-1-WL', 'FS-1-WL', 'cc:1:80', true, 42],
      ['ble-midi', 'ble-midi:FS-1-WL', 'FS-1-WL', 'cc:1:80', false, 42],
    ]);
    // Unexpected disconnect: release held controls, retry with backoff until connect works.
    device.failNext(2);
    device.drop();
    for (let i = 0; i < 10; i++) await flush();
    assert.equal(m.released.length, 1);
    assert.deepEqual(waits, [1000, 2000, 4000]);
    assert.deepEqual(status, ['Connected', 'Reconnecting…', 'Connected']);
    chr.send([H(0), T(3), 0x90, 61, 100], 50);
    assert.equal(m.events.length, 3, 'one listener after reconnecting (no duplicate events)');
  });

  test('close(): no reconnect, no further events', async () => {
    const { device, chr } = fakeBle('Pedal');
    const m = recorder();
    const infos = [];
    const gone = [];
    const waits = [];
    await connectBleMidi(m, { request: Promise.resolve(device), nav: {}, storage: null, hooks: { onConnect: (d) => infos.push(d), onDisconnect: (k) => gone.push(k) }, wait: async (ms) => { waits.push(ms); } });
    infos[0].close();
    await flush();
    assert.deepEqual(gone, ['ble-midi:Pedal']);
    assert.deepEqual(waits, [], 'no reconnect after a manual disconnect');
    chr.send([H(0), T(1), 0x90, 60, 100], 1);
    assert.equal(m.events.length, 0);
  });

  test('gave up, then Reconnect, then Disconnect: one listener, and the old connection never reconnects', async () => {
    const { device, chr, calls } = fakeBle('Pedal');
    const m = recorder();
    const infos = [];
    const opts = { nav: {}, storage: null, hooks: { onConnect: (d) => infos.push(d) }, wait: async () => {} };
    await connectBleMidi(m, { ...opts, request: Promise.resolve(device) });
    device.failNext(99);                                 // out of range: every backoff attempt fails
    device.drop();
    for (let i = 0; i < 20; i++) await flush();
    assert.equal(infos.at(-1).status, 'Disconnected');
    assert.equal(device.listenerCount('gattserverdisconnected'), 0, 'the old connection gave up and let go');
    device.failNext(0);
    await connectBleMidi(m, { ...opts, request: Promise.resolve(device) });  // "Reconnect «Pedal»"
    assert.equal(infos.at(-1).status, 'Connected');
    assert.equal(device.listenerCount('gattserverdisconnected'), 1);
    const connects = calls.filter((c) => c === 'connect').length;
    infos.at(-1).close();                                // the user's Disconnect
    for (let i = 0; i < 20; i++) await flush();
    assert.equal(calls.filter((c) => c === 'connect').length, connects, 'no reconnect after the Disconnect');
    assert.equal(infos.at(-1).status, 'Connected', 'no further status after the Disconnect');
    assert.equal(device.listenerCount('gattserverdisconnected'), 0);
    chr.send([H(0), T(1), 0x90, 60, 100], 1);
    assert.equal(m.events.length, 0, 'no events after the Disconnect');
  });

  test('Reconnect while the old connection still retries retires it (one listener, no duplicate events)', async () => {
    const { device, chr } = fakeBle('Pedal');
    const m = recorder();
    const infos = [];
    let release;
    const gate = new Promise((r) => { release = r; });
    await connectBleMidi(m, { request: Promise.resolve(device), nav: {}, storage: null, hooks: { onConnect: (d) => infos.push(d) }, wait: () => gate });
    device.drop();                                       // old connection: Reconnecting…, waiting on the gate
    await flush();
    assert.equal(infos.at(-1).status, 'Reconnecting…');
    await connectBleMidi(m, { request: Promise.resolve(device), nav: {}, storage: null, hooks: { onConnect: (d) => infos.push(d) }, wait: async () => {} });
    release();
    for (let i = 0; i < 20; i++) await flush();
    assert.equal(device.listenerCount('gattserverdisconnected'), 1);
    assert.deepEqual(infos.map((d) => d.status), ['Connected', 'Reconnecting…', 'Connected']);
    chr.send([H(0), T(1), 0x90, 60, 100], 1);
    assert.equal(m.events.length, 1, 'one characteristic listener');
  });
});
