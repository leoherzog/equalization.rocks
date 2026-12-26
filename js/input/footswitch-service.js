// Footswitch service, `ctx.services.footswitch` (ARCHITECTURE.md §2.12, §9.3; [IN §7]).
//
// - install(ctx) creates one FootswitchManager (bindings in localStorage `session.footswitch.v1`),
//   attaches the keyboard source (capture phase on window) and the on-screen cue buttons (on #app) at once, then
//   restores MIDI (only when the permission is already granted: no prompt), HID and USB grants in the
//   background and watches HID/USB hot-plug.
// - Manager cues are re-emitted on the bus as EV.CUE `CueEvent {cue, phase, time, source}` (§3.6). On the
//   bus only vamp has hold phases (§9.1): any other cue bound to a long press arrives as a `tap` at the
//   moment the hold starts, and its hold-end is not sent.
// - Writes `store.footswitch = {devices, learning}` (§2.3). `devices` always lists the computer keyboard
//   and the on-screen buttons, then every connected pedal; `last` is the last input seen from it.
// - Connect: the click handler makes the request call itself (user activation) and passes the pending
//   promise to connect(kind, {request}); connect never throws, it resolves `{ok, cancelled, message}`.
// - With a finger as the main pointer and nothing saved, the arrows are cue keys too (defaultBindings()).
// - Learn: learn(cue, {mode}) also starts a byte/bit learn on every open HID/USB decoder, so a HID or USB
//   pedal can be learned like any other; HID/USB decoders get their controls from the bindings.
//
// - Session Musician is one tab of the host page: the keyboard source acts only while its tab is the
//   selected one, and every cue (MIDI, HID, USB and Bluetooth pedals included) is dropped while another tab shows,
//   so a pedal pressed on the Mixer tab does not move Session's song. releaseKeys() lets go of held keys when the
//   tab is left.
//
// The module is pure at import; install() and the returned service use browser globals.

import { LS } from '../contracts/constants.js';
import { CUES, EV, emit } from '../contracts/events.js';
import { getDevice, isCoarse } from '../../shared/device.js';
import { CUE_LABELS, PAGE_TURNER_BINDINGS, defaultBindings, defaultMode, describeEvent } from './default-bindings.js';
import { FootswitchManager, latchEligible } from './footswitch-manager.js';
import { bleUnavailableReason, connectBleMidi } from './sources/ble-midi.js';
import { hidSystemReason, hidUnavailableReason, requestHid, restoreHid, watchHid } from './sources/hid.js';
import { attachKeyboard } from './sources/keyboard.js';
import { attachMidi, midiUnavailableReason } from './sources/midi.js';
import { attachScreenButtons } from './sources/screen.js';
import { sessionActive } from '../ui/host-tab.js';
import { requestUsb, restoreUsb, usbUnavailableReason, watchUsb } from './sources/usb.js';

/** @typedef {import('../contracts/types.js').Cue} Cue */
/** @typedef {import('../contracts/types.js').CueEvent} CueEvent */
/** @typedef {import('./footswitch-manager.js').ManagerCue} ManagerCue */
/** @typedef {import('./footswitch-manager.js').SwitchEvent} SwitchEvent */
/** @typedef {import('./sources/midi.js').DeviceInfo} DeviceInfo */
/** @typedef {'midi'|'ble-midi'|'hid'|'usb'} ConnectKind */
/** @typedef {{ key: string, name: string, source: string, status: string, last: string }} DeviceRow */
/** @typedef {{ available: boolean, reason: string|null, hint: string }} Availability */
/** @typedef {{ cue: Cue, mode: 'tap'|'hold', stage: 'press'|'refused'|'latch' }} LearnState `refused`: a volume key came, and the learn still waits */

/** The opt-in sources, in the order of the Connect card. */
export const CONNECT_KINDS = Object.freeze(/** @type {ConnectKind[]} */ (['midi', 'ble-midi', 'hid', 'usb']));

/** What each Connect button is for (shown under the buttons when the source is available). */
export const CONNECT_HINTS = Object.freeze({
  midi: 'MIDI: for USB-MIDI pedals, and Bluetooth MIDI pedals paired in the system (on a Mac: Audio MIDI Setup).',
  'ble-midi': 'Bluetooth MIDI: for Bluetooth MIDI pedals that are not paired with the system. Chrome asks again after every reload.',
  hid: 'HID: for pedals that work as game controllers or media keys. Pedals that type keys need no connecting.',
  usb: 'USB: advanced, for do-it-yourself pedals with WebUSB firmware.',
});

/** Android lists a Bluetooth MIDI pedal only after another app has opened it; pairing it is not enough. */
const ANDROID_MIDI_HINT = 'MIDI: for USB-MIDI pedals. For Bluetooth MIDI use the next button.';

/** @param {ConnectKind} kind */
const hintFor = (kind) => (kind === 'midi' && getDevice().android ? ANDROID_MIDI_HINT : CONNECT_HINTS[kind]);

/** What a volume key gets during a learn. */
export const REFUSED_KEY = 'This key is not available to web pages.';

const KIND_NAMES = Object.freeze({ midi: 'MIDI', 'ble-midi': 'Bluetooth', hid: 'HID', usb: 'USB' });

/**
 * The one sentence instead of the Connect buttons whose APIs the browser does not have.
 * @param {ConnectKind[]} kinds
 */
export function missingText(kinds) {
  const names = kinds.map((kind) => KIND_NAMES[kind]);
  const last = names.pop();
  return `This browser cannot connect ${names.length ? `${names.join(', ')} or ` : ''}${last} pedals. Pedals that type keys work.`;
}

/** Fixed rows of the devices table. */
export const BUILTIN_DEVICES = Object.freeze([
  Object.freeze({ key: 'keyboard', name: 'Computer keyboard', source: 'keyboard', status: 'Always on' }),
  Object.freeze({ key: 'screen', name: 'On-screen cue buttons', source: 'screen', status: 'Always on' }),
]);

/**
 * The bus event for a manager cue, or null when nothing goes on the bus (§9.1: only vamp has hold
 * phases; another cue bound to a long press fires as a tap when the hold starts).
 * @param {ManagerCue} d
 * @returns {CueEvent & { deviceKey: string } | null}
 */
export function toBusCue(d) {
  const base = { cue: d.cue, time: d.time, source: d.source, deviceKey: d.deviceKey };
  if (d.cue === 'vamp' || d.phase === 'tap') return { ...base, phase: d.phase };
  if (d.phase === 'hold-start') return { ...base, phase: 'tap' };
  return null;
}

/**
 * Classify a failed connect: a closed chooser is not an error.
 * @param {unknown} e
 */
function connectFailure(e) {
  const name = /** @type {any} */ (e)?.name;
  const message = String(/** @type {any} */ (e)?.message ?? e);
  if (name === 'NotFoundError' || name === 'AbortError') return { ok: false, cancelled: true, message };
  if (name === 'SecurityError' || name === 'NotAllowedError') {
    return { ok: false, cancelled: false, message: `Permission was refused: ${message}` };
  }
  return { ok: false, cancelled: false, message };
}

/**
 * Register `ctx.services.footswitch`, attach the always-on sources and restore granted devices.
 * @param {import('../contracts/types.js').AppContext} ctx
 */
export function install(ctx) {
  const svc = createFootswitchService(ctx);
  ctx.services.footswitch = svc;
  svc.start();
}

/**
 * Build the service without registering it.
 * @param {Partial<import('../contracts/types.js').AppContext> & { bus: EventTarget }} ctx
 * @param {{ storage?: any, nav?: any, win?: any, doc?: any, manager?: FootswitchManager, active?: () => boolean }} [env]
 *   `active()`: whether Session Musician's tab is the selected one (default: the host's tab owner)
 */
export function createFootswitchService(ctx, {
  storage = globalThis.localStorage, nav = globalThis.navigator, win = globalThis.window, doc = globalThis.document, manager,
  active = sessionActive,
} = {}) {
  const mgr = manager ?? new FootswitchManager({ storage, defaults: defaultBindings({ touch: isCoarse() }) });
  /** @type {Map<string, DeviceInfo & { last: string }>} */
  const devices = new Map();
  /** @type {Map<string, import('./raw-byte-decoder.js').RawByteDecoder>} */
  const decoders = new Map();
  /** @type {Map<string, string>} last input per device key */
  const lastInput = new Map();
  /** @type {Partial<Record<Cue, 'tap'|'hold'>>} the mode chosen for cues that have no binding yet */
  const modes = {};
  /** @type {(LearnState & { ac: AbortController }) | null} */
  let learning = null;
  /** @type {any} */ let midiAccess = null;
  /** @type {(() => void)[]} */ const detach = [];
  /** @type {(() => void) | null} the keyboard source's releaseKeys, once attached */
  let releaseKeyboard = null;
  let publishQueued = false;
  const events = new EventTarget();

  const publish = () => {
    if (publishQueued) return;
    publishQueued = true;
    queueMicrotask(() => {
      publishQueued = false;
      ctx.store?.set('footswitch', { devices: deviceRows(), learning: learning?.cue ?? null });
      events.dispatchEvent(new Event('change'));
    });
  };

  /** @returns {DeviceRow[]} */
  function deviceRows() {
    const rows = BUILTIN_DEVICES.map((d) => ({ key: d.key, name: d.name, source: d.source, status: d.status, last: lastInput.get(d.key) ?? '' }));
    for (const d of devices.values()) {
      rows.push({ key: d.key, name: d.name, source: d.source, status: d.status, last: lastInput.get(d.key) ?? '' });
    }
    return rows;
  }

  /** @param {string} deviceKey */
  const controlsFor = (deviceKey) => mgr.bindings
    .filter((b) => (b.source === 'hid' || b.source === 'usb') && (b.deviceKey === deviceKey || b.deviceKey === '*') && b.raw)
    .map((b) => /** @type {object} */ (b.raw));

  function syncDecoders() {
    for (const [key, dec] of decoders) dec.setControls(controlsFor(key));
  }

  /** @type {import('./sources/midi.js').SourceHooks} */
  const hooks = {
    onConnect(info) {
      devices.set(info.key, { ...info, last: '' });
      if (info.decoder) {
        decoders.set(info.key, info.decoder);
        info.decoder.setControls(controlsFor(info.key));
        if (learning && learning.stage !== 'latch') info.decoder.learn(0).catch(() => {});
      }
      publish();
    },
    onDisconnect(key) {
      const d = devices.get(key);
      if (d) devices.set(key, { ...d, status: 'Disconnected', close: undefined });
      decoders.delete(key);
      publish();
    },
  };

  const onCue = (/** @type {Event} */ e) => {
    if (!active()) return;
    const c = toBusCue(/** @type {CustomEvent<ManagerCue>} */ (e).detail);
    if (c) emit(ctx.bus, EV.CUE, c);
  };
  const onRaw = (/** @type {Event} */ e) => {
    const ev = /** @type {CustomEvent<SwitchEvent>} */ (e).detail;
    if (ev.synthetic) return;
    lastInput.set(ev.deviceKey, describeEvent(ev));
    publish();
  };

  /** True while the Footswitch view is shown: unbound keys are then listed in the raw monitor. */
  const viewVisible = () => doc?.getElementById?.('footswitch')?.hidden === false;

  const svc = {
    /** the FootswitchManager (bindings, holdMs, 'raw'/'cue'/'change' events) */
    manager: mgr,
    /** 'change' whenever devices or the learn state change */
    events,
    /** @type {Promise<unknown>} settles when the startup restore of MIDI/HID/USB grants has finished */
    restored: Promise.resolve(),

    /** Devices table rows (keyboard and screen first). */
    get devices() { return deviceRows(); },
    /** The running learn, or null. @returns {LearnState|null} */
    get learnState() { return learning ? { cue: learning.cue, mode: learning.mode, stage: learning.stage } : null; },
    /** Last connected Bluetooth MIDI pedal name ('' if none). */
    get lastBle() {
      try { return storage?.getItem(LS.footswitchLastBle) ?? ''; } catch { return ''; }
    },
    /** True when a Bluetooth MIDI pedal is connected in this page. */
    get bleConnected() { return [...devices.values()].some((d) => d.source === 'ble-midi' && d.status !== 'Disconnected'); },

    /** Attach the always-on sources and restore granted devices (idempotent). */
    start() {
      if (detach.length) return;
      mgr.addEventListener('cue', onCue);
      mgr.addEventListener('raw', onRaw);
      mgr.addEventListener('change', syncDecoders);
      detach.push(() => { mgr.removeEventListener('cue', onCue); mgr.removeEventListener('raw', onRaw); mgr.removeEventListener('change', syncDecoders); });
      if (win) {
        const off = attachKeyboard(mgr, {
          target: win, doc, monitor: viewVisible,
          // With no song there is nothing to cue, so PageUp, PageDown and End keep scrolling the page.
          active: () => active() && (Boolean(ctx.store?.get('song')) || viewVisible()),
          onCancelLearn: () => { if (svc.cancelLearn()) ctx.announce?.('Learning cancelled.'); },
          onRefused: () => {
            if (learning) learning.stage = 'refused';
            publish();
            ctx.announce?.(REFUSED_KEY);
          },
        });
        releaseKeyboard = off.releaseKeys;
        detach.push(() => { releaseKeyboard = null; off(); });
      }
      if (doc) detach.push(attachScreenButtons(mgr, doc.getElementById?.('app') ?? doc));
      if (nav) {
        detach.push(watchHid(mgr, { nav, hooks, controlsFor }));
        detach.push(watchUsb(mgr, { nav, hooks, controlsFor }));
        svc.restored = Promise.allSettled([
          attachMidi(mgr, { prompt: false, nav, hooks }).then((a) => { if (a) midiAccess = a; }),
          restoreHid(mgr, { nav, hooks, controlsFor }),
          restoreUsb(mgr, { nav, hooks, controlsFor }),
        ]).then((rs) => {
          for (const r of rs) if (r.status === 'rejected') console.warn('Footswitch: could not restore a device', r.reason);
        });
      }
      publish();
    },

    /** Detach every source (tests). */
    stop() {
      svc.cancelLearn();
      while (detach.length) /** @type {() => void} */ (detach.pop())();
    },

    /**
     * API presence only (synchronous): is the source's API in this browser?
     * @param {ConnectKind} kind
     * @returns {Availability}
     */
    syncAvailability(kind) {
      const reason = {
        midi: midiUnavailableReason,
        'ble-midi': (/** @type {any} */ n) => (n?.bluetooth && typeof n.bluetooth.requestDevice === 'function' ? null : 'Web Bluetooth is not available in this browser.'),
        hid: hidUnavailableReason,
        usb: usbUnavailableReason,
      }[kind]?.(nav) ?? null;
      return { available: !reason, reason, hint: hintFor(kind) };
    },

    /**
     * Can each opt-in source be used here, and why not? (API presence, Bluetooth adapter, MIDI permission, Android version)
     * @returns {Promise<Record<ConnectKind, Availability>>}
     */
    async availability() {
      let midiReason = midiUnavailableReason(nav);
      if (!midiReason) {
        const p = await nav.permissions?.query({ name: 'midi' }).catch(() => null);
        if (p?.state === 'denied') midiReason = 'MIDI access is blocked for this site. Allow it in the site settings, then reload.';
      }
      const reasons = {
        midi: midiReason,
        'ble-midi': await bleUnavailableReason(nav),
        hid: hidUnavailableReason(nav) ?? await hidSystemReason(nav),
        usb: usbUnavailableReason(nav),
      };
      return /** @type {Record<ConnectKind, Availability>} */ (Object.fromEntries(CONNECT_KINDS.map((k) => [k, {
        available: !reasons[k], reason: reasons[k], hint: hintFor(k),
      }])));
    },

    /**
     * Connect an opt-in source. Call it from a click handler whose FIRST statement made the request
     * call, and pass that pending promise as `request` (without it the request is made here).
     * @param {ConnectKind} kind
     * @param {{ request?: Promise<any>, showAll?: boolean }} [opts]
     * @returns {Promise<{ ok: boolean, cancelled?: boolean, message?: string, names?: string[], warnings?: string[] }>}
     */
    async connect(kind, { request, showAll = false } = {}) {
      try {
        if (kind === 'midi') {
          const access = await attachMidi(mgr, { prompt: true, request, nav, hooks });
          if (access) midiAccess = access;
          const names = access ? [...access.inputs.values()].map((i) => i.name || 'MIDI input') : [];
          return { ok: Boolean(access), names, message: names.length ? '' : 'MIDI is on, but no MIDI input is connected yet. Plug the pedal in and it appears in Devices.' };
        }
        if (kind === 'ble-midi') {
          const device = await connectBleMidi(mgr, { request, showAll, nav, hooks, storage });
          return { ok: true, names: [device.name || 'Bluetooth MIDI pedal'] };
        }
        if (kind === 'hid') {
          const res = await requestHid(mgr, { request, nav, hooks, controlsFor });
          const warnings = res.map((r) => r.warning).filter(Boolean);
          return { ok: res.some((r) => r.decoder), names: res.map((r) => r.device.productName || 'HID device'), warnings: /** @type {string[]} */ (warnings) };
        }
        if (kind === 'usb') {
          const r = await requestUsb(mgr, { request, nav, hooks, controlsFor });
          return { ok: true, names: [r.device.productName || 'USB device'] };
        }
        return { ok: false, message: `Unknown connection type: ${String(kind)}` };
      } catch (e) {
        return connectFailure(e);
      }
    },

    /**
     * Disconnect a device (MIDI input, Bluetooth pedal, HID or USB device). Keyboard and screen stay.
     * @param {string} key
     */
    disconnect(key) {
      const d = devices.get(key);
      if (!d) return false;
      try { d.close?.(); } catch (e) { console.warn('Footswitch: disconnect failed', e); }
      devices.delete(key);
      decoders.delete(key);
      publish();
      return true;
    },

    /**
     * The pedal action a cue shows in the mapping table: the slot of its first binding, else the mode
     * last chosen, else vamp → hold and every other cue → tap.
     * @param {Cue} cue
     * @returns {'tap'|'hold'}
     */
    modeFor(cue) {
      const b = mgr.bindingsFor(cue)[0];
      if (b) return b.hold === cue ? 'hold' : 'tap';
      return modes[cue] ?? defaultMode(cue);
    },

    /**
     * Choose a cue's pedal action. Existing bindings move to that slot where possible.
     * @param {Cue} cue @param {'tap'|'hold'} mode
     */
    setMode(cue, mode) {
      modes[cue] = mode === 'hold' ? 'hold' : 'tap';
      return mgr.setMode(cue, modes[cue]);
    },

    /**
     * Learn a pedal or key for `cue` ("Press and release the pedal for NEXT"). Resolves with the new
     * binding; rejects with an AbortError when cancelled (Esc, "Stop learning", another learn).
     * @param {Cue} cue
     * @param {{ mode?: 'tap'|'hold', anyDevice?: boolean }} [opts]
     */
    async learn(cue, { mode, anyDevice = false } = {}) {
      if (!CUES.includes(cue)) throw new TypeError(`unknown cue: ${String(cue)}`);
      svc.cancelLearn();
      const m = mode ?? svc.modeFor(cue);
      modes[cue] = m;
      const entry = { cue, mode: m, stage: /** @type {'press'|'latch'} */ ('press'), ac: new AbortController() };
      learning = entry;
      for (const dec of decoders.values()) dec.learn(0).catch(() => {});
      publish();
      try {
        return await mgr.learn(cue, {
          mode: m, anyDevice, signal: entry.ac.signal,
          onPress: (ev) => {
            if (!ev.trigger && latchEligible(ev)) { entry.stage = 'latch'; publish(); }
          },
        });
      } finally {
        if (learning === entry) {
          learning = null;
          for (const dec of decoders.values()) dec.cancelLearn();
          syncDecoders();
          publish();
        }
      }
    },

    /** Release every held key (no stuck vamp after the tab is left). */
    releaseKeys() {
      if (releaseKeyboard) releaseKeyboard();
      else mgr.releaseAll((ev) => ev.source === 'keyboard');
    },

    /** Stop a running learn. @returns {boolean} whether one was running */
    cancelLearn() {
      const was = learning !== null || mgr.learning;
      learning?.ac.abort(new DOMException('Learn cancelled', 'AbortError'));
      mgr.cancelLearn();
      return was;
    },

    /** Remove every pedal and key from `cue` (on-screen buttons stay). @param {Cue} cue */
    clear(cue) {
      return mgr.clear(cue);
    },

    /** Give the page-turner keys their cues: right, down and PageDown Next, left, up and PageUp Again. The rest stays. */
    pagePreset() {
      mgr.bind(PAGE_TURNER_BINDINGS);
    },

    /** Set the hold time in ms (200–1000). @param {number} ms */
    setHoldMs(ms) {
      return mgr.setHoldMs(ms);
    },

    /** Display name of a cue. @param {Cue} cue */
    label(cue) { return CUE_LABELS[cue] ?? cue; },

    /** The MIDIAccess in use, if any. */
    get midiAccess() { return midiAccess; },
  };
  return svc;
}
