// WebHID source: pedals that are game controllers, consumer-control (media key) or vendor-defined HID
// devices (ARCHITECTURE.md §2.12, §9.3; [IN §4]).
//
// - Chrome strips input reports of protected collections (keyboard, mouse, system control, FIDO): a
//   keyboard-only pedal can be selected and opened but never reports, so it is reported with a warning
//   to use it as a keyboard instead (the keyboard source).
// - Grants persist when the device has a serial number and a product name; `getDevices()` restores
//   them on load without a prompt. Hot-plug via `navigator.hid` connect/disconnect.
// - Reports go through a RawByteDecoder (generic byte/bit learn); its controls are rebuilt from the
//   bindings (`controlsFor(deviceKey)`), so learned HID bindings work after a reload.
// - HIDDevice has no serial number, so the device key is `hid:<vendor>:<product>:<productName>`.
//
// Browser globals are used only inside the functions.

import { RawByteDecoder, isProtectedHidUsage } from '../raw-byte-decoder.js';

/** @typedef {import('./midi.js').SourceHooks} SourceHooks */
/** @typedef {import('./midi.js').DeviceInfo} DeviceInfo */
/** @typedef {{ ingest(ev: object): void, releaseAll(pred: (ev: any) => boolean): void }} ManagerLike */
/**
 * @typedef {{ hooks?: SourceHooks, controlsFor?: (deviceKey: string) => Iterable<object>, nav?: any }} HidOptions
 */

/** Text shown for a device whose reports Chrome blocks. */
export const HID_BLOCKED_WARNING = 'Chrome blocks this device’s keyboard and mouse reports. It works as a keyboard pedal without connecting.';

/** Devices-table status of such a device. */
export const HID_BLOCKED_STATUS = 'Blocked by Chrome: use it as a keyboard pedal';

/** @param {{ vendorId: number, productId: number, productName?: string }} d */
export const hidDeviceKey = (d) => `hid:${d.vendorId.toString(16)}:${d.productId.toString(16)}:${d.productName ?? ''}`;

/**
 * Collections whose input reports a page can read.
 * @param {{ collections?: { usagePage?: number, usage?: number, inputReports?: unknown[] }[] }} d
 */
export function readableCollections(d) {
  return (d.collections ?? []).filter((c) => !isProtectedHidUsage(c.usagePage ?? 0, c.usage ?? 0) && (c.inputReports?.length ?? 0) > 0);
}

/** Why WebHID cannot be used here, or null. @param {any} [nav] */
export function hidUnavailableReason(nav = globalThis.navigator) {
  return nav?.hid && typeof nav.hid.requestDevice === 'function' ? null : 'WebHID is not available in this browser.';
}

/**
 * Why the list of HID devices would stay empty, or null. Chrome for Android has `navigator.hid` before the system can
 * open such devices (Android 17), and only the version tells. A version that stays unknown lets the user try.
 * @param {any} [nav]
 * @returns {Promise<string|null>}
 */
export async function hidSystemReason(nav = globalThis.navigator) {
  if (nav?.userAgentData?.platform !== 'Android') return null;
  const high = await nav.userAgentData.getHighEntropyValues?.(['platformVersion']).catch(() => null);
  return parseInt(high?.platformVersion, 10) < 17 ? 'Android can use these pedals from version 17 on.' : null;
}

/** @type {WeakMap<object, { decoder: RawByteDecoder|null, warning: string|null }>} devices already opened */
const opened = new WeakMap();

/**
 * Open one HID device and feed its reports to the manager through a RawByteDecoder.
 * @param {ManagerLike} manager
 * @param {HIDDevice} d
 * @param {HidOptions} [opts]
 * @returns {Promise<{ device: HIDDevice, decoder: RawByteDecoder|null, warning: string|null }>}
 */
export async function openHid(manager, d, { hooks = {}, controlsFor } = {}) {
  const deviceKey = hidDeviceKey(d);
  const name = d.productName || 'HID device';
  const known = opened.get(d);
  if (known && (d.opened || !known.decoder)) {
    hooks.onConnect?.({ key: deviceKey, name, source: 'hid', status: known.decoder ? 'Connected' : HID_BLOCKED_STATUS, decoder: known.decoder, warning: known.warning, close: () => closeHid(manager, d, hooks) });
    return { device: d, ...known };
  }
  if (!readableCollections(d).length) {
    const r = { decoder: null, warning: HID_BLOCKED_WARNING };
    opened.set(d, r);
    hooks.onConnect?.({ key: deviceKey, name, source: 'hid', status: HID_BLOCKED_STATUS, decoder: null, warning: HID_BLOCKED_WARNING });
    return { device: d, ...r };
  }
  if (!d.opened) await d.open();
  const decoder = known?.decoder ?? new RawByteDecoder((ev) => manager.ingest(ev));
  if (controlsFor) decoder.setControls(controlsFor(deviceKey));
  if (!known) {
    d.addEventListener('inputreport', (e) => {
      const ev = /** @type {HIDInputReportEvent} */ (e);
      const bytes = new Uint8Array(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength);
      decoder.feed({ source: 'hid', deviceKey, deviceName: name, reportId: ev.reportId, bytes, time: ev.timeStamp });
    });
  }
  const r = { decoder, warning: null };
  opened.set(d, r);
  hooks.onConnect?.({ key: deviceKey, name, source: 'hid', status: 'Connected', decoder, warning: null, close: () => closeHid(manager, d, hooks) });
  return { device: d, ...r };
}

/**
 * Close a HID device (the grant stays; it is reopened on the next load or Connect).
 * @param {ManagerLike} manager @param {HIDDevice} d @param {SourceHooks} [hooks]
 */
export function closeHid(manager, d, hooks = {}) {
  const key = hidDeviceKey(d);
  manager.releaseAll((s) => s.deviceKey === key);
  opened.get(d)?.decoder?.cancelLearn();
  Promise.resolve(d.close?.()).catch(() => {});
  hooks.onDisconnect?.(key);
}

/**
 * Open the devices the user picked. `request` is the pending `navigator.hid.requestDevice({filters: []})`
 * made in the click handler.
 * @param {ManagerLike} manager
 * @param {HidOptions & { request?: Promise<HIDDevice[]> }} [opts]
 */
export async function requestHid(manager, { request, nav = globalThis.navigator, ...opts } = {}) {
  const devices = await (request ?? nav.hid.requestDevice({ filters: [] }));
  return Promise.all(devices.map((d) => openHid(manager, d, opts)));
}

/**
 * Reopen every device granted earlier (no prompt).
 * @param {ManagerLike} manager @param {HidOptions} [opts]
 */
export async function restoreHid(manager, { nav = globalThis.navigator, ...opts } = {}) {
  if (hidUnavailableReason(nav)) return [];
  const devices = await nav.hid.getDevices();
  return Promise.all(devices.map((d) => openHid(manager, d, opts).catch((e) => ({ device: d, decoder: null, warning: String(e?.message ?? e) }))));
}

/**
 * Hot-plug: reopen granted devices when they come back, release their controls when they go.
 * @param {ManagerLike} manager @param {HidOptions} [opts]
 * @returns {() => void} stop watching
 */
export function watchHid(manager, { nav = globalThis.navigator, ...opts } = {}) {
  if (hidUnavailableReason(nav)) return () => {};
  const onConnect = (/** @type {any} */ e) => { openHid(manager, e.device, opts).catch((err) => console.warn('Footswitch: HID open failed', err)); };
  const onDisconnect = (/** @type {any} */ e) => {
    const key = hidDeviceKey(e.device);
    manager.releaseAll((s) => s.deviceKey === key);
    opened.get(e.device)?.decoder?.cancelLearn();
    opts.hooks?.onDisconnect?.(key);
  };
  nav.hid.addEventListener('connect', onConnect);
  nav.hid.addEventListener('disconnect', onDisconnect);
  return () => {
    nav.hid.removeEventListener('connect', onConnect);
    nav.hid.removeEventListener('disconnect', onDisconnect);
  };
}
