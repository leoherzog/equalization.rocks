// What kind of device this page runs on and how much work it can take (ARCHITECTURE.md §15.1).
// The one place with platform checks: no API tells the memory limit of a tab, or whether the system stops a hidden
// page. After reports from real devices only LIMITS changes. Workers have neither `screen` nor `CSS`: they get their
// limits in their messages and take only the defaults, LIMITS.desktop, from here. Pure at import time.

/** @typedef {'desktop'|'mid'|'low'|'mini'} Tier */
/**
 * @typedef {{ light: boolean, threads: number|null, maxPages: number|null, firstRung: 'cpu6'|'cpu4'|null,
 *             whilePlaying: 'setting'|'pause'|'end'|'release', hiddenPauseMs: number|null, askDownload: boolean,
 *             splitMinutes: number, decodeMinutes: number, beatFrames: number,
 *             linkseg: { whole: number, window: number, hop: number },
 *             suspendAfterMs: number|null, awakeAfterStopMs: number }} Limits
 */
/**
 * @typedef {{ tier: Tier, ios: boolean, android: boolean, handheld: boolean, webkit: boolean, phone: boolean,
 *             cores: number, beforeSafari273: boolean, limits: Limits }} Device
 *  handheld = ios or android, whatever the tier; webkit, for what only Safari does: it deletes the data of a site, may read
 *  only part of an MP4 file, and only estimates the free space
 */

/** An import on a hidden page: iOS stops hidden pages at once, Android freezes them after about a minute. @type {Record<string, number>} */
const HIDDEN_PAUSE = Object.freeze({ ios: 0, android: 45000 });

/**
 * One row per tier. `readDevice()` turns a row into `device.limits`: `threads` never exceeds the cores,
 * `hiddenPauseMs` becomes the number of the platform, and `whilePlaying` 'end' becomes 'release' on iOS before 27.3.
 * - `light`: the rewritten model, the plain runtime and one worker for everything
 * - `maxPages`: hard maximum of the WebAssembly heap in pages of 64 KiB, null = that of the runtime; `threads` null = one
 *   per core, at most 4
 * - `firstRung`: the first way to separate; 'low' starts bass, drums and vocals at 'cpu4' (`startRung()`)
 * - `whilePlaying`: what an import does while a song or a mix plays, always after saving its segment. 'setting': the
 *   user's setting; 'pause': the worker waits; 'release': it also drops its model; 'end': then it ends as well
 * - `splitMinutes`: longest song that the Mixer splits; `decodeMinutes`: longest track that it lets the browser decode, which
 *   holds the whole track as floats, twice for a moment. WAV and AIFF mostly need no decoder.
 * - `beatFrames`: window of the beat model; `linkseg`: songs up to `whole` beats in one run, longer ones in windows
 *   (on desktop only when the whole run throws)
 * - `suspendAfterMs`: audio context after a pause; `awakeAfterStopMs`: screen after a stop
 */
export const LIMITS = Object.freeze({
  desktop: Object.freeze({
    light: false, threads: null, maxPages: null, firstRung: null,
    whilePlaying: 'setting', hiddenPauseMs: null, askDownload: false, splitMinutes: 15, decodeMinutes: Infinity,
    beatFrames: 1500, linkseg: Object.freeze({ whole: Infinity, window: 384, hop: 192 }),
    suspendAfterMs: null, awakeAfterStopMs: 0,
  }),
  mid: Object.freeze({
    light: true, threads: 4, maxPages: 16384, firstRung: 'cpu6',
    whilePlaying: 'pause', hiddenPauseMs: HIDDEN_PAUSE, askDownload: true, splitMinutes: 10, decodeMinutes: 15,
    beatFrames: 750, linkseg: Object.freeze({ whole: 580, window: 384, hop: 192 }),
    suspendAfterMs: 45000, awakeAfterStopMs: 300000,
  }),
  low: Object.freeze({
    light: true, threads: 2, maxPages: 16384, firstRung: 'cpu6',
    whilePlaying: 'end', hiddenPauseMs: HIDDEN_PAUSE, askDownload: true, splitMinutes: 6, decodeMinutes: 10,
    beatFrames: 750, linkseg: Object.freeze({ whole: 256, window: 256, hop: 128 }),
    suspendAfterMs: 45000, awakeAfterStopMs: 300000,
  }),
  mini: Object.freeze({
    light: true, threads: 2, maxPages: 16384, firstRung: null,
    whilePlaying: 'end', hiddenPauseMs: HIDDEN_PAUSE, askDownload: true, splitMinutes: 0, decodeMinutes: 10,
    beatFrames: 750, linkseg: Object.freeze({ whole: 256, window: 256, hop: 128 }),
    suspendAfterMs: 45000, awakeAfterStopMs: 300000,
  }),
});

/** localStorage key of the choice under Settings, "This device": 'phone', 'tablet' or 'desktop'; absent = automatic. */
export const DEVICE_KEY = 'equalization.device';

/** @type {Map<string|null, Tier>} */
const OVERRIDES = new Map([['phone', 'low'], ['tablet', 'mid'], ['desktop', 'desktop']]);

/** A WebAssembly module with one 64-bit memory. */
const MEMORY64 = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 5, 3, 1, 4, 1]);

/**
 * The tier that fits the platform. iOS tells no memory size, but only the larger iPads report 8 cores or more.
 * @param {{ ios: boolean, android: boolean, phone: boolean, cores: number, memory: number|undefined }} d
 * @returns {Tier}
 */
function tierOf({ ios, android, phone, cores, memory = 4 }) {
  if (ios) return !phone && cores >= 8 ? 'mid' : 'low';
  if (android) return memory >= 8 ? 'mid' : memory >= 4 ? 'low' : 'mini';
  return 'desktop';
}

/**
 * Read the device from the globals in `env`. Every other touch computer (Windows, ChromeOS) is 'desktop'.
 * @param {any} [env]
 * @param {Tier} [chosen] the user's choice, instead of the tier that fits the platform
 * @returns {Device}
 */
export function readDevice(env = globalThis, chosen = undefined) {
  const nav = env.navigator ?? {};
  const ua = String(nav.userAgent ?? '');
  // This property is compiled for iPhone and iPad only; the user agent of an iPad says Macintosh.
  const ios = env.CSS?.supports?.('-webkit-touch-callout', 'none') === true;
  // Chrome on large Android tablets says "X11; Linux x86_64", as on a Linux computer. `connection.type` exists on
  // Android and ChromeOS, elsewhere only with the flag "Experimental Web Platform features".
  const android = !ios && (/Android/.test(ua) || nav.userAgentData?.platform === 'Android'
    || (/Linux/.test(ua) && nav.maxTouchPoints > 0 && 'type' in (nav.connection ?? {})));
  const phone = Math.min(env.screen?.width, env.screen?.height) < 600;
  const cores = nav.hardwareConcurrency || 4;
  // Before Safari 27.3 a worker that ends while it is blocked keeps its memory. Nothing tests that directly; 64-bit
  // WebAssembly memory came in the same release (inference from its notes), so its absence means an older one.
  const beforeSafari273 = ios && !env.WebAssembly?.validate?.(MEMORY64);
  const tier = chosen ?? tierOf({ ios, android, phone, cores, memory: nav.deviceMemory });
  const row = LIMITS[tier];
  const platform = ios ? 'ios' : android ? 'android' : 'other';
  const limits = {
    ...row,
    threads: row.threads && Math.min(row.threads, cores),
    hiddenPauseMs: row.hiddenPauseMs?.[platform] ?? null,
    whilePlaying: row.whilePlaying === 'end' && beforeSafari273 ? 'release' : row.whilePlaying,
  };
  return /** @type {Device} */ (Object.freeze({
    tier, ios, android, handheld: ios || android, webkit: typeof env.GestureEvent === 'function', phone, cores, beforeSafari273,
    limits: Object.freeze(limits),
  }));
}

/** @type {Device|null} */
let device = null;

/** The device of this page, with the user's choice; read once. @returns {Device} */
export function getDevice() {
  if (!device) {
    let choice = null;
    try {
      choice = globalThis.localStorage?.getItem(DEVICE_KEY);
    } catch { /* site data is blocked */ }
    device = readDevice(globalThis, OVERRIDES.get(choice));
  }
  return device;
}

/** Tests only: what `getDevice()` answers from now on; null reads the browser again. @param {Device|null} value */
export function setDevice(value) {
  device = value;
}

/**
 * Store the user's choice. It counts after a reload.
 * @param {'auto'|'phone'|'tablet'|'desktop'} v
 */
export function setDeviceOverride(v) {
  if (v !== 'auto' && !OVERRIDES.has(v)) throw new TypeError(`unknown device: ${String(v)}`);
  try {
    if (v === 'auto') globalThis.localStorage?.removeItem(DEVICE_KEY);
    else globalThis.localStorage?.setItem(DEVICE_KEY, v);
  } catch { /* site data is blocked: the device stays automatic */ }
}

const coarseQuery = () => globalThis.matchMedia?.('(pointer: coarse)');

/** Is a finger the main pointer now? For layout and input only, never for memory. */
export function isCoarse() {
  return coarseQuery()?.matches === true;
}

/**
 * Call `fn(coarse)` when the main pointer changes, as when a trackpad joins an iPad.
 * @param {(coarse: boolean) => void} fn
 * @returns {() => void} off
 */
export function onCoarseChange(fn) {
  const query = coarseQuery();
  const handler = (/** @type {MediaQueryListEvent} */ e) => fn(e.matches);
  query?.addEventListener('change', handler);
  return () => query?.removeEventListener('change', handler);
}
