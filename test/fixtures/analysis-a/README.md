# Analysis stage-A fixtures (S4)

Used by `test/unit/{beatthis,dbn,structure}.test.mjs`. Everything here is generated; regenerate with the
commands below (both are deterministic and reproduce these bytes).

| File | Content | Source |
|---|---|---|
| `frontend-x.f32`, `frontend-S.f32` | a seeded 1.5 s test signal at 22,050 Hz (tone, chirp, clicks, noise) and its Beat This! log-mel `S` (76 × 128) | the scout's numpy transcription of `LogMelSpect` (`$S/analysis/scripts/frontend.py`) [ANA §2.2] |
| `dbn-logits-<case>.f32` | interleaved `[beatLogit, downbeatLogit] × T`, float32 LE: `basic`, `drift`, `waltz` from the registry Beat This! small0 ONNX (onnxruntime CPU) on the F5 test songs; two synthetic cases | `generate.py` |
| `dbn-golden.json` | per case: openmirlab beat-this-infer `bar_tracking` (`BarTracker`, beats_per_bar [3, 4], 55–215 BPM, fps 50, λ 100, fed like Beat This! `postp_dbn`) beats, beat numbers, meter and per-meter Viterbi log-probabilities; Beat This! `postp_minimal` beats/downbeats | `generate.py` @ beat-this-infer `d8bc726b8778a4d0d7082085495db0e015a54311` |
| `ls_bound.f32`, `ls_label.f32` | LinkSeg outputs (299, 300 × 7) on the scout's `ls_in.f32`; byte copies of `$SESSION_REFDATA/analysis/` | onnxruntime CPU, registry `linkseg_7c.onnx` |
| `linkseg-decode.json` | expected decoder outputs (times, labels, peak indices) for the LinkSeg fixture at four peak-window/τ settings and four hand-made edge cases | `linkseg_decode_ref.py`, an independent Python transcription of LinkSeg-web `src/decode.ts` @ `694d27356082712dc82a3e06dbf9c7d543c9e399` |

```sh
S=...   # the scratch root, see ARCHITECTURE.md §0.2
$S/analysis/venv/bin/python -I -B test/fixtures/analysis-a/generate.py \
  --scout-scripts $S/analysis/scripts --omir-src $S/analysis/dl/omir/src \
  --beatthis $S/models/openmirlab/beat-this-onnx@1677583e5382330c61ea206c5b84a1460f5cbe0a/beat_this_small0.onnx \
  --songs $S/testsongs --out test/fixtures/analysis-a
python3 -I -B test/fixtures/analysis-a/linkseg_decode_ref.py $S/refdata/analysis test/fixtures/analysis-a/linkseg-decode.json
```

The ONNX parity fixtures of [ANA §2.6] (`bt_*`, `ls_*`, 9.4 MB) are not in the repository: they live in
`$SESSION_REFDATA/analysis/` with a `SHA256SUMS` list and are served to `test/browser/analysis-a.html` at
`/_refdata/analysis/`.
