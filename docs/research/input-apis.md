# Input APIs: footswitch cues and live guitar input (Chrome/Edge desktop, Dec 2026)

Scope: which browser APIs Session uses for (a) footswitch cues and (b) the live guitar signal, with code that can be lifted into `js/`. Latency numbers and the cross-browser picture are already in `research_notes/Adaptive stem play along tool/web_vs_desktop_platform.md` §1–§5; this file does not repeat them.

Labels:

- **[src]**: read in Chromium `main` source or a spec source file (raw files fetched 2026-12-05).
- **[probe]**: checked by running a page in headless **Chrome for Testing 159.0.8154.6** (Playwright `chromium-1255`) and **Google Chrome Beta 160.0.8195.7** on this M2 Pro (macOS, arm64).
- **[test]**: the code snippet was run in Node 24 against synthetic data.
- **[doc]**: vendor documentation or a blog post.
- **[unverified]**: inference or general knowledge that has not been checked.

---

## 0. Decisions

| Topic | Decision |
|---|---|
| Footswitch sources | Six sources feed one `FootswitchManager`: keyboard, on-screen buttons, Web MIDI, Web Bluetooth BLE-MIDI, WebHID, WebUSB. Keyboard and on-screen buttons are always on. Each of the other four is opt-in from a "Connect pedal" `<dialog>` button, and that button's click handler must make the request call directly. |
| Recommended pedal class | **MIDI** (USB-MIDI, or BLE-MIDI) is first-class: separate press and release messages, firmware debounce, exact timestamps. **Keyboard-emulating pedals** come second; they are the most common type and work through `keydown`/`keyup`. HID and USB are fallbacks for odd devices. |
| Bindings | Generic **learn** mapping: "press the pedal for NEXT". Stored in `localStorage` under `session.footswitch.v1`. |
| Long-press | `holdMs = 450`. A binding can have `tap` and `hold` cues. If it has no `hold` cue, the tap fires on press (lowest latency). If it has both, the tap fires on release before `holdMs`; holding past `holdMs` fires `hold-start`, and release fires `hold-end`. Cues are bar-quantized anyway, so firing on release costs nothing audible. |
| Guitar capture | `getUserMedia` with AEC, NS, AGC and voiceIsolation all `false`, `channelCount: {ideal: 2}`, `latency: {ideal: 0}`. A `ChannelSplitterNode` picks input 1, input 2, or a sum. Use `ideal`, not `exact`: in Chrome's unprocessed path, channel count and sample rate are fixed to the device's native values [src]. |
| AudioContext | `latencyHint: 'interactive'`. Feature-detected `renderSizeHint`: default 128, with 64 as a test-bench option. **Every AudioWorklet must use the buffer length it is given, never a hard-coded 128** [probe: Chrome 159 and 160 honor 64]. |
| Telemetry | `ctx.playbackStats` (underruns; latency in **seconds**; refreshed about once a second) [src][probe]. `MediaStreamTrack.stats` gives input frames delivered vs total and input latency in **ms** [src][probe]. |
| Latency calibration | Loopback: an exponential sine sweep is scheduled at a known context frame and recorded through **the same input graph used for live following**. A GCC-PHAT correlation plus parabolic interpolation gives the round trip (RTT) in frames; take the median of 5 runs. A guitar onset recorded at input frame `f` lines up with backing output frame `f − RTT`. Tested in Node: sub-sample accurate in clean conditions [test]. |
| Browser gate caveat | Playwright's Chrome for Testing reports `userAgentData.brands` = `Chromium 159, Not/A)Brand 8`, with **no "Google Chrome" brand** [probe]. A strict Chrome/Edge brand gate will therefore lock out the automated test harness unless it whitelists `Chromium` on `localhost` (or behind a dev flag). |

---

## 1. Support matrix (Chrome/Edge desktop)

| API | Chrome macOS | Chrome Windows | Notes |
|---|---|---|---|
| Web MIDI `requestMIDIAccess` | yes | yes (WinMM backend) | Permission prompt even without SysEx (gradual rollout from Chrome 124) [doc]. `navigator.permissions.query({name:'midi'})` gives `prompt` on a fresh profile [probe]. Windows uses **WinMM** by default: `kMidiManagerWinrt` is `FEATURE_DISABLED_BY_DEFAULT` [src]. |
| Web Bluetooth | yes | yes | Runtime feature `WebBluetooth` is stable on Mac, Win, ChromeOS and Android, and experimental elsewhere (Linux needs a flag) [src]. **`getDevices()`/`forget()` are still behind a flag**: runtime status `experimental`, chromestatus "In developer trial", milestone 169. `navigator.bluetooth.getDevices` is absent in 159 and 160 [src][probe]. |
| WebHID | yes | yes | Stable [src][probe]. |
| WebUSB | yes | yes | Stable, also in dedicated workers [src][probe]. |
| Keyboard events | yes | yes | Universal. |
| `AudioContext.playbackStats` | yes | yes | Runtime feature `AudioContextPlaybackStats` is `stable` on main [src] and present in 159 and 160 [probe]. chromestatus lists milestone 146 but its status text still says "developer trial": feature-detect. |
| `renderSizeHint` / `renderQuantumSize` | yes | yes | `WebAudioConfigurableRenderQuantum` is `stable` [src]. chromestatus milestone 153. `renderSizeHint: 64` gives `renderQuantumSize === 64` in 159 and 160; `'hardware'` gave 128 in headless [probe]. |
| `MediaStreamTrack.stats` (audio) | yes | yes | Present in 159 and 160 [probe]. |
| `setSinkId` | yes | yes | [probe] |

Edge is Chromium, so the same Blink features are expected. Edge is not installed on this machine and was not probed [unverified].

All of these APIs are `SecureContext`, and `http://localhost:<port>` is a secure context. **Permission grants are stored per origin, port included**, so the dev server should use one fixed port. Permissions-Policy defaults for `midi`, `hid`, `usb`, `bluetooth` and `microphone` are `'self'`. If the dev server ever sends a `Permissions-Policy` header, it must list these features. COOP/COEP do not gate these APIs [unverified, but none of them is a cross-origin fetch].

---

## 2. Web MIDI (USB-MIDI pedals, and BLE-MIDI pedals paired in the OS)

**API**
- Call `navigator.requestMIDIAccess()` with no `sysex`. Blink's `MIDIOptions` has only `sysex`; `software` is a TODO [src].
- If the user denies access, the promise rejects with `SecurityError` [doc].
- The spec does not require a user gesture, but call it from a button anyway. On page load, call it only if the stored permission is already `granted`, to avoid a surprise prompt.
- Hot-plug: `access.onstatechange` (`MIDIConnectionEvent.port`, with `port.state` `connected`/`disconnected`).
- Assigning `input.onmidimessage` opens the port implicitly.
- `MIDIMessageEvent.data` is a `Uint8Array` and `e.timeStamp` is on the `performance.now()` timebase.

**Parsing for pedals**
- Note On with velocity > 0 is a press. Note Off, or Note On with velocity 0, is a release.
- CC uses the sustain convention (CC64): ≥64 is on, ≤63 is off. Most pedals send CC 127/0 momentarily, so the same rule works for any CC number.
- Program Change has no release, so treat it as a **trigger** (tap only).
- Some pedals **latch**: they send 127 on one stomp and 0 on the next. Learn mode detects this (no release within ~1.5 s while the user says they released) and marks the binding `trigger: true`, so every message is a tap.
- Ignore `0xF8` clock, `0xFE` active sensing and SysEx.

**BLE-MIDI through the OS**
- **macOS**: pair the device in *Audio MIDI Setup → Window → Show MIDI Studio → Configure Bluetooth → Connect*. It then becomes a CoreMIDI port and Chrome's Web MIDI lists it. Apple says macOS 13+ reconnects bonded BLE-MIDI peripherals automatically [doc: Apple Audio MIDI Setup guide; Apple CoreMIDI "MIDI Bluetooth"].
- **Windows**: Chrome uses WinMM [src].
  - Windows MIDI Services began rolling out to retail Windows 11 in Feb 2026 and repoints WinMM and WinRT MIDI 1.0 to the new service.
  - Microsoft's own Feb 2026 post says a first-class **BLE MIDI 1.0 transport is still to come (preview)** [doc: Microsoft windows-music-dev blog].
  - **Do not rely on OS-paired BLE-MIDI on Windows; use the Web Bluetooth path (§3).**
- A BLE peripheral connected to CoreMIDI usually stops advertising, so it will not show up in the Web Bluetooth chooser at the same time. Treat the two paths as either/or, and dedupe if a user manages both [unverified].

```js
// js/input/sources/midi.js
/** @param {MIDIPort} port */
export const midiDeviceKey = (port) => `midi:${port.manufacturer ?? ''}:${port.name ?? ''}`;

/**
 * Turn one MIDI message into a normalized switch event (or null).
 * @param {Uint8Array} data @param {number} time @param {MIDIPort} port
 */
export function midiToSwitch(data, time, port) {
  const st = data[0];
  if (st === undefined || st >= 0xF0) return null;            // clock, active sensing, sysex, system common
  const type = st & 0xF0, ch = (st & 0x0F) + 1;
  const base = { source: 'midi', deviceKey: midiDeviceKey(port), deviceName: port.name ?? 'MIDI', time };
  if (type === 0x90 || type === 0x80) {
    const on = type === 0x90 && data[2] > 0;
    return { ...base, control: `note:${ch}:${data[1]}`, value: on ? data[2] : 0, pressed: on };
  }
  if (type === 0xB0) return { ...base, control: `cc:${ch}:${data[1]}`, value: data[2], pressed: data[2] >= 64 };
  if (type === 0xC0) return { ...base, control: `pc:${ch}:${data[1]}`, value: 127, pressed: true, trigger: true };
  return null;
}

/**
 * @param {{ ingest(ev: object): void, releaseAll(pred: (s: object) => boolean): void }} manager
 * @param {{ prompt?: boolean }} [opts] prompt=false: only attach if permission was already granted
 */
export async function attachMidi(manager, { prompt = false } = {}) {
  if (!('requestMIDIAccess' in navigator)) return null;
  if (!prompt) {
    const p = await navigator.permissions.query({ name: /** @type {PermissionName} */ ('midi') }).catch(() => null);
    if (p?.state !== 'granted') return null;
  }
  const access = await navigator.requestMIDIAccess();          // no sysex
  /** @param {MIDIInput} input */
  const hook = (input) => {
    input.onmidimessage = (e) => {
      const ev = midiToSwitch(/** @type {Uint8Array} */ (e.data), e.timeStamp, input);
      if (ev) manager.ingest(ev);
    };
  };
  access.inputs.forEach(hook);
  access.onstatechange = (e) => {
    const port = /** @type {MIDIConnectionEvent} */ (e).port;
    if (!port || port.type !== 'input') return;
    if (port.state === 'connected') hook(/** @type {MIDIInput} */ (port));
    else manager.releaseAll((s) => s.deviceKey === midiDeviceKey(port)); // never leave a vamp held
  };
  return access;
}
```

---

## 3. Web Bluetooth, direct BLE-MIDI (needed for BLE pedals on Windows)

**UUIDs** (from BlueZ `profiles/midi/libmidi.h`) [src]. Web Bluetooth requires lowercase UUID strings.
- MIDI service: `03b80e5a-ede8-4b33-a751-6ce34ec4c700`
- MIDI I/O characteristic: `7772e5db-3868-4112-a1a9-f2669d106bf3`. It supports notify, write without response, and read; a read returns an empty payload.

**Blocklist** [src: WebBluetoothCG `gatt_blocklist.txt`]
- **`00001812` (HID service) is blocked**: "Direct access to HID devices like keyboards would let web pages become keyloggers." BLE page-turners and keyboard pedals (HID-over-GATT) therefore **cannot** be read through Web Bluetooth. They work as ordinary OS keyboards (§6).
- Also blocked: Nordic, TI and Cypress DFU services, FIDO (`fffd`, `fff9`, `fde2`), `2a03` and `2a25`.
- The descriptors `2902`/`2903` have their writes excluded. `startNotifications()` is the sanctioned way to enable notifications.
- The MIDI service is **not** blocklisted.

**Permissions**
- `requestDevice()` needs transient user activation and always shows the chooser.
- Because `getDevices()` is still behind a flag (§1), **permission does not survive a reload**. Every page load needs a "Reconnect Bluetooth pedal" click. Store the last device name in `localStorage` to label that button.
- Within a page session, reconnecting the **same `BluetoothDevice` object** after `gattserverdisconnected` needs no gesture [unverified in this session; this is standard Web Bluetooth behaviour].

**OS prerequisites** [unverified]
- macOS: Chrome needs Bluetooth access in System Settings › Privacy & Security › Bluetooth.
- Windows: Windows 10 1703+.
- Some BLE-MIDI devices require bonding. Chrome then shows the OS pairing UI on first encrypted access, so do one `readValue()` before `startNotifications()` and ignore any error from it.

**Packet format** (BLE-MIDI 1.0)
- Byte 0 is the header, `0b10hhhhhh`, carrying the 6 high bits of the timestamp.
- Each full MIDI message is preceded by a timestamp byte `0b1lllllll` (7 low bits).
- The timestamp is a 13-bit millisecond counter that wraps at 8192 (`MIDI_MAX_TIMESTAMP 8191` in BlueZ). If `timestampLow` decreases within a packet, `timestampHigh` has rolled over [src: BlueZ `libmidi.c`].
- Running status: data bytes may follow with their own timestamp byte, or with none, in which case they share the previous timestamp.
- Real-time bytes (`F8`–`FF`) may be interleaved and do not affect running status.
- SysEx may span packets. A continuation packet is the header followed by raw data bytes, and the closing `F7` is preceded by a timestamp byte.
- Device timestamps are on the pedal's clock. For cueing, **use the event's `timeStamp`** (host arrival time). Jitter is dominated by the BLE connection interval, roughly 7.5–30 ms [unverified], which is fine for bar-quantized cues.

Parser, tested on single messages, running status with and without a timestamp, timestamp-low wrap, interleaved real-time, SysEx across two packets, a header-only packet and a malformed header [test]:

```js
// js/input/ble-midi.js
/** Length in bytes (incl. status) of a MIDI message starting with `status`. */
export function midiMessageLength(status) {
  if (status < 0x80) return 0;
  if (status < 0xC0) return 3;          // 8n note off, 9n note on, An poly AT, Bn CC
  if (status < 0xE0) return 2;          // Cn program change, Dn channel AT
  if (status < 0xF0) return 3;          // En pitch bend
  switch (status) {
    case 0xF1: case 0xF3: return 2;     // MTC quarter frame, song select
    case 0xF2: return 3;                // song position
    default: return 1;                  // F4/F5 undefined, F6 tune request, F8-FF real-time
  }
}

/** @typedef {{ runningStatus: number, sysex: number[] | null }} BleMidiState  one per connection */
/** @returns {BleMidiState} */
export const createBleMidiState = () => ({ runningStatus: 0, sysex: null });

/**
 * Parse one BLE-MIDI 1.0 packet (MIDI I/O characteristic notification value).
 * @param {DataView} dv
 * @param {BleMidiState} st
 * @returns {{ t: number, data: Uint8Array }[]}  t = device timestamp in ms (0..8191)
 */
export function parseBleMidiPacket(dv, st) {
  const out = [];
  const n = dv.byteLength;
  if (n < 2) return out;
  const header = dv.getUint8(0);
  if ((header & 0xC0) !== 0x80) return out;           // not a BLE-MIDI header
  let tsHigh = header & 0x3F;
  let tsLow = -1;
  let i = 1;
  const ts = () => ((tsHigh << 7) | Math.max(tsLow, 0)) & 0x1FFF;
  const take = (status, from, count) => {
    const msg = new Uint8Array(1 + count);
    msg[0] = status;
    for (let k = 0; k < count; k++) msg[1 + k] = dv.getUint8(from + k);
    return msg;
  };
  while (i < n) {
    let b = dv.getUint8(i);
    if (!(b & 0x80)) {
      // Data byte with no timestamp in front: SysEx continuation or running status.
      if (st.sysex) { st.sysex.push(b); i++; continue; }
      if (!st.runningStatus) { i++; continue; }        // stray byte
      const need = midiMessageLength(st.runningStatus) - 1;
      if (i + need > n) break;
      out.push({ t: ts(), data: take(st.runningStatus, i, need) });
      i += need;
      continue;
    }
    // Timestamp byte.
    const low = b & 0x7F;
    if (tsLow >= 0 && low < tsLow) tsHigh = (tsHigh + 1) & 0x3F;
    tsLow = low;
    i++;
    if (i >= n) break;
    b = dv.getUint8(i);
    if (b & 0x80) {
      if (b >= 0xF8) { out.push({ t: ts(), data: Uint8Array.of(b) }); i++; continue; } // real-time
      if (b === 0xF0) { st.sysex = [0xF0]; st.runningStatus = 0; i++; continue; }
      if (b === 0xF7) {
        if (st.sysex) { st.sysex.push(0xF7); out.push({ t: ts(), data: Uint8Array.from(st.sysex) }); }
        st.sysex = null; i++; continue;
      }
      st.sysex = null;                                   // any other status aborts an open SysEx
      const len = midiMessageLength(b);
      if (i + len > n) break;
      st.runningStatus = b < 0xF0 ? b : 0;               // system common clears running status
      out.push({ t: ts(), data: take(b, i + 1, len - 1) });
      i += len;
    } else {
      // Timestamp followed by a data byte: running status with its own timestamp.
      if (st.sysex) { st.sysex.push(b); i++; continue; }
      if (!st.runningStatus) { i++; continue; }
      const need = midiMessageLength(st.runningStatus) - 1;
      if (i + need > n) break;
      out.push({ t: ts(), data: take(st.runningStatus, i, need) });
      i += need;
    }
  }
  return out;
}
```

Connecting (call `connectBleMidi` synchronously from a click handler, with no `await` before `requestDevice`):

```js
// js/input/sources/ble-midi.js
import { parseBleMidiPacket, createBleMidiState } from '../ble-midi.js';
import { midiToSwitch } from './midi.js';

export const BLE_MIDI_SERVICE = '03b80e5a-ede8-4b33-a751-6ce34ec4c700';
export const BLE_MIDI_IO = '7772e5db-3868-4112-a1a9-f2669d106bf3';

/** @param {{ ingest(ev: object): void, releaseAll(pred: (s: object) => boolean): void }} manager */
export async function connectBleMidi(manager, { showAll = false } = {}) {
  const device = await navigator.bluetooth.requestDevice(showAll
    ? { acceptAllDevices: true, optionalServices: [BLE_MIDI_SERVICE] }     // fallback if the pedal doesn't advertise the service
    : { filters: [{ services: [BLE_MIDI_SERVICE] }] });
  const port = { name: device.name ?? 'BLE-MIDI', manufacturer: 'ble' };   // shape midiToSwitch expects
  const deviceKey = `ble-midi:${device.name ?? device.id}`;
  let st = createBleMidiState();

  const onValue = (/** @type {Event} */ e) => {
    const ch = /** @type {BluetoothRemoteGATTCharacteristic} */ (e.target);
    for (const m of parseBleMidiPacket(/** @type {DataView} */ (ch.value), st)) {
      const ev = midiToSwitch(m.data, e.timeStamp, /** @type {any} */ (port));
      if (ev) manager.ingest({ ...ev, source: 'ble-midi', deviceKey });
    }
  };

  async function connect() {
    const server = await /** @type {BluetoothRemoteGATTServer} */ (device.gatt).connect();
    const svc = await server.getPrimaryService(BLE_MIDI_SERVICE);
    const io = await svc.getCharacteristic(BLE_MIDI_IO);
    await io.readValue().catch(() => {});        // may trigger OS pairing on devices that require bonding
    io.addEventListener('characteristicvaluechanged', onValue);
    await io.startNotifications();
    st = createBleMidiState();
  }

  device.addEventListener('gattserverdisconnected', async () => {
    manager.releaseAll((s) => s.deviceKey === deviceKey);
    for (let delay = 1000; delay <= 16000; delay *= 2) {   // same object: no user gesture needed
      await new Promise((r) => setTimeout(r, delay));
      try { await connect(); return; } catch { /* retry */ }
    }
  });
  await connect();
  localStorage.setItem('session.footswitch.lastBle', device.name ?? '');
  return device;
}
```

---

## 4. WebHID

**What Chrome blocks** [src: `services/device/public/cpp/hid/hid_report_utils.cc` `IsAlwaysProtected`, `chrome/browser/ui/hid/hid_chooser_controller.cc`, `hid_blocklist.cc`]
- Usage page **0x07 (Keyboard/Keypad)** is always protected.
- Generic Desktop (0x01) usages **Pointer 0x01, Mouse 0x02, Keyboard 0x06, Keypad 0x07** are protected for input and output reports. Feature reports are still allowed.
- Generic Desktop **System Control 0x80–0x8F** and **System Dock … Display Swap 0xA0–0xB6** are protected.
- **FIDO page 0xF1D0** devices are hidden from the chooser unless the origin is privileged. Security keys are on a static vendor/product blocklist.
- **Not protected**: Consumer page **0x0C** (media keys, "Scan Next Track", and so on), vendor-defined pages **0xFF00–0xFFFF**, gamepad/joystick (0x01/0x05, 0x01/0x04), button page 0x09, and so on.
- Protected collections are not hidden from the chooser. A keyboard-only pedal **can be selected and opened, but its reports are stripped and no `inputreport` fires**. After selection, check `device.collections` and tell the user to use Keyboard mode instead.

**Permissions**
- `requestDevice({ filters, exclusionFilters? })` needs a user gesture. Filter fields: `vendorId`, `productId`, `usagePage`, `usage`. `filters: []` lists every device [src].
- Grants persist only if the device has **both a serial number and a product name**; otherwise the grant is ephemeral until unplug (`HidChooserContext::CanStorePersistentEntry`) [src].
- At startup, `navigator.hid.getDevices()` restores granted devices with no prompt.
- Hot-plug: `navigator.hid` `connect`/`disconnect` events.

**Input**
- `device.open()`, then `inputreport` events `{ device, reportId, data: DataView }` [src IDL]. `data` excludes the report-ID byte.
- `HIDDevice` does not expose a serial number, so the device key is `vendorId:productId:productName`.

**Generic learn (byte/bit diff)**
- Keep the previous report per `reportId`; an unseen report counts as all zeros.
- In learn mode, the first byte that changes on press becomes the control `{reportId, byte, mask, value}`:
  - If the previous byte was 0 and more than one bit turned on, it is an array/usage-code slot: `mask = 0xFF`.
  - Otherwise it is a button bitfield: `mask = prev ^ cur`.
  - In both cases `value = cur & mask`.
- At runtime, `pressed = (bytes[byte] & mask) === value`, and a change in `pressed` is a transition.
- Bytes that change during a 500 ms "hands off" settle period at learn start (axis jitter, counters) are ignored.
- Expression pedals (continuous axes) are out of scope for this build. The same decoder could store `{byte(s), min, max}` later.

```js
// js/input/raw-byte-decoder.js  (shared by WebHID and WebUSB)
/** True if Chrome strips this top-level collection's input reports. Mirrors IsAlwaysProtected. */
export function isProtectedHidUsage(usagePage, usage) {
  if (usagePage === 0x07 || usagePage === 0xF1D0) return true;
  if (usagePage !== 0x01) return false;
  return [0x01, 0x02, 0x06, 0x07].includes(usage) || (usage >= 0x80 && usage <= 0x8F) || (usage >= 0xA0 && usage <= 0xB6);
}

/** @typedef {{ id: string, reportId: number, byte: number, mask: number, value: number }} RawControl */
export const rawControlId = (/** @type {Omit<RawControl,'id'>} */ c) => `r${c.reportId}:b${c.byte}:m${c.mask}:v${c.value}`;

export class RawByteDecoder {
  /** @param {(ev: object) => void} emit  receives normalized switch events */
  constructor(emit) {
    this.emit = emit;
    /** @type {Map<number, Uint8Array>} */ this.prev = new Map();
    /** @type {RawControl[]} */ this.controls = [];       // filled from bindings for this device
    /** @type {null | ((c: RawControl) => void)} */ this.onLearn = null;
    /** @type {Set<string>} */ this.noisy = new Set();      // `${reportId}:${byte}` changed while hands-off
    this.settling = false;
  }
  /** Start learn: 500 ms hands-off to find noisy bytes, then the next change is the control. */
  learn(timeoutMs = 10000) {
    this.noisy.clear(); this.settling = true;
    setTimeout(() => { this.settling = false; }, 500);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.onLearn = null; reject(new Error('learn timeout')); }, timeoutMs);
      this.onLearn = (c) => { clearTimeout(t); this.onLearn = null; resolve(c); };
    });
  }
  /** @param {{ source: string, deviceKey: string, deviceName: string, reportId: number, bytes: Uint8Array, time: number }} r */
  feed({ source, deviceKey, deviceName, reportId, bytes, time }) {
    const prev = this.prev.get(reportId) ?? new Uint8Array(bytes.length);
    this.prev.set(reportId, bytes.slice());
    for (const c of this.controls) {
      if (c.reportId !== reportId || c.byte >= bytes.length) continue;
      const was = (prev[c.byte] & c.mask) === c.value, is = (bytes[c.byte] & c.mask) === c.value;
      if (was !== is) this.emit({ source, deviceKey, deviceName, control: c.id, value: is ? 1 : 0, pressed: is, time });
    }
    if (!this.onLearn && !this.settling) return;
    for (let i = 0; i < bytes.length; i++) {
      const diff = (prev[i] ?? 0) ^ bytes[i];
      if (!diff) continue;
      const key = `${reportId}:${i}`;
      if (this.settling) { this.noisy.add(key); continue; }
      if (this.noisy.has(key)) continue;
      const popcount = (x) => { let n = 0; for (; x; x &= x - 1) n++; return n; };
      const mask = (prev[i] ?? 0) === 0 && popcount(bytes[i]) > 1 ? 0xFF : diff;
      const value = bytes[i] & mask;
      if (value === 0 && mask !== 0xFF) continue;          // this was a release edge; wait for a press
      const c = { reportId, byte: i, mask, value };
      this.onLearn?.({ id: rawControlId(c), ...c });
      return;
    }
  }
}
```

```js
// js/input/sources/hid.js
import { RawByteDecoder, isProtectedHidUsage } from '../raw-byte-decoder.js';
export const hidDeviceKey = (/** @type {HIDDevice} */ d) => `hid:${d.vendorId.toString(16)}:${d.productId.toString(16)}:${d.productName}`;

/** Must be called directly inside a click handler. */
export async function requestHid(manager) {
  const devices = await navigator.hid.requestDevice({ filters: [] });
  return Promise.all(devices.map((d) => openHid(manager, d)));
}
export async function restoreHid(manager) {
  return Promise.all((await navigator.hid.getDevices()).map((d) => openHid(manager, d)));
}
/** @param {HIDDevice} d */
export async function openHid(manager, d) {
  const readable = d.collections.filter((c) => !isProtectedHidUsage(c.usagePage ?? 0, c.usage ?? 0) && (c.inputReports?.length ?? 0) > 0);
  if (!readable.length) return { device: d, decoder: null, warning: 'Chrome blocks this device’s keyboard/mouse reports. Use Keyboard mode.' };
  if (!d.opened) await d.open();
  const deviceKey = hidDeviceKey(d);
  const decoder = new RawByteDecoder((ev) => manager.ingest(ev));
  d.addEventListener('inputreport', (e) => {
    const bytes = new Uint8Array(e.data.buffer, e.data.byteOffset, e.data.byteLength);
    decoder.feed({ source: 'hid', deviceKey, deviceName: d.productName, reportId: e.reportId, bytes, time: e.timeStamp });
  });
  return { device: d, decoder, warning: null };
}
```

macOS note: opening some HID devices may trigger the macOS "Input Monitoring" privacy prompt for Chrome [unverified]. If `open()` rejects, surface the error text.

---

## 5. WebUSB

**Protected interface classes** [src: `content/browser/usb/web_usb_service_impl.cc` `GetProtectedInterfaceClasses`, which cites the WebUSB spec]
- The list is **Audio 0x01** (this also covers USB-MIDI, a subclass of Audio), **HID 0x03**, **Mass Storage 0x08**, **Smart Card 0x0B**, **Video 0x0E**, **Audio/Video 0x10** and **Wireless Controller 0xE0**.
- `claimInterface()` on any of them rejects with `SecurityError` "The requested interface implements a protected class." [src: `usb_device.cc`].
- CDC (0x02) and vendor-specific (0xFF) are not protected. A CDC serial device is better served by Web Serial (`navigator.serial` exists [probe]); that is not in scope.

**What could use it**
- Only a pedal with a **vendor-specific (0xFF) interface**, such as a DIY board (ATmega32u4 Arduino, RP2040 with TinyUSB vendor class) running WebUSB firmware.
- On **Windows** the device must get the **WinUSB** driver, normally through MS OS 2.0 descriptors in firmware, or Chrome cannot open it [unverified].
- No commercial footswitch is known to use WebUSB. **Recommendation: keep WebUSB as a low-priority "advanced" source.** A DIY builder is better off with USB-MIDI firmware (TinyUSB MIDI), which goes through Web MIDI with no driver and no learn hacks.

**Permissions**
- `requestDevice({ filters: [{ vendorId?, productId?, classCode?, subclassCode?, protocolCode?, serialNumber? }] })` requires a gesture [src IDL].
- Grants persist only if the device has a serial number [src: `usb_chooser_context.cc`].
- At startup, `navigator.usb.getDevices()` restores granted devices; `connect`/`disconnect` events handle hot-plug.

**Input**
- There are no events: keep one `transferIn` pending in a loop. Interrupt and bulk IN transfers resolve when the device sends.
- Feed the bytes to the same `RawByteDecoder`, with `reportId = endpointNumber`.

```js
// js/input/sources/usb.js
import { RawByteDecoder } from '../raw-byte-decoder.js';
const PROTECTED = new Set([0x01, 0x03, 0x08, 0x0B, 0x0E, 0x10, 0xE0]);

/** @param {USBDevice} device */
export async function openUsb(manager, device) {
  await device.open();
  if (device.configuration === null) await device.selectConfiguration(1);
  const deviceKey = `usb:${device.vendorId.toString(16)}:${device.productId.toString(16)}:${device.serialNumber ?? ''}`;
  const decoder = new RawByteDecoder((ev) => manager.ingest(ev));
  for (const iface of device.configuration?.interfaces ?? []) {
    const alt = iface.alternate ?? iface.alternates[0];
    if (PROTECTED.has(alt.interfaceClass)) continue;
    const ep = alt.endpoints.find((e) => e.direction === 'in' && (e.type === 'interrupt' || e.type === 'bulk'));
    if (!ep) continue;
    try { await device.claimInterface(iface.interfaceNumber); } catch { continue; } // OS driver may own it
    (async () => {
      while (device.opened) {
        const r = await device.transferIn(ep.endpointNumber, ep.packetSize);
        if (r.status === 'stall') { await device.clearHalt('in', ep.endpointNumber); continue; }
        if (r.status === 'ok' && r.data?.byteLength) {
          decoder.feed({ source: 'usb', deviceKey, deviceName: device.productName ?? 'USB device', reportId: ep.endpointNumber,
            bytes: new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength), time: performance.now() });
        }
      }
    })().catch(() => manager.releaseAll((s) => s.deviceKey === deviceKey));
    return { device, decoder };
  }
  await device.close();
  throw new Error('No claimable vendor-specific interface with an IN endpoint.');
}
```

---

## 6. Keyboard-emulating pedals (AirTurn, PageFlip, iKKEGOL, generic USB/BLE page turners)

- These pedals are HID keyboards (USB, or BLE HID-over-GATT). The OS consumes them, so they arrive as `keydown`/`keyup`. Chrome deliberately makes them unreadable through WebHID and Web Bluetooth (§3, §4).
- Typical keys are ArrowUp/Down/Left/Right, PageUp/PageDown, Space, Enter, letters, and media keys. Most products have selectable modes, and learn mode handles any of them.
- **Bind on `e.code`** (the physical key, independent of keyboard layout), falling back to `e.key`.
- A pedal cannot be told apart from the laptop keyboard, because `KeyboardEvent` carries no device identity. That is acceptable.
- **Key repeat**: holding a key produces repeated `keydown` with `e.repeat === true`. Ignore them, and use `keyup` as the release. That gives real hold detection for vamp.
- **Form-field conflicts**: ignore events whose target is a text-editing control. For bound keys anywhere else, call `preventDefault()` on **both** keydown and keyup:
  - PageDown/arrows scroll the page.
  - Space activates a focused `<button>` on keyup.
  - Enter activates it on keydown.
  - Arrows move a focused `<input type=range>`.
- Leave unbound keys alone so Tab and other navigation still work. Ignore chords with Ctrl, Meta or Alt so browser shortcuts survive.
- **Stuck holds**: when the window blurs or the page is hidden, `keyup` may never arrive, so synthesize a release on `blur` and on `visibilitychange`.
- Media keys (Consumer page) may be captured by the OS or by Chrome's Media Session before they reach `keydown` [unverified]. Media Session handlers are an optional extra and probably need an `HTMLMediaElement` to be playing [unverified]. Not planned.
- macOS may show "Keyboard Setup Assistant" when an unknown USB keyboard pedal is plugged in. The user can close it.

```js
// js/input/sources/keyboard.js
const EDITABLE = 'input:not([type=button],[type=checkbox],[type=radio],[type=range],[type=submit],[type=reset],[type=file],[type=color]),textarea,select,[contenteditable]:not([contenteditable=false])';

/** @param {{ ingest(ev: object): void, releaseAll(pred: (s: object) => boolean): void, isBound(source: string, control: string): boolean, learning: boolean }} manager */
export function attachKeyboard(manager) {
  /** @param {KeyboardEvent} e */
  const onKey = (e) => {
    if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.target instanceof Element && e.target.closest(EDITABLE)) return;
    const control = `key:${e.code || e.key}`;
    if (!manager.learning && !manager.isBound('keyboard', control)) return;
    e.preventDefault();
    if (e.type === 'keydown' && e.repeat) return;
    const pressed = e.type === 'keydown';
    manager.ingest({ source: 'keyboard', deviceKey: 'keyboard', deviceName: 'Keyboard', control, value: pressed ? 1 : 0, pressed, time: e.timeStamp });
  };
  const releaseKeys = () => manager.releaseAll((s) => s.source === 'keyboard');
  window.addEventListener('keydown', onKey);
  window.addEventListener('keyup', onKey);
  window.addEventListener('blur', releaseKeys);
  document.addEventListener('visibilitychange', () => { if (document.hidden) releaseKeys(); });
}
```

On-screen buttons use the same path: `pointerdown`/`pointerup`/`pointercancel` on a `<button type="button" data-cue="vamp">`, which gives hold support, plus `click` for keyboard and AT activation.
- Map the pointer events to `ingest({ source: 'screen', deviceKey: 'screen', control: 'cue:vamp', … })`.
- Screen buttons are pre-bound (`control` = their cue), so they need no learning.

---

## 7. `FootswitchManager` design

```
 sources ──► normalized RawSwitchEvent ──► debounce / state ──► binding lookup ──► CueEvent ('cue')
 midi, ble-midi, hid, usb,                 (per control)        (localStorage)       {cue, phase, time}
 keyboard, screen                                                                     phase: tap | hold-start | hold-end
                                   └─► 'raw' event (monitor UI, learn dialog)
```

- **RawSwitchEvent**: `{ source, deviceKey, deviceName, control, value, pressed, trigger?, time }`. `time` uses the `performance.now()` timebase.
- **Cue vocabulary**: `again`, `next`, `previous`, `vamp`, `out`, `start-stop`, `tap-tempo`, `count-in`.
  - `vamp` bound as **hold** loops while the pedal is held.
  - `vamp` bound as **tap** toggles.
  - The playback engine owns quantization: it executes cues at the next bar or section boundary after `time` mapped to song time (§10).
- **Binding**: `{ id, source, deviceKey | '*', control, tap: Cue|null, hold: Cue|null, trigger?: boolean, raw?: RawControl }`.
  - `raw` is present for HID/USB, so the decoder can be rebuilt from the bindings after a reload.
- **Debounce**: 25 ms per control. Repeated identical states are dropped (keyboard repeat, CC streams).
- **Learn flow** (a `<dialog>` for each cue):
  1. Show "Press and release the pedal for NEXT".
  2. `manager.learnNext()` resolves with the next press from any source. HID/USB devices first run `decoder.learn()`.
  3. Watch 1.5 s for a release. If none arrives, set `trigger: true` (latching CC, Program Change).
  4. Write the binding with `deviceKey` set to that device. Offer an "any device" checkbox that stores `'*'`.
  5. `save()`.
- **Permission UX**: one "Connect pedal" `<dialog>` with one `<button>` per source.
  - Each handler calls `requestMIDIAccess` / `bluetooth.requestDevice` / `hid.requestDevice` / `usb.requestDevice` as its **first** statement.
  - At startup, call `attachMidi({prompt:false})`, `restoreHid()` and `navigator.usb.getDevices()`, which needs no prompts.
  - Bluetooth: show "Reconnect «last device name»".
- **Duplicates**: a pedal reachable through two paths (CoreMIDI and Web Bluetooth) produces double cues. Bindings are per `deviceKey`, so only one path fires unless the user bound `'*'`.

```js
// js/input/footswitch-manager.js
const STORAGE_KEY = 'session.footswitch.v1';

/** @typedef {'again'|'next'|'previous'|'vamp'|'out'|'start-stop'|'tap-tempo'|'count-in'} Cue */
/** @typedef {{ source: string, deviceKey: string, deviceName: string, control: string, value: number, pressed: boolean, trigger?: boolean, time: number }} RawSwitchEvent */
/** @typedef {{ id: string, source: string, deviceKey: string, control: string, tap: Cue|null, hold: Cue|null, trigger?: boolean, raw?: object }} Binding */
/** @typedef {{ ev: RawSwitchEvent, raw: boolean, pressed: boolean, lastChange: number, debounceTimer: any, holdTimer: any, held: boolean }} ControlState */

export class FootswitchManager extends EventTarget {
  holdMs = 450;
  debounceMs = 25;
  /** @type {Binding[]} */ bindings = [];
  /** @type {Map<string, ControlState>} */ #state = new Map();
  /** @type {null | ((ev: RawSwitchEvent) => void)} */ #learn = null;

  constructor() { super(); this.load(); }
  get learning() { return this.#learn !== null; }

  load() {
    try {
      const j = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null');
      if (j?.version === 1) { this.bindings = j.bindings ?? []; this.holdMs = j.holdMs ?? this.holdMs; }
    } catch { /* corrupt storage: start empty */ }
  }
  save() { localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: 1, holdMs: this.holdMs, bindings: this.bindings })); }

  /** @param {string} source @param {string} control */
  isBound(source, control) { return this.bindings.some((b) => b.source === source && b.control === control); }

  /** Resolve with the next press from any source. @param {AbortSignal} [signal] @returns {Promise<RawSwitchEvent>} */
  learnNext(signal) {
    return new Promise((resolve, reject) => {
      this.#learn = resolve;
      signal?.addEventListener('abort', () => { this.#learn = null; reject(signal.reason); }, { once: true });
    });
  }

  /** Entry point for every source. @param {RawSwitchEvent} ev */
  ingest(ev) {
    this.dispatchEvent(new CustomEvent('raw', { detail: ev }));
    const key = `${ev.source}|${ev.deviceKey}|${ev.control}`;
    let s = this.#state.get(key);
    if (!s) this.#state.set(key, (s = { ev, raw: false, pressed: false, lastChange: -Infinity, debounceTimer: 0, holdTimer: 0, held: false }));
    s.ev = ev;
    const b = this.#find(ev);
    if (ev.trigger || b?.trigger) {                         // edge-only control (PC, latching CC): every message is a tap
      if (ev.time - s.lastChange < this.debounceMs) return;
      s.lastChange = ev.time;
      if (this.#learn) { this.#resolveLearn(ev); return; }
      if (b?.tap) this.#fire(b.tap, 'tap', ev.time, b);
      return;
    }
    s.raw = ev.pressed;
    this.#settle(s, ev.time);
  }

  /** Synthesize releases (blur, disconnect) so holds never stick. @param {(ev: RawSwitchEvent) => boolean} pred */
  releaseAll(pred) {
    for (const s of this.#state.values()) {
      if ((s.pressed || s.raw) && pred(s.ev)) this.ingest({ ...s.ev, pressed: false, value: 0, trigger: false, time: performance.now() });
    }
  }

  /** Debounce: apply the latest raw state once `debounceMs` has passed since the last accepted change. */
  #settle(/** @type {ControlState} */ s, /** @type {number} */ now) {
    clearTimeout(s.debounceTimer);
    if (s.raw === s.pressed) return;                        // key repeat, duplicate CC, chatter that settled back
    const wait = s.lastChange + this.debounceMs - now;
    if (wait > 0) { s.debounceTimer = setTimeout(() => this.#settle(s, s.lastChange + this.debounceMs), wait); return; }
    s.pressed = s.raw;
    s.lastChange = now;
    this.#transition(s, now);
  }

  #transition(/** @type {ControlState} */ s, /** @type {number} */ time) {
    if (this.#learn) { if (s.pressed) this.#resolveLearn(s.ev); return; }
    const b = this.#find(s.ev);
    if (!b) return;
    if (s.pressed) {
      if (!b.hold) { if (b.tap) this.#fire(b.tap, 'tap', time, b); return; } // fire on press: lowest latency
      s.held = false;
      clearTimeout(s.holdTimer);
      s.holdTimer = setTimeout(() => { s.held = true; this.#fire(/** @type {Cue} */ (b.hold), 'hold-start', time + this.holdMs, b); }, this.holdMs);
    } else {
      clearTimeout(s.holdTimer);
      if (!b.hold) return;
      if (s.held) this.#fire(b.hold, 'hold-end', time, b);
      else if (b.tap) this.#fire(b.tap, 'tap', time, b);     // released before holdMs
      s.held = false;
    }
  }

  #find(/** @type {RawSwitchEvent} */ ev) {
    return this.bindings.find((x) => x.source === ev.source && (x.deviceKey === '*' || x.deviceKey === ev.deviceKey) && x.control === ev.control);
  }
  #resolveLearn(/** @type {RawSwitchEvent} */ ev) { const done = this.#learn; this.#learn = null; done?.(ev); }

  /** @param {Cue} cue @param {'tap'|'hold-start'|'hold-end'} phase @param {number} time @param {Binding} binding */
  #fire(cue, phase, time, binding) {
    this.dispatchEvent(new CustomEvent('cue', { detail: { cue, phase, time, binding } }));
  }
}
```

How the debounce works: a state change within `debounceMs` of the last accepted change is not dropped. It is re-checked when the window ends, so chatter collapses to one edge but a very fast tap is not lost. Tested in Node: chatter of 127/0/127 within 4 ms gives one tap; a 15 ms tap still registers; short press, long press, `releaseAll` on a stuck hold, PC trigger, latching-CC trigger and learn all behave as described [test].

Hardware the user could buy (all [unverified] model claims):
- A small 2–4 button **BLE-MIDI + USB-MIDI** pedal that sends configurable CC/PC is the best match for this design. It has real press and release, works through Web MIDI on macOS and through Web Bluetooth on Windows.
- Keyboard page-turners (AirTurn, PageFlip, iKKEGOL) also work, through `keydown`.

---

## 8. Live guitar input

### 8.1 `getUserMedia`
- Blink's `MediaTrackConstraintSet` audio members:
  - `sampleRate`, `sampleSize`, `echoCancellation` (now **boolean or string**: `"all"`/`"remote-only"`), `autoGainControl`, `noiseSuppression`, `voiceIsolation`, `latency`, `channelCount`, `deviceId`, `groupId`, `suppressLocalAudioPlayback`, `restrictOwnAudio` [src]. All are listed in `getSupportedConstraints()` in Chrome 159 and 160 [probe].
- Chrome picks one of three processing types [src: `media_stream_constraints_util_audio.cc`]:
  - **APM-processed** (WebRTC audio processing) supports mono or the device channel count, at the APM sample rate, with a fixed fallback latency.
  - **No-APM processed** and **unprocessed** support exactly the device's native channel count and native sample rate.
  - So with everything off, `channelCount`/`sampleRate` constraints must be `ideal`; `exact` values that don't match the device throw `OverconstrainedError`.
  - In the unprocessed path, `latency` chooses the capture buffer size between the device's min and max [src], so `latency: {ideal: 0}` asks for the smallest buffer.
- **Channel cap** [src]: on **macOS**, `AudioManagerMac::GetInputStreamParameters` uses the device's channel count only `if (... channels <= 2)` and otherwise falls back to **stereo**. A 2-in interface gives two channels; on bigger interfaces only inputs 1–2 are reachable, which is consistent with the 2-channel cap in the notes. Windows input is also limited to mono or stereo (`WAVEFORMATEX only supports mono and stereo` in `core_audio_util_win.cc`) [src, partial read].
- **Labels**: device labels are empty until permission is granted. Open the default device once, then call `enumerateDevices()` to fill a `<select>`.
- **Persist `deviceId`**: it is stable per origin until site data is cleared. Also store the label as a fallback match.
- Headless `getUserMedia` with fake devices did not resolve in this probe setup, so the `getSettings()` values were not observed [unverified at runtime; the constraint logic above is from source].

```js
// js/audio/input.js
/** Open an instrument input with all voice processing disabled. */
export async function openInstrumentInput(deviceId) {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      voiceIsolation: false,
      channelCount: { ideal: 2 },
      latency: { ideal: 0 },
    },
    video: false,
  });
  const track = stream.getAudioTracks()[0];
  return { stream, track, settings: track.getSettings() }; // check settings.channelCount / sampleRate / latency
}

/**
 * Input 1 = channel 0 (left), input 2 = channel 1 (right), or 'sum' for a stereo mic.
 * @param {AudioContext} ctx @param {MediaStream} stream @param {0|1|'sum'} pick
 */
export function makeInputChain(ctx, stream, pick = 0) {
  const src = new MediaStreamAudioSourceNode(ctx, { mediaStream: stream });
  const split = new ChannelSplitterNode(ctx, { numberOfOutputs: 2 });   // mono source: output 1 is silent
  const mono = new GainNode(ctx, { channelCount: 1, channelCountMode: 'explicit', channelInterpretation: 'speakers' });
  src.connect(split);
  if (pick === 'sum') { split.connect(mono, 0); split.connect(mono, 1); mono.gain.value = 0.5; }
  else split.connect(mono, pick);
  return { src, split, mono };  // mono -> analysis/recorder worklets; never to destination (avoid feedback)
}

/** Auto-pick: the louder of input 1/2 while the user strums for `ms`. */
export async function pickLouderChannel(ctx, split, ms = 2000) {
  const an = [0, 1].map((i) => { const a = new AnalyserNode(ctx, { fftSize: 2048 }); split.connect(a, i); return a; });
  const buf = new Float32Array(2048), energy = [0, 0];
  const end = performance.now() + ms;
  while (performance.now() < end) {
    an.forEach((a, i) => { a.getFloatTimeDomainData(buf); for (const v of buf) energy[i] += v * v; });
    await new Promise((r) => setTimeout(r, 40));
  }
  an.forEach((a) => a.disconnect());
  return energy[1] > energy[0] * 2 ? 1 : 0;
}
```

- **Monitoring**: the player hears the guitar through an amp or the interface's **hardware direct monitor**. Session never routes the input to `destination`. Software monitoring would add input plus output latency (§5 of the notes).
- **One device for input and output**: use the same interface for both, via `setSinkId`, so they share a clock. Separate devices drift apart (50 ppm ≈ 9 ms over a 3-minute song, by arithmetic). How Chrome compensates for drift on the input FIFO is [unverified].

### 8.2 `AudioContext` options and latency attributes
- `latencyHint`: `'balanced' | 'interactive' | 'playback' | seconds`. The default is `'interactive'` [src IDL].
- `renderSizeHint`: `'default'` (128), `'hardware'`, or an integer. The spec requires support from 1 frame up to 6 × sampleRate and throws `NotSupportedError` outside that range [src: Web Audio `index.bs` §"Supported Render Quantum Sizes"]. Read back `ctx.renderQuantumSize`.
- Feature detection used in the probe: `'renderQuantumSize' in BaseAudioContext.prototype`. A getter on the options object also shows whether the member is read.
- `AudioWorkletGlobalScope` also exposes `renderQuantumSize` and `currentFrame` [src IDL].
- `baseLatency` is the context's own processing latency; in the probe it was 0.00267 s = 128/48000. `outputLatency` is the estimated delay to the output; it was 0 in headless, and on real hardware it is non-zero only once audio is flowing. **Neither replaces a loopback measurement**: the notes record residual errors of +20–59 ms for apps that subtract `outputLatency`.
- `getOutputTimestamp()` → `{contextTime, performanceTime}` maps context time to `performance.now()` (§10).

```js
// js/audio/context.js
/** @param {{ sinkId?: string, renderSize?: number | 'default' | 'hardware' }} [o] */
export function createAudioContext({ sinkId, renderSize = 'default' } = {}) {
  /** @type {AudioContextOptions & { renderSizeHint?: number | string }} */
  const opts = { latencyHint: 'interactive' };
  if (sinkId) opts.sinkId = sinkId;
  if ('renderQuantumSize' in BaseAudioContext.prototype) opts.renderSizeHint = renderSize;
  return new AudioContext(opts); // create/resume from a user gesture (autoplay policy)
}
```

### 8.3 Glitch and latency telemetry
- `ctx.playbackStats` [src IDL + spec][probe]:
  - Attributes: `underrunDuration` (s), `underrunEvents`, `totalDuration` (s), `averageLatency`/`minimumLatency`/`maximumLatency` (s).
  - Methods: `resetLatency()`, `toJSON()`.
  - The spec says the values "update only once per second". Poll it at 1 Hz.
  - Show new underruns in the test bench. Stop or lower separation work in the worker, or raise the render size, when underruns appear during play.
- `track.stats` (`MediaStreamTrackAudioStats`) [src IDL][probe]:
  - `deliveredFrames`, `totalFrames` (dropped input = total − delivered), and their durations (ms).
  - `latency`/`averageLatency`/`minimumLatency`/`maximumLatency` (ms); `resetLatency()`.

```js
// js/audio/telemetry.js
export function monitorAudio(ctx, track, onUpdate) {
  let lastUnderruns = 0, lastDropped = 0;
  const id = setInterval(() => {
    const out = 'playbackStats' in ctx ? ctx.playbackStats.toJSON() : null;
    const inp = track && 'stats' in track ? track.stats.toJSON() : null;
    const dropped = inp ? inp.totalFrames - inp.deliveredFrames : 0;
    onUpdate({
      out, inp,
      newUnderruns: out ? out.underrunEvents - lastUnderruns : 0,
      newDroppedInputFrames: dropped - lastDropped,
      renderQuantumSize: ctx.renderQuantumSize ?? 128,
      baseLatency: ctx.baseLatency, outputLatency: ctx.outputLatency,
    });
    if (out) lastUnderruns = out.underrunEvents;
    lastDropped = dropped;
  }, 1000);
  return () => clearInterval(id);
}
```

---

## 9. Loopback round-trip calibration

**Model.**
- The backing sample scheduled at context frame `s` reaches the ear at `s + L_out`.
- The player strikes in time with what they hear, and that sound enters the input graph `L_in` later.
- So the onset shows up at input frame `s + RTT`, where `RTT = L_out + L_in` is exactly what a loopback measures through the same graph.
- Map onsets with **`heardFrame = inputFrame − RTT`**. Neither `L_out` nor `L_in` needs to be known on its own.
- A footswitch press at `performance.now()` time `p` maps through `getOutputTimestamp()` instead (§10).

**Routing options**, in order of preference. A guitar pickup on a Hi-Z input **cannot hear a speaker**:
1. **Cable loopback**: interface line or headphone out → input 2. This is the most accurate. Measure on input 2 and play guitar on input 1: it is the same device and clock, so the latency is the same.
2. **Acoustic**: speaker → a mic on input 2, or the Mac's built-in mic if it is the selected input device. Every metre of air adds about 2.9 ms; subtract it only if the speaker-to-ear distance differs from the speaker-to-mic distance.
3. **Tap-along fallback**: the player plays muted strums on 8 clicks, and the onset times are averaged. This includes the human negative mean asynchrony (people play slightly ahead of the click), so label it approximate.
4. **No calibration**: `RTT ≈ baseLatency + outputLatency + track.stats.latency/1000`. Flag this as uncalibrated [unverified accuracy].

**Algorithm**
1. Build the graph used for live following: `MediaStreamAudioSourceNode → ChannelSplitter → (input 2) → recorder AudioWorkletNode → GainNode(0) → destination`. The zero-gain path keeps the worklet pulled. Wait about 0.5 s for the input to settle.
2. Make the stimulus: an exponential sine sweep, 100 Hz–8 kHz, 0.5 s, 10 ms raised-cosine fades, −6 dBFS, at the context rate. It survives band-limited acoustic paths and gives a sharp, unambiguous correlation peak. MLS works as well.
3. For each of K = 5 runs:
   - Choose `S = ceil((currentTime + 0.3 + rand·0.2) · sr)`. The random gap avoids periodic aliasing with room echoes.
   - Arm the recorder for frames `[S, S + len + maxLag)`, with maxLag = 0.5 s.
   - Start an `AudioBufferSourceNode` at `S / sr`.
   - The recorder stamps samples by `currentFrame + k` and returns the window.
4. Estimate the delay with GCC-PHAT-β:
   - `R = X·S* / |X·S*|^β` with β = 0.7, then IFFT, peak search over `0 ≤ lag ≤ maxLag`.
   - Refine with **parabolic interpolation** on |r| around the peak.
   - Polarity is the sign of the peak, which catches an inverted cable or interface.
5. Quality gates:
   - Peak-to-sidelobe ratio (|peak| ÷ largest |r| more than 2 ms away) must be ≥ 3. Room echoes lower the PSR to about 4–5 in simulation [test].
   - The input RMS during the sweep must sit above the pre-roll noise floor.
   - Fail with "no loopback signal" otherwise.
6. `RTT = median(lags)` and `jitter = MAD(lags)`. Warn if jitter > 0.5 ms; Chrome showed up to ~8 ms SD on some OSes per the notes.
7. Store `{ rttFrames, rttMs, jitterMs, polarity, sampleRate, renderQuantumSize, baseLatency, outputLatency, inputLatencyMs: track.stats?.latency, inputLabel, outputSinkId, date }` in `localStorage`, keyed by input label + output sink + render size. Re-run when any of these change, and re-check periodically.

**Node results** with a 0.5 s sweep at 48 kHz [test]:
- Clean delays of 1234 and 1234.5 frames came back as 1234.001 and 1234.503.
- With heavy noise (noise amplitude ≈ 6.7× the delayed sweep's peak), the error was 0.39 frames at PSR 3.0.
- One-pole low-pass filtering plus an 11 ms echo gave a constant +0.9-frame bias, which is the filter's group delay and is physically part of the path, at PSR ≈ 4.5.
- About 17 ms of compute per run (64 k FFT ×3).

```js
// js/audio/latency-math.js  [test]
/** In-place iterative radix-2 complex FFT; length must be a power of 2. */
export function fft(re, im, inverse = false) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (inverse ? 2 : -2) * Math.PI / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2;
        const xr = re[b] * cr - im[b] * ci, xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
  if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
}

/** Exponential sine sweep with raised-cosine fades. */
export function makeSweep(sampleRate, { seconds = 0.5, f0 = 100, f1 = 8000, fadeMs = 10, gain = 0.5 } = {}) {
  const n = Math.round(seconds * sampleRate);
  const s = new Float32Array(n);
  const k = Math.log(f1 / f0);
  const fade = Math.round(fadeMs * sampleRate / 1000);
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    const phase = 2 * Math.PI * f0 * seconds / k * (Math.exp(t / seconds * k) - 1);
    let w = 1;
    if (i < fade) w = 0.5 - 0.5 * Math.cos(Math.PI * i / fade);
    else if (i > n - fade) w = 0.5 - 0.5 * Math.cos(Math.PI * (n - i) / fade);
    s[i] = gain * w * Math.sin(phase);
  }
  return s;
}

/**
 * Lag (frames, sub-sample) at which `ref` appears in `rec`. GCC-PHAT-beta.
 * @returns {{ lag: number, peak: number, psr: number, polarity: 1 | -1 }}
 */
export function findDelay(rec, ref, { maxLag = rec.length - ref.length, beta = 0.7, guard = 96 } = {}) {
  let n = 1; while (n < rec.length + ref.length) n <<= 1;
  const ar = new Float64Array(n), ai = new Float64Array(n);
  const br = new Float64Array(n), bi = new Float64Array(n);
  ar.set(rec); br.set(ref);
  fft(ar, ai); fft(br, bi);
  for (let i = 0; i < n; i++) {            // X * conj(S), partially whitened
    const r = ar[i] * br[i] + ai[i] * bi[i];
    const im = ai[i] * br[i] - ar[i] * bi[i];
    const mag = Math.pow(Math.hypot(r, im) + 1e-12, beta);
    ar[i] = r / mag; ai[i] = im / mag;
  }
  fft(ar, ai, true);
  let best = 0, bestAbs = -1;
  const hi = Math.min(maxLag, n - 1);
  for (let l = 0; l <= hi; l++) { const a = Math.abs(ar[l]); if (a > bestAbs) { bestAbs = a; best = l; } }
  let side = 0;
  for (let l = 0; l <= hi; l++) if (Math.abs(l - best) > guard) side = Math.max(side, Math.abs(ar[l]));
  let frac = 0;
  if (best > 0 && best < hi) {
    const y0 = Math.abs(ar[best - 1]), y1 = bestAbs, y2 = Math.abs(ar[best + 1]);
    const d = y0 - 2 * y1 + y2;
    if (d !== 0) frac = 0.5 * (y0 - y2) / d;
  }
  return { lag: best + frac, peak: bestAbs, psr: side > 0 ? bestAbs / side : Infinity, polarity: ar[best] < 0 ? -1 : 1 };
}

export const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
```

```js
// js/audio/worklets/recorder.js  (AudioWorkletGlobalScope)
class SessionRecorder extends AudioWorkletProcessor {
  constructor() {
    super();
    this.from = 0; this.to = 0; this.buf = null;
    this.port.onmessage = (e) => { this.from = e.data.from; this.to = e.data.to; this.buf = new Float32Array(this.to - this.from); };
  }
  process(inputs, outputs) {
    const n = outputs[0][0].length;               // render quantum: 128, 64, ... never hard-code
    if (!this.buf) return true;
    const ch = inputs[0][0];                      // mono in (fed by the splitter output chosen upstream)
    const start = currentFrame;
    for (let k = 0; k < n; k++) {
      const f = start + k;
      if (f >= this.from && f < this.to) this.buf[f - this.from] = ch ? ch[k] : 0;
    }
    if (start + n >= this.to) { const b = this.buf; this.buf = null; this.port.postMessage(b, [b.buffer]); }
    return true;
  }
}
registerProcessor('session-recorder', SessionRecorder);
```

```js
// js/audio/calibrate.js
import { makeSweep, findDelay, median } from './latency-math.js';

/**
 * @param {AudioContext} ctx
 * @param {AudioNode} monoInput  the mono node that live following also uses (e.g. makeInputChain(...).mono)
 */
export async function measureRoundTrip(ctx, monoInput, { runs = 5 } = {}) {
  await ctx.audioWorklet.addModule(new URL('./worklets/recorder.js', import.meta.url));
  const rec = new AudioWorkletNode(ctx, 'session-recorder', {
    numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
    channelCount: 1, channelCountMode: 'explicit',
  });
  const sink = new GainNode(ctx, { gain: 0 });
  monoInput.connect(rec).connect(sink).connect(ctx.destination);
  const sr = ctx.sampleRate, sweep = makeSweep(sr), maxLag = Math.round(0.5 * sr);
  const buffer = new AudioBuffer({ length: sweep.length, numberOfChannels: 1, sampleRate: sr });
  buffer.copyToChannel(sweep, 0);
  await new Promise((r) => setTimeout(r, 500));                   // let the input settle
  const lags = [], psrs = [], pols = [];
  try {
    for (let i = 0; i < runs; i++) {
      const S = Math.ceil((ctx.currentTime + 0.3 + Math.random() * 0.2) * sr);
      const got = new Promise((res) => { rec.port.onmessage = (e) => res(e.data); });
      rec.port.postMessage({ from: S, to: S + sweep.length + maxLag });
      const src = new AudioBufferSourceNode(ctx, { buffer });
      src.connect(ctx.destination);
      src.start(S / sr);
      const recorded = /** @type {Float32Array} */ (await got);
      src.disconnect();
      const r = findDelay(recorded, sweep, { maxLag, guard: Math.round(0.002 * sr) });
      if (r.psr >= 3) { lags.push(r.lag); psrs.push(r.psr); pols.push(r.polarity); }
    }
  } finally {
    monoInput.disconnect(rec); rec.disconnect(); sink.disconnect();
  }
  if (lags.length < Math.ceil(runs / 2)) throw new Error('No clear loopback signal (check routing/volume).');
  const rtt = median(lags);
  const jitter = median(lags.map((l) => Math.abs(l - rtt)));
  return {
    rttFrames: rtt, rttMs: (rtt / sr) * 1000, jitterMs: (jitter / sr) * 1000,
    polarity: median(pols) < 0 ? -1 : 1, psr: median(psrs), runs: lags.length,
    sampleRate: sr, renderQuantumSize: ctx.renderQuantumSize ?? 128,
    baseLatency: ctx.baseLatency, outputLatency: ctx.outputLatency,
  };
}
```

The test bench's "measure alignment error" can reuse `findDelay` with a recorded take against the click or reference track instead of the sweep.

---

## 10. Clock mapping for cues and onsets

- Every event `timeStamp` (keyboard, `MIDIMessageEvent`, `HIDInputReportEvent`, Bluetooth `characteristicvaluechanged`) and `performance.now()` share one timebase. WebUSB has no event, so stamp `performance.now()` when `transferIn` resolves.
- **Footswitch cue to song time**: `heardCtxTime = ts.contextTime + (p − ts.performanceTime)/1000`, with `ts = ctx.getOutputTimestamp()`. Then quantize to the next bar or section boundary in the scheduled timeline. How accurate `getOutputTimestamp` is in Chrome is [unverified], but cues are bar-quantized, so ±10 ms does not matter.
- **Guitar onset to song time**: onsets are detected in a worklet or worker that has `currentFrame`. Use `heardFrame = onsetFrame − rttFrames` and look up the song position that was scheduled at `heardFrame`. This needs the playback engine to keep a history of (context frame → song position) segments, which it has to do anyway because of time-stretch and jumps.

---

## 11. Open questions, unverified points, blockers

- **Blocker**: none for the build. There is a **testing gap**: Web Bluetooth, WebHID, WebUSB and Web MIDI choosers need real hardware and human clicks. Automated Playwright tests can only cover keyboard, screen buttons and the parsers, so feed parsers with recorded packets.
- **Browser gate vs test harness**: Chrome for Testing reports only the `Chromium` brand [probe]. Decide whether the gate accepts `Chromium` on localhost.
- **Web Bluetooth persistence**: `getDevices()` is still flagged [src][probe], so BLE pedals need a reconnect click on every page load.
- **Windows BLE-MIDI via OS**: depends on the Windows MIDI Services BLE transport, which is still preview [doc]. Use Web Bluetooth there.
- **Unverified**:
  - Edge parity (not installed here).
  - The macOS Input Monitoring prompt for WebHID.
  - BLE-MIDI connection-interval jitter figures.
  - Whether a CoreMIDI-connected BLE device still advertises.
  - Whether media keys reach `keydown`.
  - Actual `getSettings()` values from a real 2-in interface. The headless fake-device `getUserMedia` did not resolve in this probe setup.
  - How Chrome handles clock drift between separate input and output devices.
- **Not covered**: expression pedals (continuous CC or HID axes). The decoder design can be extended with `{min, max}`. Web Serial pedals are also not covered.

## Sources

- Chromium `main` (raw.githubusercontent.com/chromium/chromium/main/…), fetched 2026-12-05:
  - `services/device/public/cpp/hid/hid_report_utils.cc` (`IsAlwaysProtected`)
  - `services/device/public/cpp/hid/hid_blocklist.cc`
  - `services/device/public/mojom/hid.mojom` (usage constants)
  - `chrome/browser/ui/hid/hid_chooser_controller.cc`
  - `chrome/browser/hid/hid_chooser_context.cc`
  - `content/browser/hid/hid_service.cc`
  - `content/browser/usb/web_usb_service_impl.cc` (`GetProtectedInterfaceClasses`)
  - `services/device/public/mojom/usb_device.mojom`
  - `third_party/blink/renderer/modules/webusb/usb_device.cc`
  - `chrome/browser/usb/usb_chooser_context.cc`
  - `third_party/blink/renderer/platform/runtime_enabled_features.json5`
  - `content/public/common/content_features.cc` (`kWebBluetoothNewPermissionsBackend` disabled)
  - `media/midi/midi_manager_win.cc`
  - `media/midi/midi_features.cc` (`kMidiManagerWinrt` disabled)
  - Blink IDLs: `audio_context.idl`, `audio_context_options.idl`, `audio_context_render_size_category.idl`, `audio_playback_stats.idl`, `base_audio_context.idl`, `audio_worklet_global_scope.idl`, `media_stream_track_audio_stats.idl`, `media_track_constraint_set.idl`, `hid*.idl`, `usb*.idl`, `midi_options.idl`, `midi_message_event.idl`
  - `third_party/blink/renderer/modules/mediastream/media_stream_constraints_util_audio.cc`
  - `media/audio/mac/audio_manager_mac.cc`
  - `media/audio/win/core_audio_util_win.cc`
- Web Bluetooth GATT blocklist: https://github.com/WebBluetoothCG/registries/blob/master/gatt_blocklist.txt
- Web Audio API spec source: https://github.com/WebAudio/web-audio-api/blob/main/index.bs (AudioPlaybackStats, Supported Render Quantum Sizes)
- BlueZ BLE-MIDI: https://git.kernel.org/pub/scm/bluetooth/bluez.git/tree/profiles/midi (`libmidi.c`, `libmidi.h`)
- chromestatus API: features "Playback Statistics API for WebAudio" (5172818344148992), "WebAudio: Configurable render quantum" (5078190552907776), "Web Bluetooth getDevices() and forget()" (4797798639730688)
- Chrome blog, "Access to MIDI devices now requires user permission": https://developer.chrome.com/blog/web-midi-permission-prompt
- Microsoft windows-music-dev, "Windows MIDI Services rollout known issues and workarounds" (2026-02-04): https://devblogs.microsoft.com/windows-music-dev/windows-midi-services-rollout-known-issues-and-workarounds ; Windows Experience blog (2026-02-17): https://blogs.windows.com/windowsexperience/2026/02/17/making-music-with-midi-just-got-a-real-boost-in-windows-11/
- Apple Audio MIDI Setup guide, "Set up Bluetooth MIDI devices": https://support.apple.com/guide/audio-midi-setup/ams33f013765/mac ; Apple CoreMIDI "MIDI Bluetooth": https://developer.apple.com/documentation/coremidi/midi-bluetooth
- Probe pages and Node tests: `/private/tmp/claude-501/s/380470644214/scratchpad/session-build/input-apis/scripts/` (`probe.html`, `blemidi.js`, `test_blemidi.mjs`, `latency-math.js`, `test_latency*.mjs`)
