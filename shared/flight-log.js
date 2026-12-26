// The last events in the life of this site on this device, for a report that the user can copy (ARCHITECTURE.md
// §15.12). It stays in localStorage and is never sent anywhere. No song names. Pure at import time.

const LOG_KEY = 'equalization.log';
const MAX_LINES = 200;

/**
 * Add one line: the time, the event and its data as JSON.
 * @param {string} event
 * @param {unknown} [data]
 */
export function note(event, data) {
  const line = [new Date().toISOString(), event, JSON.stringify(data)].filter(Boolean).join(' ');
  try {
    const lines = readLog().split('\n').filter(Boolean);
    globalThis.localStorage?.setItem(LOG_KEY, [...lines, line].slice(-MAX_LINES).join('\n'));
  } catch { /* storage is full or blocked: the log is only a help */ }
}

/** @returns {string} one event per line, the newest last */
export function readLog() {
  try {
    return globalThis.localStorage?.getItem(LOG_KEY) ?? '';
  } catch {
    return '';
  }
}
