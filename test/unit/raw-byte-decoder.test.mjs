// Unit tests for the generic HID/USB byte/bit decoder (js/input/raw-byte-decoder.js) and the WebHID and
// WebUSB sources built on it (js/input/sources/hid.js, usb.js), driven through fake devices
// (ARCHITECTURE.md §2.12, §12 N1; [IN §4, §5]).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { RawByteDecoder, SETTLE_MS, isProtectedHidUsage, rawControlId } from '../../js/input/raw-byte-decoder.js';
import {
  HID_BLOCKED_STATUS, HID_BLOCKED_WARNING, closeHid, hidDeviceKey, hidUnavailableReason, openHid, readableCollections, requestHid, restoreHid, watchHid,
} from '../../js/input/sources/hid.js';
import { PROTECTED_USB_CLASSES, USB_FILTERS, openUsb, usbDeviceKey, usbUnavailableReason } from '../../js/input/sources/usb.js';
import { FootswitchManager } from '../../js/input/footswitch-manager.js';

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
const flush = async (n = 5) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const mapStorage = () => {
  const m = new Map();
  return { map: m, getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) };
};
const REPORT = { source: 'hid', deviceKey: 'hid:1:2:Pedal', deviceName: 'Pedal' };
/** Feed a report with the given bytes at clock time. */
const feedOf = (dec, clock, reportId = 0) => (bytes) => dec.feed({ ...REPORT, reportId, bytes: Uint8Array.from(bytes), time: clock.now });

describe('isProtectedHidUsage (Chrome strips these input reports) [IN §4]', () => {
  test('keyboard page, FIDO and the protected generic-desktop usages', () => {
    for (const [p, u] of [[0x07, 0], [0x07, 0x22], [0xF1D0, 1], [0x01, 0x01], [0x01, 0x02], [0x01, 0x06], [0x01, 0x07],
      [0x01, 0x80], [0x01, 0x8F], [0x01, 0xA0], [0x01, 0xB6]]) {
      assert.equal(isProtectedHidUsage(p, u), true, `0x${p.toString(16)}/0x${u.toString(16)}`);
    }
  });
  test('consumer, vendor, gamepad, joystick, button page and the gaps are readable', () => {
    for (const [p, u] of [[0x0C, 1], [0xFF00, 1], [0xFFFF, 0], [0x01, 0x04], [0x01, 0x05], [0x01, 0x08], [0x01, 0x90],
      [0x01, 0x9F], [0x01, 0xB7], [0x09, 1]]) {
      assert.equal(isProtectedHidUsage(p, u), false, `0x${p.toString(16)}/0x${u.toString(16)}`);
    }
  });
  test('rawControlId', () => {
    assert.equal(rawControlId({ reportId: 2, byte: 3, mask: 4, value: 4 }), 'r2:b3:m4:v4');
  });
});

describe('RawByteDecoder learn and decode', { timeout: 10_000 }, () => {
  test('bitfield button: noisy bytes ignored during settle, mask = prev ^ cur', async () => {
    const clock = new FakeClock();
    const out = [];
    const dec = new RawByteDecoder((ev) => out.push(ev), { timers: clock });
    const feed = feedOf(dec, clock);
    feed([0x01, 0x00, 0x10]);                            // first report (byte 0 has a bit set already)
    const learned = dec.learn();
    assert.equal(dec.learning, true);
    clock.advance(100);
    feed([0x01, 0x00, 0x11]);                            // byte 2 jitters during the hands-off period
    clock.advance(SETTLE_MS);
    assert.equal(dec.settling, false);
    feed([0x01, 0x00, 0x12]);                            // byte 2 keeps changing: noisy, ignored
    feed([0x05, 0x00, 0x13]);                            // press: byte 0 bit 0x04 (bit 0x01 stays set)
    const c = await learned;
    assert.deepEqual(c, { id: 'r0:b0:m4:v4', reportId: 0, byte: 0, mask: 4, value: 4 });
    assert.equal(dec.learning, false);
    assert.deepEqual(out.map((e) => [e.control, e.pressed, Boolean(e.raw)]), [['r0:b0:m4:v4', true, true]], 'the learned press is emitted with raw');
    // The control is now decoded: release and press again; byte 2 noise does not matter.
    feed([0x01, 0x00, 0x14]);
    feed([0x05, 0x00, 0x15]);
    feed([0x05, 0x00, 0x16]);                            // no change of the control: nothing
    assert.deepEqual(out.slice(1).map((e) => [e.control, e.pressed, e.value]), [['r0:b0:m4:v4', false, 0], ['r0:b0:m4:v4', true, 1]]);
  });

  test('array slot: a byte going from 0 to a value with several bits set gets mask 0xFF', async () => {
    const clock = new FakeClock();
    const out = [];
    const dec = new RawByteDecoder((ev) => out.push(ev), { timers: clock });
    const feed = feedOf(dec, clock, 1);
    const learned = dec.learn();
    clock.advance(SETTLE_MS);
    feed([0x00, 0x00, 0x1E, 0x00]);                      // unseen report counts as zeros; usage 0x1E in slot byte 2
    assert.deepEqual(await learned, { id: 'r1:b2:m255:v30', reportId: 1, byte: 2, mask: 0xFF, value: 0x1E });
    feed([0x00, 0x00, 0x1F, 0x00]);                      // another usage in the same slot: this control released
    feed([0x00, 0x00, 0x1E, 0x00]);                      // pressed again
    feed([0x00, 0x00, 0x00, 0x00]);                      // released
    assert.deepEqual(out.map((e) => e.pressed), [true, false, true, false]);
    // Other report ids never touch this control.
    dec.feed({ ...REPORT, reportId: 2, bytes: Uint8Array.of(0, 0, 0x1E, 0), time: 0 });
    assert.equal(out.length, 4);
  });

  test('a release edge is not learned; the next press is', async () => {
    const clock = new FakeClock();
    const dec = new RawByteDecoder(() => {}, { timers: clock });
    const feed = feedOf(dec, clock);
    feed([0x08]);                                        // held before learn
    const learned = dec.learn();
    clock.advance(SETTLE_MS);
    feed([0x00]);                                        // released: skipped
    feed([0x02]);                                        // single bit from 0: bitfield mask 0x02
    assert.deepEqual(await learned, { id: 'r0:b0:m2:v2', reportId: 0, byte: 0, mask: 2, value: 2 });
  });

  test('timeout rejects; cancelLearn rejects with AbortError; 0 means no timeout', async () => {
    const clock = new FakeClock();
    const dec = new RawByteDecoder(() => {}, { timers: clock });
    const a = dec.learn(10000);
    clock.advance(10000);
    await assert.rejects(a, /learn timeout/);
    const b = dec.learn(0);
    clock.advance(60000);
    assert.equal(dec.learning, true, 'no timeout with 0');
    dec.cancelLearn();
    await assert.rejects(b, (e) => e.name === 'AbortError');
    assert.equal(dec.learning, false);
    assert.equal(clock.pending, 0, 'no timer left behind');
  });

  test('setControls rebuilds ids and drops malformed controls', () => {
    const dec = new RawByteDecoder(() => {});
    dec.setControls([{ reportId: 0, byte: 1, mask: 2, value: 2 }, { reportId: 0, byte: 1, mask: 2, value: 2, id: 'stale' }, { byte: 1 }, null]);
    assert.deepEqual(dec.controls, [{ id: 'r0:b1:m2:v2', reportId: 0, byte: 1, mask: 2, value: 2 }]);
  });
});

/** A fake HIDDevice. */
function fakeHidDevice({ collections = [{ usagePage: 0xFF00, usage: 1, inputReports: [{}] }], productName = 'Pedal', vendorId = 0x1234, productId = 0xab } = {}) {
  const l = [];
  return {
    vendorId, productId, productName, collections, opened: false, opens: 0, closes: 0,
    async open() { this.opens++; this.opened = true; },
    async close() { this.closes++; this.opened = false; },
    addEventListener(type, fn) { if (type === 'inputreport') l.push(fn); },
    get listeners() { return l.length; },
    report(reportId, bytes, timeStamp) {
      const u8 = Uint8Array.from(bytes);
      for (const fn of l) fn({ reportId, data: new DataView(u8.buffer), timeStamp });
    },
  };
}

describe('WebHID source with fake devices', { timeout: 10_000 }, () => {
  test('a keyboard-only device is reported as blocked and not opened', async () => {
    const d = fakeHidDevice({ collections: [{ usagePage: 0x01, usage: 0x06, inputReports: [{}] }, { usagePage: 0x0C, usage: 1, inputReports: [] }] });
    assert.deepEqual(readableCollections(d), []);
    const infos = [];
    const r = await openHid({ ingest() {}, releaseAll() {} }, d, { hooks: { onConnect: (i) => infos.push(i) } });
    assert.equal(r.decoder, null);
    assert.equal(r.warning, HID_BLOCKED_WARNING);
    assert.equal(d.opens, 0);
    assert.deepEqual(infos.map((i) => [i.status, i.source]), [[HID_BLOCKED_STATUS, 'hid']]);
  });

  test('opens readable devices, decodes bound controls, never double-listens, closes', async () => {
    const events = [];
    const released = [];
    const m = { ingest: (e) => events.push(e), releaseAll: (p) => released.push(p) };
    const d = fakeHidDevice();
    const key = hidDeviceKey(d);
    assert.equal(key, 'hid:1234:ab:Pedal');
    const controlsFor = (k) => (k === key ? [{ reportId: 3, byte: 0, mask: 1, value: 1 }] : []);
    const infos = [];
    const disc = [];
    const hooks = { onConnect: (i) => infos.push(i), onDisconnect: (k) => disc.push(k) };
    const r = await openHid(m, d, { hooks, controlsFor });
    assert.equal(d.opens, 1);
    assert.equal(r.warning, null);
    await openHid(m, d, { hooks, controlsFor });          // restore + connect event: same device
    assert.equal(d.listeners, 1, 'one inputreport listener');
    d.report(3, [0x01], 7.5);
    d.report(3, [0x00], 8.5);
    assert.deepEqual(events.map((e) => [e.source, e.deviceKey, e.control, e.pressed, e.time]), [
      ['hid', key, 'r3:b0:m1:v1', true, 7.5], ['hid', key, 'r3:b0:m1:v1', false, 8.5]]);
    closeHid(m, d, hooks);
    assert.equal(d.closes, 1);
    assert.deepEqual(disc, [key]);
    assert.equal(released[0]({ deviceKey: key }), true);
    await openHid(m, d, { hooks, controlsFor });          // reopened after close: same listener
    assert.equal(d.opens, 2);
    assert.equal(d.listeners, 1);
    assert.equal(infos.at(-1).status, 'Connected');
  });

  test('request, restore and hot-plug through a fake navigator.hid', async () => {
    const m = { ingest() {}, releaseAll: (p) => released.push(p) };
    const released = [];
    const a = fakeHidDevice({ productName: 'A' });
    const b = fakeHidDevice({ productName: 'B' });
    const hidL = {};
    const nav = {
      hid: {
        requestDevice: async (opts) => { assert.deepEqual(opts, { filters: [] }); return [a]; },
        getDevices: async () => [b],
        addEventListener: (t, fn) => { hidL[t] = fn; },
        removeEventListener: (t) => { delete hidL[t]; },
      },
    };
    assert.equal(hidUnavailableReason(nav), null);
    assert.equal(hidUnavailableReason({}), 'WebHID is not available in this browser.');
    const disc = [];
    const res = await requestHid(m, { nav });
    assert.equal(res[0].device, a);
    assert.equal((await restoreHid(m, { nav }))[0].device, b);
    assert.deepEqual(await restoreHid(m, { nav: {} }), []);
    const stop = watchHid(m, { nav, hooks: { onDisconnect: (k) => disc.push(k) } });
    hidL.disconnect({ device: b });
    assert.deepEqual(disc, ['hid:1234:ab:B']);
    assert.equal(released.length, 1);
    stop();
    assert.deepEqual(Object.keys(hidL), []);
  });
});

describe('HID learn through the FootswitchManager', { timeout: 10_000 }, () => {
  function setup(storage = mapStorage()) {
    const clock = new FakeClock();
    const mgr = new FootswitchManager({ storage, now: () => clock.now, timers: clock, defaults: [], fixed: [] });
    const d = fakeHidDevice();
    const key = hidDeviceKey(d);
    const controlsFor = (k) => mgr.bindings.filter((b) => b.deviceKey === k && b.raw).map((b) => b.raw);
    return { clock, mgr, d, key, controlsFor, storage };
  }

  test('momentary button: learned with raw, survives a reload, fires its cue', async () => {
    const { clock, mgr, d, key, controlsFor, storage } = setup();
    const { decoder } = await openHid(mgr, d, { controlsFor });
    decoder.timers = clock;
    const cues = [];
    mgr.addEventListener('cue', (e) => cues.push([e.detail.cue, e.detail.phase]));
    const learned = mgr.learn('again');
    decoder.learn(0);
    d.report(0, [0x00, 0x40], clock.now);               // hands off: byte 1 is a counter
    clock.advance(SETTLE_MS);
    d.report(0, [0x00, 0x41], clock.now);
    d.report(0, [0x08, 0x42], clock.now);               // press
    await flush();
    clock.advance(200);
    d.report(0, [0x00, 0x43], clock.now);               // release within 1.5 s
    clock.advance(30);
    const r = await learned;
    assert.equal(r.trigger, false);
    assert.equal(r.binding.control, 'r0:b0:m8:v8');
    assert.deepEqual(r.binding.raw, { id: 'r0:b0:m8:v8', reportId: 0, byte: 0, mask: 8, value: 8 });
    assert.equal(r.binding.deviceKey, key);
    assert.equal(r.binding.deviceName, 'Pedal');
    assert.deepEqual(cues, [], 'the learned press fires nothing');
    // Reload: a new manager and a new decoder rebuilt from the stored bindings.
    const again = setup(storage);
    const d2 = fakeHidDevice();
    const r2 = await openHid(again.mgr, d2, { controlsFor: again.controlsFor });
    assert.deepEqual(r2.decoder.controls.map((c) => c.id), ['r0:b0:m8:v8']);
    const cues2 = [];
    again.mgr.addEventListener('cue', (e) => cues2.push([e.detail.cue, e.detail.phase, e.detail.source]));
    d2.report(0, [0x08, 0], 0);
    assert.deepEqual(cues2, [['again', 'tap', 'hid']]);
  });

  test('no release within 1.5 s: the HID control latches (trigger)', async () => {
    const { clock, mgr, d, controlsFor } = setup();
    const { decoder } = await openHid(mgr, d, { controlsFor });
    decoder.timers = clock;
    const learned = mgr.learn('next');
    decoder.learn(0);
    clock.advance(SETTLE_MS);
    d.report(0, [0x01], clock.now);
    await flush();
    clock.advance(1500);
    const r = await learned;
    assert.equal(r.trigger, true);
    assert.equal(r.binding.trigger, true);
  });
});

/** A fake USBDevice whose IN endpoint returns queued transfers. */
function fakeUsb({ interfaces }) {
  const queue = [];
  let wake = null;
  const dev = {
    vendorId: 0x2341, productId: 0x8036, serialNumber: 'S1', productName: 'DIY pedal', opened: false, configuration: null,
    claimed: [], halts: 0,
    async open() { this.opened = true; },
    async selectConfiguration() { this.configuration = { interfaces }; },
    async claimInterface(n) { if (interfaces.find((i) => i.interfaceNumber === n)?.osOwned) throw new Error('busy'); this.claimed.push(n); },
    async clearHalt() { this.halts++; },
    async close() { this.opened = false; wake?.({ status: 'ok', data: null }); },
    transferIn() {
      if (queue.length) return Promise.resolve(queue.shift());
      return new Promise((r) => { wake = (x) => { wake = null; r(x); }; });
    },
    push(r) { if (wake) wake(r); else queue.push(r); },
  };
  return dev;
}
const iface = (interfaceNumber, interfaceClass, endpoints, extra = {}) => ({
  interfaceNumber, ...extra, alternate: { interfaceClass, endpoints },
});
const epIn = (endpointNumber, type = 'interrupt') => ({ endpointNumber, direction: 'in', type, packetSize: 8 });

describe('WebUSB source with fake devices', { timeout: 10_000 }, () => {
  test('constants and availability', () => {
    assert.deepEqual([...PROTECTED_USB_CLASSES].sort((a, b) => a - b), [0x01, 0x03, 0x08, 0x0B, 0x0E, 0x10, 0xE0]);
    assert.deepEqual(USB_FILTERS, [{ classCode: 0xFF }]);
    assert.equal(usbUnavailableReason({}), 'WebUSB is not available in this browser.');
    assert.equal(usbUnavailableReason({ usb: { requestDevice() {} } }), null);
  });

  test('skips protected and OS-owned interfaces, reads the vendor interface, handles a stall', async () => {
    const dev = fakeUsb({
      interfaces: [
        iface(0, 0x01, [epIn(1)]),                       // audio (USB-MIDI): protected
        iface(1, 0x03, [epIn(2)]),                       // HID: protected
        iface(2, 0xFF, [epIn(3)], { osOwned: true }),    // vendor, but the OS driver owns it
        iface(3, 0xFF, [{ endpointNumber: 4, direction: 'out', type: 'bulk' }, epIn(5, 'bulk')]),
      ],
    });
    const events = [];
    const m = { ingest: (e) => events.push(e), releaseAll() {} };
    let t = 100;
    const key = usbDeviceKey(dev);
    assert.equal(key, 'usb:2341:8036:S1');
    const r = await openUsb(m, dev, { controlsFor: () => [{ reportId: 5, byte: 1, mask: 2, value: 2 }], now: () => t });
    assert.deepEqual(dev.claimed, [3]);
    dev.push({ status: 'stall' });
    dev.push({ status: 'ok', data: new DataView(Uint8Array.of(0, 2).buffer) });
    await flush();
    t = 150;
    dev.push({ status: 'ok', data: new DataView(Uint8Array.of(0, 0).buffer) });
    await flush();
    assert.equal(dev.halts, 1);
    assert.deepEqual(events.map((e) => [e.source, e.deviceKey, e.control, e.pressed, e.time]), [
      ['usb', key, 'r5:b1:m2:v2', true, 100], ['usb', key, 'r5:b1:m2:v2', false, 150]]);
    assert.ok(r.decoder);
    await dev.close();
    await flush();
  });

  test('no claimable interface: closes the device and throws', async () => {
    const dev = fakeUsb({ interfaces: [iface(0, 0x03, [epIn(1)]), iface(1, 0xFF, [{ endpointNumber: 2, direction: 'out', type: 'bulk' }])] });
    await assert.rejects(openUsb({ ingest() {}, releaseAll() {} }, dev), /no vendor-specific interface/);
    assert.equal(dev.opened, false);
  });
});
