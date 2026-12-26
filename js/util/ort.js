// ONNX Runtime Web with its WebAssembly binary, for every thread that runs a model (ARCHITECTURE.md §1, §2.7).
//
// Two builds (ORT_BUILDS): 'webgpu', the default, runs models on the GPU and on the processor; 'wasm' is the plain
// processor build for phones and tablets, without the asyncify code that takes WebKit's compiler more than 1 GB (§5.4).
//
// The entry modules and their Emscripten glue are vendored under ORT_DIR, because a cross-origin import() cannot carry
// integrity. The binaries are not: static hosts cap a file at 25 MiB (Cloudflare does) and the default one has
// 28.7 MB, so both are fetched at run time and handed to ORT as `env.wasm.wasmBinary`, pinned by
// js/contracts/ort-wasm.json:
// - source 'hf' (the app): jsDelivr, then unpkg, each under Subresource Integrity, without credentials or referrer;
// - source 'local' (dev and tests, the same switch as the models): `/_models/<package>@<version>/<file>`, the mirror
//   that tools/fetch-models.py fills and tools/serve.py serves, under the same integrity.
// A changed copy fails the integrity check and never runs. ORT then fetches nothing itself, and its pthread workers
// receive the compiled module from it. Never point `env.wasm.wasmPaths` at a CDN instead: ORT would then import its
// glue cross-origin, where no integrity applies.
//
// Pure module: browser globals are read only inside the functions.

import ORT_WASM from '../contracts/ort-wasm.json' with { type: 'json' };
import { ORT_DIR, appUrl } from '../contracts/constants.js';

export { ORT_WASM };

/** @param {string} hex */
function hexToBase64(hex) {
  let bin = '';
  for (let i = 0; i < hex.length; i += 2) bin += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
  return btoa(bin);
}

/**
 * @param {string} entry the vendored module that starts the build
 * @param {{ file: string, bytes: number, sha256: string, urls: string[] }} pin its binary
 */
const buildOf = (entry, { file, bytes, sha256, urls }) => Object.freeze({
  entry, bytes, urls,
  /** Subresource Integrity metadata of the binary: `sha256-<base64>`. */
  integrity: `sha256-${hexToBase64(sha256)}`,
  /** Path of the binary below `$S/models` and below `/_models/` (tools/fetch-models.py writes the same path). */
  localPath: `${ORT_WASM.package}@${ORT_WASM.version}/${file}`,
});

/** @typedef {'webgpu'|'wasm'} OrtBuild */
/** @type {Readonly<Record<OrtBuild, ReturnType<typeof buildOf>>>} */
export const ORT_BUILDS = Object.freeze({
  webgpu: buildOf('ort.webgpu.min.mjs', ORT_WASM),
  wasm: buildOf('ort.wasm.min.mjs', ORT_WASM.builds.wasm),
});

/** @param {OrtBuild} build */
function pinOf(build) {
  if (!Object.hasOwn(ORT_BUILDS, build)) throw new TypeError(`unknown ORT build: ${String(build)}`);
  return ORT_BUILDS[build];
}

/**
 * Where a build's binary is fetched from, in order.
 * @param {'hf'|'local'} [source] the model source (js/contracts/models.js modelSource())
 * @param {string} [origin] defaults to `location.origin` of the calling window or worker
 * @param {OrtBuild} [build]
 * @returns {string[]}
 */
export function ortWasmUrls(source = 'hf', origin = globalThis.location?.origin, build = 'webgpu') {
  const { urls, localPath } = pinOf(build);
  if (source === 'hf') return [...urls];
  if (source === 'local') {
    if (!origin || origin === 'null') throw new Error('ortWasmUrls(local): no origin available; pass one explicitly');
    return [`${origin}/_models/${localPath}`];
  }
  throw new TypeError(`unknown model source: ${String(source)}`);
}

/**
 * Fetch a build's binary from the first URL that answers with bytes matching the integrity.
 * @param {{ source?: 'hf'|'local', origin?: string, build?: OrtBuild }} [opts]
 * @returns {Promise<ArrayBuffer>}
 */
export async function fetchOrtWasm({ source = 'hf', origin, build = 'webgpu' } = {}) {
  const urls = ortWasmUrls(source, origin, build);
  const failures = [];
  for (const url of urls) {
    try {
      // `fetch` is looked up on every call, so a test that wraps self.fetch sees these requests too.
      const res = await fetch(url, {
        mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer', integrity: pinOf(build).integrity,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.arrayBuffer();
    } catch (e) {
      failures.push(`${url}: ${/** @type {any} */ (e)?.message ?? e}`);
    }
  }
  const hint = source === 'local' ? ' (run tools/fetch-models.py to add it to the local mirror)' : '';
  throw new Error(`ONNX Runtime's WebAssembly binary could not be loaded${hint}: ${failures.join('; ')}`);
}

/** @type {number|null} the largest heap of this realm in 64 KiB pages */
let heapPages = null;

/**
 * Give the WebAssembly heap that ORT makes in this realm a hard maximum. Its glue always asks for 65,536 pages (4 GiB),
 * which an iPhone may refuse, and has no option for less. A run that needs more than `pages` then throws
 * (`std::bad_alloc`), where a phone would end the page.
 * @param {number} pages
 */
function limitHeap(pages) {
  if (!Number.isInteger(pages) || pages < 1) throw new RangeError(`importOrt: maxPages must be a positive integer, got ${pages}`);
  if (heapPages === null) {
    WebAssembly.Memory = new Proxy(WebAssembly.Memory, {
      construct: (Memory, [d]) => new Memory(d.shared && d.maximum > heapPages ? { ...d, maximum: heapPages } : d),
    });
  }
  heapPages = pages;
}

/** @type {Map<string, Promise<any>>} one import per source, build and realm */
const loads = new Map();

/**
 * Import a vendored ORT entry and fetch its binary in parallel, then give ORT the binary. The caller sets
 * `env.wasm.numThreads`, `proxy` and `logLevel` before the first session. A second call in the same
 * realm returns the same module without fetching again; a failed load is forgotten, so a later call retries.
 * @param {{ source?: 'hf'|'local', build?: OrtBuild, maxPages?: number|null }} [opts] `maxPages` limits the heap of
 *   this realm (window or worker) and counts until the first session exists; null changes nothing. ORT keeps
 *   the memory of a run that ended in `std::bad_alloc`, even after `session.release()`, so end the worker before you try
 *   a smaller model
 * @returns {Promise<any>} the ORT module namespace
 */
export function importOrt({ source = 'hf', build = 'webgpu', maxPages = null } = {}) {
  const { entry } = pinOf(build);
  if (maxPages !== null) limitHeap(maxPages);
  const key = `${source} ${build}`;
  let p = loads.get(key);
  if (!p) {
    p = Promise.all([import(appUrl(`${ORT_DIR}${entry}`)), fetchOrtWasm({ source, build })]).then(([ort, wasm]) => {
      ort.env.wasm.wasmBinary = wasm;
      return ort;
    });
    p.catch(() => { if (loads.get(key) === p) loads.delete(key); });
    loads.set(key, p);
  }
  return p;
}
