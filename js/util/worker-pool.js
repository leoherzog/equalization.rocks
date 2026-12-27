// Lazily created, shared worker RPC clients (ARCHITECTURE.md §2.2).
//
// Lifetimes:
// - `separation` and `analysis` live for ONE job (an import, a repair, a regrid, a self-test or one
//   benchmark row). The job owner calls `terminateWorker(name)` afterwards (or `freshWorker(name)`
//   before), because ORT fixes its WASM thread count once per worker (a second initializeWebAssembly()
//   throws; numThreads is read once) and WebAssembly memory never shrinks (HTDemucs on WASM grows the
//   heap to 2.4 GB). Jobs that need these workers run one at a time (the import pipeline's queue).
// - `import` does the work of both on a phone or tablet, in one heap. It lives for one import, or on iOS before
//   Safari 27.3 for the page, because there an ended worker may keep its memory (js/import/pipeline.js).
// - `song-file` lives for one file that is saved or opened (js/ui/song-file-view.js).
// - `io` and `follower` live for the page.
// At most one instance of each name exists at a time.
// Pure module: `Worker` is touched only inside getWorker().

import { createRpcClient } from './rpc.js';
import { WORKER } from '../contracts/messages.js';

/** @typedef {import('../contracts/types.js').RpcClient} RpcClient */
/** @typedef {import('../contracts/types.js').WorkerName} WorkerName */

const NAMES = new Set(Object.values(WORKER));

/** @type {Map<string, RpcClient>} */
const clients = new Map();

/** @type {((name: WorkerName, url: URL) => any) | null} */
let factory = null;

/** @param {string} name */
function assertName(name) {
  if (!NAMES.has(name)) throw new TypeError(`unknown worker name: ${String(name)} (expected one of ${[...NAMES].join(', ')})`);
}

/**
 * URL of `workers/<name>-worker.js`.
 * @param {WorkerName} name
 * @returns {URL}
 */
export function workerUrl(name) {
  assertName(name);
  return new URL(`../../workers/${name}-worker.js`, import.meta.url);
}

/**
 * The RPC client of the named worker, creating the module worker on first use (or after it was
 * terminated or failed to load).
 * @param {WorkerName} name
 * @returns {RpcClient}
 */
export function getWorker(name) {
  assertName(name);
  const existing = clients.get(name);
  if (existing && !existing.closed) return existing;
  existing?.terminate();
  const url = workerUrl(name);
  const worker = factory ? factory(name, url) : new Worker(url, { type: 'module', name });
  const client = createRpcClient(worker);
  clients.set(name, client);
  return client;
}

/**
 * Terminate the named worker if it exists; pending calls reject with an AbortError.
 * @param {WorkerName} name
 */
export function terminateWorker(name) {
  assertName(name);
  const client = clients.get(name);
  if (!client) return;
  clients.delete(name);
  client.terminate();
}

/**
 * Terminate and recreate: the start of every per-job use of `separation` and `analysis`.
 * @param {WorkerName} name
 * @returns {RpcClient}
 */
export function freshWorker(name) {
  terminateWorker(name);
  return getWorker(name);
}

/**
 * @param {WorkerName} name
 * @returns {boolean} true while an instance exists and has neither been terminated nor failed to load
 */
export function isAlive(name) {
  assertName(name);
  const client = clients.get(name);
  return !!client && !client.closed;
}

/**
 * Tests only: replace `new Worker(url, {type: 'module', name})` with `fn(name, url)`; pass null to restore.
 * @param {((name: WorkerName, url: URL) => any) | null} fn
 */
export function setWorkerFactory(fn) {
  factory = fn;
}
