// Tunable separation decisions (ARCHITECTURE.md §2.7, §5.2), owned here so that a benchmark can
// flip them in one place, and the ladder of ways for phones and tablets (§15.3). Pure data plus pure helpers.
//
// Benchmark (Chrome for Testing 159, Apple M2 Pro with 6 performance + 4 efficiency cores,
// ORT-web 1.31.1; median ms per segment including the JS DSP, each thread count in a fresh worker):
// - HTDemucs-6s on WebGPU ≈ 850 ms per 5.85 s hop (RTF ≈ 0.15; the pipelined loop reaches ≈ 0.12–0.15).
// - HTDemucs-6s on WASM ≈ 2,550–2,650 ms at 4 threads (RTF ≈ 0.44) and 2,150–3,800 ms at 6: about 15 %
//   faster on an idle machine, no gain under other load, and slower (3,100–3,600 vs 2,700–3,050 ms)
//   next to a 2-thread ORT worker, which is how an import runs it (§5.2 step 5: analysis on 2 threads).
// - SCNet on WASM ≈ 3,070 ms at 4 threads (RTF ≈ 0.56) and ≈ 2,300 ms at 6 (RTF ≈ 0.42).
// So AUTO.wasm keeps the 6-stem model (RTF ≈ 0.44 is far below the limit of 2, and it keeps the
// guitar stem), and ORT_THREADS stays 4: 4 separation threads plus the 2-thread analysis worker fit the
// six performance cores, and 4 is the faster count in that setting.

import { LIMITS } from '../../shared/device.js';

/** @typedef {import('../contracts/types.js').SeparationModelId} SeparationModelId */
/** @typedef {import('../contracts/types.js').Backend} Backend */
/** @typedef {import('../contracts/types.js').SepRung} SepRung */

/**
 * Model for `policy: 'auto'` per backend (§5.2 step 3). `wasm` may be switched to `'scnet4'` when
 * HTDemucs-6s on WASM is slower than 2 × real time.
 * @type {Readonly<{webgpu: SeparationModelId, wasm: SeparationModelId}>}
 */
export const AUTO = Object.freeze({ webgpu: 'htdemucs6s', wasm: 'htdemucs6s' });

/** ORT WASM threads per separation worker (RT §1.8; confirmed by the benchmark at 4 vs 6). */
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
 * (≈ 36 dB from CPU) still does.
 */
export const STEM_SNR_FLOOR_DB = 10;

/** Per-song spot check: re-run of the first segment vs its first pass, per stem (§2.7). */
export const SPOT_CHECK_MIN_SNR_DB = 60;

/** `graphOptimizationLevel` of HTDemucs on WebGPU (already folded offline; kramp's setting) [SEP §6]. */
export const HTDEMUCS_WEBGPU_OPT = 'disabled';

/** `graphOptimizationLevel` of every WASM session (SCNet needs ≥ 'basic' for its int8 fold) [SEP §6]. */
export const WASM_OPT = 'all';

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

/**
 * The ways to separate on a phone or tablet, the heavier one first: six stems (heap 755 MiB, 1.35 GiB with the page) and
 * four stems (515 MiB, 0.95 GiB), measured on a Mac.
 * @type {readonly SepRung[]}
 */
export const LADDER = Object.freeze(/** @type {SepRung[]} */ (['cpu6', 'cpu4']));

/** @type {Readonly<Record<SepRung, SeparationModelId>>} */
const RUNG_MODEL = Object.freeze({ cpu6: 'htdemucs6s', cpu4: 'scnet4' });

/** Instruments whose stem `cpu4` has as well, so that a small device need not try `cpu6` for them. */
const LIGHT_FIRST = new Set(['bass', 'drums', 'vocals']);

/** @param {SepRung} rung @returns {SeparationModelId} */
export function modelForRung(rung) {
  if (!LADDER.includes(rung)) throw new TypeError(`unknown rung: ${String(rung)}`);
  return RUNG_MODEL[rung];
}

/**
 * The way that the separation starts with on a phone or tablet, or null when the device cannot split songs (and on
 * desktop, which has no ladder).
 * - The Settings policy and the stored `choice` win over the instrument. Of the two the lighter one counts, because each
 *   can say that this device did not manage the heavier one. So the caller forgets `choice` when the user changes the
 *   setting, or six stems in Settings would do nothing for good after one answer of four.
 * - A kill in the separation wins over both: only the ways after the one that died are left. One in another step changes
 *   nothing.
 * @param {{ tier: import('../../shared/device.js').Tier, instrument?: string, policy?: string,
 *           kill?: { step: string, rung: string|null }|null, choice?: string|null }} o
 *  kill = `lastKill('import')`; choice = `LS.rung`, the answer to the download question or what followed a `LowMemoryError`
 * @returns {SepRung|null}
 */
export function startRung({ tier, instrument, policy = 'auto', kill = null, choice = null }) {
  if (tier === 'desktop') return null;
  const asked = LADDER.findLast((rung) => rung === choice || RUNG_MODEL[rung] === policy);
  let first = asked ?? (tier === 'low' && LIGHT_FIRST.has(instrument) ? 'cpu4' : LIMITS[tier].firstRung);
  if (tier === 'mini' && first) first = 'cpu4';
  if (!first || kill?.step !== 'separation') return first;
  const left = LADDER.slice(LADDER.findIndex((rung) => rung === kill.rung) + 1);
  return left.includes(first) ? first : left[0] ?? null;
}

/**
 * What follows a `LowMemoryError`: the next rung (null = this device cannot split songs) and what it needs. The heap of the
 * worker that failed stays full (§5.4), so that is a new worker. On iOS before Safari 27.3 a worker that ended may keep its
 * memory, also after a reload, so there it is a new page ('page'): the user closes the tab and opens the site again.
 * Store `rung` as the choice (`LS.rung`), so that the next page starts with it.
 * @param {SepRung} rung the way that failed
 * @param {{ beforeSafari273: boolean }} device
 * @returns {{ rung: SepRung|null, needs: 'worker'|'page' }}
 */
export function afterLowMemory(rung, { beforeSafari273 }) {
  return { rung: LADDER[LADDER.indexOf(rung) + 1] ?? null, needs: beforeSafari273 ? 'page' : 'worker' };
}
