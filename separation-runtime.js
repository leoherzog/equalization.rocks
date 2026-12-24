// ONNX Runtime Web for the separation worker: the WebGPU probe, loading the vendored ORT entry with its WASM binary
// from a CDN under Subresource Integrity, session creation, and the GPUDevice that ORT ends up using. Importing it
// touches no browser global; only its functions do.
// The probe, the ORT setup and the session options match js/separation/backend.js, except that this file must work
// without cross-origin isolation, on one thread; change both together.

/**
 * Adapter and device minimum of `maxStorageBufferBindingSize` and `maxBufferSize`, against WebGPU's default binding of
 * 128 MiB: HTDemucs' attention Softmax input is 231 MB.
 */
export const MIN_GPU_BUFFER = 256 * 2 ** 20;

// The entry and its glue are vendored, because a cross-origin import() cannot carry integrity. On one thread the entry
// imports the glue from next to its own URL.
const ORT_URL = new URL('vendor/onnxruntime-web/1.31.1/ort.webgpu.min.mjs', import.meta.url).href;

/**
 * The 28.7 MB WASM binary that goes with the vendored glue. Cloudflare Pages caps assets at 25 MiB, so it comes from a
 * CDN, and the integrity check means a changed copy can never run in this origin.
 */
export const ORT_WASM = Object.freeze({
  urls: [
    'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort-wasm-simd-threaded.asyncify.wasm',
    'https://unpkg.com/onnxruntime-web@1.31.1/dist/ort-wasm-simd-threaded.asyncify.wasm',
  ],
  integrity: 'sha256-yjGelTnNDx4pHPVgdHYBIerzllD12/hLblLAf0spROw=',
});

// --- Probe ---

/**
 * Checks, before anything is downloaded, that this browser can run the model on a GPU. Never calls `requestDevice`
 * on the adapter: ORT requests its own adapter and asks it for its maximum limits.
 * @returns {Promise<{ok: true, adapter: {vendor: string, architecture: string, description: string}}
 *   | {ok: false, code: string, detail: string}>}
 */
export async function probe() {
  const gpu = globalThis.navigator?.gpu;
  if (typeof gpu?.requestAdapter !== 'function') return { ok: false, code: 'no-webgpu', detail: 'navigator.gpu is missing' };
  // ORT's glue allocates shared WebAssembly memory even on one thread, and a browser that is not cross-origin isolated
  // may refuse that.
  try {
    new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
  } catch (err) {
    return { ok: false, code: 'no-shared-memory', detail: describe(err) };
  }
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
 * Imports the vendored ORT and fetches its WASM binary in parallel, then configures ORT for this worker.
 * @param {{wasmUrl?: string}} [options] `wasmUrl` is a test override; it must still match the integrity
 * @returns {Promise<any>} the ORT module namespace
 */
export async function loadOrt({ wasmUrl } = {}) {
  const [ort, wasm] = await Promise.all([import(ORT_URL), fetchWasm(wasmUrl)]);
  ort.env.wasm.numThreads = 1; // not cross-origin isolated: no SharedArrayBuffer threads; explicit to skip ORT's warnings
  ort.env.wasm.proxy = false; // already in a worker, and the proxy cannot run WebGPU
  ort.env.wasm.wasmBinary = wasm; // an ArrayBuffer, so ORT fetches nothing itself
  ort.env.logLevel = 'error';
  return ort;
}

/**
 * Fetches the WASM binary from the first URL that answers with bytes matching the integrity. Never set ORT's
 * `wasmPaths` to a CDN instead: ORT would then import its glue cross-origin, where no integrity applies.
 * @param {string} [url] test override, resolved against the worker's URL
 * @returns {Promise<ArrayBuffer>}
 */
async function fetchWasm(url) {
  const urls = url ? [new URL(url, globalThis.location?.href).href] : ORT_WASM.urls;
  let error = null;
  for (const u of urls) {
    try {
      const res = await fetch(u, { mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer', integrity: ORT_WASM.integrity });
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${u}`);
      return await res.arrayBuffer();
    } catch (err) {
      error = err;
    }
  }
  throw error;
}

/**
 * Creates the inference session on the WebGPU execution provider, given in object form so EP options reach it.
 * @param {any} ort
 * @param {Uint8Array} bytes
 * @returns {Promise<any>} an `ort.InferenceSession`
 */
export function createSession(ort, bytes) {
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
