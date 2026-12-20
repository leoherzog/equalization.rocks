// Web MIDI source: USB-MIDI pedals and BLE-MIDI pedals paired in the OS (ARCHITECTURE.md §2.12, §9.3;
// [IN §2]).
//
// - Note On with velocity > 0 is a press; Note Off or Note On velocity 0 a release.
// - CC uses the sustain convention for any controller number: ≥ 64 pressed, ≤ 63 released.
// - Program Change has no release: it is a trigger (every message is a tap).
// - Clock, active sensing, SysEx and other system messages are ignored.
// - `requestMIDIAccess()` is called without sysex. On page load it is called only when the permission
//   is already 'granted' (no surprise prompt); from the Connect button the click handler makes the
//   request call itself and passes the pending promise in (`request`).
// - Hot-plug: `statechange`; a disconnected input releases its held controls (never leave a vamp held).
//
// Browser globals are used only inside the functions (`nav` defaults to globalThis.navigator).

/** @typedef {{ ingest(ev: object): void, releaseAll(pred: (ev: any) => boolean): void }} ManagerLike */
/**
 * What a source reports to the footswitch service about a device.
 * @typedef {{ key: string, name: string, source: string, status: string, close?: () => void,
 *             decoder?: import('../raw-byte-decoder.js').RawByteDecoder|null, warning?: string|null }} DeviceInfo
 * @typedef {{ onConnect?: (d: DeviceInfo) => void, onDisconnect?: (key: string) => void }} SourceHooks
 */

/** @param {{ manufacturer?: string|null, name?: string|null }} port */
export const midiDeviceKey = (port) => `midi:${port.manufacturer ?? ''}:${port.name ?? ''}`;

/**
 * Turn one MIDI message into a normalized switch event, or null for messages a pedal does not need.
 * @param {Uint8Array|ArrayLike<number>} data
 * @param {number} time performance.now() timebase
 * @param {{ manufacturer?: string|null, name?: string|null }} port
 * @returns {import('../footswitch-manager.js').SwitchEvent|null}
 */
export function midiToSwitch(data, time, port) {
  const st = data[0];
  if (st === undefined || st < 0x80 || st >= 0xF0) return null; // data byte, clock, active sensing, SysEx, system
  const type = st & 0xF0;
  const ch = (st & 0x0F) + 1;
  const base = { source: 'midi', deviceKey: midiDeviceKey(port), deviceName: port.name ?? 'MIDI', time };
  if (type === 0x90 || type === 0x80) {
    if (data.length < 3) return null;
    const on = type === 0x90 && data[2] > 0;
    return { ...base, control: `note:${ch}:${data[1]}`, value: on ? data[2] : 0, pressed: on };
  }
  if (type === 0xB0) {
    if (data.length < 3) return null;
    return { ...base, control: `cc:${ch}:${data[1]}`, value: data[2], pressed: data[2] >= 64 };
  }
  if (type === 0xC0) {
    if (data.length < 2) return null;
    return { ...base, control: `pc:${ch}:${data[1]}`, value: 127, pressed: true, trigger: true };
  }
  return null;
}

/**
 * Why Web MIDI cannot be used here, or null when it can.
 * @param {any} [nav]
 */
export function midiUnavailableReason(nav = globalThis.navigator) {
  return nav && typeof nav.requestMIDIAccess === 'function' ? null : 'Web MIDI is not available in this browser.';
}

/**
 * Attach every MIDI input to the manager.
 * @param {ManagerLike} manager
 * @param {{ prompt?: boolean, request?: Promise<MIDIAccess>, nav?: any, hooks?: SourceHooks }} [opts]
 *   `request`: the pending `navigator.requestMIDIAccess()` made in a click handler; without it, `prompt`
 *   false (the default) attaches only when the permission is already granted, and returns null otherwise.
 * @returns {Promise<MIDIAccess|null>}
 */
export async function attachMidi(manager, { prompt = false, request, nav = globalThis.navigator, hooks = {} } = {}) {
  if (!request) {
    if (midiUnavailableReason(nav)) return null;
    if (!prompt) {
      const p = await nav.permissions?.query({ name: /** @type {PermissionName} */ ('midi') }).catch(() => null);
      if (p?.state !== 'granted') return null;
    }
    request = nav.requestMIDIAccess();                   // no sysex
  }
  const access = await request;
  /** keys the user disconnected: not re-hooked on later state changes of this access */
  const closed = new Set();
  /** @param {MIDIInput} input */
  const hook = (input) => {
    const key = midiDeviceKey(input);
    if (closed.has(key)) return;
    input.onmidimessage = (e) => {
      const ev = midiToSwitch(/** @type {Uint8Array} */ (e.data), e.timeStamp, input);
      if (ev) manager.ingest(ev);
    };
    hooks.onConnect?.({
      key,
      name: input.name || 'MIDI input',
      source: 'midi',
      status: 'Connected',
      close: () => {
        closed.add(key);
        input.onmidimessage = null;
        manager.releaseAll((s) => s.deviceKey === key);
        Promise.resolve(input.close?.()).catch(() => {});
      },
    });
  };
  access.inputs.forEach(hook);
  access.onstatechange = (e) => {
    const port = /** @type {MIDIConnectionEvent} */ (e).port;
    if (!port || port.type !== 'input') return;
    if (port.state === 'connected') hook(/** @type {MIDIInput} */ (port));
    else {
      const key = midiDeviceKey(port);
      manager.releaseAll((s) => s.deviceKey === key);  // never leave a vamp held
      hooks.onDisconnect?.(key);
    }
  };
  return access;
}
