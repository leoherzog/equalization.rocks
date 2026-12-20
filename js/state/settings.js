// Persisted user settings (ARCHITECTURE.md §2.4, §4.6).
// Pure at import time: storage, the event bus and the document root are injected (or looked up lazily),
// so Node tests can create settings with a Map-backed storage.

import { DEFAULT_SETTINGS, LS } from '../contracts/constants.js';
import { EV, emit } from '../contracts/events.js';
import { normalizeInstrument } from '../contracts/instruments.js';

/**
 * @typedef {import('../contracts/types.js').SettingsValues} SettingsValues
 * @typedef {import('../contracts/types.js').Settings} Settings
 * @typedef {{ getItem(key: string): string|null, setItem(key: string, value: string): void }} StorageLike
 */

const ONE_OF = {
  modelPolicy: ['auto', 'htdemucs6s', 'scnet4'],
  colorScheme: ['', 'dark', 'light'],
  countInBars: [1, 2],
  vampBars: [1, 2, 4],
  nextQuantize: ['bar', 'phrase'],
};

/**
 * Normalise a value for `key`. Returns `undefined` when the value is not acceptable.
 * Numbers given as numeric strings (form values) are accepted for number settings.
 * @param {string} key
 * @param {unknown} value
 * @returns {any}
 */
export function normalizeSetting(key, value) {
  if (!Object.hasOwn(DEFAULT_SETTINGS, key)) return undefined;
  const def = /** @type {any} */ (DEFAULT_SETTINGS)[key];
  if (key === 'instrument') return normalizeInstrument(value);
  if (key === 'renderSize') {
    if (value === 'default') return 'default';
    const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
    return n === 64 ? 64 : undefined;
  }
  let v = value;
  if (typeof def === 'number' && typeof v === 'string' && v.trim() !== '') v = Number(v);
  if (typeof v !== typeof def) return undefined;
  if (typeof v === 'number' && !Number.isFinite(v)) return undefined;
  if (Object.hasOwn(ONE_OF, key) && !ONE_OF[key].includes(v)) return undefined;
  if (key === 'clickVolume' && (v < 0 || v > 1)) return undefined;
  if (key === 'followKnob' && (v < 0 || v > 1)) return undefined;
  if (key === 'defaultXfadeMs' && (v < 10 || v > 200)) return undefined;
  if (key === 'feelOffsetMs' && (v < -50 || v > 50)) return undefined;
  return v;
}

/**
 * Merge stored settings over the defaults. Unknown keys and invalid values are dropped.
 * @param {unknown} stored parsed JSON (or anything)
 * @returns {SettingsValues}
 */
export function mergeSettings(stored) {
  const out = /** @type {any} */ ({ ...DEFAULT_SETTINGS });
  if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
    for (const [key, value] of Object.entries(stored)) {
      const v = normalizeSetting(key, value);
      if (v !== undefined) out[key] = v;
    }
  }
  return out;
}

/** @param {StorageLike|null|undefined} storage */
function readStored(storage) {
  if (!storage) return null;
  try {
    const raw = storage.getItem(LS.settings);
    return raw ? JSON.parse(raw) : null;
  } catch (err) {
    console.warn('settings: stored value unreadable, using defaults', err);
    return null;
  }
}

/**
 * Apply a colour scheme to the document root (`data-theme`), as the inline head script does at load.
 * @param {Element|null|undefined} root
 * @param {string} scheme '' | 'dark' | 'light'
 */
export function applyColorScheme(root, scheme) {
  if (!root) return;
  if (scheme === 'dark' || scheme === 'light') root.setAttribute('data-theme', scheme);
  else root.removeAttribute('data-theme');
}

/**
 * Create the settings service.
 * @param {{ storage?: StorageLike|null, bus?: EventTarget|null, root?: Element|null }} [opts]
 *   storage defaults to `globalThis.localStorage`, root to `document.documentElement` (both when present).
 * @returns {Settings}
 */
export function createSettings({
  storage = globalThis.localStorage ?? null,
  bus = null,
  root = globalThis.document?.documentElement ?? null,
} = {}) {
  /** @type {any} */
  let values = mergeSettings(readStored(storage));
  /** @type {Map<string, Set<(value: any) => void>>} */
  const subs = new Map();

  function persist() {
    if (!storage) return;
    try {
      storage.setItem(LS.settings, JSON.stringify(values));
      storage.setItem(LS.colorScheme, values.colorScheme);
    } catch (err) {
      console.warn('settings: could not save to localStorage', err);
    }
  }

  // Keep the head script's key and the document in step with the stored settings.
  if (storage) {
    try {
      if ((storage.getItem(LS.colorScheme) ?? '') !== values.colorScheme) storage.setItem(LS.colorScheme, values.colorScheme);
    } catch { /* storage unavailable: the in-memory value still applies */ }
  }
  applyColorScheme(root, values.colorScheme);

  return {
    /** @param {keyof SettingsValues} key */
    get(key) {
      if (!Object.hasOwn(values, key)) throw new TypeError(`unknown setting: ${String(key)}`);
      return values[key];
    },
    /** @param {keyof SettingsValues} key @param {any} value */
    set(key, value) {
      if (!Object.hasOwn(DEFAULT_SETTINGS, key)) throw new TypeError(`unknown setting: ${String(key)}`);
      const v = normalizeSetting(key, value);
      if (v === undefined) throw new TypeError(`invalid value for setting ${String(key)}: ${JSON.stringify(value)}`);
      if (Object.is(values[key], v)) return;
      values = { ...values, [key]: v };
      persist();
      if (key === 'colorScheme') applyColorScheme(root, v);
      for (const fn of [...(subs.get(key) ?? [])]) {
        try {
          fn(v);
        } catch (err) {
          if (typeof globalThis.reportError === 'function') globalThis.reportError(err);
          else console.error(err);
        }
      }
      if (bus) emit(bus, EV.SETTINGS_CHANGED, { key, value: v });
    },
    snapshot() {
      return { ...values };
    },
    /** @param {keyof SettingsValues} key @param {(value: any) => void} fn */
    subscribe(key, fn) {
      if (!Object.hasOwn(DEFAULT_SETTINGS, key)) throw new TypeError(`unknown setting: ${String(key)}`);
      let set = subs.get(key);
      if (!set) subs.set(key, (set = new Set()));
      set.add(fn);
      return () => set.delete(fn);
    },
  };
}
