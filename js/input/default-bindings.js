// Default footswitch bindings and the words used to show cues, controls and bindings
// (ARCHITECTURE.md §2.12, §9.3, §11.4; [IN §6, §7]).
//
// Keyboard defaults match common page-turner pedals: PageUp → again, PageDown → next, End → out,
// V → vamp (hold), T → tap tempo. A touch device adds the arrows, which most page turners type: right and down
// → next, left and up → again. The on-screen cue buttons are pre-bound (`screen`, control
// `cue:<name>` → that cue, always a tap). The keyboard defaults are applied only when no saved bindings
// exist; the screen bindings are always present (FootswitchManager keeps them as fixed bindings).
//
// Pure module: no browser globals.

import { CUES } from '../contracts/events.js';

/** @typedef {import('../contracts/types.js').Binding} Binding */
/** @typedef {import('../contracts/types.js').Cue} Cue */
/** @typedef {import('../contracts/types.js').RawSwitchEvent} RawSwitchEvent */

/**
 * Stable binding id for a (source, deviceKey, control) triple.
 * @param {string} source @param {string} deviceKey @param {string} control
 */
export const bindingId = (source, deviceKey, control) => `${source}:${deviceKey}:${control}`;

/**
 * @param {string} code KeyboardEvent.code (or key)
 * @param {Cue|null} tap
 * @param {Cue|null} [hold]
 * @returns {Binding}
 */
function keyBinding(code, tap, hold = null) {
  const control = `key:${code}`;
  return { id: bindingId('keyboard', 'keyboard', control), source: 'keyboard', deviceKey: 'keyboard', control, tap, hold };
}

/** Keyboard defaults (§11.4). */
export const KEYBOARD_DEFAULTS = Object.freeze([
  keyBinding('PageUp', 'again'),
  keyBinding('PageDown', 'next'),
  keyBinding('End', 'out'),
  keyBinding('KeyV', null, 'vamp'),
  keyBinding('KeyT', 'tap-tempo'),
].map((b) => Object.freeze(b)));

/** On-screen cue buttons (`button[data-cue=<cue>]`): one tap binding per cue. */
export const SCREEN_BINDINGS = Object.freeze(CUES.map((cue) => Object.freeze({
  id: bindingId('screen', 'screen', `cue:${cue}`), source: 'screen', deviceKey: 'screen', control: `cue:${cue}`, tap: cue, hold: null,
})));

/** What the app uses when nothing is saved yet: the keyboard defaults plus the screen bindings. */
export const DEFAULT_BINDINGS = Object.freeze([...KEYBOARD_DEFAULTS, ...SCREEN_BINDINGS]);

/** The arrow modes of page turners. Not a default beside a mouse, where the arrows move the focused slider. */
const ARROW_BINDINGS = [
  keyBinding('ArrowLeft', 'again'),
  keyBinding('ArrowUp', 'again'),
  keyBinding('ArrowRight', 'next'),
  keyBinding('ArrowDown', 'next'),
];

/** Every key of the "Page turner" button: the arrows, PageUp and PageDown. */
export const PAGE_TURNER_BINDINGS = Object.freeze([...KEYBOARD_DEFAULTS.slice(0, 2), ...ARROW_BINDINGS]);

/** The bindings to start with. @param {{ touch: boolean }} o `touch`: a finger is the main pointer */
export const defaultBindings = ({ touch }) => (touch ? [...KEYBOARD_DEFAULTS, ...ARROW_BINDINGS, ...SCREEN_BINDINGS] : DEFAULT_BINDINGS);

/** Display names of the cues (mapping table, announcements). */
export const CUE_LABELS = Object.freeze({
  again: 'Again',
  next: 'Next',
  previous: 'Previous',
  vamp: 'Vamp',
  out: 'Out',
  'start-stop': 'Play / pause',
  'tap-tempo': 'Tap tempo',
  'count-in': 'Count-in',
});

/** Source display names (devices table "Connection"). */
export const SOURCE_LABELS = Object.freeze({
  keyboard: 'Keys',
  screen: 'On screen',
  midi: 'MIDI',
  'ble-midi': 'Bluetooth MIDI',
  hid: 'HID',
  usb: 'USB',
});

/**
 * The pedal actions offered for a cue in the mapping table: `tap` binds the cue to a press, `hold` to a
 * hold. Vamp held loops while held, vamp tapped toggles (§9.1); any other cue bound as `hold` fires
 * after the hold time (a "long press"), which lets one pedal carry a tap cue and a long-press cue.
 * @param {Cue} cue
 * @returns {{ value: 'tap'|'hold', label: string }[]}
 */
export function actionOptions(cue) {
  return cue === 'vamp'
    ? [{ value: 'hold', label: 'Hold to loop' }, { value: 'tap', label: 'Press on, press off' }]
    : [{ value: 'tap', label: 'Press' }, { value: 'hold', label: 'Long press' }];
}

/** The learn mode a cue starts with (vamp: hold, everything else: tap). @param {Cue} cue */
export const defaultMode = (cue) => (cue === 'vamp' ? 'hold' : 'tap');

const ARROWS = Object.freeze({ ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→' });

/**
 * A readable key name for a KeyboardEvent.code: KeyN → "N", Digit1 → "1", Numpad5 → "Num 5",
 * ArrowLeft → "←", anything else unchanged ("PageDown", "Space", "F5").
 * @param {string} code
 * @returns {string}
 */
export function keyLabel(code) {
  const s = String(code ?? '');
  let m = /^Key([A-Z])$/.exec(s);
  if (m) return m[1];
  m = /^Digit([0-9])$/.exec(s);
  if (m) return m[1];
  m = /^Numpad(.+)$/.exec(s);
  if (m) return `Num ${m[1]}`;
  return ARROWS[/** @type {keyof typeof ARROWS} */ (s)] ?? s;
}

/**
 * Parse a control id into its parts.
 * - keyboard `key:<code>`; screen `cue:<cue>`;
 * - MIDI `note:<ch>:<n>`, `cc:<ch>:<n>`, `pc:<ch>:<n>` (channel 1-based);
 * - HID/USB `r<report>:b<byte>:m<mask>:v<value>`.
 * @param {string} control
 * @returns {{ kind: 'key'|'cue'|'note'|'cc'|'pc'|'raw'|'other', a?: string|number, ch?: number, n?: number,
 *             reportId?: number, byte?: number, mask?: number, value?: number }}
 */
export function parseControl(control) {
  const s = String(control ?? '');
  if (s.startsWith('key:')) return { kind: 'key', a: s.slice(4) };
  if (s.startsWith('cue:')) return { kind: 'cue', a: s.slice(4) };
  let m = /^(note|cc|pc):(\d+):(\d+)$/.exec(s);
  if (m) return { kind: /** @type {'note'|'cc'|'pc'} */ (m[1]), ch: Number(m[2]), n: Number(m[3]) };
  m = /^r(\d+):b(\d+):m(\d+):v(\d+)$/.exec(s);
  if (m) return { kind: 'raw', reportId: Number(m[1]), byte: Number(m[2]), mask: Number(m[3]), value: Number(m[4]) };
  return { kind: 'other', a: s };
}

const hex2 = (/** @type {number} */ n) => `0x${n.toString(16).toUpperCase().padStart(2, '0')}`;

/**
 * How a control is shown in the mapping table, without the device name.
 * Keyboard controls come back as `{kbd: 'N'}` (shown in `<kbd>`), others as `{samp: 'CC 80 ≥ 64 · ch 1'}`.
 * @param {string} source
 * @param {string} control
 * @param {{ trigger?: boolean }} [opts]
 * @returns {{ kbd?: string, samp?: string }}
 */
export function describeControl(source, control, { trigger = false } = {}) {
  const p = parseControl(control);
  switch (p.kind) {
    case 'key': return { kbd: keyLabel(String(p.a)) };
    case 'cue': return { samp: `${CUE_LABELS[/** @type {Cue} */ (p.a)] ?? p.a} button` };
    case 'note': return { samp: `Note ${p.n} · ch ${p.ch}` };
    case 'cc': return { samp: trigger ? `CC ${p.n} (latching) · ch ${p.ch}` : `CC ${p.n} ≥ 64 · ch ${p.ch}` };
    case 'pc': return { samp: `PC ${p.n} · ch ${p.ch}` };
    case 'raw': {
      const what = p.mask === 0xFF ? `byte ${p.byte} = ${hex2(Number(p.value))}` : `byte ${p.byte} bit ${hex2(Number(p.mask))}`;
      return { samp: `${source === 'usb' ? `endpoint ${p.reportId}` : `report ${p.reportId}`}, ${what}` };
    }
    default: return { samp: String(control) };
  }
}

/**
 * One line for the raw monitor and the devices table's "Last input".
 * @param {RawSwitchEvent} ev
 * @returns {string}
 */
export function describeEvent(ev) {
  const p = parseControl(ev.control);
  const state = ev.pressed ? 'down' : 'up';
  switch (p.kind) {
    case 'key': return `${keyLabel(String(p.a))} ${state}`;
    case 'cue': return `${CUE_LABELS[/** @type {Cue} */ (p.a)] ?? p.a} button ${state}`;
    case 'note': return `Note ${p.n} ${ev.pressed ? 'on' : 'off'} · ch ${p.ch}`;
    case 'cc': return `CC ${p.n} = ${ev.value} · ch ${p.ch}`;
    case 'pc': return `PC ${p.n} · ch ${p.ch}`;
    case 'raw': return `${describeControl(ev.source, ev.control).samp} ${state}`;
    default: return `${ev.control} ${state}`;
  }
}

/**
 * The live line of "Set up a pedal".
 * @param {{ input?: RawSwitchEvent|null, cue?: Cue|null, late?: boolean, webkit?: boolean }} s `input`: the last press
 *   and the `cue` on it; `late`: none came for a while; `webkit`: Safari, or another browser on iPhone and iPad
 * @returns {string}
 */
export function setupLine({ input = null, cue = null, late = false, webkit = false }) {
  if (input) {
    const p = parseControl(input.control);
    const what = p.kind === 'key' ? p.a : describeControl(input.source, input.control).samp;
    // Without a cue the key keeps its own work (js/ui/shortcuts.js).
    if (!cue && p.kind === 'key' && p.a === 'Space') return 'Last input: Space, Play / pause. Choose Learn beside a cue to change it.';
    return `Last input: ${what}, ${cue ? CUE_LABELS[cue] : 'no cue. Choose Learn beside a cue under Pedal mapping, then press it again.'}`;
  }
  if (!late) return 'Last input: none yet';
  return `Nothing arrived. Press the pedal's mode switch and try again.${webkit
    ? ' Since iOS 18.4 a pedal that also sends MIDI may send no keys: turn its MIDI off, or choose its keyboard-only mode.' : ''}`;
}

/**
 * The full description of a binding for the "Bound to" cell: the control, a "long press" note when a
 * non-vamp cue sits in the hold slot, and the device name for pedals.
 * @param {Binding & { deviceName?: string }} b
 * @param {Cue} cue the cue whose row shows it
 * @returns {{ kbd?: string, samp?: string, note: string }}
 */
export function describeBinding(b, cue) {
  const d = describeControl(b.source, b.control, { trigger: Boolean(b.trigger) });
  const parts = [];
  if (b.hold === cue && cue !== 'vamp') parts.push('long press');
  if (b.source !== 'keyboard' && b.source !== 'screen') {
    parts.push(b.deviceKey === '*' ? 'any device' : (b.deviceName || b.deviceKey));
  }
  return { ...d, note: parts.join(' · ') };
}
