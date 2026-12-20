// Web Bluetooth BLE-MIDI source: BLE-MIDI pedals connected directly, needed on Windows where OS-paired
// BLE-MIDI is not dependable (ARCHITECTURE.md §2.12, §9.3; [IN §3]).
//
// - MIDI service 03b80e5a-ede8-4b33-a751-6ce34ec4c700, I/O characteristic 7772e5db-3868-4112-a1a9-f2669d106bf3
//   (lowercase, as Web Bluetooth requires). The HID-over-GATT service is blocklisted, so BLE page
//   turners are read as keyboards instead (keyboard source).
// - `requestDevice()` needs transient user activation and always shows the chooser, so the click
//   handler makes that call itself and passes the pending promise in (`request`). `getDevices()` is
//   still behind a flag, so every page load needs a "Reconnect «name»" click; the last device name is
//   kept under `session.footswitch.lastBle`.
// - One `readValue()` before `startNotifications()` (errors ignored) lets devices that require bonding
//   show the OS pairing prompt. Packets go through the BLE-MIDI parser and the MIDI mapping; the event's
//   `timeStamp` (host arrival) is the cue time.
// - After `gattserverdisconnected` the held controls are released and the same BluetoothDevice object
//   is reconnected with backoff (1, 2, 4, 8, 16 s; no gesture needed for the same object).
//
// Browser globals are used only inside the functions.

import { LS } from '../../contracts/constants.js';
import { createBleMidiState, parseBleMidiPacket } from '../ble-midi.js';
import { midiToSwitch } from './midi.js';

/** @typedef {import('./midi.js').SourceHooks} SourceHooks */
/** @typedef {{ ingest(ev: object): void, releaseAll(pred: (ev: any) => boolean): void }} ManagerLike */

export const BLE_MIDI_SERVICE = '03b80e5a-ede8-4b33-a751-6ce34ec4c700';
export const BLE_MIDI_IO = '7772e5db-3868-4112-a1a9-f2669d106bf3';
/** Reconnect delays after an unexpected disconnect, in ms. */
export const RECONNECT_DELAYS_MS = Object.freeze([1000, 2000, 4000, 8000, 16000]);

/**
 * The `requestDevice()` options: pedals that advertise the MIDI service, or (showAll) every device with
 * the MIDI service allowed, or (name) the remembered device by name.
 * @param {{ showAll?: boolean, name?: string }} [opts]
 */
export function bleRequestOptions({ showAll = false, name } = {}) {
  if (name) return { filters: [{ name }], optionalServices: [BLE_MIDI_SERVICE] };
  return showAll
    ? { acceptAllDevices: true, optionalServices: [BLE_MIDI_SERVICE] }
    : { filters: [{ services: [BLE_MIDI_SERVICE] }] };
}

/**
 * Why direct Bluetooth MIDI cannot be used here, or null. Checks `getAvailability()` when present.
 * @param {any} [nav]
 * @returns {Promise<string|null>}
 */
export async function bleUnavailableReason(nav = globalThis.navigator) {
  const bt = nav?.bluetooth;
  if (!bt || typeof bt.requestDevice !== 'function') return 'Web Bluetooth is not available in this browser.';
  try {
    if (typeof bt.getAvailability === 'function' && !(await bt.getAvailability())) {
      return 'Bluetooth is off, or this computer has no Bluetooth adapter.';
    }
  } catch { /* unknown: let the user try */ }
  return null;
}

/** @param {{ name?: string|null, id?: string }} device */
export const bleDeviceKey = (device) => `ble-midi:${device.name || device.id || 'device'}`;

/** The live connection of each BluetoothDevice object → its retire function. @type {WeakMap<object, () => void>} */
const LIVE = new WeakMap();

/**
 * Connect a BLE-MIDI pedal.
 * @param {ManagerLike} manager
 * @param {{ request?: Promise<BluetoothDevice>, showAll?: boolean, nav?: any, hooks?: SourceHooks,
 *           storage?: { setItem(k: string, v: string): void } | null,
 *           wait?: (ms: number) => Promise<void> }} [opts]
 *   `request`: the pending `navigator.bluetooth.requestDevice(…)` made in a click handler.
 * @returns {Promise<BluetoothDevice>}
 */
export async function connectBleMidi(manager, {
  request, showAll = false, nav = globalThis.navigator, hooks = {}, storage = globalThis.localStorage,
  wait = (ms) => new Promise((r) => globalThis.setTimeout(r, ms)),
} = {}) {
  const device = await (request ?? nav.bluetooth.requestDevice(bleRequestOptions({ showAll })));
  const name = device.name || 'Bluetooth MIDI pedal';
  const port = { name, manufacturer: 'ble' };
  const deviceKey = bleDeviceKey(device);
  let st = createBleMidiState();
  let closed = false;
  /** @type {any} */
  let io = null;

  const onValue = (/** @type {Event} */ e) => {
    const ch = /** @type {any} */ (e.target);
    if (!ch?.value) return;
    for (const m of parseBleMidiPacket(/** @type {DataView} */ (ch.value), st)) {
      const ev = midiToSwitch(m.data, e.timeStamp, port);
      if (ev) manager.ingest({ ...ev, source: 'ble-midi', deviceKey, deviceName: name });
    }
  };

  const info = (/** @type {string} */ status) => ({
    key: deviceKey,
    name,
    source: 'ble-midi',
    status,
    close: () => {
      retire();
      manager.releaseAll((s) => s.deviceKey === deviceKey);
      try { io?.removeEventListener('characteristicvaluechanged', onValue); } catch { /* gone */ }
      try { device.gatt?.disconnect(); } catch { /* already disconnected */ }
      hooks.onDisconnect?.(deviceKey);
    },
  });

  async function connect() {
    const server = await /** @type {BluetoothRemoteGATTServer} */ (device.gatt).connect();
    const svc = await server.getPrimaryService(BLE_MIDI_SERVICE);
    const chr = await svc.getCharacteristic(BLE_MIDI_IO);
    await chr.readValue().catch(() => {});             // may trigger OS pairing on devices that need bonding
    io?.removeEventListener('characteristicvaluechanged', onValue);
    io = chr;
    st = createBleMidiState();
    chr.addEventListener('characteristicvaluechanged', onValue);
    await chr.startNotifications();
  }

  const onGattDisconnected = async () => {
    manager.releaseAll((s) => s.deviceKey === deviceKey);
    if (closed) return;
    hooks.onConnect?.(info('Reconnecting…'));
    for (const delay of RECONNECT_DELAYS_MS) {
      await wait(delay);
      if (closed) return;
      try {
        await connect();
        if (closed) { retire(); return; }               // retired while connecting: drop the new listener
        hooks.onConnect?.(info('Connected'));
        return;
      } catch { /* retry */ }
    }
    retire();                                          // gave up: a later "Reconnect" makes a new connection
    hooks.onConnect?.(info('Disconnected'));
  };
  /** Stop this connection's reconnects and drop its device listener (idempotent). */
  function retire() {
    closed = true;
    device.removeEventListener?.('gattserverdisconnected', onGattDisconnected);
    try { io?.removeEventListener('characteristicvaluechanged', onValue); } catch { /* gone */ }
    if (LIVE.get(device) === retire) LIVE.delete(device);
  }
  // A new connection to the same BluetoothDevice object (Reconnect «name») retires the previous one, so
  // only one disconnect listener is ever attached and an old closure cannot reconnect after Disconnect.
  LIVE.get(device)?.();
  LIVE.set(device, retire);
  device.addEventListener('gattserverdisconnected', onGattDisconnected);
  try {
    await connect();
  } catch (e) {
    retire();
    throw e;
  }
  try { storage?.setItem(LS.footswitchLastBle, device.name ?? ''); } catch { /* storage blocked */ }
  hooks.onConnect?.(info('Connected'));
  return device;
}
