// WebUSB source: a low-priority "advanced" source for DIY pedals with a vendor-specific (0xFF) interface
// (ARCHITECTURE.md §2.12, §9.3; [IN §5]).
//
// - Protected interface classes (Audio 0x01, which covers USB-MIDI; HID 0x03; Mass Storage 0x08; Smart
//   Card 0x0B; Video 0x0E; Audio/Video 0x10; Wireless Controller 0xE0) cannot be claimed; the first
//   claimable interface with an interrupt or bulk IN endpoint is used.
// - There are no input events: one `transferIn` stays pending in a loop. The bytes go through the same
//   RawByteDecoder as HID, with reportId = endpoint number; `performance.now()` stamps each transfer.
// - Grants persist when the device has a serial number; `getDevices()` restores them on load.
//
// Browser globals are used only inside the functions.

import { RawByteDecoder } from '../raw-byte-decoder.js';

/** @typedef {import('./midi.js').SourceHooks} SourceHooks */
/** @typedef {{ ingest(ev: object): void, releaseAll(pred: (ev: any) => boolean): void }} ManagerLike */
/**
 * @typedef {{ hooks?: SourceHooks, controlsFor?: (deviceKey: string) => Iterable<object>, nav?: any,
 *             now?: () => number }} UsbOptions
 */

/** Interface classes Chrome refuses to let a page claim. */
export const PROTECTED_USB_CLASSES = Object.freeze(new Set([0x01, 0x03, 0x08, 0x0B, 0x0E, 0x10, 0xE0]));

/** The chooser filter: devices with a vendor-specific interface. */
export const USB_FILTERS = Object.freeze([Object.freeze({ classCode: 0xFF })]);

/** @param {{ vendorId: number, productId: number, serialNumber?: string|null }} d */
export const usbDeviceKey = (d) => `usb:${d.vendorId.toString(16)}:${d.productId.toString(16)}:${d.serialNumber ?? ''}`;

/** Why WebUSB cannot be used here, or null. @param {any} [nav] */
export function usbUnavailableReason(nav = globalThis.navigator) {
  return nav?.usb && typeof nav.usb.requestDevice === 'function' ? null : 'WebUSB is not available in this browser.';
}

/** @type {WeakMap<object, { decoder: RawByteDecoder, deviceKey: string }>} */
const running = new WeakMap();

/**
 * Open a device, claim its first usable interface and start reading.
 * @param {ManagerLike} manager
 * @param {USBDevice} device
 * @param {UsbOptions} [opts]
 * @returns {Promise<{ device: USBDevice, decoder: RawByteDecoder }>}
 */
export async function openUsb(manager, device, { hooks = {}, controlsFor, now = () => globalThis.performance.now() } = {}) {
  const deviceKey = usbDeviceKey(device);
  const name = device.productName || 'USB device';
  const known = running.get(device);
  if (known && device.opened) {
    hooks.onConnect?.({ key: deviceKey, name, source: 'usb', status: 'Connected', decoder: known.decoder, close: () => closeUsb(manager, device, hooks) });
    return { device, decoder: known.decoder };
  }
  await device.open();
  if (device.configuration === null) await device.selectConfiguration(1);
  const decoder = known?.decoder ?? new RawByteDecoder((ev) => manager.ingest(ev));
  if (controlsFor) decoder.setControls(controlsFor(deviceKey));
  for (const iface of device.configuration?.interfaces ?? []) {
    const alt = iface.alternate ?? iface.alternates[0];
    if (!alt || PROTECTED_USB_CLASSES.has(alt.interfaceClass)) continue;
    const ep = alt.endpoints.find((e) => e.direction === 'in' && (e.type === 'interrupt' || e.type === 'bulk'));
    if (!ep) continue;
    try { await device.claimInterface(iface.interfaceNumber); } catch { continue; } // the OS driver may own it
    running.set(device, { decoder, deviceKey });
    (async () => {
      while (device.opened) {
        const r = await device.transferIn(ep.endpointNumber, ep.packetSize);
        if (r.status === 'stall') { await device.clearHalt('in', ep.endpointNumber); continue; }
        if (r.status === 'ok' && r.data?.byteLength) {
          decoder.feed({
            source: 'usb', deviceKey, deviceName: name, reportId: ep.endpointNumber,
            bytes: new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength), time: now(),
          });
        }
      }
    })().catch(() => {
      manager.releaseAll((s) => s.deviceKey === deviceKey);
      hooks.onDisconnect?.(deviceKey);
    });
    hooks.onConnect?.({ key: deviceKey, name, source: 'usb', status: 'Connected', decoder, close: () => closeUsb(manager, device, hooks) });
    return { device, decoder };
  }
  await device.close();
  throw new Error('This USB device has no vendor-specific interface with an input endpoint that Chrome can use.');
}

/**
 * Close a device (the grant stays).
 * @param {ManagerLike} manager @param {USBDevice} device @param {SourceHooks} [hooks]
 */
export function closeUsb(manager, device, hooks = {}) {
  const key = usbDeviceKey(device);
  manager.releaseAll((s) => s.deviceKey === key);
  running.get(device)?.decoder.cancelLearn();
  Promise.resolve(device.close?.()).catch(() => {});
  hooks.onDisconnect?.(key);
}

/**
 * Open the device the user picked. `request` is the pending
 * `navigator.usb.requestDevice({filters: USB_FILTERS})` made in the click handler.
 * @param {ManagerLike} manager @param {UsbOptions & { request?: Promise<USBDevice> }} [opts]
 */
export async function requestUsb(manager, { request, nav = globalThis.navigator, ...opts } = {}) {
  const device = await (request ?? nav.usb.requestDevice({ filters: [...USB_FILTERS] }));
  return openUsb(manager, device, opts);
}

/**
 * Reopen every device granted earlier (no prompt). Devices that fail to open are skipped.
 * @param {ManagerLike} manager @param {UsbOptions} [opts]
 */
export async function restoreUsb(manager, { nav = globalThis.navigator, ...opts } = {}) {
  if (usbUnavailableReason(nav)) return [];
  const out = [];
  for (const d of await nav.usb.getDevices()) {
    try { out.push(await openUsb(manager, d, opts)); } catch (e) { console.warn('Footswitch: USB device not reopened', e); }
  }
  return out;
}

/**
 * Hot-plug: reopen granted devices when they come back, release their controls when they go.
 * @param {ManagerLike} manager @param {UsbOptions} [opts]
 * @returns {() => void}
 */
export function watchUsb(manager, { nav = globalThis.navigator, ...opts } = {}) {
  if (usbUnavailableReason(nav)) return () => {};
  const onConnect = (/** @type {any} */ e) => { openUsb(manager, e.device, opts).catch((err) => console.warn('Footswitch: USB open failed', err)); };
  const onDisconnect = (/** @type {any} */ e) => {
    const key = usbDeviceKey(e.device);
    manager.releaseAll((s) => s.deviceKey === key);
    running.get(e.device)?.decoder.cancelLearn();
    opts.hooks?.onDisconnect?.(key);
  };
  nav.usb.addEventListener('connect', onConnect);
  nav.usb.addEventListener('disconnect', onDisconnect);
  return () => {
    nav.usb.removeEventListener('connect', onConnect);
    nav.usb.removeEventListener('disconnect', onDisconnect);
  };
}
