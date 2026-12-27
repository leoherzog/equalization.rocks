# Session Musician: architecture

Session Musician is the first tab of https://equalization.rocks/ and runs in browsers from 2025 or later (Chrome and Edge 135, Firefox 144, Safari 26.2); the other tabs (Signal Chain, Mixer) work in older ones too. A musician picks a local song file. The app separates it into stems in the browser, mutes the player's instrument (guitar, bass, keys, vocals or drums) and plays the other stems back. The band can follow the player's tempo and position, take footswitch cues, and make light, rule-based arrangement changes. A test bench measures latency and alignment.

This document describes how the tab is built: its modules, protocols, stored data, algorithms and tests. AGENTS.md covers the host page and the repository's working rules. Where this document and a file in `docs/research/` disagree, this document wins; §14.3 lists the deviations and why, and the decisions about phones and tablets.

Code comments cite the section numbers, the decision numbers (D1 to D63, §14.3) and the item numbers of §14.4, so all three stay fixed when text is added or removed.

## 0. Reading guide and ground rules

### 0.1 Source documents (read the section cited, not the whole file)

| Short name | File | Owns the facts about |
|---|---|---|
| SEP | `docs/research/separation-models.md` | model assets, HTDemucs-6s and SCNet DSP recipes, ORT settings, Hugging Face fetching |
| ANA | **Appendix A of this document** | Beat This!, DBN, LinkSeg, CQT/ChordMini, key, jump graph |
| RT | `docs/research/runtime-libs.md` | vendored libraries, ORT loading, Signalsmith API and patch, dev server |
| IN | `docs/research/input-apis.md` | footswitch sources and manager, guitar capture, AudioContext options, loopback calibration |
| GF | `docs/research/guitar-follower.md` | follower features, gate, OLTW, coarse tier, controller, bench metrics, self-tests |
| PROTO | `docs/research/guitar-follower-proto/*.py` | Python prototype behind GF's numbers (port, do not import) |

> **ANA is Appendix A.** It holds the facts about the analysis models, checked against the Hugging Face API, the ONNX graphs, the model cards and the pinned upstream code. `[ANA §2.3]` means "Appendix A, §A2.3".

Citations look like `[SEP §3]` or `[GF §7.2]`.

### 0.2 Conventions

- **No build step.** Plain ES modules (`.js`, `type="module"` everywhere, including workers and worklets), JSDoc types, no TypeScript, no bundler, no npm runtime dependencies. Node 24 runs the pure-module unit tests directly.
- **Pure modules stay pure.** Files under `js/contracts/`, `js/dsp/`, `js/analysis/`, `js/separation/` (except `backend.js`), `js/follow/` (except `capture.js`, `follow-service.js`), `js/engine/planner.js`, `timemap.js`, `splicer.js`, `js/nav/*.js` (except `install()`), `js/bench/metrics.js`, `js/features.js` and `js/input/*.js` (except `sources/*`) must not touch `window`, `document`, `navigator` or Web Audio at import time, so `node --test` can import them. Browser globals are used only inside functions that are called in the browser.
- **Worklet-safe modules.** `AudioWorkletGlobalScope` has no `URL`, `TextDecoder`, `setTimeout` or `performance`. A module that a worklet imports (today only `js/contracts/sab-layouts.js`) imports nothing and uses only ECMAScript built-ins, `Atomics` and `SharedArrayBuffer` at module scope.
- **Shared memory and platform APIs.** Web Audio (`copyFromChannel`, `copyToChannel`) and WebCrypto reject views on a `SharedArrayBuffer` ("must not be shared"). Copy with `pcmView.set(audioBuffer.getChannelData(c))` / `audioBuffer.getChannelData(c).set(pcmView)` (helpers in `sab-layouts.js`), and hash only non-shared buffers.
- **OPFS locks.** A default `createSyncAccessHandle()` is an exclusive lock: a second handle on the same file, from any worker or tab, throws `NoModificationAllowedError`, and so does `createWritable`. Readers open with `createSyncAccessHandle({mode: 'read-only'})` (several may coexist); writers use the default mode; every handle is closed in a `finally`. Nothing deletes or overwrites a song directory while a job holds handles in it (§5.1).
- **Units.** Time in seconds (`number`, float64) unless a name ends in `Ms` or `Frames`. "Context time" `t` is `AudioContext.currentTime` seconds. "Song time" `x` is seconds in the original recording. "Arrangement time" `a` is monotonic seconds along what has actually been rendered (§7.1). Gains in dB unless the name ends in `Gain`. Bars and beats are 0-based indices; `beatInBar` is 1-based (1 = downbeat) as in ANA.
- **Sample rate.** Every audio buffer in the app, the separator output and the `AudioContext` run at **44,100 Hz** (`SAMPLE_RATE`). Analysis models get 22,050 Hz through an exact 2:1 decimator (§6.1).
- **Attribution.** A file that ports code or recipes from a third-party source starts with a comment naming the source, commit and license (for example `// Port of musetric packages/cqt planDecode.es.ts @ <commit>, MIT`). MATCH Vamp is GPL-2: restate parameters only, never copy code [GF §12.10].
- **Logging.** `console.debug` for diagnostics, `console.warn` for degraded paths, never `console.log` in shipped code. Errors that the user must act on go through the bus `error` event (§3.6).
- **Large files.** Never commit model weights, test songs or other files over 5 MB. ORT's `.wasm` files are fetched at run time (§1 Deployment), and the local model mirror keeps its copy outside the repository. Scratch root: `~/.cache/session-dev/session-build/`, written `$S` below. The Web Awesome package stays in an untracked `node_modules/` (AGENTS.md "Versioning").
- **Downloads are untrusted data.** Each download goes into its own new empty directory; scripts live elsewhere; Python that reads downloads runs as `python3 -I`.

## 1. Directory layout

```
equalization.rocks/
  index.html                       host page; Session Musician's markup in #tpl-session-gate and #tpl-session (§11.2)
  404.html                         what Cloudflare Pages serves for a missing path (§1 Deployment)
  styles.css                       host styles plus the "Session Musician" section (§11.5)
  app.js, tabs.js                  host entry module and the tab, hash and title owner (§11.1)
  signalchain.js, mixer.js, …      the host's Signal Chain and Mixer tabs (AGENTS.md)
  README.md, AGENTS.md             public description; the repository's working rules
  _headers                         cross-origin isolation headers for Cloudflare Pages (§1 Deployment)
  docs/
    ARCHITECTURE.md                this file
    PHONE-CHECKS.md                25 steps for a person with an iPhone, an iPad and an Android phone (§13.6)
    research/                      background reports on models, libraries and algorithms (read-only)
  vendor/                          third-party runtime files, pinned, with VENDOR.md
    VENDOR.md
    onnxruntime-web/1.31.1/        ort.webgpu.min.mjs, ort.wasm.min.mjs and the glue of each, LICENSE (the .wasm files: §1 Deployment)
    signalsmith-stretch/1.3.2/     SignalsmithStretch.mjs (patched, seven hunks, §7.9), LICENSE
    fft.js/4.0.4/                  fft.mjs (ESM shim), LICENSE
  js/
    boot.js                        gate in the Session Musician panel, mount, then dynamic import of app.js
    gate.js                        browser check, the gate's texts, wait for the components (pure)
    lock.js                        one-tab lock and its take-over
    app.js                         composition root: creates AppContext, installs features (§2.1)
    features.js                    the fixed FEATURES list as pure data (read by app.js and boot.js)
    contracts/                     shared constants, types, protocols, SAB layouts, grid queries
      constants.js  stems.js  instruments.js  models.json  models.js  ort-wasm.json
      types.js  messages.js  events.js  sab-layouts.js  schema.js  grid.js
    util/
      rpc.js                       worker RPC client/server
      worker-pool.js               lazily created, shared worker RPC clients
      ort.js                       ORT with its run-time binary, for every thread that runs a model
    state/
      store.js  settings.js        app state store, persisted settings
    ui/
      router.js modal.js announcer.js token-color.js format.js settings-view.js errors.js shortcuts.js
      wa.js host-tab.js key-target.js leave.js wake-lock.js      Web Awesome adapter, tab scoping, screen wake lock
      library-view.js song-file-view.js storage-meter.js play-view.js timeline-canvas.js chord-strip.js mixer-view.js grid-tools.js
      chord-names.js               chord lane and key names
      follow-view.js footswitch-view.js cues-view.js bench-view.js
    storage/
      opfs.js song-store.js model-cache.js pcm-file.js hash.js
      song-file.js                 a finished song as one ZIP (§15.13)
    dsp/
      fft.js window.js resample.js mel.js wav.js stats.js
    separation/
      backend.js policy.js htdemucs.js scnet.js ola.js separator.js
    analysis/
      beatthis.js dbn.js grid-build.js linkseg.js structure.js foote.js stage-a.js     stage A
      cqt.js chords.js key.js jumpgraph.js intensity.js stage-b.js                     stage B
    import/
      decode.js pipeline.js lifecycle.js inbox.js
    play/
      session.js restore.js bare-grid.js
    audio/
      context.js input.js input-service.js latency-math.js calibrate.js
    engine/
      engine.js planner.js timemap.js splicer.js stretch-bank.js
      mixer.js click.js heard-clock.js scheduler.js tick-worker.js
    follow/
      capture.js features.js onsets.js gate.js oltw.js coarse.js follower.js reference.js
      profile.js                   follower settings per stem (D30)
      controller.js follow-service.js
    input/
      footswitch-manager.js ble-midi.js raw-byte-decoder.js default-bindings.js footswitch-service.js
      sources/                     keyboard.js screen.js midi.js ble-midi.js hid.js usb.js
    nav/
      bar-graph.js cue-router.js improviser.js intensity-follow.js
    bench/
      calibration-flow.js takes.js metrics.js ground-truth.js replay.js warp-render.js
  shared/                          modules for all three tabs of the site (§15); import nothing from js/
    device.js                      device tiers and their limits, the only platform checks
    accept.js                      `accept` lists of the file pickers
    audio-session.js               kind of audio session, waking and watching a context, media controls
    wake-lock.js  heavy-lock.js    one screen wake lock; one heavy job at a time, and who plays
    attempts.js  flight-log.js     the step in which the page died; the last events
    touch-sliders.js  input-mode.js   fingers on a slider; whether a finger, a pen, a mouse or a key came last
    mpeg-length.js                 the length of an MP3 or AAC file, counted from its frames
    media-length.js  pace.js       the length that the browser estimates; the time that a split has left
    onnx-rewrite.js                a separation model for a small heap, rewritten in memory (§5.4)
  workers/
    separation-worker.js           ORT separation and stem files (one instance per job, terminated after it)
    analysis-worker.js             ORT analysis, stages A and B (one instance per job)
    import-worker.js               both in one worker and one heap, for phones and tablets
    parity-worker.js               the processor's side of the GPU parity check, started and ended by separation-ops.js
    separation-ops.js  analysis-ops.js   the ops that these three serve
    io-worker.js                   long-lived OPFS reader and writer: stem loading for playback, large files
    song-file-worker.js            saves a song as a file, or unpacks one (one instance per file)
    follower-worker.js             live follower, take recording, offline replay
  worklets/
    capture-processor.js           frame-stamped capture of [instrument, backing tap] into a SlotRing
    recorder-processor.js          windowed recorder for loopback calibration [IN §9]
  tools/
    serve.py                       COOP/COEP static server, optional /_models and /_testsongs mounts
    fetch-models.py                download pinned models and ORT's binaries into $S/models with SHA-256 checks
    run-browser-tests.mjs  pw.mjs  Playwright runner and launcher helpers (opt-in `--realsongs` group)
    run-engine-tests.mjs           the same pages and a short flow in macOS's WebKit and in Firefox
    engine-host.swift              the off-screen web view that the WebKit run starts
    run-realsong-tests.mjs         optional real-song suite (§13.7); needs SESSION_REALSONGS
    vendor.mjs  patch-stretch.py   reproducible vendoring and the Signalsmith patch
    build-site.mjs                 copies the published files into dist/ for Cloudflare Pages (§1 Deployment)
    check-converted.mjs            static checks of UI files (no innerHTML, ids exist, delegated selectors name the tag)
    validate-json.mjs              CLI wrapper around contracts/schema.js
    make-test-song.py              synthetic multi-instrument test songs with ground truth (`uv run`)
  test/
    unit/                          *.test.mjs (node --test)
    markup-ids.mjs                 every element id and `data-hook` of the Session views, by view
    browser/
      harness.js  smoke.html  *.html   in-page tests that set window.__testResult
      wa.mjs                       page helpers for Web Awesome components
      touch.mjs                    finger gestures through CDP
      seed.js                      writes a finished song into storage without a model
      fakes.js                     makes Chromium lack and do what Safari on an iPhone or a browser on Android does
      flow.js                      start, open, play, Next, pause for every engine (`run-engine-tests.mjs`)
      specs/*.spec.mjs             Playwright page scripts for full-UI flows
    fixtures/
      analysis-basic.json          hand-written 16-bar Analysis used by engine and nav tests
      analysis-a/                  golden data for the analysis front end, DBN and LinkSeg decoding
      ks-guitar.mjs                deterministic Karplus-Strong fixtures [GF §10.1]
      band-parts.mjs               a Karplus-Strong bass line and a drum part with fills on the same drift curve, with exact truth
    realsongs/                     optional real-song suite: judges, UI import, thresholds, two runner specs (§13.7)
```

The host's own root files are described in AGENTS.md. Generated data (models, test songs, Playwright profile, results) lives in `$S`.

### Deployment

Session Musician is published as part of https://equalization.rocks/ on Cloudflare Pages (AGENTS.md "Publishing"):
- `tools/build-site.mjs` copies the published files byte for byte into `dist/`: `SITE` (`index.html`, `404.html`, `styles.css`, the host's root modules, `js/`, `shared/`, `workers/`, `worklets/`, `vendor/`, `assets/`, `robots.txt`, `sitemap.xml`) and `PAGES_CONFIG` (`_headers`). `NOT_SITE` lists the root entries that stay off the site (the docs, tests, tools, `README.md`, `AGENTS.md`, `package*.json`). It fails on a file over 25 MiB. No bundler, no transformation. Until the Pages project is switched to this build with the output directory `dist` (steps in AGENTS.md "Publishing"), Pages publishes the repository root as it is, so `docs/`, `test/` and `tools/` are public. They hold no secret, but two test pages remove saved `session.*` settings in the browser that runs them.
- `404.html`: Pages answers a missing path with it and status 404. Without that file Pages would answer with `index.html` and status 200. It uses root-absolute URLs only, because Pages serves it at any path depth.
- `_headers`: COOP `same-origin` and COEP `require-corp` on every response, as `tools/serve.py` sends them by default. No CORP header, which makes no difference to the page. AGENTS.md "Isolation" says what this asks of cross-origin resources. Pages reads the file and does not serve it.
- **ORT's binaries.** Cloudflare serves no static file over 25 MiB, so `ort-wasm-simd-threaded.asyncify.wasm` (28,747,738 bytes), the binary of the default build, is not in `vendor/`, and neither is that of the plain build, `ort-wasm-simd-threaded.wasm` (14,848,852 bytes, §5.4). `js/util/ort.js` `importOrt({source, build})` imports the build's vendored entry, fetches its binary in parallel and sets `env.wasm.wasmBinary`, so ORT fetches nothing itself and its pthread workers receive the compiled module. Source `'hf'` tries jsDelivr, then unpkg, with Subresource Integrity, `credentials: 'omit'` and `referrerPolicy: 'no-referrer'`. Source `'local'` (the same switch as the models, §2.2) fetches the same file name below `/_models/onnxruntime-web@1.31.1/` under the same integrity; `tools/fetch-models.py` downloads the two as ids `ortwasm` and `ortwasm-plain`. The pins are in `js/contracts/ort-wasm.json`, and `tools/vendor.mjs` checks them against the files in the npm tarball. The separation backend, the analysis worker and the test pages load ORT through `importOrt`, once per realm, source and build; the browser's HTTP cache keeps the binary between the per-job workers (§2.2).
- `js/gate.js`: off the dev server (neither localhost nor an explicit port, as on https://equalization.rocks/), the insecure-context gate uses public wording (§11.3).
- Tests: `test/unit/deploy.test.mjs` (the `SITE`, `PAGES_CONFIG` and `NOT_SITE` lists, that every root entry is in one of them, byte copies, the 25 MiB limit, that every literal path the page and its modules load is published, and `_headers`), `contracts.test.mjs` (`js/util/ort.js`), `vendor.test.mjs` and `runner.test.mjs` (the binaries are not vendored; the mirror's copies).

## 2. Module catalogue

Signatures are JSDoc-flavoured pseudocode. Types in `PascalCase` are defined in `js/contracts/types.js` (§2.2) unless noted. "→" means "returns". Every public function and class gets a JSDoc block in the real file.

### 2.1 Composition root and feature plug-ins

`js/app.js` builds one `AppContext` and then loads every feature module from the fixed list in `js/features.js`. Every entry must exist: a module that fails to import, install or mount is broken and is reported, and the others keep working.

```js
// js/features.js – pure data; js/boot.js reads it to preload the modules, and the unit tests import it in Node
export const FEATURES = [
  './storage/song-store.js',        // install: ctx.services.songs
  './import/pipeline.js',           // install: ctx.services.importer
  './play/session.js',              // install: ctx.services.session (owns the engine)
  './play/restore.js',              // install: ctx.services.restore (the last song, on phones and tablets)
  './input/footswitch-service.js',  // install: ctx.services.footswitch
  './nav/cue-router.js',            // install: ctx.services.cues
  './audio/input-service.js',       // install: ctx.services.input
  './follow/follow-service.js',     // install: ctx.services.follow
  './nav/improviser.js',            // install: ctx.services.improviser
  './bench/calibration-flow.js',    // install: ctx.services.calibration
  './bench/takes.js',               // install: ctx.services.takes
  './ui/library-view.js',
  './ui/song-file-view.js',         // install: ctx.services.songFile
  './ui/play-view.js', './ui/mixer-view.js', './ui/grid-tools.js',
  './ui/follow-view.js', './ui/cues-view.js', './ui/footswitch-view.js', './ui/bench-view.js',
];
// app.js: for each module in order `await mod.install?.(ctx)`; then for each `await mod.mount?.(ctx)`.
```

**Broken modules.** A failed import, `install` or `mount` sets `ctx.features[path]` to `'broken'`, logs a `console.error` and emits a non-fatal `EV.ERROR` ("Part of Session Musician failed to start." with the module path, the phase and the error in the technical details). A 404 counts like any other failure. Every test page carries `<link rel="icon" href="data:,">`, so a missing favicon logs no 404; `index.html` has the site's real icons.

Each feature module may export:

- `install(ctx: AppContext): Promise<void>|void` registers a service on `ctx.services`.
- `mount(ctx: AppContext): Promise<void>|void` binds to existing markup (§11.2).

Features talk to each other only through `ctx.services.*` (methods documented below), `ctx.store` paths (§2.3) and bus events (§3.6). A service must tolerate a missing peer (a broken feature leaves its service `undefined`).

### 2.2 Contracts

| File | Purpose and exports |
|---|---|
| `js/contracts/constants.js` | `SAMPLE_RATE = 44100`, `STORAGE_ROOT = 'session/v1'`, `MANIFEST_SCHEMA = 2` (§4.7), `ANALYSIS_VERSION = 1`, `FEATURE_VERSION = 2` (§4.4), `PCM_SCALE = 2 / 32767` (int16 file value × PCM_SCALE = sample), `MAX_SONG_SECONDS = 600`, `LS` (localStorage keys, §4.6), `TIMING` (`{ tickMs: 25, horizonS: 0.6, commitMarginS: 0.05, clipGuardS: 0.35, defaultXfadeMs: 30, holdMs: 450, debounceMs: 25 }`), `DEFAULT_SETTINGS` (§4.6), `settingOf(settings, key)` (a value, or its default), `ORT_DIR = 'vendor/onnxruntime-web/1.31.1/'`, `STRETCH_URL` (repo-root-relative paths; callers resolve with `new URL(path, import.meta.url)` from their own depth or use `appUrl(path)`), `appUrl(path) → string` (resolves against the site root using `import.meta.url` of constants.js), `testHooksEnabled()` (the test-hook rule, §12). |
| `js/contracts/stems.js` | `STEMS_6 = ['drums','bass','other','vocals','guitar','piano']` (model output order, guitar = 4) [SEP §2]; `STEMS_4 = ['drums','bass','other','vocals']`; `STEM_LABELS` (display names; `other` → "Other", `piano` → "Keys"); `stemsForModel(modelId) → StemName[]`; `instrumentStem(modelId, instrument='guitar') → StemName` (the instrument’s own stem when the model has it, with keys → `'piano'`; otherwise `'other'`: guitar → `'guitar'` on 6-stem and `'other'` on 4-stem, keys → `'piano'` on 6-stem and `'other'` on 4-stem, bass, vocals and drums → their own stem on every model); `harmonicStems(modelId) → StemName[]` (6: bass, guitar, piano, other; 4: bass, other) [ANA §1]; `backingStems(modelId, instrument) → StemName[]` (every stem but `instrumentStem(modelId, instrument)`). |
| `js/contracts/instruments.js` | How an instrument maps to song data (D26, D27, D29, D31). Pure; it imports only `constants.js` and `stems.js`, which a unit test enforces. `INSTRUMENTS = ['guitar','bass','keys','vocals','drums']` (Settings order); `INSTRUMENT_LABELS` (Guitar, Bass, Keys, Vocals, Drums); `PART_NOUNS` (the word before "part": guitar, bass, keys, vocal, drum); `MIC_INSTRUMENTS = ['vocals','drums']`; `PART_PRESENCE = {withinDb: 30, minShare: 0.1, silentDb: -60}`; `normalizeInstrument(v) → Instrument\|undefined` (the value when it is an id); `checkStem(modelId, stem) → StemName` (`RangeError` for a stem the model lacks or no stem, `TypeError` for a model that is not a separation model); `followerRefFile(sr, modelId, stem)`, `followerRefEntry(sr, modelId, stem, file)`, `findFollowerRef(refs, modelId, stem, {sr, featureVersion})`, `mergeFollowerRefs(list, ref)` (§4.2, §4.5); `partRates(intensity, stem)` and `mergePartRates(intensity, stem, rates)` (§4.5); `partPresence(intensity, stem, o?) → {present, share}` (D31); `partMissing(intensity, stem) → boolean` (D31, the one statement of the part-missing rule: `partPresence(…).present === false`, so unknown presence is not missing); `followerRefMissing(manifest, analysis, stem)` (§4.7); `navRates(intensity, stem) → PartRates\|null` (D29, §2.10). Every caller names the stem: there is no default. |
| `js/contracts/models.json` | The model registry as data, so `tools/fetch-models.py` can read it. One object per id: `htdemucs6s`, `htdemucs6s_full`, `scnet4`, `beatthis`, `linkseg`, `chordmini`, `cqtplan`. Fields: `kind` (`separation`/`beats`/`sections`/`chords`/`cqt-plan`), `repo`, `rev`, `file`, `bytes`, `sha256`, `license`, and for separation `io` (`'core'`/`'full'`/`'scnet'`), `stems` (`6`/`4`), `segment` (343980 or 485100). Values are exactly the registry table below (separation rows from SEP §1, analysis rows from ANA §0). `htdemucs6s.mirror = 'htdemucs6s_full'`. |
| `js/contracts/models.js` | `import data from './models.json' with { type: 'json' }`. Exports `MODELS: Record<ModelId, ModelSpec>`, `modelUrl(spec, source='hf'|'local') → string` (`https://huggingface.co/${repo}/resolve/${rev}/${file}` or `${origin}/_models/${repo}@${rev}/${file}`), `modelSource() → 'hf'|'local'` (`?models=local` or `localStorage[LS.modelSource]==='local'`; workers receive it as an argument), `modelOpfsPath(spec) → string[]` (`['models', repo.replace('/', '~') + '@' + rev, file]`), `localModelPath(spec) → string` (`${repo}@${rev}/${file}`, with the real `/` in `repo`: the layout `fetch-models.py` writes under `$S/models` and `/_models/` serves; tests build paths with this helper). |
| `js/contracts/types.js` | JSDoc `@typedef`s only (`export {}`): every type named in this document (§2.3 lists the main ones). |
| `js/contracts/messages.js` | RPC envelope kinds and every worker op and event name (§3.2–3.4) as frozen string constants: `OP.SEP_INIT = 'sep/init'`, … `EVT.SEP_PROGRESS = 'sep/progress'`, …; worklet port message types `PORT.CAPTURE_START`, etc. |
| `js/contracts/events.js` | Bus event names (§3.6) as frozen constants: `EV.SONG_OPENED = 'song-opened'`, … plus `emit(bus, name, detail)` and `on(bus, name, fn) → unsubscribe`. |
| `js/contracts/sab-layouts.js` | `createPcm(frames, channels=2, sampleRate, {format: 'f32'|'s16'}) → Pcm` (planar SharedArrayBuffers, float32 unless `format` says int16, §3.5), `pcmViews(pcm) → Float32Array[]` or `Int16Array[]`; `pcmFromChannels(channels) → Pcm` and `fillAudioBuffer(audioBuffer, pcm, {from=0})` (float32 only; copy through `getChannelData(c).set(…)`, never `copyFromChannel`/`copyToChannel`, §0.2); the frame-stamped capture ring: `createSlotRing({ nSlots=2048, maxQuantum=128, nCh=2 }) → SlotRingSabs`, `class SlotRingWriter { constructor(sabs); write(frame0, channels: (Float32Array|undefined)[], n) → boolean }` (a missing channel is written as zeros), `class SlotRingReader { constructor(sabs); drain(fn: (frame0, interleaved: Float32Array, n) => void) → number; dropped → number }` (§3.5). **Imports nothing** (worklet-safe, §0.2). Importable from worklets, workers and Node. |
| `js/contracts/schema.js` | Hand-written validators returning `string[]` of problems (empty = valid): `validateManifest(o)`, `validateAnalysis(o)`, `validateFollowerUpdate(o)`, `validateJumpEdge(o)`, `validateCalibration(o)`. Used by tests and, in debug mode, at module boundaries. |
| `js/contracts/grid.js` | `class Grid` (pure queries over an `Analysis`): `constructor(analysis)`; getters `nBars`, `nBeats`, `meter`, `duration`; `barStart(i)`, `barEnd(i)` (i may equal `nBars` → duration), `beatTime(j)`; `barAt(x) → {bar, frac}` (bar −1 = pickup), `beatAt(x) → {beat, frac}`; `beatLenAt(x)`, `barLenAt(x)` (the confidence-weighted local regression slope below, not a median of intervals); `nextBarLine(x, minAheadS=0) → bar` (first bar whose start > x + minAheadS; `nBars` if none); `sectionAt(x)`, `sectionAtBar(bar) → index`, `section(i) → Section`; `phraseBoundaryAfter(bar, n=4) → bar` (multiples of n bars from the section start, capped at the section end); `musicalPos(x) → {bar, beat, phase}`. Also the tempo estimator below. |
| `js/util/rpc.js` | `createRpcClient(target: Worker|MessagePort) → RpcClient` with `call(op, args, {transfer, signal, onEvent}) → Promise<result>`, `on(evtOp, fn) → unsubscribe`, `terminate()`; `serveRpc(scope, handlers: Record<op, (args, {emit, signal}) => Promise<result>>)`. Envelope in §3.2. Errors are re-thrown on the client as `Error` with the worker's `name`/`message`/`stack`. |
| `js/util/worker-pool.js` | `getWorker(name: 'separation'|'analysis'|'import'|'follower'|'io'|'song-file') → RpcClient` (lazily `new Worker(new URL('../../workers/<name>-worker.js', import.meta.url), {type:'module', name})`), `terminateWorker(name)`, `isAlive(name)`. At most one instance of each name at a time. **Lifetimes:** `separation`, `analysis` and `import` live for one job (an import, a repair, a regrid, a self-test or one benchmark row) and the job owner terminates them afterwards, because ORT fixes its WASM thread count once per worker (`initializeWebAssembly()` throws on a second call; `numThreads` is read once) and WebAssembly memory never shrinks (HTDemucs on WASM grows the heap to 2.4 GB, §5.4). One exception: on iOS before Safari 27.3 (`beforeSafari273` in `shared/device.js`) an ended worker may keep its memory, so `import` stays for the next import and no second one is made, and after a split in the Mixer none gets a model (§15.10). Jobs that need one of these workers run one at a time (the import pipeline's job queue, §5.1). `song-file` lives for one file. `io` and `follower` live for the page. |
| `js/util/ort.js` | ORT for every thread that runs a model (§1 Deployment): `importOrt({source: 'hf'|'local', build: 'webgpu'|'wasm', maxPages}) → ort` (the vendored `ort.webgpu.min.mjs`, or `ort.wasm.min.mjs` for `'wasm'`, with `env.wasm.wasmBinary` set; one import per realm, source and build, a failed one is forgotten; `maxPages` limits the heap of this realm, §5.4), `fetchOrtWasm({source, origin, build}) → ArrayBuffer`, `ortWasmUrls(source, origin, build) → string[]`, `ORT_WASM` (the pins, `js/contracts/ort-wasm.json`), `ORT_BUILDS` (entry, binary, integrity and mirror path of each build). Callers set `numThreads`, `proxy` and `logLevel` before their first session. Pure at import. |
| `tools/validate-json.mjs` | `node tools/validate-json.mjs <manifest|analysis|calibration> <file>`; exits 1 and prints problems if invalid. |
| `test/fixtures/analysis-basic.json` | A valid `Analysis` for a synthetic 32 s song: 4/4, 120 BPM steady, 16 bars, no pickup; sections intro 0–2 (A), verse 2–6 (B), chorus 6–10 (C), verse 10–14 (B), outro 14–16 (D); `chords`, `key` and `jump` present with simple values (every bar C major except chorus G; jump edges chorus-end → chorus-start q 0.4, verse-end → verse-start q 0.6); `intensity` present, with `parts.guitar`: `activeFrac` 0 in the intro and 1 elsewhere, `onsetRate` 4 in active bars. |

**Tempo estimator (`grid.js`).** Stage A and the Grid share one estimator (§A2.5): `TEMPO_EST` (constants), `beatWeights(beats, beatConf)`, `beatNumbers(beats)`, `localBeatLengths(beats, beatConf?) → Float64Array`, `songBeatLength(beats, beatConf?, lens?)` and `tempoOf(beats, beatConf?) → {songBpm, localBpm}`. `Grid.beatLenAt(x)` and `barLenAt(x)` use `analysis.beatConf` when present. `toFollowerGrid()` also carries `beatConf` (optional `FolGrid.beatConf`), so the follower worker's Grid has the same beat lengths as the page's.

**Instrument against stem.** `instruments.js` is the one place that knows how an instrument maps to song data. Song data is keyed by the instrument's **stem** (follower references, per-bar part rates, part presence, the saved mix's part, the follow profile); player data by the **instrument** (calibration bleed, noise floor and bias, §10.1). Every stem is stored the same way: `followerRefs[].stem` (a stem of the entry's model), `user.mixPart` (any stem name, as the `user.mix` keys, §4.5), `intensity.parts` (per-bar arrays per stem name) and calibration `parts` (per instrument, §4.6).

**Model registry (the content of `models.json`).** URLs are `https://huggingface.co/<repo>/resolve/<rev>/<file>`.

| id | kind | repo | rev | file | bytes | sha256 | license | extra |
|---|---|---|---|---|---|---|---|---|
| `htdemucs6s` | separation | `yanivbl/stem-splitter-htdemucs-6s` | `c418299614350c266011295e85c46dd3b3858529` | `htdemucs_6s_core.onnx` | 216370774 | `3f1faadee943cabdd749506f5e120278553889e0b4154df372a23b3f3f4fe592` | MIT (repo); weights unstated [SEP §8] | `io: 'core'`, `stems: 6`, `segment: 343980`, `mirror: 'htdemucs6s_full'` |
| `htdemucs6s_full` | separation | `kramp/htdemucs-6s-webgpu-onnx` | `0c850a01007f48d94900b21b49a0d0ae1a17239f` | `htdemucs_6s.onnx` | 284797240 | `a3f5050696cda4b2344d465123acb21ee699dad7d0634dba1d282497a04ac86a` | MIT (repo); weights unstated | `io: 'full'`, `stems: 6`, `segment: 343980` |
| `scnet4` | separation | `audiojs/scnet` | `e71bcdb42bce1d62b7fae25ba90fcbcf90f73f46` | `scnet.int8.onnx` | 12900277 | `98228931494151762a1c4ab1ec7899a894b1f81fd4a509921a9d2f9bacc50845` | MIT | `io: 'scnet'`, `stems: 4`, `segment: 485100` |
| `beatthis` | beats | `openmirlab/beat-this-onnx` | `1677583e5382330c61ea206c5b84a1460f5cbe0a` | `beat_this_small0.onnx` | 10557237 | `74b5d843cf6ace5fd67045b3fa3825a1ed1d4c04ccc6063631484efa2455846d` | MIT | — |
| `linkseg` | sections | `elicwhite/linkseg-7c-onnx` | `b15f9d9f5f68409cbd2cc0e78beb208df497c6f5` | `linkseg_7c.onnx` | 1574039 | `c1dac2e094d260678d0097b85da6f5189abfe87af4b9c6f7adebaf99f4896125` | CC-BY-4.0 (attribution: Buisson, McFee, Essid, ISMIR 2024) | — |
| `chordmini` | chords | `musetric/chordmini-onnx` | `8ab85fc0f61439900cd07ac21257a43eac57075c` | `chordnet.onnx` | 17080550 | `1faee8e1cf168300afe0f47517e76836ac200c3841b0fb430fad7dfea5ad6394` | MIT | — |
| `cqtplan` | cqt-plan | `musetric/chordmini-onnx` | `8ab85fc0f61439900cd07ac21257a43eac57075c` | `cqt-plan.bin` | 23896 | `c31f0a6fd2d582d753be6628b5daecdee58acba53cba93b2bc2b5c75dee2ba48` | MIT | — |

### 2.3 Core types (in `types.js`)

```js
/** @typedef {'drums'|'bass'|'other'|'vocals'|'guitar'|'piano'} StemName */
/** @typedef {'htdemucs6s'|'htdemucs6s_full'|'scnet4'|'beatthis'|'linkseg'|'chordmini'|'cqtplan'} ModelId */
/** @typedef {{ frames: number, sampleRate: number, channels: SharedArrayBuffer[], format: 'f32'|'s16' }} Pcm  planar, §3.5 */
/** @typedef {{ store: Store, bus: EventTarget, services: Services, settings: Settings,
 *              announce(msg: string): void, getAudioContext(): Promise<AudioContext> }} AppContext */
/** @typedef {'silence'|'verse'|'chorus'|'intro'|'outro'|'inst'|'bridge'|'unknown'} SectionLabel  'unknown' = Foote fallback */
/** @typedef {{ i: number, startBar: number, endBar: number, start: number, end: number,
 *              label: SectionLabel, group: string, name: string }} Section  endBar exclusive; name e.g. "Chorus 2" */
/** @typedef {'again'|'next'|'previous'|'vamp'|'out'|'start-stop'|'tap-tempo'|'count-in'} Cue  [IN §7] */
/** @typedef {{ cue: Cue, phase: 'tap'|'hold-start'|'hold-end', time: number, source: string }} CueEvent  time = performance.now() base */
/** @typedef {'play-pause'|'to-start'|'loop-section'|'tempo-up'|'tempo-down'|'tempo-up-5'|'tempo-down-5'
 *            |'follow-toggle'|'count-in-toggle'|'guide-toggle'} Command  keyboard shortcuts (§11.4) */
/** @typedef {{ id: string, kind: 'again'|'next'|'previous'|'vamp'|'out'|'loop'|'seek'|'improv'|'end',
 *              cutX: number, landX: number, xfadeS: number, quality: number,
 *              stemPolicy: Partial<Record<StemName,'xfade'|'duck'>>,
 *              status: 'requested'|'ready'|'committed'|'passed'|'cancelled', reason?: string,
 *              tIn?: number, tOut?: number, tBar?: number, aCut?: number, clipId?: string, runId?: number }} JumpEdge
 *  tBar = context time at which the landing point landX is emitted (§7.3); aCut = arrangement position there.
 *  kind 'seek' = controller correction (follower remaps, never transplants, §8.3); 'end' = stop at song end. */
/** @typedef {{ output: number, input: number, rate: number, active: boolean, a0: number,
 *              kind: 'song'|'clip'|'silent', clipId?: string, runId: number }} TimeSegment */
/** @typedef {{ t0: number, t1: number, x0: number, a0: number, rate: number, active: boolean }} XSegment
 *  engine position in song time x and arrangement time a for context times [t0, t1): clip interiors are split
 *  at the crossfade midpoint and expressed in x (§7.3); produced by TimeMap.toXSegments, sent to the follower. */
/** @typedef {{ frame: number, tCap: number, refFrame: number, refSec: number, arrSec: number, epoch: number,
 *              remapSec: number, state: 'IDLE'|'TRACK'|'SETTLE'|'SILENT'|'LOST', lostCause: 'a'|'b'|'c'|null,
 *              conf: number, kappaMeas: number|null, levelDb: number, gateOpen: boolean, runId: number }} FollowerUpdate
 *  [GF §4.5] + runId/levelDb/gateOpen/lostCause; remapSec = sum of seek remap steps in this run (§8.4) */
/** @typedef {{ now: number, tS: number, aPlan: (t: number) => number, beatLenAtA: (a: number) => number,
 *              kappaRef: number, rPrev: number, rateLimits: [number, number], clipActive: boolean,
 *              navPending: boolean }} TickCtx  passed to the rate source every tick (§7.4) */
/** @typedef {{ rttFrames: number, rttMs: number, jitterMs: number, polarity: 1|-1, psr: number, runs: number,
 *              sampleRate: number, renderQuantumSize: number, baseLatency: number, outputLatency: number,
 *              engineOffsetMs: number, headphones: boolean, loopChannel: 0|1|null,
 *              inputLabel: string, sinkId: string, date: string, method: 'cable'|'acoustic'|'estimate',
 *              outputLabel: string, parts: Partial<Record<Instrument, PartCalibration>> }} Calibration
 *  loopChannel = input channel that carried the loopback sweep (§10.1); outputLabel = the output device's name when
 *  it was measured ('' when unknown, §8.6); parts (D33) = what belongs to an instrument, not to the round trip */
```

`SongManifest`, `Analysis`, `ModelSpec`, `Settings` and `RawSwitchEvent`/`Binding` are defined in §4 and [IN §7].

**Types per instrument** (JSDoc only, `types.js`).
- `Instrument` (`'guitar'|'bass'|'keys'|'vocals'|'drums'`); `PartRates` (`{onsetRate: number[], activeFrac: number[]}`, per bar); `PartCalibration` (`{bleedG: number[]|null, noiseFloorDb: number|null, channel: 0|1|'sum'|null, biasMs: number}`, one instrument's calibration slot; `biasMs` is the controller's learned player/algorithm offset, §8.5, 0 until learned).
- `SettingsValues.instrument` is an `Instrument`. `SongState` (`store.song`) has the key order `songId, title, modelId, instrument, instrumentStem, stems, stageB, durationS`.
- Per-part fields: `Intensity.parts?: Partial<Record<StemName, PartRates>>` (absent until a reference is built); `FollowerRef.stem`; `SongUserPrefs.mixPart` (null while `mix` is null); `Calibration.parts` (keyed by instrument); `TakeMeta.refStem`; `RefFeatures.meta.profile`, and for a profile with onset compression `RefFeatures.onsetRawF?`, `meta.onsetScaleFloorF` and `meta.onsetRawF` (§4.4).
- `stem: StemName` on `AnStageBArgs`, `AnRegridArgs` and `AnFollowerRefArgs`; `AnFollowerRefResult.stem` (the stem the reference was built from); `FolLoadResult.profile` (the reference's follow-profile id).

**Store paths** (`ctx.store`, a dot-path observable store from `js/state/store.js`). Each path has one writer:

| Path | Shape | Writer |
|---|---|---|
| `library` | `SongSummary[]` (`{songId, title, durationS, bpm, modelId, bytes, status, mixReady, skipped, fileName, stage, error?}`; `mixReady` and `skipped` in §2.10; the filter matches title or file name; `stage` is what an unfinished import does next) | `song-store.js`, `import/pipeline.js` |
| `imports` | `Record<jobId, {jobId, kind, status, fileName, title, songId, stage, value, max, label, stages, error?}>`: `kind` import/resume/repair/regrid; `status` queued/running/paused/cancelling/failed; `stages[id] = {state, value, max, label}` with `state` waiting/running/paused/done/skipped/failed/cancelled and `value: null` = indeterminate (on a desktop separation and stage A run in parallel, so one `stage` cannot describe a card); on phones and tablets also `question`, `note`, `keepOpen` and `songOpen` for the card (§15.5) | `import/pipeline.js` |
| `song` | `{songId, title, modelId, instrument, instrumentStem, stems: StemName[], mixOnly: boolean, stageB: string, durationS} \| null`; `instrument` is the normalized setting the song was opened with, and `instrumentStem` its stem | `play/session.js` (`play/restore.js` only calls its subscribers again, §15.6) |
| `transport` | `{state: 'stopped'|'count-in'|'playing'|'paused', x, a, bar, beat, section, rate, tempoPct}` (updated ≤ 10 Hz; views read precise position from `session.position()` in rAF). While paused or stopped, `x`, `a`, `bar`, `beat` and `section` are the **resume** position (`planner.resumeX`), not the audible tail, because a pause or seek lands `L_sched` ahead | `play/session.js` |
| `mix` | `Record<StemName, {mute, solo, volDb}>` | `play/session.js` |
| `loop` | `{enabled, fromSection, toSection}` | `play/session.js` |
| `countIn` | `{enabled, bars}`: the effective value, `manifest.user.countIn ?? {enabled: settings.countIn, bars: settings.countInBars}` (§7.6) | `play/session.js` |
| `input` | `{granted, deviceId, label, channel: 0|1|'sum', channels, silent, test}`; `channels` is 0 while the number is not known; `silent` is why nothing comes in from the open input, else null: `'muted'` (the system muted the track), `'ended'` (the track ended), `'stopped'` (the system stopped the audio, `EV.AUDIO_LIFE`); `test` is true while a test source is set (the instrument input shared by Follow and the latency bench) | `audio/input-service.js` |
| `follow` | `{enabled, available, startable, setup, denied, reason, state, lostCause, conf, bpm, kappa, levelDb, code, warning, warningCodes, phase, display, bandLeads, x}`; `code` says why it is unavailable; `startable` is true when the switch works, because what is missing can be asked for (§8.6); `setup` is the guided setup's `{step, text, error, busy}` or null; `denied` is the sentence about a microphone that could not be opened, or null; `warningCodes` (`string[]`) holds the `FOLLOW_TEXT` codes behind `warning`; `phase` is `off`/`starting`/`on`/`stopping`; `display` is the display state, including `band-leads` and `waiting` (the microphone is silent); `x` is the follower's `refSec` in TRACK/SETTLE. `state` keeps this vocabulary (band leads shows as TRACK); `levelDb` is the raw input level. Specs never write this path: they use `ctx.services.follow.setTestEnabled(on)` (webdriver on localhost only) | `follow/follow-service.js` |
| `calibration` | `Calibration \| null` for the current input/output | `bench/calibration-flow.js` |
| `cues` | `{pending: {cue, edgeId, label, atBar, section, landBar, status}[], vamping: boolean, status: string}` (`section` = the target section index, for a vamp the current one; the sections strip marks it with `data-queued`, falling back to `label`, then `atBar`, when it is absent). `atBar` is the 0-based cut bar line; entries stay until the edge **passes**; a `requested` entry has `edgeId: ''` while the engine request resolves; entry `status` is `requested`/`ready`/`committed`; the top-level `status` is the `#cue-status` text | `nav/cue-router.js` |
| `improv` | `{enabled, intensity: number, lastDecision: string, level, intensityFollow}` (`level` is low, mid or high) | `nav/improviser.js` |
| `footswitch` | `{devices: {key, name, source, status, last}[], learning: Cue \| null}` | `input/footswitch-service.js` |
| `audioLife` | `{state: 'running'|'interrupted'|'blocked', restarted?, crackling?}` (`AudioLife`): what the system does to the sound (§15.6) | `play/session.js` |

### 2.4 Shell

| File | Exports / behaviour |
|---|---|
| `index.html` | The host page (AGENTS.md). Session Musician's markup is static, in two `<template>`s: `#tpl-session-gate` (the gate card, §11.3) and `#tpl-session` (`#app` with every view, card and row template, and `#session-dialogs` with the dialogs), with the ids and attributes in §11.2. The Session Musician panel holds only `#session-root` with a starting line (`#session-loading`); `#session-overlays` (body level) holds `#announcer`. Views fill containers and clone row `<template>`s; they never build markup from strings (§11.2). |
| `js/boot.js` | Imported by the host's `app.js` the first time the route's tab is Session Musician. Awaits `checkBrowser()`, then `takeLock()`, with `{steal: true}` when `sessionStorage['session.take-over']` is set (it removes the mark). A failed check clones the gate into `#session-root` only; the header, the other tabs and the title stay. When everything passes, `modulepreload` links for `app.js` and every `FEATURES` module are appended while `mountSession()` clones `#tpl-session` (`#app` before `#session-loading` in the panel, `#session-dialogs` into `#session-overlays`) and waits for its components (`componentsReady()`) and the theme (at most 2 s); then it imports `./app.js`. There is no wait when the kit script never ran (no `window.WebAwesomeKitConfig`). `#session-loading` ("Starting Session Musician…", after 4 s "Slow connection. Still loading the interface…") stays until `js/app.js` has mounted every feature. When the lock is lost it hides `#app` and shows the gate. |
| `js/gate.js` | `checkBrowser(env = globalThis) → Promise<{ok: true} \| {ok: false, reason, missing: string[], title, text, links}>`: the checks of the §11.3 table except the lock, `reason` `insecure`, `missing`, `isolation` or `private`. `refusal(reason, env, missing)` gives the same shape for `locked`, `moved` and `failed`. `componentsReady(tags, {registry, quietMs = 2000, maxMs = 15000})` resolves when every tag is defined, 2 s after the last new one, or after 15 s; the 2 s run from the start when some tags are defined already. Pure, tested in Node. |
| `js/lock.js` | The Web Lock `session-app` (§11.3). `takeLock({steal = false}) → Promise<boolean>`; `heldByOldPage() → Promise<boolean>`; `onLockAsked(fn)` and `onLockLost(fn)`, both `→ off()`; `holdsLock() → boolean`. |
| `js/features.js` | `FEATURES` (§2.1), pure data. |
| `js/app.js` | Builds `AppContext` (store, `bus = new EventTarget()`, settings, `announce`, `getAudioContext()`, which gets the shared context of `js/audio/context.js` and has the session watch it), starts the router and `installWakeLock(ctx)`, loads FEATURES (§2.1), then removes `#session-loading` and calls `installLeave(ctx)`. It lets the song store write (`create`, `patch`, `delete`, `clearAll`) only while this page holds the lock; after that they reject with an AbortError. On `onLockLost` it removes the shortcuts, ends playback, take, calibration, Follow mode, footswitch sources and imports, closes the song (which saves the position) and the dialogs, and after at most 0.7 s terminates the workers and closes the AudioContext; when the lock is gone already, the workers end first. Its window `error`/`unhandledrejection` handler emits `EV.ERROR` only for errors whose file or stack lies under Session's own folders (`js/`, `workers/`, `worklets/`, `vendor/signalsmith-stretch/`, as absolute URL prefixes); one with neither counts only while the Session Musician tab is selected. Submits are cancelled on `#app` and `#session-overlays`; the drag-and-drop guard acts only while the tab is selected. |
| `js/state/store.js` | `createStore(initial) → Store` with `get(path)`, `set(path, value)`, `update(path, fn)`, `subscribe(path, fn) → unsubscribe` (fires on the path and its ancestors, batched per microtask). |
| `js/state/settings.js` | `createSettings() → Settings` with `get(key)`, `set(key, value)`, `snapshot()`, `subscribe(key, fn)`; persists to `localStorage[LS.settings]` merged over `DEFAULT_SETTINGS`. Values pass `normalizeSetting(key, value)`: an unacceptable stored value falls back to the default, and `set()` with one throws `TypeError`; `instrument` goes through `normalizeInstrument`. There is no colour-scheme setting: the host's header theme menu is the one control. |
| `js/ui/router.js` | The four views on top of the host's `tabs.js`, which owns the tab, the hash (`#session/<view>`) and the title (§11.1). `VIEWS`, `currentView()`, `route(id)` (navigates and focuses the heading), `viewVisible(id)`, `onViewChange(fn)`, `startRouter(ctx)`. Default view `library`, or `play` while a song is open (`EV.SONG_OPENED` … `EV.SONG_CLOSED`, without writing the hash). The adapter rule: a section is un-hidden only while the Session Musician tab is selected and it is the showing view. |
| `js/ui/modal.js` | `openModal`, `closeModal`, `enhanceModal(dialog, {onShow, onClose})`, plus `confirmDialog({title, body, confirmLabel, cancelLabel, danger}) → Promise<boolean>` using `#confirm-dialog`. The dialogs are `wa-dialog`s, which have no `returnValue`: a footer `wa-button[data-choice]` closes with that choice, `data-validate` runs `reportValidity()` first, and `dialog.dataset.choice` holds the result (`''` = dismissed: Esc, close button, backdrop, or a close from code). "Closed" means `wa-after-hide`. Never nests modals. |
| `js/ui/announcer.js` | `createAnnouncer(outputEl) → (msg) => void` (writes `#announcer`, the visually hidden `<output>` in the body-level `#session-overlays`, so it is heard on any tab; de-duplicates within 1 s). |
| `js/ui/token-color.js` | `tokenColor(scope, token) → string` (resolves a Web Awesome token such as `--wa-color-brand-fill-loud` through a probe element's computed colour); `onThemeChange(fn)` (`wa-dark` added or removed on `<html>` by the host's theme menu; one call per frame). |
| `js/ui/format.js` | `fmtTime(s)` ("1:02.5"), `fmtIsoDuration(s)` ("PT1M2.5S"), `fmtDb(db)`, `fmtBytes(n)`, `fmtBpm(bpm)`, `fmtPct(x)`, `barBeat(bar, beat)` ("Bar 12.3"). |
| `js/ui/storage-meter.js` | `showStorage(meter, text, estimate)` for `#storage-use` and `#settings-storage`: "40 MB used of about 11 GB this site may use.", but on Android and in WebKit only the used space and no meter, because the quota is not real there. |
| `js/ui/settings-view.js` | Binds `#settings-form` to `ctx.settings` (load on open, save when the dialog closes with the choice `'save'`, after validation); "Clear the stem cache…" closes Settings, confirms, then calls `ctx.services.importer?.cancelAll()` and `ctx.services.songs.clearAll()`; fills the output-device `wa-select` from `enumerateDevices()`. A changed `renderSize` takes effect after a page reload (the AudioContext is a singleton and `renderSizeHint` is a constructor option); the field's help text says so and saving offers "Reload now", which reloads the whole page. The choice under "This device" works the same way (§15.12). |
| `js/ui/device-report.js` | `reportText() → string` for "Copy a report", `noteError(error)`, `deviceChoice()` (§15.12). |
| `js/ui/errors.js` | Listens to `EV.ERROR`; `fatal` → `#error-dialog` (body level, so it shows on any tab), otherwise a dismissible `<wa-callout role="alert">` in `#alerts` at the top of `#app`. A repeated message adds each new detail to the alert's technical details, up to about 10,000 characters. A message that says "reload" comes with the button "Reload the page". Every error goes into the event log (§15.12). |
| `js/ui/shortcuts.js` | App shortcuts (§11.4) on `window` `keydown` (bubble phase), matched on `e.code` (`Space`, `Home`, `KeyL`, `BracketLeft`/`BracketRight` with or without `shiftKey`, `KeyC`, `KeyM`, `KeyF`) so Shift+`[` still works. `installShortcuts(ctx, {active})`: does nothing, and prevents nothing, unless `active()` (the Session Musician tab is selected). Tests the element that really has focus (`innerTarget(e)`, inside a component's shadow root). `settings.letterShortcuts` off switches off the letter and bracket keys (§11.4). Ignores events with `defaultPrevented` (the footswitch keyboard source handles bound cue keys first, in capture phase), auto-repeat, modifier keys other than Shift, editable targets, open dialogs (`wa-dialog[open]` or `dialog[open]`) and keys inside an open popup (`inPopup(e)`: an open dropdown or popover, any `wa-select`, role menu or listbox). `Space`, `Home` and `End` are also ignored when the focus is on a button, checkbox, radio, range, select, summary, tab, combobox or menu item. Every key it handles gets `preventDefault()` in `keydown`, and the matching `keyup` of a handled `Space` is swallowed too. Emits `EV.COMMAND` `{command}`. |
| `js/ui/key-target.js` | Pure: `innerTarget(e)`, `dialogOpen(doc)`, `inPopup(e)`, `pathElements(e)`, `isEditable(el)`, shared by `shortcuts.js` and the keyboard cue source; `ownsKeys(e, {lastInput})` for the keyboard cue source only (§2.12). |
| `js/ui/host-tab.js` | Pure: `sessionActive()`, `onSessionTab(fn)` (changes only, not called on joining), from the host's `tabs.js`. |
| `js/ui/leave.js` | `installLeave(ctx)`: what leaving the tab does (§11.1). |
| `js/ui/wake-lock.js` | `installWakeLock(ctx)`: holds the screen wake lock of `shared/wake-lock.js` while `store.transport` is `count-in` or `playing`, on phones and tablets also for `limits.awakeAfterStopMs` after that, and while an import is queued or running, unless one is paused and none runs (§15.6). |
| `js/ui/wa.js` | The Web Awesome adapter (§11.2): `readControl`, `writeControl`, `setOptions`, `setInnerAria`, `applyInnerAria`, `setPressed`, `setProgress`, `readoutRow`, `setText`, `innerControl`. |

### 2.5 Storage

All OPFS paths are relative to `STORAGE_ROOT` (§4.2). Sync access handles exist only in dedicated workers; functions that need them say so.

| File | Exports |
|---|---|
| `js/storage/opfs.js` | `root() → Promise<FileSystemDirectoryHandle>` (creates `session/v1`); `dir(path: string[], {create}) → handle`; `readFile(path) → ArrayBuffer`; `writeFile(path, data: BufferSource|Blob|string)` (async writable, atomic via `.tmp` + move where supported, else overwrite; an `ArrayBuffer` above 1 MB goes to `writeSync` in a worker, and a page uses `io/write` for it, because WebKit never frees the temporary file of a `createWritable()`, bug 337393); `getFile(path)`; `readJson(path)`, `writeJson(path, obj)`; `exists(path)`; `remove(path, {recursive})`; `list(path) → {name, kind, size?}[]`; `usage() → {usage, quota}` (`navigator.storage.estimate()`); `persist() → boolean` (`navigator.storage.persist()`); `removeLeftovers()` (at start: `*.tmp` and the files of `export/` that are older than the page); `mixerCopy(name)` (a file of the Mixer's root folder `models/`, read only); `mixerSpace()` (the sentence about the last mix of the Mixer for the messages of a full disk); `onDisk(fn, bytes)` runs one write, truncate or flush and turns every sign of a full disk (`QuotaExceededError`, WebKit's `InvalidStateError`, a short count) into a `DiskFullError` named `QuotaExceededError`; worker-only `writeSync(path, data: ArrayBuffer|Blob)` (a sync handle on `<name>.tmp`, then a move; a `Blob` in blocks of 4 MB; one write per path at a time); `openSync(path, {create, mode: 'readwrite'|'read-only'}) → FileSystemSyncAccessHandle` and `withSync(path, opts, fn)` (opens, runs `fn(handle)`, closes in `finally`). Readers always pass `mode: 'read-only'` (§0.2). Only Chromium knows that mode; elsewhere every handle is exclusive, so `openSync` tries again for 2 s when the file is busy. |
| `js/storage/pcm-file.js` | Planar int16 file format `.s16` (§4.3): `class S16Writer { constructor(syncHandle, frames, channels=2); writeRange(frame0, chans: Float32Array[], n) }` (scales by 1/PCM_SCALE, clamps, TPDF dither off); `readS16Into(syncHandle, frames, targets, {from=0, to=frames})` (worker-only; `Int16Array` targets get the stored values, `Float32Array` targets get them × PCM_SCALE); `s16Bytes(frames, channels)`. Also raw float files `.f32` (mono, little-endian) helpers `F32Appender` for takes. |
| `js/storage/hash.js` | `sha256Hex(buf: ArrayBuffer|Uint8Array) → Promise<string>` (`crypto.subtle.digest`). |
| `js/storage/model-cache.js` | Worker-side: `ensureModel(spec: ModelSpec, {source, onProgress(loaded, total), signal}) → Promise<Uint8Array>`. Order: OPFS hit with matching `.json` record → read and return (no re-hash unless the record is missing); then the Mixer's copy of HTDemucs, when its hash is right. Otherwise `fetch(url, {mode: 'cors', credentials: 'omit', signal})`, stream into a sync access handle, report progress from `Content-Length`, resume with `Range: bytes=<have>-` after a network error or a page reload (3 retries, counted anew when the file has grown 1 MB beyond its highest size; a device that is offline gets 60 s to come back; a full disk is not tried again). A resumed response is accepted only if `status === 206` and its body length equals `total − have`; on a `200` (servers that ignore `Range`, such as `serve.py`) the file is truncated to 0 and the full body written from offset 0. Then SHA-256 the whole file; on mismatch delete it and, if this attempt had resumed, retry once from scratch before throwing `ModelIntegrityError`. Writes `<file>.json` `{sha256, bytes, fetchedAt, url}`. Never caches the signed CDN URL [SEP §7]. `deleteModel(spec)`, `modelStatus(spec) → 'missing'|'partial'|'ready'`; `missingModels(ids)`, on any thread, says which a download has to bring. |
| `js/storage/song-store.js` | Main thread, the **only writer of `manifest.json`**. `class SongStore extends EventTarget`: `list() → SongSummary[]`; `get(songId) → SongManifest|null`; `create(init) → SongManifest`; `patch(songId, partial) → SongManifest` (deep-merge, bumps `updatedAt`, serialized per song); `delete(songId)`; `clearAll()` (songs only, keeps models); `loadAnalysis(songId) → Analysis|null` (validates `ANALYSIS_VERSION` and model SHAs, §4.5); `paths(songId) → {dir, manifest, mix, stem(modelId, stem), stems(modelId), progress(modelId), analysisDir, analysis, beatLogits, followerRef(sr, modelId, stem), file(rel), takes, take(takeId)}` (`followerRef` builds its name with `followerRefFile`, §4.2); `install(ctx)` registers `ctx.services.songs` and fills `store.library` on start. `setBusy(songId, busy)` is called by the importer around every job; `delete`/`clearAll` refuse (`{ok: false, reason: 'busy'}`) while a song is busy (§5.1). |
| `workers/io-worker.js` | Long-lived OPFS reader and writer, so playback never waits behind a separation segment and never keeps ORT's heap alive: `serveRpc` with `io/load-stems` (§3.3), reading each `.s16` with a `read-only` sync handle into the target Pcm SharedArrayBuffers, without a conversion when they are int16, and `io/write` for files above 1 MB (`writeSync`). |
| `js/storage/song-file.js` | The file of a finished song (§15.13): `songParts(manifest, analysis) → {name, file, bytes}[]|null`, the parts that a song has; `songFileName(title)`; `crc32(bytes, crc)`; `writeSongFile({manifest, analysis}, open, out, {signal, onProgress}) → bytes`; `openSongFile(file) → {manifest, analysis, parts}`, which checks all but the bytes of the parts; `copyPart(file, part, frames, out, {signal, onBytes})`, which checks those; `SongFileError`, whose message is the sentence for the user. `out` is a sync access handle. |
| `workers/song-file-worker.js` | `file/write` and `file/read` (§3.3). |

### 2.6 DSP

| File | Exports |
|---|---|
| `js/dsp/fft.js` | Thin wrapper over vendored `fft.js` 4.0.4 [RT §3]: `getFFT(n) → FFT` (cached per size); `class RealFFT { constructor(n); forward(input: Float32Array|Float64Array, outRe, outIm) /* n/2+1 bins */; inverse(re, im, out) /* (1/n)·Σ, real output */ }`; `powerSpectrum(frame, window, out, scale=1)`. Used for 512, 1024, 2048 and 4096 points. |
| `js/dsp/window.js` | `hann(n, {periodic=true}) → Float64Array`, `hamming(n)`, `kaiser(n, beta)`; cached. |
| `js/dsp/resample.js` | `decimate2(x: Float32Array) → Float32Array`: exact 2:1 decimation, 44,100 → 22,050 Hz, with a linear-phase **255-tap Kaiser-windowed low-pass** (not a half-band: a half-band is −6 dB at 11.025 kHz by construction): `h[n] = 2fc·sinc(2fc·(n − 127)) · kaiser(255, β = 12)[n]`, `fc = 0.24` cycles/sample (10,584 Hz), normalised to unit DC gain. Computed response: ripple ≤ 0.002 dB up to 10 kHz, −42.6 dB at 11.025 kHz, ≤ −120 dB from 11.5 kHz. Zero-phase: `y[i] = Σ_k h[k]·x[2i + k − 127]` with zeros outside `x`, output length `ceil(n/2)`. `monoMean(channels: Float32Array[]) → Float32Array` (`(L+R)/2`) [ANA §1]. |
| `js/dsp/mel.js` | `melFilterbank({nFreqs, fMin, fMax, nMels, sampleRate, scale: 'slaney'|'htk'}) → Float32Array [nFreqs×nMels]` (torchaudio `melscale_fbanks`, norm none) [ANA §2.2, §3.2]. |
| `js/dsp/wav.js` | `encodeWav(channels: Float32Array[], sampleRate, {format: 'pcm16'|'float32'}) → ArrayBuffer`; `decodeWav(buf) → {sampleRate, channels}` (PCM16/24/float32 only; used by tests to load synthetic songs without decodeAudioData). |
| `js/dsp/stats.js` | `median`, `mad`, `percentile(arr, p)`, `RunningPercentile` (`constructor({window: 500, bins: 512, logMin: 1e-4, logMax: 1e3})`: a ring of the last `window` values plus a log-spaced histogram with `bins` bins between `logMin` and `logMax` (values outside are clamped to the end bins); `push(v)`; `value(p)` computes the percentile over the **filled entries only** (`min(count, window)`), so p95 is meaningful from the first frame, which differs from GF §2.2's zero-initialised ring and matches the prototype; `seed(values)` pre-fills it); `emaAlpha`, `linregSlope(xs, ys)`, `snrDb(ref, est)`. |

### 2.7 Separation

| File | Exports |
|---|---|
| `js/separation/policy.js` | The tunable decisions, owned here so the benchmark can flip them: `AUTO = { webgpu: 'htdemucs6s', wasm: 'htdemucs6s' }` (§5.2), `ORT_THREADS = 4`, `MIN_GPU_BUFFER = 256 * 2**20`, `PARITY_MIN_SNR_DB = 40` (GPU vs WASM), `PARITY_REPEAT_MIN_SNR_DB = 60` (GPU run vs GPU run), `PARITY_GPU_RUNS = 3`, `SPOT_CHECK_MIN_SNR_DB = 60`, `STEM_SNR_FLOOR_DB = 10`, `HTDEMUCS_WEBGPU_OPT = 'disabled'`, `WASM_OPT = 'all'`, `modelForPolicy(policy, backend)`, `optFor(modelId, ep)`. For phones and tablets (§15.3): `LADDER = ['cpu6', 'cpu4']`, `modelForRung(rung)`, `startRung({tier, instrument, policy, kill, choice}) → rung|null`, `afterLowMemory(rung, device) → {rung: next|null, needs: 'worker'|'page'}`. |
| `js/separation/backend.js` | Worker-side ORT bootstrap: `loadOrt({numThreads, source, build, maxPages}) → ort` (asserts `crossOriginIsolated`, then `importOrt()` of `js/util/ort.js`, which imports `vendor/onnxruntime-web/1.31.1/ort.webgpu.min.mjs` with its binary; sets `env.wasm.numThreads`, `proxy=false`; the worker passes its `modelSource`) [RT §1.3]. **ORT reads `numThreads` once per worker** and throws on a second WASM initialisation, so `loadOrt` throws `Error('ORT already initialised with N threads')` when called again with a different count; callers that need another count use a fresh worker (§2.2). `probeWebGpu() → {ok, reason, adapterInfo, limits}` (requires both adapter limits ≥ `MIN_GPU_BUFFER`) [SEP §6.3]; `deviceLimits(ort) → {maxStorageBufferBindingSize, maxBufferSize}|null` (reads `(await ort.env.webgpu.device)?.limits` after the first WebGPU session exists; `null` when the native EP does not expose its device); `createSession(ort, bytes, {ep: 'webgpu'|'wasm', opt}) → InferenceSession` (EP passed as object `{name:'webgpu'}`; graph capture off) [RT §1.4]; `createLightSession(ort, bytes, modelId)` (the rewritten model of §5.4); after the first WebGPU session, if `deviceLimits` is non-null and either limit is below `MIN_GPU_BUFFER`, the session is released and the worker falls back to WASM with reason `'device-limits'`; `runtimeInfo(ort)` (async); `parityKey(adapterInfo, runtime) → string` takes its result. |
| `js/separation/ola.js` | Overlap-add bookkeeping shared by both models: `htdemucsSchedule(N) → {starts, L, stride}`, `htdemucsWeight(L) → Float32Array` [SEP §3 steps 2–3]; `scnetSchedule(N) → {starts, L, step, border, padded, M, fade}`, `scnetFade(k, last, i)` [SEP §4 steps 2, 7]; `class SlidingAccumulator { constructor(nStreams, L, strideMax); add(stream, start, data, weight); addWeight(start, w, n); finalizeUntil(frame, cb(stream, frame0, Float32Array)) }` (keeps memory to ≈ 2·L per stream). |
| `js/separation/htdemucs.js` | Pure DSP for HTDemucs-6s [SEP §3]: `HT = {SR, L, NFFT, HOP, NB, NT, PAD, CTR, OFF}`; `trackStats(x0, x1) → {mu, sigma}`; `segmentInput(x, start, L, {mu, sigma}) → Float32Array(2L)` (normalises on the fly); `class HtIstft { constructor(); run(Z: Float32Array, XT: Float32Array, out: Float32Array[6][2]) }` (4,080 inverse FFTs per segment, packed real IFFT); `specForSelfTest(x) → Z` (JS `_spec` for self-test 1). Handles the `stems` single-output variant (`io:'full'`) by skipping the iSTFT. `stemSnrDb(ref, est, n, floorEnergy)` compares two runs of one stem. The Mixer's `separation-worker.js` imports this file and `ola.js`, so neither may import anything that needs JSON modules. |
| `js/separation/scnet.js` | Pure DSP for SCNet [SEP §4]: `SC = {L, NFFT, HOP, NB, NT, PADDED}`; `stftSegment(seg: Float32Array[2]) → Float32Array` (`[1,4,2049,476]`, no window, ×1/64, centred reflect); `istftSources(Y) → Float32Array[4][2]`. |
| `shared/onnx-rewrite.js` | `rewriteLight(bytes, {attention=false}) → {proto, externalData: [{path, data}]}`: changes a separation model in memory so that it runs on the processor in a small heap (§5.4). `attention: true` for HTDemucs-6s. `externalData[0].data` is `bytes` itself, not a copy. Throws `unexpected graph` for any other file. Pure, for the page, workers and Node. |
| `js/separation/mix-file.js` | `new MixFile(path, frames)`, `read(from, to) → Promise<Float32Array[2]>`, `stats() → Promise<{mu, sigma}>`: the mix in parts from `mix.s16`, with the numbers of the Pcm and of `trackStats()` bit for bit. `stats()` reads the file twice in blocks of 1 MB, because a sum of squares in one pass would round differently. The file is open only while it is read, since on iOS each handle is exclusive (worker-only). |
| `js/separation/separator.js` | `separate({ort, session, modelId, pcm: Float32Array[2]|MixFile, frames, writers: Record<StemName, S16Writer>, resume: Progress|null, saveProgress(Progress), overlap, spotCheck, onProgress, signal, isPaused, waitIfPaused}) → {segments, segmentsRun, firstSegment, seconds, rtf, spotCheckDb, mu, sigma, resumed}`. `pcm` always holds the **int16-quantised** mix (§5.1), so fresh and resumed runs see identical input. HTDemucs path: whole-track normalisation; with `overlap` (WebGPU) for each segment start `run(k+1)` before computing the iSTFT of `k` (never two runs in flight) [SEP §3 step 6, §6.6]; NaN check per output; finalized ranges go straight to the writers; writes `progress.json` (`Progress = {segmentsDone, segments, starts, finalizedUntil, mu, sigma, border, padded}`, `padded` the number 0 or 1) after each finalize. When `isPaused()`, no new run starts; the segment at hand is saved, then `await waitIfPaused()` holds the loop (§5.1 throttle). `etaS` comes from the last five segments. **Resume** restarts at segment `segmentsDone − 1`: it recomputes that segment, adds it to a fresh accumulator, discards everything below `finalizedUntil` (already on disk) and continues, so the overlap `[starts[k+1], starts[k] + L)` gets both contributions (re-running only `k+1` would leave that range with one weight, and SCNet's fade-in weight 0 would divide by zero). **Spot check** (WebGPU only): after the last segment, re-run the first segment computed in this job (segment 0 for a fresh run, `segmentsDone − 1` for a resume) and compare it over `[0, hop)` with a float copy kept in memory from this job's first pass (≈ 12 MB; the int16 files cannot stand in for it); below `SPOT_CHECK_MIN_SNR_DB` → throw `GpuMismatchError` (§5.2). SCNet path per [SEP §4]. Also `runOneSegment(...)` used by the parity check, self-tests and the benchmark, `LowMemoryError` with `isOutOfMemory(e)` (§5.3), and `releaseBuffers()`, which drops the work arrays that both models keep between segments. |
| `workers/separation-ops.js` | `SEP_OPS`, the handlers of the `sep/*` ops in §3.3. Holds at most one session per (model, EP). |
| `workers/separation-worker.js` | `serveRpc(self, SEP_OPS)`. Created per job and terminated by the job owner (§2.2). |
| `workers/parity-worker.js` | One model session on the WASM EP for the parity check (§5.2): `open {bytes, modelId, numThreads, source}`, `run [{name, data, dims}]`. A worker inside the separation worker, which starts it for the one run and ends it, because a heap never shrinks. |

- The parity check, its repeat check and the spot check judge each stem's error against `max(stem energy, segment-mix energy − STEM_SNR_FLOOR_DB)` (§5.2 step 2, D21).
- With the spot check on, the final Progress (`segmentsDone = segments`) is written only after the check passes; a `GpuMismatchError` resets `progress.json` to `segmentsDone: 0`.
- `runParity({ort, gpuSession, createWasmSession, modelId, x, frames, onProgress, signal, waitIfPaused}) → {ok, snrDb, repeatDb, nan, error, gpuRuns, perRun, perRunRaw, repeat, stemDb, msGpu, msWasm}`: `perRun` is floored, `perRunRaw` plain. `waitIfPaused()` is awaited before every run, so `sep/throttle` also holds the first-use parity check (at most one run late). Only GPU-side failures are a verdict: an error while creating or running the WASM reference (for example out of memory, or a NaN in its output) is rethrown, so the worker never caches it as `ok: false`.
- `HtIstft.runAsync` and `istftSourcesAsync` yield a macrotask before each source: without it the synchronous iSTFT starves ORT's WebGPU EP and `run(k+1)` does not overlap (§5.3). The synchronous variants remain for self-tests and the benchmark.
- Self-test 1 is exact only for input without content at the Nyquist bin, because `_spec` drops bin 2048; `specForSelfTest(x, {keepNyquist: true})` checks every other convention exactly (6e-8). `sep/selftest 'istft'` passes on the Nyquist-kept variant and reports the dropped-bin value in `detail`.
- No stem gets the track mean back (≈ −4.6e-4); the stems sum to the mix minus its DC.

### 2.8 Analysis

| File | Exports |
|---|---|
| `js/analysis/beatthis.js` | `logMelSpect(mix22k) → {S: Float32Array, T}` [ANA §2.2]; `chunkStarts(T, chunk)`, `runBeatThis(session, S, T, ort, {chunk = BT_CHUNK}) → {beatL, downL}` (one window of `chunk` frames per run, keep-first) [ANA §2.3]; `minimalPeaks(beatL, downL) → {beats, downbeats}` [ANA §2.4a]. |
| `js/analysis/dbn.js` | `dbnDownbeats(beatL, downL, {meters=[3,4], minBpm=55, maxBpm=215, fps=50, lambda=100}) → {beats: Float64Array, beatInBar: Uint8Array, meter, logProb}` with compact backpointers [ANA §2.4b]. Ported from musetric `downbeatTracker.ts` / openmirlab `bar_tracking` (MIT). |
| `js/analysis/grid-build.js` | `buildGrid({beats, beatInBar, meter, beatL, duration}, user: {meter, tempoScale, downbeatShift}) → {beats, beatInBar, meter, beatConf, bars, pickupBeats, tempo: {songBpm, localBpm}}` [ANA §2.5]; `refineBeats(beats, beatL, {fps = 50, radius = REFINE_RADIUS = 2}) → Float64Array` (sub-frame beat times, §A2.5); `songBpmOf(beats, beatConf?)` = 60 / `songBeatLength`; `buildGrid` sets `tempo = tempoOf(beats, beatConf)` on its rounded output, exactly what song-store derives on load; `gridFlags(dbn, minimal) → {uncertain, fMeasure, nearBound}` [ANA §2.4 sanity checks]; `applyTempoScale(beats, beatInBar, meter, scale)` (×2 inserts midpoints, giving 2n − 1 beats, and keeps every downbeat; ÷2 keeps every second beat from the first downbeat; then re-numbers). |
| `js/analysis/linkseg.js` | Port of LinkSeg-web @ `694d273` (MIT) [ANA §3.2–3.3]: `linksegInputs(mix22k, beats) → {data, N, bt}`; `runLinkSeg(session, inputs, ort) → {bound, label, apred, N}`; `runLinkSegSong(session, inputs, ort, limits = LS_LIMITS, hooks) → {out, windows}`, one run or `runLinkSegWindows` (§A3.2), with `linksegWindows(N, window, hop)` for the plan; `decodeSegments(out, bt, duration, {peakWindowS=8, tau=0}) → {boundaries, labels, peaks, beatLabel, sameSegment}`; `psame(apred, N) → Float32Array(N×N)`; `sameSegmentProb(apred, N) → Float32Array(N·N)` = softmax(apred)[2], LinkSeg's "same segment" link class (`sameSegment` is that matrix when `out` carries `apred`, else `null`). |
| `js/analysis/structure.js` | `toSections({boundaries, labels, psame, bt, sameSegment?}, grid, {info}?) → Section[]` (snap to downbeats, min 2 bars, phrase prior, A/B/C groups, names "Verse 1", "Chorus 2") [ANA §3.4]. `info.merged` receives the boundaries step 3b removed (`{bar, act, sameSegment}`), `info.boundaries` every boundary that stays (`{bar, t, act, sameSegment, sameLabel}`). Also `refineBoundaryEdges(p) → {edges, acts}` (`refineBoundaries` returns its `edges`), `isWeakBoundary(act, sameSegment, o?)`, `mergeWeakBoundaries({edges, acts, labelOf, sameSegment?, weakAct?, sameSegP?, actSegP?}) → {edges, acts, merged}`, and the constants `MIN_SECTION_S` (3.5), `WEAK_BOUNDARY_ACT` (0.1), `SAME_SEGMENT_P` (0.5), `WEAK_ACT_SAME_SEGMENT_P` (0.4), `SAME_SEGMENT_BARS` (8). |
| `js/analysis/foote.js` | Fallback without LinkSeg: `footeSections(features, grid) → Section[]` [ANA §3.5]. Timbre from the Beat This! mel; chroma from a 4096-FFT chroma. Foote sections get `label: 'unknown'` and names "Section A", "Section B 2" from their groups. |
| `js/analysis/stage-a.js` | `runStageA({ort, getSession, songId, pcm | mix22k, frames, user, onProgress, signal, …RunOptions}) → {analysis, logits, info}` (mix22k → Beat This! → DBN + minimal → grid → LinkSeg (or Foote) → sections). Sessions are created lazily through `getSession(id) → Promise<InferenceSession>`. `regridA({ort, getSession, songId, mix22k, logits, duration, user, …})` rebuilds the grid from the cached logits and re-runs LinkSeg on the new beats; it takes the decimated mono mix. Both share `analyseFromLogits`, whose grid step is `beatGridFromLogits({beatL, downL, duration, user, signal}) → {dbn, minimal, flags, grid}` (DBN with the user's meter, minimal peaks, `gridFlags`, `refineBeats`, `buildGrid`). `RunOptions` = `{beatFrames, linkseg, light, endSession(id), waitIfPaused()}`: the limits of the tier and what happens around the model runs. No OPFS code: the worker writes the files. |
| `js/analysis/cqt.js` | `loadCqtPlan(bytes) → Plan` (binary format) and `cqt(plan, harm22k) → {F: Float32Array, frames}` (log magnitude, 144 bins, hop 2048) [ANA §4.2]. Port of musetric `packages/cqt` (MIT). |
| `js/analysis/chords.js` | `runChordMini(session, F, frames, ort, {signal, onProgress, waitIfPaused}) → logits` (static batch of 16 windows of 108 frames, zero pad; it returns whole windows, the padded frames of the last one too, because the smoothing counts them) and `decodeChords(logits, frames) → {frameIdx, segments}` (in-window smoothing, §A4.3); `beatChords(smoothed, grid) → {beatChord, beatChordConf, beatTriad}`; `CHORD_LABELS` (170 strings); `triadOf(idx) → {root, q}|null` [ANA §4.1, §4.3]. |
| `js/analysis/key.js` | `estimateKey(beatChords, grid) → {tonic, mode, conf, alt}` per [ANA §4.6] (Krumhansl–Kessler profiles inlined there, chord-tone histogram, Pearson correlation over 24 rotations); `null` when no beat has a chord. |
| `js/analysis/jumpgraph.js` | `beatFeatures(backing22k, harmChroma, grid, beatConf) → BeatFeatures`; `vocalPhrases(vocalsRms) → [start, end][]`; `jumpDetails({features, grid, sections, beatTriad, beatChordConf, vocalsRms, vocalFps?, boundaryExempt?})` (Dbeat, Dbar, Dseam, hard and soft rules, adaptive τ, cue tables) [ANA §5]: `.jump` is the `Jump` stored in the analysis, the rest exposes `dseam`, the block reasons, `q(c, l)` and τ. The chord rule compares triads, so C against Cmaj7 is no violation. `outroSectionIndex(sections)` is the `out` target rule of §A5.4, which `js/nav/bar-graph.js` applies too. All constants are in `JUMP`. |
| `js/analysis/intensity.js` | `barLevelsDb` (per-bar RMS dB of a mono22k stem); `drumOnsets` and `onsetsPerBeat` (drum onsets per beat from spectral-flux peaks of the drums stem over `ln(1 + 100·|X|)`, 1024-point FFT, hop 256, peaks ≥ 50 ms apart above `median + 3·MAD` of the flux; treat `drumOnsetsPerBeat` as indicative). The instrument's onset rate and activity per bar come from the follower reference (`js/follow/reference.js`), so live and reference rates use one detector (§9.5). |
| `js/analysis/stage-b.js` | `runStageB(env) → {chords, key, jump, intensity, followerRef, info}` with `env = {songId, modelId, stem, stemPaths, frames, dir, analysisA, ort, getSession(id), getModelBytes(id), readStem(name) → Promise<[L, R] | [mono]>, onProgress(stage, value, max), signal, endSession(id), waitIfPaused()}`. `readStem` is async (the worker opens a read-only sync handle) and never has two reads outstanding. Reads **one stem at a time** as mono (the worker gives it as the only channel, ≈ 42 MB for 4 min; tests give both) and immediately reduces it: running sums for `harm22k`/`backing22k`, a mono22k per stem for intensity and `vocalsRms`, and `instrument44k` for the follower reference, so stage B never holds the 0.5 GB of all stereo stems. Then it computes the follower reference (§8.2), writes the `.bin`, and merges the reference's per-bar rates into the intensity table. With `modelId: 'mix'` and `stem: null` it reads only the mix (§6.3). |
| `workers/analysis-ops.js` | `AN_OPS`, the handlers of the `an/*` ops (§3.3). Loads ORT on `an/init` with the caller's `numThreads` (honoured only on a worker's first init, §2.2), with `profile: 'light'` the plain build (§5.4), and creates WASM sessions lazily [ANA §0 recommendation]; the light profile ends each one with its stage (§15.4). Imports the stage-B handlers statically. Writes `analysis.json` and `beat-logits.f32` (interleaved `[beat, down] × T` float32 at 50 fps), and reads `mix.s16` and the stems in blocks of 65,536 frames that become mono at once, with the samples `monoMean` gives. `watchRuntime()`, called by `an/init` and by the import worker before ORT loads, puts a counting `Worker` subclass and a wrapped `WebAssembly.Memory` in place, which report ORT's pthread count and the size of its heap (diagnostic only). |
| `workers/analysis-worker.js` | `serveRpc(self, AN_OPS)`. Created per job and terminated by the job owner. |

**Grid and section details.**
- Fewer than 2 DBN beats give a uniform 120 BPM grid with `gridFlags.uncertain` (`fallback: true`). `inputs.stemsModelId` is `null` after stage A. `gridFlags` compares the frame-grid DBN beats, not the refined ones, with the minimal peaks.
- The "real song" test in `test/unit/structure.test.mjs` reads the imports the real-song suite writes (§13.7) or `SESSION_REALSONGS_IMPORT`, and takes the first chorus, the arrangement changes and the accepted section starts from the song's `structure-reference.json`. It skips, with the reason, when they are absent; no fact about the song or scratch path is in the test.

**Stage B per instrument stem (D28, D29).**
- **The stem.** `runStageB(env)`, `an/regrid` and `runFollowerRef(env)` take `env.stem`, the resolved instrument stem, and validate it with `checkStem`: `RangeError` for no stem or one the model lacks (`'piano'` on `scnet4`, or the instrument id `'keys'`, which is not a stem), `TypeError` for a model that is not a separation model. `instrument44k` is that stem's mono and `info.instrument` names it.
- **What depends on the stem.** Only the follower reference and its per-bar rates. The result's `followerRef` comes from `followerRefEntry`, and `mergePartRates` puts the rates into `intensity.parts[stem]`. Stage B and `an/regrid` rebuild the intensity table, so it holds only the job stem's part afterwards; the other stems' `.bin` files stay valid for following, and their rates are rebuilt by `an/follower-ref` on the next switch (`followerRefMissing` sees them missing, §4.7).
- **The seam backing is pinned.** `backing22k` (jump-graph timbre, loudness and fade bars) is every stem but the model's **guitar** stem, `backingStems(modelId, 'guitar')`, whatever the player's instrument. So jump points never move on a switch, and an instrument change never re-runs stage B. Chords (`harm22k`), key, sections, `barDb`, `drumOnsetsPerBeat` and the vocal-phrase rule do not depend on the instrument either; the vocal-phrase rule holds for every instrument because it protects a singer's phrases.
- **`runFollowerRef(env & {sr}) → {followerRef, stem, instrumentOnsetRate, instrumentActiveFrac}`** serves `an/follower-ref`. It reads `analysis.json` itself and only the job stem's file, and throws `an/follower-ref: no stem file for the instrument stem <stem>` when `stemPaths` lacks it. The worker merges its result with the exported pure helper `mergeFollowerRefResult(intensity, res)`, which writes `parts[res.stem]` and keeps the other parts. `analysis.json` is written only when it has an intensity table.

### 2.9 Import

| File | Exports |
|---|---|
| `js/import/decode.js` | `decodeFile(file: File, {bytes, float, signal}) → {pcm: Pcm|null, s16, frames, durationS, sourceRate, sourceChannels}` (`float: false` leaves out `pcm`): `new OfflineAudioContext(2, 1, 44100).decodeAudioData(bytes)` resamples to 44.1 kHz [SEP §3 step 0]; mono is duplicated; more than 2 channels are down-mixed by rendering through an `OfflineAudioContext` with `channelCount: 2, channelInterpretation: 'speakers'`. Rejects songs longer than `MAX_SONG_SECONDS`; `checkLength(file)` does it before the decode: by the length that a WAV or AIFF header states, and on a phone or tablet also by the frames of an MP3 or AAC file, whose length the browser may only guess from the first frame, and for the other types when the browser says more than twice the limit. In WebKit a decode that is more than 1 s shorter than the container says is refused (bug 325481). **Quantises** every sample to the `.s16` grid (`Math.round(clamp(s / PCM_SCALE, −32768, 32767)) × PCM_SCALE`) while copying into SharedArrayBuffers (`createPcm`, via `getChannelData(c)` reads, §0.2), and returns the int16 planes too, so `mix.s16` and the in-memory mix are the same numbers. Main thread only (Web Audio is not available in workers). |
| `shared/mpeg-length.js` | `mpegSeconds(file) → Promise<number\|null>`: the length of an MP3 or AAC (ADTS) file in whole seconds, counted from the headers of its frames, 1 MB at a time, and never more than a decoder makes of it; null when no frames are found. Also `framesAt(bytes)`, where the frames begin after an ID3 tag, and the tables `MP3_RATES` and `ADTS_RATES`. The Mixer uses it too. Pure. |
| `shared/media-length.js` | `mediaSeconds(file) → Promise<number\|null>`: what an `<audio>` element says about the length of a file, null when it cannot read it or says nothing in 5 seconds; `clock(seconds)`, as in "12:40". For imports and the Mixer. |
| `shared/pace.js` | `paceOf(pace, left) → {seconds, warm}` after each segment of a split: the time left from the last five segments, and whether a segment took twice the time of the first; `timeLeft(seconds)` and `WARM`, the texts for it. For imports and the Mixer. |
| `js/import/pipeline.js` | `class ImportPipeline extends EventTarget` with `importFile(file) → jobId`, `cancel(jobId)`, `cancelSong(songId)`, `cancelAll()`, `resume(songId, file?)`, `repair(songId, {stem, onWait} = {}) → Promise` and `regrid(songId, {stem} = {}) → Promise` (§5.1 "other jobs"), `busy(songId) → boolean`, `resumable()`, `continueJob(id)`, `discard(inboxId)`, `answer(jobId, rung)`, `makeRoom()` (a phone's import saves its segment and gives up its model before the stems of a song are loaded), `registerFileHandler({accepts, handle})`; pure `importPlan({tier, needSep, needA}) → string[]` (the steps in order) and `downloadQuestion()`; `install(ctx)` registers `ctx.services.importer`, wires the file input and drop target in `#library-card` and looks for what an earlier page left (`recover()`). Stage machine and job queue in §5.1. Writes the manifest through `ctx.services.songs` only. |
| `js/import/lifecycle.js` | Phones and tablets only: `class Lifecycle` with `heavy(step, {signal, serves, onWait, onPause, onGo})`, which runs one heavy step under `withHeavyLock('import')` with as many pauses as it takes and keeps the attempt record, `goOn()`, `save()`, `makeRoom()`, `set(why, on)`; `awakeWhilePicking(input)` (§15.5). |
| `js/import/inbox.js` | Phones and tablets only: `class Inbox` with `add(file, seconds)`, `open(entry)`, `update(entry)`, `remove(id)`, `list()` over `inbox/` (§4.2). |
| `js/ui/library-view.js` | Renders `store.library` into `#library-rows` from `#tpl-library-row`; filter (`#library-filter`); Play (→ `ctx.services.session.open(songId)` and route the Play view; disabled with a reason until the song is ready, or `mixReady` as one full mix), Delete (confirm → cancels the song's job, then `songs.delete`); Resume, on a song that was not separated "Separate anyway", on one without bars "Try again" (→ `importer.continueJob(songId)`; when `mix.s16` is missing it asks for the file again with `#song-file` and checks its SHA-256 against `songId`); `#library-continue` with what waits for a tap, first "Continue with <title>" from `ctx.services.restore`; renders running jobs from `store.imports` with `#tpl-import-job`; storage meter `#storage-use`, and in WebKit without `navigator.storage.persisted()` the advice to keep the original files. |
| `js/ui/song-file-view.js` | `ctx.services.songFile` with `save(songId)` and `open(file)`; the button "Save as file" of a row, which `library-view.js` shows on a separated song that is ready, is in its set `analysed` and has no job; the file handler for `.zip`; a card for each file in `#import-jobs`; on a phone or tablet one line under the form (§15.13). |

**Pipeline details.**
- `cancel(jobId)`, `cancelSong(songId)` and `cancelAll()` return Promises that resolve once the job's RPCs have settled, its workers are terminated and the song is no longer busy (a worker that never answers is terminated after 20 s, or after 120 s where the page gets no second one, §15.5); `cancel()` of a failed job dismisses its card. A new job for a song dismisses that song's failed job cards.
- Also `needsFile(songId)`, `askForFile(songId)`, `jobs()`, `whenIdle()`, `refreshLibrary()`, `attach(doc)` and `exclusive(name, fn)` (runs `fn({signal})` from the import queue under `withHeavyLock('import')`, never beside an import; the bench runs its separation and analysis self-tests through it). `repair()` resolves `{songId, stageB, followerRef, ran}` (and resolves with `stageB: 'failed'` plus a non-fatal `EV.ERROR` when stage B fails); `regrid()` resolves `{songId, stageB, followerRef, beats}`. `wasReported(error)` tells a caller that a job was cancelled or already alerted, so it does not alert again.
- A cancel during hash or decode leaves nothing (the manifest needs `frames ≥ 1`, so it is created only after decode, together with `mix.s16`). A song that must be decoded again loses its old `stems/` and `analysis/` first, keeping `title` and `user`, so a resume never mixes statistics from two decodes.
- `sep/separate` always runs with `resume: true`, except the WASM re-run after a gpu-mismatch (`resume: false`). After a successful separation the stems of other models are removed.
- `manifest.analysis.status`: 'running' during stage A, 'stage-a' after it, 'done' once stage B is done or failed (`stageB` says which). A cancel during stage A sets 'none'; during stage B 'stage-a' with `stageB: 'pending'`. A stage-B failure does not fail the import ("Ready to play … chords and jump points are missing"), except on a phone or tablet when its model could not be downloaded: then the import fails and Resume gets it. `an/regrid` never sets 'running': on success it writes `{status: 'done', stageB: 'done'}`, for a song without stems `{status: 'stage-a', stageB: 'pending'}`, and it leaves the manifest alone on failure or cancel. Resuming a song whose files are all valid resets a stale status from `analysis.json`.
- `manifest.source.sampleRate` comes from the container header (`decodeAudioData` hides it; unknown formats give 44,100).
- **One stem per job (D28).** The job's stem (`#jobStem`) is `job.stem` when the song's model has that stem, otherwise `instrumentStem(modelId, normalizeInstrument(settings.instrument) ?? 'guitar')`. It is resolved once, when the job first needs it, and kept on the job, so every step uses one stem even when the setting changes while it runs. Imports, resumes, repairs and regrids (their stage-A fallback too) send it to `an/stage-b`, `an/regrid` and `an/follower-ref`; the manifest merges use `mergeFollowerRefs`, keyed by stem.
- **Repair.** After the stage-B step the repair re-reads the manifest and the analysis and runs `an/follower-ref` for the job stem when `followerRefMissing(manifest, analysis, stem)`, stage B is done and did not run in this job. Stage B's own need has no stem term, so an instrument change never runs stage B.

### 2.10 Playback engine and play session

| File | Exports |
|---|---|
| `js/audio/context.js` | `getSharedContext({sinkId, renderSize, audioBuffer}) → Promise<AudioContext>` (singleton: `new AudioContext({sampleRate: 44100, latencyHint, renderSizeHint, sinkId})` [IN §8.2]; `latencyHint` is `'interactive'`, on Android `'playback'` with `audioBuffer: 'steady'`; both hints are read only at construction: another `renderSize` needs a reload, another `audioBuffer` a `session.restartAudio()`). `resumeOnGesture(ctx)`: a touch or key wakes a context that has never run, and one that the system has stopped. `sleepSharedContext()` and `wakeSharedContext()` suspend and wake it for the app, and after a sleep no touch wakes it; `closeSharedContext()` closes and forgets it (§15.6). `setSink(id)` (`ctx.setSinkId`, then emits `EV.SINK_CHANGED`: follow mode turns off and the calibration lookup re-keys, §8.6), and `sinkSwitching()` while it waits; `outputLooksBluetooth(ctx) → boolean|null` (`null` until at least 1 s of audio has been output, because `outputLatency` reads 0 before audio flows [IN §8.2]; then `outputLatency > 0.06`) [GF §8]. |
| `js/engine/timemap.js` | `class TimeMap`: `put(seg: TimeSegment)` (replaces segments at or after `seg.output`); `at(t) → {v, x, a, rate, active, seg}`; `segmentsFrom(t)`; `tForA(a) → number|null` (history and planned future); `history(t0, t1)`; `prune(beforeT, keep?)` (keeps 120 s and the clips in `keep`, which the engine must fill with the clips of requested, ready and committed edges: a ready edge's clip has no segment until it commits, and dropping it cancels the edge); `registerClip(clip)` so clip positions map back to song time `x` (§7.3); `toXSegments(t0, t1) → XSegment[]` (the engine's `x(t)` and `a(t)` as linear pieces, for the follower). Pure. |
| `js/engine/splicer.js` | `class ClipAllocator { constructor({songFrames, sampleRate, maxClips: 64, maxSeekClips: 24}); alloc(lengthFrames, {seek}) → vStartFrames|null` (virtual source timeline, §7.3; `null` when the budget is spent); `reset()`; `buildClip({cutX, landX, xfadeS, guardS, stemPolicy}, read: (stem, x0, n) → Float32Array[2]) → Clip` with `Clip = {id, key, vStart, vXfStart, vXfEnd, vEnd, buffers: Record<StemName, Float32Array[2]>}`; `equalPowerCurves(n) → {gOut, gIn}`; `viewReader(views)`, the `read` for stems in memory, which converts int16 to float32. Pure. |
| `js/engine/planner.js` | The source-time arrangement logic, pure and deterministic: `class Planner { constructor({grid, timeMap, latencyS, settings}); play({x0, tStart, countIn}); pause(t); requestEdge(edge); cancelEdges(pred); setLoop(range|null); setRateSource(fn|null); setTempo(kappaRef); seekTarget(now, {quantize}) → {tJump, cutX}|null; tick(now) → {segments: TimeSegment[], commits: JumpEdge[], passed: JumpEdge[], cancelled: JumpEdge[], clicks: {t, accent}[], seek: {deltaS, quantize}|null} }` (§7.4). The rate source is called synchronously with a `TickCtx`; a `seek` it returns is passed back out of `tick` for the engine to handle asynchronously. No Web Audio inside. |
| `js/engine/stretch-bank.js` | `class StretchBank`: `static create(ctx) → Promise<StretchBank>` (processor module added once from the vendored URL [RT §2.2]); nodes are created **lazily, one per stem name, one after another (each awaited) so their STFT intervals are out of phase, and never discarded**: a Signalsmith node's `process()` returns `true` whatever its connections, so a dropped node would keep running its FFTs and keep its buffers alive. Every node is `outputChannelCount: [2]` and configured explicitly with `splitComputation: true`: `DEFAULT_CONFIG = {blockMs: 120, intervalMs: 30, splitComputation: true}`, `DRUMS_CONFIG = {blockMs: 70, intervalMs: 17.5, splitComputation: true}` (§7.2); `latencyS` = max of `node.latency()` read **after** `configure` (split adds one interval); `outputs: Record<StemName, AudioNode>`; `loadSong(pcm: Record<StemName, Pcm>) → Promise` (for every existing node: `schedule({active: false})`, `await node.dropBuffers()` (patched, §7.9, resets the node's buffer timeline to 0), then `addBuffers` with SharedArrayBuffer views, zero copy, for the nodes whose stem the song has; nodes for stems the song lacks stay inactive and empty; missing nodes are created); `reset() → Promise` (the same for the current song: clears every clip, §7.3); `appendClip(clip) → Promise<void>` (same order on every node; asserts identical buffered end); `schedule(segs: TimeSegment[])` (sends `{active, output, input, rate}` to every loaded node, in time order); every node gets `onprocessorerror` → `EV.ERROR` (fatal for playback, "Audio engine stopped; reload"). |
| `js/engine/mixer.js` | `class Mixer`: per stem `stretchOut → stemGain (mute/solo/volume) → intensityGain → AnalyserNode` → `master` → `destination`; `master → tap` (mono, `channelCount 1, explicit, speakers`). `setStem(stem, {mute, solo, volDb})` (15 ms ramps); `setIntensity(targetsDb: Partial<Record<StemName, number>>, atT, rampS)`; `duck(stem, t0, t1, db)`; `fadeMaster(t, toGain, s)`; `levels() → Record<StemName, number>` (peak dBFS, for meters); `clickIn: AudioNode`; `backingTap: AudioNode`. |
| `js/engine/click.js` | `class Click { constructor(ctx, out); schedule(ticks: {t, accent}[]); cancelAfter(t); setGain(g) }` (pre-rendered 25 ms blips: 1,568 Hz accent, 1,046 Hz normal). |
| `js/engine/scheduler.js`, `tick-worker.js` | `class Scheduler { constructor({ctx, onTick(now), intervalMs = 25}); start(); stop() }`. Ticks come from `tick-worker.js` (a module worker that posts every 25 ms) so background-tab timer throttling cannot starve the planner; falls back to `setInterval`. |
| `js/engine/heard-clock.js` | `class HeardClock { constructor(ctx); look(); sample(); early; now(); at(perfMs) }`: the context time that is heard (§7.7). |
| `js/engine/engine.js` | `class PlaybackEngine extends EventTarget` (public API in §7.8): wires Planner + TimeMap + StretchBank + Mixer + Click + HeardClock + Scheduler; builds clips when edges are requested; turns a rate source's `seek` into `requestSeek` (one in flight at a time); resets the StretchBank at the next pause/stop once the clip budget is spent; emits `run-start`, `edge-committed`, `edge-passed`, `edge-cancelled`, `timemap`, `transport`, `section`, `bar-ahead`. |
| `js/play/session.js` | `class SongSession extends EventTarget`: `open(songId)` (manifest + analysis via `songs`, allocates one int16 `Pcm` per stem, `io/load-stems` fills them in the io worker, builds `Grid`, creates the engine once per AudioContext and `engine.load(...)`; the previous song's Pcm references are dropped so they can be collected), `close()`, getters `song`, `grid`, `analysis`, `engine`, `peaks` (waveform overview, 2,000 min/max bins of the backing sum). **Repair on open** as below. Owns the transport cues `start-stop`, `count-in` and `tap-tempo` in every state (§9.1). Handles `EV.COMMAND` (§11.4). Persists `user.tempoPct`, `user.countIn`, mix and last position into the manifest. `install(ctx)` → `ctx.services.session`. Follows what the system does to the audio context (§15.6). Writes store paths `song`, `transport` (10 Hz), `mix`, `loop`, `countIn` (effective value) and `audioLife`. |
| `js/play/bare-grid.js` | `bareAnalysis(songId, durationS)`: an analysis with equal parts of 16 s, in memory only, for a song without bars; `NO_BARS` and `NEEDS_STEMS`, the two reasons that the views show. Pure. |
| `js/play/restore.js` | The last song after a closed page, on phones and tablets (§15.6). `install(ctx)` → `ctx.services.restore`: `pending() → {songId, title, x}|null`, the song to offer while none is open; `open() → Promise<boolean>`, which shows Play and opens it, paused at its place. `savePlace(songId, x)`, `savedPlace(songId)`. |
| `js/ui/play-view.js` | Transport card: play/pause/stop/to-start, position scrubber and readout (rAF from `engine.audibleState()`), sections strip (`aria-current`, `data-queued` from `store.cues`), tempo slider (50–150%, warning text under 75%), count-in switch and length (per-song override), loop switch and from/to selects, `#play-status` (also what the system does to the sound). The buttons for fingers (§15.7) and "Continue with …" in `#play-empty`. Exports `barStep(grid, x, dir)`, the start of the bar before or after x. |
| `js/ui/timeline-canvas.js` | `class TimelineCanvas { constructor(canvas, {grid, peaks, chords, onSeek, onScrub}); draw(state) }`: waveform, section blocks (group colours from Web Awesome tokens, §11.5), bar ticks, loop range, queued edge marker, playhead; click/drag seeks, by one pointer at a time; `onScrub(x)` during a drag, `onScrub(null)` at its end. Decorative (`aria-hidden`). |
| `js/ui/mixer-view.js` | Mixer table rows from `#tpl-mixer-row` per stem in `STEMS_6`/`STEMS_4` order; instrument stem first in the table, flagged with a "your part" `wa-badge` (`#mix-part-mark`, with a `wa-tooltip`), muted by default with volume −12 dB (unmuting gives a guide track); while `store.follow.enabled` is true and `settings.headphones` is false, its mute checkbox is checked and disabled with the hint "Muted while following without headphones" (§8.6); meters in rAF, while one of them is in the window. A song without its stems has the one row "Full mix", with `#mix-only-note` above it (`mixOnlyText()`); once its stems are done `#stems-ready` at the top of the view takes its place, also when its bars are not known. `nav/improviser.js` binds the footer controls. |
| `js/ui/grid-tools.js` | `<wa-details id="grid-tools">` (clicks delegated through `closest('wa-button[data-grid]')`): "Tempo ×2", "Tempo ÷2", meter 3/4 or 4/4, "Shift the one a beat earlier" and "… later", "Uncertain grid" notice from `analysis.gridFlags`; patches `manifest.user`, calls `ctx.services.importer.regrid(songId)` (a queued job running `an/regrid`, §3.3), then reloads the session. |

**Section names on the canvas.** `timeline-canvas.js` draws, for each section, the longest caption that fits its block: the name, then deliberate short forms that keep the number (`sectionCaptions(section)`, `SECTION_SHORT_FORMS`): "Chorus 2" → "Ch2" → "C2", "Verse 3" → "V3", "Intro" → "Int", "Outro" → "Out", "Bridge" → "Br" → "B" (the one-letter forms are the lead-sheet ones), "Solo / Instrumental 2" → "Instrumental 2" → "Inst2", Foote's "Section B 2" → "B2"; `silence` has none. One label uses one level across the strip (`fitSectionCaptions(sections, rooms, measure)`): the shortest that any of its captioned sections needs, so the strip reads "C1 … C2 … C3"; a section with no room even for its shortest form does not shorten the others. When nothing fits it draws nothing, never a cut-off stub. Hovering the canvas sets its `title` to the full name and bars ("Chorus 1 · bars 50–57"). Text and line sizes scale by the bitmap's own pixels per CSS pixel (`canvas.width / CSS width`), not by `devicePixelRatio`: under an emulated device scale factor the two disagree. The section buttons (`play-view.js`) keep the full name as their text and the "Bars 18–33" tooltip; a longer tooltip widens the page at 390 px, because the hidden tooltip boxes of the right-most buttons count.

**Chord lane and key.** Stage B's `analysis.chords.segments` and `analysis.key` reach the Play view through `play-view.js` `renderSong()`, which runs on every `loaded` and `analysis` event, so the lane and the key appear when a stage-B repair finishes, are replaced after a regrid, and are absent (no strip, no key, no errors) while the analysis has none.
- `js/ui/chord-names.js` (pure): `chordLane(chords, key)` folds segments shorter than `CHORD_MIN_S` (0.25 s, ChordMini's frame-level transitions) into the chord before them, merges equal neighbours and leaves `N` and `X` blank; `chordAt(lane, x)`; `chordName(label, key)` → `{symbol, captions, spoken}`; `keyName(key)`, `spellPitch(pc, key)`. **Spelling:** a key's tonic takes the spelling with the fewer accidentals in its signature, the six-accidental tie going to sharps (D♭ E♭ A♭ B♭ major, F♯ major; C♯ D♯ G♯ B♭ minor). Chord roots are spelt by scale degree in the detected key (1 ♭2 2 ♭3 3 4 ♯4 5 ♭6 6 ♭7 7: B♭ in G major, D♯ in B major), with the signature's accidental wherever that would need E♯, B♯, C♭, F♭ or a double accidental; without a key C♯ E♭ F♯ A♭ B♭. **Symbols**, longest first, every short form naming the same chord (never the bare triad): C, Cm, Cdim/C°, Caug/C+, Cm6, C6, Cm7, Cm(maj7)/CmΔ7, Cmaj7/CΔ7, C7, Cdim7/C°7, Cm7♭5/Cø7, Csus2, Csus4/Csus.
- **Strip** (`js/ui/chord-strip.js`): `#chord-strip`, under the timeline, hidden without a named chord. One absolutely placed `<span>` per lane segment on a track that `draw(x)` translates past a fixed playhead line at 20% of the width, so upcoming chords are always in view. With a mouse a beat is 72 px wide whatever the window, because the whole song at once leaves a chord only a few pixels. On a coarse pointer the letters are 20 px and `touchBeatPx()` takes the most beats ahead of the line (8, 7, 6, then 4, none under 35 px) at which every chord keeps its name, else 72 px; a `ResizeObserver` lays the strip out again. Each name is the longest form that fits its segment, one form per chord across the song (`fitChordCaptions`, sharing `fitCaptionLevels` with the section names). The chord that is sounding carries `data-current`, and its name stays beside the line until its segment has no room left. `renderReadout(x)` moves the strip, so it also follows the scrubber.
- **Accessible equivalent** (the canvas and the strip stay `aria-hidden`): the chord at the position ends `#position-readout` ("Bar 14.3 · 0:27.1 of 1:54 · G": the symbol is `aria-hidden` and a `wa-visually-hidden` "chord G major" is read instead, because screen readers mangle "B♭m7"; left out during the count-in, whose prefix would make the line wrap at 390 px) and `#position`'s spoken value ("Bar 14 of 57, 27 seconds, chord G major", at most once per bar while playing). That value is the `wa-slider`'s `valueFormatter` (`play-view.js` `positionText(x)`), which the component writes as `aria-valuetext` on its inner slider; `renderSong()` calls `requestUpdate()` so new chords show at an unchanged value. The readout stays `aria-live="off"`, so playback does not chatter. The canvas's hover title adds the chord ("Verse 2 · bars 21–28 · Am").
- **Key:** the line under "Play" ends with it ("mix · 1:54 · 120 BPM · 4/4 · C major"; a spoken copy when it has ♯ or ♭), whatever `key.conf` (on real songs a right key can come with a confidence near 0).

**Session details.**
- Getters: `manifest` (a copy), `peaks`, `loaded`, `mixOnly`, `noBars`, `canMutePart`, `status`, `busy`, `regridding`, `stems`, `instrument`, `instrumentStem`, `guideForced`, `playing`, `place` (`{songId, x}`), `settled`. Methods: `position()` (the audible state, except the resume position while paused or stopped, §2.3); `play({countIn?})`, `pause()`, `stop()`, `togglePlay()`, `toStart()`, `seek(x, {quantize})`, `seekToSection(i)`; `setTempo(pct)`, `nudgeTempo(delta)`, `localBpm()`, `tap(timeMs)`; `setCountIn({enabled?, bars?})`, `toggleCountIn()`; `setLoop({enabled?, fromSection?, toSection?})`, `toggleLoopSection()`; `setStem(stem, {mute?, solo?, volDb?})`, `toggleGuide()`; `loadStems()`; `regrid({meter?, tempoScale?, downbeatShift?})`; `restartAudio() → Promise<boolean>` and `watch(ac)`, which follows what the system does to the shared context, once for each (§15.6); `heldBytes()` (the stems in memory, 0 with no song; also announced with `holdPlaying('session', bytes)` before they are allocated); `flush()` (writes pending manifest fields now; writes are debounced 400 ms and the `pagehide` flush is best effort). Its own events: `status`, `loading`, `loaded`, `analysis` (`engine: true` when the engine was reloaded with a new grid), `peaks`, `closed`, `regrid`.
- `peaks = {min, max, peak, durationS}`: 2,000 bins of the mono backing (every stem but the instrument), computed in slices after the load.
- Loops: `{fromSection, toSection}` are inclusive section indices (engine `{fromBar: from.startBar, toBar: to.endBar}`); turning a loop on or moving it while the position is outside moves the position to the loop start (at once when stopped or paused, at the next bar line while playing); loops are not persisted. Section buttons seek with `quantize: 'bar'` while playing; the scrubber and canvas use 'beat'.
- `user.lastX` is restored on open (seek, quantize 'none') when 0 < lastX < D − 1. On a phone or tablet the place in `session.open.v1` replaces it when that record is of the same song: it is written at the same moments and more often (§15.6).
- Tap tempo keeps the last 8 taps (a gap > 2 s starts again), folds ×2/÷2 to the candidate nearest the current tempo, and while playing moves the tempo halfway to the tapped value; it is ignored while following. It, the tempo readout and the count-in read `grid.beatLenAt` (`localBpm()` = 60 / beatLenAt at the position). Grid tools step tempoScale 0.5 · 1 · 2, keep `downbeatShift` within (−meter, meter), open `#grid-tools` for an uncertain grid, and restore `manifest.user` on failure.
- Follow mode only writes `store.follow.enabled`; the session and the mixer apply and lift the forced guide mute (`guideForced` = follow on and headphones off) themselves, including when a song is (re)opened while forced. The follow service handles the `follow-toggle` command; the session ignores it.

**Opening a song for one instrument (D29, D32).** `open(songId)` reads `instrument = normalizeInstrument(settings.instrument) ?? 'guitar'` and its stem `instrumentStem(modelId, instrument)`. `session.instrument` and `session.instrumentStem` are the values the song was opened with. Both are null whenever no song is open: before the first open, after a close (also the close that follows deleting the open song) and while a different song loads; readers then fall back to Settings (Follow mode's availability text, the calibration status line). A reopen of the loaded song keeps the old part until it has loaded. The mixer note, Follow mode and the bench read the song's instrument rather than Settings, so they agree during a reopen. A manifest whose `separation.modelId` is not in `SEPARATION_MODEL_IDS` is refused before the open song is left or anything is published: `open()` rejects with "“<title>” was separated with a model this version does not know (<modelId>)."

**A song without its stems.** `open()` takes a song that is separated and analysed, or one that is `mixReady`: stage A is done, `mix.s16` is whole and `analysis.json` has chords, from the mix or from stems (`mixReady(manifest, {analysis, mixBytes})`; `songs.mixReady(songId)` reads both). While the separation is not `done`, or an import holds the song, it plays as one full mix:
- `mixOnly` is true, also in `store.song`. One int16 Pcm is read from `mix.s16`, 42 MB for 4 minutes. For the engine it is the stem `other`, with `instrumentStem: null`, so nothing starts muted. That lane is a detail of the session: every view reads `mixOnly`.
- Play, seek, sections, loop, tempo, count-in, the five cues, chords and key work as ever. The volume works too, but `user.mix` stays as it is. Your part (`canMutePart` false), Follow mode (code `mix-only`) and the intensity are off, each with "This needs the separated song."; there is no `IntensityFollower`, so nothing moves the level. No repair runs, but the grid tools do.
- `loadStems()` opens the song again with its stems, paused at the same place and with the same loop; tempo, count-in and grid edits are in the manifest anyway. Only `#stems-ready` calls it.
- `noBars`: a song whose analysis ended the page twice (`analysis.error` is `NO_ANALYSIS`) opens on `bareAnalysis()`, with its stems when it has them. It plays, seeks, loops and changes its tempo. The bars, the cues, Tap tempo, the count-in and the grid tools are off with "The bars of this song are not known.", which a pedal or a key gets as its answer, and the readout names the part.

**Repair on open.** `repairNeeds(manifest, analysis, stem) → {stageB, followerRef, regrid}`.
- `regrid`: the song's meter, tempoScale or downbeatShift differ from `analysis.gridFlags.user` (`gridEditsPending(manifest, analysis)`, never for truth analyses). It runs `regrid({}, {auto: true})`, the grid tools' path, which covers the other two needs; the status reads "Updating the beat grid…" (§4.7).
- `stageB`: the manifest says `pending` or `failed`, or `analysis.json` says anything but `done`. `followerRef`: `followerRefMissing(manifest, analysis, stem)` (no entry for (44100, `FEATURE_VERSION`, modelId, stem), or stage B done with an intensity table that lacks the stem's rates). Either calls `importer.repair(songId, {stem})` in the background, shows "Finishing analysis…" in `#play-status` and reloads the analysis when that resolves, while playback continues. A song without a usable analysis is repaired **before** it plays ("Analysing “title”…"). On `mid`, `low` and `mini` (§15.1) every repair and regrid runs before the stems are loaded, not beside them, and an import that runs makes room first (`makeRoom()`): stems in memory are let go first, a newer open or close cancels the job, and after a failure the song opens with the analysis that it has. While the importer has other work there, or the Mixer or another tab holds the heavy lock (`heldElsewhere()`), the song opens without the repair, which waits for the next open; a song without a usable analysis says in `#play-status` what it waits for (`onWait` of `repair()`). The grid tools' `importer.regrid(songId, {stem})` passes the stem too.
- The session marks the repair as running (`busy`) before it publishes "Finishing analysis…", so Follow mode, which re-checks on the session's `status` event, says `no-analysis` for the whole repair instead of `no-reference` ("… Reopen the song to prepare it.").
- Announcements say what ran. "Analysis finished: chords and jump points are ready." only when `stageB` is done and stage B ran in that job; "Follow mode is ready for your <part> part." when `an/follower-ref` ran without stage B, the part did not change meanwhile, and Follow mode does not refuse the part with `part-missing`. Either is said only when the reloaded analysis is in place.

**Nav sees the player's part.** The improviser and the intensity follower read the reference rates with `navRates(session.analysis.intensity, session.instrumentStem)`: `intensity.parts[stem]`, or null when the rates are missing or the part is absent (`partMissing`). With null rates the intensity follower's no-reference path applies (dense 0.5, R2 off, R1 by label). With another part's rates a singer's R2 would wait for guitar activity.

**Changing the instrument (D32).** `settings.subscribe('instrument')` normalizes the value and does nothing with no song open.
- When the song is loaded and the new stem equals the current one (SCNet guitar ↔ keys, both "Other"), only `session.instrument` and `store.song.instrument` change. Otherwise (another stem, or the song still loading, which read the old setting) the session clears the overview and reopens the song: playback stops, the Pcm is reused, the overview is recomputed without the new part, and a late overview of an older generation is discarded. The session remembers which song its Pcm holds, so a second change that supersedes a loading reopen does not read the stems again.
- Every change with a song open is announced once: "Your part is now <Label>." There is no confirmation dialog, and a take that is recording when the song reopens ends there (§14.4 item 7). Follow mode switches off with "Follow mode switched off because your instrument changed.", so a Follow take ends, while a fixed-rate take carries on with its part.
- When a newer `open()` of another song, or a `close()`, is already queued, the change is only announced; a queued open reads the setting when it runs. If that newer open fails before it leaves the open song (the song is gone, not ready to play, or of an unknown model), the open song takes the new part once the failure settles, without a second announcement.
- A reopen that fails at its own checks, before it leaves the song, is not retried. The player sees one alert, "Could not reopen the song: <reason>", no `loading` event fires and the status line stays. The song keeps playing on its previous part: `session.instrument`, `session.instrumentStem` and `store.song.instrument` keep it, and the overview the change dropped is computed again for that part. The next `open()` reads the setting again. When a newer open of another song failed first, its own alert comes before this one, and nothing more follows.
- A song left half-loaded when the latest open fails (its reopen superseded while it loaded, or its first open still loading its stems) is closed: the play view empties, the status clears, the engine lets go of the song and its stems, and there is one alert. An `engine.unload` that fails meanwhile is logged, so the alert keeps the open's own error.
- A reopen while the song's repair runs (or while a repair or regrid job of the song is active) marks the song; when the session's repair run ends it runs the repair check once more, only if the player's stem changed since that repair started. A failed repair is not retried. A switch while a **regrid** job of the song runs is not re-checked: the new stem gets its reference at the next open (§14.4 item 10).
- `regrid()` and the repair's reload judge themselves stale by `#epoch`, which moves only when the session leaves the song (an open past its checks, `#unpublish`), never by `#gen`, which every request moves. So a request that fails at its checks during the reload does not undo it, and the engine and the session always hold the same grid. A grid change is announced only when the new grid loaded, never for a song the session left meanwhile or whose data is gone.

**The saved mix remembers its part (D32).** `setStem` persists `{mix, mixPart}` with the player's stem. On open the mix is `songMix(stems, instrument, user.mix, user.mixPart)`. When the saved part differs from the current one, the rows of both parts take their defaults (the new part muted at −12 dB, the old one at 0 dB) and every other saved row is kept.

**What muting "your part" also mutes.** The instrument row carries a short note, worded per separation model and part: `partNote(modelId, stem, instrument = 'guitar', {present = true, share = null} = {})`. The view renders `songPartNote(store.song, settings.instrument, session.analysis.intensity)` (exported, pure), which words it for `store.song.instrument` (falling back to the setting, then guitar) and passes `{present: false, share}` only when `partMissing(intensity, stem)`. The note says, for each stem, what else the model puts into it (on SCNet, "Other" is your guitar or keys together with everything except drums, bass and vocals), or, for a part that is nearly absent, that it is probably in another stem.
- The "your part" mark is a `wa-badge#mix-part-mark` with a `wa-tooltip` holding the note; the badge takes `tabIndex 0` when it has a note, because a tooltip opens on its anchor's focus. The note reaches the mute box as `aria-description` on the `wa-checkbox`'s inner input (`setInnerAria`, which also removes the component's fixed, empty `aria-describedby="hint"`: Chrome lets that empty reference win over `aria-description`); while the guide is forced the description is the hint and the note joined by a space.
- The row header is named by `aria-label="<Stem> your part"`, because a `wa-tooltip` adds its own id to its anchor's `aria-labelledby`, which would put the note into the header's name.

**Testing the session in Node.** `PlaybackEngine.create` needs Web Audio, so `instruments-play.test.mjs` and `audio-life.test.mjs` import a second instance of `session.js` whose engine import `module.registerHooks` redirects to a stand-in. Every wait in the first is bounded, so a regression fails instead of hanging.

### 2.11 Follow mode

| File | Exports |
|---|---|
| `js/audio/input.js` | [IN §8.1] `openInstrumentInput(deviceId) → {stream, track, settings, release()}` (AEC/NS/AGC/voiceIsolation off, `channelCount: {ideal: 2}`, `latency: {ideal: 0}`), under `holdMic()` until `release()`, which is called after the tracks have stopped; `makeInputChain(ctx, stream, pick: 0|1|'sum') → {src, split, mono}`; `probeChannels(ctx, split) → [boolean, boolean]`, which of the two channels had a sample other than 0 within 1 s; `pickInput(inputs)`, the best named input of Android; `listInputs() → MediaDeviceInfo[]`. Never connects the input to `destination`. |
| `js/audio/input-service.js` | `install(ctx)` → `ctx.services.input = {allow() /* getUserMedia once, from a click */, list() → MediaDeviceInfo[], select({deviceId, channel}), reopen(), current, openChain(audioCtx, {channel?}) → {stream, src, split, mono, close()}}`; writes `store.input`. The single owner of the instrument input, shared by Follow and the latency bench; the bench opens its own chain on the loopback channel without changing the Follow selection. Device choices run one after another: a `select()` that cannot open the device rejects and leaves the previous input selected, and an input that dropped out is reopened when it is chosen, on the `devicechange` that lists it again, or by `reopen()`, which opens the selected input and never another one: while it is not connected nothing is opened. Where the browser does not tell the number of channels (Safari), the first chain listens for it; a silent second channel ends on input 1. §15.9 has what differs on phones. Also exports `inputOptions(state, devices)`, the options of both device selects, and `inputErrorText(err)`, the failure text of both cards. Test hook (webdriver on localhost only): `setTestSource(node)` replaces the chain's `mono` output. |
| `worklets/capture-processor.js` | `registerProcessor('session-capture', …)`: 2 inputs (0 = instrument mono, 1 = backing tap mono), 1 output (silent, kept connected through a zero-gain node). On `{type: PORT.CAPTURE_START, ring}` it writes every render quantum into the SlotRing stamped with `currentFrame` (§3.5); `{type: PORT.CAPTURE_STOP}` stops. An input with no active source arrives as an empty array (`inputs[i].length === 0`, for example an `AudioBufferSourceNode` that has ended): that channel is written as zeros. Uses the quantum length it is given, never a hard-coded 128 [IN §8.2]. Imports only `sab-layouts.js` (§0.2). No DSP on the audio thread [GF §1]. |
| `js/follow/capture.js` | `createCapture(ctx, {instrument: AudioNode, backingTap: AudioNode}) → {node, ring: SlotRingSabs, start(), stop(), dispose()}`. `instrument` may be any mono node: the mic chain in the app, an `AudioBufferSourceNode` in tests. |
| `js/follow/features.js` | [GF §2] with the §8.3 changes: `class FeatureExtractor { constructor({sr}); hop; nfft; NB; D; process(frame: Float32Array) → {F, E, levelDb, flux, onsetRaw}; seedOnsetHistory(values: Float32Array); setScaleFloor(v) }` (`scaleFloor`; `keepRaw` also returns the unscaled per-band onsets `O`; `ONSET_FLOOR_FRAC`, §8.3), `buildBandMap(sr, nfft, 60, 10000)`, `buildChromaMap(sr, nfft, 80, 5000)`; `class Framer { constructor({hop, nfft}); push(samples, frame0, cb(frameIdx, windowStartFrame, frame)) }` (window-start time stamps). Uses `RunningPercentile` (filled entries only) from `js/dsp/stats.js`. `onsetRaw` = ΣO before scaling (the value the p95 history stores). |
| `js/follow/onsets.js` | The one onset picker shared by the reference and the live stream: `class OnsetPicker { constructor({fps: 50, minGapS: 0.05, threshold: 0.5}); push(scaledOnset, gateOpen) → boolean }` (a peak of the **scaled** ΣO above `threshold`, local maximum over ±1 frame, ≥ 50 ms after the previous onset, only on gate-open frames); `onsetRate(picks: Uint8Array, from, to, fps) → number` (onsets per second). |
| `js/follow/gate.js` | [GF §3] `class ActivityGate { constructor({openDb: -20, closeDb: -26, silHoldS: 0.3, confirm: [3, 4], fps}); setBleed(G: Float32Array|null, dRtFrames); setNoiseFloor(db); update(Elive, EbackDelayed|null, {refActive}) → {open, silent, gateDb, lp}; adaptBleed: boolean }`. With `adaptBleed` on (default when not using headphones), `G[b]` is refreshed slowly (time constant 30 s, at most ×1.5 or ÷1.5 per 10 s) from frames where the reference is inactive (`refActive === false`) and the delayed backing is loud (≥ −35 dBFS), so a raised speaker volume cannot open the gate on drums; GF's "while SILENT" condition is circular (bleed holding the gate open prevents SILENT) and is not used. Each change > 1 dB is posted as `fol/diag {kind: 'bleed'}`. `refActivity(levelDb: Float32Array) → {active: Uint8Array, p95Db}` (§8.2); `estimateBleedGain(Elive[], Eback[], dRt) → Float32Array` [GF §3.1]. |
| `js/follow/oltw.js` | [GF §4] `class FineTracker { constructor({ref: Float32Array, nRef, D, fps, windowS: 4, stepMax: 3, maxRunV: 2}); seed(jp, {lambda: 0.05, sigmaFrames, kappa, settleS: 1, R: 2}); transplant(delta); step(L: Float32Array|null) → {cur, lcost, cn}; cur }`. Carries `D`, `Lp`, `runV` per cell; resets only the window range each frame. |
| `js/follow/coarse.js` | [GF §6.2] `buildLowres(Fgated, n, D) → Float32Array` exactly as §8.3 "Low-resolution features"; `class CoarseTier { constructor({refLowres, candidates: number[], fps}); push(Flive, frameIdx); evaluate({state, cur, kappa, beatFrames, suppress}) → {relocateTo: number|null, suggestion} }`. LOST-only acting mode by default; `suppress` (set by the follower, §8.3) turns relocations into logged suggestions. |
| `js/follow/follower.js` | `class Follower` = state machine (IDLE/SEED/TRACK/SETTLE/SILENT/LOST) [GF §4.3, §5]: `constructor({ref: RefFeatures, grid, sr})`; `configure({rtFrames, bleedG, noiseFloorDb, coarse: 'lost-only'|'monitor'|'off', tempoAdapt: false, adaptBleed})`; `start({runId, x0, a0, tStart})`; `timemap(segs: XSegment[])` (the engine's planned and recent `x(t)`, `a(t)`, §8.6); `tempo(kappaHat)`; `edge(e: JumpEdge)` (queued; applied per §8.3 "Edges": transplant for navigation edges, remap for seeks, IDLE for `end`); `push(frame0, live: Float32Array, back: Float32Array) → FollowerUpdate[]`; confidence [GF §5.3]; LOST rules [GF §5.4]; arrangement mapping (§8.4). Every control call takes effect at the next frame boundary and is appended to `controlLog` as `{frame, op, args}`; `applyAt(frame, op, args)` replays one. Deterministic: no clocks, no randomness. |
| `js/follow/reference.js` | `computeReference(instrumentMono: Float32Array, {sr, grid, onProgress, modelId, stem, songId, createdAt, profile = followProfile(stem)}) → RefFeatures` (`F` gated, `active`, `lowres`, `onsetRaw`, `meta`, plus per-bar `instrumentOnsetRate` and `instrumentActiveFrac` from `onsets.js` and `active`) using the same `FeatureExtractor`; `encodeRef(ref) → ArrayBuffer`, `decodeRef(buf) → RefFeatures` (format §4.4). Called from stage B and `an/follower-ref` in the analysis worker. |
| `workers/follower-worker.js` | `serveRpc` with `fol/*` ops (§3.4). Created once per page; the live `FeatureExtractor`s are created at `fol/init` and fed every captured frame from then on, including while IDLE, and are never reset by `fol/start` or a re-seed. Drains the SlotRing every 10 ms, de-interleaves, feeds `Follower`, posts `fol/update` per frame (50 Hz) and `fol/level` at 10 Hz; control messages are queued and applied at the next frame boundary (logged with that frame index); records takes (`fol/record`, gaps written as zeros); runs `fol/replay` offline with the take's control log; `fol/estimate-bleed`. |
| `js/follow/controller.js` | [GF §7.2] with the §8.5 changes: `class TempoController { constructor({knob = 0.6, biasTauS = 25, biasMaxMs = 60}); setKnob(f); setLatency({rtS, engineOffsetS, feelS, biasS}); reset({kappa}); onUpdate(u: FollowerUpdate); onSeekApplied(); command(tickCtx: TickCtx) → {rate, seek: {deltaS: number, quantize: 'beat'|'bar'}|null, diag}; biasS (learned) }`. Pure; bias estimator and spiral guard included. |
| `js/follow/follow-service.js` | `install(ctx)` → `ctx.services.follow`: `enable()`, `disable()`, `status`, `latest() → {update: FollowerUpdate|null, level: FollowLevel|null}`, `onUpdate(fn) → unsubscribe`, `onLevel(fn) → unsubscribe` (in-process callbacks for the improviser and the bench; high-rate data never goes on the bus, §3.6). Input selection lives in `ctx.services.input`. Preconditions and wiring in §8.6. Emits `EV.FOLLOW_STATE`; writes `store.follow`. |
| `js/follow/setup.js` | `createFollowSetup(ctx, {changed, done}) → {state, open(mic), act(action), close()}`: the guided setup of phones and tablets (§8.6), and its texts `SETUP_TEXT` and `SETUP_BUTTON`. Pure at import. |
| `js/ui/follow-view.js` | Binds `#follow`: switch, Allow input, device and channel selects (through `ctx.services.input`), input meter, follow↔lead knob, state/tempo/position/confidence readouts, the alert shown when follow is unavailable (no calibration, Bluetooth output, no reference), and the guided setup `#follow-setup` while `store.follow.setup` is set. |

**Controller and service.**
- `controller.js` exports `CONTROL` (frozen constants), `knobParams(f)`, `lsSlope(xs, ys, n)`, `class KappaMeter` and `class TempoController`. Beyond the table: `command(tc)` reads an optional `tc.meter` (bar length); `setLatency({rtS, engineOffsetS, feelS, bAlgS, biasS?, measured})`; `newRun({kappa})` (every new engine run restarts κ̂ at κ_ref and clears the run histories, keeping `b` and a halved knob); `setMeter`, `onSeekRefused()`, `storedBiasS`, `kappaMeas`, `spiralCount`, `seeks`; constructor options `bias` and `spiralGuard` (simulation baselines); `diag` (`ControlDiag`) carries `mode` ∈ `track`, `settle`, `probation`, `hold`, `relax`, `stale`, `band-leads`, `frozen`, `idle`.
- `follow-service.js` also exports `createFollowService(ctx, deps)`, `FOLLOW_TEXT` and `STATE_TEXT`. The service adds `toggle()` (the open setup counts as on), `openSetup()`, `setupAction(action)`, `closeSetup()`, `refresh()`, `enabled`, `onControl(fn)` (every controller tick: the bench's controller log), `controller` and `lastStart` (the last `fol/start` sent). `status` and `store.follow` carry `warningCodes`, the `FOLLOW_TEXT` codes behind `warning`. `enable()` resolves `false`, announcing the reason, when follow is unavailable, and also while a fixed-rate take records (the take owns the follower worker). `enable({guide: false})` refuses where the guided setup would open; a take asks this way, because only the Play view shows the setup. Test hook `setTestEnabled(on)` (webdriver on localhost only, like `setTestSource`) puts `store.follow` in the following state with no audio, input or calibration, so specs never write that store path; it throws while a real run is active. Listeners registered with `onUpdate`/`onLevel`/`onControl` must not throw (the service catches and warns).
- An `estimate` calibration ("Use the browser's estimate") counts as the §8.6 item 3 opt-in; follow is then available with a persistent `#follow-warning`.
- `follow-view.js`: `#follow` is hidden while no song is open; `#follow-lead` is `settings.followKnob` with `knobText` as the `wa-slider`'s `valueFormatter` (its spoken value; a stored value off the 0.05 grid shows at the nearest step); the warning on `#follow-toggle` is `aria-description` on the switch's inner input (with the component's empty `aria-describedby="hint"` removed, as for the Stems mute box, §2.10); the device select is filled with `setOptions` and stays disabled with no option until permission is granted; readouts refresh in rAF only while the Play view is visible and follow runs; the switch stays enabled while on.

**Relocking (behaviour in §8.3).** `coarse.js` also exports `COARSE` (decision constants) and `CoarseTier` takes `denseStep` (dense candidate starts, default 1); `evaluate()` takes `strict` (an `inst` section) and its suggestions carry `dense`; `LowresBuilder.activity` and `CoarseTier.liveAct` give the gate-open share behind each live low-res frame. `follower.js` has `FOLLOW.dragFrac`, `healthyLo/Hi`, `anchorGateBeats`, `anchorWinS`, `anchorMinS`, `reanchorNearS/FarS`, `xcheckBeats`, `xcheckS`, `xcheckFreshS`, `lostReseedS` and `Follower.expectedX(t)` (the expected song position at capture time t); `fol/diag {kind: 'lost'}` may carry `reason: 'xcheck'` and `expected`. `FollowerUpdate.refSec` in LOST is the expected position.

**Follower profiles per stem (D30).** The few follower settings that differ between parts are a profile, keyed by the **reference's stem** and carried in the reference header (§8.3).
- **`js/follow/profile.js`** (pure): `FOLLOW_DEFAULTS` (`{id: 'default', onsetPow: 1, coarseIncMinActive: 0, gateOpenDb: -20, gateCloseDb: -26, gateHoldS: 0, liveLpFloorDb: -40, deadReckonOnsetMax: null}`); `FOLLOW_PROFILES` (one `Object.freeze({…})` block, so the real-song suite's no-profile mutation can replace it): `bass: {onsetPow: 0.15, coarseIncMinActive: 0.7}`, `drums: {gateHoldS: 0.5, deadReckonOnsetMax: 0.2}`, `vocals: {gateOpenDb: -30, gateCloseDb: -36, liveLpFloorDb: -30}`; `followProfile(stem)` (the resolved profile, id = the stem or `'default'`: guitar, piano and other use the default).
- **`reference.js`**: `refActivity` uses the profile's gate levels and hold; the reference's lp floor stays −40 dB. A named profile appends header keys and, for bass, a trailing array (§4.4); golden SHA-1s in `follow-profiles.test.mjs` pin the bytes of a default-profile reference.
- **`features.js`**: `new FeatureExtractor({sr, energyOnly, onsetPow = 1})`, `setOnsetPow(p)` (0 < p ≤ 1; p = 1 drops the compressed history), `setScaleFloorF(v)`, `seedOnsetHistoryF(values)`. With p ≠ 1, F's onset part is c_b = o_b^p with its own p95 history (`histF`) and floor (`scaleFloorF`); `flux`, `onsetRaw` (the picker's input), the rates and the gate stay uncompressed. With p = 1 nothing extra runs or is allocated.
- **`gate.js`**: `ActivityGate({…, holdS = 0})` closes only after `holdS` below its closing level; `setProfile({openDb, closeDb, lpFloorDb, holdS} = {})` sets parameters without resetting state; the gate keeps its playing level without the floor in `lpRaw`, so a lowered floor (vocals → anything else) takes effect at once (`lpRaw` null in a snapshot means "equal to lp"). `refActivity(levelDb, {fps, openDb, closeDb, holdS})`.
- **`coarse.js`**: `CoarseTier({…, refActive, incMinActive})`, the "incumbent hole" guard: a candidate counts as equivalent (no relocation) while less than `incMinActive` of the incumbent's reference passage is active.
- **`oltw.js`**: `FineTracker({…, deadReckonOnsetMax})` and `step(L, gateOpen = true, adv = 0)`: dead reckoning (§8.3).
- **`follower.js`**: `LiveFrontEnd.applyProfile(p)` (setters only: `setOnsetPow`, `gate.setProfile` with `liveLpFloorDb`, `profileId`; no rebuild, the gate energies stay at 2048 points, D stays 89). The `Follower` constructor applies `ref.meta.profile`, so a guitar reference loaded after a bass one resets the persistent front end; `follower.profile` is that profile. `snapshot()` stores `profileId` (`'default'` included) and `restoreSnapshot` throws `RangeError` on a different profile.
- **`follower-worker.js`**: `fol/load` returns `{nRef, D, profile}` (§3.4).

### 2.12 Footswitch input

All code follows [IN §2–§7]; the snippets there are the starting point.

| File | Exports |
|---|---|
| `js/input/footswitch-manager.js` | `class FootswitchManager extends EventTarget` as [IN §7], with these changes: (1) the constructor takes `{storage = globalThis.localStorage}` so Node tests can inject a Map-backed storage; (2) in `#transition`, a `vamp` binding with a `hold` cue and **no** `tap` cue fires `hold-start` on the settled press and `hold-end` on release (no 450 ms wait; there is no tap/hold ambiguity to resolve); any other hold-only cue fires when `holdMs` is reached, and a shorter press fires nothing, so "Long press" means a long press; a keyboard pedal that types its key in one go (released within `QUICK_PRESS_MS` = 40 ms) cannot hold, so its hold-only `vamp` is a `tap` with the time of the press, and its `hold-start` waits those 40 ms; `KeyV` is for fingers and stays a hold however short; (3) latch detection during learn ("no release within 1.5 s → `trigger: true`") applies only to MIDI CC/PC, HID and USB sources, never to keyboard or screen. `bind(bindings)` replaces what those controls had; `bindingOf(ev)` finds the binding of a press. Events `raw` and `cue`. |
| `js/input/ble-midi.js` | `midiMessageLength`, `createBleMidiState`, `parseBleMidiPacket` [IN §3]. |
| `js/input/raw-byte-decoder.js` | `isProtectedHidUsage`, `rawControlId`, `class RawByteDecoder` [IN §4]. |
| `js/input/default-bindings.js` | `DEFAULT_BINDINGS: Binding[]` for the keyboard: `PageUp` → again, `PageDown` → next, `End` → out, `KeyV` → vamp (hold), `KeyT` → tap-tempo; plus the `screen` bindings (`cue:<name>` → its cue). `defaultBindings({touch})` adds the arrows when a finger is the main pointer: right and down → next, left and up → again. Applied only when no saved bindings exist; an empty saved list stays empty. `PAGE_TURNER_BINDINGS`: the arrows, `PageUp` and `PageDown`. `setupLine()`: the live line of "Set up a pedal". |
| `js/input/sources/keyboard.js` | `attachKeyboard(manager)` [IN §6], listening in the **capture** phase on `window` so bound keys are claimed before `shortcuts.js` sees them. While learning it never captures `Escape` (it cancels the learn) or `Tab` (no keyboard trap), and ignores `Enter`/`Space` when the event target is inside the mapping table or its learn controls; every other key is learned. Outside learn, only bound keys are claimed and `preventDefault()`ed, and a bound key is left to the focused control when that control uses it natively (`Space`/`Enter` on a button, checkbox or summary; `Home`, `End`, `PageUp`, `PageDown` and arrows on a range, select or text field). After a finger or a pen only a text field and an open popup keep the key, and a control that gets it without having the focus, as a slider does from assistive technology (`ownsKeys(e, {lastInput})` in `js/ui/key-target.js`): the source notes on `pointerdown` and Tab what gave the focus, and a key that it claims from a touched control is also stopped, because the kit's sliders, selects and tabs do not look at `defaultPrevented`. A volume key is refused during a learn, as no page can keep it from the system. |
| `js/input/sources/screen.js` | `attachScreenButtons(manager, root)` on `CUE_BUTTON` = `'wa-button[data-cue]'` (a click on the inner button reaches the listener retargeted to the host, with `detail === 0` for Enter or Space) [IN §6]: the mouse gives the press on `pointerdown`; a finger or a pen gives press and release together on `pointerup`, only while it is still inside the button and with the time of its `pointerdown`, and `pointercancel` drops it, because a swipe that scrolls the page may begin on a button; every finger counts, not only the first on the glass, and the manager does not debounce them (`settled`), because two fingers may overlap on one button; keyboard/AT activation uses `click` **only when `event.detail === 0`** (a click or a tap has `detail ≥ 1` and was already handled by the pointer events), so one click or tap is one cue. Every on-screen cue button is a **tap** (Vamp is a toggle with `aria-pressed`, §9.1). |
| `js/input/sources/midi.js`, `ble-midi.js`, `hid.js`, `usb.js` | [IN §2, §3, §4, §5] verbatim designs: `attachMidi(manager, {prompt})`, `connectBleMidi(manager, {showAll})`, `requestHid`/`restoreHid`/`openHid`, `openUsb`/`requestUsb`/`restoreUsb`. |
| `js/input/footswitch-service.js` | `install(ctx)` → `ctx.services.footswitch = {manager, connect(kind), learn(cue, {mode: 'tap'|'hold'}), clear(cue), pagePreset(), devices}`; asks for the main pointer (`isCoarse()`) and gives the manager its defaults; attaches keyboard and screen sources at start, restores MIDI (no prompt), HID and USB grants; re-emits manager `cue` events on the bus as `EV.CUE` (`CueEvent`); writes `store.footswitch`. |
| `js/ui/footswitch-view.js` | Binds the Footswitch view: "Set up a pedal" (only while a finger is the main pointer; its live line names the last press and its cue, or says after 10 s without one what to try, and starts anew when the view shows or the user comes back to the page), connect buttons (each handler calls its request API as its first statement), devices table, mapping table (Change before Pedal action), raw message monitor (`<samp>`), last-BLE "Reconnect" button. A connect button whose API is missing is hidden, and one sentence names what the browser cannot connect; HID is disabled on Android below 17, where its list stays empty (`hidSystemReason()`). A Learn button that a finger or a pen pressed gives up the focus, so that pedals which type Space or Enter can be learned. Connect buttons show `loading` while a request runs and carry their caption as `aria-description`; each device row has one `wa-tag` updated in place, because the table re-renders on every pedal message, and `tr.dataset.status`; each mapping row's `wa-select` is labelled "Pedal action for <Cue>" and its `wa-button-group` "Change <Cue>"; `#hold-ms` commits on `change` and on the form's submit (Enter) and always writes the stored value back, so a refused value (off the 10 ms grid or out of range) does not stay on screen. |

**Footswitch details.**
- **Bus translation** (`toBusCue`): on `ctx.bus` only `vamp` carries `hold-start`/`hold-end`. Any other cue bound to a long press is emitted as a `tap` when the hold starts, and its `hold-end` is dropped. The manager's own `cue` events keep the real phases.
- **Learn adds** a binding; it never removes the cue's other pedals and keys. A control holds one cue per slot (tap, hold); learning onto an occupied slot replaces that slot; Clear removes every pedal and key of the cue. Learning is inline in the mapping table ("Press a pedal or key… Esc cancels"); hiding the Footswitch view cancels a learn.
- **Screen bindings are fixed**: `cue:<cue>` for all 8 cues are always present, are restored exactly on load, survive Clear, and the screen source is **not learnable** (its presses never resolve a learn). Key auto-repeat on a focused cue button is ignored (a repeated Enter keydown is prevented and its click dropped), as [IN §6] asks.
- **Keyboard source rules**: bound cue keys are claimed only while the Session Musician tab is selected and a song is open or the Footswitch view shows (§11.4). Lone modifiers are never learned; Escape cancels a learn wherever focus is (not `preventDefault()`ed); auto-repeats of claimed keys are dropped; a claimed keydown's keyup is claimed too; while a dialog is open every key passes through untouched, except Escape during a learn; while the Footswitch view is shown, unbound keys feed the raw monitor only.
- The manager also emits **`change`** (dispatched directly, not through `emit()`) when bindings or `holdMs` change, beside `raw` and `cue`. `ctx.services.footswitch` also has `events`, `restored`, `learnState`, `lastBle`, `bleConnected`, `midiAccess`, `start()`, `stop()`, `availability()`, `disconnect(key)`, `modeFor(cue)`, `setMode(cue, mode)`, `cancelLearn()`, `pagePreset()`, `setHoldMs(ms)`, `label(cue)`; `connect(kind, {request, showAll})` never throws.
- BLE-MIDI: a new connection to the same `BluetoothDevice` object (Reconnect «name») retires the previous one, and a connection that gave up after its backoff drops its `gattserverdisconnected` listener, so a user's Disconnect is never undone by an older connection.

### 2.13 Navigation and improvisation

| File | Exports |
|---|---|
| `js/nav/bar-graph.js` | `class BarGraph { constructor(analysis, grid); quality(cutBar, landBar) → number /* q; Infinity if forbidden; 1 if unknown */; againTarget(bar), nextTarget(bar, quantize), previousTarget(bar), vampRange(bar, n), outTarget(bar) → {cutBar, landBar, q}|null }` and `xfadeFor(q) → {xfadeS, stemPolicy}` (§9.2). Uses `analysis.jump` when present; otherwise every bar-line edge gets q = 1. |
| `js/nav/cue-router.js` | `class CueRouter extends EventTarget { constructor({session, graph, settings}); handle(e: CueEvent); cancelAll() }`; handles only `again`, `next`, `previous`, `vamp` and `out` and ignores the transport cues (the session owns them, §9.1); applies the late-cue policy (§9.1); `install(ctx)` listens to `EV.CUE`, rebuilds the graph on `EV.SONG_OPENED`, exposes `ctx.services.cues = {router, graph}`, writes `store.cues`, announces queued jumps ("Next: Chorus 2 at bar 33") and superseded or refused ones. |
| `js/ui/cues-view.js` | Binds `#cues`: big cue buttons (the `screen` source owns their events), `#cue-status` (shows "lands at bar N" as soon as a cue is queued), Vamp `aria-pressed` (toggle). |
| `js/nav/improviser.js` | `class Improviser { constructor({session, graph, settings}); onBar(barCtx) → EdgeRequest|null; onLevel(level: FollowLevel); onUpdate(u: FollowerUpdate) }` (§9.4 rules); `install(ctx)` → `ctx.services.improviser` (subscribes through `ctx.services.follow?.onLevel/onUpdate`); `mount(ctx)` binds and un-hides `#improvise`, `#intensity-follow` and `#band-intensity`. |
| `js/nav/intensity-follow.js` | `class IntensityFollower { constructor({analysis, stems, instrumentStem}); onLevel({levelDb, lp, onsetRate, gateOpen}); targetsForBar(bar) → {intensity, gainsDb} }` (§9.5; the reference rate comes from `navRates`). Pure; imported and driven by `improviser.js`. |

**Navigation details.**
- **`BarGraph(analysis, grid?)`.** `againTarget(bar)` and `vampRange(bar, n)` take the bar being played; `nextTarget(line, quantize)` and `outTarget(line, quantize)` take the first bar line after the press (or the reachable one); `previousTarget(cutBar)` takes the cut bar line. They return `{cutBar, landBar, q, from, to}` (section indices), `{already: true, …}` (the line is already the section end or the outro start), `{end: true}` (`out` inside the outro) or `null` (`next` in the last section). With a jump graph, a seam the graph does not list gets `Q_UNLISTED` = 1.5 (the explicit tier); q = 1 only when the analysis has no graph (§9.2). Extras: `outroTarget()`, `sectionOfBar(bar)`, `section(i)`, `phraseLineAtOrAfter(line)`, getters `analysis`, `grid`, `hasJump`, `hasSections`, `nBars`, `sections`; constants `XFADE_S` `{seamless: 0.03, good: 0.06, explicit: 0.12}`, `Q_UNLISTED`, `PHRASE_BARS`, `MIN_JUMP_BARS`. Without sections the labels read "the start", "the last 2 bars" and "bar N", and Next says "Nothing to skip to: the song has no sections".
- **`CueRouter({session, graph, settings, announce, bus, timers})`** also has `attachEngine(engine)`, `songChanged()`, `setGraph(g)`, `snapshot()`, `idle()`, getters `graph`, `vamping`, `status`, and emits `change` (detail = `store.cues`). Pure helper `planNav(cue, o)`; `AGAIN_MAX` is 4, `NOTE_MS` 5000, `REQUEST_RETRIES` 2, `END_FADE_BEATS` 2. `handle(e)` resolves `{ok, reason, edge, plan}`. `ctx.services.cues = {router, get graph()}` (null without a song). The router listens to the engine's own events as well as the bus (the session re-emits edge events only while loaded) and rebuilds the graph lazily when `session.grid` or `session.analysis` changes. The press position is `engine.xAtT(engine.contextTimeAt(time))`; presses older than 2 s (`PRESS_MAX_AGE_S`) or in the future fall back to `audibleState().x`.
- **`cues-view.js`** shows the Cues card only while a song is open; `#cue-status` gets `aria-live="off"` (the router announces through `#announcer`, so the `<output>` would repeat it); non-pending notes leave it after 5 s. While nothing cue-related is shown and `store.improv.enabled` is true, it shows `store.improv.lastDecision`, and else on a coarse pointer the place, "Verse 2, bar 5 of 8" (`placeText()`), or only the part of a song whose bars are not known. On a coarse pointer a stop by the system comes before all of these (`AUDIO_TEXT` of `session.js`).
- **`Improviser({settings, graph, stems, instrumentStem, cancel, createIntensity})`**: no `session` (`install(ctx)` reads `ctx.services.session` and passes the graph and stems, which keeps the class pure). Also `onEdge`, `onTransport`, `onCue`, `onRequestResult`, `intensityTargets(barCtx)`, `setGraph(graph, {stems, instrumentStem})`, `cancelPending(reason)`, `clearDecision()`, `onDecision(fn)`; getters `graph`, `intensityFollower`, `intensity`, `level`, `log`, `lastDecision`, `waiting`, `enabled`, `pending`; exports `IMPROV`, `r1Landings(section)`, `sectionStats(graph)`, `DECISION_SHOW_MS`. `ctx.services.improviser = {improviser, log, intensity, level, onDecision}`; decisions are logged as `{t, bar, rule, action, text, ok, reason?, cutBar?, landBar?, q?, edgeId?, level?, intensity}`.
- **R1 per stem (D34).** `R1_POLICY = {drums: 'off', vocals: 'inst'}` (every other stem `'inst+rate'`); `sectionStats(graph, {r1 = 'inst+rate', rates = null} = {})`: `'off'` → no section qualifies, `'inst'` → only sections labelled `inst`, `'inst+rate'` → also by rate (§9.4); `activeFrac` (R2) is the same for every policy. `setGraph` picks the policy and the rates from `instrumentStem`. The rates are `navRates` of the player's stem (§2.10), null when the part's rates are missing or the part is absent (R1 by label only, R2 off).
- **`IntensityFollower`**: `onLevel(sample)` takes a FollowLevel plus `x` or `bar` (optionally `barS`, `rate`); `lp` is accepted and unused. `targetsForBar(bar, {tBar}) → {intensity, level, gainsDb, changed, target}`: `bar` does not enter the decision (I already reflects where the player is) and the repeat guard uses `tBar`, because a bar line recurs in a vamp or an extension. Extras `reset()`, `resetLevel()`, `gainsFor(level)`, `diag` (`{loud, dense, raw, I, level, target, liveScale, liveMed (= liveScale), refShape, refMed, levelRef, …}`); free functions `smoothstep`, `classifyLevel(I, current)`, `stepToward(cur, target)`, `gainsFor(level, stems, instrumentStem, table?)`, which never touches the instrument stem; constants `INTENSITY`, `LEVEL_GAINS_DB`, `FLOOR_DB`, `LEVELS`.

### 2.14 Test bench

| File | Exports |
|---|---|
| `worklets/recorder-processor.js` | [IN §9] `session-recorder`: records `[from, to)` context frames of its input and posts the buffer (transfer). |
| `js/audio/latency-math.js` | [IN §9] `fft`, `makeSweep`, `findDelay`, `median`, `analyzeRun`, `summarizeRuns`. Pure. |
| `js/audio/calibrate.js` | [IN §9] `measureRoundTrip(ctx, monoInput, {runs: 5, via: 'buffer'|'stretch'}) → result`; `calibrationKey({inputLabel, sinkId, renderSize, route})`; `saveCalibration(cal, {replaces})`, `loadCalibration(key) → Calibration|null`, `findCalibration(…) → Calibration|null` for an output without a name (§10.1), `markRestarted()`, `wake(ctx)` (`ensureRunning()`, or an error that another app has the audio), `updateCalibration(key, partial)` (`localStorage[LS.latency]`; the controller's learned `biasMs` is saved through `updateCalibration`). |
| `js/bench/calibration-flow.js` | `install(ctx)` → `ctx.services.calibration = {measure({method, channel}), estimateBleed({seconds: 5, signal, instrument}), measureRoom({seconds: 2}), current, useEstimate(), saveBias(ms, instrument), cancel()}` (`cancel()`, used when the tab is left, aborts the running job through the per-job `AbortController` that `claim()` creates, combined with a caller's own signal by `AbortSignal.any`; the job rejects with an `AbortError` and stores nothing, the card shows "Calibration cancelled.", and `cancel()` returns whether a job was running); binds `#latency-input`, `#latency-channel` and `#latency-allow-input` (through `ctx.services.input`), `#measure-latency`, readouts, `#latency-offset` (feel offset ↔ `settings.feelOffsetMs`), `settings.headphones` is the single source the mixer and follow mode read (`#headphones`, on Play's Follow mode card); writes `store.calibration`. The bleed estimate plays the backing for 5 s with a prompt per instrument (`bleedPrompt`) and calls `fol/estimate-bleed`. |
| `js/bench/takes.js` | OPFS take store and recording flow (§10.2): `install(ctx)` → `ctx.services.takes = {record({songId, mode: 'fixed'|'follow', rate0}), stop(), cancel(), list(), load(takeId), delete(takeId), exportJson(takeId)}`. `cancel()`: a take that is recording is discarded (no score, no files, no Results row), "Take cancelled." is announced and it resolves true; a take that is still starting is aborted at its next step, before `fol/record` and playback (its `record()` rejects with `TakeError` `'cancelled'` after tearing down what it opened, and a `fol/record` being answered is ended in the worker too), and it resolves true once that teardown is done; a take that is stopping, or none, resolves false. Leaving the tab cancels the take first, before pausing. |
| `js/bench/metrics.js` | Pure [GF §9.3]: `alignmentSeries(updates, gt, {activeOnly, excludeLastS, equivalent})`, whose `errs` are the alignment errors (with `equivalent`, an error is measured to the nearest musically equivalent position, GF §10.1); `summarize(errs, beatLen) → {median, mean, p95, bias, pct50, pct100, pctBeat, ladder, aae, mae, lostRate}`; `timeToRecover(errs, times, events, beatLen)`; `tempoError(kappaHat, kappaGt)`; `asynchrony(onsets, engineLog, rtS)`; `controllerHealth(log)`. |
| `js/bench/ground-truth.js` | `fixedRateGt(engineLog, rtS) → (tCap) => a`; `silverGt(micF, refF, {band}) → (tCap) => a` (offline banded DTW with backtracking on the same features); `syntheticGt(schedule, {equivalence}) → (tOut) => x` (equivalence classes of song positions from the truth form: bars of repeated sections map to each other); `liveOnsets(mono, sr) → number[]` (onset times for closed-loop asynchrony, using `features.js` + `onsets.js`). |
| `js/bench/replay.js` | `replayTake(takeId, {options}) → {updates, metrics}` via `fol/replay` (feeds the take's `control.json`). |
| `js/bench/warp-render.js` | Tier B [GF §10.2] per §10.4: `renderWarped({stem, others, curve: 'drift'|'step'|'jump', jumpMode: 'cued'|'uncued', rtFrames, sr: 44100}) → {live, bleed, gt, edges}` with an `OfflineAudioContext`, the patched Signalsmith, a tanh `WaveShaperNode`, tilt `BiquadFilterNode`s and noise. |
| `js/ui/bench-view.js` | Binds `#bench`: record-take card, results table and error plot, replay buttons, and the "Self-tests" card that runs `sep/benchmark` (one fresh separation worker per row, §3.3; refused with a reason while an import is running, and on phones and tablets, whose memory holds neither the models of a computer nor the stems twice) and `sep/selftest` and shows rows. The calibration card is bound by `calibration-flow.js`. A running self-test shows a `wa-spinner` in its button (not `loading`, so a second click still arrives and adds a "Refused" row), status cells are `wa-tag`s (Passed success, Failed danger, Refused warning, Measured brand) beside `tr.dataset.status`, result rows are a `wa-button-group` labelled "Take <id>", and `#take-progress` counts 0 to 100. `#rung-times` lists the seconds per segment of the last import with each model and backend: at `EV.IMPORT_DONE` the view writes the event `separated {modelId, backend, segments, s}` to the device's log (§15.12), and `rungTimes(log)` reads it. |

**Bench details.**
- `estimateBleed()` refuses when `settings.headphones` is on, without a calibration, with follow mode on, or with no song open. When it starts playback itself it pauses afterwards, about 5.5 s further on.
- **`takes.js`**: `ctx.services.takes = {record({songId, mode, rate0, x0?, fromBar?, play?, countIn?}), stop() → {takeId, meta, score, files}, list() (newest first), load(takeId), delete(takeId), exportJson(takeId) → {name, text}, score(takeId) → {score, plot}, status, live() (60 Hz readout), onChange(fn)}`; failures are `TakeError`s with a `code` (`no-reference`, `part-missing`, `no-input`, `no-calibration`, `follow-on`, `busy`, …). Also `createTakesService(ctx, deps)`, `readTake`, `scoreParts`, `encodeJson`/`decodeJson` (keep ±∞ and NaN), `packControl`/`unpackControl`, `takeDir`, `TAKE_FILES`, `TAKE_TEXT`, `takeText(code, instrument)`. A fixed take refuses to start while follow mode is on; a follow take switches follow on when it is off; follow refuses to start while a fixed take records.
- **`metrics.js`** units follow §0.2: `summarize` returns seconds (`median`, `mean`, `p95`, `max`, `bias`, `aae`, `mae`), percentages for `pct…`, `ladder` and `beatTol`, and a fraction for `lostRate`. `alignmentSeries(updates, gt, opts)` compares `gt.field` (`arrSec` for engine truth, `refSec` for song-position truth) and takes an optional `beatLen` function. Also `offBeatSpans`, `kappaFromGt`, `falseRelocationsPerHour`, `scoreTake`; constants `LADDER_MS`, `BEAT_TOLERANCES`, `LOST_S` (2 s), `HOLD_S` (2 s), `SETTLE_TOL` (2%). `asynchrony(onsets, engineLog, rtS, {gt})` needs the player's true position (the silver truth in follow takes). The landing error is read at the first downbeat after the landing bar line.
- **`ground-truth.js`**: `engineTimeline`, `mergeXSegments`, `fixedRateGt(engineLog, rtS)` (prefers the XSegments the engine published; falls back to replaying segments through a TimeMap), `syntheticGt(schedule, {equivalence, delayS})`, `formEquivalence(sections, {bars, periods})`, `liveFeatures`, `liveOnsets`, and `silverGt(micF, refF, {D, band = 50, decim = 5, firstIdx, hop, sr}) → song x`, a two-stage banded subsequence DTW (valid for takes without jumps; not checked against a human take).
- **`replay.js`**: `replayTake(takeId, {options, client, signal}) → {updates, metrics, identical, compared, firstDiff, relocations, ms}` and `compareUpdates(a, b)`; `control.json` is unpacked before `fol/replay`. It reads `followerRef(SAMPLE_RATE, meta.refModelId, meta.refStem)`.
- **`warp-render.js`**: `TIER_B`, `TIER_B_VARIANTS`, `TIER_B_REFERENCE`; pure `curveRate`, `warpSchedule`, `streamFollower`, `estimateBleed`, `scoreVariant`, `mutedMic(bleed, noise, {rtFrames, bleedDb, frames})` and `tierBBleed(r, {bleedFrom = 'start'})`; browser `renderWarped` (which also returns `noise`), `measureStretchOffset` and `tierB({ref, grid, stem, others, durationS, beatOf, beatLen, equivalence, jump, bleedFrom = 'start'}, steps?)` (§10.4).
- **`bench-view.js`** exports `mount`, `runSelftest(ctx, name, opts)` and `songCell(t)`. The benchmark creates one fresh separation worker per thread count (each row still times a freshly created session); self-tests run through `importer.exclusive` and are refused on the light tiers (§15.1) and while an import is queued or running or another self-test runs. The error plot sets its own height (180 px) and resolves colours with `tokenColor`. In the app, "Follower tier B" uses the open song's reference and separated player's stem with `bleedFrom: 'muted'`, a near-identity case that the row says.

**The bench per instrument (D33, D35).**
- **`calibrate.js`** (pure): `partCalibration(cal, instrument, channel = null) → {bleedG, noiseFloorDb, biasMs}` (`cal.parts[instrument]`, `{null, null, 0}` without a slot; bleed and noise floor null when the slot's `channel` is set and differs from `channel`); `partPatch(cal, instrument, patch)` (`{parts: {...cal.parts, [instrument]: {bleedG: null, noiseFloorDb: null, channel: null, biasMs: 0, ...old, ...patch}}}`, `RangeError` for anything that is not an instrument); `followConfigureArgs(cal, headphones, {instrument, channel})`, shared by follow-service and takes. `makeCalibration` carries `prev.parts`. §10.1 has the flow.
- **`calibration-flow.js`**: `bleedPrompt(instrument, seconds)`, `statusText(cal, hp, instrument, channel = null)`, `BLEED_SECONDS` (5); test seams `createCalibrationService(ctx, {storage, getWorker, createCapture})` and `mount(ctx, doc = globalThis.document)`.
- **`takes.js`**: a take follows the player's part, the session's `instrumentStem`. The pure export is `partOfSession(session) → {instrument, modelId, stem, refusal}` (`refusal` is `'part-missing'`, `'no-reference'` or null; `prepare()` and the in-app Tier B both use it). `list()` rows carry `instrument`, the id of the take's own instrument from its meta's settings (null when the meta is unreadable); the Results table's song cell reads "Title (Bass)" for a non-guitar take. §10.2 has the take meta.
- **`ground-truth.js`**: `liveFeatures(mono, {sr, frame0, profile = FOLLOW_DEFAULTS})` builds `FeatureExtractor({sr, onsetPow: profile.onsetPow})` and gates with `refActivity(…, {openDb: profile.gateOpenDb, closeDb: profile.gateCloseDb, holdS: profile.gateHoldS})`; `liveOnsets(mono, sr, {frame0, profile})` passes it on. `scoreParts` (the silver truth of a follow take) uses the profile in the take's reference header for both, so a bass or drums take is compared like with like.

## 3. Threading model and protocols

### 3.1 Threads

```
MAIN THREAD (window)
  UI views, store, bus, settings, router
  ImportPipeline: hash + decodeAudioData (OfflineAudioContext) → Pcm in SharedArrayBuffers
  SongSession → PlaybackEngine: Planner + TimeMap (25 ms ticks from tick-worker), clip building,
                StretchBank control, Mixer (Web Audio graph), Click
  FootswitchManager + sources (keyboard, screen, MIDI, BLE, HID, USB) → CueRouter → engine edges
  TempoController called inside each engine tick
  Improviser / IntensityFollower called at bar lines

separation-worker (module Worker, per job)   analysis-worker (module Worker, per job)
  ORT (webgpu EP or wasm EP, 4 threads)      ORT (wasm EP, 4 threads, or 2 while separation runs on WASM)
  model-cache (OPFS sync handles)            Beat This!, DBN, LinkSeg (stage A)
  HTDemucs-6s / SCNet + JS STFT/iSTFT        CQT, ChordMini, key, jump graph, intensity,
  writes stems *.s16                         follower reference features (stage B)
                                             writes analysis.json, beat-logits.f32, follower-*.bin
import-worker (module Worker, per job; page lifetime on iOS before Safari 27.3, §2.2)
  phones and tablets, instead of the two above (§15.3)
  the ops of both, one stage after the other, with one ORT and one heap

io-worker (module Worker, page lifetime)
  io/load-stems: OPFS (read-only handles) → stem Pcm SABs
  io/write: files above 1 MB → OPFS (mix.s16, the inbox)

song-file-worker (module Worker, per file)
  file/write: a song in OPFS → export/<songId>.zip
  file/read: a picked file → export/open (§15.13)

follower-worker (module Worker, page lifetime)
  drains capture SlotRing (SAB) every 10 ms → Framer → FeatureExtractor ×2 → ActivityGate
  → FineTracker (OLTW) → CoarseTier → FollowerUpdate (postMessage, 50 Hz)
  take recording (OPFS sync handles), offline replay

AUDIO RENDERING THREAD (AudioWorkletGlobalScope, one per AudioContext)
  signalsmith-stretch processors ×N stems (vendored, patched)  ← schedule() via node.port
  session-capture processor: [instrument, backing tap] → SlotRing (SAB)
  session-recorder processor (calibration only)
  native nodes: GainNodes, AnalyserNodes, ChannelSplitter, MediaStreamAudioSourceNode, AudioBufferSourceNodes (click)
```

Why this split:

- `decodeAudioData`/`OfflineAudioContext` do not exist in workers, so decoding stays on the main thread (Chrome decodes off-thread internally) [SEP §3 step 0].
- On a desktop, separation and stage A analysis run **in parallel in two workers**, as ANA §7 recommends. Each worker has its own ORT instance; separation keeps the GPU, analysis uses the WASM EP [ANA §0]. A phone or tablet runs them one after the other in `import-worker` (§15.5).
- Separation is GPU-bound with bursts of 200–330 ms that make UI animation stutter [SEP §6.5]. Importing while playing is allowed, but by default (`settings.pauseSeparationWhilePlaying`; on phones and tablets always, §15.5) the separator **pauses between segments while the transport is in `count-in` or `playing`** (`sep/throttle`, §3.3): on the WASM EP its 4 threads plus the JS iSTFT would compete with six Signalsmith nodes, the capture worklet and the follower, and RT measured Signalsmith's CPU only offline [RT §2.3]. Stage A is short, and a desktop does not throttle it; `an/throttle` is for phones and tablets (§15.4).
- The capture worklet only copies samples; all FFT work happens in the follower worker [GF §1].
- The playback "worklet" is the set of Signalsmith processors plus native nodes. Splicing happens in source time by scheduling each stretcher's `input` position (§7). There is no custom playback processor.
- The engine's scheduling logic stays on the main thread because the Signalsmith node API lives there [RT §2.3]. Its timer runs in `tick-worker.js` so that hidden-tab timer throttling cannot stall it; everything audible is committed at least `L_sched` ahead (§7.4), so main-thread jank shorter than about 100 ms is inaudible.

### 3.2 Worker RPC envelope (`js/util/rpc.js`)

```js
// main → worker
{ kind: 'req', id: 17, op: 'sep/separate', args: {...} }           // + transfer list when given
{ kind: 'cancel', id: 17 }                                           // aborts the handler's AbortSignal
// worker → main
{ kind: 'res', id: 17, ok: true, result: {...} }
{ kind: 'res', id: 17, ok: false, error: { name, message, stack } }
{ kind: 'evt', op: 'sep/progress', reqId: 17, data: {...} }        // reqId is null for unsolicited events
```

- Handlers run one at a time per op family where the underlying resource requires it (the separation worker serializes every `session.run`).
- SharedArrayBuffers are passed in `args` (shared, not transferred). Plain `ArrayBuffer`s listed in `transfer` are moved.
- A handler checks `signal.aborted` between segments/chunks and throws `DOMException('Aborted', 'AbortError')`.

### 3.3 Import worker ops (`js/contracts/messages.js`)

**separation-worker**

| Op | Args | Result | Events |
|---|---|---|---|
| `sep/init` | `{policy: 'auto'|'htdemucs6s'|'scnet4', modelSource: 'hf'|'local', numThreads = ORT_THREADS, backend?: 'wasm'}` (`numThreads` is honoured only on a worker's first init; `backend: 'wasm'` forces WASM for the re-run after a gpu-mismatch) | `{backend: 'webgpu'|'wasm', modelId, adapter: {vendor, architecture, description}|null, parity: {ok, snrDb, cached: true}|null, reason}` (`parity` is the cached verdict, `null` when this device has none yet) | `sep/progress {phase: 'download', loaded, total}` |
| `sep/separate` | `{songId, modelId, frames, pcm: Pcm, paths: {stems: Record<StemName, string[]>, progress}, resume: boolean}` (`pcm` = the quantised mix, §5.1) | `{modelId, backend, segments, seconds, rtf, parity, spotCheckDb}` | `sep/progress {phase: 'download'|'prepare'|'parity'|'separate'|'spot-check'|'finalize'|'paused', loaded?, total?, segment?, segments?, rtf?, etaS?}` |
| `sep/throttle` | `{paused: boolean}` (handled concurrently with `sep/separate`) | `{}` | — |
| `sep/release` | `{}`; waits for a running op, so the caller cancels `sep/separate` first | `{}`: the model sessions are released; the worker, its runtime and its heap stay, and the next op opens its session again | — |
| `sep/selftest` | `{tests: ('istft'|'gpu-vs-cpu'|'full-parity')[], pcm: Pcm}` | `{results: {name, ok, metric, unit, detail}[]}` | `sep/progress` |
| `sep/benchmark` | `{models: ModelId[], backends: ('webgpu'|'wasm')[], segments: 3, pcm?: Pcm}`; the worker's thread count is the one it was initialised with | `{rows: {modelId, backend, threads, msPerSegment, rtf, msSessionCreate}[]}` | `sep/progress` |

One `sep/benchmark` call measures one thread count. A caller that wants rows for 4 and 6 threads runs `terminateWorker('separation')`, `getWorker('separation')`, `sep/init {numThreads}`, `sep/benchmark` once per count.

**io-worker**

| Op | Args | Result | Events |
|---|---|---|---|
| `io/load-stems` | `{paths: Record<StemName, string[]>, frames, targets: Record<StemName, Pcm>}` | `{ms}` | — |

**analysis-worker**

| Op | Args | Result | Events |
|---|---|---|---|
| `an/init` | `{modelSource, numThreads, profile?, maxPages?, beatFrames?, linkseg?, warmup?}` (`numThreads`, `profile` and `maxPages` honoured only on a worker's first init, the two limits on each; `warmup` creates the Beat This! session now) | `{numThreads, requested, honoured, pthreads, wasmReady, ortVersion, modelSource, crossOriginIsolated}` | — |
| `an/stage-a` | `{songId, pcm: Pcm, frames, dir: string[], user}`, or `mixPath` instead of `pcm` | `AnalysisA & {heapBytes}` (written to `analysis.json` with `stageB: 'pending'`) | `an/progress {stage: 'download'|'beats'|'dbn'|'sections', value, max}` |
| `an/stage-b` | `{songId, modelId, stem, stemPaths, frames, dir}` | `AnalysisB & {followerRef: FollowerRef, heapBytes}` (merged into `analysis.json`, `stageB: 'done'`, or `'pending'` with `modelId: 'mix'`) | `an/progress {stage: 'chords'|'download'|'jump'|'intensity'|'follower-ref', value, max}` |
| `an/throttle` | `{paused: boolean}` (handled concurrently with the others) | `{}` | — |
| `an/regrid` | `{songId, dir, modelId, stem, stemPaths, frames, mixPath, user: {meter, tempoScale, downbeatShift}}` | full `Analysis` + `followerRef`: the grid is rebuilt from the cached `beat-logits.f32`, LinkSeg re-runs on the new beats (it reads `mix.s16`), and stage B and the follower reference re-run in full (≈ 15 s for 4 min) | `an/progress` |
| `an/follower-ref` | `{songId, modelId, stem, stemPaths, frames, sr, dir}` | `{followerRef: FollowerRef, stem, instrumentOnsetRate, instrumentActiveFrac}` (also merged into `analysis.json`'s `intensity`). Runs no model and needs no `an/init` | `an/progress` |

**import-worker**: the `sep/*` and the `an/*` ops above. Each family has its own queue.

**Additions for phones and tablets (§15).** `io/write` and the `file/*` ops serve a desktop too. Names and arguments are fixed in `js/contracts/`. An op without a handler fails with `RpcError`, and a new argument that a handler does not know yet has no effect.

| Op | Addition | Meaning |
|---|---|---|
| `sep/init` | `profile: 'desktop'|'light'`, `rung: 'cpu6'|'cpu4'`, `maxPages`; the result gains `rung`, with `reason: 'light'` | the light model and runtime (§5.3); without `profile` the path above. A worker keeps the profile of its first init |
| `sep/fetch` | `{rung, modelSource}` → `{}` | only downloads and checks the model file, with `sep/progress {phase: 'download'}`. Needs no `sep/init` and waits for no other op, so it can run beside `an/stage-a`. Without memory for the file it fails with `LowMemoryError {rung, workerSpent: false}` (§5.3) |
| `sep/separate` | `mixPath` instead of `pcm`, with the light profile | reads `mix.s16` by segment |
| `sep/throttle` | `reason: 'playing'|'hidden'` | why it waits. For every profile the `paused` event comes after the segment at hand is saved, so from then on the caller may cancel the job (and then call `sep/release`) or end the worker |
| `an/init` | `profile`, `maxPages`, `beatFrames`, `linkseg: {whole, window, hop}` | the limits of the tier (§15.4) |
| `an/stage-a` | `mixPath` instead of `pcm` | reads `mix.s16` in blocks |
| `an/stage-b`, `an/regrid` | `modelId: 'mix'`, `stem: null`, `stemPaths: {mix}` | chords and jump points from the full mix (§6.3) |
| `an/throttle` | `{paused}` → `{}` | the running op waits before its next model run, until it is let go or cancelled |
| `io/write` | `{path, buffer}` or `{path, file}` → `{bytes}` | writes a large file through `<name>.tmp`; one write per path at a time; a short count or an `InvalidStateError` from a write fails with a `QuotaExceededError` |
| `file/write` | `{songId}` → `{path, name, bytes}` | song-file-worker: writes `export/<songId>.zip`; `name` is the name to offer it under. Events `file/progress {value, max}` in bytes |
| `file/read` | `{file}` → `{songId, manifest, path, files}` | song-file-worker: checks the file and unpacks it below `path`; `files` are relative to the song's folder, and the caller moves them and writes the manifest last. Events `file/progress`. A file or a song that is not right fails with `name: 'SongFileError'` and a sentence for the user (§15.13) |

`analysis.json` is written by the worker that runs the `an/*` ops, and by the song-file-worker for a song that is opened from a file. The main thread's SongStore is the only writer of `manifest.json` and patches `followerRefs` and `analysis.stageB` from the results of the `an/*` ops.

**Further result fields and failure rules.**
- `sep/init` also returns `threads`, `ortThreads`, `adapterLimits`, `deviceLimits`, `msSessionCreate` and `parityKey`, and its `reason` is one of `'parity-ok'`, `'parity-failed'`, `'webgpu-session-failed'`, `'wasm-6stem-failed'` (then `modelId: 'scnet4'`), `'device-limits'`, `'fallback-adapter'`. `sep/separate` also returns `segmentsRun`, `firstSegment`, `resumed`; its `parity` (when the check ran in that call) adds `repeatDb`, `perRun`, `perRunRaw`, `stemDb`, `repeat`, `nan`, `error`. Benchmark rows add `segments`, `msFirst`, `msSegments`, `msRun`, `msDsp`, `msInput`, `hopS`; `sep/progress` `download` events carry `modelId`. Non-finite numbers in self-test `detail` and `gpu-parity.json` are the strings `"Infinity"`/`"NaN"`.
- **When parity fails inside `sep/separate`, the song continues with the same model on WASM** (the caller's stem paths are for that model) and `backend: 'wasm'` comes back; the cached `ok: false` sends later inits to `AUTO.wasm`. A gpu-mismatch rejects with `name: 'GpuMismatchError'`, `reason: 'gpu-mismatch'`, `snrDb`.
- **When memory runs out on the light profile, `sep/init` or `sep/separate` rejects** with `name: 'LowMemoryError'`, `reason: 'low-memory'`, `rung` and `workerSpent: true`, and so does each later call of the two in that worker, at once (§5.3).
- `an/stage-a` and `an/regrid` end with one more `an/progress {stage: 'sections', value: 1, max: 1, info}` (per-step ms, DBN log-probabilities, `sectionsSource`, `linksegError`, threads). `heapBytes` is the size of ORT's heap, which never shrinks, so it is the peak of all runs in that worker; it is not in `analysis.json`. `an/regrid` without `stemPaths` drops the old stage-B fields and sets `stageB` 'pending'.
- **`stem`** is the job stem (§2.9). The worker validates it against the model's stems (`checkStem`), and `an/follower-ref` checks that `stemPaths` has that stem's file. The `followerRef` of all three ops is `followerRefEntry`'s; `an/follower-ref`'s rates are merged with `mergeFollowerRefResult`, keeping the other stems' `intensity.parts` (§2.8). The manifest's `followerRefs` are merged on the main thread with `mergeFollowerRefs`, keyed by stem.

### 3.4 Follower worker ops

| Op | Args | Result / effect |
|---|---|---|
| `fol/init` | `{ring: SlotRingSabs, sampleRate}` | creates the live feature extractors and starts draining and extracting (no tracking until `fol/start`) |
| `fol/load` | `{refPath: string[], grid: {beats, beatInBar, meter, bars, sections, duration}}` | `{nRef, D, profile}`; `profile` is the follow-profile id of the reference's header (`'bass'`, `'drums'`, `'vocals'`, or `'default'`) |
| `fol/configure` | `{rtFrames, bleedG: number[]|null, noiseFloorDb: number|null, coarse, tempoAdapt, adaptBleed}` | `{}` |
| `fol/start` | `{runId, x0, a0, tStart}` (`tStart` = context time at which song position `x0` is emitted) | seeds at `x0` (SETTLE 1 s); pre-seeds the onset-scale history from the reference (§8.3) |
| `fol/timemap` | `{runId, segs: XSegment[]}` (sent after every `StretchBank.schedule`, from `engine` event `timemap`) | replaces the follower's copy of `x_engine(t)`, `a_engine(t)` from `segs[0].t0` on |
| `fol/tempo` | `{kappaHat}` (10 Hz from the controller) | used for the SETTLE prior and the coarse tier's candidate slope |
| `fol/edge` | `{edge: JumpEdge}` (committed edges only, with `tIn`/`tOut`/`tBar`/`aCut`) | queued; applied per §8.3 "Edges" by `edge.kind` |
| `fol/stop` | `{}` | state IDLE (extraction continues) |
| `fol/record` | `{takeId: string|null, paths}` | starts/stops appending `mic.f32` and `back.f32` (gaps as zeros); result on stop `{firstFrame, frames, gaps: [frame, n][], control: {frame, op, args}[]}` (`takes.js` writes `control.json`) |
| `fol/estimate-bleed` | `{seconds: 5, rtFrames}` | `{bleedG: number[], noiseFloorDb}` from the next `seconds` of capture [GF §3.1] |
| `fol/replay` | `{takeId, paths, control, options}` | `{updates: FollowerUpdate[]}` (offline, full speed, same code; every control message is applied at its logged frame) |

Events: `fol/update` (`FollowerUpdate`, every live frame), `fol/level` (`FollowLevel = {tCap, levelDb, gateDb, lp, onsetRate, gateOpen}` at 10 Hz; `onsetRate` = `onsets.js` picks per second over the last 2 s of gate-open frames), `fol/diag` (`{kind: 'lost'|'relocate'|'suggest'|'gap'|'overflow'|'bleed', ...}`).

The follower built by `fol/load` (and by `fol/init`, a gap restart and `fol/replay`) applies the reference's profile to the live front end (§2.11). `fol/configure` gets the player's instrument's calibration through `followConfigureArgs` (§10.1).

### 3.5 SharedArrayBuffer layouts (`js/contracts/sab-layouts.js`)

**Pcm** (decoded mix and every playback stem), planar, 44.1 kHz. `format: 'f32'` (the default, the decoded mix): `channels[c]` is a `SharedArrayBuffer(frames × 4)` viewed as `Float32Array`. `format: 's16'` (the stems of an open song): `SharedArrayBuffer(frames × 2)` viewed as `Int16Array`, in the scale of the `.s16` files (`PCM_SCALE`, §4.3). Readers: separation worker (mix), analysis worker (mix), Signalsmith processors (stems via `addBuffers`), splicer (stems, main thread). Writers: `decodeFile` (mix), `io/load-stems` (stems). Memory, 4-min stereo: the mix 85 MB, a stem 42 MB, six stems ≈ 254 MB. The decoded mix Pcm is dropped after import. Web Audio never receives a view of a Pcm directly (§0.2).

**SlotRing** (capture worklet → follower worker), single producer, single consumer:

| SAB | View | Layout |
|---|---|---|
| `ctrl` | `Int32Array(4)` | `[0] WRITE_SEQ` (slots written, monotonically increasing), `[1] READ_SEQ`, `[2] DROPPED` (slots dropped because the ring was full), `[3] RUNNING` (0/1) |
| `stamps` | `Float64Array(nSlots)` | context frame (`currentFrame`) of the slot's first sample |
| `counts` | `Int32Array(nSlots)` | frames in the slot (≤ `maxQuantum`) |
| `data` | `Float32Array(nSlots × maxQuantum × nCh)` | slot `s`, frame `k`, channel `c` at `(s × maxQuantum + k) × nCh + c`; channel 0 = instrument, 1 = backing tap |

Defaults: `nSlots = 2048`, `maxQuantum = 128`, `nCh = 2` (≈ 5.9 s of audio at 44.1 kHz, 2 MB). Render quanta larger than 128 are not supported (the context is created with `default` or `64`).

Writer: `w = load(WRITE_SEQ); r = load(READ_SEQ); if (w − r ≥ nSlots) { add(DROPPED, 1); return false }`, fill slot `w % nSlots`, then `store(WRITE_SEQ, w + 1)` (the Atomics store publishes the slot). Reader: `r = load(READ_SEQ); w = load(WRITE_SEQ)`, process slots `r … w−1`, then `store(READ_SEQ, w)`. Gaps are detected exactly by comparing each slot's stamp with the expected next frame; the follower feeds a gap to the extractors as zeros (so frame indices stay on the context-frame grid), treats it like silence (§8.3), posts `fol/diag {kind: 'gap'}`, and a recording take writes the same zeros and lists the gap.

No other SharedArrayBuffers exist besides ORT's internal ones. Control and parameters travel by `postMessage`.

### 3.6 Bus events (`js/contracts/events.js`, `ctx.bus`)

| Event | Detail | Emitted by |
|---|---|---|
| `song-opened` / `song-closed` | `{songId}` | session |
| `import-progress` | `{jobId, songId?, stage, value, max, label, kind, status, state, phase}` (`phase` = the `sep/progress` phase, e.g. `paused`) | import pipeline |
| `import-done` / `import-failed` | `{jobId, songId, kind, already, stageB, warning?, separation: {modelId, backend, segments, segmentsRun, firstSegment, resumed, rtf, seconds}` / `{jobId, error, cancelled?}` (**a cancel is `import-failed` with `cancelled: true`**; there is no cancel event) | import pipeline |
| `transport` | `{state, x, t}` | session (from the engine) |
| `section` | `{index, section}` (when the audible section changes) | session |
| `edge-committed` / `edge-passed` / `edge-cancelled` | `{edge}` (`edge.reason` on cancel: `too-late`, `superseded`, `budget`) | session (re-emitted engine events) |
| `sink-changed` | `{sinkId}` | `audio/context.js` |
| `command` | `{command: Command}` | shortcuts, buttons |
| `cue` | `CueEvent` | footswitch service |
| `cue-queued` / `cue-rejected` | `{cue, edgeId, label, atBar, section, landBar}` / `{cue, reason, message}` (reasons `already`, `none`, `no-song`, `no-bars`, `stopped`, `max`, `error`, `superseded` and the engine's refusal reasons) | cue router |
| `follow-state` | `{state, display, conf, enabled}` | follow service |
| `audio-life` | `{state: 'running'|'interrupted'|'blocked', restarted?: true, crackling?: true}` (`AudioLife`, also `store.audioLife`): what the system does to the sound (§15.6) | session |
| `error` | `{message, detail?, fatal: boolean}` | anyone |

High-rate data (follower updates, meters, position) is never sent on the bus. Views pull it in `requestAnimationFrame` from the owning service.

### 3.7 AudioWorklet port messages

| Processor | Message | Payload |
|---|---|---|
| `session-capture` | `capture-start` | `{ring: SlotRingSabs}` |
| `session-capture` | `capture-stop` | `{}` |
| `session-recorder` | (request) | `{from, to}` context frames; reply is the `Float32Array` (transferred) [IN §9]. Also accepted as `processorOptions {from, to}` (an exact offline window from construction) and `{dispose: true}` (the processor returns `false` and can be collected) |
| `signalsmith-stretch` | via the library's methods only | `schedule`, `addBuffers`, `dropBuffers` (patched, §7.9), `latency`, `configure` [RT §2.3] |

## 4. Data model

### 4.1 Song identity

`songId` = lowercase hex SHA-256 of the **file bytes** as picked (`js/storage/hash.js`). Re-importing the same file finds the existing song; a re-encoded copy is a different song. The title defaults to the file name without its extension.

### 4.2 OPFS layout

Everything lives under `navigator.storage.getDirectory()` → `session/v1/`. Bumping the root version is the escape hatch for incompatible changes. `navigator.storage.persist()` is requested on the first import and when a song is opened from a file (Chrome and Edge grant or refuse it without a prompt; the host's Signal Chain and Mixer never call it). The host's Mixer deletes OPFS root entries named `mixer-*` and keeps its model in the root `models/`; nothing of Session Musician may use either.

```
session/v1/
  models/<repo with "/" → "~">@<rev>/<file>          model bytes [SEP §7]
  models/<repo…>@<rev>/<file>.json                   {sha256, bytes, fetchedAt, url}
  selftest/gpu-parity.json                          {[parityKey]: {ok, snrDb, repeatDb, ortVersion, browser, date}}
  songs/<songId>/manifest.json                       SongManifest (single writer: SongStore, main thread)
  songs/<songId>/mix.s16                             decoded mix, planar int16, 44.1 kHz (written at decode)
  songs/<songId>/stems/<modelId>/<stem>.s16          planar int16 stereo, 44.1 kHz
  songs/<songId>/stems/<modelId>/progress.json       {segmentsDone, segments, starts, finalizedUntil, mu, sigma, border, padded}
  songs/<songId>/analysis/a<ANALYSIS_VERSION>/analysis.json
  songs/<songId>/analysis/a<ANALYSIS_VERSION>/beat-logits.f32     interleaved [beatL, downL] × T, for an/regrid
  songs/<songId>/analysis/a<ANALYSIS_VERSION>/follower-44100-f<FEATURE_VERSION>-<modelId>-<stem>.bin
  inbox/<id>  inbox/<id>.json                        a picked file until its song exists, and {id, name, size, type, at, seconds, decoding?, died?} (phones and tablets, §15.5)
  export/<songId>.zip                                a song saved as a file, until its card is closed (§15.13)
  export/open/                                       the files of a song that is being opened, as below songs/<songId>/
                                                     (what an earlier page left in export/ is removed at the start)
  takes/<takeId>/meta.json  mic.f32  back.f32  engine.json  follower.json  control.json  controller.json  cues.json  score.json
```

**One reference file per stem (D27).** `followerRefFile(sr, modelId, stem)` builds the name, for example `follower-44100-f2-htdemucs6s-guitar.bin`. On SCNet, guitar and keys share the `other` file. References are built lazily: an import builds the current instrument's; a song opened with another instrument is repaired with `an/follower-ref` for that stem only (about 0.5 s of compute and 5.7 MB of OPFS per 5-minute song and stem).

### 4.3 Audio file format `.s16`

Raw little-endian `Int16`, **planar**: all frames of channel 0, then all frames of channel 1. No header (frames and channels come from the manifest). Sample value = `int16 × PCM_SCALE` with `PCM_SCALE = 2/32767`, i.e. a fixed 6 dB of headroom so separated stems that overshoot full scale do not clip. Size: 4-min song ≈ 42 MB per stereo file, ≈ 296 MB per song with six stems and the mix. Planar layout lets the separator write each finalized range at a known offset while it streams [SEP §3 step 7]. Playback keeps the stems in memory as these int16 values (§3.5) and multiplies by `PCM_SCALE` where it reads them: in the stretcher (§7.9, hunk 7), when a clip is cut (§7.3) and in the waveform's peaks.

### 4.4 Follower reference file `.bin`

```
u32 magic 0x31524653 ("SFR1")   u32 headerBytes
UTF-8 JSON header, zero-padded to a multiple of 4:
  {version: FEATURE_VERSION, sr, hop, nfft, NB, D, fps: 50, nRef, nLR,
   lowresHop: 15, lowresWin: 30, lowresPhase: 14, causal: true,
   gate: {lp0Db: -20, lpFloorDb: -40, openDb: -20, closeDb: -26, relFloorDb: -35, p95Db},
   fZeroedWhenInactive: true, onsetScaleFloor, profile, modelId, stem, songId, createdAt}
Float32 F[nRef × D]      (row-major, frame-major; zero on inactive frames, §8.2)
Uint8   active[nRef]     (padded to a multiple of 4)
Float32 lowres[nLR × D]
Float32 onsetRaw[nRef]   (per-frame ΣO before scaling, to pre-seed the live onset-scale history)
```

About 4.6 MB for a 4-minute song [GF §1].

- **Header keys**, in this order: `version, sr, hop, nfft, NB, D, fps, nRef, nLR, lowresHop, lowresWin, lowresPhase, causal, gate, fZeroedWhenInactive, onsetScaleFloor, profile` (the resolved `FollowProfile`, §2.11)`, modelId, stem, songId, createdAt`, then the per-bar `instrumentOnsetRate`, `instrumentActiveFrac` when a grid was given. Bass, whose profile compresses F, adds `onsetScaleFloorF` (the onset-scale floor of the compressed sums) and `onsetRawF: true` after `createdAt`. `gate` carries the profile's `openDb` and `closeDb` (vocals −30/−36). `stem` names the reference's own stem.
- **Trailing array.** When the header has `onsetRawF: true`, a `Float32 onsetRawF[nRef]` (the per-frame compressed onset sum, to pre-seed the live compressed history at `fol/start`) follows `onsetRaw`. `encodeRef` throws `RangeError` when the flag is set and the array is missing or has the wrong length; `decodeRef` includes it in its exact-length check and returns `ref.onsetRawF` only then.
- **Version.** `FEATURE_VERSION` is 2. A song whose manifest lists no reference of that version gets one at its next open (§4.7); the old file and its manifest entry are left in place. The file name, the header's `version`, stage B's `followerRef.featureVersion`, `follow-service`'s availability check and the bench's take paths all read the one constant.
- **Bump rule** (repeated in `profile.js`). Any change to the gate, the low-resolution recipe, the feature definition or the default profile changes every guitar reference and needs a bump. A change to a named profile needs one only when the existing references of that stem should be rebuilt, because each header carries the numbers it was built with and the live side reads them from the header.

### 4.5 Manifest schema (`SongManifest`, `schema: 2`)

```js
{
  schema: 2, songId, title, fileName, fileSize, fileType, createdAt, updatedAt,   // ISO strings
  durationS, frames, sampleRate: 44100, source: { sampleRate, channels },
  mix: { file: 'mix.s16' },
  separation: {
    status: 'none'|'running'|'done'|'failed'|'cancelled'|'skipped',   // 'skipped': the song plays as one full mix (§15.13)
    modelId, modelSha256, backend: 'webgpu'|'wasm',
    stems: [{ name, file }],                         // file relative to the song dir
    segmentsDone, segments, seconds, rtf, error?,
  },
  analysis: {
    status: 'none'|'running'|'stage-a'|'done'|'failed', version: ANALYSIS_VERSION, dir: 'analysis/a1',
    stageB: 'pending'|'running'|'done'|'failed', error?,
    again?,                                          // true while "Try again" for the bars runs, or when its page was closed in it (§15.5)
  },
  followerRefs: [{ sr: 44100, featureVersion, modelId, stem, file }],
  user: { meter: 3|4|null, tempoScale: 1|2|0.5, downbeatShift: 0, tempoPct: 100,
          mix: Record<StemName, {mute, solo, volDb}>|null, mixPart: StemName|null, lastX: 0,
          countIn: {enabled, bars} | null },                 // null = use the Settings defaults
}
```

**Analysis JSON** (`analysis.json`, validated by `validateAnalysis`):

```js
{
  schema: 1, version: ANALYSIS_VERSION, songId, durationS,
  inputs: { stemsModelId: ModelId|'mix'|null, models: { beatthis: sha256, linkseg: sha256|null, chordmini: sha256|null } },
  // stage A
  beats: number[], beatInBar: number[], beatConf: number[], meter: 3|4, pickupBeats: number,
  bars: [{ i, start, end, firstBeat, beatCount }],
  tempo: { songBpm, localBpm: number[] },
  gridFlags: { uncertain: boolean, fMeasure: number, nearBound: boolean, user: {meter, tempoScale, downbeatShift} },
  sections: Section[], sectionsSource: 'linkseg'|'foote'|'truth',          // 'truth' only in synthetic fixtures
  info?: { sections: 'linkseg-windows'|'foote', reason?: string },         // absent after one LinkSeg run over the song
  // stage B (null until done; from the mix only chords, key and jump, with stageB 'pending')
  stageB: 'pending'|'done'|'failed'|'skipped',                             // 'skipped' only in synthetic fixtures
  chords: { beatChord: number[], beatChordConf: number[], beatTriad: ({root, q: 'maj'|'min'|'dim'|'aug'|'sus'}|null)[],
            segments: [{start, end, label}] } | null,                       // [ANA §4.1, §4.3]
  key: { tonic: 0..11, mode: 'major'|'minor', conf, alt: {tonic, mode} } | null,
  jump: { version: 1, tau, edges: [{from, to, d, q}], vampQ: {1: number[], 2: number[], 4: number[]},
          againQ: number[], nextQ: number[], outQ: number[] } | null,          // [ANA §5.5]
  intensity: { stems: StemName[], barDb: number[][], drumOnsetsPerBeat: number[],
               parts?: {[stem]: {onsetRate: number[],         // per bar, from the stem's follower reference (§9.5)
                                 activeFrac: number[]}} } | null,   // per bar, share of reference-active frames
}
```

`sections[].label` may be `'unknown'` (Foote fallback). `validateAnalysis` accepts it. With `separation.status: 'skipped'`, `validateManifest` wants `modelId`, `modelSha256` and `backend` null and `stems` empty.

`inputs.stemsModelId` says where the chords come from: a model's stems, or `'mix'`. From the mix `intensity` is null, `stageB` is `'pending'` in the file and in the manifest, and `analysis.status` stays `'stage-a'`, so the stage B of a later separation always runs.

**Per-stem references, part rates and the mix's part.**
- **`followerRefs[]`** entries are keyed by (sr, featureVersion, modelId, stem): one per stem the player has used.
- **`analysis.intensity.parts`** : one value per bar, for every stem whose reference was built (absent when none was). `an/follower-ref` merges one stem and keeps the others; stage B and `an/regrid` keep only the job stem (§2.8). The `.bin` header's own per-bar copy of another stem's rates goes stale after a regrid; nothing reads it.
- **`user.mixPart`**: the player's stem when `user.mix` was saved, null while there is no mix. Like the `user.mix` keys it may name any stem, also one the current model lacks: a re-import that separates the song again with another model keeps `user`, and that patch must still validate. Such a `mixPart` differs from every part of the model, so the mix counts as saved for another part and `songMix` gives the current part's row its default (§2.10).

Arrays are plain JSON arrays (a 4-minute song has about 500 beats; `jump.edges` ≤ 4 per bar).

### 4.6 localStorage keys (`LS`) and settings

| Key | Content |
|---|---|
| `session.settings.v1` | `Settings` (merged over `DEFAULT_SETTINGS`) |
| `session.footswitch.v1` | `{version: 1, holdMs, bindings}` [IN §7] |
| `session.footswitch.lastBle` | last BLE device name |
| `session.latency.v1` | `Record<calibrationKey, Calibration>` |
| `session.dev.modelSource` | `'local'` to use `/_models/` (dev and tests) |
| `session.input.v1` | `{deviceId, label, channel}`: the Follow input selection [IN §8.1] (`LS.input`) |
| `session.open.v1` | `{songId, x, at}`: the open song and its place, for phones and tablets (`LS.open`, §15.6) |
| `session.opening.v1` | `{songId, at}` while a song loads and the page shows; left over when the page died in the load (`LS.opening`) |
| `session.rung.v1` | the remembered answer to the question before the first model download (`LS.rung`, §15.5) |

There is no colour-scheme key: the host's header theme menu stores its own `colorScheme`. No `session.*` key collides with the host's keys. The modules of `shared/` keep `equalization.device`, `equalization.attempts` and `equalization.log` for the whole site (§15).

`DEFAULT_SETTINGS = { modelPolicy: 'auto', instrument: 'guitar', sinkId: '', clickVolume: 0.6, renderSize: 'default', audioBuffer: 'fast', countIn: true, countInBars: 1, followKnob: 0.6, feelOffsetMs: 0, headphones: false, vampBars: 2, nextQuantize: 'bar', defaultXfadeMs: 30, improvise: false, intensityFollow: false, pauseSeparationWhilePlaying: true, letterShortcuts: true, debugOverlay: false }`. `countIn`/`countInBars` are the global defaults; a song's transport controls write a per-song override into `manifest.user.countIn` (§7.6). `audioBuffer: 'steady'` stands for a longer audio buffer (`latencyHint: 'playback'`), on Android only, read when a context is made.

**Instrument values and calibration slots.** `settings.instrument` is one of `'guitar'` (default), `'bass'`, `'keys'`, `'vocals'`, `'drums'`; any other stored value reads as `'guitar'` (§2.4). In `session.latency.v1`, each instrument has a slot in its `Calibration`, `parts[instrument] = {bleedG, noiseFloorDb, channel, biasMs}` (`channel` = the input channel the bleed was measured on: `0`, `1`, `'sum'` or null), created the first time that instrument's bleed or bias is saved (§10.1). The calibration key has no channel, which is why a slot records its own. A stored record that `validateCalibration` rejects counts as not measured.

### 4.7 Cache validity and invalidation

| Layer | Valid when | On mismatch |
|---|---|---|
| Model file | `.json` record exists and its `sha256` equals `MODELS[id].sha256` | re-download (resume if partial) |
| Stems | `separation.status === 'done'`, `separation.modelId` is the requested model, `modelSha256` matches the registry | re-separate (resume from `progress.json` when `status` is `running`/`failed`/`cancelled`, restarting at the last **completed** segment, §2.7) |
| Analysis | `analysis.json` exists in `a<ANALYSIS_VERSION>`, `inputs.models` SHAs match the registry, `inputs.stemsModelId` matches the stems | re-run stage A and/or B only (stems untouched) |
| Stage B | `analysis.stageB === 'done'` | the importer's `repair(songId)` job runs `an/stage-b` (triggered by the session on open, §2.10) |
| Chords from the mix | `analysis.json` has chords | an import on a phone or tablet reads them from the mix before it separates; stage B replaces them |
| Follower reference | a `followerRefs` entry for `(44100, FEATURE_VERSION, modelId, stem)` exists, and once stage B is done that stem's per-bar rates | `repair(songId, {stem})` runs `an/follower-ref` for that stem (seconds) |
| Manifest | `schema === MANIFEST_SCHEMA` | the song does not open: `get()` gives null, the library lists it as failed with its size, and it can be deleted or imported again from its file (D25) |
| User grid edits | stored in `manifest.user`, applied by `an/regrid` on top of the cached logits; `analysis.gridFlags.user` holds the values an analysis was built with | they survive a regrid; when the two differ, the session runs `an/regrid` on open (`gridEditsPending`, §2.10) |

Deleting a song removes `songs/<songId>/` and its takes. "Clear the stem cache" removes every song but keeps models.

**Reference validity is keyed by stem.** The one predicate is `followerRefMissing(manifest, analysis, stem)`, used by the session's `repairNeeds` and the pipeline's repair; `stem` is the player's stem. The per-bar rates (`intensity.parts[stem]`) count because they cannot be rebuilt from the `.bin`, whose header copy is stale after a regrid.

**No migrations.** A change to a stored format bumps its number (`MANIFEST_SCHEMA`, `ANALYSIS_VERSION`, `FEATURE_VERSION`), and data with another number is rebuilt or refused, never converted. The manifest names its analysis version, so a new `ANALYSIS_VERSION` needs a new `MANIFEST_SCHEMA` as well.

**Pending grid edits are applied on open.** A page that closes during a regrid leaves the song's edits in the manifest and the analysis from before them. The next open runs the grid-tools path, `regrid({}, {auto: true})`, in the background: `an/regrid` from the cached Beat This! logits (DBN, refined beats, LinkSeg sections on them, then stage B and the follower reference; a full stage A from `mix.s16` when the logits are missing, which leaves a valid analysis alone until it has another), with the stems untouched, then a reload with the new grid (announcement "Beat grid updated: …"). Loading a grid stops the engine, so while the song plays the reload waits for the next pause or stop ("Analysis updated: the new beat grid applies when you pause."; `#whenIdle`, released on open, close and whenever the session leaves the song). A request that fails at its checks leaves the song playing, so the wait goes on; if the player plays again before the load, up to the moment it would change anything, it waits for the next pause. A failure is logged with `console.warn`, not alerted: the old analysis stays usable and the next open tries again. `test/unit/repair-needs.test.mjs` and the play spec cover it.

## 5. Import and separation pipeline

### 5.1 Import stages (`ImportPipeline`, main thread)

This is the import of a desktop; a phone or tablet runs the same stages one after the other (§15.5). Each stage maps to one `<li data-stage="…">` of the import-job card (the `data-stage` values are exactly the bold stage ids below); stage changes (not percentages) are announced.

1. **hash**: read the `File` into an `ArrayBuffer`, `sha256Hex` → `songId`. If the manifest exists with `separation.status === 'done'` and a valid analysis (§4.7), skip to open (stage B or follower-reference gaps are repaired on open, §2.10). If it exists but is incomplete, resume.
2. **decode**: `decodeFile` → quantised `Pcm` (SharedArrayBuffers, 44.1 kHz stereo) and its int16 planes; write `mix.s16` in the io worker (`io/write`); create the manifest (`status: running`). From here on a resume never needs the original file.
3. **model**: a fresh separation worker (`terminateWorker` + `getWorker`), `sep/init` with `settings.modelPolicy` (§5.2), which downloads the separation model if needed (`sep/progress` phase `download`, shown as MB of total). A fresh analysis worker gets `an/init {numThreads: backend === 'webgpu' ? 4 : 2}`.
4. **separate** and **analyze-a** start together:
   - `sep/separate` on the quantised Pcm: parity check on first use of a device (§5.2), then finalized stem ranges are streamed to disk; progress per segment with RTF and ETA; pauses between segments while the transport plays (`sep/throttle`, driven by `store.transport.state` when `settings.pauseSeparationWhilePlaying`); the throttle also holds the first-use parity check between its runs (§2.7).
   - `an/stage-a` (download of Beat This! and LinkSeg on first use, then beats, DBN, sections). When it finishes, the pipeline stores `analysis.status = 'stage-a'` and the library row can already show tempo and sections.
5. **analyze-b**: after separation, the separation worker is terminated (its WASM heap never shrinks), then `an/stage-b` (chords, key, jump graph, intensity, follower reference). Then the analysis worker is terminated.
6. **save**: patch the manifest (`done`, `followerRefs` from the result), refresh `store.library`, emit `EV.IMPORT_DONE`, announce "Ready to play". The decoded mix Pcm is released.

**Job queue.** Imports, resumes, repairs (`repair(songId)`: stage B and/or the follower reference for an existing song, with a fresh 4-thread analysis worker) and regrids (`regrid(songId)`: `an/regrid`) run one at a time from one FIFO queue in the pipeline, because each needs its own worker instances (§2.2). While a job holds a song: its library row's Play button is disabled ("Still importing") unless the song can play as one full mix (§2.10), `songs.delete`/`clearAll` refuse, and Delete or "Clear the stem cache" first cancel the job (`cancel`/`cancelAll`) and wait for it to close its handles.

**Cancel and resume.** Cancel aborts the running RPCs; the manifest keeps `cancelled` and partial files, so `resume(songId)` can continue from `mix.s16` and `progress.json` (§2.7). `continueJob(id)` also takes what waits in the inbox (§15.5). If `mix.s16` is missing (cancelled during decode), Resume asks for the file again and checks its SHA-256 against `songId`. A failure in stage B does not block playback (navigation quality and follow mode degrade, §6.5).

**One tab.** `boot.js` takes the `session-app` Web Lock when Session Musician starts (the first time its tab is the route) and holds it until the page goes or another one takes it over (§11.3); a second browser tab of the site shows the gate's "already open in another tab" message inside its own Session Musician panel, and its other tabs keep working. Two tabs never run jobs on the same OPFS files.

### 5.2 Model choice and backend detection (separation worker)

1. `probeWebGpu()`: `navigator.gpu?.requestAdapter()`; require `limits.maxStorageBufferBindingSize ≥ 256 MiB` and `limits.maxBufferSize ≥ 256 MiB` [SEP §6.3]. HTDemucs' attention Softmax input is 231 MB, above WebGPU's default 128 MiB binding limit, and whether ORT's native WebGPU EP requests the adapter maxima for its own device is unverified [SEP §6 item 3]. So after the first WebGPU session is created, `deviceLimits(ort)` checks the device ORT really uses; if it is readable and too small, WebGPU is abandoned (`reason: 'device-limits'`). If it is not readable, the parity check below still catches the failure. `sep/init` reports both the adapter and the device values.
2. **GPU sanity (parity), inside `sep/separate`** (it needs the song's audio; `sep/init` has none). The bug it guards against (Softmax over > 128 MiB wrong "one run in two" on ORT-web 1.30, 36 dB from CPU [SEP §6 item 2]) is intermittent and its outputs are finite, so one comparison is not enough. If `selftest/gpu-parity.json[parityKey]` has no entry (`parityKey` = adapter vendor/architecture/description + `navigator.userAgentData` platform version + browser full version + ORT version), then before the main loop: run segment 0 on WebGPU `PARITY_GPU_RUNS` (3) times in a row, then segment 1 once, then segment 0 once more; then run segment 0 once on the WASM EP, in a worker of its own (`workers/parity-worker.js`). Pass when every GPU run of segment 0 is ≥ `PARITY_MIN_SNR_DB` (40 dB) per stem against WASM, the GPU runs agree with each other at ≥ `PARITY_REPEAT_MIN_SNR_DB` (60 dB), and nothing is NaN [SEP §3 self-test 3, §6.2]. **Stem floor (D21):** each stem's error is judged against `max(stem energy, segment-mix energy − STEM_SNR_FLOOR_DB)` with `STEM_SNR_FLOOR_DB = 10` (the repeat check and the spot check use the same floor), so a stem fails when its error exceeds −50 dB re the mix or its own level − 40 dB. Without it an exact GPU result can fail: the WASM EP itself departs from an accurate reference by 33.2 dB on a near-silent guitar stem, while WebGPU + JS iSTFT is 61–102 dB from it per stem. The plain per-stem values are still reported (`perRunRaw`). A ≈ 36 dB fault like the ORT 1.30 Softmax bug still fails. The reference is HTDemucs-6s with the rewritten graph of §5.4 (its mirror as it is): the dB values are the same to 0.02 dB, and it needs much less memory beside the heap of the WebGPU session. Its worker ends before the first segment, and Chrome frees the memory about two seconds later: in the test song's import the renderer then takes 1.2 GB instead of 3 GB. The verdict is cached (`sep/progress {phase: 'parity'}` while it runs, about 20–40 s, once per device). A failed parity caches `ok: false`, and this and later songs use the WASM path (the current song continues with the **same model** on WASM, §3.3). A failure of the WASM reference itself is not a verdict and is not cached (§2.7). **Per-song spot check:** every WebGPU separation re-runs its first segment at the end and compares it with the first pass (§2.7). A mismatch deletes the cached parity entry, resets `progress.json` to `segmentsDone: 0`, marks the separation `failed` with reason `gpu-mismatch`, and the pipeline re-runs the import once on the WASM path (`sep/init {backend: 'wasm'}`, `sep/separate {resume: false}`).
3. Policy `auto`: WebGPU OK and parity OK (or not yet tested; parity runs first) → **HTDemucs-6s core on WebGPU** (`yanivbl` file, `graphOptimizationLevel: 'disabled'`) [SEP §1, §6]. Otherwise → `policy.AUTO.wasm`, which is **HTDemucs-6s core on the WASM EP** (`graphOptimizationLevel: 'all'`, 4 threads), because it keeps the guitar stem. **SCNet 4-stem** (`audiojs/scnet` int8, WASM, `'all'`) is used only when the user picks it in Settings or when creating the 6-stem WASM session fails (memory). `AUTO.wasm` may be switched to `'scnet4'` if the benchmark shows HTDemucs-6s on WASM slower than 2 × real time [SEP §5 "alternative", §9.4].
4. Mirror: if the primary 6-stem file cannot be fetched (HTTP error, integrity failure), fetch `htdemucs6s_full` (kramp's 285 MB graph with in-graph iSTFT) and run it with `io: 'full'` (single `stems` output, no JS iSTFT) [SEP §1 "Reference and safety net"].
5. ORT setup: `env.wasm.numThreads = policy.ORT_THREADS` (4: RT §1.8 measured 8 threads slower than 4, which overrides SEP §6's `hardwareConcurrency`), `proxy = false`, `env.wasm.wasmBinary` = the binary that `js/util/ort.js` fetches (§1 Deployment). ORT fixes the thread count at its first WASM initialisation in each worker, which is why workers are per job (§2.2). The import's analysis worker is created with 4 threads when separation is on WebGPU and 2 when separation is on WASM; repair and regrid jobs (no separation running) use 4.

### 5.3 Separation recipes

- **HTDemucs-6s**: [SEP §3] steps 0–7 exactly. Whole-track normalisation on (parity with `demucs.api`); `L = 343,980`, stride 257,985, triangular weights; outputs `/Pad_2_output_0` and `/Add_4_output_0`; JS iSTFT (periodic Hann, ×64, read from offset 3584) plus the time branch; stem order drums, bass, other, vocals, **guitar**, piano.
- **SCNet**: [SEP §4] steps 0–8 with step 0.5 (45 segments for 4 min).
- **Pipelining** (WebGPU): start `run(k+1)` before the JS iSTFT of segment `k`; never two `run()` calls in flight on a session [SEP §6.6]. The JS iSTFT yields a macrotask before each source, or ORT's WebGPU EP (which continues through promise callbacks) gets no overlap (§2.7). On the WASM EP a run blocks the worker's thread to its end, so nothing would overlap and segment `k` would reach the disk only after the run of `k+1`: there each segment is saved before the next one starts, and a worker or page that ends at any time repeats one finished segment.
- **Pause**: when `sep/throttle` asks for one, no new run starts, not even the first one, the segment at hand is decoded and saved, and only then the loop waits. The stem files are closed meanwhile, so that another tab can go on with the song although the system has stopped this one.
- **Memory**: `SlidingAccumulator` holds about two segment spans per stem-channel (≈ 33 MB for six stereo stems); finalized ranges go straight into `S16Writer`s [SEP §5].
- **Resume**: restart at the last completed segment, never only the next one (§2.7). The run always reads the quantised mix, and `mu`, `sigma`, `border` and `padded` come from `progress.json`, so a resumed run matches an uninterrupted one.
- **Light profile** (`sep/init {profile: 'light', rung, maxPages}`, phones and tablets, §15.3): the rewritten model of the rung on ORT's plain build (§5.4), `mixPath` instead of the song as float, no WebGPU probe, parity check, mirror or spot check. `sep/release` drops the session and the work arrays while the user plays; the next `sep/separate` makes them again on the same runtime and goes on from `progress.json`.
- **Memory that runs out** on the light profile (`std::bad_alloc` from ORT, a `RangeError` for an array or a WebAssembly memory, or a trap: ORT writes an input to address 0 when the heap has no room for it) becomes a `LowMemoryError {rung, workerSpent: true}`. ORT keeps the memory of the failed run (§5.4), so no smaller model fits into that worker any more, and it answers each later `sep/init` and `sep/separate` with the same error at once. `afterLowMemory(rung, device)` tells what comes next: the next rung in a new worker (`needs: 'worker'`), or, on iOS before Safari 27.3, where a worker that ended may keep its memory also after a reload, in a new page (`needs: 'page'`): the user has to close the tab and open the site again. The caller stores that rung as the choice (`LS.rung`), and `startRung()` begins with it.
- **Output check**: every output tensor is NaN-checked; a NaN aborts with "The stem splitter returned invalid audio, so separation stopped. Choose SCNet under Settings, Stem separation, and import the song again."; the tensor details go to the console.
- **Stems of the 4-stem model**: `drums, bass, other, vocals`; the instrument stem becomes `other` (guitar plus keys), and the mixer note says so (§2.10) [SEP §4 "Using it for play-along"].

### 5.4 Weights download and caching

`ensureModel` (§2.5) handles OPFS lookup, the Mixer's copy, streamed download with progress, Range resume (206 only; a 200 restarts from 0), SHA-256 verification against the registry, and the `.json` record [SEP §7]. Model URLs are pinned to commit SHAs. For tests and development, `modelSource: 'local'` fetches the same files from `/_models/…`, served by `tools/serve.py --models-dir $S/models` (filled by `tools/fetch-models.py`; `serve.py` ignores `Range`, which exercises the 200 path); the integrity check is identical.

Download budget on first use: 216 MB (HTDemucs-6s) + about 29 MB (analysis models: Beat This! 10.6 MB, LinkSeg 1.6 MB, ChordMini 17.1 MB, CQT plan 24 KB).

**Light models.** On the processor, today's separation graphs need more memory than a phone gives a page. ORT's planner hands the buffer of a dead tensor to a later tensor of the same static shape, and in these U-Nets that one is the mirrored decoder stage, so the encoder's buffers stay alive through the whole run. `rewriteLight()` (`shared/onnx-rewrite.js`) changes the graph in memory, after the SHA-256 check:

1. Initializers of 4 KB or more become external data that points into the downloaded bytes, so the next steps copy a graph of less than 1 MB instead of the whole file.
2. The first entry of the constant `Reshape` targets becomes −1, the sizes of the graph's inputs become unknown, and the recorded shapes of the intermediate tensors go, so no buffer waits for a later one. The outputs keep their shapes.
3. HTDemucs-6s only: the self-attention of layers 0, 2 and 4 runs its eight heads in two groups, which halves the largest tensors.

It counts what it finds (286 `Reshape` nodes with 189 changed and 3 attention blocks in HTDemucs-6s, 54 with 17 and none in SCNet) and refuses any other graph. The session gets `proto` and `externalData`, `graphOptimizationLevel: 'all'`, `executionMode: 'parallel'` (which switches the same reuse off for what is left) and `interOpNumThreads: 1`.

It belongs with ORT's plain build, `importOrt({build: 'wasm'})`. The default build carries Asyncify code for WebGPU, and WebKit's optimising compiler takes more than 1 GB for it on iOS 26 ([ORT 26827](https://github.com/microsoft/onnxruntime/issues/26827), [WebKit 304810](https://bugs.webkit.org/show_bug.cgi?id=304810)). `maxPages` lowers the maximum of the shared memory that ORT's glue asks for, 65,536 pages (4 GiB), which an iPhone may refuse; 16,384 pages (1 GiB) are enough for both light models. A run that needs more ends in `std::bad_alloc`, and ORT keeps the memory of that run, even after `session.release()`: with 9,600 pages HTDemucs-6s fails, and SCNet, which runs there on its own, then fails as well. So the worker has to end before a smaller model is tried. The `sep/*` ops use the light models with `profile: 'light'` (§5.3); no phone has confirmed them yet.

Measured on an M2 Pro Mac with the test song `short`: heap and time in Node with 4 threads, process peak in the JavaScriptCore shell with one thread. The dB values compare each stem with today's graph on the default build, in the worst of the song's segments. Over the whole song every stem has 104 dB or more. A stem louder than −45 dBFS has 100 dB or more in every segment; the lower values come from passages in which that stem is almost silent (80 dB: vocals at −66 dBFS). No sample differs by more than 9 · 10⁻⁶, a seventh of one int16 step of the stem files.

| Model | Graph and build | Heap, session made | Heap after the song | One segment | Process peak | Stems against today's |
|---|---|---|---|---|---|---|
| HTDemucs-6s | today's, `webgpu` | 539 MiB | 2,251 MiB | 2.7 s | — | — |
| HTDemucs-6s | light, `wasm` | 253 MiB | 755 MiB | 2.7 s | 1,177 MiB | drums 131, bass 129, other 116, piano 115, guitar 99, vocals 80 dB |
| SCNet | today's, `webgpu` | 141 MiB | 1,179 MiB | 3.1 s | — | — |
| SCNet | light, `wasm` | 120 MiB | 515 MiB | 3.1 s | 747 MiB | bass 131, other 130, drums 124, vocals 97 dB |

An import runs its models one after the other in one worker. In Node, with one runtime of at most 16,384 pages, stage A, the chords, the separation and stage B took a heap of 738 MiB with HTDemucs-6s and 513 MiB with SCNet for a section model of 256 beats at once (`low`), and 830 MiB with either for 600 beats at once (`mid`).

## 6. Analysis pipeline

### 6.1 Buffers

Built in the analysis worker [ANA §1]:

| Buffer | Recipe |
|---|---|
| `mix22k` | `decimate2(monoMean(mix Pcm))`, or the same from `mix.s16` |
| `harm22k` | `decimate2(monoMean(Σ harmonicStems))` (6-stem: bass + guitar + piano + other; 4-stem: bass + other) |
| `backing22k` | `decimate2(monoMean(Σ backingStems))` (every stem but the model's **guitar** stem, `backingStems(modelId, 'guitar')`, whatever the player's instrument, D28) |
| `vocalsRms` | 50 fps RMS envelope of the vocals stem (dB) |
| `instrument44k` | `monoMean(instrument stem)` at 44.1 kHz (the follower reference input; the job stem's, §2.8) |

Resampling uses the exact 2:1 decimator (`js/dsp/resample.js`) instead of an `OfflineAudioContext`, because the work runs in a worker and 44.1 → 22.05 kHz is an integer ratio (§14.3 D4). Never peak-normalize before analysis (Beat This! and ChordMini are gain-sensitive) [ANA §1].

### 6.2 Stage A (on a desktop parallel with separation)

1. Beat This! `small0` front end, chunking and inference on the WASM EP [ANA §2.2–2.3], in windows of 1,500 frames (750 on phones and tablets, §15.4).
2. `dbnDownbeats` for meters 3 and 4 (the default bar grid) and `minimalPeaks` as a cross-check; `gridFlags.uncertain` when their beat F-measure (±70 ms) < 0.8 or the DBN tempo is within 3 BPM of 55 or 215 [ANA §2.4].
3. `buildGrid` → beats, beatInBar, bars, pickup, `localBpm`, `songBpm`, `beatConf` [ANA §2.5]. User overrides (`meter`, `tempoScale`, `downbeatShift`) are applied here and by `an/regrid`.
4. LinkSeg on `mix22k` with the DBN beats [ANA §3.1–3.3]; `toSections` snaps to downbeats, enforces ≥ 2 bars, applies the 4-bar phrase prior and builds A/B/C groups from `Psame` [ANA §3.4]. When the one run over the song fails, LinkSeg runs in windows of 384 beats (§A3.2). Fallback when that fails too or N < 4: Foote novelty [ANA §3.5]. `analysis.info.sections` says when the sections are not from the one run (§4.5).
5. Section names: label display name + occurrence number ("Verse 2"); `inst` displays as "Solo / Instrumental" [ANA §3.4 item 5].

### 6.3 Stage B (after separation)

1. CQT from `cqt-plan.bin` on `harm22k`, ChordMini 2E1D (batch 16), 9-frame smoothing, beat-synchronous chords and triads [ANA §4.1–4.3]. BTC is not implemented.
2. Key from the chord histogram (Krumhansl–Kessler) [ANA §4.6].
3. Jump graph on `backing22k`, which does not depend on the player's instrument (D28) [ANA §5]: per-beat features, `Dbar`, `Dseam`, hard rules (downbeats only, |i − j| ≥ 2, same chord when confident, no seam inside a vocal phrase, no fade-out bars), soft preferences, adaptive τ, quality tiers and the `again/next/vamp/out` tables.
4. Intensity: per-bar RMS dB per stem, drum onsets per beat.
5. Follower reference features of the job stem from `instrument44k` with `computeReference` and that stem's follow profile (§8.2, §8.3), written to the `.bin` file; its per-bar rates are merged into `analysis.intensity` (§2.8; used by §9.4–9.5).

Stems are read one at a time and in blocks, as mono (§2.8), so stage B never holds a stereo stem.

**From the mix** (`modelId: 'mix'`). A phone or tablet runs steps 1 to 3 on `mix.s16` before the separation; steps 4 and 5 need stems. On the three test songs the chords are the same as the truth in at least 99% of the beats, and the key is right. The mix hides no seam behind a missing stem and has no vocal stem for the vocal-phrase rule, so about twice as many jump points pass. `mixJump()` raises every q by one factor, so that only those up to 0.85 of the usual limit stay: 56, 47 and 22 on the test songs.

Steps 1, 2 and 4 do not depend on the instrument either. A song opened later with another instrument gets that stem's reference and rates from `an/follower-ref` alone.

### 6.4 Follower features: decision

Matchmaker's LSE feature was considered [ANA §6]. On strummed guitar GF §2 found it worse than log spectral flux with a running-percentile scale plus chroma at weight 0.25. **The follower uses GF §2 only, with the §8.3 amendments** (`js/follow/features.js`), for both the reference (stage B) and the live stream. The reference's `active` is the §8.2 reference gate; the coarse low-resolution features follow §8.3; `frameBar` mapping is computed on demand from `Grid.musicalPos`.

### 6.5 Fallbacks

| Missing | Effect |
|---|---|
| LinkSeg (download or runs fail; on phones and tablets a failed download ends the job instead, §15.4) | Foote sections with `label: 'unknown'`, names "Section A/B/C …" from groups; the `out` cue falls back to "the last section"; the improviser's R1 never fires on `unknown` |
| Stage B fails | `jump = null`: every bar-line edge gets q = 1 with the default 30 ms crossfade; no chord rule; no follower reference → follow mode unavailable (`analysis-failed`: "Follow mode needs the song’s full analysis, which could not be completed. Reopen the song to try again.") |
| 4-stem separation | instrument stem `other`; follower reference from `other` with a lower-confidence warning [GF §1]. Guitar and keys share that reference, and a switch between them does not reopen the song; bass, vocals and drums have their own stems and references (§14.4 item 6) |
| A part almost absent from its stem | `partPresence` false (D31): the stem is within 30 dB of the loudest stem in fewer than 10% of the non-silent bars → Follow mode unavailable (`part-missing`), the empty-part mixer note, the bench refuses takes, nav gets null rates |
| DBN grid wrong (odd meter, < 55 BPM) | grid tools: ×2/÷2, meter override, shift the one [ANA §2.4] |

## 7. Playback engine

Principle: **arrange in source time, stretch afterwards**. Every stem has one Signalsmith stretcher that plays a buffer according to a time map. Jumps, loops and seeks are changes of each stretcher's `input` position. Crossfades are pre-rendered into small "clip" buffers appended to every stretcher, so each stretcher always reads continuous audio.

### 7.1 Coordinates

| Symbol | Meaning |
|---|---|
| `t` | context time (s). Segment `output` times are in `t`. |
| `v` | virtual source position (s) of a stretcher: `[0, D)` is the song, clips live after `D` (§7.3). Segment `input` is `v`. |
| `x` | song position (s) in the original recording. Equals `v` in the song region; clip regions map back to `x` (§7.3). |
| `a` | arrangement position (s): starts at `x0` when a run starts and advances with `rate` through song and clip regions alike, so it is continuous across jumps [GF §7.1]. |
| `rate` | `da/dt`, the stretch ratio (1 = original tempo). |

A **run** starts with `play()` and ends with pause/stop; `runId` increments per run. `TimeMap` keeps the segments of the current and previous runs for 120 s, which gives the follower, the bench and the UI `x(t)`, `a(t)` and `t(a)`.

### 7.2 Audio graph

```
stem Pcm (SAB) ─addBuffers─► Signalsmith node[stem] ─► stemGain ─► intensityGain ─► analyser ─┐
   (one node per stem, identical time maps)                                                   ├─► master ─► destination
click buffers ───────────────────────────────────────────────────────────────────► clickIn ─┘        │
                                                                                         tap (mono) ◄─┘ → capture input 1
```

- **One stretcher per stem** [RT §2.5 item 4], created once per AudioContext and reused for every song (§2.10). All nodes receive identical segments, so they stay aligned within 1–2 ms [RT §2.3].
- **Drums vs the rest.** Every node is configured explicitly with `splitComputation: true`, which spreads each interval's FFT work over the interval's render quanta instead of one burst (without it, one 2.9 ms quantum can carry most of a node's work, and several nodes' bursts can line up) [RT §2.3]. The drums node uses `{blockMs: 70, intervalMs: 17.5, splitComputation: true}` for sharper transients; every other stem uses `{blockMs: 120, intervalMs: 30, splitComputation: true}` (the `default` preset's sizes). The offline test requires the drums node aligned within 2 ms of the others. `latencyS` is read after configuring, because split adds one interval.
- **CPU budget.** RT measured 6 × default ≈ 10.4% of one core, offline and on average [RT §2.3]. Real-time behaviour is checked by the `engine-realtime` spec and the full-load `soak` spec. If underruns appear (`playbackStats`, `fol/diag`), the fallbacks in order are: (1) the `cheaper` preset sizes (100/40 ms) for every stem; (2) separation already pauses while playing (§3.1). A merged "drums + rest" stretcher is **not** a fallback: mute, solo and intensity are per-stem gains after the stretchers (§7.5).
- **Node options.** Every Signalsmith node is created with `{numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2]}` (`NODE_OPTIONS` in `stretch-bank.js`). `numberOfInputs: 1` is the library default; RT §2.2's example passes `0`, which must not be copied: while the current segment is inactive, upstream 1.3.2 reads `inputList[0].length`, so with no inputs the first render quantum throws `TypeError` and the node stays silent for good (VENDOR.md). An unconnected input costs nothing.
- Mute, solo, volume and intensity act **after** the stretchers (per-stem `GainNode`s); stems never need re-rendering.
- `master` fades (15 ms) cover pause and stop. The `tap` is the mono backing that the follower uses for bleed subtraction [GF §3.1].

### 7.3 Virtual source timeline and clips (the splicer)

Every node first receives the song stems: `addBuffers([L, R])` with int16 SharedArrayBuffer views (no copy) [RT §2.5 item 5]. The clips and the guard chunk below are float32: `viewReader()` in `splicer.js` converts what a clip takes from the song. Before that, `loadSong` empties the node with the patched `dropBuffers()` (no argument), which resets the node's buffer timeline to 0, so **the song always occupies `v ∈ [0, D)`**, for the first song and every later one. A `ClipAllocator` hands out regions after `D`; every node gets the same clips in the same order, so a clip has the same `v` range on every node (asserted from `addBuffers`' returned end time).

**Chunk invariant.** Each `addBuffers` call is one chunk (the song, then one per clip). No stretcher read window `[v − outLat, v + inLat]` may cross from one piece of audio into an unrelated one: the J/P margins below guarantee it for clip entry and exit, and `loadSong` appends one 0.5 s zero-filled guard chunk (a shared SAB) right after the song, so a window near the song's end reads silence and clips start at `D + 0.5`. Unpatched 1.3.2 throws `RangeError` inside `process()` when a window spans two chunks (its read loop advances `audioSamples` but not `inputSamples`), which kills that node for the session; patch hunk 4 (§7.9) fixes the loop, and `onprocessorerror` reports any processor failure (§2.10).

A jump edge cuts the outgoing material at bar line `cutX` and lands at bar line `landX`, with crossfade length `X` (default 30 ms) placed **before** the bar line so the target downbeat sounds clean:

```
clip layout (per stem, stereo):   [ pre-roll P ][ crossfade X ][ post-roll P ]
pre  = song[cutX − X − P, cutX − X)
xf   = song[cutX − X + k] · gOut[k] + song[landX − X + k] · gIn[k]      (equal-power curves)
post = song[landX, landX + P)
vXfStart = clip.vStart + P,  vXfEnd = vXfStart + X
```

Signalsmith seeks every render quantum and reads a window of `inputLatency + outputLatency` samples around the requested position [RT §2.3, source read]. A seek between two positions whose surrounding audio is identical is therefore inaudible. The engine enters and leaves the clip inside the pre/post rolls, far enough from their edges that the stretcher's window never sees a difference:

```
J = latencyS + 0.02                      (latencyS = max node.latency() after configure, ≈ 0.15–0.17 s with split)
P = max(TIMING.clipGuardS, J + latencyS + 0.02)   (≈ 0.36 s)
enter:  when the song reaches v = cutX − X − J   → jump to v = vXfStart − J      (segment at tIn)
leave:  when the clip reaches v = vXfEnd + J     → jump to v = landX + J          (segment at tOut)
tBar = tIn + (X + J)/rate                (the landing point landX is emitted; tOut = tBar + J/rate)
x mapping inside the clip: v < vXfStart + X/2 → outgoing (cutX − X + (v − vXfStart)); otherwise incoming (landX − X + (v − vXfStart))
```

- **Clip cost and budget**: about 0.73 s per stem; 6 stems ≈ 1.5 MB per unique edge. Clips are cached by `cutX|landX|X`, so a vamp or loop reuses one clip for every pass. Seek clips (§8.5) are never cached (every seek is unique). Chunks cannot be removed one by one (`dropBuffers` drops only from the front), so the allocator has a budget: at most 64 clips per bank load, of which at most 24 may be seeks. Past the budget, new non-cached edges are refused with reason `budget` (cues are announced as refused; the controller simply stops seeking), and the engine calls `StretchBank.reset()` at the next pause or stop (drop everything, re-add the song zero-copy, `v` from 0 again).
- **Stem policy** `duck` (the only alternative to `xfade`; used for poor-quality edges, §9.2, and for seeks): the mixer ramps that stem's `intensityGain` down to −∞ dB over `min(1 beat, tIn − tC − 0.01 s)` (at least 30 ms) ending at the cut, keeps it down through the crossfade, and ramps it back up over 5 ms at the next downbeat at or after the landing point. With less than 30 ms of lead the stem simply stays silent from the cut to that downbeat.
- **Cue lead time.** A cue lands on a bar line only if that bar's clip entry `tIn` is at least `tC + 0.03 s` away, with `tC = now + L_sched`. Counting from the press, the bar line must therefore be at least `L_sched + 0.03 + (X + J)/rate` ahead ≈ 0.20 + 0.03 + (0.03 + 0.17) ≈ **0.43 s** at rate 1 with X = 30 ms, ≈ 0.52 s with X = 120 ms, plus the time the input path takes to deliver the cue. §9.1 handles presses that miss this.
- Clips are built on the main thread from the stem Pcm views when the edge is requested (a few ms) into **SharedArrayBuffer-backed** arrays, so every node shares one copy (structured clone shares SABs [RT §2.5 item 5]); they are appended before the edge can be committed.

### 7.4 Planner (pure) and the tick loop

Constants: `L_sched = latencyS + TIMING.commitMarginS` (≈ 0.20–0.22 s with `splitComputation`) [GF §7.2, RT §2.5 item 3]; horizon `H = TIMING.horizonS` (0.6 s); tick every 25 ms.

On every tick `planner.tick(now)`:

1. `tC = now + L_sched`. Segments with `output < tC` are already sent and immutable.
2. **Rate.** `κ_ref = tempoPct/100`. Without follow mode, `rate = κ_ref` (a manual change is applied at `tC`). With follow mode, `rate` comes from the rate source: `rateSource(tickCtx: TickCtx) → {rate, seek?}` (`TempoController.command`, §8.5), called synchronously; a returned `seek` (`{deltaS, quantize}`) leaves `tick()` in its result and the engine handles it asynchronously (§7.8 `requestSeek`). Rate stays in `[0.5, 1.5]` manually; in follow mode the limits are relative to the manual tempo, `rateLimits = [max(0.5, 0.75·κ_ref), min(1.5, 1.5·κ_ref)]` (so practising at 60% and switching follow on does not force 75%). A new segment is emitted only when the rate changes by more than 1e-4. Rate changes are deferred from an edge's **commit** (not only from its `tIn`) until its `tOut` (`tickCtx.clipActive` covers `[commit, tOut]`, at most ≈ 1 s): a committed `tIn` is final and already reported, and a rate change between commit and `tIn` would move it. During a count-in a rate change rewrites the run's start segment instead.
3. **Edges.** For each `ready` edge in playback order, compute `tIn` (when `x` reaches `cutX − X − J` on the planned path). If `tIn ≤ now + H` and `tIn ≥ tC`, emit the enter and leave segments, mark it `committed` with `tIn`, `tOut`, `tBar`, `aCut`, and report it. If `tIn < tC`, the edge missed its bar: mark it `cancelled` (reason `too-late`); the requester (cue router, improviser, loop logic) may re-request it at a later bar. Edges made unreachable by an earlier committed edge are cancelled with reason `superseded`; the cue router announces every superseded cue ("Next was replaced by Again"). **Committed edges are final**: new edges are planned only on the stretch after the last committed edge, so a request whose entry falls before a committed edge is refused `too-late` (with `earliestBar`), and a ready edge that a committed edge skips is cancelled `superseded`. Besides `too-late`, `superseded`, `budget` and `nav-pending`, the planner cancels with `stopped` (pause, stop, song load), `loop-off`, `cancelled` (`cancelEdges` without a reason) and `out-of-range` (a seek landing outside the song); all eight are in `EDGE_REASON`. "Skips" means that no later stretch reaches the position again. A ready edge whose cut lies past a committed **backward** jump stays ready and fires when playback gets there (so a cue queued past a section loop's or vamp's end waits while the loop runs and fires when it is switched off); a request beyond a committed **forward** jump's landing is accepted, and `earliestCutBar` returns real bars there. Positions inside the range a forward jump skips are still `superseded`.
4. **Loop** (section loop): while enabled and the playhead is inside `[loopFrom, loopTo)`, keep one `loop` edge requested from the end of the loop range back to its start.
5. **Count-in and start.** `play({x0, countIn})` sets `tStart = now + L_sched + countInS`, where `countInS = countInBars × meter × beatLenAt(x0) / rate`; it returns the click times (`accent` on each bar's first beat) for the beats before `tStart`, aligned so that the last click is one beat before `x0` is heard.
6. **End.** When `x` reaches `duration` (or the end of an `out` ending), emit `{active: false}` with a master fade; the transport goes to `stopped`.
7. **Pause/stop.** `{active: false}` at `tC` after a 15 ms master fade; resume plays from the paused `x` (with count-in if enabled).
8. Return new segments (sent to every node with `StretchBank.schedule`, re-sending every segment from the first changed one onward [RT §2.5 item 2]), commits, passed edges and clicks.

Signalsmith's `schedule()` must be the patched version (several pending segments per node) [RT §2.4]. Without the patch, the planner cannot queue "rate change now + jump at the next bar".

`requestEdge({kind, cutBar, landBar, quality, xfadeS?, stemPolicy?})` resolves bar indices to `cutX`/`landX` through `Grid`; the same call also accepts `{kind, cutX, landX, …}` in song seconds (used by seeks and the late-cue policy). It refuses edges whose projected `tIn` is earlier than `tC + 0.03 s` (`{ok: false, reason: 'too-late', earliestBar}`) or that exceed the clip budget (`reason: 'budget'`), builds and appends the clip, and returns the edge in state `ready`. `earliestCutBar({xfadeS}) → bar` tells callers which bar line is still reachable.

`requestSeek({deltaS, quantize: 'beat'|'bar'})` (follow mode only): `planner.seekTarget` picks the first beat (or downbeat) `t_jump` whose clip entry is still reachable, `cutX = x_plan(t_jump)`, `landX = cutX + deltaS` (not snapped), `X = 30 ms`, `stemPolicy = {drums: 'duck'}`, `kind: 'seek'`, uncached. It is refused with `reason: 'nav-pending'` while any navigation edge (`again`, `next`, `previous`, `vamp`, `out`, `loop`, `improv`) is requested, ready or committed and not yet passed, so a seek can never cross or cancel a musician's cue.

### 7.5 Mixer behaviour

- Solo: if any stem is soloed, every non-soloed stem is silent. Mute wins over solo.
- The **instrument stem** (`instrumentStem(modelId, instrument)`) comes first, is muted by default with its volume at −12 dB, so unmuting it gives a quiet "guide" track, and its row says "your part". A saved mix remembers the part it was saved for (`user.mixPart`, §2.10).
- Meters read each stem's `AnalyserNode` (peak of the last frame) in `requestAnimationFrame`.
- Intensity changes are ramps scheduled at bar lines (`setIntensity(targets, tBar, rampS)`), separate from the user's volume.

### 7.6 Count-in and click

`Click` plays pre-rendered blips through `master` (so the follower's bleed subtraction sees them). Count-in length is 1 or 2 bars, at the local tempo of the start position times the current rate. The click volume comes from Settings. The click spacing is `grid.beatLenAt(x0) / rate`, so the last click falls one beat before the start. There is no running metronome.

Count-in has one effective value, `store.countIn`: the song's `manifest.user.countIn` when set, else the Settings defaults `countIn`/`countInBars`. The transport's `#count-in` and `#count-in-bars` edit the per-song override; the Settings dialog edits only the defaults ("Default count-in length").

### 7.7 Position reporting

`engine.audibleState()` takes the context time being heard now from `HeardClock.now()` and maps it through the `TimeMap`: `{t, x, a, bar, beat, section, rate, state, runId}`. Views poll it in `requestAnimationFrame`; the session publishes a 10 Hz summary to `store.transport`. Footswitch times map to context time with `HeardClock.at(p)` = `ts.contextTime + (p − ts.performanceTime)/1000` [IN §10].

`ts = ctx.getOutputTimestamp()` should name the frame that is heard, about `outputLatency` behind `currentTime`. WebKit names the frame that is rendered (measured on a Mac with WebKit 27.3: 0 to 4 ms behind with an `outputLatency` of 10 ms), so with Bluetooth headphones the place on the screen, the cues and Follow mode would be early by up to a quarter of a second. No property tells the two apart, so after every `play()` the clock compares them over 20 ticks (0.5 s): when the timestamp was never further behind `currentTime` than half the `outputLatency`, it is early, and from then on the last `outputLatency` read while the context ran is subtracted. Where the timestamp is right, nothing is. A latency under 10 ms is not compared. A timestamp more than 1 s behind counts from zero again (WebKit's audio process has restarted) and is not used: then, and while there is no timestamp yet, `currentTime − baseLatency − outputLatency` counts.

### 7.8 Public API (`js/engine/engine.js`)

```js
class PlaybackEngine extends EventTarget {
  static async create(ctx /* AudioContext */, { stems, instrumentStem }) → PlaybackEngine
  load({ pcm: Record<StemName, Pcm>, grid: Grid, analysis: Analysis, durationS }) → Promise<void>
  unload()
  play({ x0 = currentX, countIn = settings.countIn, countInBars }) ; pause() ; stop() ; toStart()
  halt()                                                       // pause for a context that the system has stopped
  seek(x, { quantize: 'none'|'beat'|'bar' = 'beat' })         // user scrub: stopped → moves x0; playing → a 'seek' edge
  setTempo(tempoPct)                                           // κ_ref
  setRateSource(fn | null)                                     // follow mode: (tickCtx: TickCtx) => {rate, seek?}
  setLoop({ fromBar, toBar } | null)
  setStem(stem, { mute, solo, volDb }) ; setIntensity(targetsDb, atT, rampS) ; setClickVolume(g)
  requestEdge(req) → Promise<{ ok: true, edge } | { ok: false, reason, earliestBar? }>   // bars or seconds (§7.4)
  requestSeek({ deltaS, quantize }) → Promise<{ ok: true, edge } | { ok: false, reason }> // follow mode (§7.4)
  cancelEdges(pred)
  earliestCutBar({ xfadeS }) → number
  audibleState() → { t, x, a, bar, beat, section, rate, state, runId }
  aPlanAt(t) → number ; tForA(a) → number | null ; xAtT(t) → number
  get latencyS() ; get backingTap() ; get heardClock() ; get timeMap() ; get log() ; get clipBudget() // log: segments + edges for the bench
  // events: 'run-start' {runId, x0, a0, tStart}, 'transport' {state}, 'edge-committed' {edge},
  //         'edge-passed' {edge}, 'edge-cancelled' {edge}, 'timemap' {runId, segs: XSegment[]} (after every
  //         schedule), 'section' {index}, 'bar-ahead' {bar, tBar, x} (fired once per bar line, when it is
  //         0.5–0.6 s ahead: the decision point for the improviser's rules)
  tick(now)                                                     // called by Scheduler; tests call it directly
}
```
`play()` resolves null when the engine is already playing, or when a pause, stop, load or unload came before it started; `engine.starting` is true meanwhile. The clip-budget restart inside `seek()` is cancelled the same way.

`halt()` is for a context that has stopped under the engine. `pause()` would let the band go on for the scheduling lead and fade it out, and both would be heard when the context runs again. So `halt()` takes the place from the clock (in a count-in, the place of the start), sets the master to 0 now and schedules no fade; the next `play()` brings the master back.

### 7.9 The Signalsmith patch (seven hunks)

`tools/patch-stretch.py` applies seven exact-text hunks to the npm file `SignalsmithStretch.mjs` 1.3.2 (SHA-256 `97530b11d5bc01015af4cde40d6aa55ff10c40aa1294ca4c8c5762027d517a46`); each `old` string must occur exactly once in the text that the hunks before it left. Hunks 1–2 are RT §2.4's scheduling fix, verbatim:

| Hunk | Where | Change | Why |
|---|---|---|---|
| 1 | `schedule` handler | RT §2.4 hunk 1 (replace segments at or after `objIn.output`, keep earlier ones) | several pending segments per node |
| 2 | the segment trim in the same handler | RT §2.4 hunk 2 (drop only segments already in the past, measured with `currentTime`) | same |
| 3 | the `postMessage` that answers a method call with a transfer list: `this.port.postMessage([messageId, result.value], result.transfer);` → `this.port.postMessage([messageId, result.value], result.transfer.filter(b => !(b instanceof SharedArrayBuffer))); // PATCH(session): SABs cannot be transferred` | `dropBuffers()` on SAB-backed chunks threw `DataCloneError` and never replied [RT §2.5 item 5]; with the filter it clears `audioBuffers`, resets `audioBuffersStart/End` to 0 and replies |
| 4 | the read loop in `process()`: `audioSamples += count;` (followed by `blockSamples += count;`) → `inputSamples += count; // PATCH(session): advance across addBuffers chunks` / `audioSamples = bufferEnd;` / `blockSamples += count;` | the unpatched loop throws `RangeError` when a read window spans two chunks; the patched loop returns the concatenated samples |
| 5 | the clock at the top of `process()`: `let outputTime = currentTime + this.outputLatencySeconds;` → a validated frame `clockFrame = round(currentTime·sampleRate)`, replaced by `this.sessionNextFrame` (last frame + quantum length) when it is behind it, then `outputTime = clockFrame/sampleRate + outputLatencySeconds` (marker `PATCH(session)`) | Chromium's worklet `currentTime` repeats the previous quantum's value while the main thread holds the graph lock, so the unpatched stretcher reads its input window one quantum early for that block and scatters click times by more than 20 ms under graph churn; without stale quanta the output is bit-identical |
| 6 | the filter of hunk 3: `typeof SharedArrayBuffer !== 'undefined' &&` before `b instanceof SharedArrayBuffer` | without cross-origin isolation the name does not exist, so `dropBuffers()` threw `ReferenceError` and never replied |
| 7 | the read loop in `process()`, after the samples of a chunk are copied into the block: an `Int16Array` chunk's samples are multiplied by 2/32767 (`PCM_SCALE`) | the stems stay in memory as int16 (§3.5); the scale is that of the `.s16` files, so the output equals that of float32 stems bit for bit (`engine-offline`) |

The result's SHA-256 is `db2a2576ab611569ac1edb9285b40dd28ccbe27185d3ac70bbfa01b95432da8f`. `js/engine/stretch-bank.js` loads the file as `STRETCH_URL` plus `?` and the first eight digits of that hash, and a unit test holds the two together. With the query new modules can never get an older stretcher from the browser's cache; without hunk 7 it would play int16 stems 16,384 times too loud. Today browsers check this file at every visit anyway: the four hours for which the live site lets them keep a script hold for `.js` and `.css`, not for `.mjs`. `AGENTS.md` (Publishing) has the step that ends them for all.

Tests drive the engine deterministically: they call `planner.tick(t)` for every 25 ms step of a planned timeline **before** rendering an `OfflineAudioContext`, collect the segments and clicks, then render (§13.4).

## 8. Follow mode

GF is the specification. This section fixes how it plugs into the app and resolves its open choices.

### 8.1 Data flow

```
instrument (mic/interface, getUserMedia, processing off) → makeInputChain → mono ─┐
engine.backingTap (master, mono) ───────────────────────────────────────────────┴→ session-capture (worklet)
   → SlotRing (SAB, frame-stamped) → follower-worker: Framer(hop 882, nfft 2048) → FeatureExtractor ×2
   → ActivityGate (bleed-aware) → FineTracker (OLTW) → CoarseTier (LOST-only) → FollowerUpdate (50 Hz)
   → main: follow-service → TempoController.onUpdate; engine tick → controller.command → rate / seek
```

The shared clock is the context frame counter: every capture slot carries `currentFrame`, and the worker derives `tCap` (window-start convention) in context seconds. The follower never reads `performance.now()` or `Date.now()`, so it can be replayed offline bit-for-bit [GF §1].

### 8.2 Reference features

Computed in stage B from `instrument44k` with the same `Framer` + `FeatureExtractor` code as the live path; because the AudioContext runs at 44.1 kHz (§0.2), no resampling is needed and the reference is valid for every session [GF §1]. Contents (format §4.4): `F` (D = 77 + 12 = 89 at 44.1 kHz), `active`, `lowres`, `onsetRaw`, and per bar `instrumentOnsetRate` and `instrumentActiveFrac`. Section starts (from `analysis.sections`) and cue targets are the coarse tier's candidates.

**Reference gate** (`refActivity`): a relative open/close hysteresis on `levelDb = 10·log10(ΣE)`, with the running peak `lp` starting at −20 dB, decaying as in GF §3 and never below −40 dB; open at `lp − 20`, close at `lp − 26`; **no** SIL_HOLD and no CONFIRM. Because the reference is offline, a song-relative floor is added: a frame is `active` only if the hysteresis is open **and** `levelDb > p95(levelDb over the whole stem) − 35 dB` (this keeps separation leakage in long passages without the part from reopening the gate once `lp` has decayed to its floor). `p95Db` is stored in the header. **`F` is zeroed on inactive frames**, and `lowres` is built from the gated `F`.

**One reference per instrument stem.** Stage B and `an/follower-ref` compute the reference from the job stem (§2.8) with `computeReference(instrumentMono, {…, stem})`, whose profile is `followProfile(stem)` (§8.3). The profile changes the reference gate (vocals open at lp − 30 and close at lp − 36; drums hold the gate open 0.5 s, on the hysteresis close and on the song-relative floor alike) and, for bass, F's onset part. Everything else follows the same recipe for every stem.

### 8.3 Constants (from GF, with the amendments marked ✱)

`frames(x) = Math.round(x · 50)` everywhere below (song seconds → reference frames).

| Item | Value | Source |
|---|---|---|
| Frame rate, hop, FFT | 50 fps, hop 882, NFFT 2048, Hann, power normalised to a full-scale sine (so a full-scale sine's **peak bin** reads 0 dB and `levelDb = 10·log10(ΣE)`, summed over the Hann main lobe, reads **+1.76 dB**; the gate is relative and every absolute threshold uses this same convention) | GF §2.1 |
| Bands | Dixon/MATCH map, 60 Hz–10 kHz, NB = 77 at 44.1 kHz | GF §2.1 |
| Onset feature | half-wave rectified Δlog10(band power + adaptive floor), scaled by the running p95 of ΣO over 500 frames, clipped at 16/NB per band. ✱ The p95 is taken over **filled entries only** (as the prototype did; GF's pseudocode over a zero-filled ring saturates every onset for the first ~10 s). ✱ The live extractors are created at `fol/init` and fed every captured frame (IDLE included), never reset by `fol/start` or a re-seed. ✱ At `fol/start` the live onset history is pre-seeded with the reference's `onsetRaw` over the ≤ 500 frames before `frames(x0)`, exactly its causal history (a window extended forward near a song start would hand the live side the scale of strums the reference has not reached) (log flux is gain-invariant, so the scales are comparable), so a run that starts mid-song, after a pause or a loop has the reference's scale at once. ✱ **Onset-scale floor:** the scale is max(p95, `onsetScaleFloor`), where the floor is `ONSET_FLOOR_FRAC` = 0.35 × the p95 of the reference's positive `onsetRaw` over reference-active frames, stored in the `.bin` header (§4.4) and given to the live extractor by the follower (`FeatureExtractor.setScaleFloor`). Without it, the first strums after a long tacet saturate every band (the p95 of a history of silence is the 1e-3 minimum) and the fine tier locks one bar ahead after a tacet intro. At 0.35 the floor does not act in steady playing | GF §2.1–2.2 |
| Chroma | 80 Hz–5 kHz, L2, weight 0.25. ✱ Level-relative: `log10(1 + 1e4 · P_c / Ppeak)`, where `Ppeak` is a running peak of the frame's total chroma power with the same decay as the onset floor's peak (with GF's absolute `log10(1 + 1e4·P)`, an interface-level guitar and a recording-level stem would never match) | GF §2.1 |
| Distance | L1 | GF §2.1 |
| Gate | open at lp − 20 dB, close at lp − 26 dB, SILENT after 300 ms, re-entry 3 of 4 frames, bleed-subtracted with `G[b]` and the RT delay; absolute floor noise + 6 dB. ✱ `G[b]` adapts slowly from reference-inactive, loud-backing frames (`adaptBleed`, §2.11) | GF §3 |
| OLTW | ±4 s window, all step weights 1, per-cell path length, `runV < 2`, output clamped to `[cur, cur+3]`, no movement on gated frames | GF §4.1–4.2 |
| Seeding | ✱ κ = **0.1**/frame (`FOLLOW.seedCost`; GF: 0.01), R = 2 s, SETTLE 1 s with prior λ = 0.05, σ = 0.35 beat, `jPred = jp + κ̂·Δi` (κ̂ from `fol/tempo`); every seed (run start and every re-entry) is GF's ±2 s seed column; re-entry seed `jp = frames(x_engine(tCap − RT))` with `x_engine` from `fol/timemap`. ✱ **Normalised routing** in the fine tier: between routes of different path length the DP keeps the lower D/Lp, so every cell's Lp belongs to the route its cost reports; on equal Lp (always true from a single origin) it is GF's min-D, bit for bit. GF's seed cost with min-D routing locks one bar ahead after re-entries, because a seed cell above the true position reaches the true diagonal with a shorter Lp | GF §4.3 |
| Edges ✱ | by `edge.kind` (below) | GF §6.1, §7.2 step 7 |
| Low-resolution features ✱ | exactly as below | GF §6.2 |
| Coarse tier | every 15 frames on the low-res features; acts only when LOST (details under "Relocking"); equivalence check; prefer the next linear occurrence. ✱ Relocations are turned into logged suggestions (`suppress`) for 8 bars after any committed edge (cue, improviser or seek), and while an improviser edge is pending | GF §6.2 |
| Confidence, LOST | GF §5.3 and §5.4 (a), (b); (c) implemented but logged only; the cause is reported as `lostCause`. ✱ `q = clamp(confQ0 − lEma/lMed, 0, 1)` with `FOLLOW.confQ0 = 1.75` (GF: 1.5, which keeps `c` below 0.5 on most accurately tracked frames) | GF §5 |
| Tempo adaptation | off (flag `tempoAdapt`) | GF §5.2 |

**Edges** (`Follower.edge(e)`, queued and applied at frame boundaries):

- **Navigation edges** (`again`, `next`, `previous`, `vamp`, `out`, `loop`, `improv`): the player follows the band through the jump, so the follower **transplants** its DP state. Position trigger: when `cur ≥ frames(e.cutX)`, `TRANSPLANT(Δ)` with `Δ = frames(e.landX) − frames(e.cutX)`; this keeps the player's overshoot past the bar line exactly once (GF §6.1's pseudocode adds `cur − frames(srcFrom)` on top of a `TRANSPLANT` that already does `cur += Δ`, which counts it twice). Time failsafe: if the trigger has not fired by `tCap ≥ e.tBar + RT + 0.5 beat` (the player is behind or silent), set `cur = frames(x_engine(tCap − RT))` (the position the band is at, as heard) with the DP column shifted by the same amount. `tBar` (the time the landing point is emitted) replaces GF's `engineOutputTime`; the clip's exit `tOut` is J later. In both cases the epoch advances (§8.4) and coarse relocations are suppressed for 8 bars.
- **Seeks** (`seek`): the band corrects itself; the player did not jump. **No transplant**: the follower's position is unchanged, and only the arrangement mapping switches (epoch++, §8.4) for frames with `tCap ≥ e.tBar + RT`. The step this causes in `arrSec` is added to `remapSec`.
- **End** (`end`): IDLE when `tCap ≥ e.tBar + RT`.

**Low-resolution features** (`buildLowres` for the reference, the same code incrementally for live): (1) start from the **gated** `F` (reference) or the live `F`; (2) smooth each dimension **causally** with the 30-tap window `w = hann(32)` without its two zero end points (normalised to sum 1), i.e. `G[i] = Σ_{k=0..29} w[k]·F[i − 29 + k]` with zeros before frame 0; (3) decimate by 15 at phase 14: low-res frame `m` is `G[15m + 14]` and covers frames `[15m − 15, 15m + 14]`; (4) normalise the onset part to sum 1 and scale it by 0.5, normalise the chroma part to unit L2 and scale it by 1.0; (5) a reference frame `j` maps to low-res frame `floor(j/15)`. Live low-res frames are emitted when `(i + 1) % 15 === 0`, where `i` is the live frame index counted from `fol/init` on the same 50 fps grid (each live low-res frame summarises the last 30 live frames; the candidate positions carry the mapping to reference low-res frames). The header records `lowresHop: 15, lowresWin: 30, lowresPhase: 14, causal: true`. A centred (non-causal) reference convolution would shift the reference by about one low-res frame relative to live, and candidates are not scored with ±2 shifts, so correct relocations would lose.

**Relocking.** A player who plays one of several parts in the reference stem can lock wrongly when the part stops resembling the stem (a drum break, a solo). These rules catch that; their constants are in `FOLLOW` and `COARSE`.
1. **Expected position.** A least-squares line through the fine tier's healthy TRACK positions of the last 8 s (at least 2 s of them; slope clamped to [0.75, 1.5]): a gate-open TRACK frame is healthy when the fine tier advanced 0.75–1.35 × the line's tempo over the last second and lies within ½ beat of the line. A fine tier that keeps a healthy rate away from the line is adopted (the line restarts from it) after 1 s within a beat, 4 s further away (a tempo change, a re-entry the extrapolation missed). Navigation transplants shift the line; a coarse relocation restarts it. `Follower.expectedX(t)` returns it (without a line: the last healthy position extrapolated at κ̂, else the silence ratio).
2. **LOST (b) is a drag.** Over the last second after the last seed the fine tier advanced less than max(0.25 s, 0.6 × the expected tempo) (GF: < 0.25 s). Correct tracking advances at 0.80–1.17 × the true rate over 1 s windows; a part the stem no longer resembles drags at 0.44–0.76 ×.
3. **LOST coasts.** In LOST the fine tier is re-seeded at the expected position (GF's seed column, κ 0.1) every second while it is more than a beat off it or dragging; the update reports the expected position; LOST clears after 1 s without a conflict with the fine tier advancing within a beat of the expected position. The coarse tier keeps evaluating (its 2 s wait counts from the last seed that was not such a re-seed).
4. **Cross-check (TRACK).** A gate-open TRACK position more than 2 beats from the expected position for 0.5 s, while a healthy position updated the line within the last 2.5 s, enters LOST (cause `b`, `fol/diag` reason `xcheck`): a rush or drag away from a fresh line is a wrong lock in the making. A 1-beat threshold re-seeds a correct fine tier onto a line that followed a gradual rush.
5. **SILENT re-entry without a timemap** seeds at the expected position, because a stall just before the silence biases the last open position. With a timemap it is the band's position.
6. **Coarse tier.** (a) Dense candidates: every reference low-res frame is a candidate start besides the section starts, with rel < 0.65 and 3 consistent evaluations (section starts keep 0.95 and 2). Section starts alone can relocate only 4–8 s after the player passed one. (b) Live low-res frames whose 30-frame window was mostly gate-closed are left out of every cost, and a cost needs 70% active frames, because a part's own gaps match silence elsewhere. (c) The equivalence check compares the two reference passages with the candidate's own cost (`refDist < rel · ci`; comparing with `ci` rejects every strong candidate, by the triangle inequality). (d) Inside an `inst` section every candidate needs the dense bar (rel < 0.65, 3 confirmations). The 8 bars after an edge and a pending improviser edge suppress relocations.

**Follower profiles per stem (D30).** The constants above are the **default profile**. Three stems override a few of them; the override travels in the reference header (`meta.profile`, §4.4), and the live follower reads it only from there, so live and reference always agree, also while Settings change under a running song. Profiles are keyed by the reference's stem, not by the instrument: keys (the `piano` stem) and SCNet's shared `other` use the default.

| Stem | Profile | Mechanism | Effect on the real song: profile, then default |
|---|---|---|---|
| guitar, piano, other | default | the constants above | — |
| bass | `onsetPow 0.15`, `coarseIncMinActive 0.7` | **Onset compression of F only:** c_b = o_b^0.15 with its own p95 history and floor (`onsetScaleFloorF`), and a trailing `onsetRawF` array in the `.bin` that pre-seeds the live compressed history at `fol/start`. The picker, the rates and the gate stay uncompressed, so `instrumentOnsetRate` keeps its meaning; tracking reads only F. **Coarse "incumbent hole" guard:** while less than 70% of the incumbent's own reference passage is active, a candidate counts as equivalent, so no relocation. | 91.5%, then 35.7% (the default loses the song) |
| drums | `gateHoldS 0.5`, `deadReckonOnsetMax 0.2` | **Gate hold** on the live gate and on `refActivity` (the gate otherwise closes between hits). **Dead reckoning** in the fine tier: in TRACK and SETTLE, a gated frame, or an open non-settling frame whose live onset sum is below 0.2, advances at the anchor tempo (`FineTracker.step(L, gateOpen, adv)`; the position is `max(cur, round(gPos))`, rounded, not floored); an informative open frame, a seed or a transplant ends the run. Never in LOST. | 99.0%, then 88.3% |
| vocals | `gateOpenDb −30`, `gateCloseDb −36`, `liveLpFloorDb −30` | A wider gate on both sides for soft syllables and phrase tails; the live level floor is raised to −30 dB so the gate's absolute opening level stays at −60 dB. | 98.9%, then 97.0% |

The last column is the share of a full-song drift take within 100 ms, followed offline against the separated HTDemucs stem of one licensed multitrack (180 BPM rock). Other tempi and styles may need profile changes (§14.1, §14.4); `tools/run-realsong-tests.mjs` measures them again.

- **Applied with setters only.** `LiveFrontEnd.applyProfile` sets the onset exponent, the gate levels, the hold and the live lp floor on the persistent front end, without a rebuild. Every `fol/load`, `fol/init`, gap restart and `fol/replay` builds a new Follower, which applies its reference's profile, so a guitar reference after a bass one runs exactly the default. Snapshots record `profileId`; restoring into another profile throws.
- **Why per stem.** Applying the vocal gate or the drum hold to guitar makes a one-part take clearly worse. Rejected variants: a 4096-point FFT for bass (a front-end rebuild and new framing); chroma weight 0 for drums; a keys gate of −25/−31 dB; a global `onsetPow`, which helps guitar but changes every guitar reference (§14.4 item 4).
- **Keys** have no measured profile: on the real song the piano stem holds almost none of the keys part, so keys are blocked there (`part-missing`, §8.6).

### 8.4 Arrangement time on the follower side

The follower reports `arrSec`, using the run start and the edges it has crossed (its `epoch`):

```
epoch 0:   arrSec = a0 + (refSec − x0)
epoch k:   arrSec = edge_k.aCut + (refSec − edge_k.landX)       (aCut = arrangement position of the point at which edge k lands)
```

All controller errors are computed in arrangement seconds, so the gap between "the engine jumped" and "the follower crossed the edge" never shows up as a large error [GF §7.1]. For a navigation edge the transplant moves `refSec` by the jump, so `arrSec` stays continuous. For a seek `refSec` does not move, so `arrSec` steps by the size of the correction at the remap; that step is the point (the error disappears), and it is accumulated in `remapSec` so the controller's tempo regression can remove it (§8.5).

### 8.5 Controller (`TempoController`, called from every engine tick)

[GF §7.2] core law exactly: knob f ∈ [0, 1] (default 0.6; UI "The band", from "Leads" to "Follows"), `τ_κ = 20 − 17.5f`, `τ_lead = 15 + 105f`, `H = 8 − 7f` beats, `δ = 40 − 25f` ms, `Δκmax = 0.05 + 0.20f`; slew ≤ 0.2/s; κ̂ held in SILENT/LOST for 8 s then relaxed to κ_ref. The amendments below are checked by the controller simulation (`controller-sim.test.mjs`); constants in `CONTROL`.

1. **Relative rate limits.** `r ∈ tickCtx.rateLimits = [max(0.5, 0.75·κ_ref), min(1.5, 1.5·κ_ref)]` (§7.4), and κ̂ stays within `κ_ref ± Δκmax` as in GF.
2. **Tempo regression across seeks.** `κ_meas` is the least-squares slope of `(tCap, arrSec − remapSec)` over TRACK/SETTLE updates in `[tCap − 4 s, tCap − 0.5 s]` with ≥ 2 s of points: GF's definition plus the remap correction, so a seek does not shift κ_meas. Updates of any c count (`kappaMinConf` 0): GF's c ≥ 0.5 gate freezes κ̂ in choruses, where c is low while the position is accurate. A step > 0.2 s in arrSec − remapSec restarts the regression.
3. **Gating and probation.** The phase error `e`, the bias estimator and the spiral guard use **TRACK** updates only. Outside TRACK (SETTLE, SILENT, LOST, IDLE), or when the latest update is more than 100 ms old, the command is `rate = clamp(κ̂)` with no phase correction and no seek. (In a tacet `refSec` freezes while `tCap` advances, so an ungated `e` would pass −1 beat after about one beat and trigger a backward seek.) The phase correction and the κ̂ update weight by max(c, `trackConfFloor` = 1), the floor ramping from 0 to 1 over a 4 s probation after the follower (re)enters TRACK, because c can sit at 0.1–0.45 for 10–20 s while the position is accurate. During probation there are no seeks, |e − b| > 1 beat is held, and |e − b| > ½ bar sets a suspected wrong lock ("band leads"), which ends when |e − b| < ½ beat or after 4 s of plausible positions within ½ bar.
4. **Seeks** (`{deltaS, quantize}` → `engine.requestSeek`, §7.4), only when all hold: state TRACK; c ≥ 0.5; `tickCtx.navPending` false; no seek in the last `lockout` (until the previous seek's remap has been applied by the follower, plus 2 beats; follow-service calls `onSeekApplied()` on the first update whose `remapSec` changed); and either |e| ≥ ½ beat for ≥ 2 beats, or |e| ≥ 1 beat, or `|r_cmd − κ̂| > 0.15` for ≥ 1 beat. **|deltaS| is capped at 1 bar.** Quantise to the next beat (f ≥ 0.5) or downbeat (f < 0.5); drums use the `duck` policy (§7.3). If |e| stays > 1 bar for more than 2 beats in TRACK, the controller treats the player as having left the band's place: **"band leads"** (hold κ̂ as in LOST, relaxing to κ_ref after 8 s, no seeks; the κ_meas regression is cleared when it ends) until |e| < ½ bar again; large relocations are never chased with seeks (following a player's own section jumps is out of scope, §14.2; pedals cover it).
5. **Bias estimator.** Real players anticipate the beat (negative mean asynchrony), and the reference player's own offset and attack differences add to it. A constant phase offset acts like an RT error, which makes tempo spiral. The controller therefore learns `b = LP(e)` over TRACK updates (one-pole, τ = 25 s, clamped to ±60 ms) and subtracts it from `e` before the dead-band: `e' = e − b`.
   - It learns only on ticks with c ≥ 0.5, |e| < ½ beat and no seek lockout, weighted by tempo agreement 1 − |κ_meas − κ̂|/tol (tol 0.01 for the first 10 s of learning, then 0.005), with a warm start (τ = clamp(learned seconds, 1, 25); a stored bias ≠ 0 is trusted at τ = 25 s). An unweighted LP(e) would absorb the phase lag of a player who is changing tempo.
   - What is saved per calibration key as the instrument's `biasMs` when follow is turned off (§10.1) is `storedBiasS`: the mean of e over settled TRACK ticks only (after probation, c ≥ 0.5, |κ_meas − κ̂| ≤ 0.005, e − b inside the dead-band, no lockout), offered after ≥ 20 s of such ticks, else nothing is saved. The operational `b` of an open-loop take whose tempo never stops changing reaches its limit and must not become the next start value.
6. **Spiral guard.** Fires when |mean e′| > 25 ms over the last 20 s of TRACK ticks (≥ 90% coverage) **and** the least-squares slope of κ̂ over the last 60 s (≥ 40 s of history) exceeds **0.025 per minute** in the direction that sign(mean e′) would drive it (0.01 per minute fires on stubborn players with an exact RT). Action: freeze κ̂ for 10 s, halve f for the rest of the run, and raise "Tempo is drifting: check the latency calibration". **Armed** only with the bias estimator off, or with an `estimate` calibration once |b| has reached ±60 ms: with a measured calibration and the estimator on it would fire on an accelerating player. Item 10 covers that configuration.
7. **Knob with the estimator on.** A stubborn player is pulled less, and an open-loop player off κ_ref keeps a larger phase error, because b saturates at 60 ms. GF's knob numbers hold with the estimator off.
8. **Refused seeks.** The engine does not report a refused `requestSeek` (nav-pending, too-late, budget), so the lockout also ends 2 bars + 1.5 s + RT after the request when no remap arrives; `onSeekRefused()` (called on `edge-cancelled` of the controller's own seek) shortens it to 2 beats.
9. **Resumed runs.** `newRun({kappa, resume: true})` marks a run in which follow was switched back on mid-run and the follower was seeded at the player's extrapolated position (§8.6). The band ran at κ_ref while follow was off, so the error the first lock shows is the band's: once that lock has held `resumeSeekAfterS` (1 s) in TRACK with c ≥ 0.5 and |e − b| ≥ `resumeSeekMinS` (0.1 s), the controller requests one seek of e − b inside the probation (lockout, quantisation and the one-bar cap as for any seek). The probation's other guards run first, and the chance ends when that first lock leaves TRACK or its probation elapses, however its ticks were spent.
10. **Latency guard** (`#latencyCheck`, constants `latency*` in `CONTROL`), for a measured round trip with the estimator on. Evidence: |b| ≥ 45 ms for 30 s (beyond the anticipation the estimator is for; measured from when b first crossed 45 ms, `bigBiasSince`, which non-TRACK gaps do not reset), the mean e′ over the last 20 s beyond 25 ms with the sign of b, and κ̂'s least-squares slope over the last 30 s (≥ 25 s of history) beyond 0.025 per minute the same way, all together for 15 s. A player who accelerates on their own moves κ̂ too, but the estimator does not learn their lag (item 5), so b stays small; a steady open-loop player off κ_ref can pin b (item 7), but κ̂ then settles. It fires once per follow session: b takes the window's mean e (the offset, up to ±300 ms, which stays the estimator's range until `reset()` or a different round trip in `setLatency`), f is halved, `diag.latency` (with `diag.spiral`) makes follow-service show `FOLLOW_TEXT.latency`, and `storedBiasS` is null. In simulation it fires about 49 s into a run with an RT error of +120 ms or more. **Open:** a calibrated round trip that is too *short*, the sign of "wired calibration, then Bluetooth", slows the band down and is mostly missed, because band and player separate in tempo at once and the weighting of item 5 keeps b near 0. The output check (§8.6) is the defence for that case.
11. **Bias per instrument (D33).** The learned bias is saved and read for the player's instrument, `Calibration.parts[instrument].biasMs` (0 = nothing learned, the warm start). Follow mode passes `setLatency({…, biasS: partCalibration(cal, instrument).biasMs / 1000})` at the start and calls `saveBias(ms, instrument)` when it switches off (§10.1).

Latency inputs: `RT_eff = RT_cal + engineOffset + o_feel − b_alg` [GF §7.2, §8]:

| Term | Source |
|---|---|
| `RT_cal` | loopback calibration through the same input device (`measureRoundTrip`, median of 5) [IN §9] |
| `engineOffset` | difference between a sweep played through a Signalsmith node at rate 1 and the plain buffer measurement (expected ≈ 0; measured with the round trip, §10.1) [GF §8] |
| `o_feel` | user offset, −50…+50 ms (Settings / bench) |
| `b_alg` | follower bias measured on bench takes (default 0) |
| `b` (online) | item 5 above, subtracted from `e` rather than from RT so that it adapts during a run |

### 8.6 Wiring and preconditions (`follow-service.js`)

Follow mode runs only when all of these hold. The switch is disabled, and `#follow-warning` says why, unless what is missing can be asked for (`store.follow.startable`): the permission everywhere, and on phones and tablets the measurement (the guided setup below). The player's instrument is `session.instrument`, else the normalized setting, else guitar; a run records it.

1. A song is open, `analysis.stageB === 'done'`, the part is not missing from its stem, and a follower reference exists for `(44100, FEATURE_VERSION, modelId, stem)`, `stem` the session's `instrumentStem` (repair on open fills these in when possible, §2.10).
2. Input permission was granted and an input device/channel is chosen (`ctx.services.input`). The first tap on the switch asks for the permission, as "Allow audio input" does, then checks the other conditions; a refusal switches it back with one sentence (`store.follow.denied`). Leaving the Play view before the answer ends it: `closeSetup()`. The input that was opened decides the other conditions, because another one is opened when the saved one is gone.
3. A `Calibration` exists for the input and output in use (§10.1) with `method !== 'estimate'`, or the user chose the browser's estimate. GF §7.3 shows a 30 ms error makes tempo spiral, so the estimate path shows a persistent warning. After a restart of the audio (`EV.AUDIO_LIFE` with `restarted`) a stored measurement counts only as an estimate, with the warning `restarted`, until it is made again.
4. `outputLooksBluetooth(ctx)` is not `true`. It is `null` until at least 1 s of audio has been output (`outputLatency` is 0 before that), so it is checked at every `playing` transport and after every `EV.SINK_CHANGED`, and retried every 1.1 s while it is null, up to 5 times per trigger; if it turns `true` while follow is on, follow switches off with `FOLLOW_TEXT.bluetooth` [GF §8]. Phones have such delays without Bluetooth, so there `outputDelay()` decides: a measurement made at this delay (±30 ms) settles it; without one, more than 120 ms refuses (`bluetooth`) and more than 60 ms only warns (`delay`).
5. **Guide track.** With follow on and `settings.headphones` false, the instrument stem is force-muted (§2.10 mixer view): the follower's reference played through speakers into a mic would make the follower report the band's own position, and `e` would go to 0 while the player is ignored. With headphones the guide may be unmuted.

`check()` tests them in this order: no song, loading, a song without its stems (`mix-only`) or bars (`no-bars`), analysis, **`part-missing`** (`partMissing(analysis.intensity, session.instrumentStem)`; unknown presence does not block), the reference (`no-reference`, or `no-analysis` while the session is busy repairing), input, permission, calibration, Bluetooth, output.

**Guided setup** (`setup.js`, `#follow-setup`). On a phone or tablet without a calibration for this input and output, the switch opens it in the Follow mode card, with the band paused and the microphone open: headphones ("Go on without headphones" is possible), 2 s of silence (`measureRoom()`), then the round trip through the air on input 1 (`measure({method: 'acoustic'})`), and Follow mode starts. "Use the estimate" ends it at any step with `useEstimate()`. An error stays above the step's text, and the step can be repeated. "Not now", the switch, Play, a song change and leaving the Play view close it and release the microphone. The warnings that a measurement solves have a button to it there, where a computer shows the link to the Test bench; the texts leave the Test bench out.

**Enable sequence:** `wake()` of the context, which may sleep after a pause → `ctx.services.input.openChain` → `createCapture({instrument: mono, backingTap: engine.backingTap})` → `fol/init` → `fol/load` with `paths(songId).followerRef(SAMPLE_RATE, modelId, session.instrumentStem)` → `fol/configure` with `followConfigureArgs(cal, headphones, {instrument, channel: store.input.channel})` (again on a headphones change and a new calibration while running) → controller `reset({kappa: κ_ref})`, `setLatency({…, biasS})` → `engine.setRateSource(controller…)`. Engine events are forwarded: `run-start` → `fol/start`, `timemap` → `fol/timemap`, `edge-committed` → `fol/edge`, pause/stop → `fol/stop`; the controller's κ̂ goes to `fol/tempo` at 10 Hz. Disabling calls `engine.setRateSource(null)` (the engine slews back to κ_ref) and saves the learned bias. Headphones set `bleedG = null`. Bleed, noise floor and bias are the player's instrument's own, and nothing falls back to guitar's measurement: a DI guitar's near-zero bleed would make the gate take the band for a singer.

The UI shows: state ("Listening", "Locked on", "Lost you: holding tempo", "Waiting for you", "Waiting for the microphone"), the player's tempo (`κ̂ × localBpm`), position ("Bar 12.3"), confidence meter and input level meter.

**Behaviour while following.**
- **User seeks**: a committed `seek` edge that is not the controller's own (matched on landX − cutX = the pending deltaS) goes to the follower as kind `next`, so it transplants; the controller's own seeks go as `seek` (remap).
- **Synthetic start** (follow switched on while playing, sent with the current `timemap`): when follow ran in the same run less than 15 s ago with no committed edge since, the seed is the **player's** extrapolated position, x0 = last locked refSec + κ·(t − tCap) with κ = κ_meas at that lock (when defined and within Δκmax of κ̂, else κ̂), tStart = t − RT, and κ̂ starts at κ; this is a resumed run (§8.5 item 9). Otherwise it seeds at the band's position `engine.xAtT(t)`/`aPlanAt(t)`, t = `ac.currentTime` (the `fol/start` emission convention). `follow.lastStart` carries `resume`.
- **A silent microphone** (`store.input.silent`: a call muted or ended the track, or the system stopped the audio) holds the follower at once: `fol/stop`, no run, and the rate source returns the κ̂ of that moment, so the band keeps its tempo without a time limit. The warning is `interrupted`. When sound can come in again and the band is still playing, the follower joins the run with a synthetic start; otherwise the next Play starts a run. When the track is still silent at a Play, the microphone is opened again: at once after `ended`, after 3 s of `muted` (`MUTED_MS`). If that fails, Follow mode switches off with `mic-lost`. An interface that is not connected is not a failure: the follower waits until it is back. `ended` and `muted` come before `stopped` in `silent`, because a Play that wakes the context itself starts the run before `EV.AUDIO_LIFE` says so.
- **Follow switches itself off** on a song close or switch, a restart of the audio, a regrid that reloads the engine (session `analysis` event with `engine: true`), `EV.SINK_CHANGED`, a change of the selected input, an instrument change, or the calibration disappearing for the current key. The first reason wins, because an output change also re-keys the calibration. A changed calibration or feel offset while running is applied at once (`setLatency`, and `fol/configure` with only the changed fields).
- **Fixed-rate takes** own the follower worker while they record (`fol/init` is refused then), so `enable()` refuses with `FOLLOW_TEXT.takeRecording`, and a teardown sends `fol/stop` only for a run whose `fol/init` succeeded.
- **A test instrument must keep rendering while Follow mode is off.** An `AudioBufferSourceNode` reached only by the capture stalls its playhead then; the follow spec keeps it rendered through an `AnalyserNode`. A real input does not stall.
- **Output check.** The calibration key holds the chosen output, but "System default" stays `sinkId ''` when the system's default output changes. `settings-view.js` `applyOutputSetting` switches the running context when `settings.sinkId` changes (a device that cannot be opened is reported and the setting goes back), and the key uses the context's own `sinkId` once it exists. follow-service compares the calibration's `outputLatency` (±30 ms, `OUTPUT_LATENCY_TOL_S` of `calibrate.js`) and `outputLabel` with the output in use (`outputMismatch`, pure) at every `playing`, `EV.SINK_CHANGED`, calibration change and `devicechange` (and 1.5 s after it), once the output's delay can be trusted. A mismatch makes follow mode unavailable with `FOLLOW_TEXT['output-changed']` and switches it off while it runs; the notice clears when the calibrated output is back. Unknown values (a delay of 0, no name) never count.
- **Time maps.** Engine `timemap` events reach the follower through `TimemapTrimmer` (exported by follow-service, also used by fixed-rate takes): only the suffix from the first piece the follower does not already hold (same line to 1 ns, same end), nothing when unchanged, and the last piece alone when the map ends before the follower's (planned pieces dropped: its merge removes them as the whole message would). The follower's merge rule leaves it with the same x(t) and a(t), and live and replay apply the same messages. Without it a take's control log grows by tens of megabytes per minute (§10.2).
- **`FOLLOW_TEXT.latency`** is the warning when the latency guard fires (§8.5 item 10); a later spiral tick does not replace it.

**Texts per instrument (D31, D33).**
- **Warnings** are joined with a space: `estimate`, and the non-blocking **`bleed-unmeasured`** when the instrument is vocals or drums (`MIC_INSTRUMENTS`), headphones are off and `partCalibration(cal, instrument, store.input.channel).bleedG` is null. Without a bleed term a vocal mic's gate stays open on the band. On phones and tablets without headphones every instrument gets **`speaker`** instead: the speaker is nearer to the microphone than the player.
- `followText(code, instrument)`: `'no-reference'` names the part (`PART_NOUNS`), `'part-missing'` the part's stem label (`INSTRUMENT_LABELS`), `'bleed-unmeasured'` has a vocal and a drum text; every other code is `FOLLOW_TEXT`'s. `refresh()` also republishes when only the reason text changes.
- Input failures show in `#follow-warning`, not through the announcer; `inputErrorText()` in `js/audio/input-service.js` words them for this card and the latency card.
- **Changing the instrument while Follow mode runs** switches it off with the `'instrument-changed'` notice, also for SCNet guitar ↔ keys, where the song does not reopen. That notice is followed by the new part's own warnings, joined with a space, so a singer or drummer on speakers sees the bleed advice before switching on again; every other notice hides the availability warning, and the next enable clears it. When Follow mode is off, a change only re-checks.

## 9. Navigation, cues and light improvisation

### 9.1 Cue vocabulary and semantics

Cues come from `FootswitchManager` (`EV.CUE`), the on-screen Cues card, or keys bound as cues. `CueEvent.time` is the moment of the press, also where the cue goes out later: a finger on a cue button gives it on release (§2.12). `CueRouter` turns the navigation cues into engine edges; **the transport cues (`start-stop`, `count-in`, `tap-tempo`) belong to `SongSession` in every state and the router ignores them**. "Next bar line" always means `engine.earliestCutBar(...)`: the first bar line whose clip entry is still at least `L_sched + 0.03 s` away. Counting the crossfade and the clip entry margin `J`, a cue needs about **0.43 s** of lead before a bar line at rate 1 with a 30 ms crossfade (≈ 0.52 s with 120 ms) to land on it (§7.3); `#cue-status` shows "lands at bar N" as soon as a cue is queued.

**Late-cue policy** (`again`, `next`, `out`). The *intended* bar line is the first bar line after the press, in heard time (`CueEvent.time` mapped to context time with `engine.contextTimeAt()` (§7.7), then to song time through the TimeMap). If the intended bar line is no longer reachable and the press came less than one beat before it, the router cuts at the next reachable bar line instead and lands `(cutBar − intendedBar)` bars into the target (for example one bar into the chorus), so the band arrives where a player who changed on time already is. Presses earlier than one beat before the intended bar line are not late. `previous` and `vamp` have no late variant.

| Cue | Phase | Behaviour |
|---|---|---|
| `again` | tap | Repeat the current section: edge from the current section's end bar line to its start. Each extra tap queues one more repeat (max 4). If the section end is already committed, jump at the next bar line back to the start of the section that just ended. Quality from `jump.againQ`. |
| `next` | tap | Leave the current section at the next bar line (or the next 4-bar phrase boundary when `settings.nextQuantize === 'phrase'`) and land on the start of the following section. If that bar line is the section end anyway, nothing changes ("Already going to Chorus 2"). Quality from `jump.nextQ`. |
| `previous` | tap | At the next bar line, jump to the start of the current section if more than 2 bars have played, else to the start of the previous section. |
| `vamp` | hold-start / hold-end; a tap toggles (bindings learned as tap, a pedal that types its key in one go, and the on-screen button, which is always a toggle with `aria-pressed`) | Loop the current bar group of `settings.vampBars` bars (1, 2 or 4; groups aligned to the section start). The loop edge is re-requested every pass while held (or toggled on). On release (or toggle off) the current pass finishes and playback continues. Quality from `jump.vampQ[n]`. |
| `out` | tap | At the next bar line (or phrase boundary), jump to the start of the outro (the last section labelled `outro`, else the last section, else the last 2 bars) [ANA §5.4]. If already in the outro: "end now", i.e. a 2-beat master fade starting at the next downbeat, then stop. |
| `start-stop` | tap | Session. Play (with count-in if enabled) or pause. |
| `tap-tempo` | tap | Session. Stopped: three or more taps set `tempoPct` from the median inter-tap interval relative to the local BPM at the start position. Playing with follow off: nudges `tempoPct` toward the tapped tempo. Ignored in follow mode. In a song without bars (§2.10) it only says why. |
| `count-in` | tap | Session. Toggle the song's count-in. |

Rules shared by every cue:

- Explicit cues are always allowed, whatever the jump quality; quality only picks the crossfade (§9.2).
- A new navigation cue (`again`, `next`, `previous`, `out`) cancels earlier queued navigation edges that have not been committed. `vamp` coexists with them only if its loop ends before their cut point.
- Every queued edge is shown on the sections strip (`data-queued` on the target section) and in `#cue-status` ("Next: Chorus 2 at bar 33"), and announced once.
- Committed edges are forwarded to the follower (`fol/edge`), which transplants its alignment state when it crosses them (§8.3 "Edges").
- While a navigation edge is pending, the controller does not seek (§7.4), so a correction can never cancel a cue; a cue superseded by another cue is announced.

**Router details.**
- **"lands at bar N"**: N = the cut bar line + 1 in 1-based display ("Bar 1.1" convention). Announcements read "Next: Chorus 2 at bar N"; `#cue-status` reads "Next: Chorus 2, lands at bar N"; a late landing reads "Chorus 2, bar 2".
- **Late cues**: the intended line is the section end for `again` and the phrase boundary in phrase mode; the late variant cuts at the next reachable **bar** line. An unreachable press more than a beat early (a delayed cue): `next` and `out` move to the reachable line (in phrase mode, the boundary at or after it) and land on the target start, becoming "Already going to …" when that line is the section end or the outro start; `again` lands on the section start. A late landing may run into the section after the target. A press while a committed jump has not been heard yet is planned from that jump's landing, without the late variant.
- **`previous`** counts "more than 2 bars played" at the cut bar line (cut − section start > 2).
- **Vamp**: when the current group's end is out of reach, the next group is vamped (no late variant); groups are cut short at the section end; a vamp keeps its `n` when the setting changes mid-vamp; a tap while on toggles off, even when a hold started it; a refused next pass ends the vamp and says so.
- **Coexistence**: a navigation cue while vamping replaces the vamp unless the vamp's loop ends strictly before the cue's cut; then the cue stays a normal `ready` edge through every vamp pass and fires after the vamp ends (§7.4). An "Already going to …" no-op counts as a cue at the section boundary. Turning a vamp on cancels queued navigation whose cut is not after its loop end.
- **`again`** allows at most 4 passes in all (queued plus in flight); an `again` in another section replaces the old one. **`out` "end now"** is an `end` edge at the next reachable bar line with a fade of 2 × `beatLenAt` song seconds.
- **Cues without a song are silent** (nothing announced; `cue-rejected` still goes on the bus). While stopped or paused the message is "Cues work while the song plays."
- A queued edge that the planner cancels `too-late` (a main-thread stall) is re-queued at the reachable line with the late landing ("Next moved: …"). Superseded announcements name the jump: "X was replaced by Y", Y = the cue name, "the section loop", "an improvised jump", "a seek", "the ending" or "another jump".
- Cue edges use the fixed §9.2 tiers (30/60/120 ms); `settings.defaultXfadeMs` stays the planner default for loops and seeks.

### 9.2 Edge quality and transition policy (`xfadeFor`)

`q = Dseam/τ` from the jump graph [ANA §5.3]; `q = 1` when the graph is missing.

| q | Crossfade | Stem policy |
|---|---|---|
| ≤ 0.5 ("seamless") | 30 ms | all `xfade` |
| ≤ 1 ("good") | 60 ms | all `xfade` |
| > 1 (explicit cues only) | 120 ms | `drums: 'duck'` (§7.3: drums ramp out before the cut over up to one beat and re-enter on the landing downbeat), others `xfade` |
| `Infinity` (forbidden by a hard rule) | explicit cues still allowed with the > 1 policy; automatic moves (loops, improviser) never use it | — |

With a jump graph, a seam the graph does not list gets `q = Q_UNLISTED = 1.5` (explicit tier), because the graph lists every seam with q ≤ 1 (up to four per cut bar); `q = 1` only when the analysis has no graph. On `basic` most seams are q > 1 or ∞ (the vocal phrase rule), so cues there need about 0.52 s of lead (explicit tier) and the improviser never moves.

### 9.3 Footswitch layer

[IN §7] is the design, with the §2.12 changes: six sources (keyboard and on-screen always on; Web MIDI, Web Bluetooth BLE-MIDI, WebHID, WebUSB opt-in from the Footswitch view, each request call made first in its click handler), debounce 25 ms (none for a finger on a cue button), hold threshold 450 ms only for bindings that have both a tap and a hold cue (the hold-only `V` → vamp fires `hold-start` on the press itself; the same on another key waits 40 ms, §2.12), learn mode ("Press and release the pedal for NEXT"; Esc cancels, Tab still moves focus; latching pedals detected after 1.5 s without release, for MIDI CC/PC, HID and USB only), bindings in `localStorage` (`session.footswitch.v1`), stuck holds released on blur, visibility change and device disconnect. MIDI permission is restored silently on load when already granted; HID/USB grants via `getDevices()`; Bluetooth needs a "Reconnect «name»" click on every page load because `getDevices()` is still behind a flag [IN §3]. Keyboard-emulating pedals work through `keydown` with no connection step [IN §6]; with a finger as the main pointer the arrows, which most of them type, are bound from the start (§11.4). WebUSB is a low-priority "advanced" source for vendor-class DIY devices [IN §5].

The rules for long-press cues, learning, screen bindings, open dialogs and the manager's `change` event follow the §2.12 table. The keyboard defaults (§11.4) and on-screen buttons must make every cue usable without a pedal.

### 9.4 Light improvisation rules (`Improviser`, off by default)

The improviser runs only when "Improvise (light arrangement changes)" (`#improvise`) is on. It decides at `bar-ahead` events (a bar line 0.5–0.6 s ahead), only at section ends or 4-bar phrase boundaries, and never while an explicit cue is pending or within 8 bars after one. Every decision is logged (bench) and shown in `#cue-status` ("Band: repeating the solo section").

| Rule | Condition | Action | Limits |
|---|---|---|---|
| R1 Extend the solo | The current section is labelled `inst` (or, for any label except `unknown`, its mean `activeFrac` ≥ 0.8 and its mean `onsetRate` is in the song's top quartile) and, in its last bar, the player is active with intensity ≥ 0.7, follower state TRACK, or LOST with `lostCause === 'a'` | `again` for the section (or its last 4-bar phrase if the section is > 8 bars) | ≤ 2 extensions per section occurrence; only edges with q ≤ 1 |
| R2 Wait for the player | Follow mode is on; the next section expects the instrument (`activeFrac` ≥ 0.5 in its first bar); **the reference is also active in the last 2 bars of the current section** (`activeFrac` ≥ 0.5 in both, i.e. the player dropped out where the recording plays); and the player has been SILENT for the whole of those 2 bars | vamp the last 2 bars until the gate opens, then continue at the next bar line | ≤ 4 passes, q ≤ 1; never when the reference itself is silent there (a tacet intro → verse entry is normal, not waiting) |
| R3 Intensity layering | `intensityFollow` on | per-bar stem gain targets from §9.5, applied at bar lines with ½-bar ramps | never below the §9.5 floors |
| R4 Variety and continuity | always | never take the same automatic edge twice in a row; prefer landing on section or phrase starts; never jump inside a vocal phrase (hard rule from the graph) | — |

No generative audio: the improviser only chooses among existing bars and stem gains. While an improviser edge is pending and for 8 bars after it, the follower turns coarse relocations into suggestions (§8.3), so a player who did not expect the repeat cannot drag the band away from the improviser's choice; the controller's seek cap (§8.5) adds a second guard.

**Rule details.**
- **R1**: "top quartile" = section mean ≥ the 75th percentile **and** > the median of the playing bars' rates; "intensity ≥ 0.7 in its last bar" = I at the decision; "active" = ≥ 50% of the last bar's follower updates gate-open and not SILENT; occurrence = until the played bar leaves the section. **Landing order** for sections longer than 8 bars: the last phrase start (counted from the section start) with ≥ 4 bars left first, then the other phrase starts with a whole phrase left, closest to the end first, then those with only 2–3 bars left (12-bar solo: 20→16, then 20→12).
- **R1 against the I scale**: the `loud` term (§9.5) centres normal playing at I ≈ 0.5, so I ≥ 0.7 needs about +5 dB above the player's usual level at the recording's density, or +3 to +4 dB together with clearly denser playing in the solo's last bars. A threshold of 0.65 would accept +3 dB alone.
- **R2**: "SILENT through both bars" = no confirmed-active update since the start of bar E−2 as heard (+ RT, + 0.1 s), the latest update SILENT, and update coverage of the whole window; release = the first update with the gate open and not SILENT; "continue at the next bar line" = at E (a one-bar skip E−1 → E is a hard-rule ∞ seam); passes are re-requested at each `bar-ahead` of E.
- **R3 runs independently of `#improvise`**: it follows its own switch `#intensity-follow` (Stems card) and needs Follow mode running, and goes back to 0 dB at the next bar line otherwise (at once on pause or stop; over 0.5 s when a new analysis arrives mid-song). "Switched off → no decisions" therefore holds for R1 and R2. "Follow my intensity" is its own user-visible control, separate from "Improvise (light arrangement changes)".
- **R4**: an R2 vamp's passes are one decision; automatic moves also need a jump graph (`hasJump`).
- **Decision points**: R1 and R2 act at section ends only (no rule acts at a bare phrase boundary); the previous bar must have been played straight through, so no decision is made at the first line after a start, seek or landing. "Within 8 bars after an explicit cue" = fewer than 8 bar lines after the explicit edge's landing; every bar line seen while `store.cues` has entries or the section loop is on, and every navigation cue press, restarts the count; `loop` counts as explicit, controller and user seeks do not.
- **Slow tempo**: an edge needs 0.23 + (X + J)/rate s of lead and `bar-ahead` gives 0.575–0.6 s, so automatic moves work down to rate ≈ 0.6 with a 30 ms seam (≈ 0.67 for 60 ms); below that the engine refuses `too-late`, which is logged, and no late variant is tried.

**R1 per player (D34).** R1 depends on the player's stem (`R1_POLICY`, §2.13); R2 and R3 do not.

| Player’s stem | R1 | Why |
|---|---|---|
| drums | off: no section qualifies | a drummer’s end-of-section fill is the cue to move on, not to repeat the section |
| vocals | only sections labelled `inst` (no rate branch) | a surprise repeat of a sung section forces the singer to repeat lyrics |
| guitar, bass, piano, other | `inst`, or the activity and onset-rate branch | — |

R1's and R2's rates are the player's part's own (`navRates`), null when the part's rates are missing or the part is absent from its stem (then R1 acts by label only and R2 is off).

### 9.5 Intensity following (`IntensityFollower`)

Inputs at 10 Hz from `ctx.services.follow.onLevel` (`fol/level`): the bleed-subtracted level (`FollowLevel.gateDb`; `levelDb` is the raw input level), `onsetRate` (the shared `onsets.js` picker over the last 2 s of gate-open live frames) and the gate state. Reference: the `onsetRate` and `activeFrac` of the player's stem (`navRates`, §2.10), computed by the same picker on the reference (§8.2), and the bar levels. Constants in `INTENSITY`.

```
recent    = 80th percentile of gate-open gateDb over the last bar
contour   = 0.5 · (reference instrument bar level − its median), from analysis.intensity.barDb[instrument],
            compensated by −10·log10(activeFrac); 0 where the reference does not play or barDb is missing
usual     = median over the last 16 gate-open bars of (bar p80 − contour); bars > 3 dB from it are left out
            unless 16 come in a row (then re-anchored)
loud      = smoothstep(−9, +9, recent − contour − usual)              0.5 until 2 gate-open bars are known
refShape  = (refRate / refMed) averaged over the live 2 s window; refMed over bars where the reference plays
            (rate > 0, activity ≥ 0.5); shape 1 where the reference is tacet; rates floored at 0.5/s
liveScale = median over the last 8 gate-open bars (≥ 50% gate-open samples) of Σ onsetRate / Σ refShape
dense     = clamp(onsetRate / (liveScale · refShape), 0, 2) / 2       0.5 until 2 bars are known, and without
            reference rates (then refShape = 1 and liveScale is the plain median of the live rate)
I_raw = 0.6·loud + 0.4·dense (gate open; held otherwise); I = EMA with a span of 2 bars (α = 2/(N + 1) per sample)
level: enter low < 0.35, leave at ≥ 0.40; enter high > 0.70, leave at ≤ 0.65; one step per bar line
gains (dB, relative to the user's mix):  low  → drums −9, bass −3, piano −2, other −2, guitar −2, vocals 0
                                         mid  → 0 everywhere
                                         high → drums +1, bass +1, others 0
```

- The instrument stem is never touched. Changes apply only at bar lines, ramped over half a bar, at most one level step per bar, never below the floors (−9 dB drums, −4 dB others). `#band-intensity` shows `I`.
- `loud` is relative to the player's usual level, not to the running peak `lp`: steady strumming sits just below `lp`, so a term like `smoothstep(lp − 18, lp − 3, level)` reads "high" all the time.
- `dense` is live-relative, because the live and reference onset rates are not comparable in absolute terms: strummed bars give a live rate 2.5–3.5× the reference's. With `liveScale` over the reference's shape, a player who follows the recording reads `dense` = 0.5 in every section.
- `liveScale` has **no outlier rule**: one would hold a playing-technique change for 8–16 bars. A density change lasting 5 bars or more is absorbed. A level change shows at the 2nd bar line after the player changes. Right after a jump, `dense` can saturate to 1 for about 2 s, because the reference window is taken in song coordinates across the jump.

**Intensity per player.** The reference rate and the contour come from the player's stem (§2.10), and `gainsFor` skips the player's own stem, so each player's table is the one above without their row (pinned in `intensity-follow.test.mjs`):

| Player | Follow profile | R1 (§9.4) | Gains, low | Gains, high | Advice |
|---|---|---|---|---|---|
| Guitarist | default | `inst` or by rate | drums −9, bass −3, piano −2, other −2, vocals 0 | drums +1, bass +1 | — |
| Bassist | bass | `inst` or by rate | drums −9, piano/other/guitar −2, vocals 0 | drums +1 | — |
| Keys player | default | `inst` or by rate | drums −9, bass −3, other/guitar −2, vocals 0 | drums +1, bass +1 | the empty-part note and `part-missing` on songs whose keys HTDemucs did not put in piano |
| Singer | vocals | `inst` sections only | drums −9, bass −3, others −2 | drums +1, bass +1 | headphones, or a measured bleed for the vocal mic |
| Drummer | drums | off | bass −3, piano/other/guitar −2, vocals 0 | bass +1 | headphones, or a measured bleed for the drum mics |

## 10. Test bench

### 10.1 Latency calibration

[IN §9] is the algorithm: exponential sweep (100 Hz–8 kHz, 0.5 s), recorder worklet on an input chain built from the **same device and MediaStream** as following (`ctx.services.input.openChain(ctx, {channel: loopChannel})`), GCC-PHAT-β (β = 0.7) with parabolic refinement, 5 runs, PSR ≥ 3, median and MAD. The chain's channel is the one carrying the loopback, chosen in `#latency-channel` and stored as `Calibration.loopChannel`: input 2 for the cable method (the guitar stays on input 1, which is what Follow uses), input 1 for the acoustic method; a change of `#latency-method` sets it. Without a calibration the card starts with the acoustic method on phones and tablets and with the cable elsewhere. Routing choices in order of preference: cable loopback to input 2, acoustic (mic), uncalibrated estimate (`baseLatency + outputLatency + track.stats.latency`), each stored with its `method`. There is no tap-along method: the online bias estimator (§8.5) absorbs the player's own timing offset.

Additional steps:

1. **Engine offset** [GF §8]: the same sweep played through a Signalsmith node at rate 1 (scheduled with `output = S/sr`); `engineOffsetMs = RT_stretch − RT_buffer`. Expected ≈ 0 ms; a non-zero value is added to `RT_eff`. Measured: +0.94 ms (DEFAULT_CONFIG, rate 1). `measure()` runs the buffer sweeps and then the stretch sweeps (one click, ≈ 16 s). The calibration stretcher is a seventh Signalsmith node per AudioContext, created on first use and never discarded (like the engine's six, §2.10); it costs an idle node's CPU for the page's lifetime.
2. **Bleed gain** [GF §3.1]: unless "I use headphones" is ticked, play the song's backing for 5 s while the player stays quiet; `fol/estimate-bleed` returns `G[b] = 1.5 × median(E_live/E_back(delayed))` and the noise floor. With headphones `measureRoom()` measures only the noise floor, from 2 s of silence, before the sweeps, unless Follow mode is on or the band plays; a floor that has no calibration yet waits for the next one of the same input. It lets the gate stay shut on the noise of the room: in the self-test's simulated takes with noise at 20 dB below the guitar, 41 to 82% of the positions are within 100 ms without it and 79 to 99.8% with it; at 30 dB and more it changes nothing (`follower-selftest.test.mjs`).
3. Results are stored per `calibrationKey` in `localStorage` and shown in the bench (`#rtt`, `#rtt-reported` = `baseLatency + outputLatency` for comparison, `#rtt-spread`).
4. **Learned bias**: when follow mode is switched off, follow-service saves the controller's learned bias for the current key and the player's instrument (`ctx.services.calibration.saveBias`); a new loopback measurement keeps it; `#calibration-status` shows it.

`measure()` and `useEstimate()` add `outputLabel` (the output's name from `enumerateDevices`: the context's `sinkId` entry, or Chrome's "Default - …" entry for the default output; '' when the browser does not say) to the Calibration, and the key uses the AudioContext's own `sinkId` once the context exists (the Settings value only before that). `ctx.services.calibration.currentOutputLabel()` gives the name now; follow-service's output check (§8.6) uses both.

**An output without a name.** Safari has no `setSinkId()`, and Android calls its only output "Default". There the key also has `route`: the label that the browser gives, `outputLatency` rounded to 10 ms, and on Android the setting `audioBuffer`. The latency moves by some milliseconds from one start to the next, so `findCalibration()` does not need the same step: it takes the record of this input and render size whose latency is nearest, at most 30 ms away, whose label does not contradict, and whose `audioBuffer` is the same. Before audio has played the latency is not known and excludes nothing. A new measurement takes the place of the record that was in use.

**Interruptions.** A job claims `holdAwake('calibration')`. When the input falls silent (`store.input.silent`) while one runs, it stops, says "The measurement was interrupted and does not count. Measure again." and stores nothing. After `EV.AUDIO_LIFE` with `restarted` every stored record gets `restarted: true` and counts only as an estimate (§8.6), because the system may have chosen other buffers; the mark outlives a reload.

**Bleed, noise floor and bias per instrument (D33).**
- **Slots.** Each instrument uses `Calibration.parts[instrument] = {bleedG, noiseFloorDb, channel, biasMs}`, and its bleed and noise floor are used only on the input channel they were measured on. The calibration key has no channel, so without slots a guitar DI on input 1 (G ≈ 0) and a vocal mic on input 2 would share one estimate, and a stored guitar bias would hold back a singer's warm start. `partCalibration`, `partPatch` and `followConfigureArgs` (§2.14) read and write the slots.
- **Step 2** is per instrument: `estimateBleed({seconds, signal, instrument})` (the instrument defaults to the open song's, else the setting, else guitar) stores `partPatch(stored, instrument, {bleedG, noiseFloorDb, channel: store.input.channel ?? null})`. It refuses, before anything plays or is stored, an instrument whose stem is not the stem the open song mutes (`engine.mixer.instrumentStem`): "The open song mutes the Vocals stem, not your bass part: the bleed test needs your own part muted." Parts that share the muted stem are measured (guitar and keys on a 4-stem song); with no song published (`latency-offline.html`) any separation model's stem counts. The prompt is `bleedPrompt(instrument, seconds)`, and the result message names the part and the input channel.
- **Step 4** saves the instrument's bias as `parts[instrument].biasMs` (0 = nothing learned, the warm start).
- **`#calibration-status`** = `statusText(cal, headphones, instrument, channel)`, which names the part and the input channel of the bleed (`'sum'` reads "on both inputs"). The card re-renders on a new instrument setting and on `store.song`.
- Voice processing stays off for every input.

### 10.2 Recording a take

A take stores everything needed to re-score it with newer follower code [GF §9.1]:

- `mic.f32`, `back.f32` (mono float32 at 44.1 kHz, written by the follower worker from the SlotRing; gaps written as zeros so sample `n` is context frame `firstFrame + n`) and `meta.json` (`{takeId, songId, createdAt, mode: 'fixed'|'follow', rate0, calibration, sampleRate, firstFrame, frames, gaps, settings, appVersion}`);
- `engine.json` (every segment sent and every edge, from `engine.log`), `follower.json` (every `FollowerUpdate`), `control.json` (every control message the follower applied, `{frame, op, args}`: `start`, `timemap`, `tempo`, `edge`, `configure`, `stop`), `controller.json` (per tick `{t, κ̂, e, b, r}`), `cues.json` (`{tCtx, cue, edgeId}`), `score.json` (metrics).

Replay feeds `mic.f32`/`back.f32` and applies each `control.json` entry at its frame, so a replay with the same code reproduces the live `follower.json` exactly; two replays are always identical.

Modes: **fixed rate** (follow off, `rate0` ∈ {0.9, 1.0, 1.1}; the default bench mode, which gives ground truth) and **follow** (closed loop).

**Take details.**
- **`control.json` is packed** (`meta.controlLog.packing = 'timemap-pieces-v1'`): a `timemap` entry may carry `args.packed`, literal XSegments plus `{r, n}` references into the previous `timemap` of the same run. Lossless. Read it only through `unpackControl`. The follower worker keeps every control message of a take in memory, so the forwarders send only the changed part of each time map (`TimemapTrimmer`, §8.6), which keeps the log below about 1 MB per minute; `meta.controlLog` has `bytes` (the unpacked log's JSON size, what the worker held), `bytesPerMinute` and `timemapPieces`.
- **Fixed-mode takes run the follower themselves**: input chain, capture, `fol/init`, `fol/load`, `fol/configure` and `fol/tempo {kappaHat: rate0}`; they forward `run-start`, `timemap` and committed edges as follow-service does (a user `seek` goes as `next`), set `rate0` through `session.setTempo` and restore the tempo afterwards. `controller.json` is `[]` in fixed mode; in follow mode each tick is `{t, kappaHat, e, b, r, rate, rCmd, c, mode, seek, bandLeads}` from `follow.onControl`.
- **TakeMeta** adds `complete`, `title`, `refModelId`, `refStem`, `featureVersion`, `followerGrid`, `headphones`, `stateFile`, `context` (start/stop context times, render quantum, latencies), `follower {relocations, diag}`, `audio {underrunEvents, underrunDurationS, droppedSlots, gaps, gapFrames, processorErrors}` and `controlLog`; `rate0` in follow mode is κ_ref at the start. `meta.json` is written first with `complete: false`, so deleting the song removes a take even if the page dies mid-take.
- **An interruption ends a take.** When the microphone or the audio stops (`store.input.silent`), the take stops there, `meta.invalid` is `'interrupted'`, "The take was interrupted and does not count." is announced and its row in the Results says "(interrupted)". The screen stays on during a take (`holdAwake('take')`).
- **Takes stop on their own** one round trip + 0.3 s + the stretcher latency after the song ends, and when follow switches off during a follow take.
- **`engine.json`** holds the log entries of the take window plus 5 s before it (`segments`, `edges`, `clicks`, the clips those segments use, `resets`), the XSegments the engine published (`xsegs`, merged with the follower's replace rule), `runs`, `latencyS` and `tempoPct`.

**Takes follow the player's part (D35).**
- **Reference.** A take uses the session's `instrumentStem` (instrument = `session.instrument`, else guitar). `prepare()` refuses with `part-missing` when `partMissing(session.analysis.intensity, stem)`, then needs `findFollowerRef(manifest.followerRefs, modelId, stem)` (`no-reference`, naming the part). Both checks come from `partOfSession(session)`.
- **`TakeMeta.refModelId` and `refStem`** name the reference the take ran against; `replay.js` and the silver truth read it through them.
- **`meta.settings`** is the Settings snapshot (at the start, and again at the stop) with `instrument` set to the instrument the take ran with whenever the two differ, because the instrument can change during a recording take. After a guitar ↔ keys switch on SCNet a fixed-rate take carries on; after any other switch, and for a Follow take after any switch, the take ends there and the rest is lost (§14.4 item 7). The Results list labels a take with its own instrument ("Title (Bass)").
- **Silver truth** (`scoreParts`) computes the live features with the reference's profile (`ref.meta.profile`). It fails for a real **bass** take with either profile, because `silverGt`'s subsequence DTW degenerates there, so a follow-mode bass take gets a meaningless score; fixed-rate bass takes use the exact engine truth (§14.4 item 12).

### 10.3 Ground truth and metrics

Ground truth [GF §9.2]: fixed-rate takes `g(tCap) = a_engine(tCap − RT)` (±35 ms human asynchrony noted in the report), offline banded DTW "silver" truth for free-tempo takes, exact truth for synthetic warps. Metrics [GF §9.3], all implemented in `js/bench/metrics.js`:

| Metric | Definition |
|---|---|
| Alignment error | median, mean (AAE), p95, signed bias (→ `b_alg`), % ≤ 50 ms / 100 ms / 1 beat, Matchmaker ladder 50/100/500/1000/2000 ms, AAE/MAE excluding > 2 s with the excluded share as "lost rate"; gate-open frames only |
| Beat-unit error | tolerances 0.05/0.1/0.3/0.5/1/2 beats |
| Time to recover | after each cue or jump: first time from which \|e\| ≤ 1 beat holds for 2 s (also the ≤ 100 ms version); landing error at the first downbeat |
| False relocations per hour | coarse relocations or seeks on takes without jumps |
| Tempo error | median \|κ̂ − κ_gt\| %, RMS, lag (cross-correlation), settling time to 2% after steps |
| Closed-loop asynchrony | `A_n = tCap_n − t_emit(g(tCap_n)) − RT` per live onset: median \|A\|, mean, % ≤ 30 / 50 ms |
| Controller health | rate jitter (std of Δr per 100 ms), seeks per minute, κ̂ drift over 2 min, time with c = 0 |
| Latency | RT median and spread; difference from `outputLatency + baseLatency` |
| Audio health | `playbackStats` underruns during the take; dropped capture slots (`DROPPED`) |

The fixed-rate truth includes the engine offset: g(tCap) = a_engine(tCap − RT − engineOffset) (`truthDelayS(cal)`). The silver truth is `silverGt` (§2.14), valid for takes without jumps.

### 10.4 Self-tests

| Tier | What | Where |
|---|---|---|
| A | Follower on deterministic Karplus-Strong fixtures (steady, drift, step +15%, jump cued/uncued, bleed-estimated and headphone variants) with GF §10.1 thresholds; controller closed-loop simulation | Node: `test/unit/follower-selftest.test.mjs`, `controller-sim.test.mjs` |
| B | The real separated guitar stem of a synthetic test song (the reference) against a **live signal re-rendered from the truth guitar stem** (`$S/testsongs/basic/stems/guitar.wav`, not the separated stem, so it is not a near-identity case), warped through Signalsmith offline (drift, step, and jump in a cued variant, where the follower gets the `JumpEdge`s that `renderWarped` returns, and an uncued variant, where it gets none), corrupted (tanh, tilt EQ, −4 dB, noise −50 dBFS) and mixed with bleed: the other truth stems warped identically, delayed by a known `rtFrames` = 2,646 (60 ms) and at −20 dB; the gate gets that `rtFrames` and `G` from `estimateBleedGain` on the first 5 s. Ground truth is equivalence-aware (`syntheticGt` with the truth form: repeated sections' bars are equivalent). Streamed through the follower modules; report-only [GF §10.2] | Browser: `test/browser/follower-tierB.html` |
| Separation | iSTFT exactness, GPU vs CPU parity, optional full-graph parity, RTF benchmark [SEP §3 self-tests, §9.1] | Browser: `test/browser/separation.html`, also from the bench UI |
| Engine | offline render of time maps with jumps, loops and rate changes, measuring alignment and splice cleanliness, and of a test song from float32 and from int16 stems; real-time playback, song switching and a 30 s six-node run without underruns | Browser: `test/browser/engine-offline.html`, `specs/engine-realtime.spec.mjs` |
| Soak | 60 s at full load: six stretchers, capture worklet, follower worker and an import separating in the background, asserting no audio underruns | Browser: `specs/soak.spec.mjs` |
| Loopback | simulated round trip through a `DelayNode` in an `OfflineAudioContext` | Browser: `test/browser/latency-offline.html` |

**Tier B details.**
- Curves are GF Tier A's applied to song beats: drift 1.0 → 1.12 (beats 32–64) → 0.90 (64–96), held, back to 1.0 by beat 144; step +15% from beat 48; jump: 1.05 after beat 40, then an `again` from bar 20 back to bar 12. `bleed` is the backing tap (the other stems warped, undelayed); the mic gets the driven, tilted (low shelf +3 dB at 400 Hz, high shelf −4 dB at 3 kHz), −4 dB guitar and the backing at −20 dB, **both one round trip late**, plus −50 dBFS noise, so the truth is x = w(t − RT − offset). A jump is a jump of the input position (Signalsmith seeks smoothly; no crossfade clip). The follower gets a timemap for drift, step and the cued jump (with the `JumpEdge` 1 s before its bar line), nothing for the uncued jump. The stretcher offset is measured with the calibration sweep, not the stem.
- **`bleedFrom`.** `'start'` estimates the bleed on the first `TIER_B.calibS` (5 s) of the mic itself, which is far too high when the part plays in those seconds, as most parts do. `'muted'` runs `estimateBleed` on `mutedMic` over the same window, an exact instrument-muted mic built from the render's own delayed bleed and its seeded noise: 10^(bleedDb/20)·bleed[i − rtFrames] + noise[i] (noise alone before `rtFrames`), computed in float32 like the render graph. `tierB` estimates once per render; each variant's `bleed` carries `from`. The optional second argument `{measureStretchOffset, renderWarped, streamFollower}` replaces the Web Audio steps and the follower run, so `tierB` runs in Node.
- `test/browser/follower-tierB.html` uses `'start'`, since its guitar is silent there. **In-app Tier B** (`bench-view.js`, through `runSelftest(ctx, 'tier-b')`) uses the player's stem as the live part and its reference, with `bleedFrom: 'muted'`. It refuses like a take (`partOfSession`) and returns the text as `refused`. No browser spec runs it; `warp-render.test.mjs` covers its refusals and the reference it reads.

**Soak windows.** A0 (20 s, report-only) covers a play started during the device's first-use GPU/CPU parity check; windows A, B (import churn) and C (60 s each) are asserted (0 underruns, 0 dropped slots). The parity check's WASM reference run can underrun (§14.1).

## 11. User interface

### 11.1 Screens

Session Musician is the first tab of the host page, `<wa-tab-group id="tabs" activation="manual">` (AGENTS.md "Tabs and the URL"). Its UI is built from upstream Web Awesome components, layout and typography utility classes and design tokens; the few rules the kit does not cover are in §11.5.

**Tab, hash and title.** The host's `tabs.js` owns all three. Session's routes are `#session` (the default view) and `#session/<view>`. Foreign hashes (`#main-content`, anything else) are ignored and never rewritten; an empty hash at load, or reached by Back, is the default route. With a mouse, tab and view picks use `history.replaceState`; only real fragment links (`<a href="#session/library">` in `#play-empty`, `<a href="#session/bench">` in `#follow-warning`) add history entries. On a touch screen every pick adds one (§15.12). The title reads `<View> · Session Musician · Equalization Rocks!` while the hash names a route; Session never writes `document.title`. After the skip link the hash is `#main-content`, so a reload before the next pick opens the default tab.

**Start.** The panel holds `#session-root` with the line "Starting Session Musician…". The host's `app.js` imports `js/boot.js` the first time the route's tab is `session`; the gate (§11.3) and `mountSession()` run inside the panel (§2.4). A visitor whose hash names Signal Chain or the Mixer loads no Session code.

**Views.** A nested `<wa-tab-group id="session-views" activation="manual">` with the tabs Songs, Play, Footswitch and Test bench. Each panel holds the class-less `<section id="library|play|footswitch|bench">` with an inner `wa-stack`. The router sets both `#session-views.active` and each section's `hidden` (the adapter rule: shown only while the Session Musician tab is selected and it is the showing view), so every reader of `section.hidden` stops on the host tabs too. Settings opens from a button row above the views; "About and credits" (`<wa-details id="about">`, with the CC BY 4.0 attribution for LinkSeg) closes the app, on a touch screen not while Play shows a song (§15.7).

| View (hash) | Cards (`wa-card`) |
|---|---|
| Songs (`#session/library`) | Your songs (what waits for a tap, filter, table with Play/Resume/Save as file/Delete in the second column, Add a song with a native file input and the selected instrument, storage meter; the whole card is the drop target), then running import jobs and song files |
| Play (`#session/play`) | Left: Transport (timeline canvas, position slider, buttons, sections strip), Cues, "Tempo, count-in and loop" (with the beat grid tools, the keyboard shortcuts and what the cues do in closed `wa-details`). Right: Stems, Follow mode |
| Footswitch (`#session/footswitch`) | Set up a pedal (while a finger is the main pointer), Connect a pedal, Devices (with the raw input monitor in a closed `wa-details`), Pedal mapping |
| Test bench (`#session/bench`) | Latency calibration, Record a take, Results, and a closed "Developer tools" `wa-details` with the Self-tests card |
| Dialogs (`wa-dialog`, body level) | Settings, Confirm, Error |

Layout of Play: `#play-main` is a `wa-flank:end` whose children are `#play-left` and `#play-right`. The right column has a fixed size and drops below the left one when that would get less than 55% of the row (§11.5 rule 4). On a touch screen the Cues card is a dock at the bottom of the window (§15.7).

**Landmarks and headings.** The host header is the banner and `<main id="main-content">` around `#tabs` the main landmark; there is no contentinfo. The song filter is in a `<search>`, the sections strip is `<nav aria-label="Song sections">`. The brand is the page `<h1>`; view titles are `<h2 id="<view>-title" tabindex="-1">`, card titles `<h3>` in the card's header slot, dialog titles come from the dialog's `label`.

**Focus.** After a route change caused by the user, the URL or code (not at load), the router moves focus to the showing view's heading once its panel has rendered. A focused `wa-tab` swallows Space, Home and End, so without the move the transport keys would be dead. This also holds for the first activation, when the router joins after the tab was picked. Signal Chain and the Mixer keep focus on their tab.

**Page-level pieces.** `#announcer` (a visually hidden `<output>`) and the three dialogs live in `#session-overlays` at body level, outside `<wa-page>`: an inactive tab panel is `display: none` and `aria-hidden`, which would silence a live region, and a `wa-dialog` inside it is suspended. So an import that finishes is announced, and a fatal error shows, on any tab. `#alerts` is the first child of `#app`; `#debug-overlay` its last.

**Leaving the tab** (`js/ui/leave.js`). Each step in its own `try`: a take cancelled first (one that is still starting is aborted before it can open the microphone or start playback), pause (the position is kept; `stop()` would rewind; a play or seek restart that is still starting is cancelled too), Follow mode off (the input stream stops), a footswitch learn cancelled, a calibration cancelled, Settings and Confirm closed (Error stays), held cue keys released, and 2 s later the AudioContext suspended, after which no touch in another tab wakes it. Returning wakes the context and skips the steps of the leave not yet run, so nothing the user starts after coming back is cancelled; nothing restarts by itself. A non-fatal error raised while another tab is selected (a background import that fails) is also announced, because its alert sits in the hidden panel. Imports and analysis keep running, footswitch devices stay connected and the lock is kept. Shortcuts and cue keys do nothing on the host tabs, and hardware cues are dropped there (§11.4).

### 11.2 Element id contract (`index.html` holds all of it; views bind to it)

Rules: the markup is static, in `#tpl-session` and `#tpl-session-gate`; no view builds markup with `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `DOMParser` or `setHTML`. Repeated rows come from `<template>`s inside `#tpl-session` (cloned, filled with `textContent` and component properties); row templates hold no ids, and the binding view assigns unique ids when cloning. Every feature's card starts `hidden` and its owner's `mount()` un-hides it. `hidden` is used only on `wa-*` hosts and on class-less native elements that are not `button`, `label`, `summary` or `input[type=file|range]`; a group that needs a layout class and `hidden` gets a class-less wrapper (`#mixer-footer`, `#band-intensity-row`, `#gate-get-browser-row`). Delegated selectors name the tag (`closest('wa-button[data-action]')`). No `type="submit"` button exists. `index-contract.test.mjs`, `dom-rules.test.mjs` and `shell.spec.mjs` enforce these rules.

**Web Awesome adapter.** `js/ui/wa.js` is the one module that knows how a component differs from the native control it replaced: a `wa-switch` reports `checked` (its `value` is always `'on'`); a `wa-select` ignores `<option>` children (use `setOptions`) and reads `null` with nothing selected; a `wa-slider` value must sit on its step grid; a `wa-number-input` value is a string after typing and is not clamped; a `wa-input` reads `null` until typed in; a `wa-radio-group` holds the `name` and the value; a `wa-progress-bar` counts 0 to 100 (`setProgress(bar, 0..1 or null)`); a `wa-button`'s `disabled` is not reflected, and `loading` swallows clicks. ARIA on a host does not reach the inner control, and `aria-describedby`/`aria-labelledby` cannot cross the shadow boundary: `setInnerAria()` sets attributes on the inner control (and keeps them across re-renders; a `wa-button` that gains an `href` replaces its inner `<button>` with an `<a>`, and the attributes follow). The inner input of a `wa-checkbox` or `wa-switch` carries a fixed `aria-describedby="hint"` that points at its hint slot; a control that gets an `aria-description` and leaves the slot empty also passes `'aria-describedby': null`, or Chrome reads the empty reference and drops the description (the Stems mute box and `#follow-toggle`). Key hints are declared as `data-aria-keyshortcuts` on the host and applied by `applyInnerAria(root)`. A control's name and help text are its `label` and `hint`; a label that must not show uses `class="wa-visually-hidden-label"`; live `<output>` readouts sit beside the control.

| Area | Ids and hooks | Bound by |
|---|---|---|
| Shell | `#session-root`, `#session-loading`, `#session-overlays`, `#announcer`, `#tpl-session`, `#tpl-session-gate`, `#session-dialogs`, `#app` (`data-wa-preload` lists the tags that occur only in row templates or are made by JS), `#session-views` | host `app.js`, `boot.js`, `router.js` |
| Gate | `#gate` (`wa-callout`), `#gate-title` (`h2`), `#gate-reason`, `#gate-other-tabs`, `#gate-missing` (in a `wa-details`), `#gate-get-browser-row` (class-less wrapper) around `#gate-get-browser` (Get Chrome / Get Edge link buttons), `wa-button[data-action]` `take-over` and `reload`, each in a class-less wrapper | `boot.js` |
| Global | `#alerts` (`wa-callout[role=alert]` cards), `#mini-play` (`wa-button`, hidden), `#open-settings` (`data-dialog="open settings"`), `#about`, `#debug-overlay` (`<pre hidden>`) | `errors.js`, `play-view.js` (`#mini-play`, overlay), `settings-view.js` |
| Songs | `#library-title`; `#library-card` (the drop target too), `#import-form`, `#song-file` (native `<input type="file">`, no `multiple`), `#song-file-help`, `#import-instrument`; `#import-jobs` + `#tpl-import-job` (`wa-card` with an `h3` holding `cite[data-field=title]`, `li[data-stage=hash\|decode\|model\|separate\|analyze-a\|analyze-b\|save]` (the §5.1 stage ids, in order) each with `[data-field=label]`, `[data-field=state]` and a `wa-progress-bar`, then `[data-field=question\|note\|keep-open\|error]`, and `wa-button[data-action=go-on\|cancel-import]`); `#library-continue` (class-less wrapper) + `#tpl-library-continue` (`[data-field=text]`, `wa-button[data-action=continue\|discard]`); `#library-list-title`, `#library-filter` (`wa-input` in `<search>`); `#library-table` (with explicit table roles, because the cells stack on a phone), `#library-rows` + `#tpl-library-row` (`[data-field=title\|length\|tempo\|stems\|size]`, a `wa-button-group` of `wa-button[data-action=open\|resume\|save-file\|delete]`); `#library-empty`; `#storage-use` (`meter.level.level-row`), `#storage-use-label`, `#storage-use-text`, `#storage-advice` | `library-view.js` |
| Play: header | `#play-title`, `#play-song-title`, `#play-empty` (shown with no song), `#play-status` (`<output>`), `#play-main` with exactly `#play-left`, `#play-right` | `play-view.js` |
| Play: Transport | `#transport`; `#timeline` (canvas), `#chord-strip`, `#position` (`wa-slider`), `#position-readout`; `#bar-steps` with `#bar-back`, `#bar-forward`; `#play-pause`, `#stop`, `#to-start` (`wa-button`); `#quick-keys` with `#loop-here`, `#part-mute` and `wa-button[data-cue=previous\|tap-tempo]`; `#song-sections` (nav), `#section-list` (ol) + `#tpl-section-item` (a `wa-button[data-section]` with a `wa-tooltip`; the current one `aria-current` on its inner button, the queued one `data-queued`) | `play-view.js` |
| Play: Tempo, count-in and loop | `#practice`, `#practice-title`; `#transport-settings` with `#tempo` (`wa-slider`), `#tempo-readout`, `#tempo-warning` (in the slider's hint slot), `#tempo-steps` with `wa-button[data-tempo=-5\|-1\|1\|5]`, `#count-in` (`wa-switch`), `#count-in-bars`, `#loop` (`wa-switch`), `#loop-from`, `#loop-to` (`wa-select`); `#grid-tools` (`wa-details`) with `wa-button[data-grid=double\|half\|shift-back\|shift-forward]`, `#meter-select`, `#grid-uncertain` | `play-view.js`, `grid-tools.js` |
| Play: Stems | `#stems-ready` (`wa-callout` with "Load them", first in the view), `#mixer-card` (title "Stems"), `#mix-only-note`, `#stems` (form; the host's Mixer panel holds `#mx-root`, so no route hash such as `#mixer` names an element and the browser never scrolls to one), `#mixer-rows` + `#tpl-mixer-row` (`th[data-field=name]`, `wa-checkbox[name=mute]` and `wa-checkbox[name=solo]` with visually hidden slot labels, `wa-slider[name=vol]` + `output`, `meter.level.level-row`); `#mixer-footer` (class-less wrapper, gets `slot="footer"` when shown) with `#improvise` and `#intensity-follow` (`wa-switch`) and `#band-intensity-row` around `#band-intensity-label` and `#band-intensity`; `mixer-view.js` makes `#mix-part-mark` and `#mix-guide-hint` at run time | `mixer-view.js` (footer: `improviser.js`) |
| Play: Follow mode | `#follow` (title "Follow mode"), `#follow-form`, `#follow-toggle` (`wa-switch`), `#headphones` (`wa-switch`), `#allow-input`, `#input-device`, `#input-channel`, `#input-level-label`, `#input-level`, `#follow-lead`, `#follow-state`, `#follow-tempo`, `#follow-position`, `#follow-confidence`, `#follow-warning` (`wa-callout`, hidden, its two paragraphs in a `wa-stack` `<div>`) with `#follow-warning-text` and `#follow-bench-link` (a link to `#session/bench`); on phones and tablets `#follow-setup` (`wa-callout`, hidden, with `wa-button[data-setup=step\|speaker\|estimate\|close]`), a `wa-button[data-setup=open]` in the warning, and `#follow-update-ios` | `follow-view.js` |
| Play: Cues | `#cues`, `#cue-play` (Play again, for fingers), `#cue-buttons` with `wa-button[data-cue=again\|next\|vamp\|out]` (size `xl`; Vamp's pressed state on its inner button), `#cue-status` (`<output>`; its owner sets `aria-live="off"`: the router announces through `#announcer`) | `cues-view.js` (`#cue-play`: `play-view.js`) |
| Footswitch | `#footswitch-title`; `#pedal-setup` (hidden; its `<output>` is the live line); `#connect` with `wa-button[data-connect=midi\|ble-midi\|hid\|usb]`, `#reconnect-ble` (hidden), `#midi-why`, `#ble-why`, `#hid-why`, `#usb-why`, `p[data-missing]` (hidden); `#devices-card`, `#devices-rows` + `#tpl-device-row`, `#raw-monitor-scroller` around `#raw-monitor` (`<ol>`, last 20 messages in `<samp>`); `#mapping-card`, `#mapping`, `#mapping-rows` + `#tpl-mapping-row` (`th[data-field=cue]`, `[data-field=binding]`, `wa-button[data-learn]`, `wa-button[data-clear]`, `wa-select[name=action]`); `#arrow-preset`; `#hold-ms` | `footswitch-view.js` |
| Bench: latency | `#bench-top`, `#latency-card`, `#latency-allow-input`, `#latency-input`, `#latency-channel`, `#latency-method`, `#measure-latency`, `#rtt`, `#rtt-reported`, `#rtt-spread`, `#engine-offset`, `#measure-bleed`, `#bleed-why`, `#latency-offset`, `#use-estimate`, `#calibration-status` | `calibration-flow.js` |
| Bench: takes | `#take-card`, `#take-form` (`#take-song`, `#take-mode` (`wa-radio-group` fixed/follow), `#take-rate`, `#take-record`), `#take-progress` (`wa-progress-bar`), `#take-readout`; `#results-card`, `#error-plot`, `#results-rows` + `#tpl-result-row`, `#result-detail` (`<dl>`) | `bench-view.js` |
| Bench: self-tests | `#developer-tools` (`wa-details`), `#selftests`, `wa-button[data-selftest=benchmark\|istft\|gpu-vs-cpu\|full-parity\|tier-b]`, `#selftest-rows` + `#tpl-selftest-row`, `#rung-times` | `bench-view.js` |
| Settings | `#settings` (`wa-dialog`), `#settings-form` with fields named `instrument`, `sinkId` (`#output-device`), `clickVolume` (`#click-volume`), `countIn`, `countInBars` (`#default-count-in-bars`), `vampBars`, `nextQuantize`, `defaultXfadeMs` (`#default-xfade`), `pauseSeparationWhilePlaying` (in `#performance-settings`, which phones and tablets do not have: there `limits.whilePlaying` decides), `letterShortcuts` (under the Keyboard heading), and in a closed "Advanced" `wa-details` `modelPolicy` (`wa-radio-group` auto/htdemucs6s/scnet4), `renderSize` (default/64, hint "Applies after a reload."), `wa-button[data-action=reload]` (hidden until a reload-only setting changed) and `debugOverlay`; a "Storage" `wa-details` with `#settings-storage-label`, `#settings-storage`, `#settings-storage-text` and `wa-button[data-action=clear-cache]`; `#steady-audio` (`audioBuffer`, shown on Android), and under the heading "This device" `#this-device`, `#restart-audio` and `#copy-report`, each button beside its `output` (§15.12); footer `wa-button[data-choice]` | `settings-view.js` |
| Confirm / error | `#confirm-dialog` (`#confirm-body`, footer `wa-button[data-choice=cancel\|ok]`), `#error-dialog` (`#error-body`; "Close" and "Reload the page") | `modal.js`, `errors.js` |

Statuses in the tables (stems, devices, takes, self-tests) are `wa-tag`s.

**Required attributes** (`index.html` writes them; bound code reads them, never assumes others):

| Element | Attributes |
|---|---|
| `#tempo` | `wa-slider min=50 max=150 step=1 value=100` |
| `#count-in-bars` | `wa-select` options `1`, `2` |
| `#position` | `wa-slider min=0 step=0.01 value=0` (`max` set to the duration when a song opens), `data-tap="set"`: a tap seeks |
| `#follow-lead` | `wa-slider min=0 max=1 step=0.05 value=0.6` |
| `#latency-offset` | `wa-number-input min=-50 max=50 step=1 value=0` (label "Feel offset (ms)") |
| `#hold-ms` | `wa-number-input min=200 max=1000 step=10 value=450` |
| `#input-channel`, `#latency-channel` | `wa-select` options `0` ("Input 1"), `1` ("Input 2"), and for `#input-channel` also `sum` ("Both") |
| Stems `wa-slider[name=vol]` | `min=-60 max=6 step=0.5` |
| `#click-volume` | `wa-slider min=0 max=1 step=0.05` |
| `#default-xfade` | `wa-number-input min=10 max=200 step=10` |
| `#settings-form [name=vampBars]` | `wa-radio-group` with radios `1`, `2`, `4` |
| `#settings-form [name=nextQuantize]` | `wa-radio-group` with radios `bar`, `phrase` |
| cue buttons `wa-button[data-cue]` | `data-aria-keyshortcuts` per §11.4; Vamp also a pressed state (`setPressed`) |
| `#instrument` | `wa-select` options `guitar` "Guitar", `bass` "Bass", `keys` "Keys", `vocals` "Vocals", `drums` "Drums", none disabled |

**Settings and the Follow mode card.** `#instrument` offers the five instruments in the order guitar, bass, keys, vocals, drums. A 4-stem song has no separate guitar or keys stem, so both are the Other stem there, and the `modelPolicy` hint says so. The Follow mode card's footer is instrument-neutral. `shell.spec.mjs` checks the options and that none is disabled; `instruments-play.test.mjs` checks the options and the help texts word for word.

### 11.3 Browser gate

`js/gate.js` and then `js/lock.js`, in this order; the first failing check decides what the gate shows. The gate is `#tpl-session-gate` cloned into `#session-root` by `js/boot.js`, so it fills the Session Musician panel only: the header, Signal Chain and the Mixer stay usable, and the title is the host's. A page opened from disk (`file:`) loads no module at all, so there is no case for it.

| Check | `reason` | `#gate-title` | `#gate-reason` |
|---|---|---|---|
| `isSecureContext` (false for a LAN address over plain HTTP) | `insecure` | "Open Session Musician from its dev server" | "Session Musician needs a secure origin. Open http://localhost:8642/ on this device." |
| features: `WebAssembly`, `AudioWorkletNode`, `navigator.storage.getDirectory` with `FileSystemFileHandle.prototype.createWritable`, `navigator.locks.request`, and `'commandForElement' in HTMLButtonElement.prototype`, which came with Chrome 135, Firefox 144 and Safari 26.2 and stands for a browser from 2025 or later | `missing` | "Please update your browser" | "Session Musician needs a browser from 2025 or later: Chrome, Edge, Firefox, or Safari 26.2." + `#gate-missing` |
| `crossOriginIsolated` and `SharedArrayBuffer` | `isolation` | "This page is not isolated" | "This browser or server does not allow shared memory here." |
| `navigator.storage.getDirectory()` resolves | `private` | "Private window" | "Session Musician stores songs on this device, and a private window does not allow that. Open the page in a normal window." |
| Web Lock `session-app`, with a grace of 1.5 s for a reloading tab | `locked` | "Session Musician is already open" | "Session Musician is already open in another tab." + "Use it here" |
| that lock is with a page from before the take-over (without `session-app.take-over`) | `old` | "Session Musician is already open" | "Session Musician is already open in another tab. Close it there, then reload." + "Reload the page" |
| the lock is still this page's (checked for as long as it runs) | `moved` | "Session Musician moved to another tab" | "Your place is saved." + "Use it here" |
| `mountSession()` and `import('./app.js')` succeed | `failed` | "Session Musician failed to start" | "Session Musician could not load. Reload the page; if this keeps happening, check the console." + "Reload the page" |

Some causes read differently. The platform is tested only to choose these sentences, never to keep a browser out:

- `insecure` off the dev server (the host is neither `localhost` nor `127.0.0.1` and the URL has no explicit port, as on https://equalization.rocks/): "Session Musician needs a secure connection" / "Open this page over https:// to continue."
- `missing` and `isolation` in the web view of another app: "Open this page in your browser" / "If this page opened inside another app, open it in Chrome or Safari."
- `missing` without `WebAssembly` on iPhone or iPad: "Lockdown Mode is on", with the way to switch it off for this site.
- `isolation` on iPhone or iPad: "Safari opened this page in a slow protected mode. Wait two minutes, then open the address in a new tab." iOS 27 opens some links that way (Enhanced Security), without `SharedArrayBuffer`.

Get Chrome and Get Edge show only for `missing`, and not on iPhone or iPad, where every browser is the same WebKit. Every gate except `insecure`, and `missing` without AudioWorklet, also says that Signal Chain and Mixer work in this browser (`#gate-other-tabs`). If `import('./js/boot.js')` itself fails, the host's `app.js` replaces the starting line with "Session Musician could not be loaded. Check the connection and reload the page."

No Session app module loads while a gate shows at the start; the host's own modules always load. Missing optional APIs (WebGPU, MIDI, HID, USB, Bluetooth) degrade inside the app (fallback model, hidden connect buttons with one sentence).

**Lock and take-over** (`js/lock.js`). The lock is taken only when Session Musician starts, so a second browser tab of the site that stays on Signal Chain or the Mixer takes none. A page that the browser loads ahead of its visit asks once it is shown (`prerenderingchange`). "Use it here" sets `sessionStorage['session.take-over']` and reloads, because `js/app.js` starts once per page. The new page posts `{type: 'take-over', at}` on `BroadcastChannel('session-app')` and asks for the lock. The holder runs its `onLockAsked` functions (save), then its `onLockLost` functions (stop, show the gate), then lets the lock go. After 1 s without the lock the new page steals it, and with it the lock for heavy work (§15.1) if the old page has that too, because a phone stops the pages that it does not show; the old page then runs only `onLockLost` when it wakes up. It has the old manifests in memory, so from that moment it must write no song file: `holdsLock()` is false. A page whose lock the back/forward cache dropped stops in the same way and never takes the lock again by itself, because another page may have had it in between. A page of the site from before the take-over holds `session-app` too, but hears no message and does not notice a theft, so it would go on writing. Every page that knows the take-over therefore also holds `session-app.take-over`, shared, and from a holder without it nothing is stolen (`heldByOldPage()`).

### 11.4 Keyboard shortcuts

| Key | Action | Handled by |
|---|---|---|
| `Space` | Play / pause (`command: play-pause`) | `shortcuts.js` → `SongSession` |
| `Home` | Back to start | `shortcuts.js` → `SongSession` |
| `L` | Loop the current section on/off | `shortcuts.js` → `SongSession` |
| `[` / `]` | Tempo −1% / +1% (`Shift`: ±5%) | `shortcuts.js` → `SongSession` |
| `C` | Count-in on/off | `shortcuts.js` → `SongSession` |
| `M` | Mute/unmute your part (guide) | `shortcuts.js` → `SongSession` |
| `F` | Follow mode on/off | `shortcuts.js` → Follow mode |
| `PageUp` | Again (default cue binding) | keyboard cue source → cue router |
| `PageDown` | Next | keyboard cue source → cue router |
| `End` | Out | keyboard cue source → cue router |
| `V` (hold) | Vamp while held | keyboard cue source → cue router |
| `T` | Tap tempo | keyboard cue source → `SongSession` |
| `→`, `↓` / `←`, `↑` | Next / Again, by default only where a finger is the main pointer | keyboard cue source → cue router |
| `Esc` | Cancel learn / close dialog | keyboard cue source / `wa-dialog` |

**Letter shortcuts.** `settings.letterShortcuts` (default on) switches off `L`, `C`, `M`, `F`, `[` and `]`, as WCAG 2.1.4 asks of single-character shortcuts; Space and Home keep working, and the `aria-keyshortcuts` of the controls those keys drive go with them. The cue keys `V` and `T` are changed or cleared on the Footswitch view.

**Cue keys** are claimed only while the Session Musician tab is selected and either a song is open or the Footswitch view shows. Otherwise PageUp, PageDown, End and the arrows scroll the page as usual.

The keys act only while the Session Musician tab is selected: on the host tabs `shortcuts.js` and the keyboard cue source return at once without `preventDefault()`, so Space on Signal Chain's `<audio>` player stays the player's, and the footswitch service drops cues from every source. PageUp/PageDown/End match common page-turner pedals. Most page turners type arrows, so a touch device binds these too; beside a mouse they are left out, because they move focused sliders ("Page turner" on the Footswitch view sets them). On `#position` the arrows that are no cue go to the start of the bar before or after, in the capture phase: the slider's own step of 0.01 s would land on the beat that is playing. The key tests use the element that really has focus (`innerTarget(e)`: the inner `<button>`, `<input>` or role element of a component); PageUp, PageDown, Home and End act as shortcuts or cues only when that element is not a range, checkbox, radio, button, select, summary, tab, combobox or menu item, and no key acts inside an open popup (the header theme menu, any `wa-select`) or while a `wa-dialog` is open (§2.4 `shortcuts.js`; the keyboard cue source follows the same rules, except after a finger or a pen: then a bound cue key goes to the cue unless a text field or an open popup has the focus, or assistive technology sent it to another control, §2.12). `End` on Session's own tab strip is left to the tab group. Every key that is handled is `preventDefault()`ed. The footswitch keyboard source listens in the capture phase and calls `preventDefault()` only for bound keys; `shortcuts.js` ignores `defaultPrevented` events, so a key learned as a cue wins. Every shortcut also appears as `aria-keyshortcuts` on its control's inner element (from `data-aria-keyshortcuts` on the host), and Play lists them all in a closed "Keyboard shortcuts" `wa-details`.

### 11.5 Custom CSS (the "Session Musician" section of `styles.css`)

Everything else is a component, a utility class (`wa-stack`, `wa-cluster`, `wa-grid`, `wa-split`, `wa-flank`, `wa-caption-*`, `wa-heading-*`, `wa-visually-hidden`, `wa-zebra-rows`, …) or a token. Each rule here has a one-line reason comment in the file and uses tokens only, no colours. The stylesheet has no `[hidden]` rule.

1. Host section: `#tabs > wa-tab-panel` sets only `--padding`. It is a child selector, so nested panels do not inherit it.
2. `wa-page > main { padding: 0; }`: `wa-page` pads a slotted `<main>`.
3. Host section: `:is(#chain, #mx-empty, #gate, #session-loading)` are centred at 600 px; every other panel spans the window.
4. `#play-main` (`--flank-size`, `--content-percentage: 55%`) and the `#cue-buttons` grids (`--min-column-size`): Stems and Follow mode form a right column that drops below the left one, and the cue buttons are four across or two by two, never three and one. The four have `touch-action: none` on every device: a finger's cue goes out when it lifts, and a computer with a touch screen must not take a rolling finger for a scroll. A mouse does not get `#cue-play`, `#quick-keys`, `#bar-steps` and `#tempo-steps`: `display: none` inside `@media not (pointer: coarse)`.
5. `#app :is(output, time, data, samp) { font-variant-numeric: tabular-nums; }`: changing readouts must not jitter.
6. `meter.level-row`: reuses the host's `meter.level` colours and undoes only its vertical orientation (no meter component exists).
7. `#timeline`, `#error-plot`: a canvas needs a CSS box of fixed height for its `ResizeObserver`. `#timeline` also sets `touch-action: pan-y`, so a sideways drag reaches the scrub handler and a vertical one scrolls the page.
8. `#debug-overlay` (fixed, at the start edge, `pointer-events: none`, no `display`, so `hidden` works) and `#raw-monitor-scroller { max-block-size: 15lh; }`.
9. `#library-card[data-dropping]`: the dashed outline of the card-wide drop target.
   `#chord-strip`: a track that moves under a fixed playhead line, which no component offers.
10. `#mixer-rows wa-slider { min-inline-size: 6rem; }`: in an auto-width table cell the slider shrinks to its thumb's reach. In a narrow window the table is then wider than its card, so `#play-right { min-inline-size: 0; }` lets the right column shrink below its content and the table's `wa-scroller` scrolls instead of the page.
11. `td wa-button-group::part(button-group) { flex-wrap: nowrap; }` and `#mapping-rows wa-select { min-inline-size: 10rem; }`: the same squeeze stacks a cell's buttons and leaves a select only its arrow.

12. `#about code { overflow-wrap: anywhere; }`: the 40 digits of a model's revision are wider than a phone.

Also in the host section: `wa-card > :is(h2, h3)[slot="header"] { margin: 0; }`, because the kit gives a heading with a following sibling a bottom margin, and `:is(#tabs, #session-views)::part(nav) { overflow-x: clip; }`, because the strip's scroll buttons widen the page on a phone.

The "Touch" parts at the end of the file, one for all tabs and one per area, hold only rules inside `@media (pointer: coarse)`. "All tabs" has the ones for sliders: `touch-action: pan-y` on a horizontal and `pan-x` on a vertical `wa-slider::part(slider)`, so a finger across a slider scrolls and `shared/touch-sliders.js` gets the one along it (no other value keeps WebKit's own swipes back); an `::after` that gives a thumb 44 px to the finger, and a track with `data-tap="set"` the same height; `html { overscroll-behavior-y: none; }`, because a pull past the top reloads the page; rows of 44 px for every `wa-switch`, `wa-radio`, `wa-option` and `wa-dropdown-item`; a "…" at the end of a choice that is too long for its select; and `html[data-by-touch] #mx-root wa-tooltip`, hidden. Below 22rem the joined buttons of the Transport, the beat grid and the Results get less padding, so that they stay in one row. Below 20rem, which is a phone with large text, the words on a button wrap, a `wa-number-input` has no buttons and the pedal table's controls get narrower. "Play" is described in §15.7.

**Canvas colours.** `tokenColor()` reads Web Awesome semantic tokens: text `--wa-color-text-normal`, quiet text `--wa-color-text-quiet`, grid and guide lines `--wa-color-surface-border`, playhead, loop range and plot points `--wa-color-brand-fill-loud`; the seven section groups, in order, `--wa-color-brand-border-normal`, `--wa-color-success-border-normal`, `--wa-color-warning-border-normal`, `--wa-color-danger-border-normal`, `--wa-color-neutral-border-loud`, `--wa-color-brand-border-quiet`, `--wa-color-neutral-border-quiet`. The last two are not `--wa-color-brand-fill-loud`, which equals group 1's colour in the dark theme, or `--wa-color-text-quiet`, which is nearly group 5's in the light theme; `play.spec.mjs` checks that every pair differs by ΔE ≥ 10 in both themes. The canvases paint no background: rule 7 gives them `--wa-color-surface-lowered` in CSS. The error plot draws guide lines, points and a label, no error bands. Fonts come from the canvas's computed style (it carries `wa-font-size-2xs`): the timeline builds the font from the computed style, weight, family and size times the bitmap's pixel ratio, because it draws in bitmap pixels; the plot uses the computed `font` shorthand. Canvases redraw on `onThemeChange`.

## 12. Test hooks and test tools

**Test hooks.** Hooks that bypass permission prompts or hardware exist only when `testHooksEnabled()` is true: `navigator.webdriver === true` on `localhost`, `127.0.0.1` or `[::1]`. They are `window.__session = ctx` (set by `js/app.js`; `ctx.ready` settles once every install and mount has run), `ctx.services.input.setTestSource(node)` and the other test setters of the input service (§2.11). Code that adds a hook checks the same function.

**Dev server** (`tools/serve.py`). The root is the repository, the port 8642. `--models-dir`, `--testsongs-dir` and `--refdata-dir` mount `/_models/`, `/_testsongs/` and `/_refdata/` read-only, without directory listings; path traversal is rejected after percent-decoding, and so are backslashes. `--coep require-corp|credentialless|none` sets the header (default `require-corp`; `none` omits COOP and COEP, for the gate test). `--port 0` binds a free port and prints `PORT <n>`. It sends no `Permissions-Policy` header [IN §1] and ignores `Range` (§2.5 relies on that for its 200 path). Two options are for the engine runner only: `--inject FILE` puts a script at the start of `<head>` of every HTML answer, and `--report FILE` accepts `POST /_report` and appends its JSON as one line. Without them the server answers GET and HEAD only.

**Model mirror** (`tools/fetch-models.py`). It reads `js/contracts/models.json`, verifies size and SHA-256 in a fresh staging directory and only then moves a file to `$dest/<repo>@<rev>/<file>` (`localModelPath`). ORT's two binaries (`js/contracts/ort-wasm.json`) go the same way to `$dest/onnxruntime-web@<version>/`. `htdemucs6s_full` is fetched only with `--with-full`.

**Runner** (`tools/run-browser-tests.mjs [filter] [--profile NAME] [--chrome-beta] [--headed] [--with-full] [--realsongs] [--root DIR]`).
- It starts `serve.py --port 0` with `$S/models`, `$S/testsongs` and `$S/refdata`, and uses the persistent profile `$S/pw-profiles/<NAME>` (default NAME = the filter, or `all`; Chrome Beta uses `beta-<NAME>`). The lock (§13.1) is held for the whole run.
- A page test is `test/browser/*.html`; the runner waits for `window.__testResult`, for at most the seconds in `<meta name="test-timeout" content="…">` (default 120). A spec is `test/browser/specs/*.spec.mjs` with `export default async ({page, context, baseURL, startServer, launch, log, withFull, device}) => result` and optional exports: `timeout`; `device`, one or an array of `'desktop'` (default), `'phone'` (390x844) and `'tablet'` (1024x768), the last two with a touch screen, so `(pointer: coarse)` matches; `fakes`, a profile of `test/browser/fakes.js`.
- The specs are imported before the first browser starts and grouped by device and fakes. Each group gets one browser, one after the other, with the profile `<NAME>` (desktop) or `<NAME>-<device>`, and `-<fakes>` after it. A spec for several devices has a result for each, `<test>@<device>`. A context that a spec opens with `launch()` has the group's device and fakes unless it asks for others.
- Every page gets `localStorage['session.dev.modelSource'] = 'local'` and `__SESSION_TEST_ENV__ = {withFull, modelSource}` through an init script.
- Any `error`-level console message, uncaught page error or crash fails the test. The exceptions (`classifyConsole`) are a 404 for `/favicon.ico`, the imports inside the kit's stylesheets that isolation blocks (AGENTS.md "Isolation") and, on a page whose host is not `localhost`, a failed request to the kit's icon host.
- It prints one JSON line per test, with the cases that a page skipped, and a summary, writes `$S/results/<test>.json` and exits 1 on any failure. `SESSION_STEPS` runs only the matching steps of a spec, and a spec none of whose steps match fails.

**Page harness** (`test/browser/harness.js`): `test`, `assert`, `approx`, `metric`, `log`, `finish()` (sets `window.__testResult = {ok, failures, metrics, logs, tests}`), `loadWav(url)` and `loadF32(url)`. An uncaught error of the page fails it, except the harmless "ResizeObserver loop" messages. `test(name, fn, {skip: reason})` leaves a case out where the browser cannot run it, such as 64-frame blocks outside Chromium, or where a spec does the same. It is listed as skipped with the reason.

**Seeds** (`test/browser/seed.js`). `seedSong(session, {title, seconds, state}) → songId` writes a song without a model: simple tones, a string model as the guitar, and the analysis of `fixtures/analysis-basic.json` (16 bars at 120 BPM). `'ready'` has stems, the whole analysis and the follower's reference; `'stage-a'` has the mix, the bars and the sections (`separation.status` `'none'`); `'mix-only'` has chords and key too, but no stems (`'skipped'`). `removeSeed(session, songId)` deletes it. In Node `makeSeed()` gives the same files, which `seed.test.mjs` checks against the schema.

**Fakes** (`test/browser/fakes.js`). `installFakes(profile)` runs before the page's own scripts, in the page and in its workers. The profiles `'ios'`, `'android'`, `'android-small'` (2 GB) and `'firefox-android'` remove the APIs that browser lacks and answer as it does: on iOS every file handle is exclusive, a busy file is an `InvalidStateError`, `audioSession` exists and there is no WebGPU adapter. `globalThis.__fakes` holds `missed` (what could not be removed; must be empty), `setAudioState(state)` and `settleResume()` (an interruption covers every audio context, new ones too), `hide()`, `show()` (a page that goes away is hidden too), `failDirectory()`, `refuseWakeLock()` (the next request) and `loseLock()` (another tab takes the page's lock).

**Engine runner** (`tools/run-engine-tests.mjs --engine webkit|firefox [parts]`). It runs `flow` (`test/browser/flow.js`) and the pages `smoke`, `storage`, `capture`, `engine-offline`, `analysis-a`, `follower-worker`, `separation`, `mixer` and `mixer-split`, or the parts named, one browser at a time under the lock of §13.1. The part `song-file-engine` runs only when it is named; it opens the file that the spec `song-file` left in `$SESSION_TESTSONGS`.
- The server sends COEP `require-corp`, whatever its default, because WebKit does not know `credentialless`.
- WebKit is an off-screen `WKWebView` in a small program, `tools/engine-host.swift`, compiled with the installed `swiftc` into `$S/engine-host`. It keeps its storage in a data store of its own, which is deleted after the run together with the temporary files of its network process, is never treated as covered (a covered web view is slowed down) and stops when its standard input closes, so it ends with the runner however the runner ends. Firefox is the installed one, headless, with its volume at 0 and a fresh profile in `$S/pw-profiles/engine-firefox`.
- An injected script posts the state of the page to `/_report` once a second. A part fails on a failed test, a killed page, a browser that ended, its timeout, or a minute of silence, which is how a hung page shows.
- A missing `swiftc`, a private WebKit call that is gone or a missing Firefox skips every part, with the reason, and is no failure. A web view program that does not compile is one. Results: `$S/results/<part>.<engine>.json`.
- Cases that a run lists as skipped: in both engines the read-only handles of `storage` and the 64-frame blocks of `capture`, which only Chromium has; in Firefox also the case of `capture` that needs `OfflineAudioContext.suspend()`, which Firefox lacks, and the three WebGPU cases of `smoke`, because headless Firefox has no adapter.
- In Firefox 163 name the parts: `separation` asks for a WebGPU adapter, which headless Firefox does not have, and `analysis-a` sometimes hangs in `an/regrid` until it counts as lost.
- That hang is Firefox's, and it can also stop the grid tools of a desktop there. LinkSeg is then the first model of its worker, and its run never returns while ORT's default build grows its heap on two or more threads (13 of 16 tries). It never happened with one thread (2 tries), with ORT's plain build (11), with a heap that could not pass 1 GiB (4), or with one that was large enough before the run (7: grown by hand, or with the session of Beat This! made first). So the light profile does not have it.

## 13. Verification strategy

### 13.1 Test browsers

| Mode | How | Notes |
|---|---|---|
| Default (`cft`) | Chrome for Testing of Playwright 1.65.2, `launchPersistentContext($S/pw-profiles/<name>, {channel: 'chromium', headless: true, args})` | `channel: 'chromium'` selects the **full** Chromium build in headless mode too; plain `headless: true` asks for the separate headless shell, which the setup of §13.2 does not install. |
| `--headed` | same, `headless: false` | first fallback if `requestAdapter()` returns null |
| Phone, tablet | same, for specs that ask for it (`device`, §12) | the size, the touch screen and `isMobile`; the engine stays Chromium on a Mac |
| WebKit, Firefox | `tools/run-engine-tests.mjs` (§12) | a macOS web view and the installed Firefox. Neither shows what an iPhone or an Android phone does with memory, interruptions or the ring switch |
| `--chrome-beta` | the installed Google Chrome Beta (`CHROME_BETA_PATH`), headed, profile `$S/pw-profiles/beta-<name>` | never shares a profile with Chrome for Testing, because a newer Chrome upgrades the profile it opens. Use it for final checks |

Launch arguments: `--enable-unsafe-webgpu` (harmless where WebGPU is stable), `--autoplay-policy=no-user-gesture-required` (real-time AudioContext tests), `--use-fake-ui-for-media-stream`. Do not add `--enable-features=Vulkan` or `--disable-gpu`. Headless `getUserMedia` with fake devices can hang [IN §8.1], so no automated test calls `getUserMedia`: specs inject sources through test hooks (`AudioBufferSourceNode` → capture input). Device pickers (MIDI, Bluetooth, HID, USB) need real hardware and a person; automation covers keyboard, on-screen buttons and the parsers [IN §11].

**Profiles and ports.** Each run uses its own persistent profile and its own server port, because two `launchPersistentContext` calls on one directory fail, two servers cannot bind one port, and specs that import or delete `short`/`basic` would disturb each other's OPFS. A profile keeps its OPFS only for the same origin, and the runner's free port gives every run a new origin, so OPFS (models, the parity verdict, songs) starts empty in every run even on a reused profile directory. A run that needs a model copies it from `/_models`, and specs seed what they need. The Playwright npm version must be the one its browser build belongs to (`PLAYWRIGHT_VERSION` in `tools/pw.mjs`, which warns otherwise).

**Machine-wide browser lock.** Several headless test browsers at once, each separating a song on the GPU, can exhaust a 16 GB machine's memory and restart the computer. Every browser started through `tools/pw.mjs` (`launch()`, and the `chromium` that `loadPlaywright()` returns), and every run of `tools/run-engine-tests.mjs`, therefore first takes one lock shared by every process of the user: a directory created atomically with `mkdir`, `~/.cache/session-dev/browser.lock` or `$SESSION_BROWSER_LOCK`, with `owner.json` (pid, label, since, boot time) inside. A second run waits, polling once a second and printing `[pw] waiting for the browser lock: held by pid … (label) for N s` on stderr once a minute; waiting is expected. The lock is re-entrant within a process, released when the process's last browser or context closes (the runners hold it until their run ends) or the process exits, and taken over when its holder has died or was started before the last restart. `SESSION_BROWSER_LOCK_TIMEOUT_S` bounds the wait (default 4 h, 0 = forever); `node tools/pw.mjs --lock-status` prints the holder.

Launch test browsers only through `tools/pw.mjs` or `tools/run-engine-tests.mjs`, never bypass the lock, never start several browser runs at once by hand, and never run two real-song imports at once. The lock serialises browsers; it does not make them share a profile or a port.

### 13.2 Commands

One-time setup (all generated data in scratch):

```sh
S=~/.cache/session-dev/session-build                  # outside the repository
cd <repository root>
mkdir -p $S/pw && (cd $S/pw && npm init -y >/dev/null && PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm i playwright@1.65.2)
python3 -I tools/fetch-models.py --dest $S/models            # pinned models, SHA-256 verified
uv run tools/make-test-song.py --out $S/testsongs --all
export SESSION_PW=$S/pw SESSION_MODELS=$S/models SESSION_TESTSONGS=$S/testsongs SESSION_REFDATA=$S/refdata
# $S/refdata holds the mel reference files and the ONNX parity fixtures (§A2.6, §A4.1)
```

Day to day:

```sh
node --test "test/unit/*.test.mjs"                     # all pure-module tests (Node 24; quoted so Node expands the glob:
                                                       #  `node --test test/unit/` fails, and a bare `node --test` would
                                                       #  also run browser files under test/)
node tools/run-browser-tests.mjs                       # every browser page and spec (headless CfT, profile 'all')
node tools/run-browser-tests.mjs separation            # one test (substring filter; profile 'separation')
node tools/run-browser-tests.mjs smoke --chrome-beta --headed
SESSION_STEPS='mixer restores' node tools/run-browser-tests.mjs host   # only the matching steps of a spec
node tools/run-engine-tests.mjs --engine webkit        # the flow and nine pages in macOS's WebKit
node tools/run-engine-tests.mjs --engine firefox flow  # one part in the installed Firefox
python3 tools/serve.py                                 # dev: http://localhost:8642/ (the whole site; use localhost, not 127.0.0.1)
python3 tools/serve.py --models-dir $S/models          # dev with the local model mirror; open /?models=local
```

### 13.3 Synthetic test songs (`tools/make-test-song.py`)

| Song | Meter, tempo | Form (bars, group letter) | Length |
|---|---|---|---|
| `short` | 4/4, 120 BPM | intro 2 (A) · verse 4 (B) · chorus 4 (C) · outro 4 (D) | 28 s + 2 s tail = 30.0 s |
| `basic` | 4/4, 120 BPM | intro 4 (A) · verse 8 (B) · chorus 8 (C) · verse 8 (B) · chorus 8 (C) · solo 8 (D, label `inst`) · chorus 8 (C) · outro 4 (E) | 112 s + 2 s |
| `drift` | 4/4, 112 → 124 BPM (bars 8–24) → 116 BPM (bars 32–48), smooth ramps | as `basic` | 113.78 s + 2 s tail = 115.78 s (the raised-cosine curve's integral) |
| `waltz` | 3/4, 96 BPM | intro 4 · verse 8 · chorus 8 · verse 8 · chorus 8 · outro 4 | 75 s + 2 s |

- **Harmony** (C major): intro C G; verse C Am F G (one chord per bar, repeated); chorus F G C Am; solo Am F C G; outro F G C C.
- **Instruments** (each its own stem): drums (sine-sweep kick, noise+tone snare, filtered-noise hats in 8ths, crash on section downbeats, a one-beat fill in each section's last bar); bass (chord roots, saw through a one-pole low-pass; quarters in verses, 8ths in choruses); keys (additive partials 1–6 with exponential decay, whole-bar chords, panned 30% left); guitar (Karplus-Strong 6-string strums staggered 12–18 ms, verse pattern D-DU-UDU, 8th strums in choruses, a pentatonic single-note 8th riff in the solo, tacet in the intro, panned 30% right); vocals (two-formant "ah/oh" synth, one note per beat in verses and choruses, silent elsewhere).
- **Outputs** under `$S/testsongs/<song>/`: `mix.wav` (44.1 kHz stereo PCM16, peak −1 dBFS, = the quantized sum of the float stems); `stems/{drums,bass,keys,guitar,vocals}.wav` (float32, exactly the mix contributions); `truth.json` (`{name, seed, sampleRate, meter, beats, downbeats, bars, tempoCurve, sections, chords: [{bar, root, q, label}], guitar: {onsets, activeBars}, modelStemMap: {drums: 'drums', bass: 'bass', keys: 'other', vocals: 'vocals', guitar: 'guitar'}}`); `truth-analysis.json` (an `Analysis` built from the truth with `sectionsSource: 'truth'`, `inputs.models.*: 'truth'`, `beatConf` 1, `chords` mapped onto the ChordMini vocabulary, `key` C major, `jump` and `intensity` null, `stageB: 'skipped'`).
- **Live guitar renders** (for follow tests, `short` and `basic`): `live-guitar-{drift,step}.wav` — the guitar part re-synthesized with a different timbre (brighter, decay 0.993, tanh drive 4, −4 dB), 12 ms onset jitter, played at a warped tempo (`drift`: ratio 1.0 → 1.05 → 0.97, smooth raised-cosine ramps spread over the whole song, gentle enough for the controller's ≈ 10 s tempo time constant; `step`: +10% from bar 8) — and `live-truth-{drift,step}.json` (`{t: [], x: [], entry}` at 100 Hz, live time → song position; `entry` = live time of the guitar's first onset).

**The multi-part song `parts`** (in `--all`): 4/4 at **180 BPM** (a beat is 1/3 s, not a whole number of 20 ms follower frames), intro 4 (A) · verse 8 (B) · chorus 8 (C) · verse 8 (B) · chorus 8 (C) · break 4 (D, label `bridge`) · jam 24 (E, label `inst`: a 4-bar loop played six times, like the real song's 60 s outro that LinkSeg labels `inst`) = 87.33 s with the tail. Its guitar stem is the sum of three parts rendered on their own strings: `rhythm` (syncopated power-chord stabs, tacet in bars 10–11, 19–21 and 52–53, one quiet held chord per bar in the break), `strum` (open chords, sparse in the verses, choruses and jam, loud 8ths in the break) and `arp` (chord tones, quarters in the choruses, loud 8ths in the break). `truth.json` adds `guitarParts` (onsets and active bars per part) and `liveGuitarPart`. Live renders (the live timbre and drive, −4 dB): `live-guitar-{orig,drift}.wav` (all three parts) and `live-guitar-part-{orig,drift}.wav` (`rhythm` only), `orig` at the song tempo and `drift` with a ±4% sine of period 60 s from bar 4; their truths are as above plus `amp`, `periodS`, `driftStartS` and, for the part, `part` and `silentGapsS`. The self-check verifies the ratios (1.0; 0.96–1.04) and that the part take holds exactly that part's onsets. A run with `--song` keeps the other songs' entries in `selfcheck.json`.

**Live takes of the other instruments.** For `short` and `basic` only, `make-test-song.py` also writes `live-<inst>-drift.wav` and `live-truth-<inst>-drift.json` for inst = `bass`, `keys`, `vocals`, `drums` (`--no-live` skips them too).
- **The take** is the instrument’s own score re-synthesised with a live timbre (`LIVE_TIMBRES`), not a warped truth stem, which would be too easy: bass one-pole low-pass at 1,100 Hz instead of 700 Hz, then tanh drive 2 over the whole take; keys partials 1–8 decaying at 0.6 + 0.6·k /s instead of 1–6 at 1.0 + 0.9·k; vocals formants ah 800/1,200 Hz and oh 500/900 Hz with vibrato at 5.0 Hz instead of 5.5; drums kick 50 Hz, snare tone 200 Hz, hats high-passed at 8 kHz, with the take’s own noise. It is played at the guitar `drift` warp (live/song tempo 1.0 → 1.05 → 0.97, raised-cosine ramps), with 12 ms onset jitter (N(0, 12 ms) clipped at 3σ, drawn once per beat position, never before 0 s), at −4 dB relative to the song’s stem over its active span. The random stream is `seeded(seed, song, 'live', 'drift', inst)`, a name of its own, so every other output is byte-identical with or without these takes.
- **The truth** has the guitar take’s keys (`curve, fps, entry, durationS, songDurationS, t, x, ratio, onsets {t, x}`) plus `instrument`; its onsets are the events’ beat positions, once each (drums: every hit position, 8th hats and fill toms included), and `entry` is the first event.
- **Self-check per take:** mono float32, the 100 Hz grid, the ratio span 0.97–1.05, the first event at `entry` with the file silent before it (first sample within −1…+3 samples of it), the onsets mapping back through the truth (< 50 ms), the durations, and the truth’s onsets against the score: `onsets.x` must hold exactly the events the song’s own render of that instrument places, once per beat position, at their song times (same count, within 1e-6 s).
- **Used by** the gated Node test `instrument-follow.test.mjs` and the browser spec `instruments.spec.mjs`, which plays each take into Follow mode.

### 13.4 Deterministic audio tests

- **Pure logic** (planner, time map, splicer, router, improviser, follower, controller, metrics) runs in Node with simulated clocks.
- **Engine audio** renders in an `OfflineAudioContext`: the test calls `planner.tick(t)` for every 25 ms step of the planned timeline *before* `startRendering()`, sends all segments and clips to the Signalsmith nodes, then renders and analyses the output (click times, alignment, splice smoothness). Signalsmith renders correctly offline with explicit schedules [RT §2.3].
- **Follower audio**: Tier A in Node; Tier B renders warped stems offline and streams them through the follower modules; the worker test feeds a SlotRing from the page.
- **Real-time checks** are few (the specs engine-realtime, capture, follow, cues, bench, soak and touch-soak), at most about four minutes each, and assert timing tolerances, not sample values.

### 13.5 Test index

| Area | Unit (`node --test …`) | Browser (`run-browser-tests.mjs …`) |
|---|---|---|
| Contracts | `contracts` (the `instruments.js` rules included) | — |
| Modules of all tabs (`shared/`) | `shared`, `wake-lock`, `touch-sliders` | `touch-sliders` |
| Vendored files | `vendor` | — |
| Dev server, runners, browser lock | `runner`, `pw-lock` | `smoke` |
| Seeded songs, fakes | `seed` | `ios-paths` |
| Deployment | `deploy` (§1 Deployment) | — |
| Mixer | `mixer-restore`, `mixer-split` | `touch-mixer`, `touch-split`, `mixer`, `mixer-split` (WebKit and Firefox), `host` |
| Host page and shell | `shell`, `index-contract`, `dom-rules`, `tabs`, `chain-store`, `wa-adapter`, `wake-lock`, `kit-recipe` | `shell`, `host`, `kit-style`, `touch-shell`, `touch-chain` |
| Every view under a finger | — | `touch-audit` |
| Browser check and one-tab lock | `gate` | `gate` |
| Storage | `model-cache` | `storage` |
| Songs as files | `song-file` | `song-file`, and the page `song-file-engine` for the other engines |
| DSP | `dsp` | — |
| Separation | `separation-dsp`, `onnx-rewrite`, `split-ladder` | `separation` |
| Stage A | `beatthis`, `dbn`, `grid-tempo`, `structure`, `analysis-light` | `analysis-a` |
| Stage B | `cqt`, `key`, `jumpgraph`, `analysis-light` | `analysis-b` |
| Engine | `timemap`, `splicer`, `stems16`, `planner`, `engine-transport` | `engine-offline`, `engine-realtime` |
| Calls, sleep and a closed page | `audio-life` | `audio-life`, `audio-output`, `touch-soak` |
| Import | `import-plan`, `inbox` | `import`, `touch-import` |
| Play | `repair-needs`, `chord-names`, `chord-strip`, `instruments-play`, `mix-only` | `play`, `instruments`, `touch-play`, `mix-first` |
| Input and capture | `input-service` | `capture` |
| Follower | `features`, `follow-profiles`, `follower-selftest`, `instrument-follow` | `follower-worker` |
| Follow mode | `controller-sim`, `follow-touch` | `follow` |
| Footswitch | `ble-midi`, `footswitch-manager`, `raw-byte-decoder`, `touch-cues` | `footswitch`, `touch-pedal` |
| Cues and navigation | `cue-router`, `improviser`, `intensity-follow` | `cues` |
| Latency calibration | `latency-math` | `latency-offline` |
| Bench | `metrics`, `warp-render` | `follower-tierB` (page and spec), `bench`, `soak` |
| Real songs (optional) | `test/realsongs/realsong-suite.test.mjs` (synthetic data; not in the default glob) | `realsong-excerpt`, `realsong-full` with `--realsongs`, or `tools/run-realsong-tests.mjs` (§13.7) |

Unit names are `test/unit/<name>.test.mjs`. `make-test-song.py` checks its own output, and `validate-json.mjs` checks the analyses. Tests that need the test songs, the model mirror or a real-song import skip without them and say so.

**`instrument-follow.test.mjs`** follows each drift take of `basic` against the truth stem's reference with the stem's profile, run like `follow-eval` (headphones, x0 0, 128-sample chunks). Its thresholds: bass ≥ 98% within a click and ≥ 87.3% within 100 ms; vocals ≥ 97% and ≥ 94.72%, plus a gate-open share ≥ 62.03%; drums ≥ 98% and ≥ 98%; keys ≥ 98% within a click; longest off ≤ 2 s for all. They may only be stricter than the floors (within a click ≥ 97% and longest off ≤ 2 s for all four, within 100 ms ≥ 85% for bass, vocals and drums), which the test checks at load.

**`instruments.spec.mjs`** seeds `basic` (HTDemucs: drums, bass, vocals and guitar from the truth stems, piano = keys, other silent) and `short` under song ids of its own, and checks:
- the switch to Bass while playing: playback stops at its position (±0.5 s), `store.song` and the session carry the new instrument, the mixer swaps (the part's row first, muted at −12 dB; the old part's row back to 0 dB; other saved rows kept), the per-part note, "Your part is now Bass.";
- the per-stem repair: `an/follower-ref` only (never stage B), the entry, the header's profile and `onsetRawF`, `intensity.parts[stem]` per bar with the guitar's rates unchanged, and nav reading the part's rates (D29);
- a Follow run per part with the drift takes (≈ 55 s after each entry; `fol/load` reports the part's profile): TRACK ≤ 3 s after the entry, within a click ≥ 0.95 (bass, drums, vocals), drums within 100 ms ≥ 0.95, ≥ 1,750 scored updates, and for bass the 40th percentile of the absolute error of the gate-open updates after the entry ≤ 21 ms. That percentile tolerates the eighth-note slip (§14.4 item 13), which spreads the median too far to tell the bass profile from the default. Keys, and the shares within 100 ms of bass and vocals, are reported only;
- after the bass run, a fixed-rate bench take as Bass through `ctx.services.takes` (`record({mode: 'fixed', rate0: 1, x0: 8, countIn: false})`, 8 s of song time from bar 4; the player is the truth bass stem from bar 4, started at the run’s `tStart`, so the fixed-rate truth holds by construction, as for `bench.spec.mjs`’s guitar take): every take file exists; the meta is complete and names `settings.instrument` 'bass' and `refStem` 'bass'; exactly one `fol/load`, of `…-htdemucs6s-bass.bin` with the profile 'bass', and `follower-state.bin`’s `profileId` 'bass'; `score.json` without an error, with `gtSource` 'fixed' and a median ≤ 100 ms, and a re-score (`takes.score(id, {write: false})`) with the same median; ≥ 25 follower updates per second of take; a `replayTake` identical to `follower.json`; the Results row’s song cell "basic (instruments) (Bass)"; the take deleted again;
- `bleed-unmeasured` for drums and vocals on speakers, gone with headphones;
- switching back to Guitar runs no job, and nav reads the guitar's rates again, unchanged in `analysis.json`;
- `part-missing` on `short` with a silent piano stem (the empty-part note, Follow mode, `takes.record` refuses);
- SCNet guitar ↔ keys without a reopen, and an `scnet4` bass reference;
- `session.instrument` null after the open song is deleted.

Its `finally` restores the instrument (Guitar), headphones and the calibration store, stops a recording bench take and deletes its takes and songs, because a full run shares one origin; the steps stop 240 s before the timeout so the cleanup runs while the page is open. The spec fails when the app raises `EV.ERROR`, `import-failed` or an alert during it. §14.4 item 15 lists what it does not cover.

### 13.6 Checks only the user can do

Real songs through WebGPU separation (quality, speed), fixed-rate takes with a real guitar against the real guitar stem (the follower's unproven core [GF §12.1]), a physical footswitch through each transport, Microsoft Edge, Bluetooth output detection, separate input/output devices (clock drift [IN §8.1]). The bench UI exists to make these quick.

**Phones and tablets.** `docs/PHONE-CHECKS.md` is the list for a person with an iPhone, an iPad and an Android phone and no developer tools: what to do, the sentence or number to expect, what to write down. It quotes labels and messages, so a change of such a text belongs there too. It leaves out an Android tablet, a second phone with more or less memory, a USB interface on the iPhone, and what needs a change of the code first: the media element on iOS (`ANCHOR`), echo cancellation on iOS (`IOS_ECHO_CANCELLATION`), and another answer of a tier to playing during an import (`whilePlaying`). What was shown without a device stands in §15.14.

**Firefox and Safari.** The browser specs run in Chromium only; `tools/run-engine-tests.mjs` runs a short flow and some of the test pages in a macOS web view and in the installed Firefox (§12). Under the published COOP `same-origin` and COEP `require-corp` headers all three tabs should load in Firefox and Safari, styled and isolated, and Session Musician should start.

**Per instrument.** The automated evidence for bass, keys, vocals and drums is synthetic takes plus one licensed real multitrack, so a person has to check each with a real player:
- **Bass** (DI or a miked amp): fixed-rate takes on the bench, then Follow mode. A miked amp and SCNet’s bass stem have no measurement.
- **Voice** (a microphone): with headphones, and on speakers after measuring the speaker bleed for vocals on that input (Follow mode warns until then). Watch phrase gaps and rubato, which no take has; measure the latency with headphones on, which also measures the noise floor: without it tracking breaks below about 45 dB SNR.
- **A drum kit** (miked): the same two bleed cases, at a tempo below 180 BPM, and sparse grooves; listen for the band running on through a final ring-out (dead reckoning can overshoot by up to about 0.4 s).
- **Keys**: on a song whose keys HTDemucs puts in the piano stem (acoustic piano), and on one where it does not (electric piano, organ), which should show the empty-part note and `part-missing`.
- **Switching instruments** with a song playing, Follow mode on, and a take recording: the song reopens, Follow mode switches off with its notice, and the take ends.

### 13.7 Optional real-song suite

A repeatable check of the whole pipeline on real multitrack songs, which are licensed material and therefore never enter the repository. It runs only when `SESSION_REALSONGS` names a directory of prepared songs and otherwise prints that it skipped and exits 0; the default unit glob (`test/unit/*.test.mjs`) and `run-browser-tests.mjs` without `--realsongs` never run it.

- **Songs.** One sub-directory per song, laid out like `make-test-song.py` output (§13.3): `mix.wav`, `stems/{drums,bass,keys,guitar,vocals}.wav`, `truth.json` with click-track `beats` (and `tempoCurve.clickPeriodS`), `live-guitar-{drift,part-drift,orig,part-orig}.wav` with `live-truth-*.json`. A song whose truth has an `excerpt` object is in the `excerpt` tier (routine, ≈ 35 s for an excerpt of a little over a minute), every other song in the `full` tier (≈ 90 s for a five-minute song). Songs are found by their `truth.json`; no song name, path, time or beat list is written in the repository. An optional `structure-reference.json` next to a song (`firstChorusS`, `arrangementChanges: [{t, events}]` measured on the multitrack, `toleranceS`) enables the two reference section checks; without it they are reported as not run.
- **Run.** `node tools/run-realsong-tests.mjs --tier excerpt|full`, or the runner specs `node tools/run-browser-tests.mjs realsong --realsongs` (`test/realsongs/realsong-{excerpt,full}.spec.mjs`, so the runner's console rules apply). Per song: a fresh headless CfT profile in the work directory (`SESSION_REALSONGS_WORK`, default `<parent of SESSION_REALSONGS>/work/realsong-tests`; deleted after the run because its OPFS holds the separated audio), import of `mix.wav` through `#song-file` with the models from `SESSION_MODELS`, copies of `manifest.json`, `analysis.json`, the `.s16` stems and the follower `.bin` out of OPFS, LinkSeg re-run in the page on the import's beats and `mix.s16` (WASM, 4 threads, as the analysis worker) to keep its raw outputs as evidence, then the Play view (instrument row, header tempo, `#tempo-readout` at 80% and 100%). Everything else is judged in Node: `test/realsongs/analysis-eval.mjs` (beat F-measure ±70 ms over the click span, song tempo, downbeat click phase, sections), `separation-eval.mjs` (SDR, per-bin least-squares leakage projection with STFT 4096/2048, the instrument left with "your part" muted, sum of stems against the mix), `follow-eval.mjs` (the follower of the code tree under test, offline on the live takes with the import's reference; an episode still open at the end counts). `--from DIR` judges a saved import without a browser; `--root DIR` serves and follows with another code tree.
- **Checks and thresholds** (all in `test/realsongs/thresholds.mjs`, each with its measured value): import reaches "Ready to play"; the instrument row is first, muted and marked "your part" (store and engine agree); the header shows the click tempo; `#tempo-readout` reads "<p>% · <round(click BPM × p / 100)> BPM" at 80% and at 100% (expected text derived from the truth); no console error; beat F ≥ 0.98; song tempo within 0.5%; every downbeat on one click phase; full songs ≤ 12 sections; no same-label neighbours across a weak boundary (judged with `isWeakBoundary` on the LinkSeg evidence, which must also reproduce the stored sections); ≥ 0.8 of the boundaries within one bar of an arrangement change, the kept boundaries the label-preserving optimum for the section count (`sections.optimum`) and the first chorus within one bar (full songs); instrument SDR ≥ 4 dB; instrument in `other` ≤ −25 dB; instrument left when muted ≤ −12 dB; sum of stems ≥ 18 dB; whole stem with drift ≥ 99% within 100 ms and median ≤ 8 ms; one part with drift ≥ 90% within a click and no TRACK stretch a click off longer than 8 s.
- **Reference data.** A reference check that a tier asserts (`nearChangeShare`, `firstChorusBars`, `optimumShortfall` for full songs) **fails** when `structure-reference.json` or its field is missing; only report-only tiers print "not run". `labelPreservingOptimum` in `analysis-eval.mjs` is the same rule as in the gated `structure.test` (`optimumShortfall` 0). `ui-import.mjs` also copies `beat-logits.f32`.
- **Gated unit tests** (`grid-tempo`, `structure`, `follower-selftest`) name no song, tempo or path: they find songs by `truth.json` and use the newest import the suite wrote (`songImports()` in `songs.mjs`, under `SESSION_REALSONGS_WORK`) or the directories in `SESSION_REALSONGS_IMPORT` (path-delimiter separated), and take the first chorus, the arrangement changes and the accepted sections (`expectedSections`) from `structure-reference.json`. Without an import they skip with the reason and the command that makes one.

**Per instrument (D36).** Guitar’s checks are the ones above; the other instruments add theirs.
- **Songs** may also hold the other instruments’ takes: `live-<instrument>-<take>.wav` with `live-truth-<instrument>-<take>.json`, for instrument = `bass`, `keys`, `vocals`, `drums`; the guitar keeps `live-guitar-<take>.wav` with `live-truth-<take>.json`. `songs.mjs` exports `INSTRUMENTS` (from contracts) and `liveTakeFiles(instrument, take) → {wav, truth}`; `discoverSongs` adds `song.instrumentTakes = {bass, keys, vocals, drums}` (in `LIVE_TAKES` order, a take only when its wav and truth both exist); `song.takes` is still the guitar’s list.
- **`--instrument LIST`** (comma-separated `guitar, bass, keys, vocals, drums`; an unknown name or an empty list exits 2): whose separation and follower checks run. Default: guitar plus every instrument the song has takes for. Example: `node tools/run-realsong-tests.mjs --tier excerpt --instrument guitar,bass,vocals,drums`. `runTier({instruments})` and `instrumentsFor(song, requested?)` throw `RangeError` for an unknown name or an empty list before anything runs.
- **References in `--from` mode** are the tree’s own: `loadFollower(root)` also returns the tree’s `runFollowerRef`. `instrumentReference(mod, {importDir, analysis, manifest, stem, outDir})`: the guitar stem’s reference is the import’s own `.bin`, picked by `guitarRefEntry(manifest)` (the 44.1 kHz entries of the model and that stem, highest featureVersion, the last on a tie; the UI import’s copy out of OPFS uses the same rule, and on SCNet keys use it too); any other stem’s is built in Node with the tree’s `runFollowerRef` from the import’s `.s16` stems into the run’s work directory (`<run>/<song>/refs/<instrument>/`), never into the import. So `--root` judges what that tree’s stage B would build.
- **Checks per instrument**, after guitar’s: `separation.<inst>.sdr`, `.inOther` (not run when the stem is `other`), `.leftover`; `follow.<inst>.drift100`, `.driftClick`, `.driftMedian`, `.driftEpisode` on the take with drift (the titles name the reference’s stem and profile); `follow.<inst>.orig` reported only (on a take at the song’s own timing a LOST follower looks right); `follow.keys.presence` (the `partPresence` share); `separation.sumVsMix` judged once. An import whose separation model is missing or unknown records a broken `separation.<inst>` and `follow.<inst>` per non-guitar instrument (FAIL; "not run" for report-only keys) and the run goes on. `results.json` gains `instruments` and `metrics.instruments[inst] = {stem, takes, presence, separation, reference: {file, stem, profile}, follow}`.
- **Thresholds** (`INSTRUMENT_THRESHOLDS`, `threshold(key, tier, instrument)`) are set from measurements with margin, so that every default profile fails on the full song. Each instrument has its own, because guitar's 99% within 100 ms would fail parts that meet the one-part bar.

| Check | Bass | Vocals | Drums | Keys (piano stem) |
|---|---|---|---|---|
| Separation SDR | ≥ 5 dB | ≥ 7 dB | ≥ 6 dB | report only |
| Part left with "your part" muted | ≤ −9.5 dB | ≤ −11.5 dB | ≤ −10.5 dB | report only |
| Part in the separated other stem | ≤ −25 dB | ≤ −25 dB | ≤ −25 dB | report only |
| Drift take within 100 ms | ≥ 88% | ≥ 97.5% | ≥ 97% | report only |
| Drift take within a click | ≥ 95% | ≥ 99% | ≥ 98.5% | report only |
| Drift take median error | ≤ 20 ms | ≤ 8 ms | ≤ 8 ms | report only |
| Longest TRACK stretch a click off | ≤ 4 s | ≤ 1 s | ≤ 2 s | report only |

- **Keys are report-only** (`INSTRUMENT_REPORT_ONLY.keys` prints why): HTDemucs puts the test song's electric keys in the guitar stem, so the piano stem holds less than `part-missing`'s 10% of bars and the app blocks Follow mode for keys on this song. There is no real-song evidence with a keys part that lands in the piano stem.
- **What a wrong reference shows.** Bass and guitar play the same rhythm on the excerpt, so a bass take that wrongly follows the guitar reference passes there; only the full tier catches it (§14.4 item 11).
- **The UI import stays guitar.** `ui-import.mjs` copies the guitar stem's reference (`guitarRefEntry`), so a manifest with other stems' entries still copies the guitar's.

## 14. Risks, simplifications and decision log

### 14.1 Main risks

| Risk | Mitigation in this design |
|---|---|
| Separation speed and memory vary by device; WebGPU Softmax over 128 MiB was wrong "one run in two" on ORT 1.30 [SEP §6, §9] | The benchmark and parity page (`separation.html`); per-device repeated GPU-vs-CPU parity check (3 + 1 + 1 GPU runs) before use; per-song segment-0 spot check; device-limit check; NaN checks; WASM path with the same 6-stem model; SCNet as a small last resort |
| Model hosting on individual Hugging Face accounts; HTDemucs weights licence unstated; LinkSeg CC-BY claim only from the porter [SEP §8, ANA §3.1] | Pinned revisions and SHA-256; kramp mirror for the 6-stem graph; local mirror for tests; credits in `VENDOR.md` and README; prototype-only use |
| Guitar stem quality "okay" with bleed into `other` and `piano`; the follower is unproven with a real player [SEP §1, GF §12] | Guide track on demand; bench fixed-rate takes give ground truth on real playing; Tier B tests stem artefacts |
| Latency miscalibration, or a player's own anticipation of the beat, makes the tempo spiral [GF §7.3] | Follow mode requires a loopback calibration (or an explicit, warned estimate); online bias estimator (§8.5); spiral guard tuned on the simulation; engine-offset measurement |
| Real-time CPU of six Signalsmith nodes (the wrapper allocates typed-array views every quantum, so the audio thread sees some garbage); the library needs a local seven-hunk patch (§7.9) [RT §2.3–2.4] | `splitComputation` on every node, nodes created out of phase; 30 s real-time test (`engine-realtime`) and 60 s full-load soak (`soak`) asserting zero underruns; fallback `cheaper` preset; separation pauses while playing; the patch is reproducible from `tools/patch-stretch.py` and pinned by SHA-256 |
| Memory. Peak while playing a 4-min song and importing another: open song's stems 254 MB (int16) + clips ≤ 100 MB + the import's decoded mix 85 MB + separation worker heap (WebGPU: < 0.3 GB; WASM: 2.4 GB with HTDemucs-6s, §5.4) + analysis worker (stage B ≈ 0.3 GB, one stem at a time) ≈ 0.9 GB on WebGPU, ≈ 3.1 GB on the WASM path; a 10-min song raises the open song's share to 0.64 GB | 10-minute import limit; separation and analysis workers are terminated after every job (WASM memory never shrinks); stems are loaded by a small io worker; stage B reads one stem at a time; a phone or tablet repairs a song before it loads the stems; the StretchBank reuses its nodes and drops the previous song's buffers (§2.10) |
| A fixed 44.1 kHz AudioContext on a 48 kHz device adds Chrome resampling on input and output | Calibration measures the real round trip; documented; a device-rate mode would need reference recomputation (supported by `an/follower-ref`) |
| Main-thread jank delays scheduling | Timer in a worker; commits ≥ 0.2 s ahead with a 0.6 s horizon; late edges are cancelled and retried at the next bar instead of glitching |
| Headless `getUserMedia` hangs; device pickers need humans [IN §11] | Test hooks inject sources and calibrations; parsers unit-tested; manual checklist §13.6 |
| Edge never tested | The gate asks for features, not for a name; manual check |
| The tiers, the memory limits and the rules for calls and hidden pages (§15) come from browser sources, from measurements on a Mac and from imitated browsers (§12 "Fakes"), not from devices (§15.14) | One table of limits (`LIMITS`, §15.1) and one constant for the iOS media element (`ANCHOR`, §15.6), so a finding changes one place; the attempt record starts a step lower after a death (§15.3); "Copy a report" in Settings; the list `docs/PHONE-CHECKS.md` |
| Web Bluetooth permission does not persist [IN §3] | "Reconnect «name»" button each page load |
| Jump-graph thresholds and improviser rules are heuristics [ANA §5.3] | Cue-driven navigation is primary; improviser off by default; decisions logged for tuning on the bench |
| Keys separation: HTDemucs puts electric piano, organ and vibes mostly in Guitar or Other, so a keys player often finds the piano stem nearly empty, and muting Keys leaves the part audible. The 30 dB / 10% presence rule comes from one song and also blocks a genuinely sparse keys part | `partMissing` (a stem whose `partPresence` says absent) blocks Follow mode (`part-missing`) and bench takes, says so in the mixer and gives nav null rates, so the band never follows a stem that holds nothing of the part (D31); a per-song "my part is in stem X" override is the next step (§14.4 item 2), and since every one of these sites asks `partMissing`, the rule changes in that one function |
| Evidence from one song: bass, drums and vocals were measured on one real multitrack plus synthetic variants. Other tempi and styles (slow sparse grooves, a singer’s rubato) may need profile changes | Thresholds set from the measurements with margin (§13.7); profiles live in one file (`js/follow/profile.js`) and travel in the reference header, so a changed profile rebuilds only that stem’s references (§4.4); the real-player checks are the user’s (§13.6) |
| Microphone bleed and noise floor: a vocal or drum mic on speakers hears the band; bleed was tested only as an exact linear copy, and the features are not bleed-subtracted | Bleed, noise floor and bias are measured per instrument and per input channel, with no fallback to guitar’s (D33); a non-blocking `bleed-unmeasured` warning until a singer or drummer on speakers has measured it (§8.6); headphones recommended |
| Drum dead reckoning can overshoot by up to about +0.4 s on a final ring-out and recovers more slowly when the follower is ahead | It runs only in TRACK and SETTLE (tested), and the hold alone still passes the real-song drum thresholds |

### 14.2 Simplifications in this version

One instrument at a time: guitar, bass, keys (the piano stem on HTDemucs), vocals or drums (played into an audio input, no MIDI; no per-song choice of the stem that holds your part), one open song, one tab, local files only, no following of the player’s own section jumps (the backing never seeks by more than a bar; footswitch cues cover deliberate jumps), `decodeAudioData` of the whole file (no streaming decode), songs ≤ 10 minutes, stems leave only in the file of a song (§15.13), no section renaming (labels and group letters are automatic), no running metronome, no expression pedals or Web Serial, Arzt tempo adaptation off, BTC chord model not implemented, no WebGPU on phones and tablets (D41), no service worker, so no use offline (D61), English only, separation only at import time.

### 14.3 Decision log (deviations from the research files, and phones and tablets)

| # | Decision | Instead of | Why |
|---|---|---|---|
| D1 | Follower features from GF §2 (log flux + chroma 0.25, L1) | ANA §6 LSE | GF prototyped both on strummed guitar; LSE did worse [GF §2.3] |
| D2 | AudioContext fixed at 44,100 Hz; reference features computed once in stage B | GF §1 "resample the stem to ctx.sampleRate" / ANA §6 "either" | one rate everywhere, no per-session recomputation, stems play without resampling |
| D3 | Two import workers (separation, analysis) plus main-thread decoding; phones and tablets: D44 | "one import worker" | `OfflineAudioContext` is unavailable in workers; ANA §7 wants stage A in parallel with separation |
| D4 | Analysis resampling with an exact 2:1 FIR decimator in the worker | ANA §1 `OfflineAudioContext` resampling | runs in a worker; integer ratio; deterministic |
| D5 | Own frame-stamped SlotRing; ringbuf.js not vendored | RT §3 ringbuf.js | the follower needs exact context-frame stamps per block [GF §1]; avoids an MPL-2.0 file |
| D6 | Capture worklet copies samples only; features in the follower worker | "input AudioWorklet (feature extraction …)" | GF §1: no FFT on the audio thread |
| D7 | Playback = per-stem Signalsmith nodes + native gain graph; jumps as pre-rendered crossfade clips in virtual source time | a single custom playback worklet; or double stretchers for crossfades | uses the library unmodified apart from the tested patch; one stretcher per stem; any crossfade length; inactive Signalsmith nodes still run their FFTs (read from source), so a second deck would double CPU |
| D8 | 6-stem WASM fallback (HTDemucs core on the WASM EP), SCNet optional | SEP §1 SCNet as the fallback | keeps the guitar stem; SEP §5 suggests it may be as fast; the benchmark page can justify flipping `policy.AUTO.wasm` |
| D9 | ORT 4 threads | SEP §6 `hardwareConcurrency` | RT §1.8 measured 8 threads slower than 4 |
| D10 | Stems stored as int16 with fixed 6 dB headroom | float32 files | halves OPFS size, streamable without a second pass |
| D11 | Vendor folders versioned (`vendor/<lib>/<version>/`); `serve.py` in `tools/`, port 8642 | RT paths `vendor/<lib>/`, root `serve.py`, port 8000 | versions can sit side by side; a fixed, unusual port keeps device permissions stable and avoids 8765 (in use) [IN §1] |
| D12 | ChordMini only | ANA §4.4 BTC alternative | one code path; 7th/sus chords |
| D13 | Next-cue quantisation default "next bar line" with an optional phrase mode | ANA §5.4 "best phrase-aligned exit" | immediate response to a pedal; phrase mode for those who want it |
| D14 | Signalsmith patched with three more hunks (SAB-safe `dropBuffers` reply; read loop across chunks; a validated frame clock in `process()`, hunk 5); nodes reused for every song | RT §2.5 "never call `dropBuffers`" | a dropped node never stops (`process()` returns `true`) and would leak its stems; reuse needs a working reset |
| D15 | Reference gate zeroes `F` and adds a song-relative floor; causal low-res smoothing; level-relative chroma; onset p95 over filled entries and pre-seeded | GF §2.1–2.2, §3.3, §6.2 as written | matches what the prototype actually ran, removes a live/reference offset, and makes chroma gain-invariant |
| D16 | Controller: TRACK-only gating, ≤ 1-bar seeks with lockout and remap, relative rate limits, online bias estimator, redesigned spiral guard | GF §7.2 steps 6–8 | GF's seek rule seeks during every tacet and its guard cannot detect its own spiral; a player's anticipation drifts tempo |
| D17 | Transport cues handled by `SongSession`; navigation cues by the cue router | both handling `start-stop` | one press, one action |
| D18 | Per-job separation/analysis workers; stems loaded by an io worker | one long-lived worker of each kind | ORT fixes its thread count per worker; WASM heaps never shrink; playback must not wait behind a separation segment |
| D19 | Separation pauses between segments while the transport plays (setting, default on) | import while playing at full speed | real-time Signalsmith load is unmeasured; WASM separation competes for cores |
| D20 | Analysis-model facts live in Appendix A | a separate ANA research file | one place, verified against the primary sources |
| D21 | GPU parity, repeat and spot checks judge each stem against `max(stem energy, segment-mix energy − 10 dB)` (`STEM_SNR_FLOOR_DB`) | SEP §3 self-test 3 / §5.2 "≥ 40 dB per stem" | the WASM EP reference itself is 33.2 dB from an accurate reference on a stem at −45.7 dB re the mix, so no GPU result, not even an exact one, could pass; the floor still fails a 36 dB fault like the ORT 1.30 Softmax bug |
| D22 | Jump-graph seams that cut at a section boundary and land on a section start are exempt from the chord and vocal rules (`JUMP.boundaryExempt`) | ANA §A5.3 strict hard rules | the strict rules leave no edge into any chorus start of `basic` and `againQ` ∞ for choruses 1–2; exempt seams still land in the "explicit cues only" tier (§A5.3) |
| D23 | Local tempo from a confidence-weighted local regression over ≈ ±3 s of beats (at least ±4), widened through low-confidence stretches, one-sided at a kink | a ±4-beat regression window | on a real song with a click track the band's ±12 ms timing scatter moves a ±4-beat slope by > 1% at 180 BPM; §A2.5 |
| D24 | The tempo is stored, not derived on load: stage A and `an/regrid` write it with `tempoOf`, and readers use `tempo.songBpm` as stored. A changed estimator needs a new `ANALYSIS_VERSION` and `MANIFEST_SCHEMA` (§4.7) | recomputing it from the beats on every load | one source for the tempo; without the new numbers, stored songs would keep the old estimate |
| D25 | No migrations: stored data of another format number is refused or rebuilt. A manifest whose `schema` is not `MANIFEST_SCHEMA` (2) does not open; the library still lists the song with its size, so it can be deleted or imported again (§4.7) | reading older manifests; converting them on open; hiding the song | one stored shape to read and test; a listed song never hides disk space, and an import of the same file replaces it |
| D26 | Five instruments, in Settings order: guitar, bass, keys, vocals, drums. Each maps to a stem through the existing `instrumentStem()`: keys → piano on 6-stem models; guitar and keys → other on 4-stem. `js/contracts/instruments.js` holds the ids, labels, part nouns and `MIC_INSTRUMENTS`; `normalizeInstrument` maps anything that is not an id to undefined, so an unknown stored setting becomes `'guitar'` and `set()` throws. `store.song.instrument` and `session.instrument` hold the setting the song was opened with (§2.2, §2.4) | stem names as ids; an "Other" instrument; accepting any string | `instrumentStem` already gave this table and `STEM_LABELS` shows piano as "Keys"; validation follows the existing enum rule (an invalid value would mute the whole Other stem silently); nobody measured following a sax or violin, so there is no "Other" instrument |
| D27 | Follower references keyed by (sr, featureVersion, modelId, stem). Every file is `follower-44100-f2-<model>-<stem>.bin` and every entry has `stem`. `findFollowerRef`, `mergeFollowerRefs` and `followerRefMissing` are the only lookups. References are built lazily (the current instrument’s at import, others by `an/follower-ref` on open) (§4.2, §4.4, §4.7) | a special case for guitar’s stem; building every stem at import | one shape for every instrument; SCNet guitar and keys share `other` automatically; a reference costs about 0.5 s and 5.7 MB per 5-minute song, every stem at import about 23 MB more per song |
| D28 | Stage B, `an/regrid` and `an/follower-ref` take the resolved stem (`job.stem`, else `instrumentStem(model, settings.instrument)`, resolved once per job); stage B builds that stem’s reference and rates. `backing22k` stays pinned to `backingStems(modelId, 'guitar')`. An instrument change runs only `an/follower-ref`; stage B’s need has no stem term (§2.8, §2.9) | stage B always building the guitar’s stem; a backing per instrument; an all-stem backing | a non-guitar import or regrid needs no second job and the part’s rates survive a regrid; the pinned backing keeps jump points fixed (all stems against it: 0 of 12 `againQ`, 0 of 220 `nextQ`, 9 of 220 `vampQ`, with 35–43% of edges different); a stage B per switch costs 9.7 s; an all-stem backing changes 35% of guitar’s edges |
| D29 | Per-bar part rates live in `intensity.parts[stem]` for every stem, merged by `mergePartRates`; stage B and regrid keep only the current stem. Nav reads them with `navRates(intensity, stem)`: null when they are missing or the part is absent (§2.10, §4.5) | a view of the analysis with the part’s rates copied into fixed fields; resolving rates in nav through `inputs.stemsModelId`; reading `.bin` headers | the IntensityFollower works per instrument given the right rates; with guitar rates R2 makes the band wait for a correctly silent singer; rates cannot be rebuilt from a `.bin`, whose copy goes stale after a regrid |
| D30 | Follower profiles per stem in `js/follow/profile.js`: bass `onsetPow 0.15` on F only plus `coarseIncMinActive 0.7`; drums `gateHoldS 0.5` plus `deadReckonOnsetMax 0.2`; vocals gate −30/−36 dB with a live lp floor of −30 dB; guitar, piano and other the default. `meta.profile` in the header; the live follower applies it with setters on the persistent front end; D stays 89; `fol/load` returns the profile (§3.4); snapshots check the profile id (§8.3) | one follower for every part; bass FFT 4096; drums chroma 0; a keys gate change; a global `onsetPow`; profiles chosen from Settings; profiles in contracts | separated stems with drift, within 100 ms (excerpt / full): bass 95.9 / 91.5% against a default full-song collapse (45.3% within a click), drums 99.8 / 99.0% against 79.1 / 88.3%, vocals 98.6 / 98.9% against 95.7 / 97.0%; the vocal gate and the drum hold cost guitar’s part take if applied to it (93.3 → 84.4 / 85.9% within a click on the excerpt), while the bass profile would help it (93.3 → 96.7%) but changes every guitar reference (§14.4 item 4); the header keeps live and reference matched during a reopen, as `onsetScaleFloor` already did; compressing F alone keeps `instrumentOnsetRate`’s meaning |
| D31 | Keys stay on the piano stem (6-stem) and on other (4-stem). `partPresence(intensity, stem)` from `barDb`: the share of non-silent bars (loudest stem ≥ −60 dB) where the stem is within 30 dB of the loudest; present when ≥ 10%. An absent part makes Follow mode unavailable (`part-missing`), shows the empty-part mixer note, makes the bench refuse and gives nav null rates, for every instrument. One function states the rule, `partMissing(intensity, stem)` in `instruments.js`, and every site that applies it asks that function (`navRates`, Follow mode’s `check()`, the bench’s `partOfSession`, the session’s repair announcement, the mixer’s `songPartNote`), so a per-song stem override changes the rule in one place. A per-song stem override is left for later (§6.5, §8.6; §14.4 item 2) | an automatic fallback to piano + guitar + other or to other; a warning only; an exemption for guitar | on the real song the piano stem holds about 0.1% of the energy and is present in 5.5–7% of bars (other 26–32%, guitar 99.5–100%); against it the follower reached 2–5% within a click with 32–38 false relocations; summed stems reach only 66% (worst 25%) and muting piano leaves the Rhodes in Guitar anyway; a guitar stem that holds almost none of the part gives the follower no more to lock on than any other |
| D32 | An instrument change reopens the song, with: `user.mixPart` (the part the mix was saved for; on a mismatch the old and new part’s rows take their defaults), a reset overview, `store.song.instrument`, the announcement "Your part is now Bass.", one re-check after an in-flight repair, repair announcements that say what ran, and a reopen when the song is still loading. A change that keeps the stem (SCNet guitar ↔ keys) does not reopen. No confirmation: playback stops, Follow mode switches off with a notice, and a recording take ends (§2.10) | a hot swap in the engine; deferring the switch; a mix per part; asking for confirmation or refusing while a take records or Follow mode runs | Follow mode needs a new reference anyway; without the mix swap the new part stays audible at 0 dB after a switch; without the re-check a switch during a running repair leaves the new stem without a reference until the next open; a change in Settings is deliberate, and it is announced |
| D33 | Calibration per instrument: `cal.parts[instrument] = {bleedG, noiseFloorDb, channel, biasMs}`, whose bleed is used only on the channel it was measured on, with no fallback to another instrument’s; `followConfigureArgs` is shared by Follow mode and takes; a non-blocking `bleed-unmeasured` warning for vocals and drums on speakers; bleed prompts per instrument (§8.6, §10.1) | one bleed slot; reusing guitar’s bleed for mics; forcing headphones | the calibration key has no channel, so a DI guitar (G ≈ 0) and a vocal mic on input 2 would share an estimate, and a stored guitar bias would suppress a singer’s warm start (τ 25 s); without a bleed term a vocal mic’s gate stays open on the band, with false relocations |
| D34 | Nav: `R1_POLICY` per stem in `improviser.js` (drums off, vocals `inst` sections only, every other stem `inst` sections or by onset rate). R2, `LEVEL_GAINS_DB`, `gainsFor` and the intensity math are the same for every part; the drummer’s gains pinned in tests (§9.4, §9.5) | the same R1 for every part; per-instrument gains or R2 thresholds | a drummer’s end-of-section fill is the cue to move on, not to repeat; a surprise repeat makes a singer repeat lyrics; nothing measured supports other gains or thresholds, and `gainsFor` already skips the player’s stem |
| D35 | Bench: takes find the reference by stem and refuse `part-missing`; `TakeMeta.refModelId` and `refStem` name the reference; the silver truth uses the profile in its header; results show the instrument; the in-app Tier B uses the stem’s reference with `bleedFrom: 'muted'`, an exact instrument-muted mic from the render’s own delayed bleed and seeded noise; the Tier B test page keeps `'start'` (§10.2, §10.4) | always the muted estimate; per-instrument Tier B corruption; snapshotting the reference per take | a bass or drums take is compared like with like; the first-5-s estimate is far too high when the part plays there (tens of times in `warp-render.test.mjs`), as bass, drums and keys do in the test songs and most parts in real songs; keeping `'start'` on the page avoids an unverified change to the guitar Tier B report |
| D36 | Verification: re-synthesised bass, keys, vocals and drums drift takes for `short` and `basic`; a gated Node test following them; one browser spec, `instruments.spec.mjs`; per-instrument real-song thresholds in Node via `--from` (keys report-only), drift takes asserted and orig takes reported (§13.3, §13.5, §13.7) | warped truth stems; truth stems at original timing in the browser; guitar’s thresholds for every instrument; report-only for every instrument but guitar | a different timbre is a harder and more honest test than a warped truth stem; orig-timing takes hide a LOST follower; guitar’s 99% within 100 ms would fail parts that meet the one-part bar; the thresholds come from measurements with margin so that every default profile fails; on the excerpt a bass take passes against the guitar reference (same rhythm), so the full tier carries the bass check |
| D37 | COEP `require-corp` for everybody. The kit’s stylesheets are linked by CORS, and the fonts come from a host that sends CORP (§1 Deployment, §15.2) | waiting for `credentialless`; headers by browser; a service worker that adds the headers | iOS 27.2 ignores `credentialless` (measured in the simulator). Headers by browser need code on the server, and with a service worker the first visit is not isolated |
| D38 | Inter comes from pinned Fontsource files on jsDelivr | font files in `assets/`; fonts.bunny.net | bunny.net sends no CORP header, so isolation blocks it; the site already loads ORT’s binaries from jsDelivr |
| D39 | The gate tests features, storage and isolation, never the brand (§11.3) | a list of allowed browsers | WebKit 27.3 and Firefox 163 run the app (measured); only the brand kept them out |
| D40 | One tier module, `shared/device.js`, with the only platform checks (§15.1) | `navigator.deviceMemory` or the screen size alone | no API tells how much memory a tab may use, or whether the system stops hidden pages; WebKit has no `deviceMemory`; a Windows computer with touch must stay `desktop` |
| D41 | On phones and tablets the separation runs on the processor: `cpu6`, then `cpu4`, then the full mix or a song file (§15.3) | WebGPU first | a heap of 755 MiB instead of 2,251 MiB, with the same stems to 104 dB or more over a whole song (measured, §5.4). WebGPU fails there without an error: wrong output on some GPUs, work dropped while hidden, a time limit in WebKit (read from sources) |
| D42 | On `low`, bass, drums and vocals start at `cpu4`, guitar and keys at `cpu6`; the download question lets the player choose (§15.3, §15.5) | one model for all | SCNet has the stems those three need, with 13 MB instead of 216 and a lower peak; it has none for guitar or piano |
| D43 | An attempt record names the step in which the page died. Only a death while the page is visible counts; it takes the next start of that step one rung down and starts nothing by itself (`shared/attempts.js`, §15.3) | an automatic restart; one counter for all steps | iOS ends hidden tabs as a matter of routine; a restart can loop; a death in the analysis says nothing about the separation |
| D44 | On phones and tablets one worker with one runtime and one heap does analysis and separation, one after the other. A desktop keeps two workers side by side (§15.3 to §15.5) | two workers in turn | before Safari 27.3 an ended worker may keep its memory (read from WebKit’s notes) |
| D45 | Mix first: a song plays as one full mix once its bars and chords are known. `separation.status` has the value `'skipped'` for a song that stays so (§15.13) | no playing without stems; a model id for the mix | the player waits for the analysis only, and a device that cannot split still plays. An invented model id would break the schema and every place that asks which stems a model has |
| D46 | A song leaves as a file: a ZIP without compression, with 16-bit WAV stems and `song.json` (§15.13) | accounts or hosting; compressed audio | it carries a song from a computer to a phone that cannot split it, is a backup outside the browser, and the Mixer opens it too |
| D47 | Stems stay int16 in memory, on every platform (`createPcm()`, §2.2) | int16 on phones only; fewer stems | 254 instead of 508 MB for four minutes and six stems, with identical output (measured); one path to test |
| D48 | An interruption ends in "paused". Only the user’s Play starts sound, on Android also the one in the media controls (§15.6) | going on by itself after a call | sudden sound on a stage is worse than one tap, and `resume()` may never settle |
| D49 | Android gets a silent looping `<audio>` element while a song plays, iOS none until a device has shown that it does no harm (`ANCHOR`, §15.6) | the element on both; on neither | without an element Android gives Web Audio neither audio focus nor media controls; on iOS its effect on the silent switch and on the output is unknown |
| D50 | On `(pointer: coarse)` the Cues card is a dock at the bottom of the window, with Play in it (§15.7) | a second bar; a stage view | one set of controls and ids |
| D51 | On touch a cue fires on release inside the button, with the time of the press (§15.8) | firing on the press | a swipe that began on Next queued a cue (measured); the router plans from the time of the press, so nothing is lost |
| D52 | One guard for the sliders of all three tabs, with `touch-action` exactly `pan-y` or `pan-x` (`shared/touch-sliders.js`, §15.7) | `pan-y pinch-zoom`; a fix in each view; native range inputs | the kit’s sliders jump to the finger, so a swipe over the page changed the tempo and two fingers on two faders gave both one value (measured); WebKit switches its other swipes off for exactly these two values |
| D53 | Playing pauses an import on phones and tablets, in Session Musician and in the Mixer: on `mid` the worker waits, on `low` and `mini` it ends, on iOS before 27.3 it gives up its model only (§15.5, §15.10) | playing beside the separation | one heavy thing at a time keeps the page below what an iPhone allows |
| D54 | A hidden page pauses an import: on iOS at once, on Android after 45 s, on a desktop never. The segment that runs is saved (§15.5) | one rule for all | iOS stops hidden pages and Android freezes them after about a minute |
| D55 | A song may last 10 minutes everywhere (`MAX_SONG_SECONDS`). The Mixer splits up to 6 minutes on `low`, 10 on `mid` and 15 on `desktop`, and nothing on `mini` (§15.10) | 15 minutes on tablets | the decoder holds the whole song as floats: 293 MB at the peak for 4 minutes, 733 MB for 10 (measured) |
| D56 | The Mixer splits on the processor wherever WebGPU cannot be used, also on a desktop (§15.10) | refusing such browsers | the code is the one that phones need anyway |
| D57 | On `(pointer: coarse)` a change of tab or view adds a history entry; with a mouse the entry is replaced (§15.12) | replacing it everywhere | a swipe back left the site and stopped the band |
| D58 | Session Musician and the Mixer may each read the other’s copy of the HTDemucs file, after a SHA-256 check; each writes only its own (§15.10) | one shared writer | the same file; it saves 216 MB of data and storage |
| D59 | Improvise is in the footer of Stems and the help on cues in a details element under Tempo, on every device | two copies of each | the dock has no room, and an id can exist only once |
| D60 | The buttons that step by a bar or change the tempo show on `(pointer: coarse)` only; the arrow keys on Position step by a bar everywhere (§15.7) | step buttons on a desktop | TalkBack sends no steps to a slider; a step of 0.01 s snapped back to the beat, on a desktop too |
| D61 | No service worker | offline use now | a faulty one is the one mistake that a new deployment cannot take back quickly |
| D62 | Files above 1 MB are written through a sync access handle in a worker; `createWritable()` stays for small JSON (§15.5) | `createWritable()` for all | WebKit never deletes its temporary file (bug 337393), so each import would cost storage that only clearing all of Safari’s website data gives back, and the songs go with it |
| D63 | On Android the switch "Steadier sound, a little later" chooses `latencyHint: 'playback'`; everything else keeps `'interactive'` (§15.6) | the large buffer on every Android phone | six stems may crackle on a phone of the middle class, but each press would answer later on all of them; iOS uses 128 frames whatever the hint |

### 14.4 Open issues

Ordered by how much a real user would notice. The item numbers are fixed, because code cites them.

1. **Real players are unproven, and the evidence comes from one song.** No person has played any instrument into Follow mode (§13.6). The real-song evidence is one licensed multitrack (180 BPM rock), its own tracks re-rendered as drift takes and followed against the separated HTDemucs stems (§8.3, §13.7); the rest is synthetic. Keys have no real-song evidence with a part in the piano stem. One guitar part among several in the stem is aligned less finely than the whole stem, because its rests leave gaps the fine tier fills with the other parts, and a lock that is wrong from its first seconds after a long tacet can be held by the expected-position cross-check (§8.3).
2. **HTDemucs often leaves the keys out of the piano stem.** Electric piano, organ and vibes land mostly in Guitar or Other, so a keys player often sees `part-missing` and the empty-part note, and muting Keys leaves the part audible. The app blocks Follow mode for such a song and says why (D31). The next step is a per-song "my part is in stem X" override that also mutes that stem; it is not built. The 30 dB / 10% rule also blocks a genuinely sparse keys part. On SCNet, keys are "Other" together with guitar, which holds them. The synthetic songs' own guitar goes to `other` too, so an imported synthetic song cannot be followed; specs seed `basic` with its truth stems.
3. **Microphone parts.** Without a noise floor vocal tracking breaks below about 45 dB SNR. A calibration from before the noise floor was measured with headphones has none until the latency is measured again. On speakers a vocal or drum mic needs its own bleed measurement, per instrument and input; there is deliberately no fallback to guitar’s measurement, because a DI guitar’s near-zero bleed would make the gate take the band for a singer. Until it is measured a non-blocking `bleed-unmeasured` warning shows, and it stays on while following. Bleed was tested only as an exact linear copy, and the features are not bleed-subtracted.
4. **Onset compression would also help guitar.** The bass profile’s compression of F’s onsets lifts following one guitar part among several (93.3 to 96.7% within a click on the excerpt, 95.6 to 99.2% on the full song). Adopting it is a `FEATURE_VERSION` 3 candidate: every song would rebuild its guitar reference once on open, and the guitar thresholds would be measured again.
5. **Drums below 180 BPM and a singer’s rubato are untested.** The only real drum and vocal takes are at 180 BPM and in time; slow, sparse grooves have none. Dead reckoning can overshoot by up to about +0.4 s on a final ring-out and recovers more slowly when the follower is ahead (2.2 s instead of 1.4 s); phrase gaps make the vocal follower SILENT on 9–11% of frames.
6. **SCNet per-instrument separation is unmeasured.** The per-instrument thresholds (§13.7) are HTDemucs’s; SCNet’s bass, vocals and drums stems, and guitar or keys in its "Other", have none. The browser spec checks only the SCNet mapping (guitar ↔ keys share Other without a reopen; a bass reference builds).
7. **Changing the instrument stops playback and ends a recording take.** A change of "Your instrument" while a song is open reopens it (except SCNet guitar ↔ keys, which share a stem): playback stops at its position, Follow mode switches off with "Follow mode switched off because your instrument changed.", and a take that is recording ends there (its files and score are written up to that point), so the rest of it is lost. On SCNet guitar ↔ keys only Follow mode switches off, which ends a Follow take too; a fixed-rate take carries on. If the reopen fails at its checks, before it leaves the song (the song is gone from the library, its separation is not done, or its model is unknown), one alert says why ("Could not reopen the song: <reason>") and nothing is retried: Settings shows the new instrument and the change was announced, but the song keeps playing on its previous part with its overview, Follow mode is off (a Follow take ends), a fixed-rate take carries on, and the next open of the song uses the new part. If an open of another song was queued at the change and fails before it leaves the open song, and the reopen that follows fails too, the player sees two alerts, that open’s and the reopen’s; a song that was not loaded yet when its reopen failed is closed. The change is announced ("Your part is now Bass.") and the Settings help text says that the song reopens. There is no confirmation and no refusal while a take records or Follow mode runs (D32).
8. **Keys follow coarsely between chords.** On the chord-per-bar synthetic keys take with the default profile the follower is within a click all the time but within 100 ms only 52–70% of it, and the band is 102–133 ms off the player on average. No keys profile was measured; a sparse part like this needs more onsets or one.
9. **What the synthetic browser takes can and cannot show.** A click (0.5 s on `basic`) is too coarse: without any profile every part still reaches 0.99–1.0 within a click. Within 100 ms shows the drums profile but not reliably the bass one, which shows in the 40th percentile of the error, the value the spec checks; vocals hardly differ. The band’s alignment, mean |x_engine − x_live|, is reported but not asserted for bass, drums, vocals and keys, because vocals and keys would fail guitar’s ≤ 80 ms gate in `follow.spec`, and bass on some runs.
10. **A switch during a regrid leaves the new part without a reference.** If the instrument changes while a regrid job of the open song runs (the grid tools, or the automatic regrid for pending grid edits on open), the reopen’s repair check finds that job active and only marks the song, a mark that only a repair run consumes, and the reopen makes the running `regrid()` return without reloading the song. So the new stem gets no follower reference until the song is opened again, and until then the song keeps the analysis the reopen read (normally the grid from before the regrid). A switch after the job has ended gets its reference as usual. Follow mode shows two texts meanwhile. While the job runs it says `no-analysis`, "Follow mode needs the song’s full analysis. Session Musician is finishing it; this takes a few seconds.", because `session.busy` is true while the session regrids. The superseded `regrid()` then ends without publishing a status (the session left the song it started on), and Follow mode re-checks on the session’s `loading`, `loaded`, `closed`, `status` and `analysis` events but not on `regrid`, so that text stays until something else makes it re-check (a status or song change, the headphones or instrument setting, the input, the output or the calibration, or the F key; the Follow switch itself is disabled). Only then does it say `no-reference`, "Follow mode needs the song’s <part> reference, which is not ready yet. Reopen the song to prepare it." The fix would be a reload and a re-check in `regrid()`’s `finally`, which also changes the guitar regrid path. A switch during a repair is handled.
11. **A wrong bass reference shows only on the full song.** On the excerpt a bass take passes against the guitar reference, because bass and guitar play the same rhythm there; the full tier catches it (§13.7).
12. **The silver truth of a real bass take fails,** with either profile: `silverGt`’s subsequence DTW degenerates (median error about 30 s on the excerpt’s orig and drift bass takes), so a follow-mode bass take recorded on the bench gets a meaningless silver-truth score; fixed-rate takes use the exact engine truth. It holds for guitar, drums and vocals. On a synthetic drum fixture whose reference is digitally silent between hits, the drums profile’s hold breaks it too (real stems are not digitally silent).
13. **The follower can slip one eighth note behind on repeated eighth notes.** In the eighth-note passages of `basic`’s bass drift take the follower sometimes falls exactly one eighth note (250 ms) behind for 1–10 s and catches up within about 1–2 s once quarter notes return. It happens with either profile, more often with the default; the start of the run decides it, and a Node replay reproduces it by shifting the take against the follower’s 20 ms hop. The likely cause, not proven, is that repeated eighth notes give periodic features, so a path one period behind costs the fine tracker almost nothing. The spec’s bass check, the 40th percentile of the error, tolerates a slip over up to about 40% of the scored updates (§13.5). A fix belongs in the follower core (the fine tracker’s path or the coarse search), which every part shares, so it would change guitar’s follower too.
14. **MIDI input is out of scope.** Every instrument is followed through an audio input; MIDI keys or electronic drums are a possible follow-up.
15. Smaller:
   - The first gate-open frame at a vocal entry is still SILENT at position 0 (one update; the follower is in SETTLE at the right place 20 ms later), so "max error" means nothing for a part that enters after an intro.
   - A switch to a part that is absent from its stem still builds that stem’s reference, which Follow mode never uses (one wasted `an/follower-ref` of about 0.5–1 s per such switch).
   - No browser spec covers the `instrument-changed` notice, a switch during a regrid, a reopen that fails at its checks, a Follow-mode bench take as a part other than guitar, a measured per-instrument bleed or the in-app Tier B per instrument (Node tests cover the notice, the failed reopen and the in-app Tier B).
   - After a regrid, other stems’ `.bin` headers keep stale per-bar copies of their rates; nothing reads them, and the rates are rebuilt on the next switch.
16. **Bluetooth after a wired calibration** (a calibrated round trip that is too short) is mostly missed by the latency guard (§8.5 item 10); the band slows down. The defence is the output check (§8.6), which needs device labels (input permission) and a trusted `outputLatency`; an output change the browser does not report goes unnoticed until the band drifts.
17. **Sections on real material rest on thin margins and context-dependent labels.** LinkSeg's label head depends on the context it sees, so an excerpt can label a passage differently from the full song, and a drum break labelled "Outro" makes Out land mid-song (§A3.4).
18. **The first-use GPU parity check while playing can underrun**, because its WASM reference run cannot be paused.
19. **The improviser rarely moves.** Every R1/R2 seam of the project's test songs is q > 1, and R1's I ≥ 0.7 needs about +5 dB (§9.4).
20. **Refused seeks are not reported to the rate source** (2 bars + 1.5 s lockout timeout, §8.5 item 8).
21. **A first visit on a desktop loads 7.6% more bytes** than the site before phones and tablets (commit `2187006`), and the aim was 5%. `#session/library` in Chrome at 20 Mbit/s, measured on `e92bc6e`: 980 → 1,054 kB, 340 → 358 requests, median start 1720 → 1764 ms; `#mixer`: +4.0% bytes, no later start. Every feature module loads at the start (§2.1). Loading the Test bench (`js/bench/takes.js`, `js/ui/bench-view.js`) when it first shows would save at least these two files, 26 kB gzipped, which is about what is missing; not tested.

## 15. Phones and tablets

What differs on iPhones, iPads and Android devices, in all three tabs. The modules of `shared/` import nothing from `js/`, do nothing at import, load in Node, and need neither isolation nor an API newer than Chrome 103, Firefox 114 and Safari 16.4.

### 15.1 Tiers and limits

`shared/device.js` puts each device into a tier, and `LIMITS` says per tier how much work it can take; after reports from real devices only that table and the first rung change.

| Tier | Devices |
|---|---|
| `desktop` | everything that is not iOS or Android: also Windows and ChromeOS computers with touch |
| `mid` | iPads with 8 cores or more; Android with `deviceMemory` 8 or more |
| `low` | iPhones and other iPads; Android with `deviceMemory` 4 to 8, or unknown |
| `mini` | Android with less |

An iPhone ends a page at about 2 GiB with all its workers, so one heavy thing at a time runs on a phone or tablet: decode, then analysis, then separation, then playing. `shared/heavy-lock.js` holds this across the tabs with a Web Lock, which only a take-over takes away (`freeHeavyLock()`, §11.3); playing takes no lock and is announced with `holdPlaying()`. A split of the Mixer and an open song above 64 MB do not fit into a phone together: there the one that comes later wins (§15.10). `heapOwner()` of the same file says whose model, of an import or of the Mixer, has had its memory in this page. Only iOS before Safari 27.3 has such an owner. The user's choice under "This device" (`equalization.device`) replaces the tier after a reload; `handheld`, `ios` and `android` stay what the platform is.

### 15.2 Gate, isolation and lock

The gate (§11.3) tests features, storage and isolation, not the brand. iOS ignores `Cross-Origin-Embedder-Policy: credentialless` (measured with iOS 27.2 in the simulator), so only `require-corp` isolates the page and its workers there.

### 15.3 Light models and separation

On `mid`, `low` and `mini` the models run on the processor, one after the other in one worker with one heap that has a hard maximum (`maxPages`). The ladder is `cpu6` (HTDemucs-6s with a rewritten graph), then `cpu4` (SCNet), then the full mix (§15.13). `shared/attempts.js` names the step in which the page died while it was visible, so that only that step starts lower the next time. No WebGPU there: it can fail without an error.

`startRung()` (`js/separation/policy.js`) picks the first rung:

| What is known | First rung |
|---|---|
| `mid` | `cpu6` |
| `low` | `cpu4` for bass, drums and vocals, which it has as stems of their own; else `cpu6` |
| `mini` | none, or `cpu4` when the user asks for a separation |
| the model in Settings, or a stored choice (`LS.rung`) | that one, whatever the instrument; the lighter one when they differ. A change of the setting must remove the stored choice, or it would have no effect |
| the last kill of the page was in the separation | only the rungs after the one that died, whatever the user chose; after `cpu4` none |
| the last kill was in the decoding or the analysis | no change |

### 15.4 Analysis in a small heap

`an/init {profile: 'light', numThreads, maxPages, beatFrames, linkseg}` loads ORT's plain build (§5.4) with a heap that cannot grow past `maxPages`, in the import worker the same one that the separation uses. Then:

- **Beats.** Beat This! runs in windows of `limits.beatFrames` = 750 frames: a heap of 194 MiB instead of 728, and the same F-measure on every test song. With 500 one song came out at twice its tempo.
- **Sections.** LinkSeg takes a song of up to `limits.linkseg.whole` beats in one run and a longer one in windows (§A3.2). A song whose runs fail gets Foote sections, but a LinkSeg file that could not be downloaded ends the job with that error, so that it can be resumed; the same holds for the chord model of an import. `{whole: 0, window: 0, hop: 0}` switches LinkSeg off: Foote sections, and no download.
- **One model at a time.** Each session ends when its model is done, so the next one finds the memory free.
- **Files, not arrays.** `an/stage-a` reads the song by `mixPath`, stage B its stems, both in blocks.
- **Pause.** `an/throttle` holds the analysis before its next model run.

Heap of stage A and stage B together, measured in Node with the real models (`heapBytes`):

| Song | `low`, `mini` | `mid` |
|---|---|---|
| 5 minutes, 570 to 580 beats | 297 MiB, in windows of 256 | 738 to 775 MiB, in one run |
| 5 minutes, 595 to 600 beats | 297 MiB | 430 to 512 MiB, in windows of 384 |
| 5.6 minutes, 670 beats | 297 MiB | 430 MiB |
| 10 minutes, 1,190 beats | 297 MiB | 427 MiB |

`mid` stops at 580 beats in one run because 595 took 867 MiB; no song of up to 580 took more than 787.

### 15.5 Import and storage

`shared/accept.js` has the picker's list: on iOS extensions only, because `audio/*` makes the Files app offer videos.

**One thing after the other.** With `limits.light`, `importPlan()` gives: decode, the question about the download, stage A beside the download of the separation model, the chords from the mix, separation, stage B. After the chords the song can be played (§15.13). When only the download is left by then, the worker lets the memory of the analysis go, except on `'pause'` tiers. All of it runs in `import-worker`, which reads `mix.s16` from the disk, so no float copy of the song and no bytes of the file outlive the decode. A new worker is made when the memory ran out (`LowMemoryError`), when the thread count changes after a careful analysis, and after playing on an `'end'` tier. On iOS before Safari 27.3 (`beforeSafari273`) an ended worker may keep its memory: there a page makes one import worker, keeps it for the next import, and after a `LowMemoryError` asks the user to close the tab and open the site again, because a reload does not free the memory there; Resume then goes on with the lighter model. After a split in the Mixer it asks the same before its first model runs (§15.10). A model whose download does not fit into the memory (`workerSpent: false`) needs no new worker.

**Inbox.** A picked file is copied to `inbox/<id>` before anything else, then its JSON is written; a copy without its JSON is removed at the next start. It goes when the song exists or the import is cancelled. What is left offers "Continue" in `#library-continue`.

**Pauses** (`js/import/lifecycle.js`). Decode, stage A, the chords, separation and stage B each run under `withHeavyLock('import')`. A step stops after its segment, which is on the disk, and lets the lock go for these reasons, the first that holds:

| Reason | What the worker does |
|---|---|
| another tab takes over (`onLockAsked`) | waits; the files stay for the other tab |
| the open song needs a repair or a regrid | gives up its model, on `'end'` tiers ends as well; the other analysis runs first |
| the Mixer waits for the lock | `limits.whilePlaying` |
| a song or a mix plays | `limits.whilePlaying`: `'pause'` waits, `'release'` also gives up the model, `'end'` ends the worker as well |
| an open song of more than 64 MB, not on `'pause'` tiers (a full mix of up to 6 minutes is smaller) | the same; the card offers "Continue the import", which closes the song |
| the page is hidden (`limits.hiddenPauseMs`) | waits |

Then it goes on by itself; after playing, 10 s of quiet come first, unless the tier only pauses. A decode cannot stop in the middle. An analysis waits between two runs of a model; where it has to give the model up, it starts again. A step that is done while it is told to stop keeps its result and still makes room. While another tab holds the lock, the card says "Waiting for another tab. Close it to go on here." and the screen may go off, because a tab that the phone has stopped keeps it. The worker keeps a pause until it is taken back, so every step begins with `{paused: false}`. A new import closes the open song first, except on `'pause'` tiers, and except the full mix of the song that it separates. The screen stays on from the tap on the file input, because WebKit wants a fresh tap for a wake lock and the picker uses it up.

**Question.** Before the first download the card offers "Six stems", "Four stems" and "Full mix only", each with the sum of the missing files' `bytes`, and Cancel. The number of stems stays in `LS.rung` until the model in Settings changes, or until the disk fills during the download of six: then Resume asks again, and a smaller answer deletes the part that came. The full mix is an answer for this song only. Only the ways are offered whose missing models and stems fit into the free space, also when an older answer names another one; where not even the models of the analysis fit, the import ends and says how much is needed and free. Not in WebKit, whose quota is an estimate. A repair or a regrid that needs a missing model asks in the same way, and a message leads from Play to the card in Songs.

**After a death of the page** (`lastKill('import')`, §15.3) the same step is not done in the same way again. Decode: the file is not decoded again; the row in Songs says that it is too long. Analysis: once more with one thread and Foote's sections; after a second death the song stays without bars and chords and plays in equal parts (§2.10), and "Try again" starts it once more in that careful way. On a song that was not separated it runs the analysis alone, and it closes that song first if it is open. Cancelled, failed or closed with its page, it leaves the song playing in equal parts as before: `analysis.again` marks it while it runs, and `recover()` ends one that is still marked. Any other analysis that was interrupted stays to do, and opening the song finishes it. Separation: one tap goes on with the next rung, from the same `mix.s16`; after the last one the song stays a full mix. Another model in Settings makes the record of that death void.

**Card.** "Keep this page open.", "You can play the full mix now: press Play beside the song." once it can, the time left from the last five segments, and "This takes longer now because the device is warm." when a segment takes twice the time of the first.

### 15.6 Audio session and interruptions

`shared/audio-session.js` is the one owner of `navigator.audioSession`, of every `resume()` and of the media controls. It tells a stop by the system (a call, another app) from one that the app asked for, and the system's Play button from a touch on the page that wakes the context. An interruption ends in "paused". On Android a silent looping `<audio>` element gives the page audio focus and media controls while it plays; on iOS it is off (`ANCHOR`) until a test on a device.

**Session Musician.** `js/play/session.js` watches the shared context, from the moment that somebody asks for it, and writes `store.audioLife`; every change is also an `EV.AUDIO_LIFE`.

| What happens | What the session does | `audioLife` |
|---|---|---|
| The system stops the context | `engine.halt()`: paused at the place that was heard | `interrupted` |
| Android pauses the silent element while the context runs on, as a call does | the same, and puts the context to sleep, so that whatever wakes it next ends the state; a Play that was starting gives up with the sentence below | `interrupted`, `blocked` |
| The context runs again, by itself or after a touch on the page | stays paused | `running` |
| The system's Play button starts the context | `play({countIn: false})`; while another tool shows, it only goes to sleep again | `running` |
| Play, and the context does not run after 3 s | stays paused; "The device is still using the audio. End the call or the other sound, then press Play." in `#play-status`, in `#cue-status` on a touch screen, in `#alerts` when Play beside Settings was pressed, and for screen readers, until the next Play or until the context runs | `blocked` |
| `restartAudio()` | below | `running`, `restarted: true` |
| Android with `audioBuffer: 'fast'`: `ctx.playbackStats` counts more than 3 underruns within 10 s | tells it once per page | `running`, `crackling: true` |

- **Who wakes the context.** `play()`, Follow mode when it is switched on, the return to the tab, and any touch or key on the page while the context has never run or was stopped by the system. After the app's own suspend no touch wakes it.
- **Sleep.** On a phone or tablet the context is suspended `limits.suspendAfterMs` (45 s) after the band has stopped, so other apps get their sound back. While Follow mode, a take or a calibration needs it, the time starts again; while a Play waits to start, it stays awake. On a computer only leaving the tab suspends it.
- **Another output, chosen in Settings.** Chrome stops the running context in `setSinkId()` and starts it again when the device is open, which may take longer than a second. While `setSink()` waits, the session takes such a stop, and the start after it, for the app's own: a band that plays goes on, and a paused song stays paused.
- **Another output, chosen by the system.** WebKit reads `outputLatency` only when a context starts. Where the clock must subtract it (§7.7), a phone or tablet suspends and wakes the paused context on `devicechange` and at a Play after the band has played.
- **`restartAudio()`** ends a take, a calibration and Follow mode, fades the band, closes the context (at most 1 s, without waiting for the nodes), says so, and opens the song again on a new one, with the stems that are in memory, paused at its place. A song that does not open again is closed. In WebKit sound can stay late until the tab is closed (bug 293296), so the status then advises a new tab.
- **Android's media controls** carry the song's title; Play and Pause call `play()` and `pause()`, Next and Previous send the cues `next` and `previous`. They are claimed at Play and released with the song. While another tool shows, only Pause does something. The Signal Chain gives them back to the browser when its `<audio>` plays (`releaseMedia()`).
- **Another page takes Session over** (§11.3): the place is saved while this page still has the lock, then `halt()` and `close()`.

**After a closed page** (`js/play/restore.js`, phones and tablets only). The system closes pages that it does not show, and pages that need too much memory. `session.open.v1` holds the open song and its place: written at every pause and stop, when the page is hidden or left, and every 5 s while the band plays. `session.opening.v1` stands while a song loads, also when it is only repaired, and is removed when the load ends in any way that the page sees, and for as long as the page is hidden, where the system may end it for reasons of its own. Both are written only with the one-tab lock.

| The page starts at | without a leftover mark | with a leftover `session.opening.v1` |
|---|---|---|
| `#session/play`, and is still there when the page is ready | opens the song, paused at its place | offers it |
| anything else | offers it | offers it |

"Offers" means `restore.pending()`: null while a song is open or opening, and when the song can play neither with its stems nor as one full mix (`mixReady`, §2.10). When the page does not open the song by itself after all, subscribers of `store.song` are called, so that their views ask again. On a computer nothing is written, opened or offered.

Needs a real device: the wake-up after a real call and after Siri, the media controls and the audio focus on Android, the corrected place with Bluetooth headphones, the new `outputLatency` after a change of headphones, whether `restartAudio()` brings back a late or lost sound, and the crackle count.

### 15.7 Play view on touch

Rules for touch depend on `(pointer: coarse)`, not on the tier. `shared/touch-sliders.js` guards every `wa-slider` against a finger that scrolls. The Play view is made for a phone or tablet on a music stand.

**The dock.** `#cues` is `position: sticky` at the bottom of the window: the status line, Play and the four cues, 4rem high, in one row or on a phone held upright in two. Its header is hidden. A sticky box stays inside the box around it, so `#play-left` begins two windows' height above its cards (negative margin, `pointer-events: none`). Below 63rem, where the cards stand in one column, `#play-left` and `#play-right` are `display: contents` and `#play-main` does this. So the dock is in the window at the top of the page too, also when messages push the cards down. No ancestor of the dock may clip its overflow. `scroll-padding-block-end` on the root keeps a control that takes the focus above it; WebKit does not scroll for a `wa-select`, so `play-view.js` does. Neither acts after a touch (`html[data-by-touch]`), because a page that moves under the finger makes the tap miss. The dock comes last in its column (`order: 1`), but the focus goes from the Transport to the dock and then to Tempo, as in the markup. Only the four cues have `touch-action: none` (§11.5); the page scrolls from the rest of the dock. In a window smaller than 17rem by 15rem, as a phone's is at twice the text size, the dock would cover everything, so there the cues stand after the Transport and scroll with the page.

**Buttons for fingers.** `play-view.js` binds what the keys do elsewhere: `#cue-play` and, while another view shows, `#mini-play` beside Settings; `#bar-back` and `#bar-forward`; `#loop-here` (pressed while the loop repeats the section that sounds; in another section a press moves the loop there), `#part-mute` (pressed while you hear your part) and `[data-tempo]`. Previous and Tap tempo are cue buttons like the four, and Tap tempo is off in Follow mode. All are off without a song; the part without its stems, and what works by bars without them (§2.10), with the reason in the description. A step by a bar jumps at the next beat, and until that jump is heard the next step counts from its target. Every tap on a tempo button counts, but the tempo is announced once a second at most.

**Reading from a distance.** The strip shows up to 8 beats ahead (§2.10). The timeline is 14% of the window high, between 4rem and 6rem. A scrub shows in the readout the beat where the seek will land. When another song begins to open, `#play-status` scrolls to the top of the window, so that "Loading…" shows above the Transport.

**Narrow or low windows.** While Play shows a song, "About and credits" is hidden, because below the cards it would push the dock out of the window. In a window lower than 30rem the Transport card has no heading and the label of Position is only for screen readers, so that the slider stands above the dock when a song opens. Below 34rem the two buttons of "Where the one falls" stand in two rows and are not joined. Below 40rem, or lower than 30rem, the sections stand in one row that scrolls to the current one by itself; the page stays. Narrower than 30rem the Stems have no Level column and fit a window of 320 px. Mute and Solo take a finger on 44 px.

**Drawing.** An `IntersectionObserver` each stops the timeline with the strip, and the meters, while they are outside the window. With both outside, that took the main thread from 23% to 12% (Chrome on a Mac, 390 px, processor slowed down four times).

**The sound.** `store.audioLife` 'interrupted' and 'blocked' show in `#play-status` in place of the session's own line, but not while a song loads, and in `#cue-status`, which stays in the window. Play beside Settings brings the sentence into `#alerts` when it finds the sound taken. `EV.AUDIO_LIFE` with `crackling` brings one offer in `#alerts`, "The sound crackles. Use a larger buffer?", which sets `audioBuffer` to 'steady' and calls `session.restartAudio()`. While `services.restore.pending()` names a song, `#play-empty` offers "Continue with <title>".

### 15.8 Cues and pedals

iOS has no Web MIDI, Web Bluetooth, WebHID or WebUSB, so only pedals that send keys work there; the Footswitch view says so once instead of four dead buttons. A page turner must work at the first press, so on a touch device the arrows are cue keys from the start (§11.4), a control that a finger used last does not keep a cue key (§2.12), and a finger on a cue button cannot fire it by scrolling. "Set up a pedal" shows which key arrives. In WebKit it also says that a pedal which sends MIDI too may send no keys since iOS 18.4; that rests on the reports in WebKit bug 290779, no pedal was tried.

On Android the four APIs exist in Chrome, but HID needs Android 17, and a Bluetooth MIDI pedal is in the MIDI list only after another app has opened it, so the hint sends its owner to "Bluetooth MIDI (direct)". Not tried on a device either.

On narrow touch screens a row of the Devices and Pedal mapping tables becomes a block, so that every button is in reach without scrolling sideways. The tables carry explicit roles, because `display: block` takes them away.

### 15.9 Microphone and Follow mode

`holdMic()` comes before `getUserMedia()`, which WebKit refuses with `InvalidStateError` while the audio session is `playback`; the microphone is given back after the last track has stopped, and the session returns to `playback`. Echo cancellation is off everywhere, because the follower needs the plain signal; `IOS_ECHO_CANCELLATION` in `js/audio/input.js` is the one place to change it for iOS until a test on a device decides.

- **From the switch to Follow mode** without the Test bench: the guided setup (§8.6), measured through the air with an earpiece at the microphone, or with the browser's estimate.
- **The speaker.** The card says "Use headphones. With the speaker the device hears the band and loses you."; Follow mode can still be switched on, with the warning `speaker`.
- **Channels.** Safari does not tell their number and gives a mono microphone a second channel of zeros, so the input service listens for 1 s. A phone or tablet with one channel always uses input 1, and the channel select is disabled.
- **Android** calls the default input only "Default". Until the user chooses an input, the service opens the best one with a name (`pickInput`): USB audio, a wired headset, the microphone, never a Bluetooth headset, whose delay is too long; again on `devicechange`.
- **The Results** of the Test bench have nine columns, so on a touch screen below 56rem each take is a block in which every value names itself.
- **Calls** mute or end the track: the follower waits (§8.6), a take or a measurement ends and does not count (§10.1, §10.2).
- **Permission.** Safari asks again for a microphone that was closed for a minute, unless it is opened in the tap itself, so the switch opens it before it waits for anything else (only a context that sleeps is woken first). Ten minutes after the last microphone it forgets the permission and lists inputs without ids and names; `reopen()` then opens the selected one unseen, and Safari asks. From WebKit's source, not seen on a device.
- **Output delay.** §8.6 item 4 has the limits, §10.1 the key of an output without a name.
- iOS before 27.3 has a fault with an input without echo cancellation, so the card adds "Update iOS for a more dependable microphone.".

How well Follow mode keeps to a player at a phone's microphone is known only from simulated takes.

### 15.10 Mixer

It shares the memory of the page with Session Musician, so its loads take the same lock (`mixer-load`), and from Start to Stop it reports with `holdPlaying('mixer', bytes)` what it holds: up to four seconds of each track, plus the unpacked audio where OPFS is missing. A split takes the lock once, as `mixer-split`, for the whole run with its decode, because its worker keeps the model from the first segment to the last. Only while it rests in a hidden page another tab can have the lock. An import gives the lock up after its current segment and goes on after the split; one that finds the lock taken between two steps gives up its model then. On `'end'` and `'release'` tiers a split first closes an open song above 64 MB, and on `'end'` tiers a song that is opened later stops the split, which can go on from its last checkpoint. On iOS before Safari 27.3 an ended worker may keep its memory, so a page gives it to one model only: after a split or an import it refuses a split, and after a split it stops an import, each with the request to close the tab and open the site again. `limits.splitMinutes` is the longest song that it splits, and `beginAttempt('split')` records it (§15.3). `AGENTS.md` has the rest: the split on the processor, its checkpoints and its rest in a hidden page under "Splitting a Song", the compact desk under "Layout", the last mix under "Unpacking and Storage", calls and the system's Play button under "Transport and Sync".

### 15.11 Signal Chain

It decodes nothing into memory, so it needs no lock. The `<audio>` element plays into the graph, so a call can stop the context while the element runs on; `wake()` pauses it then, and only the user's Play starts it again. The browser works the media controls for that element, and `onPlay()` pauses it at once when they start it while another tool shows. The context is suspended after a stop, once the tail of the chain has faded, so that other apps get their sound back.

After a seek during play WebKit goes on at the old place for 0.4 to 1.7 s and then often stays 1.2 s late (bug 328316). The page looks for the fault itself and asks no version: at the first play a silent second player seeks from a tone into silence, and an analyser hears whether the tone goes on. Where it does, `jump()` mutes and calls `player.load()`, goes back to the place at `loadedmetadata`, plays at `seeked` and raises the gain after 0.3 s. A seek during a pause gets the same at the next Play. On macOS 27.3 a pause, a wait of 0.6 s or a second seek left the sound late in 14 of 24 tries, a new load in none of 24.

The chain is stored as `localStorage['equalization.chain'] = {v: 1, chain: [{type, params}], outputVolume}`. Stored text is not trusted: values are clamped to `EFFECTS[type].ranges`, because a reverb of 1e9 s would end the page at every start.

### 15.12 Tabs, history and settings

`shared/flight-log.js` keeps the last 200 events of the page's life in localStorage, for a report that the user can copy; it is never sent.

**History.** `tabs.js` pushes an entry for each tab or view that is picked while `(pointer: coarse)` holds, and rewrites the current one with a mouse. The router tells it which view shows (`setSubLabel(label, view)`), so that an entry left behind names that view and not only `#session`, whose meaning changes when a song opens. Back over an open dialog closes the dialog and goes forward to the entry again. A push without a touch would make WebKit skip the entry before it at the next Back. On the first entry there is nothing to go back to, so Back leaves the site even with a dialog open.

**Settings.** The output device is a sentence where `setSinkId` is missing, and the block size is left out where `renderQuantumSize` is. "Steadier sound, a little later" (`audioBuffer`) shows on Android alone and needs a new AudioContext, so Save calls `session.restartAudio()` instead of asking for a reload. The tier is read once at the start, so a choice under "This device" (`localStorage['equalization.device']`) does ask.

**Report.** `reportText()` holds the browser, the tier with its limits, the window and the event log. `noteError()` writes each error into that log, so it is still there after a reload, and takes out everything between “ and ”, where messages put titles and file names.

### 15.13 Full mix and song files

A song plays as one full mix (`session.mixOnly`, §2.10) as soon as its bars and chords are known, with chords and jump points from the mix (`inputs.stemsModelId: 'mix'`, §6.3).

- **During an import.** The row in Songs has Play from then on. While the full mix is open but stands, the separation goes on beside it, unless the mix takes more than 64 MB (about 6 minutes): then the note in the Stems card says that the stems wait. While it plays, the job waits as for any song (§15.5). The grid tools work meanwhile. When the stems are done, `#stems-ready` at the top of the view, on a touch screen at the top of the window, offers "Load them". Nothing loads them by itself, because the player may be in the middle of something.
- **Without a separation.** `separation.status` becomes `'skipped'` when the question is answered with "Full mix only", when `startRung()` gives nothing (§15.3), and when the last rung ran out of memory. The Stems card says why and what still works, the switches and the meter of what needs stems or bars are off or away, and the row in Songs offers "Separate anyway", which starts with `cpu4` where no rung is left; after a closed page or a failed download Resume goes on with it. A skipped song is a finished import: it does not wait in `#library-continue`. An import that finds no chords goes on to the separation; without one it fails with the reason.

**A song as a file.** Only a finished song can be saved: the statuses of its separation and of its analysis are both `done`. After a cancel in the last step of an import the analysis is still `stage-a`; Play finishes such a song, on a phone or tablet only when it has the chords from its mix (§2.10). `<title>.session.zip` is a ZIP without Zip64 whose entries are stored, so any reader opens it, and one above 4 GB is refused. Six stems and the mix take about 75 MB per minute.

| Entry | Content |
|---|---|
| `song.json`, always first | `{format: 1, manifest, analysis, files: [{name, bytes, crc32}]}`, the CRC as eight hex digits |
| `stems/<stem>.wav` | 16-bit stereo at 44.1 kHz with a header of 44 bytes. The numbers are those of the `.s16` file (§4.3), so the way back is exact, and in the Mixer all tracks play 6 dB quieter |
| `mix.s16.bin` | `mix.s16` as it is; its name keeps it out of the Mixer |
| `beat-logits.f32.bin` | `beat-logits.f32` as it is, 24 kB per minute, so that a grid edit after opening is the same work as before and loses nothing when it fails. Left out where the song has none |
| `references/<name>.bin` | the follower references (§4.4) |

Takes are not in it. An `analysis.error` is left out on opening, because it is about the device that saved the song: a song whose chords failed there gets them here.

**Save.** The worker streams the song into `export/<songId>.zip` through a sync access handle, 1 MB at a time, and writes `song.json` and the headers again at the end, when the CRCs are known. The card then offers a download, and on an iPhone or iPad whose `canShare()` takes the file also Share. Chromium answers yes there for a ZIP and refuses it in `share()`, so Android has the download only. Whether Safari on an iPhone shares or downloads 250 MB is not proven on a device. The export goes with "Close", before the same song is saved again, or at the next start. A song that is deleted meanwhile ends the save with a sentence.

**Open.** The picker and the drop target of Songs take `.zip`, also while Resume waits for the original file of a song. No model and no runtime is loaded, and a song of four minutes takes about 40 MB of memory and 1.3 s on a desktop. The file is not trusted:
- `song.json` must be there; the manifest and the analysis pass `schema.js`, which also limits the length of names and the number of beats. An analysis by other models is from another version, because the library could not use it (`analysisProblems()`). `songParts()` makes the list of entries from the manifest, and the ZIP must hold exactly those; only the beat logits may be missing. A name in it is only compared and never becomes a path.
- Every entry is stored, not encrypted, as long as the song's frames ask for, and listed with the same size and CRC in `song.json`. All together may not be longer than the file, so entries that share bytes do not unpack to more than was read.
- The CRC of each part, the header of each WAV file and the length of each reference are checked while it is copied.

What does not match ends with one sentence, and the unpacked files go. A ZIP without `song.json` is "not a Session Musician song"; one that was unpacked and packed again is told apart, because Safari on a Mac unpacks downloads and Finder compresses. The free space is only a hint on the card, since browsers estimate it; a full disk ends the work, and the message names the size.

**Into the library.** The worker unpacks below `export/open`. A song with the same id is replaced only after a question, with its settings, and keeps its takes. Then the page moves the files into `songs/<songId>/`, stems first, and the SongStore writes the manifest last. Before the first file moves, the manifest of a song that is replaced goes back to `none` for separation and analysis. So after a failure, or when the page ends in between, that song is still in Songs as one whose import is not finished, with its takes, and it can be opened again from its file. A new song has no manifest until then: a failure removes its files, and the next start removes stems without a manifest, which an import never leaves. When another tab takes over (`onLockAsked`), the work ends and leaves nothing.

### 15.14 Tests

**What was shown, and on what.** On no real phone or tablet yet (§13.6).
- In the iOS Simulator (iPhone, Safari 27.2) one load of the page: isolated, with `SharedArrayBuffer`, the site's font and the kit's styles, no gate, nothing wider than the window. No song was tried there.
- In a WebKit view on a Mac: the parts of the engine runner (§12). That view has no touch screen, so it does not show the rules for `(pointer: coarse)`.
- In Chromium with a touch screen, the window of a phone or tablet and the limits of its tier: the specs of §13.5 that start with `touch-`, and `ios-paths`, `audio-life`, `mix-first`, and parts of `song-file`, `follow` and `bench`. The browsers they imitate are the fakes of §12. Of these specs, `touch-play` and `touch-sliders` have the touch screen and the window, but the limits of a computer.

`touch-audit` measures every view, card and dialog in five window sizes of phones and tablets: a finger meets each control on 44 px (24 px in a table), no text is smaller than 11 px, nothing is cut off, and nothing scrolls sideways but what is made for it. `touch-soak` is an evening on the music stand: 30 rounds of Play, Next, a call, another app and another view, after which the page holds no more memory, audio nodes, listeners, workers or locks than after the sixth.

`test/unit/shared.test.mjs` runs the modules of `shared/` with stand-ins for the browser, and imports every file without the optional APIs.

## Appendix A. Analysis-model facts (ANA)

Section numbers match the `[ANA §x]` citations. Sources: the Hugging Face API and model cards of the four registry repos (§2.2), the ONNX graphs, and the upstream sources: openmirlab beat-this-infer @ `d8bc726b8778a4d0d7082085495db0e015a54311`, musetric `packages/cqt` and `packages/ai`, LinkSeg-web (ported at `694d273`), upstream LinkSeg and msaf's Foote implementation (`msaf/foote.py`). Ported code carries attribution headers (§0.2). Where this appendix defines something the sources leave open (§A3.4, §A3.5, §A4.3 beat chords, §A5), it is this project's design, marked **(design)**.

### A0. Registry and runtime

The registry rows are in §2.2. Model I/O:

| id | Inputs | Outputs | Notes |
|---|---|---|---|
| `beatthis` | `spect` float32 `[batch, frames, 128]`, batch and frames **dynamic** | `beat`, `downbeat` float32 `[batch, frames]`, **logits**, in that order | Beat This! `small0` (CPJKU, upstream `b95c8ab0c58c2d9fcfd40508ae8dffbc05ac4f5c`), FP32, opset 17. No front end, peak picker or DBN inside. Card: max logit difference vs PyTorch 2.8e-5. |
| `linkseg` | `mel` float32 `[N, 1, 64, 64]`, N dynamic (N = beats after §A3.2), layout `[n·4096 + mel·64 + t]` | `bound` `[N − 1]` (already sigmoid), `label` `[N, 7]` (logits), `apred` `[N, N, 3]` (logits) | LinkSeg 7-class. |
| `chordmini` | `features` float32 `[16, 108, 144]`, **static** (exactly 16 windows of 108 frames; any other batch fails in the first rewritten `Transpose`) | `logits` float32 `[16, 108, 170]` | ChordMini ChordNet 2E1D. A silent frame (`log(1e-6)` everywhere) decodes to class 169 (`N`). Normalisation is inside the graph: `(x − (−2.2279880046844482)) / (1.719132900238037 + 1e-8)`. Windows never interact, so zero-padded windows change no real logit. |
| `cqtplan` | — | — | the CQT plan that defines ChordMini's input features (§A4.2); a matched pair with `chordnet.onnx` |

**Runtime recommendation.** All analysis models run on the **WASM EP** in the analysis worker (the GPU belongs to separation), `graphOptimizationLevel: 'all'`, sessions created lazily on first use and released with the worker; on phones and tablets they run in the import worker, where each session ends with its stage (§15.4). Their downloads total ≈ 29 MB (§5.4).

### A1. Buffers

Mono is the arithmetic mean `(L + R)/2` (ChordMini's card names the arithmetic-mean downmix). Every analysis model takes 22,050 Hz mono (`decimate2`, §2.6). Never peak-normalise: Beat This!'s `log1p(1000·mel)` and ChordMini's `log(|CQT| + 1e-6)` with fixed in-graph statistics are level-sensitive. Harmonic stems: 6-stem bass + guitar + piano + other, 4-stem bass + other. Backing stems: every stem except the instrument stem.

### A2. Beats and downbeats (Beat This! + DBN)

#### A2.2 Front end

Exactly openmirlab `LogMelSpect` (torchaudio `MelSpectrogram(sample_rate=22050, n_fft=1024, hop_length=441, f_min=30, f_max=11000, n_mels=128, mel_scale='slaney', normalized='frame_length', power=1)` then `log1p(1000·x)`), restated:

```
x: mono float32 @ 22,050 Hz, n samples
xp = reflect-pad(x, 512 each side)
T  = 1 + floor(n / 441)                       (50 frames per second)
frame t = xp[441·t : 441·t + 1024] · hann1024 (periodic: 0.5 − 0.5·cos(2πk/1024))
mag[t, f] = |rfft(frame t)[f]| / sqrt(1024),  f = 0..512
S[t, m]   = log1p(1000 · Σ_f mag[t, f] · FB[f, m]),  m = 0..127
FB = melFilterbank({nFreqs: 513, fMin: 30, fMax: 11000, nMels: 128, sampleRate: 22050, scale: 'slaney'})
     (torchaudio melscale_fbanks, norm none, computed in float32; equals musetric mel-filterbank.bin within 2e-5)
```

#### A2.3 Chunking and inference

Beat This! `split_piece` with `chunk = 1500`, `border = 6`, aggregation `keep_first` (with another `chunk` C, read C for 1500, C − 12 for 1488 and C − 6 for 1494):

```
starts = [-6, -6 + 1488, -6 + 2·1488, …] while start < T − 6
if T > 1488: starts[last] = T − 1494
for s in starts:
  piece = S[max(s, 0) : min(s + 1500, T)]
  pad left max(0, −s) zero rows, pad right max(0, min(6, s + 1500 − T)) zero rows
  run the model on piece (one window per run), keep logits[6 : len − 6]
  write them to frames [s + 6, s + 6 + kept)            processing the chunks in reverse order,
                                                       so earlier chunks win where they overlap
```

#### A2.4 Peaks, DBN and sanity flags

**(a) Minimal peaks** (Beat This! `Postprocessor(type='minimal', fps=50)`): a frame is a peak if its logit equals the maximum over ±3 frames and is > 0; runs of peaks ≤ 1 frame apart merge to their mean frame; time = frame / 50. Each downbeat snaps to the nearest beat.

**(b) DBN** (`dbnDownbeats`): a port of musetric `packages/ai/src/rhythm/downbeatTracker.ts` (MIT), cross-checked against openmirlab `bar_tracking` (madmom's `DBNDownBeatTrackingProcessor`, BSD/MIT lineage). Parameters: `beats_per_bar = [3, 4]`, `min_bpm = 55`, `max_bpm = 215`, `fps = 50`, `num_tempi = 60` (at 50 fps the integer beat intervals 14…55 frames number 42, so every integer interval is a tempo state), `transition_lambda = 100`, `observation_lambda = 16`, `threshold = 0.05`.

```
p_b = clamp(sigmoid(beatLogit)),  p_d = clamp(sigmoid(downLogit)),  clamp(p) = p·(1 − 1e-5) + 0.5e-5
activation[t] = [max(p_b − p_d, 0.5e-5), p_d]
decode only frames first…last where either component ≥ 0.05 (no beats outside)
intervals = roundHalfEven(60·fps/215) … roundHalfEven(60·fps/55)
tempo transition at a beat boundary: P(from → to) ∝ exp(−100·|to/from − 1|), entries ≤ 2^−52 set to 0, rows normalised
observation: the first 1/16 of each beat period is a beat state (the bar's first beat: a downbeat state):
  log P = log(activation[t][1]) on downbeat states, log(activation[t][0]) on other beat states,
          log((1 − Σ activation[t]) / 15) elsewhere
Viterbi per meter (compact backpointers); the meter with the higher log-probability wins
```

The golden fixture `dbn-golden.json` (openmirlab Python port on the same logits) decides any detail this summary leaves open, including madmom's beat-position correction.

**Sanity flags** (`gridFlags`): `fMeasure` = beat F-measure (±70 ms) between the DBN beats and the minimal peaks; `nearBound` = the DBN song tempo is within 3 BPM of 55 or 215; `uncertain = fMeasure < 0.8 || nearBound`.

#### A2.5 Grid **(design)**

`beatInBar` from the DBN (1 = downbeat). Bars start at downbeats; beats before the first downbeat are the pickup (`pickupBeats`). `beatConf[j]` = max `sigmoid(beatLogit)` within ±2 frames of beat j. User overrides: `meter` re-runs the DBN with only that meter; `tempoScale: 2` inserts the midpoint between consecutive beats, `0.5` drops every second beat keeping the downbeats, then beats are renumbered; `downbeatShift ±1` rotates `beatInBar` by one beat.

The DBN reports beats on the 20 ms frame grid, so medians of its intervals would snap (180 BPM would read as 176.47). Therefore:
- **Beat times.** `refineBeats` moves each DBN beat to the centroid of sigmoid(beat logit) over its frame ± 2 (narrowed symmetrically at the ends of the logits), in stage A and `an/regrid`.
- **Local tempo** (`localBeatLengths`, js/contracts/grid.js, shared by `buildGrid` and `Grid.beatLenAt`): the weighted least-squares slope of beat time against beat number over beat j's own interval ± h0 beats, h0 = clamp(ceil(3 s / median interval), 4, 16) (9 at 180 BPM, 6 at 120, 4 below 80 BPM), shifted inside the song at its ends. ±4 beats alone are too few: a real band scatters about ±12 ms around a click, which moves such a slope by more than 1% at 180 BPM. Weights are (beatConf / median beatConf)², at least 0.02; while a window's weight is below 0.6 × its beat count (a break, a ring-out, where the DBN places beats without evidence) it widens by 1.5×. When the centred fit's RMS residual exceeds 6% of the median interval and the window starting or ending with beat j's interval fits with less than half of it, that one-sided slope is used (a tempo step is not smeared; the first beat of the new tempo has the new length). An interval of k ≥ 2 local periods (a dropped beat) advances the beat number by k. Constants: `TEMPO_EST`. `localBpm[j]` = 60 / that length.
- **Song tempo** (`songBeatLength`): 60 / the median local beat length; when ≥ 75% of the beats are within 1.5% of it (a steady song), the pooled least-squares slope over the runs of those beats (one intercept per run). A song whose tempo varies gets its median tempo.
- Every loaded analysis gets its tempo derived this way (§4.7). Tests: `test/unit/grid-tempo.test.mjs`.

#### A2.6 Test vectors

`chunkStarts(3751)` → `[-6, 1482, 2257]`. ONNX parity fixtures (onnxruntime CPU on the registry files) in `$S/refdata/analysis/`: `bt_in.f32` (1500 × 128) → `bt_beat.f32`, `bt_down.f32`; `bt_in2.f32` (900 × 128) → `bt_beat2.f32`.

### A3. Sections (LinkSeg, Foote fallback)

#### A3.1 Model and licence

LinkSeg 7-class: M. Buisson, B. McFee, S. Essid, *Using Pairwise Link Prediction and Graph Attention Networks for Music Structure Analysis*, ISMIR 2024 (upstream `morgan76/LinkSeg`). The ONNX port's card states CC-BY-4.0 for architecture and weights and requires that attribution; the claim comes from the porter (elicwhite), so the README and `VENDOR.md` carry the attribution. JS port source: LinkSeg-web @ `694d273` (MIT).

#### A3.2 Inputs (LinkSeg-web `windows.ts`, `mel.ts`)

```
beat frames f = floor(t · 22050 / 256) for every DBN beat time t; add 0; sort; unique
while count > 1500: keep every second frame
bt = f · 256 / 22050                        (the beat times the model "sees"; needed for decoding)
padded = edge-pad(mix22k, 8191 each side)   (repeat the first/last sample)
window i = padded[floor(bt_i · 22050) : + 16382]
per window: reflect-pad 512, periodic Hann 1024, hop 256, 64 frames, power |X|²,
            HTK mel (513 → 64, 0–11,025 Hz, norm none; LinkSeg-web ships it as mel-fb.json),
            10·log10(max(x, 1e-10)) → 64 × 64, written [mel·64 + t]
```

Fewer than 4 beats → no LinkSeg (Foote).

**Windows of beats.** The heap of a run grows with the square of its beats: on ORT's plain build 281 MiB for 256 beats, 413 for 384, up to 869 for 600, 1.8 GiB for 900, and a run of 1,490 beats fails even with 4 GiB. `runLinkSegSong` gives a song of more than `whole` beats, or one whose single run failed, to `runLinkSegWindows`: windows of `window` beats every `hop` beats, the last one ending with the song.
- Where windows overlap, the logits of each beat, boundary and pair of beats are averaged, with weights that fall towards the edges of a window.
- A pair of beats that no window holds is asked for in an extra run over two half windows that do not touch, so that a chorus is found again at the other end of the song. That makes 15 runs of 256 beats for a song of 670 beats, and 45 for 1,200.
- Against one run over the song, on four medleys of the test songs (450 to 820 beats): between four section starts fewer and three more are found; two beats share a letter, or not, as in the one run for 77–100 % of all pairs; and the extra runs save repeats: with windows of 256 beats 0–48 % of them are lost, without the extra runs 17–66 %. The letters only colour the timeline.

#### A3.3 Outputs and decoding (LinkSeg-web `decode.ts`, a byte-faithful port of LinkSeg `post_processing.py`)

Label class order: **0 silence, 1 verse, 2 chorus, 3 intro, 4 outro, 5 inst, 6 bridge**. Decoding: midpoints of consecutive `bt`; boundary peaks of `bound` over a ±8 s window (left maximum over the window, empty → 0; right maximum, empty → 10; peak if above both and above `tau = 0`); segments between `[0, peaks…, last]`; each segment's label is the mode (smallest class on ties) of the per-beat `argmax(label)` (first maximum on ties). `apred` classes (from LinkSeg's training target `SSM_segment + SSM_merged`): 0 = different label, 1 = same label in a different segment, 2 = same segment. `psame(i, j) = softmax(apred[i, j])[1] + softmax(apred[i, j])[2]`.

`decodeSegments` also returns `sameSegment` = softmax(apred)[2] (N × N) when it is given `apred`, for §A3.4 step 3b; the decoded boundaries and labels are exactly LinkSeg-web's.

#### A3.4 `toSections` **(design)**

1. Snap each boundary to the nearest downbeat; drop duplicates.
2. Merge any section shorter than 2 bars or 3.5 s (`MIN_SECTION_S`; two bars at 180 BPM last 2.7 s) into the neighbour with the higher mean `psame` to it, the shortest first.
3. Phrase prior: a boundary that is within ±1 bar of a multiple of 4 bars from the previous boundary moves onto it, if the `bound` activation there is at least 0.8 × the original peak.
4. Groups: two sections are in the same group when the mean `psame` over their beat pairs is > 0.5 and their lengths differ by ≤ 25%; groups get letters A, B, C … in order of first appearance.
5. Label: the mode of the decoded labels over the section's beats. Names: "Intro", "Verse", "Chorus", "Bridge", "Outro", "Silence", "Solo / Instrumental" (`inst`), plus the occurrence number when the label occurs more than once ("Verse 2").

**Step 3b, weak same-label boundaries** (`mergeWeakBoundaries`, after step 3 and before the groups). LinkSeg's decoder takes one peak in every ±8 s window, so long passages come out as 8-bar blocks. Two neighbouring sections with the same label merge when the boundary between them is weak (`isWeakBoundary`), i.e. either
- LinkSeg's link head puts both sides in one segment: the mean P(same segment) = softmax(apred)[2] between the beats of the last 8 bars before the boundary and those of the first 8 bars after it (each window clipped to its section; `SAME_SEGMENT_BARS`, averaged over both orders) is ≥ 0.5 (`SAME_SEGMENT_P`), or
- its activation is below 0.1 (`WEAK_BOUNDARY_ACT`; the decoded peak of `bound`, or the activation at the bar line the phrase prior moved it to) and the link head does not clearly separate the sides: P(same segment) ≥ 0.4 (`WEAK_ACT_SAME_SEGMENT_P`; without `sameSegment`, the §2.8 minimum input, the activation decides alone). The floor protects real boundaries whose activation is only just above 0.1.

The weakest boundary goes first (the larger of (0.1 − act)/0.1, when the activation test applies, and (P − 0.5)/0.5), and the test is repeated on the merged sections. Boundaries between different labels are never touched, and a boundary that is not weak stays, so two sections with one label can still be neighbours ("Verse 1", "Verse 2") when the model separates them. The window is local because P(same segment) falls with distance even inside one segment; a whole-section mean would leave long passages in pieces and depend on the merge order. Foote sections (all `unknown`) skip step 3b; it needs LinkSeg's outputs.

The real-song suite asserts that ≥ 0.8 of the kept boundaries lie within 1 bar of an arrangement change and that they are the label-preserving optimum for the section count (`sections.nearChange`, `sections.optimum`, §13.7); `test/unit/structure.test.mjs` rebuilds a real song's sections from its stored outputs when `SESSION_REALSONGS` is set (§2.8).

#### A3.5 Foote fallback **(design, after msaf `foote.py`)**

Beat-synchronous features: the Beat This! mel (128) averaged per beat, z-scored per dimension, concatenated with a 12-bin chroma from a 4096-point FFT of `mix22k` (hop 2048, 80 Hz–5 kHz, L2-normalised, weight 0.5). Cosine self-similarity matrix; Gaussian-tapered checkerboard kernel of 16 beats; novelty peaks at least 8 beats apart and above mean + 0.5·std of the novelty; boundaries snapped to downbeats and post-processed by §A3.4 steps 2–3. Groups: sections whose mean feature vectors have cosine similarity > 0.9 share a letter. Every Foote section has `label: 'unknown'` and is named "Section A", "Section A 2", ….

### A4. Chords and key

#### A4.1 ChordMini vocabulary and windows

170 classes: for each root in `C, C#, D, D#, E, F, F#, G, G#, A, A#, B` (root r = 0…11), the 14 qualities `min, maj, dim, aug, min6, maj6, min7, minmaj7, maj7, 7, dim7, hdim7, sus2, sus4` at index `14·r + q` (the major chord is written as the bare root, e.g. `'C'`, the others as `'C:min'`, `'C:maj7'` …); then `168 = 'X'` (unknown) and `169 = 'N'` (no chord). Features are frames of the CQT of `harm22k` (§A4.2: 144 bins, hop 2048, 92.88 ms per frame). The frames are cut into windows of 108, the windows grouped into runs of 16; the last run is zero-padded to 16 × 108 frames, and the logits of padded frames are dropped. ONNX parity fixture: `cm_in.f32` (16 × 108 × 144) → `cm_logits.f32`.

#### A4.2 CQT plan and transform (port of musetric `packages/cqt`, `planDecode.es.ts`)

`cqt-plan.bin`, little-endian, generated by librosa 0.11.0 (`generator` string inside): a 128-byte header, then the payload (file length = 128 + payload bytes).

| Offset | Type | Field | Value in the registry file |
|---|---|---|---|
| 0 | u32 | magic | `0x5451434D` |
| 4 | u32 | version | 1 |
| 8 | u32 | header bytes | 128 |
| 12 | u32 | output kind | log magnitude |
| 16 | f64 | sample rate | 22050 |
| 24 | u32 | hop | 2048 |
| 28 | u32 | nBins | 144 |
| 32 | u32 | bins per octave | 24 |
| 36 | u32 | early downsample count | 1 |
| 40 | f64 | fmin | 32.70319566257483 (C1) |
| 48 | u32 | octave count | 6 |
| 52 | u32 | downsample tap count | 255 |
| 56 | u32 | coefficient count | 1818 |
| 60 | u32 | payload bytes | file length − 128 |
| 64, 68 | u32, u32 | generator string length, offset | |
| 72…92 | u32 × 6 | offsets of: octave table, rowOffsets, fftBins, coefs, binLengths, downsample half-filter | |

Octave records (32 bytes each): u32 index, f64 sample rate, u32 hop, u32 FFT size, u32 binStart, u32 binCount. In this file octave `o` = 0…5 has sample rate `11025 / 2^o`, hop `1024 / 2^o`, FFT 512, `binStart = 120 − 24·o`, `binCount = 24`. Arrays: `rowOffsets` u32[145], `fftBins` u32[1818], `coefs` f32[2 × 1818] (re, im), `binLengths` f32[144] (unused for log magnitude), downsample half-filter f32[128] (the symmetric 255 taps are `[half reversed, half[1:]]`; Kaiser low-pass, cutoff 0.48, β 12, delay 127, gain √2).

```
levels[0] = harm22k;  levels[k+1] = downsample(levels[k])   for k = 0 … early + octaves − 2
  downsample(x)[i] = √2 · Σ_tap h[tap] · x[2i + tap − 127]    (zeros outside x; output length ceil(n/2))
frames = min over octaves o of 1 + floor(len(levels[1 + o]) / hop_o)
octave o: s = levels[1 + o] zero-padded by 256 on each side; for t < frames:
  X = rfft(s[hop_o·t : hop_o·t + 512])   (no window: it is folded into the coefficients)
  for b in binStart_o … binStart_o + 23:  F[t, b] = ln(|Σ_{k=rowOffsets[b]}^{rowOffsets[b+1]−1} X[fftBins[k]]·coef[k]| + 1e-6)
```

A 440 Hz sine peaks at bin 90 (log2(440/32.703) × 24 = 90.0).

#### A4.3 Decoding

Smoothing exactly as musetric `smoothArgmax.wgsl`: for frame `i` in window `w = floor(i/108)`, sum the logits of frames `i − 4 … i + 4` that lie inside the same 108-frame window (padded frames inside the last window count; windows are never crossed), and take the argmax (first maximum on ties). Segments are runs of equal index. **(design)** Beat chords: the chord of beat `j` is the most frequent smoothed index among frames whose start time `k · 2048 / 22050` lies in `[beat_j, beat_{j+1})` (the nearest frame if none), with `beatChordConf[j]` = that index's share of those frames. `triadOf(idx)`: maj, maj6, maj7, 7 → `{root, q: 'maj'}`; min, min6, min7, minmaj7 → `'min'`; dim, dim7, hdim7 → `'dim'`; aug → `'aug'`; sus2, sus4 → `'sus'`; X, N → `null`.

#### A4.4 BTC

The BTC alternative (`m_andremi/btc_majmin.onnx`, major/minor only) is not implemented (D12).

#### A4.6 Key

Krumhansl–Kessler profiles (index 0 = tonic):

```
major = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88]
minor = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17]
```

Histogram: every beat whose chord is not X or N adds `1/|tones|` to each of its chord tones (pitch classes relative to the root: maj {0,4,7}, min {0,3,7}, dim {0,3,6}, aug {0,4,8}, min6 {0,3,7,9}, maj6 {0,4,7,9}, min7 {0,3,7,10}, minmaj7 {0,3,7,11}, maj7 {0,4,7,11}, 7 {0,4,7,10}, dim7 {0,3,6,9}, hdim7 {0,3,6,10}, sus2 {0,2,7}, sus4 {0,5,7}). Key = the argmax of the Pearson correlation between the 12-bin histogram and the 24 rotated profiles; `conf` = best minus second-best correlation; `alt` = the second best.

### A5. Jump graph **(design)**

The constants below live at the top of `jumpgraph.js` (`JUMP`) so the bench can tune them.

#### A5.1 Per-beat features (`beatFeatures`)

For each beat interval: **timbre** = mean over the interval of 20 log-mel bands of `backing22k` (`melFilterbank` slaney, 1024-point FFT, hop 512, 30 Hz–11 kHz, `log10(1e-6 + x)`), z-scored per band over the song; **chroma** = the mean over the interval of `exp(F)` from §A4.2's CQT of `harm22k`, folded to 12 pitch classes (bin `b` → class `(b/2) mod 12` rounded down), L2-normalised; **loudness** = RMS of `backing22k` in dBFS; **conf** = `beatConf`.

#### A5.2 Distances

```
Dbeat(i, j) = 0.5 · (1 − cos(chroma_i, chroma_j))  +  0.35 · min(1, mean|timbre_i − timbre_j| / 2)  +  0.15 · min(1, |loud_i − loud_j| / 6 dB)
Dbar(a, b)  = mean over k of Dbeat(firstBeat_a + k, firstBeat_b + k)   if beatCount_a = beatCount_b, else ∞
Dseam(c → l) = ½ · (Dbar(c − 1, l − 1) + Dbar(c, l))      cut at the bar line that starts bar c, land at the one that starts bar l
               (Dbar(c, l) alone when l = 0)
```

#### A5.3 Rules, τ and quality

Hard rules (∞ when violated): cut and land on downbeats only (bar lines); `|c − l| ≥ 2`; equal beat counts (no meter mismatch); when both `beatChordConf` ≥ 0.6, the chord of the first beat of bar `l` equals that of bar `c` (the chord the listener expects); neither `x_c` nor `x_l` lies more than 0.15 s inside a vocal phrase (`vocalPhrases`: runs where `vocalsRms` > max(p90 − 20 dB, −45 dBFS), gaps < 0.4 s merged, runs < 0.5 s dropped); no cut or landing inside fade-out bars (bars of the last section whose backing level is > 10 dB below the song's median bar level). Soft preference: `q = (Dseam / τ) × (0.8 if l starts a section, else 0.9 if l starts a 4-bar phrase of its section, else 1)`. Adaptive `τ`: the smallest value such that at least `ceil(nBars / 4)` cut bars have an edge with `Dseam ≤ τ`, clamped to `[p10, p50]` of all finite `Dseam`. Tiers: q ≤ 0.5 seamless, ≤ 1 good, > 1 explicit cues only, ∞ forbidden (§9.2).

Rule details:
- **Section-boundary exemption** (`JUMP.boundaryExempt = true`, D22): a seam that cuts at a section boundary (a section start or the song end) **and** lands on a section start is exempt from the chord rule and the vocal rule; its q comes from Dseam alone, and every other hard rule (distance, meter, fade) still applies. Mid-section seams keep both rules. Without it songs whose vocal phrases run through sections, or whose choruses are followed by different chords, have no edge into any chorus start; at a section boundary a new harmony is expected and singers phrase by sections. Exempt repeats still land in the "explicit cues only" tier (§9.2), so automatic moves never use them. `jumpDetails({…, boundaryExempt: false})` gives the strict reading, and the analysis-b page reports both every run.
- **The chord rule compares triads** (`beatTriad`: root and maj/min/dim/aug/sus; null = X/N) and applies only when both `beatChordConf` ≥ 0.6. It does not apply at c = nBars (no bar follows the cut).
- **Song edges:** cut bar lines run 0 … nBars and landings 0 … nBars − 1. Dseam keeps the terms that exist: `Dbar(c, l)` alone when l = 0 or c = 0, `Dbar(c − 1, l − 1)` alone when c = nBars (the song-end line, needed by `again` on the last section and by vamps that end with the song).
- **Fade-out:** no cut out of a fade-out bar (bar c − 1) and no landing on one (bar l); cutting at the line where a fade begins (bar c) is allowed, since it skips the fade.
- **τ clamp:** the `[p10, p50]` clamp is taken over the Dseam of seams that pass every hard rule, not over all finite Dseam: otherwise the `|c − l| < 2` seams (Dseam ≈ 0) pull p10 toward 0. The τ floor is 1e-6.

#### A5.4 Cue tables

Always filled for every bar or section, whatever τ (entries may be > 1 or ∞): `againQ[s]` = q of (end bar of section s → its start bar); `nextQ[b]` = q of (b → start of the section after the one containing b); `outQ[b]` = q of (b → start of the outro target: the last section labelled `outro`, else the last section, else the last 2 bars); `vampQ[n][b]` for n ∈ {1, 2, 4} = q of (b + n → b), for bar groups aligned to their section start. A next-cue in phrase mode picks the best of the next phrase boundaries; by default the next bar line is used (D13).

The outro target skips a silent tail: the last section labelled `outro`, else the last section **not labelled `silence`**, else the last section (`outroSectionIndex` in `jumpgraph.js`; `BarGraph.outroTarget` in `js/nav/bar-graph.js` uses the same rule, so `outQ` and the `out` cue agree). LinkSeg labels a song's trailing ring-out `silence` ; jumping there would only stop the band, and `out` pressed inside that tail ends the song as inside an outro.

#### A5.5 JSON

`jump = {version: 1, tau, edges: [{from: c, to: l, d: Dseam, q}] (≤ 4 per cut bar with q ≤ 1, best first), vampQ: {1: [], 2: [], 4: []}, againQ: [], nextQ: [], outQ: []}`; ∞ is written as `null`.

### A6. Follower features

The follower uses GF §2 with the §8.3 amendments, not Matchmaker's LSE feature (D1).

### A7. Parallelism

Stage A needs only the mix, so on a desktop it runs in parallel with separation: separation on WebGPU (or WASM), analysis on the WASM EP in its own worker (§3.1, D3).

### A8.6 Browser check

Headless Chrome for Testing (full build) offers WebGPU to ORT-web (`maxStorageBufferBindingSize` 4 GiB on Apple silicon) with `crossOriginIsolated` true under a COOP/COEP server. The ONNX parity fixtures of §A2.6 and §A4.1 come from onnxruntime CPU in Python; the pages `analysis-a` and `analysis-b` check ORT-web against them.
