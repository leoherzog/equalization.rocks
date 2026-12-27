// The HTDemucs-6s model for the separation worker: a pinned Hugging Face file, cached in the origin private file
// system, downloaded with Range resume, and verified by SHA-256 every time it loads. Without OPFS, or without room in
// it, the model downloads into memory instead. A copy that Session Musician keeps is read too, and never written.
// loadModel() works in workers only: the cache writes through a sync access handle.
// js/storage/model-cache.js makes the same requests and resumes in the same way; change what they share together.

export const MODEL = Object.freeze({
  repo: 'yanivbl/stem-splitter-htdemucs-6s',
  rev: 'c418299614350c266011295e85c46dd3b3858529',
  file: 'htdemucs_6s_core.onnx',
  bytes: 216370774,
  sha256: '3f1faadee943cabdd749506f5e120278553889e0b4154df372a23b3f3f4fe592',
});
export const MODEL_URL = `https://huggingface.co/${MODEL.repo}/resolve/${MODEL.rev}/${MODEL.file}`;

const DIR = 'models'; // never a `mixer-` name: openStore() in mixer-worker.js deletes those
const NAME = `htdemucs_6s_core-${MODEL.rev.slice(0, 12)}.onnx`;
const SESSION_COPY = ['session', 'v1', 'models', `${MODEL.repo.replace('/', '~')}@${MODEL.rev}`, MODEL.file];
const LOCK = 'separation-model';
const MAX_RETRIES = 3;
const RETRY_MS = 500;
/** The count of retries starts again once the file has grown by this much. */
const GROWN_BYTES = 1 << 20;
/** How long a download waits for the network when the device says that it is offline. */
const OFFLINE_WAIT_MS = 60000;
// A terminated worker's sync access handle is released some time after its Web Lock.
const OPEN_RETRIES = 10;
const OPEN_RETRY_MS = 200;
const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

/** An HTTP status that is not worth retrying, such as 404, or a download that ran out of retries. */
export class ModelFetchError extends Error {
  constructor(message, status = null) {
    super(message);
    this.name = 'ModelFetchError';
    this.status = status;
  }
}

/** The downloaded bytes do not hash to the pinned SHA-256. They have been thrown away. */
export class ModelIntegrityError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ModelIntegrityError';
  }
}

/** OPFS failed while the model was being written or read, so the download moves to memory. */
class StorageError extends Error {
  constructor(cause) {
    super(`${cause?.name ?? 'Error'}: ${cause?.message ?? cause}`, { cause });
    this.name = 'StorageError';
  }
}

/** A failure that a new request, resuming the partial download, may fix. */
class RetryableError extends Error {
  constructor(message, restart = false) {
    super(message);
    this.name = 'RetryableError';
    this.restart = restart; // truncate before the next request
  }
}

// --- Loading ---

/**
 * Returns the model's verified bytes: from the cache, or downloaded into it, or downloaded into memory when the
 * browser cannot keep it. A Web Lock serialises tabs, and the worker that replaces a terminated one.
 * @param {{url?: string, onProgress?: (loaded: number, total: number) => void,
 *   onNotSaved?: (err: unknown) => void}} [options]
 *   `url` is a test override, resolved against the worker's URL; the bytes must still match the pinned SHA-256.
 *   `onProgress` runs only when a download happens, never goes backwards, and holds its high-water mark across a
 *   restart from byte 0. `onNotSaved` runs when the model works but cannot be kept.
 * @returns {Promise<Uint8Array>} Rejects with a ModelIntegrityError for bytes that fail the SHA-256, a RangeError when
 *   the browser cannot allocate the model, which leaves a complete cached copy in place, and anything else for a
 *   download that failed.
 */
export function loadModel({ url = MODEL_URL, onProgress = () => {}, onNotSaved = () => {} } = {}) {
  const href = new URL(url, globalThis.location?.href).href;
  const load = () => loadNow(href, onProgress, onNotSaved);
  return globalThis.navigator?.locks ? navigator.locks.request(LOCK, load) : load();
}

async function loadNow(url, onProgress, onNotSaved) {
  let high = -1;
  const progress = (loaded) => {
    if (loaded <= high) return;
    high = loaded;
    onProgress(loaded, MODEL.bytes);
  };
  let root = null;
  let dir = null;
  try {
    root = await navigator.storage.getDirectory();
    dir = await root.getDirectoryHandle(DIR, { create: true });
  } catch (err) {
    // Expected where OPFS is unavailable, as in a Firefox private window.
    onNotSaved(err);
  }
  if (dir) {
    const cached = await readCached(dir);
    if (cached) {
      await prune(dir);
      return cached;
    }
    const shared = await readVerified(() => sessionCopy(root));
    if (shared) return shared;
    try {
      const bytes = await fetchVerified(url, await opfsSink(dir), progress);
      await prune(dir);
      return bytes;
    } catch (err) {
      // The sink is closed by now, so the file can go. A partial download that only failed on the network stays, to
      // resume next time, and so does a complete one that only ran out of memory (a RangeError, never a StorageError).
      if (err instanceof ModelIntegrityError || err instanceof StorageError) await dir.removeEntry(NAME).catch(() => {});
      if (!(err instanceof StorageError)) throw err;
      onNotSaved(err.cause);
    }
  }
  return fetchVerified(url, memorySink(), progress);
}

/**
 * The model in the file that `open` gives, if it is complete and hashes to the pinned SHA-256. Reads through `getFile()`,
 * which needs no sync access handle. Throws a RangeError when the browser cannot allocate the model's 216 MB, since
 * downloading it again would not help.
 * @param {() => Promise<File>} open
 * @param {() => Promise<unknown>} [onDamaged] runs for a complete file with other bytes
 * @returns {Promise<Uint8Array|null>}
 */
async function readVerified(open, onDamaged = async () => {}) {
  try {
    const file = await open();
    if (file.size !== MODEL.bytes) return null;
    const bytes = new Uint8Array(await file.arrayBuffer());
    if ((await sha256Hex(bytes)) === MODEL.sha256) return bytes;
    await onDamaged();
  } catch (err) {
    if (err instanceof RangeError) throw err;
    // No copy yet, or an unreadable one, which the download replaces.
  }
  return null;
}

const ownCopy = async (dir) => (await dir.getFileHandle(NAME)).getFile();

async function sessionCopy(root) {
  let dir = root;
  for (const name of SESSION_COPY.slice(0, -1)) dir = await dir.getDirectoryHandle(name);
  return (await dir.getFileHandle(SESSION_COPY.at(-1))).getFile();
}

/** The cached model. A complete copy with other bytes is removed. */
function readCached(dir) {
  return readVerified(() => ownCopy(dir), async () => {
    console.warn('The cached stem model does not match its SHA-256, so it is downloaded again.');
    await dir.removeEntry(NAME).catch(() => {});
  });
}

/** Whether a split needs no download, as far as the size of the files on this device tells. Works on any thread. */
export async function hasModel() {
  const complete = (open) => open().then((file) => file.size === MODEL.bytes, () => false);
  return await complete(async () => ownCopy(await (await navigator.storage.getDirectory()).getDirectoryHandle(DIR)))
    || complete(async () => sessionCopy(await navigator.storage.getDirectory()));
}

/** Removes every other entry in the models directory, such as earlier revisions. */
async function prune(dir) {
  try {
    const stale = [];
    for await (const key of dir.keys()) if (key !== NAME) stale.push(key);
    await Promise.all(stale.map((key) => dir.removeEntry(key, { recursive: true }).catch(() => {})));
  } catch {
    // Pruning is housekeeping; a failure only leaves old files behind.
  }
}

// --- Sinks ---
// Both sinks share one interface: size(), truncate(n), write(u8, at), flush(), bytes(), close().

/**
 * Writes into the cached file through one sync access handle. Every OPFS exception becomes a StorageError, which
 * costs the file; the array that bytes() allocates stays outside guard(), so running out of memory does not.
 */
async function opfsSink(dir) {
  let h;
  try {
    h = await openSync(await dir.getFileHandle(NAME, { create: true }));
  } catch (err) {
    throw new StorageError(err);
  }
  const guard = (fn) => {
    try {
      return fn();
    } catch (err) {
      throw new StorageError(err);
    }
  };
  return {
    size: () => guard(() => h.getSize()),
    truncate: (n) => guard(() => h.truncate(n)),
    write: (u8, at) => guard(() => {
      const wrote = h.write(u8, { at });
      if (wrote !== u8.byteLength) throw new Error(`A write came up short: ${wrote} of ${u8.byteLength} bytes.`);
      return wrote;
    }),
    flush: () => guard(() => h.flush()),
    bytes: () => {
      const size = guard(() => h.getSize());
      if (size !== MODEL.bytes) throw new StorageError(new Error(`The model file has ${size} bytes, expected ${MODEL.bytes}.`));
      const out = new Uint8Array(MODEL.bytes);
      return guard(() => {
        const got = h.read(out, { at: 0 });
        if (got !== MODEL.bytes) throw new Error(`A read came up short: ${got} of ${MODEL.bytes} bytes.`);
        return out;
      });
    },
    close: () => {
      try {
        h.close();
      } catch {
        // Already closed.
      }
    },
  };
}

/** Opens a sync access handle, retrying while a terminated worker's handle on the same file is still being released. */
async function openSync(fh) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fh.createSyncAccessHandle();
    } catch (err) {
      // WebKit says InvalidStateError for a file that somebody has open.
      if (!['NoModificationAllowedError', 'InvalidStateError'].includes(err?.name) || attempt >= OPEN_RETRIES) throw err;
      await sleep(OPEN_RETRY_MS);
    }
  }
}

/** Holds the download in one array, for browsers that cannot keep the model. */
function memorySink() {
  const buf = new Uint8Array(MODEL.bytes);
  let fill = 0;
  return {
    size: () => fill,
    truncate: (n) => {
      fill = Math.min(fill, n);
    },
    write: (u8, at) => {
      buf.set(u8, at);
      fill = Math.max(fill, at + u8.byteLength);
      return u8.byteLength;
    },
    flush() {},
    bytes: () => {
      if (fill !== MODEL.bytes) throw new Error(`The model has ${fill} bytes, expected ${MODEL.bytes}.`);
      return buf;
    },
    close() {},
  };
}

// --- Download ---

/**
 * Downloads into the sink, resuming from what it already holds, then checks the SHA-256. A mismatch after a resumed
 * download retries once from byte 0, since the bytes came from more than one response. Closes the sink.
 * @returns {Promise<Uint8Array>}
 */
async function fetchVerified(url, sink, progress) {
  let fromScratch = false;
  try {
    for (;;) {
      const resumed = await download(url, sink, progress, fromScratch);
      const bytes = sink.bytes();
      const actual = await sha256Hex(bytes);
      if (actual === MODEL.sha256) return bytes;
      sink.truncate(0);
      if (resumed && !fromScratch) {
        console.warn('The stem model did not match its SHA-256 after a resumed download, so it downloads again from the start.');
        fromScratch = true;
        continue;
      }
      throw new ModelIntegrityError(`SHA-256 ${actual} does not match the pinned ${MODEL.sha256}; the download was thrown away.`);
    }
  } finally {
    sink.close();
  }
}

/**
 * Requests until the sink holds `MODEL.bytes` bytes, which are not yet verified. Returns whether the last response was
 * appended to bytes already in the sink (a 206), so the sink holds bytes from more than one response.
 * @returns {Promise<boolean>}
 */
async function download(url, sink, progress, fromScratch) {
  const total = MODEL.bytes;
  let have = sink.size();
  if (fromScratch || have > total) {
    sink.truncate(0);
    have = 0;
  }
  if (have === total) return true;
  let retries = 0;
  let highest = have;
  for (;;) {
    try {
      return await fetchInto(url, sink, have, progress);
    } catch (err) {
      if (!(err instanceof RetryableError)) throw err;
      const size = sink.size();
      if (size >= highest + GROWN_BYTES) retries = 0;
      highest = Math.max(highest, size);
      if (err.restart) sink.truncate(0);
      have = sink.size();
      if (retries >= MAX_RETRIES || !await whenOnline()) throw new ModelFetchError(`The download failed after ${retries} retries: ${err.message}`);
      retries++;
      console.warn(`Stem model download: ${err.message}; retry ${retries} of ${MAX_RETRIES} from byte ${have}.`);
      await sleep(RETRY_MS * 2 ** (retries - 1));
    }
  }
}

/**
 * One request, written into the sink from `have` for a 206, or from 0 for a 200. Returns whether the response was
 * appended at `have > 0`.
 * @returns {Promise<boolean>}
 */
async function fetchInto(url, sink, have, progress) {
  const total = MODEL.bytes;
  let res;
  try {
    // The pinned URL each time: Hugging Face redirects to a signed CDN URL that expires, so that one is never kept.
    // `cache: 'no-store'` keeps a 216 MB copy out of the HTTP cache. No `integrity`: it would buffer the whole body
    // and hide the progress, and the SHA-256 below checks the bytes. No credentials: the CDN answers `ACAO: *`.
    res = await fetch(url, {
      mode: 'cors',
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      headers: have > 0 ? { Range: `bytes=${have}-` } : {},
    });
  } catch (err) {
    throw new RetryableError(`The request failed: ${err?.message ?? err}`);
  }

  const lenHeader = res.headers.get('content-length');
  const contentLength = lenHeader !== null && /^\d+$/.test(lenHeader) ? Number(lenHeader) : null;
  let offset;
  if (res.status === 206 && have > 0) {
    // Content-Range is not a CORS-safelisted response header, so it is checked only where it is readable.
    const cr = parseContentRange(res.headers.get('content-range'));
    if ((cr && (cr.start !== have || (cr.total !== null && cr.total !== total)))
        || (contentLength !== null && contentLength !== total - have)) {
      await cancelBody(res);
      throw new RetryableError(`unusable 206 response (Content-Range ${cr ? `${cr.start}-${cr.end}/${cr.total ?? '*'}` : 'unreadable'}, Content-Length ${contentLength}) for a resume at byte ${have}`, true);
    }
    offset = have;
  } else if (res.status === 200) {
    if (contentLength !== null && contentLength !== total) {
      await cancelBody(res);
      throw new ModelFetchError(`The server sent ${contentLength} bytes, but the model has ${total}.`, 200);
    }
    if (have > 0) sink.truncate(0); // the server ignored Range, as Python's http.server does
    offset = 0;
  } else if (res.status === 206 || res.status === 416) {
    await cancelBody(res);
    throw new RetryableError(`unexpected HTTP ${res.status} for a request from byte ${have}`, true);
  } else {
    await cancelBody(res);
    const message = `HTTP ${res.status} for ${url}`;
    if (res.status === 408 || res.status === 429 || res.status >= 500) throw new RetryableError(message);
    throw new ModelFetchError(message, res.status);
  }
  const kept = offset > 0;
  progress(offset);

  if (!res.body) throw new RetryableError('The response has no body.');
  const reader = res.body.getReader();
  let finished = false;
  try {
    for (;;) {
      let chunk;
      try {
        chunk = await reader.read();
      } catch (err) {
        finished = true; // the stream is already errored
        sink.flush();
        throw new RetryableError(`stream error after byte ${offset}: ${err?.message ?? err}`);
      }
      if (chunk.done) {
        finished = true;
        break;
      }
      const data = chunk.value;
      if (offset + data.byteLength > total) throw new RetryableError(`the response is longer than ${total - (kept ? have : 0)} bytes`, true);
      offset += sink.write(data, offset);
      progress(offset);
    }
  } finally {
    if (!finished) reader.cancel().catch(() => {});
    else reader.releaseLock();
  }
  sink.flush();
  if (offset !== total) throw new RetryableError(`the response ended after byte ${offset} of ${total}`);
  return kept;
}

/** Parses `Content-Range: bytes <start>-<end>/<total|*>`, or returns null when it is missing or unreadable. */
function parseContentRange(value) {
  const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec((value ?? '').trim());
  if (!m) return null;
  return { start: Number(m[1]), end: Number(m[2]), total: m[3] === '*' ? null : Number(m[3]) };
}

async function cancelBody(res) {
  try {
    await res.body?.cancel();
  } catch {
    // The body is gone either way.
  }
}

// --- Helpers ---

/** Lowercase hex SHA-256 of a byte array. */
async function sha256Hex(bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  let out = '';
  for (let i = 0; i < digest.length; i++) out += HEX[digest[i]];
  return out;
}

/** Waits for the network where the device says that it is offline. @returns {Promise<boolean>} false after OFFLINE_WAIT_MS */
function whenOnline() {
  if (globalThis.navigator?.onLine !== false) return Promise.resolve(true);
  return new Promise((resolve) => {
    const end = (online) => {
      clearTimeout(timer);
      globalThis.removeEventListener('online', onOnline);
      resolve(online);
    };
    const onOnline = () => end(true);
    const timer = setTimeout(() => end(false), OFFLINE_WAIT_MS);
    globalThis.addEventListener('online', onOnline);
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
