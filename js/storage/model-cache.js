// Model weights cache in OPFS (ARCHITECTURE.md §2.5, §4.2, §4.7, §5.4; [SEP §7]).
//
// Worker-side: the download streams into a sync access handle. Layout below STORAGE_ROOT:
//   models/<repo with "/" → "~">@<rev>/<file>        the bytes
//   models/<repo…>@<rev>/<file>.json                  {sha256, bytes, fetchedAt, url}
//
// ensureModel(spec):
// 1. A `.json` record whose sha256/bytes match the registry and a file of that size → read and
//    return the bytes (no re-hash). A complete file without a record is hashed once and, if it
//    matches, gets its record (no request). For HTDemucs the Mixer's copy in the root folder `models/`
//    is read as well, when its hash is right; nothing here writes or deletes there.
// 2. Otherwise fetch the pinned URL (`mode: 'cors'`, `credentials: 'omit'`) and stream it into the
//    file, resuming a partial file with `Range: bytes=<have>-`. A resumed response is used only if
//    it is a 206 that starts at <have> (checked when Content-Range is readable) and whose body is
//    exactly `bytes − have` long; a 200 (a server that ignores Range, such as tools/serve.py) makes
//    the file restart from offset 0. A network error mid-stream resumes again, at most 3 times in a row:
//    the count starts again when the file has grown by 1 MB beyond its highest size, so a server without
//    Range cannot keep it going for ever. A device that is offline gets a minute to come back.
//    A full disk (QuotaExceededError) ends the download at once; the part on the disk stays.
// 3. SHA-256 of the whole file. On a mismatch the file is deleted; if its content came from more
//    than one response (a resume), the download is retried once from scratch before a
//    ModelIntegrityError is thrown.
// 4. Write the record with the pinned `resolve/<rev>` URL, never the signed CDN URL.
//
// Progress events `onProgress(loaded, total)` never go backwards within one call: after a restart
// from offset 0 the reported value holds at its high-water mark until the new download passes it.
// Pure module: fetch and OPFS are reached only through the injectable `fetchImpl` and `opfs`.
// The Mixer's separation-model.js makes the same requests and resumes in the same way, but its count never starts again
// and it does not wait for a device that is offline; change what they share together.

import { MODELS, modelOpfsPath, modelUrl } from '../contracts/models.js';
import { sha256Hex } from './hash.js';
import { onDisk, opfsAdapter } from './opfs.js';

/** @typedef {import('../contracts/types.js').ModelSpec} ModelSpec */
/** @typedef {import('../contracts/types.js').ModelId} ModelId */
/** @typedef {import('../contracts/types.js').ModelRecord} ModelRecord */
/** @typedef {import('./opfs.js').OpfsAdapter} OpfsAdapter */
/** @typedef {import('./opfs.js').SyncHandle} SyncHandle */

/** Network-error retries in a row (§2.5). */
export const MAX_RETRIES = 3;
/** What the file has to grow for the retries to count from zero again. */
const GROWN_BYTES = 1 << 20;
/** How long a download waits for a device that is offline. */
const OFFLINE_WAIT_MS = 60000;

/** Thrown when the downloaded bytes do not hash to the registry's SHA-256 (the file is deleted). */
export class ModelIntegrityError extends Error {
  /**
   * @param {string} message
   * @param {{ modelId?: string, expected?: string, actual?: string, bytes?: number, resumed?: boolean }} [info]
   */
  constructor(message, info = {}) {
    super(message);
    this.name = 'ModelIntegrityError';
    this.modelId = info.modelId ?? null;
    this.expected = info.expected ?? null;
    this.actual = info.actual ?? null;
    this.bytes = info.bytes ?? null;
    this.resumed = info.resumed ?? false;
  }
}

/** Thrown for an HTTP status that is not worth retrying (for example 404), or when retries run out. */
export class ModelFetchError extends Error {
  /**
   * @param {string} message
   * @param {{ modelId?: string, status?: number|null, url?: string }} [info]
   */
  constructor(message, info = {}) {
    super(message);
    this.name = 'ModelFetchError';
    this.modelId = info.modelId ?? null;
    this.status = info.status ?? null;
    this.url = info.url ?? null;
  }
}

/** Whether a model file did not arrive, or found no room on the disk. An error from a worker has only its name. @param {unknown} e */
export const isNoFile = (e) => ['ModelFetchError', 'ModelIntegrityError', 'QuotaExceededError'].includes(/** @type {any} */ (e)?.name);

/** A failure that a new request (resuming the partial file) may fix. */
class RetryableError extends Error {
  /** @param {string} message @param {{ restart?: boolean, cause?: unknown }} [o] */
  constructor(message, { restart = false, cause } = {}) {
    super(message);
    this.name = 'RetryableError';
    /** Truncate the file before the next request. */
    this.restart = restart;
    this.cause = cause;
  }
}

/** @param {ModelSpec|ModelId} spec @returns {ModelSpec} */
function resolveSpec(spec) {
  if (typeof spec === 'string') {
    if (!Object.hasOwn(MODELS, spec)) throw new TypeError(`unknown model id: ${spec}`);
    return /** @type {ModelSpec} */ (MODELS[spec]);
  }
  if (!spec || typeof spec.sha256 !== 'string' || !Number.isInteger(spec.bytes) || typeof spec.file !== 'string') {
    throw new TypeError('ensureModel: spec must be a model id or a ModelSpec with file, bytes and sha256');
  }
  return spec;
}

/** @param {ModelSpec} spec */
function pathsOf(spec) {
  const file = modelOpfsPath(spec);
  const record = [...file.slice(0, -1), `${file[file.length - 1]}.json`];
  return { file, record };
}

/** The name of the model in the Mixer's folder (separation-model.js). @param {ModelSpec} spec */
const mixerFile = (spec) => `${spec.file.replace(/\.onnx$/, '')}-${spec.rev.slice(0, 12)}.onnx`;

/** @param {any} rec @param {ModelSpec} spec @returns {boolean} */
function recordMatches(rec, spec) {
  return !!rec && typeof rec === 'object' && rec.sha256 === spec.sha256 && rec.bytes === spec.bytes;
}

/** @param {unknown} e */
function isAbort(e, /** @type {AbortSignal|undefined} */ signal) {
  return !!signal?.aborted || /** @type {any} */ (e)?.name === 'AbortError';
}

/**
 * @param {number} ms
 * @param {AbortSignal|undefined} signal
 */
function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(undefined);
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Wait for a device that is offline.
 * @param {AbortSignal|undefined} signal
 * @returns {Promise<boolean>} false when it is still offline after OFFLINE_WAIT_MS
 */
async function whenOnline(signal) {
  if (globalThis.navigator?.onLine !== false) return true;
  const back = new AbortController();
  globalThis.addEventListener('online', () => back.abort(), { once: true, signal: back.signal });
  try {
    await sleep(OFFLINE_WAIT_MS, signal ? AbortSignal.any([signal, back.signal]) : back.signal);
    return false;
  } catch (e) {
    if (signal?.aborted) throw e;
    return true;
  } finally {
    back.abort();
  }
}

/** Per-model queue so that two calls for one model in this thread never open the file together. */
/** @type {Map<string, Promise<unknown>>} */
const queues = new Map();

/**
 * Make sure a model is in OPFS and verified, and return its bytes (worker-only with the real OPFS:
 * the download uses a sync access handle).
 * @param {ModelSpec|ModelId} specOrId
 * @param {{ source?: 'hf'|'local', origin?: string, url?: string,
 *           onProgress?: (loaded: number, total: number) => void, signal?: AbortSignal,
 *           fetchImpl?: typeof fetch, opfs?: OpfsAdapter, maxRetries?: number, retryDelayMs?: number }} [opts]
 *   `source`/`origin` build the URL with `modelUrl` (`url` overrides both); `fetchImpl` and `opfs`
 *   are injectable for tests; `retryDelayMs` is the first back-off delay (doubled per retry).
 * @returns {Promise<Uint8Array>}
 */
export function ensureModel(specOrId, opts = {}) {
  let spec;
  try {
    spec = resolveSpec(specOrId);
  } catch (e) {
    return Promise.reject(e);
  }
  const key = modelOpfsPath(spec).join('/');
  const prev = queues.get(key) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(() => ensureNow(spec, opts));
  const tail = run.catch(() => {});
  queues.set(key, tail);
  tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
  return run;
}

/**
 * @param {ModelSpec} spec
 * @param {Parameters<typeof ensureModel>[1]} opts
 * @returns {Promise<Uint8Array>}
 */
async function ensureNow(spec, opts = {}) {
  const {
    source = 'hf', origin, onProgress, signal,
    fetchImpl = globalThis.fetch?.bind(globalThis),
    opfs = opfsAdapter, maxRetries = MAX_RETRIES, retryDelayMs = 500,
  } = opts;
  signal?.throwIfAborted();
  const paths = pathsOf(spec);
  const total = spec.bytes;

  // ---- 1. cache ----
  const rec = await readRecord(opfs, paths.record);
  const size = await opfs.fileSize(paths.file);
  if (recordMatches(rec, spec) && size === total) {
    return readAll(opfs, paths.file, total);
  }
  if (rec) await opfs.remove(paths.record);
  if (size === total) {
    // Complete file without a (matching) record, e.g. a reload between the last byte and the record.
    const bytes = await readAll(opfs, paths.file, total);
    if ((await sha256Hex(bytes)) === spec.sha256) {
      await writeRecord(opfs, paths.record, spec, opts.url ?? modelUrl(spec, source, origin));
      return bytes;
    }
    await opfs.remove(paths.file);
  }
  const shared = await opfs.mixerCopy?.(mixerFile(spec));
  if (shared?.size === total) {
    const bytes = new Uint8Array(await shared.arrayBuffer());
    if ((await sha256Hex(bytes)) === spec.sha256) return bytes;
  }

  // ---- 2./3. download, verify, retry once from scratch after a resumed download ----
  if (typeof fetchImpl !== 'function') throw new Error('ensureModel: no fetch implementation');
  const url = opts.url ?? modelUrl(spec, source, origin);
  // Monotonic and throttled: at most about 500 events per download, plus the first and the last.
  const step = Math.max(1, Math.floor(total / 500));
  let high = -1;
  /** @param {number} loaded */
  const progress = (loaded) => {
    if (loaded <= high) return;
    if (high >= 0 && loaded < total && loaded - high < step) return;
    high = loaded;
    onProgress?.(loaded, total);
  };
  let fromScratch = false;
  for (;;) {
    const { resumed } = await download({ spec, url, paths, fetchImpl, opfs, signal, maxRetries, retryDelayMs, progress, fromScratch });
    const bytes = await readAll(opfs, paths.file, total);
    const actual = await sha256Hex(bytes);
    if (actual === spec.sha256) {
      await writeRecord(opfs, paths.record, spec, url);
      progress(total);
      return bytes;
    }
    await opfs.remove(paths.file);
    if (resumed && !fromScratch) {
      console.warn(`model ${spec.id ?? spec.file}: SHA-256 mismatch after a resumed download; retrying once from scratch`);
      fromScratch = true;
      continue;
    }
    throw new ModelIntegrityError(
      `model ${spec.id ?? spec.file}: SHA-256 ${actual} does not match the registry (${spec.sha256}); the file was deleted`,
      { modelId: spec.id, expected: spec.sha256, actual, bytes: total, resumed },
    );
  }
}

/**
 * @param {OpfsAdapter} opfs
 * @param {string[]} path
 */
async function readRecord(opfs, path) {
  try {
    return await opfs.readJson(path);
  } catch (e) {
    console.warn('model-cache: unreadable record, ignoring it', e);
    return null;
  }
}

/**
 * @param {OpfsAdapter} opfs
 * @param {string[]} path
 * @param {ModelSpec} spec
 * @param {string} url
 */
function writeRecord(opfs, path, spec, url) {
  /** @type {ModelRecord} */
  const rec = { sha256: spec.sha256, bytes: spec.bytes, fetchedAt: new Date().toISOString(), url };
  return opfs.writeJson(path, rec);
}

/**
 * Read the whole file with a read-only handle.
 * @param {OpfsAdapter} opfs
 * @param {string[]} path
 * @param {number} total
 * @returns {Promise<Uint8Array>}
 */
async function readAll(opfs, path, total) {
  const h = await opfs.openSync(path, { mode: 'read-only' });
  try {
    const size = h.getSize();
    if (size !== total) throw new Error(`model file has ${size} bytes, expected ${total}`);
    const out = new Uint8Array(total);
    const got = h.read(out, { at: 0 });
    if (got !== total) throw new Error(`short read: ${got} of ${total} bytes`);
    return out;
  } finally {
    h.close();
  }
}

/**
 * Parse `Content-Range: bytes <start>-<end>/<total|*>` (null when absent or unreadable).
 * @param {string|null} v
 */
function parseContentRange(v) {
  const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec((v ?? '').trim());
  if (!m) return null;
  return { start: Number(m[1]), end: Number(m[2]), total: m[3] === '*' ? null : Number(m[3]) };
}

/**
 * Download into the model file until it holds `spec.bytes` bytes (not yet verified).
 * @param {{ spec: ModelSpec, url: string, paths: {file: string[], record: string[]}, fetchImpl: typeof fetch,
 *           opfs: OpfsAdapter, signal?: AbortSignal, maxRetries: number, retryDelayMs: number,
 *           progress: (loaded: number) => void, fromScratch: boolean }} o
 * @returns {Promise<{ resumed: boolean }>} `resumed`: the final response was appended to bytes that
 *   were already in the file (a 206), so the file holds bytes from more than one response
 */
async function download({ spec, url, paths, fetchImpl, opfs, signal, maxRetries, retryDelayMs, progress, fromScratch }) {
  const total = spec.bytes;
  const h = await opfs.openSync(paths.file, { create: true, mode: 'readwrite' });
  try {
    let have = h.getSize();
    if (fromScratch || have > total) {
      onDisk(() => h.truncate(0));
      have = 0;
    }
    if (have === total) return { resumed: true };
    let retries = 0;
    let highest = have;
    for (;;) {
      signal?.throwIfAborted();
      try {
        const { kept } = await fetchInto({ h, spec, url, have, fetchImpl, signal, progress });
        return { resumed: kept };
      } catch (e) {
        if (isAbort(e, signal)) throw e;
        if (!(e instanceof RetryableError)) throw e;
        const size = h.getSize();
        if (size >= highest + GROWN_BYTES) retries = 0;
        highest = Math.max(highest, size);
        if (e.restart) onDisk(() => h.truncate(0));
        have = h.getSize();
        if (retries >= maxRetries || !await whenOnline(signal)) {
          throw new ModelFetchError(`model ${spec.id ?? spec.file}: download failed after ${retries} retries: ${e.message}`,
            { modelId: spec.id, url });
        }
        retries++;
        console.warn(`model ${spec.id ?? spec.file}: ${e.message}; retry ${retries}/${maxRetries} from byte ${have}`);
        await sleep(retryDelayMs * 2 ** (retries - 1), signal);
      }
    }
  } finally {
    h.close();
  }
}

/**
 * One request: write the response into the file from `have` (206) or from 0 (200).
 * @param {{ h: SyncHandle, spec: ModelSpec, url: string, have: number, fetchImpl: typeof fetch,
 *           signal?: AbortSignal, progress: (loaded: number) => void }} o
 * @returns {Promise<{ kept: boolean }>} the file is complete; `kept` = the response was appended at `have > 0`
 */
async function fetchInto({ h, spec, url, have, fetchImpl, signal, progress }) {
  const total = spec.bytes;
  /** @type {Record<string, string>} */
  const headers = {};
  if (have > 0) headers.Range = `bytes=${have}-`;
  let res;
  try {
    res = await fetchImpl(url, { mode: 'cors', credentials: 'omit', cache: 'no-store', signal, headers });
  } catch (e) {
    if (isAbort(e, signal)) throw e;
    throw new RetryableError(`request failed: ${/** @type {any} */ (e)?.message ?? e}`, { cause: e });
  }

  let offset;
  const lenHeader = res.headers?.get?.('content-length') ?? null;
  const contentLength = lenHeader !== null && /^\d+$/.test(lenHeader) ? Number(lenHeader) : null;
  if (res.status === 206 && have > 0) {
    // Content-Range is not a CORS-safelisted response header: check it only when it is readable.
    const cr = parseContentRange(res.headers?.get?.('content-range') ?? null);
    const expectLen = total - have;
    if ((cr && (cr.start !== have || (cr.total !== null && cr.total !== total)))
        || (contentLength !== null && contentLength !== expectLen)) {
      await cancelBody(res);
      throw new RetryableError(`unusable 206 response (Content-Range ${cr ? `${cr.start}-${cr.end}/${cr.total ?? '*'}` : 'unreadable'}, `
        + `Content-Length ${contentLength}) for a resume at byte ${have}`, { restart: true });
    }
    offset = have;
  } else if (res.status === 200) {
    if (contentLength !== null && contentLength !== total) {
      await cancelBody(res);
      throw new ModelFetchError(`model ${spec.id ?? spec.file}: the server sent ${contentLength} bytes, the registry says ${total}`,
        { modelId: spec.id, status: 200, url });
    }
    if (have > 0) onDisk(() => h.truncate(0)); // the server ignored Range: restart the file from offset 0
    offset = 0;
  } else if (res.status === 206 || res.status === 416) {
    await cancelBody(res);
    throw new RetryableError(`unexpected ${res.status} for a request from byte ${have}`, { restart: true });
  } else {
    await cancelBody(res);
    const msg = `HTTP ${res.status} for ${url}`;
    if (res.status === 408 || res.status === 429 || res.status >= 500) throw new RetryableError(msg);
    throw new ModelFetchError(`model ${spec.id ?? spec.file}: ${msg}`, { modelId: spec.id, status: res.status, url });
  }
  const kept = offset > 0;
  progress(offset);

  if (!res.body) throw new RetryableError('the response has no body');
  const reader = res.body.getReader();
  let finished = false;
  try {
    for (;;) {
      let chunk;
      try {
        chunk = await reader.read();
      } catch (e) {
        finished = true; // the stream is already errored
        if (isAbort(e, signal)) throw e;
        onDisk(() => h.flush());
        throw new RetryableError(`stream error after byte ${offset}: ${/** @type {any} */ (e)?.message ?? e}`, { cause: e });
      }
      if (chunk.done) {
        finished = true;
        break;
      }
      const data = chunk.value;
      if (offset + data.byteLength > total) {
        throw new RetryableError(`the response is longer than ${total - (kept ? have : 0)} bytes`, { restart: true });
      }
      onDisk(() => h.write(data, { at: offset }), data.byteLength);
      offset += data.byteLength;
      progress(offset);
      signal?.throwIfAborted();
    }
  } finally {
    if (!finished) reader.cancel().catch(() => {});
    else reader.releaseLock?.();
  }
  onDisk(() => h.flush());
  if (offset !== total) {
    throw new RetryableError(`the response ended after byte ${offset} of ${total}`);
  }
  return { kept };
}

/** @param {Response} res */
async function cancelBody(res) {
  try {
    await res.body?.cancel();
  } catch { /* ignore */ }
}

/**
 * Delete a cached model and its record. Returns true when something was removed.
 * @param {ModelSpec|ModelId} specOrId
 * @param {{ opfs?: OpfsAdapter }} [opts]
 * @returns {Promise<boolean>}
 */
export async function deleteModel(specOrId, { opfs = opfsAdapter } = {}) {
  const spec = resolveSpec(specOrId);
  const paths = pathsOf(spec);
  const a = await opfs.remove(paths.record);
  const b = await opfs.remove(paths.file);
  return a || b;
}

/**
 * `'ready'` (record matches the registry and the file is complete), `'partial'` (some bytes but not
 * ready) or `'missing'`. Works on any thread (no sync handle).
 * @param {ModelSpec|ModelId} specOrId
 * @param {{ opfs?: OpfsAdapter }} [opts]
 * @returns {Promise<'missing'|'partial'|'ready'>}
 */
export async function modelStatus(specOrId, { opfs = opfsAdapter } = {}) {
  const spec = resolveSpec(specOrId);
  const paths = pathsOf(spec);
  const size = await opfs.fileSize(paths.file);
  if (size === null) return 'missing';
  const rec = await readRecord(opfs, paths.record);
  if (recordMatches(rec, spec) && size === spec.bytes) return 'ready';
  return 'partial';
}

/**
 * Those of the models that a download has to bring, a partial one included. Works on any thread; the Mixer's copy counts
 * by its size.
 * @param {ModelId[]} ids
 * @param {{ opfs?: OpfsAdapter }} [opts]
 * @returns {Promise<ModelId[]>}
 */
export async function missingModels(ids, { opfs = opfsAdapter } = {}) {
  const missing = await Promise.all(ids.map(async (id) => {
    const spec = resolveSpec(id);
    return await modelStatus(spec, { opfs }) !== 'ready' && (await opfs.mixerCopy?.(mixerFile(spec)))?.size !== spec.bytes;
  }));
  return ids.filter((_, i) => missing[i]);
}
