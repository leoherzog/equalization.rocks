// Worker-side ONNX Runtime bootstrap and WebGPU checks for the separation worker
// (ARCHITECTURE.md §2.7, §5.2) [RT §1.3–1.4, §1.7; SEP §6].
//
// Not pure: it imports ORT and reads `navigator.gpu`, but only inside functions, so importing this
// module touches no browser global. Used only in a dedicated worker.
// The probe, the ORT setup and the session options match the Mixer's separation-runtime.js, which runs
// without cross-origin isolation, on one thread; change both together.

import { importOrt } from '../util/ort.js';
import { rewriteLight } from '../../shared/onnx-rewrite.js';
import { MIN_GPU_BUFFER, ORT_THREADS, WASM_OPT } from './policy.js';

/** @typedef {import('../contracts/types.js').AdapterInfo} AdapterInfo */
/** @typedef {{ maxStorageBufferBindingSize: number, maxBufferSize: number }} GpuLimits */

/** @type {Promise<any>|null} */
let ortPromise = null;
/** @type {number|null} */
let ortThreads = null;

/**
 * Import a vendored ORT build (default: native WebGPU EP plus multi-threaded WASM) with its binary from `source`
 * (js/util/ort.js: the CDN for 'hf', the local mirror for 'local') and set its environment:
 * `env.wasm.numThreads`, `proxy = false`, `logLevel = 'error'` (ORT prints warnings through
 * console.error) [RT §1.3]. ORT reads `numThreads` once per worker and
 * throws on a second WASM initialisation, so a second call with a different count throws
 * `Error('ORT already initialised with N threads')`; a caller that needs another count uses a fresh
 * worker (§2.2). A second call with the same count returns the same module.
 * @param {{ numThreads?: number, source?: 'hf'|'local', build?: import('../util/ort.js').OrtBuild, maxPages?: number|null }} [opts]
 * @returns {Promise<any>} the ORT module namespace
 */
export async function loadOrt({ numThreads = ORT_THREADS, source = 'hf', build = 'webgpu', maxPages = null } = {}) {
  if (!Number.isInteger(numThreads) || numThreads < 1) throw new RangeError(`loadOrt: numThreads must be a positive integer, got ${numThreads}`);
  if (ortThreads !== null) {
    if (ortThreads !== numThreads) throw new Error(`ORT already initialised with ${ortThreads} threads`);
    return /** @type {Promise<any>} */ (ortPromise);
  }
  if (globalThis.crossOriginIsolated !== true) {
    throw new Error('loadOrt: not cross-origin isolated, so ORT would run on one WASM thread (serve with COOP/COEP)');
  }
  ortThreads = numThreads;
  ortPromise = importOrt({ source, build, maxPages }).then((ort) => {
    ort.env.wasm.numThreads = numThreads;
    ort.env.wasm.proxy = false;
    ort.env.logLevel = 'error';
    return ort;
  });
  try {
    return await ortPromise;
  } catch (e) {
    ortThreads = null;
    ortPromise = null;
    throw e;
  }
}

/**
 * Probe WebGPU [SEP §6 item 3]: an adapter must exist, must not be a software fallback, and both
 * `maxStorageBufferBindingSize` and `maxBufferSize` must be ≥ MIN_GPU_BUFFER (HTDemucs' attention
 * Softmax input is 231 MB).
 * @returns {Promise<{ ok: boolean, reason: string, adapterInfo: AdapterInfo|null, limits: GpuLimits|null }>}
 */
export async function probeWebGpu() {
  const gpu = globalThis.navigator?.gpu;
  if (typeof gpu?.requestAdapter !== 'function') return { ok: false, reason: 'no-webgpu', adapterInfo: null, limits: null };
  let adapter = null;
  try {
    adapter = await gpu.requestAdapter();
  } catch (e) {
    return { ok: false, reason: `adapter-error: ${/** @type {any} */ (e)?.message ?? e}`, adapterInfo: null, limits: null };
  }
  if (!adapter) return { ok: false, reason: 'no-adapter', adapterInfo: null, limits: null };
  const info = adapter.info ?? {};
  const adapterInfo = {
    vendor: String(info.vendor ?? ''),
    architecture: String(info.architecture ?? ''),
    description: String(info.description ?? ''),
  };
  const limits = {
    maxStorageBufferBindingSize: Number(adapter.limits.maxStorageBufferBindingSize),
    maxBufferSize: Number(adapter.limits.maxBufferSize),
  };
  let reason = 'ok';
  if (info.isFallbackAdapter === true) reason = 'fallback-adapter';
  else if (!(limits.maxStorageBufferBindingSize >= MIN_GPU_BUFFER && limits.maxBufferSize >= MIN_GPU_BUFFER)) reason = 'adapter-limits';
  return { ok: reason === 'ok', reason, adapterInfo, limits };
}

/**
 * Limits of the GPUDevice that ORT's WebGPU EP really uses, read after the first WebGPU session
 * exists; null when the EP does not expose its device (§5.2 step 1).
 * @param {any} ort
 * @returns {Promise<GpuLimits|null>}
 */
export async function deviceLimits(ort) {
  let dev = null;
  try {
    dev = await ort?.env?.webgpu?.device;
  } catch {
    dev = null;
  }
  if (!dev?.limits) return null;
  return {
    maxStorageBufferBindingSize: Number(dev.limits.maxStorageBufferBindingSize),
    maxBufferSize: Number(dev.limits.maxBufferSize),
  };
}

/**
 * Whether device limits (from `deviceLimits`) are large enough; null limits count as unknown (true).
 * @param {GpuLimits|null} limits
 */
export function deviceLimitsOk(limits) {
  return !limits || (limits.maxStorageBufferBindingSize >= MIN_GPU_BUFFER && limits.maxBufferSize >= MIN_GPU_BUFFER);
}

/**
 * Create an inference session [RT §1.4]: the WebGPU EP as an object (`{name: 'webgpu'}`, so EP
 * options reach the native EP), graph capture off, ORT logging limited to errors.
 * @param {any} ort
 * @param {Uint8Array} bytes
 * @param {{ ep: 'webgpu'|'wasm', opt: 'disabled'|'basic'|'extended'|'all' }} o
 * @returns {Promise<any>} an `ort.InferenceSession`
 */
export function createSession(ort, bytes, { ep, opt }) {
  if (ep !== 'webgpu' && ep !== 'wasm') throw new TypeError(`createSession: unknown EP ${String(ep)}`);
  return ort.InferenceSession.create(bytes, {
    executionProviders: [ep === 'webgpu' ? { name: 'webgpu' } : 'wasm'],
    graphOptimizationLevel: opt,
    enableGraphCapture: false,
    logSeverityLevel: 3,
  });
}

/**
 * Create the session of the light profile (§5.4): the rewritten model on the plain runtime. `executionMode: 'parallel'`
 * stops the planner from reusing buffers across the graph, which would keep them alive. ORT copies the weights out of
 * `bytes`, so nothing of the file is needed once the session exists.
 * @param {any} ort
 * @param {Uint8Array} bytes
 * @param {import('../contracts/types.js').SeparationModelId} modelId
 * @returns {Promise<any>} an `ort.InferenceSession`
 */
export function createLightSession(ort, bytes, modelId) {
  const { proto, externalData } = rewriteLight(bytes, { attention: modelId === 'htdemucs6s' });
  return ort.InferenceSession.create(proto, {
    executionProviders: ['wasm'], executionMode: 'parallel', interOpNumThreads: 1, graphOptimizationLevel: WASM_OPT,
    externalData, logSeverityLevel: 3,
  });
}

/**
 * Browser and runtime identity for the parity cache key: ORT version, the browser's full version list
 * and the platform version from `navigator.userAgentData` (high-entropy values, when available).
 * @param {any} ort
 * @returns {Promise<{ ortVersion: string, browser: string, platform: string, platformVersion: string }>}
 */
export async function runtimeInfo(ort) {
  const nav = /** @type {any} */ (globalThis.navigator);
  const uad = nav?.userAgentData;
  /** @type {any} */
  let hi = {};
  try {
    hi = (await uad?.getHighEntropyValues?.(['platform', 'platformVersion', 'fullVersionList'])) ?? {};
  } catch {
    hi = {};
  }
  const list = Array.isArray(hi.fullVersionList) ? hi.fullVersionList : (uad?.brands ?? []);
  const brands = list.filter((b) => b && !/not.?a.?brand/i.test(String(b.brand))).map((b) => `${b.brand} ${b.version}`);
  return {
    ortVersion: String(ort?.env?.versions?.web ?? ort?.env?.versions?.common ?? 'unknown'),
    browser: brands.length ? brands.join(', ') : String(nav?.userAgent ?? 'unknown'),
    platform: String(hi.platform ?? uad?.platform ?? ''),
    platformVersion: String(hi.platformVersion ?? ''),
  };
}

/**
 * Key of the cached GPU parity verdict (§5.2 step 2): adapter vendor/architecture/description, platform
 * version, browser full version and ORT version.
 * @param {AdapterInfo} adapterInfo
 * @param {{ ortVersion: string, browser: string, platform: string, platformVersion: string }} runtime
 * @returns {string}
 */
export function parityKey(adapterInfo, runtime) {
  return [
    adapterInfo.vendor, adapterInfo.architecture, adapterInfo.description,
    `${runtime.platform} ${runtime.platformVersion}`.trim(), runtime.browser, `ort ${runtime.ortVersion}`,
  ].join(' | ');
}
