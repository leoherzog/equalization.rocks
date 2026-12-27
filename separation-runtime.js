// ONNX Runtime Web for the separation worker: whether a song splits on the graphics processor or on the processor,
// loading the vendored ORT entry with its WASM binary from a CDN under Subresource Integrity, session creation, and the
// GPUDevice that ORT ends up using. Importing it touches no browser global; only its functions do.
// The probe, the ORT setup and the session options match js/separation/backend.js and js/util/ort.js, except that this
// file must work without cross-origin isolation, on one thread, and without JSON modules; change them together.

import { rewriteLight } from './shared/onnx-rewrite.js';

/**
 * Adapter and device minimum of `maxStorageBufferBindingSize` and `maxBufferSize`, against WebGPU's default binding of
 * 128 MiB: HTDemucs' attention Softmax input is 231 MB.
 */
export const MIN_GPU_BUFFER = 256 * 2 ** 20;

const CDNS = ['https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/', 'https://unpkg.com/onnxruntime-web@1.31.1/dist/'];
const build = (entry, file, integrity) => Object.freeze({
  // The entry and its glue are vendored, because a cross-origin import() cannot carry integrity. The entry imports the
  // glue from next to its own URL.
  entry: new URL(`vendor/onnxruntime-web/1.31.1/${entry}`, import.meta.url).href,
  urls: CDNS.map((cdn) => cdn + file),
  integrity,
});

/**
 * ONNX Runtime's two builds with the WASM binaries that go with the vendored glue: `webgpu` (28.7 MB), and `wasm`
 * (14.8 MB), which runs on the processor only and is without the code that takes WebKit's compiler more than 1 GB.
 * Cloudflare Pages caps assets at 25 MiB, so both binaries come from a CDN, and the integrity check means a changed copy
 * can never run in this origin.
 */
export const ORT_BUILDS = Object.freeze({
  webgpu: build('ort.webgpu.min.mjs', 'ort-wasm-simd-threaded.asyncify.wasm', 'sha256-yjGelTnNDx4pHPVgdHYBIerzllD12/hLblLAf0spROw='),
  wasm: build('ort.wasm.min.mjs', 'ort-wasm-simd-threaded.wasm', 'sha256-S4hMIDsPpI0Fe+MzLGVRP/hao8W93WlGrMD6t+zaAB0='),
});

// --- The way to split ---

/** ORT's glue allocates shared memory even on one thread, and a browser that is not cross-origin isolated may refuse that. */
function sharedMemoryError() {
  try {
    new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
    return null;
  } catch (err) {
    return describe(err);
  }
}

/**
 * The way that this device splits a song: `light: false` is HTDemucs-6s on the graphics processor, for computers with an
 * adapter that can hold it. Every other device runs the same model on the processor, with a rewritten graph that needs a
 * third of the memory (shared/onnx-rewrite.js), on `threads` threads and in a heap of at most `maxPages` pages of 64 KiB.
 * @param {{ cores: number, limits: { light: boolean, threads: number|null, maxPages: number|null } }} device shared/device.js
 * @param {{ gpu?: boolean }} [o] `gpu: false` for a song that only the processor can split
 * @returns {Promise<{light: false} | {light: true, threads: number, maxPages: number|null} | {code: string, detail: string}>}
 *   `code` says why it cannot split at all.
 */
export async function splitWay({ cores, limits }, { gpu = true } = {}) {
  const refused = sharedMemoryError();
  if (refused) return { code: 'no-shared-memory', detail: refused };
  if (gpu && !limits.light && (await probe()).ok) return { light: false };
  return { light: true, threads: limits.threads ?? Math.min(4, cores), maxPages: limits.maxPages };
}

/**
 * Checks, before anything is downloaded, that this browser can run the model on a GPU. Never calls `requestDevice`
 * on the adapter: ORT requests its own adapter and asks it for its maximum limits.
 * @returns {Promise<{ok: true, adapter: {vendor: string, architecture: string, description: string}}
 *   | {ok: false, code: string, detail: string}>}
 */
export async function probe() {
  const gpu = globalThis.navigator?.gpu;
  if (typeof gpu?.requestAdapter !== 'function') return { ok: false, code: 'no-webgpu', detail: 'navigator.gpu is missing' };
  const refused = sharedMemoryError();
  if (refused) return { ok: false, code: 'no-shared-memory', detail: refused };
  let adapter = null;
  let detail = 'requestAdapter() returned null';
  try {
    adapter = await gpu.requestAdapter();
  } catch (err) {
    detail = describe(err);
  }
  if (!adapter) return { ok: false, code: 'no-adapter', detail };
  const info = adapter.info ?? {};
  const about = {
    vendor: String(info.vendor ?? ''),
    architecture: String(info.architecture ?? ''),
    description: String(info.description ?? ''),
  };
  if (info.isFallbackAdapter === true || adapter.isFallbackAdapter === true) {
    return { ok: false, code: 'fallback-adapter', detail: `fallback adapter ${JSON.stringify(about)}` };
  }
  const { maxStorageBufferBindingSize, maxBufferSize } = adapter.limits;
  if (!(maxStorageBufferBindingSize >= MIN_GPU_BUFFER && maxBufferSize >= MIN_GPU_BUFFER)) {
    return {
      ok: false, code: 'gpu-limits',
      detail: `adapter limits maxStorageBufferBindingSize ${maxStorageBufferBindingSize}, maxBufferSize ${maxBufferSize}, need ${MIN_GPU_BUFFER}`,
    };
  }
  return { ok: true, adapter: about };
}

// --- Runtime ---

/**
 * Gives the heap that ORT makes in this worker a hard maximum. Its glue always asks for 65,536 pages (4 GiB), which an
 * iPhone may refuse, and has no option for less. A run that needs more then throws, where a phone would end the page.
 */
function limitHeap(maxPages) {
  WebAssembly.Memory = new Proxy(WebAssembly.Memory, {
    construct: (Memory, [d]) => new Memory(d.shared && d.maximum > maxPages ? { ...d, maximum: maxPages } : d),
  });
}

/**
 * Imports the vendored ORT and fetches its WASM binary in parallel, then configures ORT for this worker.
 * @param {{build?: 'webgpu'|'wasm', threads?: number, maxPages?: number|null, wasmUrl?: string}} [options] More than one
 *   thread needs cross-origin isolation. `wasmUrl` is a test override; it must still match the integrity
 * @returns {Promise<any>} the ORT module namespace
 */
export async function loadOrt({ build: name = 'webgpu', threads = 1, maxPages = null, wasmUrl } = {}) {
  const { entry, urls, integrity } = ORT_BUILDS[name];
  if (maxPages !== null) limitHeap(maxPages);
  const [ort, wasm] = await Promise.all([import(entry), fetchWasm(wasmUrl ? [wasmUrl] : urls, integrity)]);
  ort.env.wasm.numThreads = globalThis.crossOriginIsolated ? threads : 1; // explicit to skip ORT's warnings
  ort.env.wasm.proxy = false; // already in a worker, and the proxy cannot run WebGPU
  ort.env.wasm.wasmBinary = wasm; // an ArrayBuffer, so ORT fetches nothing itself
  ort.env.logLevel = 'error';
  return ort;
}

/**
 * Fetches the WASM binary from the first URL that answers with bytes matching the integrity. Never set ORT's
 * `wasmPaths` to a CDN instead: ORT would then import its glue cross-origin, where no integrity applies.
 * @param {string[]} urls resolved against the worker's URL
 * @param {string} integrity
 * @returns {Promise<ArrayBuffer>}
 */
async function fetchWasm(urls, integrity) {
  let error = null;
  for (const url of urls) {
    try {
      const res = await fetch(url, { mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer', integrity });
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      return await res.arrayBuffer();
    } catch (err) {
      error = err;
    }
  }
  throw error;
}

/**
 * Creates the inference session: on the WebGPU execution provider, given in object form so EP options reach it, or with
 * `light` on the processor, with the rewritten graph. ORT copies the weights out of `bytes`.
 * @param {any} ort
 * @param {Uint8Array} bytes
 * @param {{light?: boolean}} [options]
 * @returns {Promise<any>} an `ort.InferenceSession`
 */
export function createSession(ort, bytes, { light = false } = {}) {
  if (light) {
    const { proto, externalData } = rewriteLight(bytes, { attention: true });
    return ort.InferenceSession.create(proto, {
      executionProviders: ['wasm'],
      executionMode: 'parallel', // keeps the planner from holding buffers for later tensors, as the rewritten graph does
      interOpNumThreads: 1,
      graphOptimizationLevel: 'all',
      externalData,
      logSeverityLevel: 3,
    });
  }
  return ort.InferenceSession.create(bytes, {
    executionProviders: [{ name: 'webgpu' }],
    graphOptimizationLevel: 'disabled', // graph already folded offline; avoids ORT-web's optimizer memory spike
    enableGraphCapture: false,
    logSeverityLevel: 3,
  });
}

/**
 * The GPUDevice that ORT's WebGPU backend created for its session, or null where ORT does not expose it.
 * @param {any} ort
 * @returns {Promise<GPUDevice|null>}
 */
export async function ortDevice(ort) {
  try {
    return (await ort.env.webgpu?.device) ?? null;
  } catch {
    return null;
  }
}

function describe(err) {
  return `${err?.name ?? 'Error'}: ${err?.message ?? err}`;
}
