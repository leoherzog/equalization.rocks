# Runtime libraries to vendor

Scouting notes for the Session prototype: which third-party files go into `vendor/`, how each loads without a bundler, and the dev server. Written 2026-12-05.

How this was checked:

- Versions, licenses and file lists come from the npm registry tarballs (`npm pack`, unpacked in the scratch dir) and the libraries' own source.
- Every loading path and API claim marked **tested** was run in headless Chrome for Testing 159 (Playwright's `chromium-1255` build) on the M2 Pro, served by the dev server in section 5.
- **Unverified** marks anything that was not tested.
- Test pages and scripts are in `/private/tmp/claude-501/s/380470644214/scratchpad/session-build/runtime-libs/` (`site/test/*.html`, `scripts/`). That folder is scratch space and may be cleared.

## Decisions at a glance

| Library | Version | License | Files to vendor | Size |
|---|---|---|---|---|
| onnxruntime-web (native WebGPU EP build, also gives the WASM CPU EP) | 1.31.1 (2026-10-26) | MIT | `ort.webgpu.min.mjs`, `ort-wasm-simd-threaded.asyncify.mjs`, `ort-wasm-simd-threaded.asyncify.wasm` | 70.7 KB + 53.5 KB + 28.7 MB |
| signalsmith-stretch | 1.3.2 (2025-06-27) | MIT | `SignalsmithStretch.mjs` (one file, WASM embedded), **with a 2-hunk scheduling patch** (section 2.4) | 114 KB |
| fft.js | 4.0.4 | MIT | `lib/fft.js` saved as `fft.mjs`, with one line changed to `export default FFT;` | 13 KB |
| ringbuf.js | 0.4.0 | MPL-2.0 | `dist/index.mjs` + `LICENSE`, unmodified | 18.9 KB + 16.7 KB |
| femto (`@leoherzog/femto`) | 3.0.0-beta.2 | MIT | `dist/femto.min.css`, `LICENSE.md`, optionally one `css/themes/<color>.css` | 91 KB |

Write these ourselves rather than vendoring: the WAV encoder, chroma/mel/onset features, any pitch detector, the BLE-MIDI packet parser, the WebUSB/WebHID drivers and the OPFS cache. Each is small, and the off-the-shelf options are either copyleft or much bigger than needed (section 3).

Proposed layout:

```
vendor/
  VENDOR.md
  onnxruntime-web/   ort.webgpu.min.mjs  ort-wasm-simd-threaded.asyncify.mjs  ort-wasm-simd-threaded.asyncify.wasm  LICENSE
  signalsmith-stretch/ SignalsmithStretch.mjs (patched)  LICENSE
  fft.js/            fft.mjs  LICENSE
  ringbuf.js/        index.mjs  LICENSE
  femto/             femto.min.css  LICENSE.md  themes/<color>.css
```

Rows for `VENDOR.md` (sha256 of the files as shipped upstream; the patched files are noted):

| Name | Version | Source | License | File | sha256 |
|---|---|---|---|---|---|
| onnxruntime-web | 1.31.1 | https://registry.npmjs.org/onnxruntime-web/-/onnxruntime-web-1.31.1.tgz (`dist/`) | MIT | ort.webgpu.min.mjs | 329cd956772397a1aedd668e911195d39afefb182f6fc14aafa4f08ac8d8f379 |
| | | | | ort-wasm-simd-threaded.asyncify.mjs | 59cf781530e1a16df2a291d78798e3ec1152467edaec402d6f9599d85047c302 |
| | | | | ort-wasm-simd-threaded.asyncify.wasm | ca319e9539cd0f1e291cf56074760121eaf39650f5dbf84b6e52c07f4b2944ec |
| signalsmith-stretch | 1.3.2 | https://registry.npmjs.org/signalsmith-stretch/-/signalsmith-stretch-1.3.2.tgz (identical to GitHub `main:web/release/`) | MIT | SignalsmithStretch.mjs (upstream) | 97530b11d5bc01015af4cde40d6aa55ff10c40aa1294ca4c8c5762027d517a46 |
| | | | | SignalsmithStretch.mjs (patched, section 2.4) | 0540b0e1d2e90fc8051ba05828fb3d11f5726eafd287e57ed163dad7a385642d |
| fft.js | 4.0.4 | https://registry.npmjs.org/fft.js/-/fft.js-4.0.4.tgz (`lib/fft.js`) | MIT | fft.js (upstream) | 4092b92cec888377666265b724d676628d377d4d5f56b03b76d9c2c27fd061ea |
| | | | | fft.mjs (ESM shim) | 8d2fd1f37385f571fbc8ea7cf43f967fc9f4349ef466f7ab5ca88b3b6a32536d |
| ringbuf.js | 0.4.0 | https://registry.npmjs.org/ringbuf.js/-/ringbuf.js-0.4.0.tgz (`dist/index.mjs`) | MPL-2.0 | index.mjs | 7e7d18cf45872b3c45bbd600b721daeeae0c80dab1b1a5b95b7a9d52c5716beb |
| femto | 3.0.0-beta.2 | `/Users/leoherzog/Projects/femto/dist/` at tag `v3.0.0-beta.2` (same as npm `latest`) | MIT | femto.min.css | 1da688dc76121a3d794b27b0fcdbc45f19d0beab257dca03ca0b40caeae5d494 |

## 1. onnxruntime-web 1.31.1

### 1.1 Version and license

- The npm `latest` tag is **1.31.1**, published 2026-10-26; 1.30.0 was 2026-09-14. The `dev` tag is 1.33.0-dev.20261112. The license is MIT (in `package.json` and the banner of every file).
- The npm tarball has **no LICENSE file**, so add the standard MIT text as `vendor/onnxruntime-web/LICENSE`, with "Copyright (c) Microsoft Corporation" as in the banners.
- The WASM binary also contains third-party code; upstream lists it in `ThirdPartyNotices.txt`. **Unverified:** that file could not be fetched, because `github.com/microsoft/onnxruntime` and its raw files returned HTTP 404 from this machine on 2026-12-05, for an unknown reason.
- The 1.29 release notes say "onnxruntime-web has announced the deprecation of WebGL and JSEP" and that "The native WebGPU EP is the recommended path going forward" ([newreleases mirror of 1.29.0](https://newreleases.io/project/npm/onnxruntime-web/release/1.29.0)).

### 1.2 Which build

`dist/` holds four Emscripten runtimes. Each `ort.*.min.mjs` entry file loads one of them, as found by reading the entry files and `lib/wasm/wasm-utils-import.ts`:

| Entry (ESM) | Package export | Loads (glue + binary) | `.wasm` size | WebGPU path |
|---|---|---|---|---|
| `ort.min.mjs` / `ort.bundle.min.mjs` | `onnxruntime-web` (default!) | `ort-wasm-simd-threaded.jsep.{mjs,wasm}` | 29.5 MB | JSEP (JS kernels), **deprecated** |
| `ort.webgpu.min.mjs` / `ort.webgpu.bundle.min.mjs` | `onnxruntime-web/webgpu` | `ort-wasm-simd-threaded.asyncify.{mjs,wasm}` | 28.7 MB | **native C++ WebGPU EP**, Asyncify |
| `ort.jspi.min.mjs` | `onnxruntime-web/jspi` | `ort-wasm-simd-threaded.jspi.{mjs,wasm}` | 17.9 MB | native C++ WebGPU EP, JSPI |
| `ort.wasm.min.mjs` | `onnxruntime-web/wasm` | `ort-wasm-simd-threaded.{mjs,wasm}` | 14.8 MB | none (CPU only) |

Every WebGPU build also registers the `wasm`/`cpu` backend (`registerBackend('webgpu'…)`, `('cpu'…)`, `('wasm'…)` at the end of `ort.webgpu.min.mjs`).

**Decision: vendor only `ort.webgpu.min.mjs` + `ort-wasm-simd-threaded.asyncify.{mjs,wasm}`.** One build covers both paths:

- **HTDemucs on WebGPU:** the `webgpu` EP.
- **SCNet fallback on multithreaded WASM:** the `wasm` EP of the same build. Its CPU speed was the same as the CPU-only build (benchmark in 1.8: 18.8 ms in both).

Use the non-bundle `.min.mjs`. It imports the glue `.mjs` relative to its own `import.meta.url`, and the glue starts its pthread workers as `new Worker(new URL(import.meta.url), {type:"module"})`. Keeping the three files in one folder on the same origin is therefore all that is needed.

Alternatives:

- The **JSPI build** is 11 MB smaller and has the same API: swap the import to `ort.jspi.min.mjs` and vendor the `jspi` pair. It needs `WebAssembly.Suspending`, which was present and working in Chromium 159 (tested). That Chrome shipped JSPI in version 137 is from memory and **unverified**. The 1.29 notes add "on-demand loading of Blob-backed external data in JSPI builds", which only matters for very large models. Keep it as a later option. Asyncify is the documented `onnxruntime-web/webgpu` path.
- **Avoid `ort.min.mjs`.** It is what a bare `import 'onnxruntime-web'` resolves to, and it is the deprecated JSEP build.

### 1.3 Loading inside a module Web Worker without a bundler (tested)

```js
// separation-worker.mjs, started with new Worker(new URL('./separation-worker.mjs', import.meta.url), { type: 'module' })
import * as ort from '../vendor/onnxruntime-web/ort.webgpu.min.mjs';

ort.env.wasm.numThreads = 4;     // default when unset: min(4, ceil(hardwareConcurrency/2)); 1 if !crossOriginIsolated
ort.env.wasm.proxy = false;      // default false. Keep it off: we are already in our own worker, and proxy cannot be used with WebGPU
ort.env.wasm.wasmPaths = new URL('../vendor/onnxruntime-web/', import.meta.url).href; // optional when co-located; must end in '/'
// Set every env flag BEFORE the first InferenceSession.create(): the WASM runtime initializes once.
```

- `wasmPaths` takes either a prefix string, or `{ mjs?: string|URL, wasm?: string|URL }` with absolute URLs (`onnxruntime-common` 1.31.1, `env.ts`). The onnxruntime.ai "env flags" page still shows an older object keyed by file name, which is outdated.
- With `wasmBinary` (an `ArrayBuffer`) you could hand ORT the `.wasm` bytes yourself, for example from OPFS. Not needed for vendored files.
- If `numThreads > 1` and the page is not cross-origin isolated, ORT logs a warning and silently falls back to 1 thread (`wasm-factory.ts`). Assert `self.crossOriginIsolated` at startup.

### 1.4 Session options and WebGPU EP options

These come from `onnxruntime-common/lib/inference-session.ts` 1.31.1.

```js
const session = await ort.InferenceSession.create(modelBytesOrUrl, {
  executionProviders: [{ name: 'webgpu', preferredLayout: 'NCHW' }],   // or ['wasm'] for the CPU fallback
  graphOptimizationLevel: 'all',
  freeDimensionOverrides: { batch: 1 },          // pin symbolic dims if the export has them
  // externalData: [...],  preferredOutputLocation: 'cpu' | 'gpu-buffer' | { outName: 'gpu-buffer' },  enableGraphCapture: false
});
```

`WebGpuExecutionProviderOption` fields:

- **`preferredLayout`:** `'NCHW'` (the documented default) or `'NHWC'`. Benchmark both on HTDemucs; they are only hints for layout-sensitive ops.
- **`forceCpuNodeNames`:** an array of node names to run on the CPU.
- **`validationMode`:** `'disabled'`, `'wgpuOnly'`, `'basic'` (the default) or `'full'`.
- **Buffer cache modes:** `storageBufferCacheMode` defaults to `'bucket'`; the docs say `'simple'` may reduce GPU memory for static-shape models. There are also `uniformBufferCacheMode`, `queryResolveBufferCacheMode` and `defaultBufferCacheMode`.
- **`enableMatmulFp32Accumulation`:** native EP only, and only for MatMulNBits.
- **`device`:** your own `GPUDevice`.

`ort.env.webgpu` holds:

- `device`, a getter that returns `Promise<GPUDevice>`. Read it after session creation to get ORT's device; set it before the first session to supply your own.
- `profiling: { mode: 'default', ondata }`.
- `validateInputContent`.
- `powerPreference`, `forceFallbackAdapter` and `adapter`, all deprecated.

**Graph capture gotcha (tested, native EP).** `enableGraphCapture` reaches the native WebGPU EP only when the EP is given as an **object** (`{ name: 'webgpu' }`). In `lib/wasm/session-options.ts`, the EP option is appended only inside `if (typeof ep !== 'string')`.

With the string `'webgpu'`, the JS side still switches into graph-capture IO binding, but the EP does not. Every run after the first then returned the **first run's output** (asyncify and JSPI builds; the JSEP build was correct). With `{ name: 'webgpu' }`, all three builds were correct.

Graph capture also needs:

- static shapes, with every node on WebGPU;
- `preferredOutputLocation: 'gpu-buffer'`;
- inputs created with `ort.Tensor.fromGpuBuffer(buf, { dataType, dims })`;
- **pre-allocated output tensors passed as fetches**, as in `session.run(feeds, { y: gpuTensor })`.

Otherwise it throws "External buffer must be provided for input/output index 0 when enableGraphCapture is true". **Recommendation:** leave graph capture off in Phase 1, use CPU tensors, and try it later on fixed-length HTDemucs chunks.

### 1.5 External data (tested)

```js
const session = await ort.InferenceSession.create(modelBytes /* Uint8Array */, {
  executionProviders: [...],
  externalData: [{ path: 'htdemucs.onnx.data', data: dataBlobOrBytesOrUrl }],
});
```

- `path` must equal the `location` string recorded inside the `.onnx` file, not the URL you fetched from.
- `data` accepts a URL string, a `Blob`, a `Uint8Array` or an `ArrayBuffer`/`SharedArrayBuffer` (`FileType` in `onnx-model.ts`).
- Both `Uint8Array` and `Blob` (as you get back from an OPFS `File`) were tested and gave exact results on the WebGPU and WASM EPs.
- Limits, from the ORT large-model docs: a 2 GB protobuf limit, Chrome's ArrayBuffer cap of about 2 GB, and a 4 GB WASM heap with no wasm64. HTDemucs and SCNet are far below these.
- Releasing the CPU-side copies after session creation is automatic since 1.30 ("Released external-data loaders after graph initialization").

### 1.6 Tensors: Float32Array and Float16Array (tested)

- `new ort.Tensor('float32', float32Array, dims)`, or `new ort.Tensor(float32Array, dims)` with the type inferred.
- **fp16:** Chromium has a native `Float16Array` (verified `typeof Float16Array === 'function'`), and ORT maps `'float16'` to it when present (`tensor-impl-type-mapping.ts`).
  - `new ort.Tensor(new Float16Array(n), dims)` infers `type === 'float16'`.
  - `new ort.Tensor('float16', uint16Array, dims)` is also accepted: it is re-viewed as a Float16Array.
  - Output `.data` comes back as `Float16Array`.
  - Tested on the WebGPU and WASM EPs with exact results.
- Running fp16 on WebGPU needs the adapter feature `shader-f16`. It is present on this M2 Pro (Metal 3, `adapterInfo.vendor 'apple'`, with `subgroups` too, and `maxStorageBufferBindingSize` of 4 GiB).
  - **Unverified:** if you supply your own `GPUDevice`, request `shader-f16` in `requiredFeatures` yourself.
  - fp16 needs an fp16-converted model. ORT does not down-convert fp32 models. Converting with `keep_io_types` keeps fp32 I/O.
- Tensors that ORT outputs on the GPU own their buffer: call `await t.getData(true)` (download and release), or `t.dispose()`. Tensors you make with `fromGpuBuffer` do not own theirs: destroy the `GPUBuffer` yourself.

### 1.7 Detection and fallback (tested)

- With `navigator.gpu` removed in the worker, `executionProviders: ['webgpu', 'wasm']` logged `removing requested execution provider "webgpu" ... WebGPU is not supported` and ran on WASM.
- **Still, choose explicitly in app code:** `const adapter = await navigator.gpu?.requestAdapter()`, then pick HTDemucs with `{name:'webgpu'}` or SCNet with `['wasm']`. The model differs between the two paths anyway.

### 1.8 Micro-benchmark

This is a synthetic test: a chain of 6 × MatMul(256×1024 · 1024×1024) + Relu, median of 5 runs. It is only a sanity check of threads and EPs, not a prediction for separation models.

| Build | EP | Threads | Precision | Median run |
|---|---|---|---|---|
| wasm (CPU-only) | wasm | 1 | fp32 | 68.3 ms |
| wasm (CPU-only) | wasm | 4 | fp32 | 18.8 ms |
| wasm (CPU-only) | wasm | 8 | fp32 | 25.7 ms |
| **webgpu (asyncify)** | **wasm** | 4 | fp32 | **18.8 ms** |
| jspi | wasm | 4 | fp32 | 18.6 ms |
| **webgpu (asyncify)** | **webgpu** | – | fp32 / fp16 | **5.3 / 5.1 ms** |
| jspi | webgpu | – | fp32 / fp16 | 7.7 / 4.8 ms |
| jsep (deprecated) | webgpu | – | fp32 / fp16 | 5.3 / 4.4 ms |

Takeaways:

- Four threads gave 3.6× on WASM, and 8 threads were slower than 4 on this 10-core machine. Keep the default of 4, then benchmark SCNet at 4 and 6.
- The asyncify build costs nothing on the CPU EP.

## 2. signalsmith-stretch 1.3.2

### 2.1 Package facts

- **Version:** npm `latest` is **1.3.2** (2025-06-27).
- **License:** MIT (`package.json`; the GitHub repo `Signalsmith-Audio/signalsmith-stretch` has `LICENSE.txt`, MIT). Copy `LICENSE.txt` from GitHub into `vendor/signalsmith-stretch/LICENSE`, because the npm tarball has none.
- **Files:** `README.md`, `package.json`, `SignalsmithStretch.js` (UMD) and `SignalsmithStretch.mjs` (ESM, 113,867 B).
- **Same as GitHub:** the npm `.mjs` is byte-identical to GitHub `main:web/release/SignalsmithStretch.mjs`. The last commit touching `web/` is "Bugfix in web release" (2025-06-27).
- **No newer web build:** GitHub has a later tag, `1.4.0` (2026-09-25), but it only changes `CMakeLists.txt` and `cmd/main.cpp`, so there is no newer web build.
- **Single file with the WASM inside:** `SignalsmithStretch.mjs` is an Emscripten factory with the `.wasm` embedded as a base64 `data:` URI, followed by the worklet wrapper (`web/web-wrapper.js`) and `export default`.

### 2.2 Loading without a bundler (both tested)

```js
import SignalsmithStretch from '../vendor/signalsmith-stretch/SignalsmithStretch.mjs';
// Optional but preferred: register the processor from our own URL instead of the library's Blob fallback.
await ctx.audioWorklet.addModule(new URL('../vendor/signalsmith-stretch/SignalsmithStretch.mjs', import.meta.url));
const node = await SignalsmithStretch(ctx, { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] });
```

- **Fallback path:** if `new AudioWorkletNode(ctx, 'signalsmith-stretch')` throws, the library stringifies its own factory into a `Blob` URL and calls `audioWorklet.addModule(blobUrl)`. That works under our COOP/COEP (tested).
- **Our own URL:** loading the same `.mjs` with `addModule(url)` also works (tested). In the worklet scope, the file sees `AudioWorkletProcessor`/`registerProcessor` and registers the processor `'signalsmith-stretch'`.
- **Where to set it:** `SignalsmithStretch.moduleUrl` can also be set to a URL.

### 2.3 API, verified from source

`SignalsmithStretch(audioContext, nodeOptions?)` resolves to an `AudioWorkletNode` with these extra methods. Each one returns a Promise, answered by the worklet.

| Method | Notes |
|---|---|
| `configure({ blockMs, intervalMs, splitComputation, preset })` | `blockMs` falsy → `preset: 'default'` (C++: 120 ms block, 30 ms interval) or `'cheaper'` (100 ms block, 40 ms interval, `splitComputation` on). `intervalMs` defaults to `blockMs/4` |
| `latency()` | input + output latency in seconds. **Measured at 48 kHz: default 0.12 s, cheaper 0.14 s** |
| `schedule(segment, adjustPrevious?)` | appends a time-map segment (see 2.4 for a bug) |
| `start(when?, offset?, duration?, rate?, semitones?)` / `start(segmentObject)` | convenience for `schedule({active:true, ...})`; `when` defaults to `currentTime + outputLatency` |
| `stop(when?)` | `schedule({active:false, output: when})` |
| `addBuffers([ch0, ch1, ...], transferList?)` | one typed array per channel; returns the new buffered end time in seconds. A second argument is used as the postMessage transfer list (tested: the arrays are detached) |
| `dropBuffers(toSeconds?)` | drops whole `addBuffers` chunks that end before `toSeconds` (or everything); returns `{start, end}` |
| `setUpdateInterval(seconds, cb)` | how often `node.inputTime` (the current source position) is posted; default 0.1 s; `cb(inputTime)` |

Segment fields: `active`, `output` (AudioContext time), `input` (source seconds), `rate`, `semitones`, `tonalityHz` (8000), `formantSemitones`, `formantCompensation`, `formantBaseHz`, `loopStart`, `loopEnd` (looping is off when they are equal).

How `process()` works, read from source:

1. For every 128-frame quantum it looks up the segment at `currentTime + outputLatency`.
2. It computes `input + (t − output)·rate`, wraps at `loopEnd`, and adds `inputLatency`.
3. It copies `inputLatency + outputLatency` samples of source ending there into WASM memory.
4. It calls `_seek(...)` and then `_process(0, 128)`.

It seeks every quantum, so jumps in `input` are allowed anywhere. Change times quantize to 128 frames, identically for every node. With live input connected, `input`/`rate`/loops are ignored, and only pitch and formant apply.

Behaviour verified offline (`OfflineAudioContext`, 48 kHz; input is 20 ms 1 kHz bursts every 0.5 s; output burst times measured with 1 ms resolution):

| Test | Expected output times (s) | Got |
|---|---|---|
| Two nodes, `default` and `cheaper` presets (latency 0.12 vs 0.14 s), the same segment `{active:true, output:0.5, input:0, rate:1}` | 0.75, 1.25, 1.75, 2.25 … | default 0.752, 1.251, 1.751, 2.251; cheaper 0.750, 1.250, 1.750, 2.250 |
| Same at `rate: 1.25` | 0.70, 1.10, 1.50, 1.90 … | default 0.701, 1.102, 1.501, 1.901; cheaper 0.700, 1.100, 1.500, 1.900 |
| `loopStart: 0, loopEnd: 1` | 0.75, 1.25, 1.75, 2.25 … | 0.752, 1.251, 1.751, 2.251 … |

So the node **compensates its own latency for buffer playback**. Several instances, even with different block sizes, stay aligned to within 1–2 ms when they get identical time maps.

CPU, measured offline: 30 s of stereo noise at 48 kHz and rate 1.1, rendered as fast as possible on the audio thread.

| Instances | Load on one core |
|---|---|
| 1 × default | 1.8 % |
| 6 × default | 10.4 % |
| 6 × cheaper | 8.7 % |

One node per stem is affordable on the M2 Pro. **Unverified in real time:** the FFT work arrives in bursts each interval. `splitComputation: true` spreads it, at the cost of one more interval of latency (README).

### 2.4 Bug: `schedule()` keeps only one pending segment (tested), and the patch

In 1.3.2, `schedule()` decides which segments to replace using `objIn.outputTime` (an undocumented field), defaulting to `currentTime`, **not** the segment's `output`. It then trims past segments with the same value. Every call therefore deletes **all** segments that have not started yet. When an omitted `input` is extrapolated, it may also be extrapolated from a deleted segment.

In the test, `schedule({active:true, output:0.5, input:0, rate:1})` followed by `schedule({output:2.0, rate:1.25})`, both sent at time 0, lost the start: playback began immediately at rate 1.25 from a negative input position. The bursts landed at 1.002, 1.4, 1.801 … instead of 0.75, 1.25, 1.75.

The README describes the intended behaviour as "removing any scheduled changes occuring after this one". The two-hunk patch below makes the code match that. With the patch the same test gave 0.751, 1.252, 1.751, 2.201, 2.601, 3.001 … against 0.75, 1.25, 1.75, 2.2, 2.6, 3.0 expected. The patch is applied with `scripts/patch_stretch.py` in the scratch dir; it asserts that each hunk matches exactly once.

```diff
-					let outputTime = ('outputTime' in objIn) ? objIn.outputTime : currentTime;
-
-					let latestSegment = this.timeMap[this.timeMap.length - 1];
-					while (this.timeMap.length && this.timeMap[this.timeMap.length - 1].output >= outputTime) {
-						latestSegment = this.timeMap.pop();
-					}
+					// PATCH(session): only replace segments at/after this one, so several future segments can be queued
+					let outputTime = ('output' in objIn) ? objIn.output : currentTime;
+					while (this.timeMap.length > 1 && this.timeMap[this.timeMap.length - 1].output >= outputTime) {
+						this.timeMap.pop();
+					}
+					let latestSegment = this.timeMap[this.timeMap.length - 1];
 ...
-					while (this.timeMap.length > 1 && this.timeMap[1].output <= outputTime) {
+					while (this.timeMap.length > 1 && this.timeMap[1].output <= currentTime) { // PATCH(session): drop only segments already in the past
 ...
-					let inputTime = currentMapSegment.input + (outputTime - currentMapSegment.output)*rate;
+					let inputTime = currentMapSegment.input + (currentTime - currentMapSegment.output)*rate;
```

Without the patch, the conductor may hold only one future segment per node at a time. That works for slow tempo nudges, but not for "tempo ramp now + bar-quantized jump at the next downbeat".

### 2.5 Recipe for several sample-aligned instances (drums / rest, or one per stem)

1. **One master time map** lives in the conductor (main thread). It is a list of segments `{ output, input, rate, loopStart, loopEnd }` derived from the bar graph and the follower.
2. **Send each node the same segment objects, in time order, with an explicit `active: true` and `input`.** Never rely on `input` extrapolation. After any change, re-send every segment from the change onward: each `schedule()` replaces the ones at or after its own `output`.
3. **Lead time:** schedule at least `latency()` (0.12–0.14 s) plus a margin for postMessage jitter (about 20–50 ms) before the audible time. Otherwise the node "catches up" softly (README).
4. **Prefer one node per stem, or per stem group.** Avoid one multi-channel node holding several stems.
   - In `signalsmith-stretch.h`, per frequency bin the code finds the maximum-energy channel, predicts its phase, and then sets every other channel's phase relative to it ("All other bins are locked in phase").
   - Unrelated stems in one instance would therefore share phase decisions. That keeps them perfectly aligned, but the effect on quality after mute/solo is **unverified**.
   - Use per-stem `GainNode`s after the stretchers for mute, solo and intensity.
5. **Memory.** Every node keeps its own copy of what you `addBuffers`, because postMessage structured-clones the arrays. A 4-minute stereo stem at 44.1 kHz in float32 is about 85 MB.
   - **Transfer:** pass `[ch0.buffer, ch1.buffer]` as the second argument to move the arrays instead of copying them.
   - **SharedArrayBuffer-backed views are shared, not copied (tested).** But `dropBuffers()` then never replies, because the worklet tries to *transfer* a SharedArrayBuffer and throws (tested). Do not call `dropBuffers` on SAB-backed chunks.
6. **Smaller wrapper bugs, read from source:**
   - If the output channel count ever differs from the configured one, `process()` calls the bare `configure()`, which is undefined and throws. Fix `outputChannelCount` at construction and do not change it.
   - The top of the file declares `let module = {}, exports = {}` and assigns `module.exports`. This is harmless in ESM.

## 3. Other candidates

| Need | Recommendation | Why |
|---|---|---|
| FFT for STFT, mel, chroma and onset features in workers and the input worklet | **fft.js 4.0.4** (MIT, indutny). Radix-4, with `realTransform`, `completeSpectrum` and `inverseTransform`; complex arrays are interleaved | CommonJS only: the one line `module.exports = FFT;` becomes `export default FFT;` (no other `require`). Tested in a page and inside an AudioWorklet (static `import`). A 2048-point real FFT takes **about 18 µs** after warm-up, and a 1 kHz sine at 48 kHz peaked at bin 43 (expected 42.7). The npm package has no LICENSE file; the MIT text is in its README, so copy it to `vendor/fft.js/LICENSE` |
| SPSC ring buffers in SharedArrayBuffer (input worklet → feature worker, parameters → worklet) | **ringbuf.js 0.4.0** (MPL-2.0, Paul Adenot) | ESM `dist/index.mjs` with no imports. Exports `RingBuffer`, `AudioWriter`, `AudioReader`, `ParameterWriter`, `ParameterReader`, `interleave`, `deinterleave`. Tested: an `AudioWriter` in a worklet (static import) → an `AudioReader` on the main thread moved 48,000 samples. MPL-2.0 is file-level copyleft: vendor it **unmodified** with its `LICENSE` (16.7 KB). If we ever edit it, our edits to that file stay MPL |
| WAV encoder (test-bench takes, stem export) | **Write our own**, about 30 lines | RIFF header plus int16 PCM (format 1) for compatibility, or float32 (format 3) for lossless stems. `wavefile` (MIT, 311 KB) and `audiobuffer-to-wav` (MIT) are not worth vendoring |
| Pitch | **None vendored.** If needed, write YIN in-house (about 60 lines, a published algorithm) | Guitar is polyphonic, so Phase 2 alignment should use chroma (CENS-like) plus spectral-flux onsets from fft.js, not monophonic f0. `pitchfinder` 2.3.4 is GPL-3.0 (npm says "GNU v3"), PESTO's code is LGPL-3.0, and `essentia.js` 0.1.3 is AGPL-3.0, so avoid them. `meyda` 5.6.3 (MIT, 556 KB) is more than we need |
| MIDI | **No library.** Native `navigator.requestMIDIAccess()`; BLE-MIDI packet parsing (Web Bluetooth) by hand | `webmidi` 3.3.1 is Apache-2.0 and 4.9 MB unpacked: too big for what it adds |
| Storage | **No library** (OPFS directly) | `idb-keyval` is unnecessary |
| Audio decode / resample | **No library**: `decodeAudioData`, plus `OfflineAudioContext` to resample to the model's rate | |

Fetching models from Hugging Face under our headers (tested with curl, 2026-12-05):

- `https://huggingface.co/<repo>/resolve/main/<file>` answers `302`, with `access-control-allow-origin` echoing the Origin and exposing `X-Linked-Size`, `ETag` and `Content-Range`.
- It redirects to `us.aws.cdn.hf.co` (Xet bridge), which answers `200` with `access-control-allow-origin: *`.
- A CORS `fetch(url, { mode: 'cors', credentials: 'omit' })` therefore works from a COOP/COEP page.

## 4. femto (vendored from `/Users/leoherzog/Projects/femto/`)

- The local checkout is at tag `v3.0.0-beta.2` (commit 2ede685f, 2026-12-04), which matches npm's `latest`/`beta` of `@leoherzog/femto`. The `dist/` banner reads `femto 3.0.0-beta.2`.
- **Copy:**
  - `dist/femto.min.css` (90,950 B; the README recommends it, about 13 KB gzipped);
  - `LICENSE.md` (MIT: Pico 2019–2024 and Leo Herzog 2026);
  - **optionally one theme**, `css/themes/<color>.css` (about 1 KB each; there are 20 colors and azure is built in, so azure needs no file);
  - **optionally** `dist/femto.colors.min.css` (77,842 B), if we want palette tokens such as `--femto-color-jade-500` or `.femto-background-*` classes for per-stem colors.
  - There is no need for the `css/` module tree.
- **Applying a theme without a build:** a theme file is one `:root, :host` rule that sets nine tokens. Load it **right after** femto and **before** our own CSS. There are no prebuilt themed copies.

```html
<meta name="color-scheme" content="light dark">
<link rel="stylesheet" href="vendor/femto/femto.min.css">
<link rel="stylesheet" href="vendor/femto/themes/jade.css">   <!-- optional -->
<link rel="stylesheet" href="css/app.css">
```

- **Color scheme:** femto follows the system scheme by default. `data-theme="dark"` on `<html>` forces dark, which may suit a stage or practice UI, and `data-theme` also works on one element. Options in `css/options/` (`fixed-typography`, `no-transitions`, `responsive-spacings`) load the same way as themes.
- **Classes and attributes femto reads** that fit this app:
  - `.container`, `.grid`;
  - `role="group"` (transport button rows), `role="switch"` on a checkbox (mute/solo/follow);
  - `aria-busy="true"` (separation progress), `<progress>`;
  - `<dialog><article>` (device-learn modal, browser-unsupported notice);
  - `<details class="dropdown">`, `data-tooltip`, `aria-current`, `aria-invalid`;
  - `.secondary`, `.contrast`, `.outline` buttons;
  - `<table class="striped">` (test-bench results).
- **Minimum browsers:** femto's minimum is Chrome/Edge 125, which is fine for a Chrome/Edge-only app.
- **Beta caveat:** the README warns that a later beta may rename things. Pinning the vendored copy is exactly right.

## 5. Dev server with COOP/COEP (tested)

Save this as `serve.py` at the project root and run `python3 serve.py` (default port 8000). It was tested from the scratch dir with `--root site --port 8765`.

```python
#!/usr/bin/env python3
"""Session dev server: static files with cross-origin isolation headers.

Serves the folder this script lives in (or --root) on http://localhost:PORT/ with
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: credentialless   (or require-corp via --coep)
so that self.crossOriginIsolated === true (SharedArrayBuffer, multithreaded WASM,
high-resolution timers). localhost is a secure context, which WebUSB, Web Bluetooth,
WebHID, Web MIDI, WebGPU and OPFS all require.

Usage: python3 serve.py [--port 8000] [--bind 127.0.0.1] [--root DIR] [--coep credentialless|require-corp]
"""
import argparse
import functools
import http.server
import os
import sys

# Explicit MIME types: browsers refuse module scripts that are not served as JavaScript,
# and WebAssembly.compileStreaming/instantiateStreaming require application/wasm.
MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json",
    ".map": "application/json",
    ".webmanifest": "application/manifest+json",
    ".wasm": "application/wasm",
    ".onnx": "application/octet-stream",
    ".data": "application/octet-stream",
    ".bin": "application/octet-stream",
    ".svg": "image/svg+xml",
    ".md": "text/markdown; charset=utf-8",
}


class IsolatedHandler(http.server.SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"  # keep-alive: many small ES modules load faster
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map, **MIME_TYPES}
    coep = "credentialless"

    def end_headers(self):
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", self.coep)
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        # Revalidate every time (Last-Modified -> 304), so edits show up on reload.
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--bind", default="127.0.0.1")
    parser.add_argument("--root", default=here)
    parser.add_argument("--coep", choices=["credentialless", "require-corp"], default="credentialless")
    args = parser.parse_args()

    handler = functools.partial(IsolatedHandler, directory=os.path.abspath(args.root))
    IsolatedHandler.coep = args.coep
    with http.server.ThreadingHTTPServer((args.bind, args.port), handler) as httpd:
        host = "localhost" if args.bind in ("127.0.0.1", "localhost") else args.bind
        print(f"Serving {os.path.abspath(args.root)} at http://{host}:{args.port}/ (COEP {args.coep})", flush=True)
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            print("\nStopped.", file=sys.stderr)


if __name__ == "__main__":
    main()
```

`curl -sI` output (trimmed to the relevant headers):

```
== GET test/index.html
HTTP/1.1 200 OK
Content-type: text/html; charset=utf-8
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: credentialless
Cross-Origin-Resource-Policy: same-origin
Cache-Control: no-cache
== GET vendor/onnxruntime-web/ort.webgpu.min.mjs
HTTP/1.1 200 OK
Content-type: text/javascript; charset=utf-8
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: credentialless
...
== GET vendor/onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm
HTTP/1.1 200 OK
Content-type: application/wasm
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: credentialless
...
== GET models/mul_add_f32.onnx
HTTP/1.1 200 OK
Content-type: application/octet-stream
...
== GET vendor/femto-missing.css
HTTP/1.1 404 File not found
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: credentialless
```

Also verified:

- `If-Modified-Since` returns `304 Not Modified`, and keep-alive reuses the connection.
- In the browser, `self.crossOriginIsolated === true` on the page and in module workers, and SharedArrayBuffers were shared into an AudioWorklet.
- `SharedArrayBuffer` is available, and ORT reached a 3.6× speedup with 4 threads.

Notes:

- **Binding:** it binds 127.0.0.1 only. `http://localhost` is a secure context; a LAN IP over plain HTTP is not, so WebUSB, Web Bluetooth, WebHID, Web MIDI, WebGPU and OPFS would be unavailable there. Testing from another device would need HTTPS.
- **COEP choice:** `credentialless` (Chrome/Edge 96+) is enough. Everything we load is same-origin, except Hugging Face fetches, which are CORS requests and work under either COEP value. `--coep require-corp` is there to check that nothing depends on credentialless.
- **No Range requests:** `SimpleHTTPRequestHandler` does not support them. That is not needed, because songs come from `<input type=file>` or OPFS and models from Hugging Face.
- **Run it as the project's own code:** `python3 serve.py`. The `-I` rule applies only to scripts that read untrusted downloads.

## Unverified or open

- Edge was not run; it uses the same Chromium engine. Chrome Beta from `/Applications` was not used: all browser tests ran in headless Chrome for Testing 159.
- Signalsmith real-time behaviour (glitch-free at 128-frame quanta with 5–6 nodes, and the effect of `splitComputation`) was measured only offline.
- The audible quality of mute/solo after a multi-stem single instance (phase locking across channels).
- WebGPU performance on the real separation models: native EP versus JSEP, NCHW versus NHWC, fp16. Only a synthetic MatMul chain was run.
- ORT `ThirdPartyNotices.txt`, and why `github.com/microsoft/onnxruntime` returned 404.
- The Chrome versions that shipped JSPI (137) and `Float16Array` (135) are from memory; both features were present in Chromium 159.
