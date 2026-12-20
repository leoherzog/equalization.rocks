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
// Sync access handles exist only in dedicated workers: `openSync` and `withSync` are worker-only.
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
 * The OPFS operations ensureModel needs, so unit tests can pass an in-memory fake (§12 S1).
 * @typedef {{ readJson(path: OpfsPath): Promise<any>, writeJson(path: OpfsPath, obj: any): Promise<void>,
 *             remove(path: OpfsPath, opts?: { recursive?: boolean }): Promise<boolean>,
 *             fileSize(path: OpfsPath): Promise<number|null>,
 *             openSync(path: OpfsPath, opts?: { create?: boolean, mode?: SyncMode }): Promise<SyncHandle> }} OpfsAdapter
 */

/** @type {Promise<FileSystemDirectoryHandle>|null} */
let rootPromise = null;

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
 * Whole file as an ArrayBuffer. Throws NotFoundError when it does not exist.
 * @param {OpfsPath} path
 * @returns {Promise<ArrayBuffer>}
 */
export async function readFile(path) {
  const fh = await fileHandle(path);
  return (await fh.getFile()).arrayBuffer();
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
export function writeFile(path, data) {
  let segs;
  try {
    segs = segments(path);
    if (!segs.length) throw new TypeError('a file path needs at least one segment');
  } catch (e) {
    return Promise.reject(e);
  }
  const key = segs.join('/');
  const prev = writeChains.get(key) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(() => writeFileNow(segs, data));
  const tail = run.catch(() => {});
  writeChains.set(key, tail);
  tail.then(() => { if (writeChains.get(key) === tail) writeChains.delete(key); });
  return run;
}

/** @type {Map<string, Promise<void>>} */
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
 * file and its parent directories. The caller must close the handle (prefer `withSync`).
 * @param {OpfsPath} path
 * @param {{ create?: boolean, mode?: SyncMode }} [opts]
 * @returns {Promise<FileSystemSyncAccessHandle>}
 */
export async function openSync(path, { create = false, mode = 'readwrite' } = {}) {
  const fh = await fileHandle(path, { create });
  if (typeof /** @type {any} */ (fh).createSyncAccessHandle !== 'function') {
    throw new Error('createSyncAccessHandle is only available in dedicated workers');
  }
  return /** @type {any} */ (fh).createSyncAccessHandle({ mode });
}

/**
 * Worker-only: open a sync access handle, run `fn(handle)` and close the handle in `finally`
 * (also when `fn` throws). Returns what `fn` returns.
 * @template T
 * @param {OpfsPath} path
 * @param {{ create?: boolean, mode?: SyncMode }} opts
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
 * The real OPFS as the adapter `ensureModel` takes (§12 S1: injectable for unit tests).
 * @type {OpfsAdapter}
 */
export const opfsAdapter = Object.freeze({ readJson, writeJson, remove, fileSize, openSync });
