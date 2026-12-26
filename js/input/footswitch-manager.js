// FootswitchManager: every footswitch source feeds one manager, which debounces each control, applies the
// bindings and emits cues (ARCHITECTURE.md §2.12, §9.3; design in [IN §7]).
//
//   sources ─► RawSwitchEvent ─► debounce/state (per control) ─► binding lookup ─► 'cue' {cue, phase, time}
//                    └─► 'raw' (monitor, learn)
//
// Changes from the [IN §7] sketch (§2.12):
//  1. The constructor takes `{storage = globalThis.localStorage}` (and timers/clock) so Node tests can
//     inject a Map-backed storage and a fake clock.
//  2. A binding with `vamp` as its `hold` cue and no `tap` cue fires `hold-start` on the settled press and
//     `hold-end` on the release (no 450 ms wait: there is no tap/hold ambiguity). Any other hold cue,
//     alone or beside a tap cue, fires `hold-start` when the `holdMs` threshold is reached (a "Long press";
//     released earlier it fires nothing, or the tap cue). A non-vamp
//     long press must not fire on the press.
//     A keyboard pedal that types its key in one go (released within QUICK_PRESS_MS) cannot hold, so its vamp is a
//     `tap`, which toggles; to tell the two apart its hold starts that much later. `V` is for fingers and holds.
//  3. Latch detection during learn ("no release within 1.5 s → trigger: true") applies only to MIDI CC/PC
//     (Web MIDI and BLE-MIDI), HID and USB controls, never to keyboard or screen sources.
// Further rules made explicit here:
//  - A release only acts on a press that was seen outside learn ("armed"), so the press consumed by a
//    learn never fires hold-end or a late tap; a hold that started before a learn still ends.
//  - During a learn the stored `trigger` flag of an existing binding is ignored, so re-learning a pedal
//    that was latching re-measures it; synthetic releases (`releaseAll`) never fire trigger taps.
//  - The screen bindings are fixed: always present, never cleared, never moved and never learned. A
//    source that has fixed bindings (the on-screen cue buttons) is not learnable: its presses never
//    resolve a learn and keep firing their own cue while a learn runs, and load() restores its fixed
//    bindings exactly (a stored copy that differs is replaced, other stored bindings of it are dropped).
//
// Events: 'raw' (detail: RawSwitchEvent), 'cue' (detail: {cue, phase, time, source, deviceKey, binding}),
// 'change' (bindings or holdMs changed; no detail).
//
// Pure module: storage, timers and the clock are injected or looked up on globalThis when used.

import { LS, TIMING } from '../contracts/constants.js';
import { CUES } from '../contracts/events.js';
import { DEFAULT_BINDINGS, SCREEN_BINDINGS, bindingId } from './default-bindings.js';

/** @typedef {import('../contracts/types.js').Cue} Cue */
/** @typedef {import('../contracts/types.js').RawControl} RawControl */
/**
 * `settled`: nothing here can chatter (a finger on the screen), so the event is not debounced.
 * @typedef {import('../contracts/types.js').RawSwitchEvent & { raw?: RawControl, synthetic?: boolean, settled?: boolean }} SwitchEvent
 */
/** @typedef {import('../contracts/types.js').Binding & { deviceName?: string }} Binding */
/** @typedef {'tap'|'hold-start'|'hold-end'} Phase */
/** @typedef {{ cue: Cue, phase: Phase, time: number, source: string, deviceKey: string, binding: Binding }} ManagerCue */
/**
 * @typedef {{ key: string, ev: SwitchEvent, raw: boolean, pressed: boolean, lastChange: number,
 *             debounceTimer: any, holdTimer: any, held: boolean, armed: boolean,
 *             binding: { tap: Cue|null, hold: Cue|null, time: number } | null }} ControlState
 */
/** @typedef {{ getItem(key: string): string|null, setItem(key: string, value: string): void }} StorageLike */
/** @typedef {{ setTimeout: (fn: () => void, ms: number) => any, clearTimeout: (id: any) => void }} Timers */

/** localStorage key of `{version: 1, holdMs, bindings}` (§4.6). */
export const STORAGE_KEY = LS.footswitch;
/** No release within this long after a learned press → the control latches (`trigger: true`) [IN §7]. */
export const LATCH_WINDOW_MS = 1500;
/** A key released within this long after its press comes from a pedal that types, not from a foot that holds. */
export const QUICK_PRESS_MS = 40;
/** Accepted range of the hold time (matches `#hold-ms`, §11.2). */
export const HOLD_MS_RANGE = Object.freeze([200, 1000]);

/**
 * True for controls whose learn watches for a latch (no release within 1.5 s): MIDI CC and Program
 * Change (Web MIDI and BLE-MIDI), HID and USB. Never keyboard, screen or MIDI notes.
 * @param {{ source: string, control: string }} ev
 */
export function latchEligible(ev) {
  if (ev.source === 'hid' || ev.source === 'usb') return true;
  if (ev.source === 'midi' || ev.source === 'ble-midi') return /^(cc|pc):/.test(ev.control);
  return false;
}

/** @param {{ source: string, deviceKey: string, control: string }} ev */
const stateKey = (ev) => `${ev.source}|${ev.deviceKey}|${ev.control}`;

/** @param {string} [message] */
const abortError = (message = 'Learn cancelled') => new DOMException(message, 'AbortError');

/** @param {unknown} c @returns {c is Cue} */
const isCue = (c) => typeof c === 'string' && CUES.includes(/** @type {any} */ (c));

/**
 * A cleaned copy of a stored binding, or null when it is unusable.
 * @param {any} b
 * @returns {Binding|null}
 */
export function normalizeBinding(b) {
  if (!b || typeof b !== 'object') return null;
  const { source, deviceKey, control } = b;
  if (![source, deviceKey, control].every((v) => typeof v === 'string' && v.length > 0)) return null;
  const tap = isCue(b.tap) ? b.tap : null;
  const hold = isCue(b.hold) && !b.trigger ? b.hold : null;
  if (!tap && !hold) return null;
  /** @type {Binding} */
  const out = { id: typeof b.id === 'string' && b.id ? b.id : bindingId(source, deviceKey, control), source, deviceKey, control, tap, hold };
  if (b.trigger) out.trigger = true;
  if (typeof b.deviceName === 'string' && b.deviceName) out.deviceName = b.deviceName;
  const r = b.raw;
  if (r && [r.reportId, r.byte, r.mask, r.value].every(Number.isInteger)) {
    out.raw = { id: `r${r.reportId}:b${r.byte}:m${r.mask}:v${r.value}`, reportId: r.reportId, byte: r.byte, mask: r.mask, value: r.value };
  }
  return out;
}

/** @param {number} ms */
function clampHold(ms) {
  const v = Math.round(Number(ms));
  if (!Number.isFinite(v)) return null;
  return Math.min(HOLD_MS_RANGE[1], Math.max(HOLD_MS_RANGE[0], v));
}

export class FootswitchManager extends EventTarget {
  /** @type {number} */ holdMs;
  /** @type {number} */ debounceMs;
  /** @type {Binding[]} */ bindings = [];

  /** @type {StorageLike|null|undefined} */ #storage;
  /** @type {() => number} */ #now;
  /** @type {Timers|undefined} */ #timers;
  /** @type {readonly Binding[]} */ #defaults;
  /** @type {readonly Binding[]} */ #fixed;
  /** sources whose bindings are all fixed (not learnable) @type {ReadonlySet<string>} */ #fixedSources;
  /** @type {Map<string, ControlState>} */ #state = new Map();
  /** @type {null | { resolve: (ev: SwitchEvent) => void, reject: (e: unknown) => void }} */ #learn = null;
  /** number of learn flows in progress (press wait or latch window) */
  #busy = 0;
  /** @type {AbortController|null} */ #learnAbort = null;
  /** @type {Set<(s: ControlState) => void>} */ #watchers = new Set();

  /**
   * @param {{ storage?: StorageLike|null, holdMs?: number, debounceMs?: number, now?: () => number,
   *           timers?: Timers, defaults?: readonly Binding[], fixed?: readonly Binding[], autoLoad?: boolean }} [opts]
   *   `defaults`: bindings used when nothing is saved (DEFAULT_BINDINGS); `fixed`: always present, never
   *   cleared, moved or learned (SCREEN_BINDINGS), and their sources are not learnable;
   *   `timers`/`now` default to globalThis.setTimeout and performance.now().
   */
  constructor({
    storage = globalThis.localStorage, holdMs = TIMING.holdMs, debounceMs = TIMING.debounceMs,
    now, timers, defaults = DEFAULT_BINDINGS, fixed = SCREEN_BINDINGS, autoLoad = true,
  } = {}) {
    super();
    this.#storage = storage;
    this.holdMs = clampHold(holdMs) ?? TIMING.holdMs;
    this.debounceMs = debounceMs;
    this.#now = now ?? (() => globalThis.performance.now());
    this.#timers = timers;
    this.#defaults = defaults;
    this.#fixed = fixed;
    this.#fixedSources = new Set(fixed.map((f) => f.source));
    if (autoLoad) this.load();
  }

  /** True while a learn is waiting for a press or watching for a latch. */
  get learning() { return this.#learn !== null || this.#busy > 0; }

  /** @param {() => void} fn @param {number} ms */
  #setTimeout(fn, ms) { return (this.#timers ?? globalThis).setTimeout(fn, ms); }
  /** @param {any} id */
  #clearTimeout(id) { if (id !== null && id !== undefined) (this.#timers ?? globalThis).clearTimeout(id); }

  #changed() { this.dispatchEvent(new Event('change')); }

  // ---- persistence ----

  /**
   * Load bindings and holdMs from storage. A missing or unreadable record means "nothing saved": the
   * defaults are used. The fixed (screen) bindings are always restored exactly as defined.
   */
  load() {
    /** @type {any} */
    let j = null;
    try {
      j = JSON.parse(this.#storage?.getItem(STORAGE_KEY) ?? 'null');
    } catch { /* corrupt storage: treat as nothing saved */ }
    if (j?.version === 1 && Array.isArray(j.bindings)) {
      this.bindings = j.bindings.map(normalizeBinding).filter(Boolean);
      this.holdMs = clampHold(j.holdMs) ?? this.holdMs;
    } else {
      this.bindings = this.#defaults.map((b) => normalizeBinding(b)).filter(Boolean);
    }
    this.#ensureFixed();
    this.#changed();
  }

  /**
   * Give keys or pedals these bindings instead of what they had. Saves.
   * @param {readonly Binding[]} bindings
   */
  bind(bindings) {
    const replaced = (/** @type {Binding} */ b) => bindings.some((n) => n.source === b.source && n.deviceKey === b.deviceKey && n.control === b.control);
    this.bindings = [...this.bindings.filter((b) => !replaced(b)), .../** @type {Binding[]} */ (bindings.map(normalizeBinding))];
    this.#ensureFixed();
    this.save();
    this.#changed();
  }

  /** Persist `{version: 1, holdMs, bindings}`. @returns {boolean} false if storage refused */
  save() {
    try {
      this.#storage?.setItem(STORAGE_KEY, JSON.stringify({ version: 1, holdMs: this.holdMs, bindings: this.bindings }));
      return true;
    } catch (e) {
      console.warn('Footswitch: could not save the bindings', e);
      return false;
    }
  }

  /** Give the fixed sources exactly their defined bindings, after the player's own. */
  #ensureFixed() {
    const own = this.bindings.filter((b) => !this.#fixedSources.has(b.source));
    this.bindings = [...own, .../** @type {Binding[]} */ (this.#fixed.map(normalizeBinding))];
  }

  /** @param {{ source: string }} b */
  #isFixed(b) {
    return this.#fixedSources.has(b.source);
  }

  /**
   * Can a press of this control resolve a learn? Not for a source with fixed bindings (the on-screen cue
   * buttons are always taps of their own cue).
   * @param {{ source: string }} ev
   */
  isLearnable(ev) {
    return !this.#fixedSources.has(ev.source);
  }

  /**
   * True when a learn suppresses this control's cues: a learn is running and the control is learnable.
   * @param {SwitchEvent} ev
   */
  #suppressed(ev) {
    return this.learning && this.isLearnable(ev);
  }

  /**
   * Set the hold time (clamped to 200–1000 ms) and save.
   * @param {number} ms
   * @returns {number} the value in use
   */
  setHoldMs(ms) {
    const v = clampHold(ms);
    if (v !== null && v !== this.holdMs) {
      this.holdMs = v;
      this.save();
      this.#changed();
    }
    return this.holdMs;
  }

  // ---- queries ----

  /**
   * Is (source, control) bound to a cue? With `deviceKey`, only bindings for that device or '*'.
   * @param {string} source @param {string} control @param {string} [deviceKey]
   */
  isBound(source, control, deviceKey) {
    return this.bindings.some((b) => b.source === source && b.control === control && (b.tap || b.hold)
      && (deviceKey === undefined || b.deviceKey === '*' || b.deviceKey === deviceKey));
  }

  /**
   * Bindings that carry `cue` (in either slot).
   * @param {Cue} cue @param {{ includeFixed?: boolean }} [opts]
   * @returns {Binding[]}
   */
  bindingsFor(cue, { includeFixed = false } = {}) {
    return this.bindings.filter((b) => (b.tap === cue || b.hold === cue) && (includeFixed || !this.#isFixed(b)));
  }

  /**
   * The binding that a press uses: the device's own wins over '*'.
   * @param {{ source: string, deviceKey: string, control: string }} ev
   * @returns {Binding|undefined}
   */
  bindingOf(ev) {
    let any;
    for (const b of this.bindings) {
      if (b.source !== ev.source || b.control !== ev.control) continue;
      if (b.deviceKey === ev.deviceKey) return b;
      if (b.deviceKey === '*' && !any) any = b;
    }
    return any;
  }

  // ---- learn ----

  /**
   * Resolve with the next settled press from any learnable source (never an on-screen cue button).
   * @param {AbortSignal} [signal]
   * @returns {Promise<SwitchEvent>}
   */
  learnNext(signal) {
    if (signal?.aborted) return Promise.reject(signal.reason ?? abortError());
    if (this.#learn) {
      const old = this.#learn;
      this.#learn = null;
      old.reject(abortError('Learn superseded'));
    }
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject };
      this.#learn = entry;
      signal?.addEventListener('abort', () => {
        if (this.#learn === entry) {
          this.#learn = null;
          reject(signal.reason ?? abortError());
        }
      }, { once: true });
    });
  }

  /**
   * The whole learn flow for one cue: wait for the next press from any source; for MIDI CC/PC, HID and
   * USB controls watch `latchMs` for its release (none → `trigger: true`); then write the binding and save.
   * - `mode: 'hold'` puts the cue in the binding's hold slot (a latching control cannot hold: its cue
   *   goes to the tap slot, so a latched vamp toggles); `'tap'` in the tap slot.
   * - A control keeps one cue per slot; learning a cue onto a control replaces that slot. Other
   *   bindings of the cue stay (a cue may have several pedals or keys; `clear()` removes them).
   * - `anyDevice` stores deviceKey '*'.
   * Rejects with an AbortError on cancelLearn(), a newer learn or `signal`.
   * @param {Cue} cue
   * @param {{ mode?: 'tap'|'hold', anyDevice?: boolean, signal?: AbortSignal, latchMs?: number,
   *           onPress?: (ev: SwitchEvent) => void }} [opts] `onPress` runs when the press arrives (before the latch watch)
   * @returns {Promise<{ binding: Binding, trigger: boolean, event: SwitchEvent }>}
   */
  async learn(cue, { mode = 'tap', anyDevice = false, signal, latchMs = LATCH_WINDOW_MS, onPress } = {}) {
    if (!isCue(cue)) throw new TypeError(`unknown cue: ${String(cue)}`);
    this.cancelLearn(abortError('Learn superseded'));
    const ac = new AbortController();
    const onAbort = () => ac.abort(signal?.reason ?? abortError());
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    this.#learnAbort = ac;
    this.#busy++;
    try {
      const ev = await this.learnNext(ac.signal);
      onPress?.(ev);
      let trigger = Boolean(ev.trigger);
      if (!trigger && latchEligible(ev)) trigger = !(await this.#waitRelease(ev, latchMs, ac.signal));
      if (ac.signal.aborted) throw ac.signal.reason ?? abortError();
      const binding = this.#applyLearned(cue, mode, ev, { trigger, anyDevice });
      this.save();
      this.#changed();
      return { binding: { ...binding }, trigger, event: ev };
    } finally {
      this.#busy--;
      if (this.#learnAbort === ac) this.#learnAbort = null;
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /**
   * Cancel a running learn (Esc, "Stop learning"). Its promise rejects with `reason` (AbortError).
   * @param {unknown} [reason]
   * @returns {boolean} whether a learn was running
   */
  cancelLearn(reason) {
    const running = this.learning;
    const r = reason ?? abortError();
    if (this.#learnAbort) this.#learnAbort.abort(r);
    if (this.#learn) {
      const l = this.#learn;
      this.#learn = null;
      l.reject(r);
    }
    return running;
  }

  /**
   * Resolve true when `ev`'s control settles to released within `ms`, false at the timeout.
   * @param {SwitchEvent} ev @param {number} ms @param {AbortSignal} signal
   * @returns {Promise<boolean>}
   */
  #waitRelease(ev, ms, signal) {
    const key = stateKey(ev);
    const s = this.#state.get(key);
    if (s && !s.raw && !s.pressed) return Promise.resolve(true);
    return new Promise((resolve, reject) => {
      /** @type {any} */
      let timer = null;
      const done = (/** @type {() => void} */ fn) => {
        this.#clearTimeout(timer);
        this.#watchers.delete(watch);
        signal.removeEventListener('abort', onAbort);
        fn();
      };
      const watch = (/** @type {ControlState} */ st) => { if (st.key === key && !st.pressed) done(() => resolve(true)); };
      const onAbort = () => done(() => reject(signal.reason ?? abortError()));
      if (signal.aborted) { reject(signal.reason ?? abortError()); return; }
      this.#watchers.add(watch);
      signal.addEventListener('abort', onAbort, { once: true });
      timer = this.#setTimeout(() => done(() => resolve(false)), ms);
    });
  }

  /**
   * @param {Cue} cue @param {'tap'|'hold'} mode @param {SwitchEvent} ev
   * @param {{ trigger: boolean, anyDevice: boolean }} opts
   * @returns {Binding}
   */
  #applyLearned(cue, mode, ev, { trigger, anyDevice }) {
    if (!this.isLearnable(ev)) throw new TypeError(`${ev.source} controls are fixed and cannot be learned`);
    const deviceKey = anyDevice ? '*' : ev.deviceKey;
    const slot = mode === 'hold' && !trigger ? 'hold' : 'tap';
    const other = slot === 'hold' ? 'tap' : 'hold';
    let b = this.bindings.find((x) => x.source === ev.source && x.deviceKey === deviceKey && x.control === ev.control);
    if (!b) {
      b = { id: bindingId(ev.source, deviceKey, ev.control), source: ev.source, deviceKey, control: ev.control, tap: null, hold: null };
      this.bindings.push(b);
    }
    if (b[other] === cue) b[other] = null;
    b[slot] = cue;
    if (trigger) {
      b.trigger = true;
      b.hold = null;                      // a latching control cannot be held
    } else {
      delete b.trigger;
    }
    if (ev.deviceName && ev.source !== 'keyboard' && ev.source !== 'screen') b.deviceName = ev.deviceName;
    if (ev.raw) b.raw = { ...ev.raw };
    return b;
  }

  /**
   * Remove `cue` from every binding that is not fixed (screen buttons keep their cue). Bindings left
   * without a cue are dropped. Saves.
   * @param {Cue} cue
   * @returns {number} how many bindings lost the cue
   */
  clear(cue) {
    let n = 0;
    for (const b of this.bindings) {
      if (this.#isFixed(b)) continue;
      if (b.tap === cue) { b.tap = null; n++; }
      if (b.hold === cue) { b.hold = null; n++; }
    }
    this.bindings = this.bindings.filter((b) => b.tap || b.hold);
    if (n) {
      this.save();
      this.#changed();
    }
    return n;
  }

  /**
   * Move `cue` into the `mode` slot ('tap' or 'hold') of each of its bindings where that is possible.
   * A binding is left alone when the target slot holds another cue, or (for 'hold') when it latches.
   * @param {Cue} cue @param {'tap'|'hold'} mode
   * @returns {{ moved: number, blocked: Binding[] }}
   */
  setMode(cue, mode) {
    const slot = mode === 'hold' ? 'hold' : 'tap';
    const other = slot === 'hold' ? 'tap' : 'hold';
    let moved = 0;
    /** @type {Binding[]} */
    const blocked = [];
    for (const b of this.bindings) {
      if (this.#isFixed(b) || b[other] !== cue) continue;
      if ((b[slot] && b[slot] !== cue) || (slot === 'hold' && b.trigger)) { blocked.push({ ...b }); continue; }
      b[slot] = cue;
      b[other] = null;
      moved++;
    }
    if (moved) {
      this.save();
      this.#changed();
    }
    return { moved, blocked };
  }

  // ---- input ----

  /**
   * Entry point for every source.
   * @param {SwitchEvent} ev
   */
  ingest(ev) {
    this.dispatchEvent(new CustomEvent('raw', { detail: ev }));
    const key = stateKey(ev);
    let s = this.#state.get(key);
    if (!s) {
      s = {
        key, ev, raw: false, pressed: false, lastChange: -Infinity, debounceTimer: null, holdTimer: null,
        held: false, armed: false, binding: null,
      };
      this.#state.set(key, s);
    }
    s.ev = ev;
    const b = this.bindingOf(ev);
    // Edge-only controls (Program Change, latching CC): every message is a tap. While a learn runs, a
    // stored trigger flag is ignored so the control is measured afresh.
    if (ev.trigger || (b?.trigger && this.#busy === 0)) {
      if (ev.synthetic) { s.raw = false; s.pressed = false; return; }
      if (ev.time - s.lastChange < this.debounceMs) return;
      s.lastChange = ev.time;
      s.raw = false;
      s.pressed = false;
      const learnable = this.isLearnable(ev);
      if (this.#learn && learnable) { this.#resolveLearn(ev); return; }
      if (this.#busy > 0 && learnable) return;
      if (b?.tap) this.#fire(b.tap, 'tap', ev.time, b, ev);
      return;
    }
    s.raw = ev.pressed;
    this.#settle(s, ev.time);
  }

  /**
   * Synthesize releases for pressed controls that match `pred` (window blur, page hidden, device
   * disconnect), so a hold never sticks.
   * @param {(ev: SwitchEvent) => boolean} pred
   */
  releaseAll(pred) {
    for (const s of [...this.#state.values()]) {
      if ((s.pressed || s.raw) && pred(s.ev)) {
        this.ingest({ ...s.ev, pressed: false, value: 0, trigger: false, synthetic: true, time: this.#now() });
      }
    }
  }

  /**
   * Debounce: apply the latest raw state once `debounceMs` has passed since the last accepted change.
   * A change inside the window is re-checked when the window ends, so chatter collapses to one edge but
   * a very fast tap is not lost. A `settled` event is applied at once: of two fingers that overlap on one button the
   * second gives its press after the release of the first, with an earlier time.
   * @param {ControlState} s @param {number} now
   */
  #settle(s, now) {
    this.#clearTimeout(s.debounceTimer);
    s.debounceTimer = null;
    if (s.raw === s.pressed) return;                     // key repeat, duplicate CC, chatter that settled back
    const wait = s.lastChange + this.debounceMs - now;
    if (wait > 0 && !s.ev.settled) {
      s.debounceTimer = this.#setTimeout(() => { s.debounceTimer = null; this.#settle(s, s.lastChange + this.debounceMs); }, wait);
      return;
    }
    s.pressed = s.raw;
    s.lastChange = now;
    this.#transition(s, now);
  }

  /** @param {ControlState} s @param {number} time */
  #transition(s, time) {
    for (const w of [...this.#watchers]) w(s);
    this.#clearTimeout(s.holdTimer);
    s.holdTimer = null;
    if (s.pressed) {
      s.held = false;
      s.binding = null;
      const learnable = this.isLearnable(s.ev);
      if (this.#learn && learnable) { s.armed = false; this.#resolveLearn(s.ev); return; }
      const b = this.bindingOf(s.ev);
      if ((this.#busy > 0 && learnable) || !b) { s.armed = false; return; }
      s.armed = true;
      const snap = { tap: b.tap, hold: b.hold, time };
      s.binding = snap;
      const onlyVamp = snap.hold === 'vamp' && !snap.tap;
      const quick = onlyVamp && b.source === 'keyboard' && b.control !== 'key:KeyV';
      if (onlyVamp && !quick) {                          // no ambiguity, start the hold now
        s.held = true;
        this.#fire('vamp', 'hold-start', time, b, s.ev);
        return;
      }
      if (!snap.hold) {                                  // tap-only: fire on press (lowest latency)
        if (snap.tap) this.#fire(snap.tap, 'tap', time, b, s.ev);
        return;
      }
      // Both: tap on release before holdMs, else hold. A long press of another cue alone (no tap cue) waits
      // for holdMs too, so "Long press" means a long press; released earlier, it fires nothing.
      const wait = quick ? QUICK_PRESS_MS : this.holdMs;
      s.holdTimer = this.#setTimeout(() => {
        s.holdTimer = null;
        if (!s.pressed || !s.armed || this.#suppressed(s.ev)) return;
        s.held = true;
        this.#fire(/** @type {Cue} */ (snap.hold), 'hold-start', quick ? time : time + wait, b, s.ev);
      }, wait);
      return;
    }
    // Release.
    const snap = s.binding;
    const wasArmed = s.armed;
    const wasHeld = s.held;
    s.armed = false;
    s.held = false;
    s.binding = null;
    if (!wasArmed || !snap) return;
    const b = this.bindingOf(s.ev) ?? /** @type {Binding} */ ({ ...s.ev, id: '', tap: snap.tap, hold: snap.hold });
    if (wasHeld) {                                       // always end a hold, even during a learn
      this.#fire(/** @type {Cue} */ (snap.hold), 'hold-end', time, b, s.ev);
      return;
    }
    if (!snap.hold || this.#suppressed(s.ev)) return;
    if (snap.tap) this.#fire(snap.tap, 'tap', time, b, s.ev);                // released before holdMs
    else if (snap.hold === 'vamp') {
      if (time - snap.time <= QUICK_PRESS_MS) this.#fire('vamp', 'tap', snap.time, b, s.ev);
      else {                                             // a busy page: the release came before the timer ran
        this.#fire('vamp', 'hold-start', snap.time, b, s.ev);
        this.#fire('vamp', 'hold-end', time, b, s.ev);
      }
    }
  }

  /** @param {SwitchEvent} ev */
  #resolveLearn(ev) {
    const l = this.#learn;
    this.#learn = null;
    l?.resolve(ev);
  }

  /**
   * @param {Cue} cue @param {Phase} phase @param {number} time @param {Binding} binding @param {SwitchEvent} ev
   */
  #fire(cue, phase, time, binding, ev) {
    /** @type {ManagerCue} */
    const detail = { cue, phase, time, source: ev.source, deviceKey: ev.deviceKey, binding };
    this.dispatchEvent(new CustomEvent('cue', { detail }));
  }
}
