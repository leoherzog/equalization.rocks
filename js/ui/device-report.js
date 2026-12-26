// The report that Settings copies (ARCHITECTURE.md §15.12): what helps to understand a fault on a device that nobody
// here has. It holds no song names and is never sent anywhere. No DOM access at import time.

import { DEVICE_KEY, getDevice } from '../../shared/device.js';
import { note, readLog } from '../../shared/flight-log.js';

const MAX_DETAIL_CHARS = 600;

/** The user's choice under "This device". @returns {string} 'auto', 'phone', 'tablet' or 'desktop' */
export function deviceChoice() {
  try {
    return localStorage.getItem(DEVICE_KEY) ?? 'auto';
  } catch {
    return 'auto'; // site data is blocked
  }
}

/**
 * Keep an error in the log of this device, so that the report has it after a reload too.
 * @param {{ message: string, detail: string }} error
 */
export function noteError({ message, detail }) {
  // Titles and file names stand in “…” in every message of the app, and in the stack that repeats it.
  const [text, more] = [message, detail].map((s) => s.replace(/“.*”/g, '“…”'));
  note('error', { message: text, detail: more.slice(0, MAX_DETAIL_CHARS) || undefined });
}

/** The report, one fact per line; the last errors are lines of the log. @returns {string} */
export function reportText() {
  const { limits, ...device } = getDevice();
  return [
    `Equalization Rocks! ${new Date().toISOString()}`,
    `Browser: ${navigator.userAgent}`,
    `Device: ${JSON.stringify({ ...device, choice: deviceChoice(), memory: /** @type {any} */ (navigator).deviceMemory })}`,
    `Limits: ${JSON.stringify(limits)}`,
    `Window: ${innerWidth}x${innerHeight} of ${screen.width}x${screen.height} at ${devicePixelRatio}`,
    `Isolated: ${crossOriginIsolated}. On the Home Screen: ${matchMedia('(display-mode: standalone)').matches}.`,
    'Log:',
    readLog(),
  ].join('\n');
}
