# Guitar follower: algorithm spec (Phase 2 follow mode, Phase 3 cue handling, test bench)

Scope: follow a live **guitar** (mic or audio interface) against the AI-separated guitar stem of the original recording, in real time in Chrome/Edge; drive the backing's playback rate; measure it. Written 2026-12-05 for `/Users/leoherzog/Projects/session/`.

Legend used below:

- **[V]** verified from a primary source I read (paper PDF or library source; listed in §13).
- **[P]** measured in my Python prototype on synthetic guitar audio (§11). The prototype is not real guitar against a real HTDemucs stem.
- **[U]** unverified: a design choice or estimate that has not been tested.

---

## 0. Decisions in one page

1. **Features (fine tier)** run at 50 frames/s. Each frame uses an FFT of 2048 points (4096 above 48 kHz) with a Hann window and hop = `round(sr/50)`. Bands follow Dixon/MATCH: linear up to the crossover bin 33, semitone bands above it, limited to 60 Hz–10 kHz, which gives 77 bands at 44.1 kHz and 75 at 48 kHz.
   - The feature is **gain-invariant log spectral flux**: half-wave-rectified Δ log10(band power + adaptive floor). It is *not* normalised per frame. Instead it is scaled by a running 95th percentile of onset strength.
   - Concatenated to it is a **chroma** vector with weight 0.25 (12 pitch classes, 80 Hz–5 kHz, L2 = 1).
   - Distance is L1. Live and reference audio go through **the same streaming extractor** at the AudioContext sample rate. **[P]** for the choice of feature: onset-only features failed on strummed guitar, and chroma weight 0.25 beat 0.5, 1 and 2.
2. **Player-activity gate** is relative, with hysteresis: open at peak − 20 dB, close at peak − 26 dB, *silent* after 300 ms closed, re-entry after 3 of 4 frames active. It works on **bleed-subtracted** band energy, where the bleed is the engine's own output delayed by the round trip. **[P]** A plain energy gate was fooled by speaker bleed, and the follower ran away during a guitar tacet.
3. **Fine tier** is the Arzt-style frame OLTW, as matchmaker's `OnlineTimeWarpingArztFrame` implements it **[V]**:
   - one DP column per live frame over a ±4 s reference window, all three step weights 1, Manhattan distance;
   - argmin of the path-length-normalised cost; output clamped to `[cur, cur+3]` frames per input frame.
   - Two changes are mine **[P]**: (a) **per-cell path length** is carried in the DP (required once the DP is re-seeded); (b) at most 2 consecutive reference-only steps.
   - It never moves on gated frames. In silence it freezes. On re-entry it re-seeds around the backing's audible position with a Gaussian prior (σ = 0.35 beat, 1 s).
4. **Jumps.** Footswitch cues become **jump edges** (`srcFrom → srcTo` at a bar line), shared by the engine and the follower. The follower **transplants its DP column by Δ** when it crosses the edge, so it keeps its alignment context. **[P]** Recovery took one frame, against roughly 1-bar slips with a fresh re-seed.
5. **Coarse tier** runs every 300 ms on 600 ms Hann-smoothed features (Arzt 2010 **[V]**). Its onset and chroma parts are normalised separately, with chroma weighted ×2. It scores section-start hypotheses against the incumbent with equal freedom.
   - **It acts only when the fine tier is LOST** (player active while the reference is silent or stalled). Otherwise it only logs suggestions. **[P]** In always-on mode it made false relocations.
   - Musically equivalent positions are never jumped between, judged by reference self-similarity.
6. **Controller.** It works in "arrangement seconds" and targets `x*(t) = a_k + κ̂·(t − t_cap,k + RT)`. This needs **only the loopback round-trip RT**, with no input/output split.
   - The tempo factor κ̂ follows the measured slope with time constant τ_κ and is pulled back to the reference with τ_lead. Phase error goes through a dead-band and closes over a horizon of H beats. Rate slew is ≤ 0.2/s, rate stays within [0.75, 1.5], and errors ≥ ½ beat are fixed by beat-quantised seeks.
   - One "follow ↔ lead" knob f ∈ [0,1] (default 0.6) sets τ_κ, τ_lead, H, the dead-band and the maximum tempo deviation. Tempo freezes in silence or when LOST.
   - **[P closed-loop simulation]** With exact RT: no drift over 180 s and a median |asynchrony| of about 7 ms. **An RT error of 30 ms makes tempo spiral** (+2.6% at f = 0.6, +18% at f = 1.0). Loopback calibration is therefore mandatory for follow mode.
7. **Bench and self-test.**
   - Metrics: alignment error (median/mean/p95; % within 50 ms, 100 ms and 1 beat; AAE/MAE with Matchmaker's >2 s exclusion), time-to-recover after cues, tempo error and lag, closed-loop asynchrony, and controller health.
   - Ground truth comes from fixed-rate takes (the playback clock), offline DTW (a "silver" ground truth) and synthetic warps.
   - Tier A self-test is deterministic Karplus-Strong guitar fixtures in Node. Tier B warps the real stem through Signalsmith in an OfflineAudioContext, run headless under Playwright.

Blockers and risks: everything quantitative is synthetic. Real guitar against an HTDemucs-6s stem ("okay quality for guitar, a lot of bleeding", per `separation-models.md`) is untested. The SCNet fallback has no guitar stem, so the reference would be `other` (guitar + keys + synths) and accuracy will drop. Bleed-gain estimation is designed but untested (the prototype used the true bleed signal).

---

## 1. Where it runs (threads, shapes, clocks)

```
mic ─► MediaStreamAudioSourceNode ─┐
engine master (mono tap) ──────────┴─► capture-worklet  (AudioWorkletProcessor, 2 inputs)
                                         │  raw samples [mic, backingTap], context-frame stamped
                                         ▼  ringbuf.js AudioWriter (SharedArrayBuffer)
                                     follower-worker (DedicatedWorker)
                                       ├─ FeatureExtractor ×2 (live, backingTap)   50 fps
                                       ├─ ActivityGate (bleed-aware)
                                       ├─ FineTracker (OLTW)                        50 fps
                                       ├─ CoarseTier                                 every 15 frames (300 ms)
                                       └─► FollowerUpdate (postMessage or param ring) 50 Hz
                                     controller (pure module, hosted next to the engine's lookahead scheduler)
                                       └─► engine.schedule({output, input, rate, active}) every 25 ms tick
```

- **Clock.** The shared clock is the **context frame counter**. In `process()` the capture worklet knows `currentFrame`, and every sample it writes is stamped with its frame index. The worker derives `tCap = frameIndexOfWindowStart / sampleRate`, in AudioContext seconds. No `Date.now()` or `performance.now()` appears anywhere in the follower, so it is deterministic and can be replayed offline.
- **No FFT on the audio thread.** The worklet only copies samples. Per `runtime-libs.md`, fft.js 4.0.4 takes about 18 µs for a 2048-point real FFT, so the worker could compute 50 fps × 2 streams with large headroom.
- **getUserMedia** with `echoCancellation:false, noiseSuppression:false, autoGainControl:false`. Capture stereo and select the instrument channel (Chrome caps capture at 2 channels; see the report). The features are gain-invariant, but AGC pumping would still distort onsets.
- **Reference features** come from the guitar stem: downmix it to mono, **resample it to `ctx.sampleRate`** (an OfflineAudioContext at that rate), then run the *same* streaming `FeatureExtractor` over it sequentially in a Worker, faster than real time. Cache the results in OPFS, keyed by `{songHash, stemModel, sampleRate, featureVersion}`:
  - `ref.F: Float32Array(nRef × D)`, where D = NB + 12 (89 at 44.1 kHz, 87 at 48 kHz)
  - `ref.active: Uint8Array(nRef)`, the reference activity gate (§3.3)
  - `ref.lowres: Float32Array(nLR × D)`, see §6.2
  - `ref.meta: {sr, hop, nfft, NB, fps:50, version}`
  - Size at 4 min and 50 fps: 12,000 frames × 89 × 4 B ≈ 4.3 MB, which is fine for OPFS.
- **Reference stem choice.** With HTDemucs-6s, use `guitar` (index 4). With the SCNet fallback, use `other`, and show the user a lower-confidence warning. **[U]** That case is untested.

---

## 2. Feature extraction (identical code for reference and live)

### 2.1 Constants

| Name | Value | Note |
|---|---|---|
| `FPS` | 50 | hop = `round(sr/50)`: 882 samples at 44.1 kHz, 960 at 48 kHz. Dixon/Arzt use a 20 ms hop **[V]**. In the prototype, 30 fps was similar **[P]** |
| `NFFT` | 2048 when sr ≤ 48 kHz, 4096 above | 46.4 ms at 44.1 kHz, 42.7 ms at 48 kHz. Dixon uses a 46 ms (2048-point) Hamming window **[V]**. I use Hann, as the prototype did |
| Power scaling | `P[k] = |X[k]|² / (Σw/2)²` | a full-scale sine reads about 1.0 (0 dB) |
| Band map | crossover bin `K = floor(2/(2^(1/12)−1)) = 33`. Bins 0..K map one-to-one; above K, bin → `K + round(min(127, 69+12·log2(f/440))) − round(69+12·log2(K·df/440))` | exactly the MATCH Vamp / matchmaker LSE map **[V]**. Note: Dixon's paper says the linear part reaches "370 Hz", but 34 bins × 21.5 Hz ≈ 732 Hz, and both codebases put the crossover there (711 Hz at 44.1 kHz) |
| Band limits | drop bins with f < 60 Hz or f > 10 kHz, then renumber the used bands | **NB = 77 at 44.1/88.2 kHz, 75 at 48/96 kHz**. MATCH's default lower limit is 150 Hz **[V]**. I use 60 Hz so the guitar's low E (82 Hz) and drop-D fundamentals stay in |
| Adaptive floor | `eps_t = peak_t · 10^(−50/10) / NB`, where `peak_t = max(ΣE_t, 0.9977·peak_{t−1})` | the release is 0.5 dB/s at 50 fps |
| Onset scale | `scale_t = max(p95(ΣO over the trailing 10 s = 500 frames), 1e−3)` | causal running percentile |
| Per-band clip | `O[b] ≤ 16/NB` | stops one band dominating |
| Chroma bins | 80 Hz–5 kHz, nearest semitone mod 12, from `log10(1 + 1e4·P[k])` | then L2-normalise |
| `CW` (chroma weight) | **0.25** | **[P]** sweep: 0.25 > 0.5 > 1 > 2 |
| Distance | L1 (Manhattan) over D dimensions | the matchmaker Arzt default **[V]** |

### 2.2 Pseudocode

```js
/** One instance per stream (live, backingTap, reference). Pure; no timers. */
class FeatureExtractor {
  /** @param {{sr:number}} o */
  constructor({ sr }) {
    this.sr = sr; this.nfft = sr <= 48000 ? 2048 : 4096; this.hop = Math.round(sr / 50);
    this.win = hann(this.nfft); this.pnorm = 1 / ((sum(this.win) / 2) ** 2);
    this.bandOf = buildBandMap(sr, this.nfft, 60, 10000);   // Int16Array(nfft/2+1), -1 = unused
    this.NB = 1 + max(this.bandOf);
    this.chromaOf = buildChromaMap(sr, this.nfft, 80, 5000); // Int8Array, -1 = unused
    this.prevL = new Float32Array(this.NB); this.peak = 1e-6;
    this.onsetHist = new Float32Array(500); this.histN = 0;  // ring for the p95 scale
  }
  /** @param {Float32Array} frame  nfft samples (window start = frame t·hop)
   *  @returns {{F: Float32Array /*NB+12*/, E: Float32Array /*NB*/, levelDb:number}} */
  process(frame) {
    const P = powerSpectrum(frame, this.win, this.pnorm);       // fft.js realTransform
    const E = new Float32Array(this.NB); const C = new Float32Array(12);
    for (let k = 0; k < P.length; k++) {
      const b = this.bandOf[k]; if (b >= 0) E[b] += P[k];
      const c = this.chromaOf[k]; if (c >= 0) C[c] += Math.log10(1 + 1e4 * P[k]);
    }
    const tot = sum(E); this.peak = Math.max(tot, this.peak * 0.9977);
    const eps = this.peak * 1e-5 / this.NB;
    const F = new Float32Array(this.NB + 12); let s = 0;
    for (let b = 0; b < this.NB; b++) {
      const L = Math.log10(E[b] + eps); const o = Math.max(L - this.prevL[b], 0);
      this.prevL[b] = L; F[b] = o; s += o;
    }
    pushRing(this.onsetHist, s); const scale = Math.max(percentile(this.onsetHist, 0.95), 1e-3);
    for (let b = 0; b < this.NB; b++) F[b] = Math.min(F[b] / scale, 16 / this.NB);
    const cn = Math.hypot(...C) || 1;
    for (let c = 0; c < 12; c++) F[this.NB + c] = 0.25 * C[c] / cn;
    return { F, E, levelDb: 10 * Math.log10(tot + 1e-12) };
  }
}
```

The p95 over 500 values: use a running histogram or a sorted insert. The prototype did a full sort per frame, which is fine offline but should be replaced live **[U]**. The gate (§3) zeroes `F` when the frame is inactive.

### 2.3 Why this feature

Prototype, synthetic guitar. The "drift" fixture is 80 s with tempo ±12%, a different tone through a tanh drive, 12 ms jitter, speaker bleed and a 4-bar tacet. Table: % of active frames within 100 ms / within 1 beat. These runs used the older normalisation, before the path-length fix in §4.

| Feature | drift | steady | step +15% |
|---|---|---|---|
| MATCH-style: power Δ divided by frame power **[V: MATCH]** | 63.2 / 74.9 | 64.6 / 76.1 | 39.8 / 54.5 |
| matchmaker "LSE": power Δ, L2 per frame **[V: matchmaker]** | 70.0 / 72.7 | 65.9 / 67.6 | 43.7 / 58.6 |
| log flux, per-frame normalised | 67.6 / 74.6 | 67.7 / 74.2 | 38.1 / 45.5 |
| log flux, per-frame normalised, + chroma (0.5) | 86.0 / 94.5 | 93.9 / 96.5 | 56.3 / 75.5 |
| **v2 log flux, running scale, onset only** | 42.7 / 47.8 | 35.7 / 40.0 | 40.3 / 46.5 |
| **v2 log flux + chroma 0.5** | 87.9 / 96.3 | 96.0 / 100 | 63.6 / 85.6 |
| **v2 log flux + chroma 0.25 (chosen)** | 93.0 / 96.6 | — | 69.4 / 85.3 |

Takeaways:

- Strummed guitar is rhythmically repetitive (every bar has the same strum pattern), so **onset features alone cannot tell bar n from bar n+1**. Chroma resolves it.
- Per-frame normalisation boosts tiny fluctuations in sustained chords. Scaling by a running percentile keeps non-onset frames near zero, which gives the DP contrast.
- Matchmaker found LSE best on solo piano (MAE 241.85 ms; chroma 265.50 ms) **[V]**. That does not carry over to guitar strums **[P]**.

### 2.4 Other instruments (instruments round)

Added after the spec was written, when bass, keys, vocals and drums became playable as "your instrument" (ARCHITECTURE.md D26–D36). The feature of §2.1–§2.3, the gate of §3 and the trackers of §4–§6 are unchanged for guitar. The follower is the same code for every part; a few settings differ per **reference stem**, as a profile in `js/follow/profile.js` (`FOLLOW_DEFAULTS` plus `FOLLOW_PROFILES`). The profile travels in the reference header (`meta.profile`) and the live side reads it only from there, so reference and live always use the same numbers (ARCHITECTURE.md §4.4 and §8.3 as built).

| Stem | Profile | What changes, and why | Separated stem, drift take, within 100 ms (excerpt / full) | Default settings on the same takes |
|---|---|---|---|---|
| guitar, piano, other | default | nothing: this spec | guitar whole stem 100 / 100 %, median 4.3 / 5.2 ms | — |
| bass | `onsetPow 0.15`, `coarseIncMinActive 0.7` | The separated bass stem is gated between notes, so every re-entry looks like a strong onset; F’s onset part is compressed, c_b = o_b^0.15, with its own p95 history and floor (a trailing `onsetRawF` array in the `.bin` pre-seeds the live history). The onset picker and the per-bar rates stay uncompressed. The coarse tier does not relocate while less than 70 % of the incumbent’s own reference passage is active. | 95.9 / 91.5 %, within a click 100 / 97.6 %, median 12.9 / 14.2 ms | full song collapses: 45.3 % within a click, median 1,650 ms, 27.6 s off |
| drums | `gateHoldS 0.5`, `deadReckonOnsetMax 0.2` | The gate closes between hits; a 0.5 s hold on both sides keeps it open. In TRACK and SETTLE a gated frame, or (outside the tracker’s settling window after a seed) an open frame whose live onset sum is below 0.2, advances at the anchor tempo (dead reckoning), so the fine tier does not stall between hits. | 99.8 / 99.0 %, median 5.2 / 6.1 ms | 79.1 / 88.3 % |
| vocals | `gateOpenDb −30`, `gateCloseDb −36`, `liveLpFloorDb −30` | Soft syllables and phrase tails fall below the guitar gate; a gate 10 dB wider on both sides keeps them, and the live level floor rises to −30 dB so the absolute opening level stays at −60 dB. | 98.6 / 98.9 %, median 5.7 / 6.1 ms | 95.7 / 97.0 % |

Source: one licensed real multitrack (180 BPM rock, 295 s, excerpt about a minute): each instrument’s own track re-rendered as a drift take, followed offline against its separated HTDemucs stem (ARCHITECTURE.md §13.7 as built). On synthetic drift takes re-synthesised with a live timbre the profiles give bass 89.3 %, drums 100 %, vocals 96.7 % within 100 ms (default 77.9, 90.8, 95.8 %).

**Rejected variants** (measured on the same takes):
- bass with a 4096-point FFT: needs a front-end rebuild and new framing, and was measured on the excerpt only, before the full-song collapse was found;
- drums with chroma weight 0: 97.5 % against 99.7 % once the hold is in;
- a keys gate of −25/−31 dB: neutral on a Rhodes part, −9 points on the guitar part take;
- the bass compression for every stem (a global `onsetPow`): it would lift one guitar part among several from 93.3 to 96.7 % (excerpt) and 95.6 to 99.2 % (full) within a click, but changes every guitar reference, so it waits for a `FEATURE_VERSION` bump;
- every profile applied to guitar: the vocal gate takes the guitar part from 93.3 to 84.4 % within a click, the drum hold from 93.3 to 85.9 %; so the settings stay per stem.

**Keys.** No keys profile was measured. On the real song HTDemucs put the electric keys in the guitar stem (the part is present in the piano stem in only 5.5–7 % of the bars), so the app does not follow keys on such a song. On a synthetic chord-per-bar keys take with the default settings the follower stays within a click but only 52–70 % within 100 ms.

**Caveat: one song.** Every real-song number in this section comes from that one multitrack at 180 BPM. Slow, sparse grooves, a singer’s rubato, a miked bass amp, keys that land in the piano stem and SCNet’s stems are unmeasured, and may need different settings.

---

## 3. Activity gating (is the player playing?)

### 3.1 Bleed-aware level

The backing tap is the engine's master mono mix, captured by the same worklet on input 2. Run a second `FeatureExtractor` over it, which only needs `E`. Shift it by the round trip, `D_RT = round(RT·FPS)` frames.

```
excess_t   = Σ_b max(E_live[b,t] − G[b]·E_back[b,t − D_RT], 0)
gateDb_t   = 10·log10(excess_t + 1e−12)
```

- **G[b] estimation [U]:** during calibration, after the loopback test, play the song's backing for 5 s with the instruction "mute your guitar". Set `G[b] = 1.5 × median_t(E_live[b,t] / max(E_back[b,t−D_RT], tiny))`.
- Refresh G slowly (time constant 30 s) during frames where the player is SILENT and the backing is loud.
- With headphones, G ≈ 0 and the gate becomes a plain level gate.
- The prototype used the true bleed signal with G = 1.5×.

### 3.2 Hysteresis and timing

| Name | Value | Origin |
|---|---|---|
| playing-level tracker | `lp = max(gateDb, lp − 0.02)` per frame (1 dB/s release), floor −40 dB | **[P]** |
| open | `gateDb > lp − 20 dB` | **[P]** |
| close | `gateDb < lp − 26 dB` | **[P]** |
| absolute floor | also require `gateDb > noiseFloorDb + 6 dB`, with the noise floor measured during calibration silence | **[U]** |
| `SIL_HOLD` | 300 ms closed ⇒ state SILENT | **[P]** |
| `CONFIRM` | 3 of the last 4 frames open ⇒ leave SILENT | **[P]**. A single open frame re-seeded the tracker on every drum hit and broke it |

While the gate is closed, the frame's `F` is set to the zero vector.

### 3.3 Reference activity

Run the same relative gate on the stem (no bleed term) to get `ref.active[j]`. LOST detection uses it (§5.4), and so does the coarse tier, to judge whether the reference expects the guitar to play.

---

## 4. Fine tier: online time warping

### 4.1 Recurrence

Let `R[j]` be the reference features (j = 0..N−1) and `L[i]` the live feature at input frame i. Let `d(i,j) = Σ |R[j] − L[i]|` (L1). At each live frame i the tracker holds `cur`, its current reference frame.

```
Window   W = 4 s · FPS = 200 frames;   j ∈ [lo, hi) = [max(jSeedLo, cur − W), min(N, cur + W + 1))

D(i,j) = d(i,j) + min{ D(i, j−1)      [ref step; allowed only if runV(i,j−1) < 2],
                       D(i−1, j)      [input step],
                       D(i−1, j−1) }  [diagonal]                 (all weights 1)

Lp(i,j)   = Lp(pred) + 1 for a ref or input step, + 2 for the diagonal
runV(i,j) = runV(i,j−1) + 1 if pred is the ref step, else 0
Cn(i,j)   = D(i,j) / Lp(i,j)                                      normalised cost
```

- **Weights.** All-1 weights with path-length normalisation are matchmaker's Arzt loop: `dist1/2/3 = D + local_dist; norm_cost = min_dist/(input_index + score_index + 1)` **[V]**.
  - That combination favours diagonal steps. A diagonal costs one `d` for two units of length, so it prefers slope ≈ 1 unless the evidence disagrees. That suits a player who tracks the recording within ±20%.
  - MATCH documents the same trade-off: a diagonal weight of 2.0 is "good for gross tracking of quite different performances; closer to 1.0 produces a smoother path for performances more similar in tempo" **[V]**.
  - Dixon/STAIRS use weight 2 on the diagonal **[V]**. **[P]** Weight 2 failed in this single-column scheme. With the earlier log-flux + chroma feature the tracker stayed at frame 0. With the chosen feature only 10% of drift frames were within 100 ms, against 88% at weight 1 under the same old normalisation.
- **Carry `Lp` per cell.** Do not use `i + j + 1` as matchmaker does. After any re-seed, `(i − i0) + (j − j0) + 1` gives biased denominators, which can even be negative below the seed. **[P]** That bug made the tracker run off to frame 0. Carrying `Lp` raised steady to 99.1% within 100 ms (from 93.6%) and drift to 97.4% (from 93.0%).
- **`runV < 2`** (at most 3 reference frames per live frame, counting the diagonal) is my addition. It mirrors Dixon's MaxRunCount = 3, slope ∈ [1/3, 3] **[V]**. **[P]** small gain: steady 98.4 → 99.1%, drift 95.9 → 97.4% within 100 ms.

### 4.2 Choosing the position (output)

```
j* = argmin_j [ Cn(i,j) + prior_i(j) ]            ties → the j closest to cur
prior_i(j) = λ · ((j − jPred_i)/σ)²   only during SETTLE (§4.3); otherwise 0
cur ← gateOpen_i ? clamp(j*, cur, cur + 3)        // normal: never backwards, at most 3× speed
                 : cur                            // never move on a gated (silent) frame
cur ← clamp(j*, anchor − R + Δi, anchor + R + 3Δi) during SETTLE (Δi = frames since the seed, R = 2 s)
```

`STEP_MAX = 3` and the `[cur, cur+3]` clamp are matchmaker's Arzt defaults (`step_size: 3`) **[V]**.

The window size had no effect in the prototype: ±2, ±4 and ±10 s gave identical results **[P]**. Matchmaker's default is ±10 s **[V]**. I picked ±4 s for cost.

### 4.3 States and re-seeding

```
IDLE ──start(pos0)──► SEED(pos0) ──► TRACK
TRACK ──gate closed ≥ 300 ms──► SILENT      (freeze D, Lp; stop consuming frames; c = 0)
SILENT ──3 of 4 frames open──► SEED(jPred) ──► TRACK (SETTLE 1 s)
TRACK ──LOST conditions (§5.4)──► LOST      (c = 0; fine tier keeps running; coarse tier relaxed)
LOST ──coarse relocation──► TRANSPLANT(Δ) ──► TRACK (SETTLE 1 s);  LOST ──conditions clear for 1 s──► TRACK
any ──cue edge crossed (§6.1)──► TRANSPLANT(Δ) (stays in TRACK)
```

- **SEED(jp)** builds a fresh column: `D(i0, j) = d(i0, j) + κ·|j − jp|` with κ = 0.01 per frame, `Lp = 1`, over `j ∈ [jp − R, jp + R]` (R = 2 s). Then SETTLE for 1 s with the prior λ = 0.05, σ = 0.35 beat (in frames, from the local beat length), `jPred_i = jp + κ̂·Δi`. **[P]** Without the prior, re-entry after the tacet locked one bar off in a repeating riff. With it, the 95th-percentile error fell from 1447 to about 505 ms.
- **Re-entry prediction `jPred` (in the app)** is the source position the player *heard* at the re-entry capture time: `jp = x_engine(tCap − RT)`, converted to frames. That assumes the player comes back in time with the backing. The prototype had no engine, so it extrapolated from the tempo measured before the silence, which is a harsher test.
- **TRANSPLANT(Δ)** shifts the stored column: `D'(j+Δ) = D(j)`, `Lp'(j+Δ) = Lp(j)`, `runV'` likewise, then `cur += Δ`. This keeps the long-path context that tells bar n from bar n+4 in repetitive material. **[P]** A fresh SEED at a cue, even at the correct position (a "null cue"), caused 1-bar slips in the chorus: 81% within 100 ms against 99% with a transplant.
- **Start of song or loop.** The count-in tells us the start: SEED(start), SETTLE 1 s.

### 4.4 Memory and per-frame cost

- **Memory.** Keep D, Lp and runV as full-length typed arrays (`Float32Array(N+1)`, `Uint16Array`, `Uint8Array`): 15,000 frames for 5 min, about 100 KB. Double-buffer them (prev/col). **Reset only the window range** each frame. Matchmaker's Cython loop shifts the whole N-length column every frame, which is wasted O(N) work **[V]**.
- **Cost per frame.** (2W+1) × D ≈ 401 × 89 ≈ 36k multiply-adds, plus 401 DP cells. At 50 fps that is about 1.8 M ops/s.
  - **[U]** In JS this should be well under 0.5 ms per frame (unmeasured).
  - The prototype took 0.25–0.5 ms/frame in *pure Python loops*.
  - Matchmaker reports 0.07 ms per step for OLTW-Arzt (Cython) at 30 fps **[V paper]**.

### 4.5 Output

```ts
/** posted at 50 Hz */
type FollowerUpdate = {
  frame: number,        // live frame index i
  tCap: number,         // AudioContext seconds of the window start of frame i (capture clock)
  refFrame: number,     // cur
  refSec: number,       // cur · hop / sr   (window-start convention on both sides, so framing cancels)
  arrSec: number,       // arrangement seconds (§7.1), from the edges taken so far
  epoch: number,        // number of jump edges taken
  state: 'TRACK'|'SETTLE'|'SILENT'|'LOST',
  conf: number,         // c ∈ [0,1], §5.3
  kappaMeas: number|null// slope over the last 4 s ending 0.5 s ago (§7.2), refSec per s
}
```

Framing note: frame i of both streams covers samples `[i·hop, i·hop + NFFT)`, and both are stamped at the window *start*. A live↔reference match therefore says that "the player at `tCap`" equals "the recording at `refSec`" with no window-length bias. The window length only adds *delay before availability* (§8).

---

## 5. Robustness and confidence

### 5.1 Failure modes found in the prototype (an implementation must handle all of them)

1. **Silence runaway.** In silent stretches, zero-cost cells plus a normalisation that favours longer paths make the argmin race ahead at the clamp's 3× speed. Fix: freeze in SILENT, and never move on gated frames.
2. **Bleed opens the gate**, so drum hits through the speakers count as the guitar. Fix: the bleed-aware gate (§3.1) plus CONFIRM.
3. **Biased normalisation after a re-seed** (negative denominators). Fix: per-cell `Lp`.
4. **Context loss at a re-seed**, giving 1-bar slips in repetitive strums. Fix: transplant for cues and relocations; a prior only where no context exists.
5. **Long reference-only runs** in the DP. Fix: `runV < 2`.
6. **Coarse-tier false relocations** (§6.2).

### 5.2 Optional improvements (off by default)

- **Arzt–Widmer tempo adaptation [V for the method, P for the result: mixed].** The method (SMC 2010, §4) **[V]**:
  - Estimate the relative tempo t from the backward path.
  - Use the n = 20 most recent onsets that are at least 1 s in the past. Each onset's local tempo is the slope over a 3 s window, and they are averaged with weights 1..n (Eq. 1).
  - After each frame, with probability 1 − 1/t (t > 1), merge reference frames ps+1 and ps+2. With probability 1 − t (t < 1), insert the mean of ps and ps+1.
  - Never duplicate onset frames, and make at most 3 alterations in a row. Matchmaker adds a clamp of 0.85–1.20 and a minimum of 10 frames between alterations **[V code]**.

  **[P]** My deterministic version helped an instant +15% tempo step: within 100 ms went 69 → 84%, within 1 beat 85 → 98%. It hurt gradual drift: within 100 ms went 93 → 68–78%. Keep it behind a flag and let the bench decide.
- **Backward-forward strategy** (Arzt, Widmer & Dixon, ECAI 2008). The paper is paywalled; I only read matchmaker's version **[V code]**: every second frame, backtrack 10 frames (50 frames every 5th time) along the backward path and re-run the forward decisions. Not prototyped.

### 5.3 Confidence c ∈ [0,1] **[U]**

```
lcost_i   = d(i, cur)                         (local distance at the chosen cell)
lEma      = EMA(lcost, τ = 0.5 s)             over TRACK frames only
lMed      = running median of lcost over the last 20 s of TRACK frames
q         = clamp(1.5 − lEma/lMed, 0, 1)
c = 0                    if state ∈ {SILENT, LOST, IDLE}
c = 0.5·q                if state = SETTLE
c = q · min(1, tSinceSeed / 2 s)  otherwise
```

### 5.4 LOST conditions

The first two were prototyped **[P]**; the third is not **[U]**.

- (a) The live gate is open while `ref.active[cur]` is 0, continuously for ≥ 1 s. The player is playing over a reference rest: an uncued jump, noodling, or a solo.
- (b) The gate is open but `cur` advanced < 0.25 s in the last 1 s (stalled).
- (c) `q < 0.2` for ≥ 2 s.

---

## 6. Jumps: explicit cues first, inferred relocation second

### 6.1 Cue edges (primary path)

The engine owns the arrangement. Every non-linear move is a **jump edge** `{srcFrom, srcTo, kind}` placed at a bar line from the analysis bar grid, and the engine tells the follower about each edge it schedules. In Phase 3 vocabulary:

- "again": end of the current section → its start
- "next": next bar line → start of the next section
- "vamp": repeating edge loopEnd → loopStart until released
- "out": next bar line → start of the outro
- improviser repeats: the same mechanism

Follower rule:

```
on FollowerUpdate loop:
  for the next pending edge e (in arrangement order):
    if cur ≥ frames(e.srcFrom)  OR  tCap ≥ e.engineOutputTime + RT + 0.5·beat:   // position trigger, plus time failsafe
        TRANSPLANT(frames(e.srcTo) − frames(e.srcFrom) + (cur − frames(e.srcFrom)))
        epoch++ ; suppress coarse relocations for 8 bars (unless LOST)
```

- **[P]** Cued repeat of the chorus at a bar line: recovered within 1 frame. Median error 18 ms; 96.5% within 100 ms and 98.9% within 1 beat over the whole take. A cue sent 120 ms early gave the same result.
- **[U]** If players jump late, allow a backward correction of up to 0.5 s for 1 s after a transplant (the SETTLE clamp with R = 0.5 s). This is not tested.
- A cue **sets the prior**: the coarse tier treats `srcTo` as the expected position, and its hysteresis is raised for 8 bars.

### 6.2 Coarse tier (inferred relocation)

Its job is to find the player after an uncued jump, restart or skip. It follows Arzt & Widmer 2010 ("any-time" tracking) **[V]**, cut down to analysis-provided candidates:

- **Arzt's original [V].**
  - Low-resolution features: convolve the high-resolution features per dimension with a 30-frame (600 ms) Hann window, downsample ×15 (300 ms hop), normalise to sum 1, Euclidean distance.
  - The Rough Position Estimator does greedy backward alignments over the last 9 s, at most 3 steps in one direction, and keeps hypotheses with similarity ≥ 0.95.
  - The decision maker needs ≥ 5 s per matcher. It sums cost differences against the trusted matcher, rejects when the sum < −2·c_t, accepts when it > 10·c_t, and doubles the accept threshold for structure-equivalent segments.
  - Reported recovery: median 7.4–10.4 s after random starts; 9.3–14.7 s after skips.
- **What I changed, with reasons [P]:**
  1. **Separate normalisation**: the onset part sums to 1 with weight 0.5; the chroma part has L2 = 1 with weight 1.0. With a single sum-to-1 the onset part dominated, and the tier "relocated" from the chorus to the verse.
  2. **Equal freedom for the incumbent.** A candidate's best (start, evidence length) was compared with a single incumbent path, so the minimum over many hypotheses was biased low and caused false jumps. Score the incumbent the same way: a linear trajectory ending at `cur`, best of shifts −2..+2 low-res frames.
  3. **Equivalence check**: no jump if the candidate's reference passage looks like the incumbent's (reference self-similarity).
  4. **Act only when LOST.** In "aggressive" mode (margin 0.2, 3 confirmations, always on) the prototype still made false relocations. LOST-only made **0 false relocations** on the steady, drift and step fixtures.

```
every 15 frames (300 ms):
  liveLR.push( lrNorm( causalHann600ms(F_live)[now] ) )
  if state ∉ {TRACK, LOST} or fewer than 8 s of liveLR or < 2 s since the last seed: return
  for k in [4 s .. 8 s] step 2 LR frames:                // evidence length (13..26 LR frames)
     cInc_k = min_{δ∈−2..2} meanDist(liveLR[−k:], refLR along a line ending at cur + δ, slope κ̂)
     for s in candidates:                                // section starts + cue targets (+ Phase-3 bar-graph targets)
        cCand = meanDist(liveLR[−k:], refLR along a line starting at s, slope κ̂)
        keep the best rel = cCand / cInc_k
  margin, need = LOST ? (0.05, 2) : (MONITOR_ONLY ? ∞ : (0.20, 3))
  if rel < 1 − margin and |implied − cur| > 1 bar and not equivalent(cand, inc):
      count confirmations (same implied ± ½ bar); when ≥ need:
         TRANSPLANT(implied − cur); SETTLE 1 s (prior σ = 0.35 beat around implied)
  else if MONITOR_ONLY: log the suggestion (diagnostics UI)
equivalent(cand, inc) := meanDist(refLR along cand, refLR along inc) < 1.0 · cInc
```

- **Prefer the next linear occurrence [U].** Among candidates whose `rel` is within 5% of the best, take the one with the smallest *forward* distance from `cur` (wrapping to backward ones last). This is Arzt's "shortest jump" and "linearly next segment" strategy **[V]**.
- **[P] Uncued repeat of the chorus, LOST-only coarse tier, transplant on relocation.** First relocation 2.8 s after the jump. Recovered (within 1 beat for ≥ 2 s) after 8.2 s; 87.7% of the take within 1 beat. Without the coarse tier: 16.1 s and 77.4%. Re-seeding instead of transplanting: 24.9 s.
- This matches the literature: inferred jumps take seconds, cues take one frame. **Cues are the product's primary navigation; inferred relocation is a safety net.**

---

## 7. Tempo and position controller (drives the playback rate)

### 7.1 Coordinates

- **Source seconds** `x`: a position in the original recording.
- **Arrangement seconds** `a`: monotonic time along the rendered arrangement, the concatenation of source segments between jump edges. The engine keeps `arrMap: [{aStart, srcStart, srcEnd}]`.
- The follower reports `arrSec` using the edges it has taken (its epoch). The engine knows, for its planned output, `a_plan(t)`, the arrangement position it will emit at context time t.
- **All errors are computed in arrangement seconds.** In raw source seconds, the gap between "engine jumped" and "follower crossed the edge" would look like a huge error.

Rate `r = da/dt` is the stretcher ratio, where 1 means the recording's own tempo.

**Tempo prior (LTE).** κ = 1 means "the player follows the recording's own expressive tempo curve". Ritardandi and pushes in the recording are predicted for free, because the target moves in source seconds. That is the ACCompanion's Linear Tempo Expectation, with the recording as the reference performance: 23.3 ms mean onset error against 81.9 ms for plain linear error correction (from the research notes, IJCAI 2023). The **beat grid** sets H, δ and the seek quantisation in beats.

Optional "steady click" prior: `κ_ref(x) = BPM_user / BPM_rec(x)`, for players who ignore the recording's drift **[U]**.

### 7.2 Control law

At each scheduler tick (Δt = 25 ms), take the latest update `u = (tCap_k, a_k, c_k, state)`. Rate segments for output time `t_s ≥ now + L_sched` are what can still change; `L_sched = stretch.latency() + 0.05 s`, and `latency()` was measured at 0.12 s (default) / 0.14 s (cheaper) at 48 kHz, per `runtime-libs.md`.

```
Knob f ∈ [0,1] (0 = lead, 1 = follow), default 0.6:
  τ_κ    = 20 − 17.5·f  s      (tempo adaptation;            f=0.6 → 9.5 s)
  τ_lead = 15 + 105·f   s      (pull back to κ_ref;          f=0.6 → 78 s)
  H      = (8 − 7·f)    beats  (phase-convergence horizon;   f=0.6 → 3.8 beats)
  δ      = 40 − 25·f    ms     (phase dead-band;             f=0.6 → 25 ms)
  Δκmax  = 0.05 + 0.20·f       (max |κ̂ − κ_ref|;            f=0.6 → 0.17)
Fixed:  S_max = 0.2 /s (rate slew = 2 % per 100 ms);  r ∈ [0.75, 1.5];  κ_ref = manual tempo setting (default 1)

1) Measured tempo:  κ_meas = least-squares slope of (tCap, a) over updates in [tCap_k − 4 s, tCap_k − 0.5 s]
                    with c ≥ 0.5 and ≥ 2 s of points (otherwise undefined)
2) Tempo state:     if state ∈ {TRACK, SETTLE} and κ_meas defined:
                        κ̂ += Δt · [ c·(κ_meas − κ̂)/τ_κ − (κ̂ − κ_ref)/τ_lead ]
                    if SILENT or LOST: hold κ̂ (no update) for 8 s, then κ̂ += Δt·(κ_ref − κ̂)/(τ_lead/4)
                    κ̂ = clamp(κ̂, κ_ref − Δκmax, κ_ref + Δκmax)
3) Target:          a*(t_s) = a_k + κ̂ · (t_s − tCap_k + RT_eff)          RT_eff = RT_cal + o_feel − b_alg
4) Phase error:     e = a*(t_s) − a_plan(t_s)
                    e_db = sign(e)·max(|e| − δ, 0) · c
5) Command:         H_s = H · beatLen_src(a_plan) / κ̂                  (beats → context seconds)
                    r_cmd = κ̂ + e_db / H_s
6) Limits:          r = clamp(r_prev + clamp(r_cmd − r_prev, −S_max·Δt, +S_max·Δt), 0.75, 1.5)
7) Seek instead of extreme rates:
                    if c ≥ 0.5 and |e| ≥ 0.5 beat for ≥ 2 beats, or |e| ≥ 1 beat, or |r_cmd − κ̂| > 0.15 for ≥ 1 beat:
                       schedule an engine jump at the next beat (f ≥ 0.5) or next downbeat (f < 0.5)
                       to position a*(t_jump); short crossfade; skip the drum stem for that beat (engine's choice)
                       then treat it as an internal edge (the follower is told; its position does not change)
8) Spiral guard [U]: if κ̂ − κ_ref moves monotonically by ≥ 0.04 within 30 s while sign(mean e) is constant,
                    freeze κ̂ for 10 s and raise the diagnostic "check latency calibration".
```

`b_alg` is the follower's signed bias (mean error), measured on the bench (§9). It starts at 0.

### 7.3 Why these constants (closed-loop simulation) **[P]**

Setup:

- The "virtual player" is a beat-level sensorimotor model: phase correction α = 0.4, period correction β = 0.08, pull to its own preferred tempo γ (0.02 = compliant, 0.2 = stubborn), plus 8 ms motor noise.
- The follower is modelled as delayed (46 ms window + 10 ms) with 20 ms of noise. L_out = 20 ms, L_in = 10 ms. Each run is 180 s.

| Controller | Player | RT error | Tempo at end | Median abs. asynchrony |
|---|---|---|---|---|
| reactive (slope + latest detection, no latency compensation) | pref 1.00 | 0 | 0.997 | **91.6 ms** (backing late), rate jitter 20× ours |
| ours f = 0.6 | pref 1.00 | 0 | 1.000 | 6.8 ms |
| ours f = 0.6 | pref 1.00 | **+30 ms** | **1.026** (speeds up) | 6.2 ms |
| ours f = 0.6 | pref 1.00 | −30 ms | **0.979** (slows down) | 7.2 ms |
| ours f = 1.0 | pref 1.00, compliant | **+30 ms** | **1.183** (runaway) | 15.9 ms |
| ours f = 0.3 | pref 1.00, compliant | +30 ms | 1.007 | 6.7 ms |
| ours f = 0.3 / 0.6 / 1.0 | pref 0.95, stubborn (γ 0.2) | 0 | 0.991 / 0.979 / **0.955** | 27.7 / 20.5 / 6.5 ms |

Reading:

1. **Prediction with timestamps removes the latency lag.** The reactive controller trails the player by the full detection + I/O latency.
2. **A miscalibrated round trip *is* the mutual slow-down (or speed-up) loop.** The sign of the RT error sets the direction, as Chafe's delay experiments predict. The lead bias (τ_lead) and Δκmax bound it, and a lower f damps it. So: **follow mode requires the loopback calibration** (MLS/chirp: 0.48–1.09 ms residual in the Hi-Audio work, against 20–59 ms off when relying on `outputLatency`, per the report). Keep f ≤ 0.6 by default.
3. The knob behaves as intended. With a stubborn player who wants −5%, f = 1 follows fully (0.955), f = 0.3 mostly leads (0.991), and the asynchrony grows as the backing leads.

### 7.4 Freeze in silence (Antescofo, the ACCompanion runaway) and other behaviours

- In SILENT or LOST, c = 0, so there is no phase correction and κ̂ is held. The backing keeps the last tempo; it does not drift to the recording's tempo and does not stop. Antescofo freezes tempo after silences and jumps (from the research notes). The ACCompanion's runaway tempo after a held chord is the failure this avoids.
- While the reference itself is silent (`ref.active` = 0 near the backing's position) and the player is also silent, nothing changes. The backing leads through guitar tacets.
- When the player improvises or noodles over a section, LOST(a)/(c) fire, c goes to 0, and the backing holds tempo: "vamp/lead" behaviour.

---

## 8. Latency compensation

Definitions: L_out is engine output → ear (device + OS; the stretcher's internal latency is absorbed by scheduling in output time). L_in is mic → captured sample.

The player's sound captured at `tCap` was made at `tCap − L_in`. The engine audio emitted at context time t is heard at `t + L_out`. To put engine output at t in sync with the player at the moment it is heard:

```
a*(t) = a_k + κ̂·((t + L_out) − (tCap_k − L_in)) = a_k + κ̂·(t − tCap_k + RT),     RT = L_in + L_out
```

**Only the measured round trip appears.** No reliance on `outputLatency` is needed for the control law. Use `outputLatency` only to detect Bluetooth (> 60 ms ⇒ warn and disable follow mode). Asynchrony in bench logs also needs only RT: `A = tCap − t_emit(s) − RT` (§9.3).

| Delay | Value | How it is handled |
|---|---|---|
| Round trip RT (device in + out) | measured by loopback at setup and stored per device pair | used in `a*` and in the bleed delay `D_RT`. A user "feel" offset `o_feel` ∈ [−50, +50] ms is added (positive = backing laid back) |
| Stretcher latency | `latency()` 0.12–0.14 s at 48 kHz (runtime-libs) | schedule segments ≥ `latency()` + 50 ms ahead (`L_sched`). The prediction horizon `t_s − tCap_k` therefore reaches about 0.25–0.3 s, which κ̂ covers |
| Detection delay (sound → update available) | window NFFT/sr (42.7–46.4 ms) + hop wait (≤ 20 ms) + worker poll (≤ 10 ms) + render quantum (2.7 ms) + compute (< 1 ms) ≈ 60–80 ms **[U, estimate]** | nothing to compensate explicitly: every update carries `tCap`, and the target extrapolates from `tCap` |
| Algorithmic bias of the forward path | signed mean error, measured per bench take | `b_alg`, subtracted in `RT_eff` |
| Scheduler jitter | 25 ms tick, 100–200 ms lookahead (report) | segments carry explicit `output` and `input` |

The loopback test should be played **through the same engine path**: a click or chirp stem fed through the stretcher at rate 1. RT then includes any fixed engine offset that `schedule()`'s output-time convention fails to absorb. **[U]** Whether Signalsmith's `output` time already includes its internal latency was checked offline with bursts by the runtime-libs scout. Re-check it in the loopback test.

---

## 9. Test bench

### 9.1 Recording a take (stored in OPFS, replayable)

- `mic.f32` (mono, context sample rate) and `backingTap.f32`, both with the context frame index of sample 0
- `engineLog`: every `schedule()` segment `{output, input, rate, active}`, plus `arrMap` and the jump edges
- `cueLog`: `{tCtx, cue, edge}`
- `followerLog`: every `FollowerUpdate`; `controllerLog`: `{t, κ̂, e, r}` per tick
- `calib`: `{RT, G[b], noiseFloorDb, outputLatency, baseLatency, sampleRate}`
- Offline **replay** pushes `mic.f32` and `backingTap.f32` through the same worker code at full speed. The follower is deterministic, so re-scoring after a code change needs no new take.

### 9.2 Ground truth (GT): mapping g: live capture time → arrangement seconds

1. **Fixed-rate take (default bench mode).** Follow is off; the rate r₀ is fixed (1.0, or 0.9/1.1 for the manual-tempo cases); the player plays along. Then `g(tCap) = a_engine(tCap − RT)`, i.e. what they heard when they played.
   - Assumption: the player was in sync within normal ensemble asynchrony (30–40 ms between human players, per Keller as cited in the research notes). Report the GT uncertainty as ±35 ms.
   - Replaying these takes through the follower measures follower error on real guitar against the real stem.
   - Takes at r₀ ≠ 1 test κ ≠ 1.
2. **Offline DTW "silver" GT** for free-tempo takes: full banded DTW (with backtracking) between the take and the stem, on the same features.
   - Dixon's offline alignment averaged 23 ms of error against 59 ms online **[V]**.
   - Arzt used offline alignments as GT for jump tests **[V]**.
   - Cross-check it on fixed-rate takes, where both GTs exist.
3. **Synthetic warps** (§10): exact GT.
4. Optional manual onset annotation of a few takes, for an absolute check.

### 9.3 Metrics (per take; also pooled)

Follower error at each GT-evaluable live frame, **only frames with the gate open** (silence reported separately): `e_i = arrSec_i − g(tCap_i)`, in ms; "1 beat" is the local beat length from the bar grid.

| Metric | Definition |
|---|---|
| median \|e\|, mean \|e\| (AAE), p95, signed mean (bias → `b_alg`) | over active frames |
| % ≤ 50 ms, ≤ 100 ms, ≤ 1 beat | plus Matchmaker's ladder 50/100/500/1000/2000 ms **[V]** |
| AAE and MAE (median) excluding \|e\| > 2 s, plus the excluded fraction ("lost rate") | Matchmaker's protocol: errors > 2 s excluded from AAE/MAE **[V paper]** |
| Event-wise error | the same, sampled at GT beat times and at live onsets (offline onset detection) |
| Beat-unit errors | also in beats, with tolerances 0.05/0.1/0.3/0.5/1/2 beats (matchmaker's `TOLERANCES_IN_BEATS`) **[V code]** |
| **Time-to-recover** after each cue or synthetic jump at t_j | `min t − t_j` such that \|e\| ≤ 1 beat holds for ≥ 2 s; also the ≤ 100 ms version; landing error at the first downbeat after t_j; median and max over events |
| False relocations per hour | coarse relocations or seeks on takes with no jump |
| **Tempo error** | κ_gt(t) = slope of g over a centred 2 s window (or per beat). Report median \|κ̂ − κ_gt\| in %, RMS, **lag** (argmax of the cross-correlation), and settling time after steps (to within 2%) |
| **Closed-loop asynchrony** (follow on) | for each live onset n: A_n = tCap_n − t_emit(g(tCap_n)) − RT, where t_emit(s) is when the engine emitted arrangement position s (from engineLog). Median \|A\|, mean A, % ≤ 30 ms and ≤ 50 ms |
| Controller health | std of Δr per 100 ms (rate jitter), seeks per minute, κ̂ drift over 2 min in "steady intent" takes, time with c = 0 |
| Latency calibration | RT median and spread over 5 loopback runs; difference from `outputLatency + baseLatency` (diagnostic) |

### 9.4 Bench pages (UI)

1. **Latency:** run the loopback 5× and show RT (median ± spread). Then "mute your guitar" for 5 s to estimate G[b].
2. **Record take:** pick fixed rate or follow mode, play, save.
3. **Score:** choose the GT source and show the table above, an error-versus-time plot, κ̂ against κ_gt, and the jump events.
4. **Replay:** re-run any stored take with the current follower build, against stored metrics.

---

## 10. Synthetic self-test (headless acceptance)

### 10.1 Tier A: deterministic, no model weights, runs in Node 24

- **Fixture generator** (a port of `guitar-follower-proto/proto_synth.py`): seeded PRNG; Karplus-Strong strings via the recursive filter `y[n] = x[n] + g/2·(y[n−N] + y[n−N−1])`; 6-string strums staggered 12–18 ms.
- **Score:** 40 bars at 120 BPM: verse (8 bars of strums), chorus (8 bars of 8th-note strums), **tacet 4 bars**, riff (8 bars of single 8th notes), chorus (8), end.
- **Reference vs live.**
  - Reference timbre: bright 0.5, decay 0.996, plus "separation bleed" of synthetic drums at 0.03.
  - Live: a different timbre (bright 0.8, decay 0.993, tanh drive 4, tilt EQ), gain −4.4 dB, onset jitter σ = 12 ms, speaker bleed of drums at 0.05 (kept as a separate track to drive the bleed-aware gate), white noise at −50 dBFS.
- **Fixtures** (live tempo curve r(beat) relative to the reference):
  - `steady`: 1.0
  - `drift`: 1.0 → 1.12 (beats 32–64) → 0.90 (64–96), hold, back to 1.0 by 144
  - `step`: 1.0 → 1.15 at beat 48
  - `jump`: sections replayed in the order verse, chorus, **chorus again**, tacet, riff, chorus, end; 1.05× after beat 40. Two variants: cued (edge at the bar line) and uncued.
- **GT:** live time → live beat (tempo map without jitter) → arrangement map → reference seconds. For `jump`, the error is **equivalence-aware**: the minimum over content-identical reference positions (verse bars 0–3 ≡ 4–7; chorus bars 8–11 ≡ 12–15 ≡ 28–31 ≡ 32–35).
- **Runner:** `node tests/follower-selftest.mjs` imports the same `features.js`, `gate.js`, `oltw.js` and `coarse.js` modules the worker uses (pure ESM; fft.js is ESM-shimmed). It prints JSON and exits non-zero on failure.

**Acceptance thresholds.** Active frames, excluding the last 4 s; "beat" = 500 ms. They come from the prototype's final configuration with some margin.

| Fixture | Median \|e\| | ≤ 100 ms | ≤ 1 beat | Other | Prototype got |
|---|---|---|---|---|---|
| steady | ≤ 30 ms | ≥ 95% | ≥ 99% | 0 relocations | 20 ms, 99.1%, 100% |
| drift | ≤ 30 ms | ≥ 90% | ≥ 97% | 0 relocations | 16.4 ms, 97.4%, 99.7% |
| step +15% | ≤ 50 ms | ≥ 60% | ≥ 85% | 0 relocations | 30 ms, 68.7%, 87.6% |
| jump, cued | ≤ 30 ms | ≥ 90% | ≥ 97% | recovery ≤ 0.5 s | 18 ms, 96.5%, 98.9%, 0.01 s |
| jump, uncued | — | — | ≥ 80% | first relocation ≤ 6 s, recovery ≤ 12 s | 87.7%, 2.8 s, 8.2 s |
| controller simulation (port of `proto_controller.py`) | — | — | — | f = 0.6, exact RT: \|tempo drift\| ≤ 1% over 180 s, median \|A\| ≤ 15 ms; reactive baseline must be worse | 0.0%, 6.8 ms |

Tier A should also run a **bleed-gain estimation** variant: G estimated from a 5 s "guitar muted" segment rather than the true value **[U]**, and a **headphones** variant with no bleed.

### 10.2 Tier B: the real stem, warped (browser, headless)

- **Where:** a page at `/tests/follower-tierB.html`, served by the project's COOP/COEP Python server and driven by Playwright Chromium (`chromium-1255` from the cache; install the `playwright` npm package only in the scratch directory). Use `--autoplay-policy=no-user-gesture-required`.
- **Input:** an OPFS-cached separated guitar stem, plus the other stems for bleed.
- **Rendering:** in an `OfflineAudioContext` at 48 kHz, play the guitar stem through **Signalsmith Stretch** (the patched vendored build) with an explicit schedule of rate segments for the fixture's warp curve (drift, step and jump curves as in Tier A). The runtime-libs scout verified that Signalsmith renders correctly offline with explicit schedules.
- **Corruption:** tanh `WaveShaperNode` (drive 4) → tilt `BiquadFilterNode`s → −4 dB. Add the other stems, warped identically, at −20 dB (speaker bleed), plus noise at −50 dBFS.
- **GT** = the integral of the schedule, `input(output)`. Confirm the stretcher's fixed offset in a rate-1 pass by cross-correlating the output with the dry stem.
- **Run:** stream the rendered buffer through the follower modules frame by frame (offline, at full speed), with the "bleed" track as the backing tap.
- **Thresholds:** report-only on the first runs, because there is no evidence yet. Then gate at roughly the Tier A drift and step numbers minus 10 points.
- **Caveat:** this tests stretcher artifacts and stem quality, but not real guitar-against-stem timbre mismatch. Only bench takes with a real guitar do that.

---

## 11. Prototype (evidence behind the [P] items)

Files: `guitar-follower-proto/` next to this document, in Python + numpy/scipy.

- `proto_synth.py`: fixtures.
- `proto_follow.py`: feature and DP comparison.
- `proto_jump.py`: the final fine tier, coarse tier, cues and transplant.
- `proto_controller.py` and `proto_controller_sweep.py`: closed-loop simulation.

Reproduce from a scratch directory (not under Projects):

```sh
python3 -m venv venv && ./venv/bin/pip install numpy scipy
for s in steady drift step jump; do ./venv/bin/python proto_synth.py fixtures/$s.npz $s; done
# final configuration (results in §10.1 table)
MAXRUN_V=2 LOST_ONLY=1 CO_MODE=transplant CUE_MODE=transplant ./venv/bin/python proto_jump.py fixtures/drift.npz 1
CUE_AT=31.42 CUE_TO=16.0 MAXRUN_V=2 LOST_ONLY=1 CO_MODE=transplant CUE_MODE=transplant ./venv/bin/python proto_jump.py fixtures/jump.npz 1
./venv/bin/python proto_controller.py ; ./venv/bin/python proto_controller_sweep.py
```

Final-configuration results (frame errors on active frames; 1 beat = 500 ms):

| Fixture | Median | Mean | p95 | ≤ 50 ms | ≤ 100 ms | ≤ 1 beat |
|---|---|---|---|---|---|---|
| steady | 20 ms | 13.7 ms | 40 ms | 98.0% | 99.1% | 100% |
| drift | 16.4 | 23.8 | 67.9 | 91.8 | 97.4 | 99.7 |
| step +15% | 30 | 165 | 768 | 59.9 | 68.7 | 87.6 |
| step, transplant at re-entry | 20 | 97.8 | 534 | 67.8 | 76.4 | 93.9 |
| drift, transplant at re-entry | 20 | 70.9 | 463 | 78.9 | 86.1 | 96.2 |
| jump, cued | 18 | 31.8 | 75 | 90.8 | 96.5 | 98.9 |
| jump, uncued, coarse tier LOST-only | 20 | 411 | 1384 | 70.9 | 75.8 | 87.7 |
| jump, uncued, no coarse tier | 20 | 1042 | 6974 | 70.4 | 75.1 | 77.4 |

Re-entry policy: a fresh seed with a prior (default) is better on drift and worse on step than transplanting. The synthetic player re-enters at its *own* tempo, not with the backing, which is harsher than reality. Re-decide on the bench.

How these numbers compare (different instrument and data, so for orientation only):

- Matchmaker's OLTW-Arzt on solo piano: median 91 ms, 58% ≤ 100 ms **[V]**.
- Dixon 2005 online: mean 59 ms, median 20 ms **[V]**.
- Arzt's simple tempo model: 89.7% of notes within 250 ms **[V]**.

The synthetic guitar is much easier than real playing: same notes, perfectly separated reference, and 12 ms of jitter.

---

## 12. Open questions, unverified items, blockers

1. **Real-world accuracy is unknown.** Every [P] number is Karplus-Strong synthetic. The first bench task is fixed-rate takes of real guitar against the HTDemucs-6s guitar stem. Demucs warns of guitar bleed; separation distorts attacks but not onset timing (Ding 2026, per the research notes).
2. **SCNet fallback** (no guitar stem): the follower would align against `other`. Expect it to be worse; untested.
3. **Bleed-gain estimation** (§3.1) is untested. The prototype used the true bleed signal. With loud speaker bleed and an open-back amp, the gate may still mis-fire; headphones remove the problem.
4. **Coarse tier**: "prefer next linear occurrence", LOST condition (c), and the monitor-only suggestions UI are not prototyped.
5. **Tempo adaptation** (Arzt score alteration) gave mixed results; it stays off by default.
6. **Controller**: the knob mappings, seek rule and spiral guard are designs. Only the core law (prediction, τ_κ, τ_lead, H, δ, slew) was simulated, and against a model player, not a person.
7. **JS performance** is estimated, not measured: < 0.5 ms per frame for the DP and features at 50 fps.
8. **Signalsmith output-time semantics** relative to its internal latency need confirming in the loopback test (§8).
9. **Not accessed:** Arzt, Widmer & Dixon ECAI 2008 (paywalled); the backward-forward strategy is known only from matchmaker's code. Arzt & Widmer ISMIR 2015 (multiple references) was not fetched. The MATCH Java original was not fetched; I read the C++ Vamp port.
10. **Licence note for the implementation:** MATCH Vamp is **GPL-2** **[V]**, so do not copy its code; the parameter values and algorithm descriptions above are restated. Matchmaker is **Apache-2.0** **[V]**, which permits porting with attribution if code is adapted. The plan is a clean JS implementation from this spec.

---

## 13. Sources read for this spec

- Dixon, "Live Tracking of Musical Performances Using On-Line Time Warping", DAFx 2005. PDF `dafx.de/paper-archive/2005/P_092.pdf`. Read: recurrence (3) with diagonal weight 2; the GetInc pseudocode; MaxRunCount = 3 (slope 1/3..3); c = 500 frames (10 s); 46 ms Hamming window (2048 points), 20 ms hop, 84 bins, rectified difference, Euclidean (Eq. 4–5); online mean 59 ms / median 20 ms, offline 23 ms.
- Arzt & Widmer, "Towards Effective 'Any-Time' Music Tracking", STAIRS 2010. `cp.jku.at/research/papers/Arzt_Widmer_STAIRS_2010.pdf`. Read: wa = 1, wb = 2, c = 500; low-res 600 ms Hann, ×15 downsampling, sum-to-1, Euclidean; RPE over 9 s with greedy search (max 3 steps per direction), similarity ≥ 0.95; 3–4 matcher instances; decisions after ≥ 5 s; r = 2, s = 10; structure model.
- Arzt & Widmer, "Simple Tempo Models for Real-Time Music Tracking", SMC 2010. `cp.jku.at/research/papers/Arzt_Widmer_SMC_2010.pdf`. Read: n = 20 onsets ≥ 1 s old, 3 s window, Eq. 1 weights, alteration rules, max 3 alterations in a row; results (OP 83.2 → 89.7 → 91.1%; miss = > 250 ms).
- Matchmaker (pymatchmaker) source: `github.com/pymatchmaker/matchmaker`, v0.5.2, Apache-2.0, commit 6e6f271 (2026-11-24).
  - Read: `features/audio.py` (LSE / chroma processors, `FRAME_RATE = 30`, `SAMPLE_RATE = 44100`); `dp/oltw_arzt.py` and `dp/dtw_loop.pyx` (window 10 s, step_size 3, Manhattan, weights 1/1/1, `D/(i+j+1)`, clamp); `dp/oltw_dixon.py` (weights 1/1/2, Euclidean, MaxRunCount 3).
  - Also: `dp/oltw_arzt_multi_fold.py` (selection window 50, margin 0.05); `utils/tempo_models.py` (Arzt tempo model defaults; Kalman 0.03/0.0213; linear SMS η_t 0.3, η_p 0.7); `utils/eval.py` (beat tolerances); `methods.yaml` (dixon ⇒ LSE at 50 fps).
- Matchmaker paper, arXiv 2510.10087 v1 (HTML), read via fetch: 44.1 kHz, 30 fps; the AR/AAE/MAE definitions and the > 2 s exclusion; Table 4 feature MAE and latency; Table 2 uses chroma.
- MATCH Vamp plugin source, `github.com/c4dm/match-vamp` (GPL-2; last commit 2016-06-10).
  - Read: `FeatureExtractor` (crossover bin `2/(2^(1/12)−1)`, `minFrequency` 150 Hz); `FeatureConditioner` (sum-to-1 relative to frame energy, silence threshold 0.01, decay 0.99).
  - Also: `DistanceMetric` (Manhattan, log-sum weighting `(8 + ln sum)/10`, noise 1e−3·dim); `Matcher` (blockTime 10 s, maxRunCount 3, diagonalWeight 2.0 and its documented trade-off).
- Project research (not re-verified here): `reports/Adaptive stem play along tool.md` (latency, LTE vs reactive, Antescofo, ACCompanion failure modes), `research_notes/.../performer_tracking.md`, `adaptive_playback_engine.md`, and the sibling scouting docs `runtime-libs.md` (Signalsmith 1.3.2 API, latency, schedule bug; fft.js timing; ringbuf.js) and `separation-models.md` (stem indices, 44.1 kHz).
