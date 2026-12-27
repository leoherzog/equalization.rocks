// How long a file is, as the browser estimates it, and as text. Pure at import time.

/** How long the browser may take to estimate the length of a file. */
const METADATA_TIMEOUT_MS = 5000;

/** Seconds as in "12:40". @param {number} s */
export const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

/** An <audio> element's estimate of a file's length, or null when it cannot read the format or does not say in time. @param {Blob} file */
export function mediaSeconds(file) {
  if (typeof Audio === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    const audio = new Audio();
    const url = URL.createObjectURL(file);
    const finish = (/** @type {number|null} */ seconds) => {
      clearTimeout(timer);
      audio.onloadedmetadata = audio.onerror = null;
      audio.removeAttribute('src'); // releases the element's decoder
      audio.load();
      URL.revokeObjectURL(url);
      resolve(seconds);
    };
    const timer = setTimeout(() => finish(null), METADATA_TIMEOUT_MS);
    audio.onloadedmetadata = () => finish(Number.isFinite(audio.duration) ? audio.duration : null);
    audio.onerror = () => finish(null);
    audio.preload = 'metadata';
    audio.src = url;
  });
}
