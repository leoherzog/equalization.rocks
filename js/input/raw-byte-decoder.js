// Generic byte/bit decoder for WebHID input reports and WebUSB IN transfers (ARCHITECTURE.md §2.12, [IN §4]).
//
// Learn: keep the previous report per report id (an unseen report counts as all zeros). After a 500 ms
// "hands off" settle period (bytes that change during it are noisy: axis jitter, counters), the first
// byte that changes on a press becomes the control {reportId, byte, mask, value}:
//   - previous byte 0 and more than one bit now set → an array/usage-code slot: mask 0xFF;
//   - otherwise a button bitfield: mask = prev ^ cur;
//   - value = cur & mask (a change to 0 under a bitfield mask is a release edge and is skipped).
// At run time `pressed = (bytes[byte] & mask) === value`, and a change of `pressed` is a transition.
//
// The chooser-blocklist rules in isProtectedHidUsage restate Chromium's IsAlwaysProtected
// (services/device/public/cpp/hid/hid_report_utils.cc, BSD-3-Clause) as data; no code is copied.
//
// Pure module: timers are looked up on globalThis when a learn starts (never at import), or injected.

/** @typedef {import('../contracts/types.js').RawControl} RawControl */

/**
 * True if Chrome strips this top-level collection's input reports (keyboard, mouse, system controls,
 * FIDO), so a page never sees them.
 * @param {number} usagePage
 * @param {number} usage
 * @returns {boolean}
 */
export function isProtectedHidUsage(usagePage, usage) {
  if (usagePage === 0x07 || usagePage === 0xF1D0) return true;
  if (usagePage !== 0x01) return false;
  return [0x01, 0x02, 0x06, 0x07].includes(usage) || (usage >= 0x80 && usage <= 0x8F) || (usage >= 0xA0 && usage <= 0xB6);
}

/**
 * The control id of a decoded control: `r<reportId>:b<byte>:m<mask>:v<value>`.
 * @param {{ reportId: number, byte: number, mask: number, value: number }} c
 * @returns {string}
 */
export const rawControlId = (c) => `r${c.reportId}:b${c.byte}:m${c.mask}:v${c.value}`;

/** Default hands-off period at the start of a learn, in ms [IN §4]. */
export const SETTLE_MS = 500;

/** @param {number} x */
function popcount(x) {
  let n = 0;
  for (let v = x; v; v &= v - 1) n++;
  return n;
}

/**
 * @typedef {{ source: string, deviceKey: string, deviceName: string, reportId: number, bytes: Uint8Array, time: number }} RawReport
 * @typedef {{ source: string, deviceKey: string, deviceName: string, control: string, value: number,
 *             pressed: boolean, time: number, raw?: RawControl }} DecodedSwitchEvent
 */

export class RawByteDecoder {
  /**
   * @param {(ev: DecodedSwitchEvent) => void} emit receives normalized switch events (manager.ingest)
   * @param {{ settleMs?: number, timers?: { setTimeout: Function, clearTimeout: Function } }} [opts]
   */
  constructor(emit, { settleMs = SETTLE_MS, timers } = {}) {
    this.emit = emit;
    this.settleMs = settleMs;
    /** @type {{ setTimeout: Function, clearTimeout: Function } | undefined} */
    this.timers = timers;
    /** @type {Map<number, Uint8Array>} previous report per report id */
    this.prev = new Map();
    /** @type {RawControl[]} controls to decode (rebuilt from the bindings of this device) */
    this.controls = [];
    /** @type {null | ((c: RawControl) => void)} */
    this.onLearn = null;
    /** @type {Set<string>} `${reportId}:${byte}` that changed while hands-off */
    this.noisy = new Set();
    this.settling = false;
    /** @type {any} */ this.settleTimer = null;
    /** @type {any} */ this.learnTimer = null;
    /** @type {null | ((reason: unknown) => void)} */ this.learnReject = null;
  }

  /** @param {Function} fn @param {number} ms */
  #setTimeout(fn, ms) { return (this.timers ?? globalThis).setTimeout(fn, ms); }
  /** @param {any} id */
  #clearTimeout(id) { if (id !== null && id !== undefined) (this.timers ?? globalThis).clearTimeout(id); }

  /** True while a learn is running (settling or waiting for a press). */
  get learning() { return this.onLearn !== null; }

  /**
   * Replace the decoded controls (from the bindings of this device). Ids are recomputed.
   * @param {Iterable<Omit<RawControl,'id'> & { id?: string }>} controls
   */
  setControls(controls) {
    /** @type {Map<string, RawControl>} */
    const byId = new Map();
    for (const c of controls) {
      if (!c || ![c.reportId, c.byte, c.mask, c.value].every(Number.isInteger)) continue;
      const rc = { reportId: c.reportId, byte: c.byte, mask: c.mask, value: c.value };
      byId.set(rawControlId(rc), { id: rawControlId(rc), ...rc });
    }
    this.controls = [...byId.values()];
  }

  /**
   * Start a learn: `settleMs` hands-off to find noisy bytes, then the next press is the control. The
   * learned control is added to `controls` and its press is emitted (with `raw` set), so a manager in
   * learn mode receives it and later sees its release.
   * @param {number} [timeoutMs] reject after this long; 0 or Infinity = no timeout
   * @returns {Promise<RawControl>}
   */
  learn(timeoutMs = 10000) {
    this.cancelLearn();
    this.noisy.clear();
    this.settling = true;
    this.settleTimer = this.#setTimeout(() => { this.settleTimer = null; this.settling = false; }, this.settleMs);
    return new Promise((resolve, reject) => {
      const finish = () => {
        this.#clearTimeout(this.learnTimer);
        this.learnTimer = null;
        this.onLearn = null;
        this.learnReject = null;
      };
      if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
        this.learnTimer = this.#setTimeout(() => { finish(); reject(new Error('learn timeout')); }, timeoutMs);
      }
      this.onLearn = (c) => { finish(); resolve(c); };
      this.learnReject = (reason) => { finish(); reject(reason); };
    });
  }

  /**
   * Stop a running learn; its promise rejects with `reason` (an AbortError by default).
   * @param {unknown} [reason]
   */
  cancelLearn(reason) {
    this.#clearTimeout(this.settleTimer);
    this.settleTimer = null;
    this.settling = false;
    const rej = this.learnReject;
    if (rej) rej(reason ?? new DOMException('Learn cancelled', 'AbortError'));
  }

  /**
   * Feed one report (HID input report without the report-id byte, or a USB IN transfer).
   * @param {RawReport} r
   */
  feed({ source, deviceKey, deviceName, reportId, bytes, time }) {
    const prev = this.prev.get(reportId) ?? new Uint8Array(bytes.length);
    this.prev.set(reportId, bytes.slice());
    for (const c of this.controls) {
      if (c.reportId !== reportId || c.byte >= bytes.length) continue;
      const was = ((prev[c.byte] ?? 0) & c.mask) === c.value;
      const is = (bytes[c.byte] & c.mask) === c.value;
      if (was !== is) this.emit({ source, deviceKey, deviceName, control: c.id, value: is ? 1 : 0, pressed: is, time });
    }
    if (!this.onLearn && !this.settling) return;
    for (let i = 0; i < bytes.length; i++) {
      const before = prev[i] ?? 0;
      const diff = before ^ bytes[i];
      if (!diff) continue;
      const key = `${reportId}:${i}`;
      if (this.settling) { this.noisy.add(key); continue; }
      if (this.noisy.has(key)) continue;
      const mask = before === 0 && popcount(bytes[i]) > 1 ? 0xFF : diff;
      const value = bytes[i] & mask;
      if (value === 0 && mask !== 0xFF) continue;        // a release edge; wait for a press
      const rc = { reportId, byte: i, mask, value };
      /** @type {RawControl} */
      const c = { id: rawControlId(rc), ...rc };
      if (!this.controls.some((x) => x.id === c.id)) this.controls.push(c);
      const done = this.onLearn;
      this.emit({ source, deviceKey, deviceName, control: c.id, value: 1, pressed: true, time, raw: { ...c } });
      done?.(c);
      return;
    }
  }
}
