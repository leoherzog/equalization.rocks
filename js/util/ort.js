// ONNX Runtime Web with its WebAssembly binary, for every thread that runs a model (ARCHITECTURE.md §1, §2.7).
//
// The entry module and its Emscripten glue are vendored under ORT_DIR, because a cross-origin import() cannot carry
// integrity. The 28.7 MB binary is not: static hosts cap a file at 25 MiB (Cloudflare does), so it is fetched at run
// time and handed to ORT as `env.wasm.wasmBinary`, pinned by js/contracts/ort-wasm.json:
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

/** Subresource Integrity metadata of the binary: `sha256-<base64>`. */
export const ORT_WASM_INTEGRITY = `sha256-${hexToBase64(ORT_WASM.sha256)}`;

/** Path of the binary below `$S/models` and below `/_models/` (tools/fetch-models.py writes the same path). */
export const ORT_WASM_LOCAL_PATH = `${ORT_WASM.package}@${ORT_WASM.version}/${ORT_WASM.file}`;

/**
 * Where the binary is fetched from, in order.
 * @param {'hf'|'local'} [source] the model source (js/contracts/models.js modelSource())
 * @param {string} [origin] defaults to `location.origin` of the calling window or worker
 * @returns {string[]}
 */
export function ortWasmUrls(source = 'hf', origin = globalThis.location?.origin) {
  if (source === 'hf') return [...ORT_WASM.urls];
  if (source === 'local') {
    if (!origin || origin === 'null') throw new Error('ortWasmUrls(local): no origin available; pass one explicitly');
    return [`${origin}/_models/${ORT_WASM_LOCAL_PATH}`];
  }
  throw new TypeError(`unknown model source: ${String(source)}`);
}

/**
 * Fetch the binary from the first URL that answers with bytes matching the integrity.
 * @param {{ source?: 'hf'|'local', origin?: string }} [opts]
 * @returns {Promise<ArrayBuffer>}
 */
export async function fetchOrtWasm({ source = 'hf', origin } = {}) {
  const urls = ortWasmUrls(source, origin);
  const failures = [];
  for (const url of urls) {
    try {
      // `fetch` is looked up on every call, so a test that wraps self.fetch sees these requests too.
      const res = await fetch(url, {
        mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer', integrity: ORT_WASM_INTEGRITY,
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

/** @type {Map<string, Promise<any>>} one import per source and realm */
const loads = new Map();

/**
 * Import the vendored ORT entry and fetch its binary in parallel, then give ORT the binary. The caller sets
 * `env.wasm.numThreads`, `proxy` and `logLevel` before the first session, as before. A second call in the same
 * realm returns the same module without fetching again; a failed load is forgotten, so a later call retries.
 * @param {{ source?: 'hf'|'local' }} [opts]
 * @returns {Promise<any>} the ORT module namespace
 */
export function importOrt({ source = 'hf' } = {}) {
  let p = loads.get(source);
  if (!p) {
    p = Promise.all([import(appUrl(`${ORT_DIR}ort.webgpu.min.mjs`)), fetchOrtWasm({ source })]).then(([ort, wasm]) => {
      ort.env.wasm.wasmBinary = wasm;
      return ort;
    });
    p.catch(() => { if (loads.get(source) === p) loads.delete(source); });
    loads.set(source, p);
  }
  return p;
}
