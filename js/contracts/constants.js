// Shared constants for every thread (ARCHITECTURE.md §2.2, §4.6).
// Pure module: no window, document, navigator or Web Audio at import time.

/** Every audio buffer in the app, the separator output and the AudioContext run at this rate (§0.2). */
export const SAMPLE_RATE = 44100;
/** OPFS root directory below `navigator.storage.getDirectory()` (§4.2). */
export const STORAGE_ROOT = 'session/v1';
/** `SongManifest.schema` (§4.5). */
export const MANIFEST_SCHEMA = 1;
/** `Analysis.version` and the `analysis/a<N>` directory (§4.2). */
export const ANALYSIS_VERSION = 1;
/**
 * `Analysis.revision` (§4.7, integration round 4): the analysis code's results changed without a format change.
 * Stage A and `an/regrid` write it. An analysis by the app's own models with an older revision (or none, = 1:
 * everything before fix round 4) is re-run on open with `an/regrid` from the cached Beat This! logits (grid,
 * sub-frame beats, LinkSeg sections, then stage B and the follower reference; never separation), so songs
 * imported before a revision get its beats and sections. 2: fix round 4 (T1 refined beats, T2 step 3b).
 */
export const ANALYSIS_REVISION = 2;
/**
 * Follower reference feature version (§4.4); any change to the gate, low-res recipe or features bumps it.
 * 2 (fix round 4): every reference carries the onset-scale floor (integration round 3); version-1 files may
 * lack it, so songs whose reference is version 1 get it rebuilt on open (the repair path, §4.7).
 */
export const FEATURE_VERSION = 2;
/** int16 file value × PCM_SCALE = float sample: a fixed 6 dB of headroom in `.s16` files (§4.3). */
export const PCM_SCALE = 2 / 32767;
/** Songs longer than this are rejected at decode (§2.9). */
export const MAX_SONG_SECONDS = 600;

/**
 * localStorage keys (§4.6). The colour scheme belongs to the host page.
 * - `settings`: Settings values merged over DEFAULT_SETTINGS (F4)
 * - `footswitch`: `{version: 1, holdMs, bindings}` (N1)
 * - `footswitchLastBle`: last BLE device name (N1)
 * - `latency`: `Record<calibrationKey, Calibration>` (B1)
 * - `modelSource`: 'local' to fetch models from `/_models/` (dev and tests)
 * - `input`: `{deviceId, label, channel}`, the persisted Follow input selection (R1)
 */
export const LS = Object.freeze({
  settings: 'session.settings.v1',
  footswitch: 'session.footswitch.v1',
  footswitchLastBle: 'session.footswitch.lastBle',
  latency: 'session.latency.v1',
  modelSource: 'session.dev.modelSource',
  input: 'session.input.v1',
});

/**
 * Engine and input timing (§2.2, §7.4, §9.3).
 * - `tickMs`: planner tick period
 * - `horizonS`: planner commit horizon H
 * - `commitMarginS`: L_sched = latencyS + commitMarginS
 * - `clipGuardS`: minimum clip pre/post roll P
 * - `defaultXfadeMs`: default jump crossfade X
 * - `holdMs`, `debounceMs`: footswitch hold threshold and debounce
 */
export const TIMING = Object.freeze({
  tickMs: 25,
  horizonS: 0.6,
  commitMarginS: 0.05,
  clipGuardS: 0.35,
  defaultXfadeMs: 30,
  holdMs: 450,
  debounceMs: 25,
});

/**
 * Default user settings (§4.6). `countIn`/`countInBars` are the global defaults; a song's
 * transport controls write a per-song override into `manifest.user.countIn` (§7.6). `instrument` is one of
 * INSTRUMENTS (js/contracts/instruments.js): 'guitar', 'bass', 'keys', 'vocals' or 'drums'.
 * @type {Readonly<import('./types.js').SettingsValues>}
 */
export const DEFAULT_SETTINGS = Object.freeze({
  modelPolicy: 'auto',
  instrument: 'guitar',
  sinkId: '',
  clickVolume: 0.6,
  renderSize: 'default',
  countIn: true,
  countInBars: 1,
  followKnob: 0.6,
  feelOffsetMs: 0,
  headphones: false,
  vampBars: 2,
  nextQuantize: 'bar',
  defaultXfadeMs: 30,
  improvise: false,
  intensityFollow: false,
  pauseSeparationWhilePlaying: true,
  letterShortcuts: true,
  debugOverlay: false,
});

/**
 * A setting's value, or its default when `settings` does not hold it.
 * @param {any} settings a Settings service (`get(key)`), a plain values object, or undefined
 * @param {string} key
 */
export function settingOf(settings, key) {
  if (settings && typeof settings.get === 'function') {
    const v = settings.get(key);
    if (v !== undefined) return v;
  } else if (settings && typeof settings === 'object' && key in settings) return settings[key];
  return /** @type {any} */ (DEFAULT_SETTINGS)[key];
}

/** ONNX Runtime Web folder, repo-root relative (resolve with `appUrl`). */
export const ORT_DIR = 'vendor/onnxruntime-web/1.31.1/';
/** Patched Signalsmith Stretch module, repo-root relative. */
export const STRETCH_URL = 'vendor/signalsmith-stretch/1.3.2/SignalsmithStretch.mjs';

// This file lives at <root>/js/contracts/constants.js, so the site root is two levels up.
const APP_ROOT = new URL('../../', import.meta.url);

/**
 * Resolve a repo-root-relative path (for example `ORT_DIR` or `'workers/io-worker.js'`) against
 * the site root, independent of the caller's own depth. In Node this yields a `file:` URL.
 * @param {string} path
 * @returns {string} absolute URL
 */
export function appUrl(path) {
  return new URL(path, APP_ROOT).href;
}

/**
 * Are test hooks allowed here (`navigator.webdriver === true` on localhost, §12)?
 * @returns {boolean}
 */
export function testHooksEnabled() {
  return globalThis.navigator?.webdriver === true && ['localhost', '127.0.0.1', '[::1]'].includes(globalThis.location?.hostname);
}
