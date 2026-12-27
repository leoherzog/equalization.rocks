// The `accept` lists of the file pickers (ARCHITECTURE.md §15.5). Pure at import time.

import { getDevice } from './device.js';

export const AUDIO_EXTENSIONS = ['mp3', 'm4a', 'aac', 'wav', 'flac', 'ogg', 'oga', 'opus', 'aif', 'aiff', 'qta'];

/**
 * The `accept` value of a picker for audio files.
 * @param {{ extra?: string[] }} [o] further extensions, such as '.zip'
 */
export function audioAccept({ extra = [] } = {}) {
  const extensions = [...AUDIO_EXTENSIONS.map((x) => `.${x}`), ...extra].join(',');
  // On iOS `audio/*` makes the Files app offer videos only.
  return getDevice().ios ? extensions : `audio/*,${extensions}`;
}

/**
 * Sort files by an `accept` value, as the browser and `wa-file-input` read it. The component drops a file that does
 * not match without a word, so callers use this to say "This is not an audio file."
 * @param {Iterable<File>} files
 * @param {string} accept
 * @returns {{ ok: File[], dropped: File[] }}
 */
export function splitAccepted(files, accept) {
  const rules = accept.toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
  const matches = (/** @type {File} */ { name, type }) => rules.some((rule) => (
    rule.startsWith('.') ? name.toLowerCase().endsWith(rule)
      : rule.endsWith('/*') ? type.toLowerCase().startsWith(rule.slice(0, -1))
        : type.toLowerCase() === rule));
  /** @type {{ ok: File[], dropped: File[] }} */
  const out = { ok: [], dropped: [] };
  for (const file of files) (!rules.length || matches(file) ? out.ok : out.dropped).push(file);
  return out;
}
