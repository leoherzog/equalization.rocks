// Long-lived OPFS reader and writer of large files (ARCHITECTURE.md §2.5, §3.1, §3.3). It lives for the page, so playback
// never waits behind a separation segment and never keeps ORT's heap alive.
//
// io/load-stems {paths: Record<StemName, string[]>, frames, targets: Record<StemName, Pcm>} → {ms}
//   reads each stem's `.s16` file with a read-only sync access handle (several readers may coexist,
//   §0.2) into the target Pcm's SharedArrayBuffers: the int16 values as they are for format 's16',
//   int16 × PCM_SCALE for 'f32'. Stems are read one after another; a cancel is honoured between stems.
// io/write {path, buffer} or {path, file} → {bytes}
//   writes a file above 1 MB (js/storage/opfs.js, `writeSync`). A full disk is a QuotaExceededError.

import { serveRpc } from '../js/util/rpc.js';
import { OP } from '../js/contracts/messages.js';
import { pcmViews } from '../js/contracts/sab-layouts.js';
import { withSync, writeSync } from '../js/storage/opfs.js';
import { readS16Into } from '../js/storage/pcm-file.js';

/** @typedef {import('../js/contracts/types.js').IoLoadStemsArgs} IoLoadStemsArgs */
/** @typedef {import('../js/contracts/types.js').IoLoadStemsResult} IoLoadStemsResult */
/** @typedef {import('../js/contracts/types.js').IoWriteArgs} IoWriteArgs */
/** @typedef {import('../js/contracts/types.js').IoWriteResult} IoWriteResult */
/** @typedef {import('../js/contracts/types.js').RpcHandlerContext} RpcHandlerContext */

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
    signal.throwIfAborted();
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

/** @param {any} args IoWriteArgs @returns {Promise<IoWriteResult>} */
const write = async ({ path, buffer, file }) => ({ bytes: await writeSync(path, buffer ?? file) });

serveRpc(self, { [OP.IO_LOAD_STEMS]: loadStems, [OP.IO_WRITE]: write });
