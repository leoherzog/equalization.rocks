// Tunable separation decisions (ARCHITECTURE.md §2.7, §5.2), owned here so that the S3 benchmark can
// flip them in one place. Pure data plus two pure helpers.
//
// S3 benchmark (Chrome for Testing 159, Apple M2 Pro with 6 performance + 4 efficiency cores,
// ORT-web 1.31.1; median ms per segment including the JS DSP, each thread count in a fresh worker):
// - HTDemucs-6s on WebGPU ≈ 850 ms per 5.85 s hop (RTF ≈ 0.15; the pipelined loop reaches ≈ 0.12–0.15).
// - HTDemucs-6s on WASM ≈ 2,550–2,650 ms at 4 threads (RTF ≈ 0.44) and 2,150–3,800 ms at 6: about 15 %
//   faster on an idle machine, no gain under other load, and slower (3,100–3,600 vs 2,700–3,050 ms)
//   next to a 2-thread ORT worker, which is how an import runs it (§5.2 step 5: analysis on 2 threads).
// - SCNet on WASM ≈ 3,070 ms at 4 threads (RTF ≈ 0.56) and ≈ 2,300 ms at 6 (RTF ≈ 0.42).
// So AUTO.wasm keeps the 6-stem model (RTF ≈ 0.44 is far inside WASM_HTDEMUCS_MAX_RTF, and it keeps the
// guitar stem), and ORT_THREADS stays 4: 4 separation threads plus the 2-thread analysis worker fit the
// six performance cores, and 4 is the faster count in that setting. Full tables in the S3 handback.

/** @typedef {import('../contracts/types.js').SeparationModelId} SeparationModelId */
/** @typedef {import('../contracts/types.js').Backend} Backend */

/**
 * Model for `policy: 'auto'` per backend (§5.2 step 3). `wasm` may be switched to `'scnet4'` when
 * HTDemucs-6s on WASM is slower than {@link WASM_HTDEMUCS_MAX_RTF} × real time.
 * @type {Readonly<{webgpu: SeparationModelId, wasm: SeparationModelId}>}
 */
export const AUTO = Object.freeze({ webgpu: 'htdemucs6s', wasm: 'htdemucs6s' });

/** ORT WASM threads per separation worker (RT §1.8; confirmed by the S3 benchmark at 4 vs 6). */
export const ORT_THREADS = 4;

/** Minimum adapter and device `maxStorageBufferBindingSize` and `maxBufferSize` for WebGPU (§5.2 step 1). */
export const MIN_GPU_BUFFER = 256 * 2 ** 20;

/** GPU run vs WASM run of the same segment, per stem (§5.2 step 2). */
export const PARITY_MIN_SNR_DB = 40;

/** GPU run vs GPU run of the same segment, per stem (§5.2 step 2). */
export const PARITY_REPEAT_MIN_SNR_DB = 60;

/** Back-to-back WebGPU runs of segment 0 at the start of the parity check (then 1 × segment 1, 1 × segment 0). */
export const PARITY_GPU_RUNS = 3;

/**
 * Floor of the per-stem SNRs above (parity, repeat, spot check), in dB below the segment's mix: a stem's
 * error is judged against `max(stem energy, mix energy − STEM_SNR_FLOOR_DB)`. Without it a near-silent
 * stem (no guitar in an intro, no piano in the song) fails on numerically irrelevant differences. On
 * this M2 Pro (ORT-web 1.31.1) the WebGPU and WASM EPs differ by about −60 to −80 dB re the mix on
 * every stem, which is 33 dB on a guitar stem at −45 dB. It is the WASM EP that departs: against an
 * accurate reference (native onnxruntime with every InstanceNormalization split into two-level sums),
 * WebGPU is within 61–102 dB per stem (75.6 dB on that guitar stem) and WASM within 33–69 dB (33.2 dB on
 * the guitar), the same at every graphOptimizationLevel. One cause: ORT-web's WASM InstanceNormalization
 * sums up to 8.26 M floats in sequence (−45.7 dB from float64 on one such node; native ORT −72.7 dB).
 * With those nodes rewritten, WASM still reaches only 40 dB on vocals. So the reference of §5.2 step 2
 * is itself the noisier side, and a plain per-stem 40 dB cannot hold even for an exact GPU result. With
 * the floor, a stem fails when its error exceeds −50 dB re the mix, which the ORT 1.30 Softmax fault
 * (≈ 36 dB from CPU) still does. Not in ARCHITECTURE.md §2.7 yet: S3 deviation 1, for the architect.
 */
export const STEM_SNR_FLOOR_DB = 10;

/** Per-song spot check: re-run of the first segment vs its first pass, per stem (§2.7). */
export const SPOT_CHECK_MIN_SNR_DB = 60;

/** `graphOptimizationLevel` of HTDemucs on WebGPU (already folded offline; kramp's setting) [SEP §6]. */
export const HTDEMUCS_WEBGPU_OPT = 'disabled';

/** `graphOptimizationLevel` of every WASM session (SCNet needs ≥ 'basic' for its int8 fold) [SEP §6]. */
export const WASM_OPT = 'all';

/**
 * Decision rule of §5.2 step 3: `AUTO.wasm` stays `'htdemucs6s'` while HTDemucs-6s on WASM processes
 * audio at an RTF (seconds of work per second of audio) of at most this value.
 */
export const WASM_HTDEMUCS_MAX_RTF = 2;

/**
 * The model a policy selects on a backend.
 * @param {'auto'|'htdemucs6s'|'scnet4'} policy
 * @param {Backend} backend
 * @returns {SeparationModelId}
 */
export function modelForPolicy(policy, backend) {
  if (policy === 'scnet4') return 'scnet4';
  if (policy === 'htdemucs6s') return 'htdemucs6s';
  if (policy === 'auto') return backend === 'webgpu' ? AUTO.webgpu : AUTO.wasm;
  throw new TypeError(`unknown separation policy: ${String(policy)}`);
}

/**
 * `graphOptimizationLevel` for a model on an execution provider.
 * @param {SeparationModelId} modelId
 * @param {Backend} ep
 * @returns {'disabled'|'basic'|'extended'|'all'}
 */
export function optFor(modelId, ep) {
  if (ep === 'wasm') return WASM_OPT;
  if (ep === 'webgpu') return modelId === 'scnet4' ? WASM_OPT : HTDEMUCS_WEBGPU_OPT;
  throw new TypeError(`unknown execution provider: ${String(ep)}`);
}
