// The mix of a song, read from `mix.s16` part by part (ARCHITECTURE.md §5.3), so that a phone never holds a whole song as
// float. The file is open only while it is read: on iOS every handle is exclusive, and the song may be opened in between.
// Pure module: the OPFS is touched only inside the functions (worker-only).

import { withSync } from '../storage/opfs.js';
import { readS16Into } from '../storage/pcm-file.js';

/** @typedef {import('../storage/opfs.js').SyncHandle} SyncHandle */

/** Frames of one block of `stats()`: 1 MB of the file. */
const BLOCK = 2 ** 18;

export class MixFile {
  /**
   * @param {string[]} path a stereo `.s16` file
   * @param {number} frames
   * @param {typeof withSync} [open] for tests
   */
  constructor(path, frames, open = withSync) {
    this.path = path;
    this.frames = frames;
    this.open = open;
  }

  /** @template T @param {(handle: SyncHandle) => T} fn */
  #with(fn) {
    return this.open(this.path, { mode: 'read-only' }, fn);
  }

  /** Frames [from, to) of both channels. Each channel lies in one piece, so it is read like a file of its own. */
  #part(/** @type {SyncHandle} */ handle, /** @type {number} */ from, /** @type {number} */ to) {
    const n = to - from;
    return [0, 1].map((c) => {
      const out = new Float32Array(n);
      const start = 2 * (c * this.frames + from);
      readS16Into(/** @type {any} */ ({
        getSize: () => 2 * n,
        read: (/** @type {Uint8Array} */ bytes, /** @type {{at: number}} */ { at }) => handle.read(bytes, { at: start + at }),
      }), n, [out]);
      return out;
    });
  }

  /**
   * @param {number} from
   * @param {number} to
   * @returns {Promise<Float32Array[]>} frames [from, to) of both channels, the values that `Pcm` holds
   */
  read(from, to) {
    return this.#with((handle) => this.#part(handle, from, to));
  }

  /** `trackStats()` of the whole song: the same sums in the same order, so the result is the same to the last bit. */
  stats() {
    const { frames } = this;
    return this.#with((handle) => {
      const sum = (/** @type {(v: number) => number} */ term) => {
        let s = 0;
        for (let from = 0; from < frames; from += BLOCK) {
          const [a, b] = this.#part(handle, from, Math.min(frames, from + BLOCK));
          for (let i = 0; i < a.length; i++) s += term((a[i] + b[i]) * 0.5);
        }
        return s;
      };
      const mu = sum((v) => v) / frames;
      return { mu, sigma: Math.sqrt(sum((v) => (v - mu) * (v - mu)) / Math.max(1, frames - 1)) + 1e-8 };
    });
  }
}
