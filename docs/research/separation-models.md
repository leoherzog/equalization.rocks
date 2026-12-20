# Separation models: exact assets and pre/post-processing

Scouting report for Session's in-browser stem separation (Phase 1). Checked on 2026-12-05 against primary
sources: the Hugging Face API (`/api/models/<repo>?blobs=true`), model cards, the ONNX graphs themselves, and
upstream source code (demucs, StemSplit/demucs-onnx, timcsy/demucs-web, kramp's Audio Split Space,
ZFTurbo/Music-Source-Separation-Training, audiojs/neural). The graphs were read over HTTP Range requests with a
small protobuf walker that fetched only node, I/O and initializer headers (about 8 MB per model), so no weight
files were downloaded. **[UNVERIFIED]** marks anything I could not confirm. No model ran in a browser during
this scouting; the speed and memory figures are estimates.

---

## 1. Decisions

| | Default (WebGPU) | Fallback (multithreaded WASM) |
|---|---|---|
| Model | HTDemucs 6-stem (`htdemucs_6s`), fp32 | SCNet base, 4-stem, int8 weights computed as fp32 |
| Asset | `yanivbl/stem-splitter-htdemucs-6s` → `htdemucs_6s_core.onnx` | `audiojs/scnet` → `scnet.int8.onnx` |
| Pinned URL | `https://huggingface.co/yanivbl/stem-splitter-htdemucs-6s/resolve/c418299614350c266011295e85c46dd3b3858529/htdemucs_6s_core.onnx` | `https://huggingface.co/audiojs/scnet/resolve/e71bcdb42bce1d62b7fae25ba90fcbcf90f73f46/scnet.int8.onnx` |
| Bytes | 216,370,774 | 12,900,277 |
| SHA-256 | `3f1faadee943cabdd749506f5e120278553889e0b4154df372a23b3f3f4fe592` | `98228931494151762a1c4ab1ec7899a894b1f81fd4a509921a9d2f9bacc50845` |
| Input | `mix` f32 `[1,2,343980]` (raw waveform, 7.8 s) | `mix_spec` f32 `[1,4,2049,476]` (JS STFT, 11 s) |
| Output | `/Pad_2_output_0` f32 `[1,6,2,2,2049,340]` and `/Add_4_output_0` f32 `[1,6,2,343980]` | `stems_spec` f32 `[1,16,2049,476]` |
| JS DSP | iSTFT of the frequency branch, then add the time branch | STFT in, iSTFT out |
| Stems | drums, bass, other, vocals, **guitar**, piano | drums, bass, other, vocals (guitar stays in `other`) |
| Licence | MIT on the repo; HTDemucs weights' own licence is unstated by Meta (see §8) | MIT, confirmed by the weights' author |

**Reference and safety net for the 6-stem model:** `kramp/htdemucs-6s-webgpu-onnx` → `htdemucs_6s.onnx`
(284,797,240 bytes, SHA-256 `a3f5050696cda4b2344d465123acb21ee699dad7d0634dba1d282497a04ac86a`, revision
`0c850a01007f48d94900b21b49a0d0ae1a17239f`). It is the same graph plus the in-graph iSTFT, with input `mix` and
a single output `stems` f32 `[1,6,2,343980]`, so it needs no DSP at all. It is the asset known to run on
WebGPU in production, in kramp's Audio Split Space on ORT-web 1.27.0. Use it in the test bench to check the JS
iSTFT for parity, and as a drop-in if yanivbl's repo disappears. The same worker code handles both: if the
session has an output named `stems`, skip the iSTFT.

### Why `yanivbl` core rather than kramp's full graph as the default

- **The two graphs are identical except for the end.** I checked this. yanivbl's graph has 1,433 nodes and
  every one appears unchanged in kramp's 1,445-node graph. The only nodes missing are the 12 iSTFT and
  final-add nodes (`/real_istft/*`, `/Slice_5`, `/Add_5`). Its producer is `onnx.utils.extract_model`. Its
  fp32 initializer bytes are 68.5 MB smaller, which matches the two 2049×4096 fp32 iSTFT kernels plus the
  window envelope. The weights are therefore kramp's, and kramp's are proven on WebGPU.
- **The in-graph iSTFT is expensive.** It is two `ConvTranspose` ops with 2049→1 channels and 4096-wide
  kernels over 12 channels × 340 frames, about 137 GFLOP per segment. ORT's WebGPU table annotates
  `ConvTranspose` with "need perf optimization". The yanivbl card says the JS iSTFT is "about 10x faster on
  WebGPU" **[UNVERIFIED claim]**. On the WASM EP the in-graph version would take seconds per segment.
- **The JS cost is small.** The replacement is 12 × 340 = 4,080 inverse FFTs of 4096 points per segment,
  roughly 0.2–0.4 s of plain JS **[estimate]**. It can run while the GPU works on the next segment.
- **The download is 69 MB smaller** (216 MB instead of 285 MB).

### Why not the others (6-stem)

| Repo / file | Size | What it is | Why not default |
|---|---|---|---|
| `StemSplitio/htdemucs-6s-onnx` `htdemucs_6s.onnx` / `htdemucs_6s_fp16weights.onnx` (rev `49df9b69…`) | 258.2 MB / 136.4 MB | The original 6-stem export, by StemSplit's `demucs-onnx` (PyPI 0.3.5, MIT). STFT and iSTFT are inside the graph as Conv1d/ConvTranspose1d with sin/cos kernels. I/O is `mix [1,2,343980]` → `stems`. | Shapes were never folded: 24,819 nodes, including 25 `ConstantOfShape`, 697 `Range` and 684 `ScatterND`. kramp reports that its iSTFT `ConstantOfShape` "cannot run" on ORT-web WebGPU. killameep measured about 16.5 GB of intermediate tensors per chunk on the 4-stem sibling, which ran out of memory under DirectML. The fp16-weights file is the smallest 6-stem download, but it has the same unfolded graph. |
| `Acapellas`, `adowu`, `alekshandru`, `sphinxrole`, `withlike` `/htdemucs-6s-onnx` | 258.2 MB | Byte-identical mirrors of StemSplitio's file. | Same as above. |
| `Kani95/htdemucs-6s-ort` `htdemucs_6s.onnx` (rev `6f6a2a9e…`) | 114.6 MB | A timcsy/demucs-web-style export with the STFT outside the graph. Inputs are `input` f32 `[1,2,T]` and `x` f32 `[1,4,2048,336]` (raw CAC spectrogram; normalization happens inside the graph). Outputs are `output` f32 `[1,6,4,2048,T_frames]` and `add_67` f32 `[1,6,2,T]`. Opset 18, torch 2.10.0, all fp32, 3,279 nodes. | It is the smallest 6-stem file, but the README is empty and the provenance unknown (tagged Apache-2.0 although derived from MIT demucs). Shapes are dynamic, with `ConstantOfShape`, `Mod`, `ScatterND`, `Range` and `Where`. `ConstantOfShape` and `Mod` are missing from the WebGPU op table, so those nodes would fall back to CPU unless `freeDimensionOverrides` lets ORT fold them. Nobody is known to run it on WebGPU. It also needs a JS STFT and iSTFT. Keep it as a "small download" experiment only. |
| `GajendraRajpurohit06/htdemucs_6s` `htdemucs_6s.ort` | 285.2 MB | Appears to be kramp's graph in ORT format **[UNVERIFIED]**. | No card. The ORT format ties it to a runtime version. |
| `webnn/stem-separator` (= `arisha07/stem-separator`) | 2.4 MB graph + 168.4 MB `.onnx.data` | HTDemucs **4-stem**, STFT in JS, inputs `x` `[1,4,2048,336]` and `xt` `[1,2,343980]`. | 4-stem only. Its card does document a useful pipeline: 50% overlap, triangular overlap-add. |
| `monteslu/htdemucs-web-onnx` | 21 pieces, ~126 MB | HTDemucs **4-stem**, mixed fp16 with convolutions kept fp32. Split into 21 chained pieces so that each GPU burst lasts ~10–30 ms. | 4-stem only. The best design for keeping the UI smooth, and it documents the fp16 normalization NaN workaround (§6). |
| `timcsy/demucs-web-onnx` (and the `kramp/demucs-web-onnx` copy) `htdemucs_embedded.onnx` | 180.5 MB | HTDemucs **4-stem** for the npm `demucs-web` package. | 4-stem only. The model repo named in the brief, `timcsy/demucs-web`, does not exist; the API returns an auth error. |
| `nikhilunni/demucs-rs` | 84 MB fp16 safetensors | Rust/Burn on WebGPU. Apache-2.0. | Not ONNX, and it needs the Burn WASM build. |
| `elicwhite/bs-roformer-sw-6stem-onnx` | 352.8 MB fp16 / 701 MB fp32 | BS-RoFormer SW 6-stem. Better guitar quality than HTDemucs-6s. | Out of scope for Phase 1: twice the size, and the weight licence is unclear (§8). A candidate quality upgrade later. |

Quality caveat from the demucs README: htdemucs_6s shows "okay quality for `guitar`, but a lot of bleeding and
artifacts for the `piano` source". When the guitar stem is muted, expect some guitar to remain audible in
`other` and `piano`.

### Why `audiojs/scnet` for the SCNet fallback

| Repo / file | Size | I/O | Notes |
|---|---|---|---|
| **`audiojs/scnet` `scnet.int8.onnx`** (rev `e71bcdb4…`) | 12.9 MB | `mix_spec` f32 `[1,4,2049,476]` → `stems_spec` f32 `[1,16,2049,476]` | Licensed MIT, and the weights' author confirmed MIT for ONNX redistribution in starrytong/SCNet#35. 77 of 82 weights are stored as int8, with a scale per output channel and the five decoder-end layers kept fp16. Everything computes in fp32: ORT folds each Cast×scale at load, so the session holds 42.8 MB of fp32 weights. The DFT matrices are pre-folded, and GroupNorm is reduced axis by axis to avoid a known fp32 accumulation bug. On the 50 MUSDB18 test previews its SDR (vocals · drums · bass · other) is 9.88 · 9.44 · 8.35 · 6.14 dB, against 9.88 · 9.43 · 8.35 · 6.15 for the fp32 export. Graph: opset 17, torch 2.14.0, 1,230 nodes, 12 `LSTM`. The pipeline is documented in `@audio/neural-separate` (§4). |
| `audiojs/scnet-large` `scnet-large.int8.onnx` (rev `95f22d9e…`) | 45.1 MB | same | Better quality (vocals 10.96 dB) but about 4.6× slower on WASM by audiojs' timings. Not for the fallback. |
| `elicwhite/scnet-browser-onnx` `scnet_base.onnx` / `scnet_base_fp16.onnx` (rev `3402761…`) | 44.5 MB / 22.6 MB | `spectrogram` f32 `[1,4,2049,476]` → `separated` f32 `[1,4,?,2049,476]` | The HF repo has no licence metadata and the GitHub repo has no LICENSE file (its README says MIT). The fp16 file stores 316 fp16 initializers. The author's WASM path uses the fp32 file. The demo runs non-overlapping chunks without normalization, so its "2.83× realtime with 16 threads" is not comparable. |

---

## 2. Facts common to both models (verified)

- The sample rate is 44,100 Hz, stereo, for both models. From the official `adefossez/HTDemucs-6s` safetensors
  metadata: `segment` = 39/5 s, so 7.8 s × 44100 = **343,980 samples**; `sources` = `["drums","bass","other","vocals","guitar","piano"]`;
  `nfft` 4096 (so hop 1024); `cac` true; `depth` 4; `wiener_iters` 0; 5 transformer layers with 8 heads. The
  official HF weights are stored F16 (525 tensors, 54.9 MB); the ONNX files carry fp32 copies of them.
- **Stem order (6-stem)** is index 0..5 = drums, bass, other, vocals, guitar, piano. **The guitar stem is index 4.**
- **Stem order (SCNet)** is index 0..3 = drums, bass, other, vocals (the MSST `config_musdb18_scnet.yaml`
  `sources`).
- HTDemucs normalizes each segment inside the graph. Both branches compute `(x − mean)/(1e-5 + std)` with
  unbiased std, and the outputs are de-normalized inside the graph too. kramp's and yanivbl's graphs contain
  these `ReduceMean`/`Sqrt` nodes. JS must **not** normalize per segment. Whole-track normalization (as in
  `demucs.api`) is optional; it is recommended for parity and costs nothing.
- SCNet has no normalization inside the graph. JS normalizes the whole track (MSST `inference.normalize: true`).

---

## 3. HTDemucs-6s recipe (yanivbl core; kramp full graph noted inline)

Sources for this recipe: `demucs/htdemucs.py` (`_spec`, `_ispec`, `forward`), `demucs/spec.py`, `demucs/apply.py`,
`demucs/api.py`, StemSplit `export/stft.py` and `export/patch.py` (which define the real-valued layout of the
outputs), timcsy `demucs-web/src/processor.js` and `fft.js`, and audiojs `separate.js` `hybridSegment`.

```js
// constants
const SR = 44100, L = 343980, NFFT = 4096, HOP = 1024;
const NB = 2049, NT = 340;            // bins incl. Nyquist (zero), frames incl. 2 zero frames each side
const S = 6, C = 2;                   // drums,bass,other,vocals,guitar,piano × L/R
const PAD = 1536;                     // HTDemucs re-pad: hop/2*3
const CTR = 2048;                     // torch.istft center=True trim: nfft/2
const OFF = PAD + CTR;                // 3584: first output sample's position in the raw OLA buffer
const OLA_LEN = (NT - 1) * HOP + NFFT;   // 351,232
const HANN = Float64Array.from({length: NFFT}, (_, n) => 0.5 - 0.5 * Math.cos(2 * Math.PI * n / NFFT)); // periodic
```

**Step 0, decode.** Decode with `new OfflineAudioContext(2, 1, 44100).decodeAudioData(arrayBuffer)`, which
resamples to 44.1 kHz. Duplicate a mono file to L/R. For more than 2 channels, downmix to stereo, for example by
rendering through an OfflineAudioContext. The result is `x[0], x[1]`: Float32Array(N).

**Step 1, whole-track normalization (optional; `demucs.api`).**
`ref[i] = (x0[i]+x1[i])/2; mu = mean(ref); sigma = std(ref, N-1) + 1e-8; xn[c] = (x[c] − mu)/sigma`.
Accumulate in Float64.

**Step 2, schedule.** This follows `apply_model` with `overlap = 0.25` and `shifts = 0`.
`stride = floor(0.75·L) = 257,985`.
`starts = []; for (let s = 0; ; s += stride) { starts.push(s); if (s + L >= N) break; }`.
Stopping at the first segment that reaches the end saves demucs's redundant tail segment. Every sample still
has a non-zero weight.

**Step 3, overlap-add weight (`apply_model`, `transition_power = 1`).**
`half = L/2 = 171,990; w[k] = (k < half ? k + 1 : L − k) / half` for k in [0, L). It is never 0.

**Step 4, per segment, input.**
```js
const len = Math.min(L, N - start);
const mix = new Float32Array(2 * L);            // planar [ch0 L samples | ch1 L samples]
mix.set(xn[0].subarray(start, start + len), 0);
mix.set(xn[1].subarray(start, start + len), L); // tail stays zero (StemSplit/kramp convention;
                                                //  demucs instead centres a short last chunk with left context)
const out = await session.run({ mix: new ort.Tensor('float32', mix, [1, 2, L]) });
```

**Step 5, per segment, outputs.**
- `Z = out['/Pad_2_output_0'].data` has dims `[1, S, C, 2, NB, NT]`. Axis 3 holds re (0) and im (1). Bin 2048
  is zero, and frames 0, 1, 338 and 339 are zero. The data is the de-normalized CAC spectrogram after
  `_ispec`'s `F.pad(z,(0,0,0,1))` and `F.pad(z,(2,2))`.
  `Z[((((s*C + c)*2 + r)*NB + f)*NT + t)]`.
- `XT = out['/Add_4_output_0'].data` has dims `[1, S, C, L]`, the de-normalized time branch.
  `XT[(s*C + c)*L + i]`.
- *kramp full graph:* `stems = out.stems.data` has dims `[1, S, C, L]` and is already summed. Skip step 6.

**Step 6, iSTFT and branch sum.** This is torch.istft with periodic Hann, `normalized=True` and `center=True`,
then `_ispec`'s crop. Do it for each (s, c):
```js
const y = new Float64Array(OLA_LEN), env = new Float64Array(OLA_LEN);   // env can be precomputed once
for (let t = 0; t < NT; t++) {
  // X[k] = Z[re] + i·Z[im] for k = 0..2048; X[4096-k] = conj(X[k]); ignore Im at k=0 and k=2048
  const frame = irfft4096(Xre_t, Xim_t);         // (1/4096)·Σ X[k]·e^{+2πikn/4096}
  for (let n = 0; n < NFFT; n++) {
    y[t*HOP + n]   += frame[n] * 64 * HANN[n];   // ×√4096 undoes normalized=True
    env[t*HOP + n] += HANN[n] * HANN[n];
  }
}
for (let i = 0; i < L; i++) stem[i] = XT[(s*C + c)*L + i] + y[OFF + i] / env[OFF + i];
// env is the constant 1.5 over [OFF, OFF+L) (4 Hann² frames overlap there); dividing by env keeps it general
```
Compute the inverse FFT as a real-output transform (packing it as one 2048-point complex FFT halves the cost).
That is 4,080 transforms per segment. One `run()` may be in flight on the GPU while JS computes the iSTFT of the
previous segment, but never two `run()` calls at once.

**Step 7, accumulate and finalize.** `acc[s][c][start+i] += stem[i]·w[i]; wsum[start+i] += w[i]` for `i < len`.
After segment k, the range `[starts[k], starts[k+1])` is final, because no later segment touches it.
Finalize `out = acc / wsum · sigma`, then add `mu` if `demucs.api` parity matters (mu is effectively 0 for
music). Stream the finished range to OPFS so memory stays bounded.

**Self-tests for the test bench.**
1. iSTFT conventions: implement `_spec` in JS (reflect-pad by `PAD` and `PAD + 336·1024 − L`, Hann STFT ×1/64,
   centred reflect, drop the Nyquist bin, keep frames 2..337), then apply steps 5–6 to it. Expect exact
   reconstruction (max |diff| < 1e-5) only for i in [1536, 342528). Near the edges `_ispec` zeroes frames 0, 1,
   338 and 339 by design, and the model's time branch covers that region, so do not test the edges.
2. Parity: on one segment, yanivbl core plus JS iSTFT should match kramp's `stems` output to better than about
   60 dB SNR per stem. The only difference is float32 rounding between the in-graph ConvTranspose iSTFT and
   the JS FFT.
3. GPU against CPU: the same segment on WebGPU and on the WASM EP should agree per stem to an SNR of at least
   40 dB, with no NaN. This guards against the WebGPU Softmax issue in §6.

---

## 4. SCNet recipe (audiojs/scnet)

Sources for this recipe: MSST `configs/config_musdb18_scnet.yaml`, `models/scnet/scnet.py` (`SCNet.forward`),
`utils/model_utils.py` (`demix`, `_getWindowingArray`) and `utils/audio_utils.py` (`normalize_audio`), all at commit
`84b1eac0887756b4f1a9d7a1ff49105939749ed2`, plus audiojs `@audio/neural-separate` `separate.js`
(`complexSegment`, `separateComplex`) and the model card.

```js
const L = 485100;               // 11 s (config audio.chunk_size)
const NFFT = 4096, HOP = 1024, NB = 2049, NT = 476;
const PADDED = 486400;          // SCNet.forward pads L by 1300 zeros so the frame count is even: 475·1024
const SCALE = 1 / 64;           // normalized=True: 1/√4096
// window: NONE (torch.stft window=None means rectangular ones), win_length 4096, center=True, pad_mode reflect
```

**Step 0, decode.** Same as for HTDemucs.

**Step 1, normalize the whole track.** `mono = (x0+x1)/2; mu = mean(mono); sigma = std(mono)`. MSST uses
numpy's `std` (ddof 0) and audiojs uses N−1 + 1e-8; the difference is negligible.
`xn[c] = (x[c] − mu)/sigma`.

**Step 2, schedule.** This is MSST `demix` in generic mode, with audiojs' two documented departures.
`step = floor(L·0.5) = 242,550` gives the fallback's speed. MSST's default is `num_overlap: 4`, which gives
`step = 121,275`, the best quality at twice the time. `border = L − step`. If `N > 2·border`, reflect-pad
`xn` by `border` on each side, numpy-style without repeating the edge sample. `M` is the padded length.
`starts = []; for (let s = 0; ; s += step) { starts.push(s); if (s + L >= M) break; }`.
`fade = floor(L/10) = 48,510`.

**Step 3, per segment, input.** `len = min(L, M − start)`. For i < L,
`seg[c][i] = i < len ? x[c][start+i] : (len > L/2 ? x[c][start + reflectIndex(i, len)] : 0)`.

**Step 4, per segment, STFT.** For c in {0, 1}: put `seg[c]` in a Float64Array of length 486,400 (zeros after
485,100). For frame t in 0..475, take `frame[n] = buf[reflectIndex(t·1024 − 2048 + n, 486400)]` with no window,
then `X = rfft4096(frame)·SCALE` (forward transform, e^{−2πikn/N}).
`spec[(2c)·NB·NT + f·NT + t] = Re X[f]` and `spec[(2c+1)·NB·NT + f·NT + t] = Im X[f]`.
The tensor is `[1, 4, 2049, 476]`, channel order L re, L im, R re, R im.

**Step 5, run.** `Y = (await session.run({ mix_spec: tensor })).stems_spec.data` with dims `[1, 16, 2049, 476]`.
For source s and channel c, the re plane is at `(2·(s·2+c))·NB·NT` and the im plane at `(2·(s·2+c)+1)·NB·NT`.

**Step 6, iSTFT.** For each (s, c) and each frame, `X[f] = (re + i·im)·64`, `frame = irfft4096(X)` (1/4096
scaling), `y[t·1024+n] += frame[n]`, and `env[t·1024+n] += 1` (rectangular window). Then
`out[i] = y[2048+i] / env[2048+i]` for i < 485,100. env is 3 for the first 1,024 output samples and 4 after.
Cropping to L also removes SCNet's 1,300-sample pad.

**Step 7, overlap-add.** Start with `wgt = 1`. If `k > 0 && i < fade`, set `wgt = i/(fade−1)`. If
`k < last && i ≥ L − fade`, set `wgt = min(wgt, (L−1−i)/(fade−1))`. Then `acc[s][c][start+i] += out[i]·wgt`
and `wsum[start+i] += wgt` for i < len.

**Step 8, finalize.** `result[s][c][i] = acc[s][c][i+border]/wsum[i+border] · sigma`, using an offset of 0 if
nothing was padded. MSST adds `mu` to every source; audiojs adds it to none. Either is fine. The same streaming
finalization as for HTDemucs applies.

**Using it for play-along.** SCNet has no guitar stem, so the guitar is inside `other`. There are two choices:
mute `other`, which also removes keys and synths, or keep `other`, which leaves the guitar in. This is a product
decision for the UI to surface.

---

## 5. Chunking a 4-minute stereo track (N = 240 s × 44,100 = 10,584,000 samples)

| | HTDemucs-6s, overlap 0.25 | SCNet, step 0.5 (fallback) | SCNet, step 0.25 (MSST default) |
|---|---|---|---|
| Segment | 343,980 (7.8 s) | 485,100 (11 s) | 485,100 |
| Hop between segments | 257,985 (5.85 s) | 242,550 (5.5 s) | 121,275 (2.75 s) |
| Edge padding | none | 242,550 reflect each side | 363,825 reflect each side |
| Segments (`run()` calls) | **41** | **45** | **91** |
| Input tensor per run | 2.75 MB | 15.6 MB | 15.6 MB |
| Output read back per run | 66.9 MB (`Z`) + 16.5 MB (`XT`); kramp: 16.5 MB | 62.4 MB | 62.4 MB |
| FFTs per run (JS) | 4,080 inverse | 952 forward + 3,808 inverse | same |

Full-track f32 stereo is 84.7 MB. Holding six stems in memory takes 508 MB of accumulators and four stems take
339 MB, plus 42 MB of weights. Finalizing into OPFS as you go keeps this to one segment's span per stem, about
16.5 MB for 6 stems.

### Speed and memory estimates (all **[UNVERIFIED]**; benchmark in Phase 1)

- **HTDemucs-6s on WebGPU, M2 Pro.** The 41 segments should take 0.5–2 s each, so 20 s to 1.5 min for a
  4-minute song. The published evidence varies widely:
  - audiojs: 4-stem htdemucs WebGPU RTF 0.21 (busy M4 Max, ORT-web 1.30, JS STFT/iSTFT included).
  - monteslu: about 22× realtime (RX 7600, fp16 split).
  - bakkot: about 3× realtime.
  - kramp's Space README: "10–15 min for a 3–4 min song" (4-stem `demucs-web`, ORT 1.27).
- **HTDemucs-6s VRAM.** Weights take about 216 MB. The largest activation is the frequency-branch self-attention
  `Softmax` over `[8 heads, 2688, 2688]` fp32 (231 MB in, 231 MB out). Cross-attention is
  `[8, 2688, 1344]` (116 MB), and conv activations are at most about 66 MB. Expect a peak of about 1–1.5 GB
  including ORT's buffer cache. Session creation briefly holds the model bytes in JS, the wasm heap and the
  GPU, about 3 × 216 MB.
- **SCNet on WASM, M2 Pro (`numThreads` = 12).** Expect about 3–5 s per 11-s segment, so 45 segments take about
  2.5–4 min (about 1× realtime). The evidence:
  - elicwhite: 3.2 s per chunk with 16 threads.
  - audiojs: RTF 1.7 with 4 threads at step 0.25.
  - audiojs: browser peak 3.0 GB across all browser processes (0.9 GB of it the idle browser).
  - The wasm heap limit is 4 GB.
- **An alternative to consider.** audiojs measured 4-stem htdemucs at RTF 0.70 on browser WASM, which beat
  SCNet's 1.7 on the same machine. So yanivbl's 6-stem core on WASM, with the iSTFT in JS, might be a usable
  fallback that **keeps the guitar stem**, at a 216 MB download. Benchmark it next to SCNet before locking in
  the fallback.

---

## 6. ORT-web settings, WebGPU bugs and workarounds

Session settings:

```js
// once, before the first session (needs crossOriginIsolated). ORT's default is min(4, ceil(cores/2)),
// i.e. 4 threads on an M2 Pro. Verified in onnxruntime-web 1.31.1 lib/backend-wasm.ts.
ort.env.wasm.numThreads = navigator.hardwareConcurrency;

// HTDemucs-6s (yanivbl core or kramp full)
await ort.InferenceSession.create(bytes, {
  executionProviders: ['webgpu'],      // every op type in the graph is in ORT's WebGPU table (§ below)
  graphOptimizationLevel: 'disabled',  // already ORT-BASIC-folded offline; kramp uses 'disabled' to avoid
});                                    // ORT-web's optimizer memory spike. Benchmark 'all' (NHWC conv) too.

// SCNet (WASM)
await ort.InferenceSession.create(bytes, {
  executionProviders: ['wasm'],
  graphOptimizationLevel: 'all',       // must be at least 'basic' so the int8 Cast×scale fold happens at load
});
```

**HTDemucs graph and WebGPU op coverage (verified).** The graph uses 23 op types: Mul, Reshape, Add, Transpose,
Conv, InstanceNormalization, Div, Erf, Split (`axis=1`), Sigmoid, Gemm, Slice, LayerNormalization (`axis=-1`),
MatMul, Softmax (`axis=-1`), ConvTranspose, Pad, Unsqueeze, ReduceMean, Sub, Sqrt, Concat (`axis=1`) and Gather
(the last only in kramp's full graph). All have a kernel in the `webgpu-operators.md` table shipped with
onnxruntime-web 1.31.1, and none is a `com.microsoft` op. Shapes are fully static: `mix` is `[1,2,343980]`, and
there is no `ConstantOfShape`, `Range` or `ScatterND`. That makes `enableGraphCapture` with GPU-buffer I/O a
plausible optimization later **[UNVERIFIED]**.

**Known issues and mitigations:**
1. **`ConstantOfShape` in StemSplitio's iSTFT fails on WebGPU** (kramp). Use kramp's folded graph or yanivbl's
   cut of it, not StemSplitio's original.
2. **Softmax over a tensor larger than 128 MiB was wrong "one run in two"** on ORT-web 1.30, WebGPU, Metal, M4
   Max (audiojs: 36 dB from CPU at 307 MB, always right at 123 MB). HTDemucs' attention Softmax input is
   231 MB. kramp's Space and yanivbl's Chrome extension run this graph on WebGPU, so it may be fine, but treat
   it as a real risk. Run the GPU-against-CPU parity self-test (§3) once per device and browser version and
   cache the result. Also NaN-check every output.
3. **Device limits.** In 1.31.1 the JSEP `backend-webgpu.ts` requests the adapter's
   `maxStorageBufferBindingSize` and `maxBufferSize` (verified). The native WebGPU EP is **[UNVERIFIED]**. At
   startup, require `adapter.limits.maxStorageBufferBindingSize >= 256 MiB` and
   `adapter.limits.maxBufferSize >= 256 MiB`, or go to the fallback. web3dsurvey reports 92% of devices at
   1 GB or more. A user-made `GPUDevice` can be passed through `ort.env.webgpu.device`.
4. **Full fp16 harms drums and bass, and the fp16 normalization prologue gives NaN on WebGPU** (monteslu).
   Their workarounds are to keep Conv and ConvTranspose in fp32 and to pin 16 named nodes to CPU with
   `forceCpuNodeNames`. Our assets are fp32, so this applies only if someone converts them.
5. **Long GPU bursts freeze the compositor.** A monolithic HTDemucs `run()` is about 200–330 ms of GPU work
   (monteslu), during which UI animations stutter. Audio playback, on the audio thread, is unaffected.
   Separate only when not playing, or accept the jank. monteslu's 21-piece split fixes this, but only for the
   4-stem model.
6. **Never have two `run()` calls on one session in flight at once** (monteslu, ORT). Serialize them in the
   worker.
7. **LSTM on WebGPU is slow** (it falls back to CPU at about 20% GPU use; elicwhite). That is why SCNet runs on
   WASM. The old negative-axis bug in Split and Concat (elicwhite, BS-RoFormer) does not apply: this graph uses
   `axis=1`.
8. **Runtime version.** kramp's proven configuration was ORT-web **1.27.0**, the JSEP `ort.webgpu.bundle.min.mjs`.
   The latest release is **1.31.1** (2026-10-26). JSEP has been deprecated since 1.29 in favour of the native
   WebGPU EP. Confirm that the vendored ORT build runs this graph, and check the parity test, before relying
   on it. Sources: npm registry; ORT release notes via the research notes. The GitHub repo
   `microsoft/onnxruntime` returns 404 as of today.

---

## 7. Fetching from Hugging Face under COOP/COEP (verified with curl, Origin `http://localhost:8000`)

- `https://huggingface.co/<repo>/resolve/<rev>/<file>` responds with **302**. The response carries
  `access-control-allow-origin: <request Origin>` (reflected, with no `allow-credentials`), `vary: Origin`, and
  `x-linked-size` and `x-linked-etag` (the SHA-256). Preflights get 200, and `Range` is allowed.
- The redirect target is `https://us.aws.cdn.hf.co/xet-bridge-us/...`, a signed URL with an `Expires` parameter.
  It answers `access-control-allow-origin: *`, including for `Origin: null`, which is what Chrome sends after a
  cross-origin redirect. It also sends `accept-ranges: bytes` (206 works, so downloads can resume) and **no**
  `Content-Encoding`.
- Neither hop sends **`Cross-Origin-Resource-Policy`**. That only matters for `no-cors` loads. Load models with
  `fetch()` in its default `cors` mode, which passes under both `require-corp` and `credentialless`. **Do not**
  use `credentials: 'include'`, because the CDN's `*` would then fail CORS. Do not use `mode: 'no-cors'`, and do
  not cache the signed CDN URL.
- The HF metadata API (`/api/models/<repo>`) also reflects the Origin, so it can be called from the page if
  ever needed.
- Pin `resolve/<commit sha>` URLs; don't use `main`. Hardcode the SHA-256 and verify it after download with
  `crypto.subtle.digest('SHA-256', bytes)`. The headers that carry the SHA-256 are on the 302, which `fetch()`
  hides.
- Store models in OPFS as `models/<repo>@<rev>/<file>`, plus a small JSON record of the SHA-256, size and fetch
  date. Call `navigator.storage.persist()`. Stream `response.body` into a `FileSystemWritableFileStream`, or into
  a `createSyncAccessHandle()` in a worker. Report progress from `Content-Length`, and resume with
  `Range: bytes=<have>-` after a failure.

---

## 8. Licensing (prototype: fine; distribution: decide later)

- **HTDemucs-6s ONNX:**
  - Every repo above tags it MIT and cites MIT demucs.
  - Meta's README states no licence for the weights, and the repo has been archived since 2025-01-01.
  - audiojs calls the HTDemucs weights "research only" and will not host them; StemSplit calls them MIT.
  - **The licence is unresolved.**
- **SCNet:** MIT, explicitly confirmed by the weights' author for ONNX redistribution (starrytong/SCNet#35,
  2026-07-17). The model was trained on MUSDB18-HQ, an educational-use dataset, and audiojs notes that whether
  that restriction reaches the weights is unsettled.
- Credit both in the app's About page and in `VENDOR.md`, even though the weights are fetched at runtime rather
  than vendored.

---

## 9. Open items and blockers

1. **No in-browser benchmark yet.** I did not download weights, by instruction. The first Phase-1 milestone
   should be a test page that times 3 segments of each path on WebGPU and WASM, runs the three self-tests (§3),
   and records the RTF per device.
2. **Third-party hosting risk.** yanivbl's repo has 0 downloads and 0 likes, and kramp's is an individual
   account. Mitigations: pinned revisions and SHA-256 checks; kramp's file as the second URL for the same
   graph; StemSplitio's `htdemucs_6s.onnx`, which would need offline folding and self-hosting, as a last resort.
3. **The WebGPU Softmax issue with tensors over 128 MiB** (§6 item 2) is unresolved upstream. Rely on the parity
   test.
4. **The fallback choice** between SCNet (4-stem, 13 MB, no guitar stem) and HTDemucs-6s on WASM (keeps
   guitar, 216 MB, speed unknown) should be settled by the Phase-1 benchmark.
5. **Guitar stem quality** is "okay" per demucs, with bleed into `other` and `piano`. For a later upgrade,
   consider `elicwhite/bs-roformer-sw-6stem-onnx` (353 MB fp16; weight licence unclear) or a guitar-only
   RoFormer.

## Sources

- HF API and model cards: `kramp/htdemucs-6s-webgpu-onnx`, `yanivbl/stem-splitter-htdemucs-6s`,
  `StemSplitio/htdemucs-6s-onnx`, `Kani95/htdemucs-6s-ort` (with `manifest.json`), `webnn/stem-separator`,
  `monteslu/htdemucs-web-onnx`, `timcsy/demucs-web-onnx`, `adefossez/HTDemucs-6s` (safetensors header),
  `audiojs/scnet`, `audiojs/scnet-large`, `elicwhite/scnet-browser-onnx`, `elicwhite/bs-roformer-sw-6stem-onnx`.
- Graph inspection: HTTP Range protobuf walk of each `.onnx` (ops, I/O, initializer dtypes, attributes).
- Code:
  - kramp Space `spaces/kramp/audio-split` (`src/lib/sixstem.worker.js`, `separator.worker.js`, `hub.js`).
  - timcsy/demucs-web (`src/processor.js`, `fft.js`, `EXPERIENCE_REPORT.md`; npm `demucs-web` 1.0.2).
  - StemSplit/demucs-onnx (`export/stft.py`, `export/patch.py`, `inference.py`, `docs/browser.md`; PyPI 0.3.5).
  - facebookresearch/demucs `main` (`htdemucs.py`, `spec.py`, `apply.py`, `api.py`, README).
  - ZFTurbo/Music-Source-Separation-Training @ `84b1eac0…` (SCNet config, model, `demix`).
  - audiojs/neural `packages/neural-separate` (README, `separate.js`).
  - elicwhite/scnet-web-wasm (README, `example/index.html`).
  - onnxruntime-web 1.31.1 package files (`docs/webgpu-operators.md`, `lib/backend-wasm.ts`,
    `lib/wasm/jsep/backend-webgpu.ts`).
- Background: `/Users/leoherzog/Projects/reports/Browser audio stem separation.md` and
  `/Users/leoherzog/Projects/research_notes/Browser audio stem separation/*.md`.
