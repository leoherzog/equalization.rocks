// OPFS helpers (ARCHITECTURE.md §2.5, §4.2). Every path is relative to STORAGE_ROOT ('session/v1')
// below `navigator.storage.getDirectory()`, given as an array of segments (`['songs', id, 'mix.s16']`)
// or as a '/'-separated string.
//
// Locking rules (§0.2, probed in Chrome for Testing 159):
// - A default `createSyncAccessHandle()` is exclusive: a second handle of any mode, `createWritable()`
//   and `removeEntry()` on that file all throw NoModificationAllowedError while it is open.
// - Several `{mode: 'read-only'}` handles coexist. Readers therefore always open read-only.
// - `getFile()` still works while a sync handle is open.
// - `FileSystemFileHandle.move()` onto an existing name replaces it, so `writeFile` writes
//   `<name>.tmp` and moves it over the target (atomic for readers).
// - WebKit and Firefox do not know `mode`: there every handle is exclusive, and WebKit calls a busy file
//   InvalidStateError. `openSync` therefore tries again for a while.
// - WebKit never frees the temporary file of a `createWritable()`, so files above 1 MB are written with
//   `writeSync`: a worker's `writeFile` does it by itself, a page uses `io/write` of the io worker.
// Sync access handles exist only in dedicated workers: `openSync`, `withSync` and `writeSync` are worker-only.
//
// Pure module: `navigator` is read only inside functions.

import { STORAGE_ROOT } from '../contracts/constants.js';

/** @typedef {string[]|string} OpfsPath  segments below STORAGE_ROOT, or a '/'-separated string */
/** @typedef {'readwrite'|'read-only'|'readwrite-unsafe'} SyncMode */

/**
 * The subset of FileSystemSyncAccessHandle the storage modules use (also implemented by test fakes).
 * @typedef {{ read(buf: ArrayBufferView, opts?: { at?: number }): number,
 *             write(buf: ArrayBufferView, opts?: { at?: number }): number,
 *             getSize(): number, truncate(size: number): void, flush(): void, close(): void }} SyncHandle
 */

/**
 * The OPFS operations ensureModel needs, so unit tests can pass an in-memory fake.
 * @typedef {{ readJson(path: OpfsPath): Promise<any>, writeJson(path: OpfsPath, obj: any): Promise<void>,
 *             remove(path: OpfsPath, opts?: { recursive?: boolean }): Promise<boolean>,
 *             fileSize(path: OpfsPath): Promise<number|null>,
 *             openSync(path: OpfsPath, opts?: { create?: boolean, mode?: SyncMode }): Promise<SyncHandle>,
 *             mixerCopy?(name: string): Promise<File|null> }} OpfsAdapter
 */

/** How long `openSync` waits for a file that somebody else has open. */
const OPEN_WAIT_MS = 2000;
const OPEN_RETRY_MS = 100;
/** What `writeSync` reads of a Blob at a time. */
const BLOCK = 4 << 20;
/** Above this size `writeFile` uses `writeSync` where it can. */
const SMALL_FILE = 1 << 20;

/** @type {Promise<FileSystemDirectoryHandle>|null} */
let rootPromise = null;

/**
 * The disk is full. It has the name that the browsers use, so that one test by name finds every full disk, also after
 * a worker has sent it.
 */
export class DiskFullError extends Error {
  /** @param {string} detail */
  constructor(detail) {
    super(`not enough storage: ${detail}`);
    this.name = 'QuotaExceededError';
  }
}

/**
 * Run a write, truncate or flush of a sync access handle, and recognise a full disk: WebKit before 27.3 answers with
 * an InvalidStateError or a short count, where other browsers throw a QuotaExceededError.
 * @template T
 * @param {() => T} fn
 * @param {number} [bytes] what a write must return
 * @returns {T}
 */
export function onDisk(fn, bytes) {
  let result;
  try {
    result = fn();
  } catch (e) {
    throw /** @type {any} */ (e)?.name === 'InvalidStateError' ? new DiskFullError(/** @type {any} */ (e).message) : e;
  }
  if (bytes !== undefined && result !== bytes) throw new DiskFullError(`short write, ${result} of ${bytes} bytes`);
  return result;
}

/**
 * Normalise a path into validated segments. Rejects empty, '.', '..' and segments containing '/',
 * '\' or NUL, so a path can never leave STORAGE_ROOT.
 * @param {OpfsPath} path
 * @returns {string[]}
 */
export function segments(path) {
  const segs = typeof path === 'string' ? path.split('/').filter((s) => s !== '') : path;
  if (!Array.isArray(segs)) throw new TypeError(`OPFS path must be an array of segments or a string, got ${typeof path}`);
  for (const s of segs) {
    if (typeof s !== 'string' || s === '' || s === '.' || s === '..' || /[/\\\0]/.test(s)) {
      throw new TypeError(`invalid OPFS path segment ${JSON.stringify(s)} in ${JSON.stringify(path)}`);
    }
  }
  return [...segs];
}

/** @param {unknown} e */
function isNotFound(e) {
  const name = /** @type {any} */ (e)?.name;
  return name === 'NotFoundError' || name === 'TypeMismatchError';
}

/**
 * The `session/v1` directory (created on first use).
 * @returns {Promise<FileSystemDirectoryHandle>}
 */
export function root() {
  if (!rootPromise) {
    rootPromise = (async () => {
      const storage = globalThis.navigator?.storage;
      if (typeof storage?.getDirectory !== 'function') throw new Error('OPFS is not available (navigator.storage.getDirectory)');
      let d = await storage.getDirectory();
      for (const s of STORAGE_ROOT.split('/')) d = await d.getDirectoryHandle(s, { create: true });
      return d;
    })();
    rootPromise.catch(() => { rootPromise = null; }); // retry on the next call after a failure
  }
  return rootPromise;
}

/**
 * Directory handle below STORAGE_ROOT. `create` creates missing directories; without it a missing
 * directory throws NotFoundError.
 * @param {OpfsPath} path
 * @param {{ create?: boolean }} [opts]
 * @returns {Promise<FileSystemDirectoryHandle>}
 */
export async function dir(path, { create = false } = {}) {
  let d = await root();
  for (const s of segments(path)) d = await d.getDirectoryHandle(s, { create });
  return d;
}

/**
 * File handle below STORAGE_ROOT. `create` creates the file and its parent directories.
 * @param {OpfsPath} path
 * @param {{ create?: boolean }} [opts]
 * @returns {Promise<FileSystemFileHandle>}
 */
export async function fileHandle(path, { create = false } = {}) {
  const segs = segments(path);
  if (!segs.length) throw new TypeError('a file path needs at least one segment');
  const parent = await dir(segs.slice(0, -1), { create });
  return parent.getFileHandle(segs[segs.length - 1], { create });
}

/**
 * The file itself, read when it is used. Throws NotFoundError when it does not exist.
 * @param {OpfsPath} path
 * @returns {Promise<File>}
 */
export async function getFile(path) {
  return (await fileHandle(path)).getFile();
}

/**
 * Whole file as an ArrayBuffer. Throws NotFoundError when it does not exist.
 * @param {OpfsPath} path
 * @returns {Promise<ArrayBuffer>}
 */
export async function readFile(path) {
  return (await getFile(path)).arrayBuffer();
}

/**
 * Write a whole file (creating parent directories). The data goes to `<name>.tmp` through an async
 * writable and is then moved over `<name>`, so readers see either the old or the new content; where
 * `move()` is missing it overwrites in place (Chrome's writable commits on close either way).
 * Throws NoModificationAllowedError while a sync access handle holds the file. Calls for the same
 * path from one thread run one after another, in call order.
 * @param {OpfsPath} path
 * @param {BufferSource|Blob|string} data
 * @returns {Promise<void>}
 */
export async function writeFile(path, data) {
  if (data instanceof ArrayBuffer && data.byteLength > SMALL_FILE && globalThis.FileSystemFileHandle?.prototype.createSyncAccessHandle) {
    await writeSync(path, data);
    return;
  }
  await inTurn(path, (segs) => writeFileNow(segs, data));
}

/**
 * Worker-only: write a whole file through a sync access handle on `<name>.tmp`, which is then moved over `<name>`.
 * A Blob is read in blocks. A full disk is a QuotaExceededError in every browser. Same order as `writeFile`, which does
 * the work where there are no sync access handles.
 * @param {OpfsPath} path
 * @param {ArrayBuffer|Blob} data
 * @returns {Promise<number>} bytes written
 */
export function writeSync(path, data) {
  return inTurn(path, async (segs) => {
    const bytes = data instanceof ArrayBuffer ? data.byteLength : data.size;
    const name = segs[segs.length - 1];
    const parent = await dir(segs.slice(0, -1), { create: true });
    const tmp = await parent.getFileHandle(`${name}.tmp`, { create: true });
    if (typeof /** @type {any} */ (tmp).createSyncAccessHandle !== 'function') {
      await parent.removeEntry(tmp.name);
      await writeFileNow(segs, data);
      return bytes;
    }
    try {
      const h = await openHandle(tmp, 'readwrite', OPEN_WAIT_MS);
      try {
        onDisk(() => h.truncate(0));
        for (let at = 0; at < bytes; at += BLOCK) {
          const n = Math.min(BLOCK, bytes - at);
          const block = data instanceof ArrayBuffer
            ? new Uint8Array(data, at, n) : new Uint8Array(await data.slice(at, at + n).arrayBuffer());
          onDisk(() => h.write(block, { at }), n);
        }
        onDisk(() => h.flush());
      } finally {
        h.close();
      }
      await /** @type {any} */ (tmp).move(parent, name);
    } catch (e) {
      await parent.removeEntry(tmp.name).catch(() => {});
      throw e;
    }
    return bytes;
  });
}

/**
 * Run `write` after the earlier writes of the same path.
 * @template T
 * @param {OpfsPath} path
 * @param {(segs: string[]) => Promise<T>} write
 * @returns {Promise<T>}
 */
function inTurn(path, write) {
  let segs;
  try {
    segs = segments(path);
    if (!segs.length) throw new TypeError('a file path needs at least one segment');
  } catch (e) {
    return Promise.reject(e);
  }
  const key = segs.join('/');
  const prev = writeChains.get(key) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(() => write(segs));
  const tail = run.catch(() => {});
  writeChains.set(key, tail);
  tail.then(() => { if (writeChains.get(key) === tail) writeChains.delete(key); });
  return run;
}

/** @type {Map<string, Promise<unknown>>} */
const writeChains = new Map();

/**
 * @param {string[]} segs
 * @param {BufferSource|Blob|string} data
 */
async function writeFileNow(segs, data) {
  const parent = await dir(segs.slice(0, -1), { create: true });
  const name = segs[segs.length - 1];
  const canMove = typeof globalThis.FileSystemFileHandle === 'function'
    && typeof globalThis.FileSystemFileHandle.prototype.move === 'function';
  if (!canMove) {
    const fh = await parent.getFileHandle(name, { create: true });
    await writeWhole(fh, data);
    return;
  }
  const tmpName = `${name}.tmp`;
  const tmp = await parent.getFileHandle(tmpName, { create: true });
  try {
    await writeWhole(tmp, data);
    await tmp.move(parent, name);
  } catch (e) {
    await parent.removeEntry(tmpName).catch(() => {});
    throw e;
  }
}

/**
 * @param {FileSystemFileHandle} fh
 * @param {BufferSource|Blob|string} data
 */
async function writeWhole(fh, data) {
  const w = await fh.createWritable({ keepExistingData: false });
  try {
    await w.write(data);
    await w.close();
  } catch (e) {
    await w.abort().catch(() => {});
    throw e;
  }
}

/**
 * Parsed JSON content, or `null` when the file (or a parent directory) does not exist.
 * @param {OpfsPath} path
 * @returns {Promise<any>}
 */
export async function readJson(path) {
  let buf;
  try {
    buf = await readFile(path);
  } catch (e) {
    if (isNotFound(e)) return null;
    throw e;
  }
  return JSON.parse(new TextDecoder().decode(buf));
}

/**
 * Write `obj` as JSON (atomically, see writeFile).
 * @param {OpfsPath} path
 * @param {any} obj
 * @returns {Promise<void>}
 */
export function writeJson(path, obj) {
  return writeFile(path, JSON.stringify(obj));
}

/**
 * Whether a file or directory exists at `path` (the root always exists).
 * @param {OpfsPath} path
 * @returns {Promise<boolean>}
 */
export async function exists(path) {
  return (await kindOf(path)) !== null;
}

/**
 * @param {OpfsPath} path
 * @returns {Promise<'file'|'directory'|null>}
 */
async function kindOf(path) {
  const segs = segments(path);
  if (!segs.length) return 'directory';
  let parent;
  try {
    parent = await dir(segs.slice(0, -1));
  } catch (e) {
    if (isNotFound(e)) return null;
    throw e;
  }
  const name = segs[segs.length - 1];
  for (const [kind, get] of /** @type {const} */ ([['file', 'getFileHandle'], ['directory', 'getDirectoryHandle']])) {
    try {
      await parent[get](name);
      return kind;
    } catch (e) {
      if (!isNotFound(e)) throw e;
    }
  }
  return null;
}

/**
 * Remove a file or directory. Returns false when nothing was there. A non-empty directory needs
 * `recursive: true`. Throws NoModificationAllowedError while a sync access handle holds a file in it.
 * @param {OpfsPath} path
 * @param {{ recursive?: boolean }} [opts]
 * @returns {Promise<boolean>}
 */
export async function remove(path, { recursive = false } = {}) {
  const segs = segments(path);
  if (!segs.length) throw new TypeError('refusing to remove the storage root');
  let parent;
  try {
    parent = await dir(segs.slice(0, -1));
  } catch (e) {
    if (isNotFound(e)) return false;
    throw e;
  }
  try {
    await parent.removeEntry(segs[segs.length - 1], { recursive });
    return true;
  } catch (e) {
    if (isNotFound(e)) return false;
    throw e;
  }
}

/**
 * Entries of a directory, sorted by name: `{name, kind, size?}` (size for files). A missing directory
 * gives `[]`.
 * @param {OpfsPath} path
 * @returns {Promise<{ name: string, kind: 'file'|'directory', size?: number }[]>}
 */
export async function list(path) {
  let d;
  try {
    d = await dir(path);
  } catch (e) {
    if (isNotFound(e)) return [];
    throw e;
  }
  /** @type {{ name: string, kind: 'file'|'directory', size?: number }[]} */
  const out = [];
  for await (const [name, handle] of /** @type {any} */ (d).entries()) {
    if (handle.kind === 'file') {
      let size;
      try {
        size = (await handle.getFile()).size;
      } catch {
        size = undefined;
      }
      out.push(size === undefined ? { name, kind: 'file' } : { name, kind: 'file', size });
    } else {
      out.push({ name, kind: 'directory' });
    }
  }
  out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return out;
}

/**
 * Remove what an earlier page left unfinished: every `*.tmp` file, and the files of `export/`. Only files that are older
 * than this page go, so it may run beside the first writes.
 * @returns {Promise<void>}
 */
export async function removeLeftovers() {
  const started = performance.timeOrigin;
  /** @param {FileSystemDirectoryHandle} d @param {boolean} all */
  const sweep = async (d, all) => {
    for await (const [name, handle] of /** @type {any} */ (d).entries()) {
      if (handle.kind === 'directory') await sweep(handle, all || name === 'export');
      else if ((all || name.endsWith('.tmp')) && (await handle.getFile()).lastModified < started) await d.removeEntry(name);
    }
  };
  await sweep(await root(), false);
}

/**
 * Size of a file in bytes, or null when it does not exist (or is a directory).
 * @param {OpfsPath} path
 * @returns {Promise<number|null>}
 */
export async function fileSize(path) {
  try {
    const fh = await fileHandle(path);
    return (await fh.getFile()).size;
  } catch (e) {
    if (isNotFound(e)) return null;
    throw e;
  }
}

/**
 * Total bytes of every file below a directory (0 when it does not exist).
 * @param {OpfsPath} path
 * @returns {Promise<number>}
 */
export async function dirSize(path) {
  let total = 0;
  for (const e of await list(path)) {
    if (e.kind === 'file') total += e.size ?? 0;
    else total += await dirSize([...segments(path), e.name]);
  }
  return total;
}

/**
 * `navigator.storage.estimate()`.
 * @returns {Promise<{ usage: number, quota: number }>}
 */
export async function usage() {
  const est = await globalThis.navigator?.storage?.estimate?.();
  return { usage: est?.usage ?? 0, quota: est?.quota ?? 0 };
}

/**
 * Ask for persistent storage (`navigator.storage.persist()`); true when granted or already persisted.
 * @returns {Promise<boolean>}
 */
export async function persist() {
  const storage = globalThis.navigator?.storage;
  if (!storage) return false;
  try {
    if (await storage.persisted?.()) return true;
    return (await storage.persist?.()) === true;
  } catch {
    return false;
  }
}

/**
 * Worker-only: open a sync access handle. `mode: 'readwrite'` (the default, exclusive) is for
 * writers; readers pass `mode: 'read-only'` so several can coexist (§0.2). `create` creates the
 * file and its parent directories. A file that is open elsewhere is tried again for `waitMs`: another
 * reader, or a worker that has just ended. The caller must close the handle (prefer `withSync`).
 * @param {OpfsPath} path
 * @param {{ create?: boolean, mode?: SyncMode, waitMs?: number }} [opts]
 * @returns {Promise<FileSystemSyncAccessHandle>}
 */
export async function openSync(path, { create = false, mode = 'readwrite', waitMs = OPEN_WAIT_MS } = {}) {
  const fh = await fileHandle(path, { create });
  if (typeof /** @type {any} */ (fh).createSyncAccessHandle !== 'function') {
    throw new Error('createSyncAccessHandle is only available in dedicated workers');
  }
  return openHandle(fh, mode, waitMs);
}

/** @param {FileSystemFileHandle} fh @param {SyncMode} mode @param {number} waitMs @returns {Promise<FileSystemSyncAccessHandle>} */
async function openHandle(fh, mode, waitMs) {
  const until = performance.now() + waitMs;
  for (;;) {
    try {
      return await /** @type {any} */ (fh).createSyncAccessHandle({ mode });
    } catch (e) {
      const busy = ['NoModificationAllowedError', 'InvalidStateError'].includes(/** @type {any} */ (e)?.name);
      if (!busy || performance.now() >= until) throw e;
      await new Promise((r) => setTimeout(r, OPEN_RETRY_MS));
    }
  }
}

/**
 * Worker-only: open a sync access handle, run `fn(handle)` and close the handle in `finally`
 * (also when `fn` throws). Returns what `fn` returns.
 * @template T
 * @param {OpfsPath} path
 * @param {{ create?: boolean, mode?: SyncMode, waitMs?: number }} opts
 * @param {(handle: FileSystemSyncAccessHandle) => T|Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withSync(path, opts, fn) {
  const h = await openSync(path, opts);
  try {
    return await fn(h);
  } finally {
    h.close();
  }
}

/**
 * A model file of the Mixer, in the folder `models/` at the OPFS root, or null. For reading only: the Mixer owns it.
 * @param {string} name
 * @returns {Promise<File|null>}
 */
export async function mixerCopy(name) {
  try {
    const models = await (await navigator.storage.getDirectory()).getDirectoryHandle('models');
    return await (await models.getFileHandle(name)).getFile();
  } catch (e) {
    if (isNotFound(e)) return null;
    throw e;
  }
}

/**
 * What else to do about a full disk: the Mixer keeps its last mix, which nothing in Session Musician removes. Empty when there
 * is none. On the main thread only.
 */
export function mixerSpace() {
  try {
    return localStorage.getItem('equalization.mix') ? ' The last mix in the Mixer takes space too. After a reload, “Remove” there deletes it.' : '';
  } catch {
    return ''; // site data is blocked
  }
}

/**
 * The real OPFS as the adapter `ensureModel` takes (injectable for unit tests).
 * @type {OpfsAdapter}
 */
export const opfsAdapter = Object.freeze({ readJson, writeJson, remove, fileSize, openSync, mixerCopy });
