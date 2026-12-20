// Long-lived OPFS reader (ARCHITECTURE.md §2.5, §3.1, §3.3). It lives for the page, so playback
// never waits behind a separation segment and never keeps ORT's heap alive.
//
// io/load-stems {paths: Record<StemName, string[]>, frames, targets: Record<StemName, Pcm>} → {ms}
//   reads each stem's `.s16` file with a read-only sync access handle (several readers may coexist,
//   §0.2) into the target Pcm's SharedArrayBuffers (int16 × PCM_SCALE). Stems are read one after
//   another; a cancel is honoured between stems.

import { serveRpc } from '../js/util/rpc.js';
import { OP } from '../js/contracts/messages.js';
import { pcmViews } from '../js/contracts/sab-layouts.js';
import { withSync } from '../js/storage/opfs.js';
import { readS16Into } from '../js/storage/pcm-file.js';

/** @typedef {import('../js/contracts/types.js').IoLoadStemsArgs} IoLoadStemsArgs */
/** @typedef {import('../js/contracts/types.js').IoLoadStemsResult} IoLoadStemsResult */
/** @typedef {import('../js/contracts/types.js').RpcHandlerContext} RpcHandlerContext */

/** @param {AbortSignal} signal */
function checkAborted(signal) {
  if (signal.aborted) {
    const r = signal.reason;
    throw r instanceof Error ? r : new DOMException('Aborted', 'AbortError');
  }
}

/**
 * @param {IoLoadStemsArgs} args
 * @param {RpcHandlerContext} ctx
 * @returns {Promise<IoLoadStemsResult>}
 */
async function loadStems({ paths, frames, targets }, { signal }) {
  const t0 = performance.now();
  if (!Number.isInteger(frames) || frames < 0) throw new RangeError(`io/load-stems: bad frames ${frames}`);
  if (!paths || typeof paths !== 'object') throw new TypeError('io/load-stems: paths must be an object');
  for (const [stem, path] of Object.entries(paths)) {
    checkAborted(signal);
    const pcm = targets?.[stem];
    if (!pcm) throw new TypeError(`io/load-stems: no target Pcm for stem ${stem}`);
    if (pcm.frames < frames) throw new RangeError(`io/load-stems: target ${stem} has ${pcm.frames} frames, needs ${frames}`);
    const views = pcmViews(pcm);
    try {
      await withSync(path, { mode: 'read-only' }, (h) => readS16Into(h, frames, views));
    } catch (e) {
      // DOMException#message is read-only: wrap, keeping the name (NotFoundError, NoModificationAllowedError, …).
      const where = Array.isArray(path) ? path.join('/') : String(path);
      const err = new Error(`io/load-stems ${stem} (${where}): ${/** @type {any} */ (e)?.message ?? e}`);
      err.name = /** @type {any} */ (e)?.name ?? 'Error';
      throw err;
    }
  }
  return { ms: performance.now() - t0 };
}

serveRpc(self, { [OP.IO_LOAD_STEMS]: loadStems });
