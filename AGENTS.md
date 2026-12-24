# equalization.rocks

A client-side audio workbench with three tabs, built on the Web Audio API. **Session Musician** is the first tab and the default one: a musician picks a song file, the tab separates it into stems, mutes the player's instrument and plays the rest of the band back, which can follow the player's tempo and position and take footswitch cues; it runs in Chrome and Edge 135 or later. **Signal Chain** plays one audio file through effect cards that the user adds, reorders, and removes between a fixed Source and Output. **Mixer** loads a multitrack session, a .zip or several loose audio files, into one channel strip per track and plays every track in sample-accurate sync. It can also split one finished song on the GPU into six instrument stems, which then play like any session. Nothing is uploaded; all decoding and processing happen in the browser.

## Tech Stack

- **Web Awesome Pro** loaded via CDN kit script -- all UI components (`wa-page`, `wa-tab-group`, `wa-card`, `wa-dropdown`, `wa-button`, `wa-icon`, `wa-slider`, `wa-file-input`, `wa-scroller`, `wa-tooltip`, `wa-progress-bar`, `wa-callout`, `wa-divider`; Session Musician adds `wa-dialog`, `wa-select`, `wa-option`, `wa-switch`, `wa-checkbox`, `wa-radio-group`, `wa-radio`, `wa-input`, `wa-number-input`, `wa-details`, `wa-button-group`, `wa-badge`, `wa-spinner` and a nested `wa-tab-group`) and Font Awesome icons
- **Web Audio API** -- native nodes in every tab, plus an AudioWorklet processor that streams Mixer tracks; Session Musician adds AudioWorklets for capture and loopback recording, and Signalsmith Stretch for tempo changes without pitch changes
- **Web Worker, DecompressionStream, OPFS** -- the Mixer reads zips, unpacks audio, and stores it off the main thread; Session Musician keeps its songs, stems and analysis in OPFS under `session/v1/`
- **WebGPU and ONNX Runtime Web 1.31.1** -- split a song into stems with the HTDemucs-6s model. The runtime's entry module and wasm glue are vendored in `vendor/`; its 28.7 MB wasm comes from jsDelivr (unpkg as a second mirror) with Subresource Integrity, because Cloudflare Pages caps an asset at 25 MiB. The 216 MB model downloads from Hugging Face at a pinned revision. Session Musician also runs SCNet, Beat This!, LinkSeg and ChordMini through the same runtime
- **Cross-origin isolation, SharedArrayBuffer, Web Locks** -- `_headers` isolates the page so Session Musician gets shared memory and wasm threads; a Web Lock keeps Session Musician to one browser tab
- **Web MIDI, Web Bluetooth, WebHID, WebUSB** -- footswitches in Session Musician
- **Vanilla JS modules** -- no framework, no bundler, no transformation. The site runs straight from the repository; `tools/build-site.mjs` only copies the published files (see Publishing)
- Static HTML/CSS/JS served directly

## File Structure

| File | Purpose |
|---|---|
| `index.html` | Page shell: `<wa-page>` header with the theme picker, `<main id="main-content">` around a `wa-tab-group` with the Session Musician, Signal Chain and Mixer panels, the Signal Chain's floating Add button, and `#session-overlays` (Session Musician's live region and dialogs). Session Musician's markup lives in two templates at the end, `#tpl-session-gate` and `#tpl-session`. Loads only `app.js` |
| `app.js` | Entry module: imports `signalchain.js` and `mixer.js`, calls `initTabs()`, imports `js/boot.js` the first time the route's tab is Session Musician, and applies the color theme from the header picker |
| `tabs.js` | The one owner of the selected tab, the URL hash and `document.title` for every tab: `route()`, `onRoute()`, `navigate()`, `activeTab()`. No DOM or `location` access at import, so Node can import it |
| `_headers` | Cloudflare Pages headers for every path: COOP `same-origin` and COEP `credentialless` (see Isolation) |
| `js/` | Session Musician's code: `js/boot.js` (browser gate, lock, mount), `js/app.js` (composition root), feature modules and views. `docs/ARCHITECTURE.md` §1 lists every file |
| `workers/`, `worklets/` | Session Musician's Web Workers (separation, analysis, file I/O, follower) and AudioWorklet processors (capture, loopback recorder) |
| `signalchain.js` | Signal Chain tab: chain state, render loop, add/delete/move/reset logic, Web Audio graph, and the Add button's visibility |
| `effects.js` | `EFFECTS` metadata and the `makeImpulseResponse` and `makeDistortionCurve` DSP helpers, shared by Signal Chain and the Mixer |
| `mixer.js` | Mixer tab: panel UI, AudioContext, strip and bus graph, transport, meters, teaching tooltips, and the split flow (song decode, status, errors) |
| `mixer-worker.js` | Module Worker, one per session: zip, WAV, and AIFF reading, unpacking, 16-bit storage of tracks or split stems, and chunk serving |
| `mixer-worklet.js` | AudioWorklet processor `track-player`: plays one track from streamed chunks at absolute context frames, with a built-in gate and compressor |
| `separation-worker.js` | Module Worker, one per split: the protocol with main, the segment loop that runs the model and the inverse STFT, the repeat check, and error codes |
| `separation-runtime.js` | Loads ONNX Runtime (vendored entry, SRI-checked wasm), probes WebGPU, and creates the inference session |
| `separation-model.js` | The pinned HTDemucs-6s model: Hugging Face download with Range resume, OPFS cache, SHA-256 check, and a memory fallback |
| `vendor/` | Byte copies of ONNX Runtime Web 1.31.1, fft.js 4.0.4 and the patched Signalsmith Stretch 1.3.2 with their MIT licenses. The Mixer and Session Musician load the same ORT and fft.js files |
| `vendor/VENDOR.md` | Sources, versions, SHA-256 hashes and licences of every vendored file, the run-time models and the ported code. `test/unit/vendor.test.mjs` parses its tables, so keep their format |
| `styles.css` | Chain layout, connector lines, EQ slider sizing, the Add button, the Mixer's layout, strips, faders, and meters, and a short "Session Musician" section at the end |
| `assets/` | Favicons, app icons, web app manifest, Open Graph card, and `generate.py`, which renders the raster images |
| `robots.txt`, `sitemap.xml` | Crawler directives; must stay at the site root |
| `test/` | Unit tests (`test/unit`, Node), browser pages and specs (`test/browser`), fixtures and the optional real-song suite |
| `tools/` | Dev server (`serve.py`), browser test runner and launcher (`run-browser-tests.mjs`, `pw.mjs`), site build (`build-site.mjs`), model fetcher, vendoring, test-song and static-check scripts |
| `docs/` | `docs/ARCHITECTURE.md`, Session Musician's architecture (code comments cite its section numbers), and `docs/research/`, the research notes it cites |
| `package.json` | `"type": "module"` (Node loads the repository's `.js` files as modules) and the unit-test script; the Web Awesome npm package for reference only |
| `README.md` | Public project description, credits and license |

## SEO and Icons

`index.html` carries the description, canonical link, Open Graph and Twitter card tags, and `WebApplication` JSON-LD. The canonical, `og:url`, `og:image`, and JSON-LD URLs are absolute to `https://equalization.rocks/`, since social crawlers reject relative image URLs. Keep the description identical across the meta tag, `og:description`, the JSON-LD, and `assets/site.webmanifest`.

`assets/favicon.svg` is the hand-placed Font Awesome Pro `message-music` duotone glyph and the single source for every other icon. `uv run assets/generate.py` reads its two paths and renders `og-image.png`, the app icons, and `favicon.ico`, using Inter fetched from Fontsource and colors from the kit's elegant palette. Commit the rendered images; nothing renders them at deploy time.

## Tabs and the URL

- **Order**: Session Musician, Signal Chain, Mixer. Session Musician is the first `wa-tab`, so it is the default with no `active` attribute on `#tabs`.
- **Owner**: `tabs.js` owns the selected tab, the URL hash and `document.title`. Code that needs the selected tab reads `route()` or `activeTab()` and subscribes with `onRoute(fn(route, previous, cause))`; nothing reads `tabs.active`, `location.hash` or writes the title. A subscriber is called once when it joins, with the cause of the latest route change (`'init'`, `'user'`, `'url'` or `'code'`). `app.js` calls `initTabs()` once, after the host modules are imported.
- **Activation**: `#tabs` (and Session Musician's nested `#session-views`) have `activation="manual"`: arrow keys move focus along the strip, and Enter, Space or a click selects. Selecting a tab rewrites the URL, can start Session Musician, and stops the Mixer's transport, so arrows must not select.
- **Hashes**: `#session`, `#session/<view>` (`library`, `play`, `footswitch`, `bench`), `#signal-chain`, `#mixer`. The old Session hashes `#library`, `#play`, `#footswitch`, `#bench` are read and rewritten to `#session/<view>`. Every other hash, `#main-content` included, is foreign: it is ignored and never rewritten. An empty hash at load is the default route, and nothing is written. An empty hash reached by Back (`hashchange`) is also the default route, and the static title comes back.
- **History**: tab and view picks use `history.replaceState`, so they add no history entry. Only real fragment links add entries, such as `<a href="#session/library">` inside Session Musician.
- **Title**: written only while the hash names a route: `Play · Session Musician · Equalization Rocks!`, `Mixer · Equalization Rocks!`. While the hash names none, the static `<title>` stays.
- **Reload**: every pick is in the URL, so a reload returns to the same tab and view. One exception: after the skip link the hash is `#main-content`, which names no route, so a reload before the next pick opens the default tab.
- **Restoring at load**: when the hash names another tab, `initTabs()` sets the `active` attribute on `#tabs`. That works before and after the group's first update; the first selection may fire no `wa-tab-show`, so code that must know the tab at load reads `activeTab()`.

## Signal Chain

- **State**: `chain` array of `{ id, type, params }` objects in `signalchain.js`; `outputVolume` scalar; Web Audio refs (`audioCtx`, `sourceNode`, `outputGainNode`, `activeNodes`)
- **Rendering**: Source card and output card are created once at init and persist across renders. An `#effects-container` div between them is rebuilt on every state change. Slider `input` events update `params` and `AudioParam` values in-place without re-render.
- **Audio graph**: `initAudio()` creates AudioContext and MediaElementSourceNode lazily on first file selection. `buildAudioGraph()` reconnects the full chain (source → effects → outputGain → destination) at the end of every `render()` call. Each effect stores its audio nodes on `effect._audioNodes` for real-time parameter updates from sliders.
- **Events**: `wa-select` on the Add dropdown (a floating action button in the bottom-right corner, outside `<wa-page>`, using `placement="top-end"` so the menu opens upward); click delegation on `#chain` for action buttons (`data-action` / `data-id` attributes)
- **Tabs**: the Add button starts with the `hidden` attribute in the markup; `syncFab(activeTab())` shows it when the page opens on Signal Chain, and `wa-tab-show` and `wa-tab-hide` on `#tabs` (with `e.target === tabs`) hide it outside this tab and pause the player when the tab is left. Read the selected tab from `tabs.js`, never from `tabs.active` (see Tabs and the URL).
- **Effect types** defined in the `EFFECTS` map in `effects.js` with label, icon, description, and `defaults` for initial parameter values. The Mixer reuses the descriptions in its tooltips.
  - **Equalization**: 9-band graphic EQ (32 Hz–16 kHz) using peaking BiquadFilterNodes. Vertical sliders inside a `<wa-scroller>` for mobile support. Has a reset button.
  - **Compressor**: DynamicsCompressorNode with threshold, ratio, attack, release
  - **Delay**: DelayNode with feedback loop (capped at 0.95) and dry/wet mix
  - **Reverb**: ConvolverNode with an impulse response from `makeImpulseResponse` (stereo noise under a `(1 − t/decay)^decay` envelope that reaches silence at `decay` seconds). Decay (0.1–5s) and dry/wet mix. IR buffer regenerated on slider input.
  - **Distortion**: WaveShaperNode with the soft-clip curve from `makeDistortionCurve` and 4x oversampling. Drive (0–100) and dry/wet mix.
  - **Noise Gate**: AnalyserNode + GainNode with 20ms polling loop computing RMS→dB. Gate opens/closes via `setTargetAtTime` ramps. Threshold, attack, release. Polling interval cleaned up via `group.cleanup()` in `disconnectNodeGroup`.
  - **Stereo Panner**: StereoPannerNode with single pan parameter (-1 to 1). Slider uses -100 to 100 integer range.
- **Controls**: EQ uses vertical `<wa-slider>` elements (9-band) in a `<wa-scroller>`; every other effect uses a horizontal `<wa-slider>` stack. Output card has a volume slider controlling a GainNode.
- **Source card**: Uses `<wa-file-input>` for audio file selection with drag-and-drop support. Native `<audio>` element for playback with volume slider hidden via CSS (volume controlled by output GainNode).
- **Shared helper**: `makeSlider(opts)` builds configured `<wa-slider>` elements with formatter, input binding, and optional `hint` text (used on horizontal sliders)
- **Tooltips**: Effect card headers have `<wa-tooltip>` on the icon+label describing what the effect does. EQ band sliders use `<wa-tooltip for="...">` as siblings in the light DOM, since slotted content inside the `wa-slider` shadow DOM isn't reachable by tooltip `for`. Sliders on the other effects use the built-in `hint` attribute instead. `wa-tooltip` requires a `for` attribute pointing to the target element's `id`; it does not wrap its target or take a `content` attribute.

## Mixer

`mixer.js` builds the panel once at import. A session pick calls `load(files)` and a song to split calls `split(file)`. Both begin with `startSession()`, which bumps `loadId`, tears down the previous session's workers and AudioContext, and starts a new session. Every await continuation and message handler compares its session with `loadId` and returns early once a newer load has started.

### Threads

The work is split across three threads, and a fourth in a split session, so unpacking gigabytes of audio never blocks the UI and every track plays on one sample clock. The Mixer needs Chrome 103, Firefox 114, or Safari 16.4 for `DecompressionStream('deflate-raw')`, module Workers, and AudioWorklet; splitting a song also needs WebGPU.

- **Main** (`mixer.js`): UI, the AudioContext and native nodes, the transport, and meters
- **Worker** (`mixer-worker.js`, one per session): all file I/O, unzipping, WAV and AIFF parsing, PCM conversion, decimation, storage, and chunk serving. A Worker cannot create AudioNodes.
- **Audio thread**: one `track-player` AudioWorkletNode per track, plus the native nodes
- **Separation worker** (`separation-worker.js`, split sessions only, one per split): the GPU probe, ONNX Runtime, the model, and the segment loop

Each track gets its own `MessageChannel`. `port1` goes to the track's node and `port2` to the worker, so chunks flow from worker to worklet without touching the main thread. A port queues messages until the other side listens, so the order of the two `connect` messages does not matter. A split session adds one more channel, from the separation worker to mixer-worker, so the stems never pass through the main thread either.

### Sample Rate and Formats

`sessionRate()` picks the context rate so the worker only ever decimates by an integer factor k of 1, 2, or 4. It takes the most common rate among the WAV and AIFF tracks the worker parsed and divides it by the largest k that keeps it at or above 44.1 kHz, so 88.2 kHz becomes 44.1 kHz. Large sessions at 88.2 kHz can render slower than real time, and the browser resamples the context rate to the device natively. When no rate fits, the context uses the device default.

Decimation is a Kaiser-windowed sinc FIR whose output frame j is centered on input frame j × k. That compensates the filter's group delay, so tracks with different k stay frame-aligned. At k = 1 samples pass straight through.

A parsed WAV or AIFF streams when its rate divided by the context rate is 1, 2, or 4. Every other file, including other rates, MP3, FLAC, and formats the parser rejects, takes the decode path: the worker posts the file's bytes, the main thread runs `decodeAudioData` and posts the channels back, and the worker stores them like a streamed track. A parsed AIFF goes over as a 32-bit float WAV, because `decodeAudioData` in Chrome and Firefox cannot read AIFF. Only one file decodes at a time, which bounds memory, and a decoded track gets its `format` message and player only once every piece is stored.

### Unpacking and Storage

The worker unpacks round-robin: each pass gives every unfinished track one 5-second piece. The whole song becomes playable within seconds, where unpacking track by track would leave the last tracks minutes behind. Deflated entries inflate in small steps, each drained before the next, because Chrome inflates a whole input chunk at once and digital silence expands about 1000:1. The loop yields through a `MessageChannel` task after every 8 ms of work, so chunk requests stay responsive.

Each piece is interleaved Int16 at the context rate, with at most two channels. A source with more channels folds into stereo, channel c adding into channel c mod 2, scaled by 1 / √⌈channels / 2⌉. Float sources and folded tracks can exceed full scale, so they are stored at 1/8 scale, and a decoded track uses the smallest power-of-two scale that fits its largest finite sample. Each track keeps its scale as `unit`, and `serve()` multiplies by it, so the worklet receives the true level.

Progress reports the frontier, the smallest unpacked frame count over unfinished streaming tracks, at most four times a second. Start waits for every streaming track's `format` message and a nonzero frontier, and seeking clamps to the frontier until unpacking is done.

Pieces append, in the order they are made, to one file per session in the origin private file system, written and read synchronously through a `FileSystemSyncAccessHandle`. Each track records its pieces' byte offsets. Unpacked audio therefore sits on disk in every browser; Blobs would not do, because Firefox keeps constructed Blobs in memory.

The file is named `mixer-<uuid>.pcm`, after a Web Lock that its worker holds until it ends. `openStore()` first removes every `mixer-` file whose lock is free, so the audio of a replaced session or a closed tab goes when the Mixer next loads a session. It then opens the session's file before unpacking starts, because in Chromium, opens that overlapped unpacking sometimes never settled.

Where OPFS is unavailable, as in a Firefox private window, pieces stay in worker memory. `mixer.js` warns when the streaming tracks will unpack to more than 1.5 GB. A write or read that throws or comes up short stops unpacking and posts a storage error, and what is already unpacked stays playable.

### Transport and Sync

Start bumps the session's `generation`, resumes the context, posts `prime { generation, frame }` to every node, and waits for every `primed` reply or 3 seconds. A node is primed once it holds one second from `frame`, or up to the track's end. Start then posts `play { generation, when }`, and the processor outputs file frame `frame + currentFrame + i - round(when × sampleRate)` at output sample i, so every track starts on the same context frame. Missing data plays as silence while the position keeps advancing, so a late chunk never moves a track out of sync, and data after a gap fades in over 256 frames.

The context uses `latencyHint: 0.2`, because large sessions on slow machines underrun Chrome's `'playback'` buffer of about 1024 frames. Chrome renders a whole output buffer per callback, so a message must arrive about one buffer before its `when`. `lead()` therefore puts `when` max(50 ms, `ctx.baseLatency`) ahead for play and max(30 ms, `ctx.baseLatency`) ahead for stop.

Stop posts `stop { when }`, and each node fades out over 256 frames from that context frame. Stopping while priming also bumps the generation, which cancels the waiting play. Nodes keep their buffered chunks, so Start at the same position primes at once. A node created mid-play, as a decoded track can be, gets prime and play with the stored transport values and joins in sync. The processor requests 1-second chunks to stay 2 seconds ahead; the worker drops requests from stale generations and never answers past a track's end.

The end of the song is caught by a `setTimeout`, because rAF pauses in hidden tabs, and it reschedules itself while the context clock lags the wall clock. A stopped context still renders every strip, so `scheduleSuspend()` suspends it 2 seconds after the longer of the reverb decay and the echo tail, which falls 60 dB after ln(10⁻³) / ln(feedback) repeats. Changing a Master reverb or delay setting while the stopped context still runs restarts that timer. Leaving the Mixer tab stops the transport.

### Splitting a Song

`split(file)` turns one finished song into a session of six stems. The separation worker runs HTDemucs-6s (the `yanivbl/stem-splitter-htdemucs-6s` ONNX export, whose graph stops before the inverse STFT, which `js/separation/htdemucs.js` does in JS) on WebGPU through ONNX Runtime Web, and posts each finished range of the stems to mixer-worker, which stores them as streaming tracks. Playback can start a few seconds after the model is ready, while the rest of the song splits. The DSP is Session Musician's own: the worker imports `js/separation/htdemucs.js` and `js/separation/ola.js`, which bring in only `js/dsp/fft.js`, `js/dsp/window.js` and fft.js. Everything these files reach must run in every browser the Mixer supports, so keep JSON modules, and with them `js/contracts/models.js` and `js/separation/separator.js`, out of their imports. The runtime and model loaders are separate from Session Musician's (`js/separation/backend.js`, `js/util/ort.js`, `js/storage/model-cache.js`), because they must work without isolation or JSON modules; change both sides together. `docs/ARCHITECTURE.md` §2.7 and §5 describe the shared recipe.

1. `split()` starts a session, creates the separation worker, and posts `init`. The worker probes WebGPU before anything downloads and answers `gpu` with the model's rate, 44.1 kHz, and its stem order. It then loads the runtime and the model while main decodes the song.
2. While the GPU is probed, main reads the song's length without decoding it: mixer-worker's `length` parses a WAV or AIFF header, and any other format loads only its metadata into an `<audio>` element, for up to 3 seconds. `decodeAudioData` holds the whole song as floats before it reports a length, about 2.5 GB for a two-hour MP3, so a song too long stops here: over 15 minutes by a header, and over 30 by the element, which estimates some lengths from the first frames, such as a VBR MP3's without a Xing header. A file over 1 GiB is refused unread. The decoded length is checked against 15 minutes again, which also covers songs whose length neither source knows, such as a stream that reports Infinity. So the 15-minute limit bounds the separation worker's whole-song copy, and the checks before the decode bound main's to about 30 minutes of audio, except for a song whose length neither source knows.
3. Main decodes with `OfflineAudioContext(2, 1, 44100).decodeAudioData`, which resamples any source rate and needs no audio device. When that rejects, mixer-worker's `as-wav` rewrites an AIFF as a float WAV. The song folds to stereo by the mixer's rule (channel c into c mod 2, times 1 / √⌈n / 2⌉; mono is duplicated), non-finite samples become 0, and main measures the peak.
4. Main posts `split` to mixer-worker with one end of a new `MessageChannel`, and `separate` with the other end and both channels, transferred, to the separation worker. mixer-worker answers with six `tracks`, and the session builds like any other, on a 44.1 kHz AudioContext, so every stem streams at k = 1.
5. Main terminates the separation worker after `done`, after `error`, and in `teardown()`. There is no cancel message: `terminate()` stops ORT, the GPU device, the wasm heap, and any download at once.

| From → to | Message | Meaning |
|---|---|---|
| main → separation | `init { modelUrl?, wasmUrl? }` | Once, first. Both URLs are test overrides |
| main → separation | `separate { channels, frames, port }` | Once, after `gpu` and the decode; it may arrive before the model is ready |
| separation → main | `gpu { adapter, sampleRate, stems }` | The probe passed, before any download. `stems` is the order of `data` on the port |
| separation → main | `progress { phase: 'load' }` | Verifying the cached model, or starting the engine after a download |
| separation → main | `progress { phase: 'download', loaded, total }` | Bytes, monotonic, at most every 250 ms |
| separation → main | `progress { phase: 'separate', segment, segments }` | Segments finished so far |
| separation → main | `notice { code: 'model-not-saved', detail }` | The model works but the browser could not keep it |
| separation → main | `done { segments, seconds, rtf, repeatDb, timings }` | Every range is posted; main logs it. `repeatDb` is the weakest stem's agreement between the two runs of segment 0 |
| separation → main | `error { code, detail }` | Terminal. Main shows `SPLIT_ERRORS[code]` and logs `detail` |
| separation → mixer-worker | `stems { start, frames, data }` | `data[s * 2 + c]` is stem s (in `gpu.stems` order), channel c, at true level. Ranges run contiguously from frame 0 to the song's end |
| separation → mixer-worker | `abort` | No more ranges will come |
| main → mixer-worker | `split { rate, frames, peak, stems, port }` | Replaces `open`. `stems` lists `{ name, path, stem }` in strip order, `stem` being the index in `gpu.stems` |
| main → mixer-worker | `split-stopped` | The same as `abort` |
| main ↔ mixer-worker | `as-wav { file }`, then `as-wav { blob }` | A float WAV copy of a readable AIFF, else `null` |
| main ↔ mixer-worker | `length { file }`, then `length { seconds }` | A WAV's or AIFF's length from its header, else `null` |

**Storage.** Each stem is a streaming track with k = 1, two channels, and `total` equal to the song's length, so it gets its `format` and player at extract and fills in like an unpacking track. Its scale is fixed before splitting: 2^max(1, ⌈log2(peak)⌉ + 1), 6 dB above the song's peak and at least 2, because the stems sum to the song and one rarely exceeds twice its peak. `receiveSplit()` quantizes each range into a per-stem Int16 stage one piece long, stores every full stage through `storePiece()`, and stores the remainder as the short last piece, so the frontier advances in 5-second steps. `haltSplit()` handles `abort` and `split-stopped` alike: it stores the partial stages and stops, as `storageFailed()` does, so what is split stays playable.

**Strips.** The stems run Drums, Bass, Guitar, Piano, Vocals, Other, the rhythm section first and the catch-all last; `STEMS` maps them by name from the model's own order (drums, bass, other, vocals, guitar, piano). Each starts centered, at 0 dB, and unmuted, and its path reads "Separated from" the song's file name.

**Transport.** While the split runs, Start waits until the frontier is at least `SPLIT_LEAD_SECONDS` (2 s) past the position, and the auto-stop timer ends at the frontier rather than the song's end. Every progress message reschedules it, since a grown frontier moves the stop. A stop at the frontier shows a one-time notice, which goes when the split ends or stops. Seeking clamps to the frontier, as during unpacking, and a seek that lands too close to it stays stopped. Start's state depends on the position, so every seek and the frontier stop call `updateTransport()`. A split that stopped early plays what it has and restarts from the top at its end. Leaving the tab stops playback; splitting continues.

**Status.** The toolbar's `#mx-unpack` is the one status line, for unpacking too: the text in `#mx-status` above a thin progress bar, widened from 10rem to 12rem by the `split` class. `showSplitStatus()` picks, in order of precedence: downloading (with a notice that the model downloads once), reading the song, loading the model, splitting with a percentage, and checking the graphics processor. mixer-worker's `done` hides it. The visually hidden `role="status"` region `#mx-announce` reads out each phase's name once, never its numbers, and "All six stems are ready." at the end; a split that stops clears it, since its notice is read out instead.

**Model cache.** The worker keeps the model in the OPFS directory `models/`, writes it through a sync access handle, and resumes an interrupted download with a Range request; Hugging Face supports Range, and the Cache API cannot resume. Every load verifies the file's SHA-256, about 1 second, so a partial or corrupt file is never trusted and no record file is needed. A Web Lock, `separation-model`, serializes tabs and the worker that replaces a terminated one. Without OPFS or room in it, the model downloads into memory and main warns that the next split downloads it again. Only an OPFS failure costs the cached file: a browser that cannot allocate the model's 216 MB throws a RangeError, which keeps a complete file and shows the `session` copy about memory. The Mixer never calls `navigator.storage.persist()`, because Firefox prompts for it. Session Musician does call it on its first import; it runs only in Chrome and Edge, which do not prompt.

**Runtime.** `ort.webgpu.min.mjs` and its glue `ort-wasm-simd-threaded.asyncify.mjs` are vendored, because a cross-origin `import()` cannot carry integrity. The worker fetches the wasm itself with SRI, from jsDelivr and then unpkg, and passes it as `env.wasm.wasmBinary`, so ORT fetches nothing. It runs with `numThreads = 1` and no proxy; the WebGPU kernels do not depend on threads. The session uses the WebGPU provider with graph optimization off and no graph capture. There is no WebAssembly fallback: one non-isolated thread would split several times slower than real time and need 1 to 1.5 GB more memory.

**Safeguards.** Kept from Session Musician's separation code: the adapter probe (no fallback adapter, buffers of at least 256 MiB for the attention step's 231 MB input) before the download; a check of the device's limits and the model's input and output names; a NaN and infinity check on every output; the repeat check, which runs segment 0 twice and requires 60 dB or more per stem before any audio reaches the player; running segment k + 1 during the iSTFT of segment k, with macrotask yields; never two runs in flight, and awaiting a pending run before release; a `device.lost` watch; and terminating the worker after the job, since wasm memory never shrinks. Dropped: the GPU-versus-WASM parity check (a second 216 MB session at one thread), the end-of-song spot check (replaced by the repeat check), resuming a half-split song, throttling, and int16 input.

**Browsers.** Splitting needs WebGPU and WebAssembly shared memory, which ORT's glue always allocates. It must also work without cross-origin isolation, because the Mixer may not rely on it (see Isolation), so it keeps one thread. Chrome is expected to work, since Session Musician runs the same runtime and model there; Firefox and Safari are unverified. Main disables both split inputs when `navigator.gpu` is missing; every other failure needs the worker's async probe and shows after a pick, with copy from `SPLIT_ERRORS`. A session loaded from one loose file offers to split it instead.

**Test overrides.** Main passes the `localStorage` keys `equalization.rocks:model-url` and `equalization.rocks:ort-wasm-url`, when set, as `init`'s `modelUrl` and `wasmUrl`. The worker resolves them against its own URL and still checks the pinned SHA-256 and SRI hash, so an override changes only where identical bytes come from.

### Dynamics in track-player

The strip's gate and compressor run inside `track-player` on one shared peak detector that follows the loudest channel. They only scale samples, so they add no latency. A separate gate node per track costs about 75% more CPU, and switching a DynamicsCompressorNode in and out shifts a track by about 6 ms, which comb-filters multi-mic sources. At their off values, gate −80 dB and comp 0, the processor skips the math.

A play that starts from silence resets the dynamics and seeds them with the peak of the first 20 ms of data, taken on the first render quantum that copies any. A node that joins mid-play, or whose prime timed out, gets its first data after the play position, so the seed starts there. Otherwise the gate would start open and leak noise, and the compressor would start with no gain reduction and overshoot. While an older segment is still fading out, as in a quick seek, the state carries over.

### Strip Graph and Buses

Each strip runs player → low shelf 100 Hz → peaking 1 kHz → high shelf 10 kHz → headroom gain → WaveShaper → fader gain → StereoPanner → master bus. Post-pan send gains feed the delay and reverb buses. Routing never changes: mute and solo set the fader gain, and continuous parameters move with `setTargetAtTime` to avoid clicks.

Every node in a strip must add zero latency, or the track shifts against the others, so the WaveShaper uses `oversample: 'none'`; Chrome's 2x and 4x add latency. The headroom gain scales by 1/4 and `driveCurve()` spans ±4, so EQ boosts past full scale bend softly instead of clipping at the curve's ends. The curve has the drive's makeup gain baked in, so one curve swap changes both. Drive 0 is a two-point straight line that undoes the headroom gain; a `null` curve would leave the track 12 dB down.

The master bus feeds the master fader, which feeds the destination. The reverb bus sums its input to mono, so the stereo impulse response stays wide for any pan, and it rebuilds the impulse response on the decay slider's `change`, not `input`. The delay bus feeds back through a gain capped at 0.95. The master fader starts at −10 × log10(track count) dB, rounded and clamped to −24..0, so many summed tracks do not clip. A split session's master starts at 0 dB, because its stems sum back to the song's own level.

Track names set defaults. Names containing "click" start muted, and `.L` or `.R` right before the extension pans hard left or right. A space-separated ` R` marks a rack tom, so only the dot form counts. Stems skip these defaults: they all carry the song's file name, which must not pan or mute every one of them.

### Meters

`meterTap()` splits a signal with a ChannelSplitterNode into one AnalyserNode per channel, and the meter shows the peak across them, because an AnalyserNode mixes its input to mono and would hide one-sided or out-of-phase sound. Each `fftSize` is the smallest power of two that holds `ctx.baseLatency` plus one 30 ms meter interval of audio, capped at 32768, since the audio thread renders a whole output buffer between reads. Strip meters tap the fader gain before the panner, so they read the track's own channels whatever its pan. The master meters tap the master fader.

One rAF loop reads the meters at most every 30 ms and redraws the clock once per displayed second. A meter falls at 24 dB per second, and moves under 0.5 dB are not written, because every write costs a style and layout pass. An IntersectionObserver skips strips scrolled out of view and drops their meters to the floor. The loop runs while playing or priming and until every meter reaches the floor, and suspending the context drops them all.

### Layout

The empty state is centered at the Signal Chain's 600px width, and a loaded session spans the window. Whole strips, through the fader and Mute/Solo, must fit a 900px-tall window; that sets the condensed labels, the 7rem faders, and the tight panel margins. `#mx-desk` pins the Master card beside the strip scroller and wraps it below when fewer than two strips would fit. In the toolbar, `#mx-position` (the seek bar and timecode) yields down to 40% of its row, not `wa-flank`'s default 50%, before the status line and the two file inputs wrap below it, because a second toolbar row would cost the strips that height.

### Tooltips and Hints

Copy comes from the `TIPS` table, which reuses `EFFECTS` descriptions where they fit. A stem's name tooltip uses `TIPS.stem` in place of `TIPS.name`. Every Mixer slider carries its tip in `hint` for screen readers, and `styles.css` hides the hint part on screen. Mute and Solo carry theirs as `aria-description`. Strip meters are `aria-hidden`; the master meters are labeled Left level and Right level, and their visible L and R are `aria-hidden`.

Strip tooltips are created on a control's first `focusin` or first `pointermove` with nonzero movement, delegated on the strips container, because one per control up front would double first paint. Strips that render under a resting pointer get `pointerover` and, in some browsers, a motionless `pointermove`, and neither opens a tooltip. Slider value bubbles (`withTooltip`) are switched on four strips per task after the first frame, and at once for a strip the user reaches first. The Master card and transport tooltips are created eagerly.

### Traps

- **Zip offsets**: entries can set the data-descriptor flag and leave local sizes at zero, so sizes come only from the central directory. Data starts at `lho + 30 + nameLen + extraLen`, read from the local header, whose extra length can differ from the central one. DecompressionStream must get exactly `[dataStart, dataStart + csize)`; extra or missing bytes throw.
- **Unsigned offsets**: offsets and sizes pass 2^31 in real sessions. Read them with `getUint32` or `getBigUint64` and use plain Number math, never `|0`, `<<`, or `>>`.
- **Junk filter order**: drop folders, `__MACOSX/`, `._*`, and `.DS_Store` before the audio-extension test. Each track's AppleDouble `._` twin has a `.wav` extension.
- **WAV format**: classify by format tag (the SubFormat for `0xFFFE`), never by fmt chunk size. Take the data size from the `data` chunk, since metadata chunks follow it. RF64 and BW64 keep the real size in `ds64`, and a size of 0 marks an unfinalized recording whose audio runs to the end of the entry.
- **AIFF format**: samples are big-endian except in AIFC `sowt`, the sample rate is an 80-bit extended float, and audio starts after the `SSND` offset field.
- **Worklet module**: `await ctx.audioWorklet.addModule()` before constructing any AudioWorkletNode, or the constructor throws `InvalidStateError`.
- **Context rate**: `new AudioContext({ sampleRate: null })` throws `NotSupportedError`. Omit the key instead.
- **Worklet scope**: `performance` is undefined there, so time is counted in frames. Size loops from `outputs[0][0].length`, not 128.
- **wa-file-input**: handle `change` only; the component leaks its inner input's `input` event, which carries the previous files. After reading `files`, set `files = []`, which fires no event and keeps the `multiple` list from growing with every pick.
- **Sizes**: Web Awesome sizes are `xs`, `s`, `m`, `l`, and `xl`. `small`, `medium`, and `large` are deprecated and log warnings.
- **wa-tab**: it has only a default slot, so an icon with `slot="start"` does not render.
- **wa-progress-bar**: it renders no label while `indeterminate`, clips a label to its filled part, and reports `aria-valuenow` 0 while indeterminate. The Mixer's status text therefore sits above the bar, and `setStatus()` hides an indeterminate bar from assistive technology.
- **Toggles**: Mute and Solo are `wa-button`s, solid red (`danger`, `accent`) when on and neutral `outlined` when off. A `wa-button` has no pressed state and does not forward ARIA from its host, so `setToggle()` sets `aria-pressed` and `aria-description` on the inner `<button>` in its open shadow root.
- **Slider values**: a value whose distance from `min` is not a whole number of `step`s makes the slider invalid.
- **Fader length**: a vertical `wa-slider` track's length is set only through `::part(track)`; host height does nothing.
- **wa-file-input in Session Musician**: `#song-file` stays a native `<input type="file">`. `wa-file-input` has no `showPicker()` and no `cancel` event, drops files outside `accept` with no event, and stops propagation of its drop and dragover events, which the card-wide drop target needs.
- **Submit buttons**: a `wa-button type="submit"` clicks a temporary light-DOM copy that carries the same id and `data-*` attributes, so a delegated click handler sees a second click. No `type="submit"` button is used; dialog results come from `wa-button[data-choice]`, and Enter is handled explicitly.
- **loading and disabled**: a `wa-button` that is `loading` or `disabled` swallows clicks with `stopImmediatePropagation()`. Use `loading` only on buttons that are disabled while busy anyway. `disabled` is a property and is not reflected, so test `el.disabled`, never `:not([disabled])`.
- **Keys after a tab click**: a focused `wa-tab` calls `preventDefault()` on Enter, Space, Home, End and the arrows, so window-level shortcuts that skip `defaultPrevented` events go dead. After a route change into a Session Musician view, the router moves focus to the view's `<h2 id="<view>-title" tabindex="-1">` once the panel has rendered; never on load. Signal Chain and Mixer keep focus on the tab.
- **Dialogs in hidden panels**: a `wa-dialog` inside an inactive tab panel is suspended (it closes its inner `<dialog>` and reopens when shown). Page-level dialogs and live regions therefore sit in `#session-overlays`, at body level outside `<wa-page>`.
- **Inactive panels and live regions**: an inactive `wa-tab-panel` is `display: none` and `aria-hidden="true"`, so a live region inside it is silent. Session Musician's `#announcer` lives in `#session-overlays` so an import that finishes is announced on any tab.
- **`#main-content`**: `wa-page` adds a skip link to `#main-content`. The page provides `<main id="main-content" tabindex="-1">` itself, so `wa-page` adds no wrapper of its own; hash handling must ignore `#main-content`.
- **`hidden`**: works on `wa-*` hosts and on class-less native elements. It does not hide a native element with a `wa-stack`, `wa-cluster`, `wa-grid`, `wa-flank`, `wa-split` or `wa-frame` class, nor a native `button`, `label`, `summary` or `input[type=file|range]`, because the kit's CSS sets their `display`. A group that needs a layout class and `hidden` gets a class-less wrapper (`#mx-empty`, `#mixer-footer`, `#gate-get-browser-row`). `styles.css` has no `[hidden]` rule.
- **Control values**: `wa-switch.value` is always `'on'`, so read `checked`. A `wa-select` with nothing selected has the value `null` and ignores native `<option>` children; use `<wa-option>`, and `<wa-option value="">` works. A `wa-radio-group` holds the `name` and the value, not its radios. `wa-number-input.value` is a string after typing and is not clamped. A `wa-input` that was never typed in has the value `null`, so coerce it before string operations.
- **Naming**: a `wa-tooltip` adds its id to the anchor's `aria-labelledby`, which replaces the anchor's accessible name. A `wa-checkbox` forwards only `title`; its name is its slot text, so an unlabelled checkbox gets a `wa-visually-hidden` span in its slot. ARIA attributes on a host do not reach the control in its shadow root, and `aria-describedby` or `aria-labelledby` cannot cross the shadow boundary: `js/ui/wa.js` `setInnerAria()` sets them on the inner control.
- **Empty hint reference**: the inner input of a `wa-checkbox` and a `wa-switch` carries a fixed `aria-describedby="hint"` that points at the hint slot. When the slot is empty, Chrome reads that empty description and ignores `aria-description`, so a control that gets its description through `setInnerAria()` also passes `'aria-describedby': null` (the Stems mute box, `#follow-toggle`). A control whose `hint` is used (`#tempo`) keeps the reference.
- **Spoken slider values**: a `wa-slider`'s spoken value comes from its `valueFormatter`, which the component writes as `aria-valuetext` on its inner slider. Never set `aria-valuetext` yourself; when the text depends on something other than the value, call `requestUpdate()` after it changes.
- **Options render late**: a value written to a `wa-select` before its new `wa-option`s have rendered does not show. `setOptions()` writes the value, awaits `updateComplete` and writes it again; any other value written right after new options (the loop selects' `renderLoop`) waits for `setOptions()` first.
- **Tooltip anchors**: a `wa-tooltip` opens on its anchor's hover and focus only, so a tooltip on a non-interactive anchor such as a `wa-badge` needs `tabIndex = 0` for keyboard users.
- **wa-badge attention**: removing the `attention` attribute makes the badge write `attention="none"` back onto itself; read the `attention` property, not the attribute.
- **Dialog close twice**: Esc or a backdrop press during a `wa-dialog`'s hide animation fires `wa-hide` and `wa-after-hide` a second time. `js/ui/modal.js` keeps only the first `wa-hide` of a closing for `dataset.choice` and runs its hooks once.
- **Playwright**: `::part()` is not a Playwright selector; use `[part~="header"]`, which pierces open shadow roots. `page.focus()` calls the browser's own `focus()`, not the component's: on a `wa-slider` host it does nothing (focus its inner `[role="slider"]`), on a `wa-number-input` it lands on the tabindex −1 decrement button, which is not a text field, and on a `wa-select` it moves no focus. Call the component's own `focus()` in `page.evaluate` (what a click or Tab reaches) and check where focus landed. Theme screenshots need about 600 ms after toggling `wa-dark`, while the kit's colour transitions run.
- **Package type**: `package.json` has `"type": "module"`. Without it Node loads the repository's `.js` files as CommonJS and the unit tests fail to import them.
- **Isolation is not for the host tabs**: `_headers` makes the page cross-origin isolated in Chrome, Edge and desktop Firefox, but not everywhere, so nothing outside Session Musician may rely on it. The Mixer keeps ORT at `numThreads = 1` and never asserts `crossOriginIsolated`.
- **Probe adapter**: never call `requestDevice` on the adapter the probe gets, and leave `ort.env.webgpu.adapter` unset. ORT requests its own adapter with that adapter's maximum limits.
- **Model fetch**: use `cache: 'no-store'` and `credentials: 'omit'`, and no `integrity`, which would buffer the whole 216 MB body and stall progress. Re-resolve the pinned Hugging Face URL for every request; never keep the signed CDN URL it redirects to.
- **OPFS names**: `openStore()` deletes every entry whose name starts with `mixer-`, so the model lives in `models/`.
- **Sync access handles** are exclusive. The Web Lock serializes tabs, and opening one retries `NoModificationAllowedError` while a terminated worker's handle is released.
- **Workers cannot `decodeAudioData`**: main decodes the song to split, and mixer-worker only rewrites an AIFF for it.
- **ORT runs**: never start a second `session.run()` while one is in flight, and await a pending run before releasing the session. Decoding a segment yields a macrotask before each stem's iSTFT and once between the two NaN checks, seven per segment, or ORT's WebGPU continuations, which are promise callbacks, never overlap it.
- **Stem defaults**: stems skip the `.L`/`.R` pan and the "click" mute, since every stem carries the song's file name.
- **Stem stages**: never reuse a stored stage. Without OPFS, `storePiece()` keeps the array itself.
- **`aiffAsWav` before `extract`**: `blockFrames` is 0 until extract, so it steps by `blockFrames || 65536`.

## Session Musician

Session Musician is the former standalone Session app, moved into this repository as the first tab. Its architecture, module catalogue, protocols, storage layout and test plan are in `docs/ARCHITECTURE.md`; code comments cite its section numbers (`ARCHITECTURE.md §11.2`), so keep the file name and the numbering. Session-only traps (worklets, shared memory, the Signalsmith patches, the OPFS layout) are documented there.

- **Start**: nothing of Session Musician loads until its tab is the route, at load or later, except the DSP modules that the Mixer's separation worker imports for a split. Then `app.js` imports `js/boot.js`, which runs the browser gate: secure context, brand (Chrome or Edge), cross-origin isolation, the blocking features (`SharedArrayBuffer`, AudioWorklet, OPFS, Chrome or Edge 135 or later, Web Locks), then the one-tab Web Lock `session-app`. A failed check clones `#tpl-session-gate` into `#session-root` inside the Session Musician panel only; the header, the other tabs and the title stay as they are. When every check passes, `mountSession()` clones `#tpl-session`: `#app` goes into the panel and `#session-dialogs` into `#session-overlays`, and `js/app.js` is imported. A visitor whose URL names Signal Chain or the Mixer loads no Session code, takes no lock and reads no OPFS.
- **Markup**: Session Musician's markup lives in the two templates in `index.html`; no markup is fetched or built in JS. Repeated rows come from `<template>`s inside `#tpl-session`. Every id in the document and both templates is unique.
- **Views**: Songs, Play, Footswitch and Test bench are the four panels of the nested `#session-views` tab group. Each holds `<section id="library|play|footswitch|bench">`. The adapter rule: `js/ui/router.js` sets `section.hidden` to true unless the Session Musician tab is selected and the section is the showing view, so every reader of `section.hidden` (animation-frame loops, the footswitch service, the learn-cancelling observer) also stops on the host tabs. Views use `viewVisible(id)` and `onViewChange(fn)` from the router, and `sessionActive()` and `onSessionTab(fn)` from `js/ui/host-tab.js`. Session Musician never reads `#tabs`, the hash or the title, and never writes `document.title`.
- **Leaving the tab** (`js/ui/leave.js`): leaving pauses playback with the position kept, switches Follow mode off (the microphone is released), cancels a footswitch learn, a latency calibration and a take, closes Settings and Confirm (the error dialog stays), releases held cue keys, and suspends Session Musician's AudioContext 2 seconds later. Returning only resumes the context; nothing restarts by itself. Imports and analysis keep running, footswitch devices stay connected, and the lock is kept.
- **Keys**: shortcuts and cue keys act only while the Session Musician tab is selected; on the other tabs they do nothing and prevent nothing, so Space on the Signal Chain player stays the player's. Hardware cues (MIDI, HID, USB, Bluetooth) are dropped while the tab is not selected. The key tests look at the element that really has focus (`js/ui/key-target.js` `innerTarget()`), ignore keys inside an open popup (the header theme menu, any `wa-select`) and treat an open `wa-dialog` as a dialog.
- **Errors**: `js/app.js` turns an uncaught error into an alert in `#alerts` only when its file or a stack frame lies under Session Musician's own folders (`js/`, `workers/`, `worklets/`, `vendor/signalsmith-stretch/`). Host and kit errors stay in the console.
- **Web Awesome conversion rules**: no `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `DOMParser` or `setHTML` under `js/`; markup comes from templates, `createElement`, `textContent` and component properties. Delegated selectors name the tag (`closest('wa-button[data-action]')`). `js/ui/wa.js` is the one module that knows how the components differ from native controls (`readControl`, `writeControl`, `setOptions`, `setInnerAria`, `setProgress`); `tools/check-converted.mjs` and `test/unit/dom-rules.test.mjs` enforce these rules.
- **Storage**: Session Musician keeps OPFS data under `session/v1/` and localStorage keys under `session.*`. Nothing of Session Musician may be named `mixer-*` at the OPFS root or live in the root `models/`, because the Mixer deletes the first and owns the second. The two features do not share the 216 MB HTDemucs model, so a user of both stores it twice. The color theme is the header menu's only: Session Musician follows `wa-dark` on `<html>` and stores no theme of its own.
- **Audio**: the three tabs use three independent AudioContexts; Session Musician's runs at 44.1 kHz. Each tab silences itself when left, so only one tab is audible at a time. A Session Musician import and a Mixer split can run at once, each with its own model copy and GPU device; nothing guards against that.

## Isolation

`_headers` sends `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: credentialless` on every path, and `tools/serve.py` sends the same two (no `Cross-Origin-Resource-Policy`). The page is isolated in Chrome, Edge and desktop Firefox; nothing outside Session Musician may rely on it. The kit, Signal Chain and the Mixer were checked under these headers in Chromium. Cross-origin resources still load: the kit script is fetched with `crossorigin="anonymous"`, and COEP `credentialless` sends other cross-origin no-cors requests without credentials instead of blocking them. A new cross-origin resource must work under these headers; check it in the browser.

## Web Awesome Utilities Used

- `wa-stack`, `wa-cluster`, `wa-split`, `wa-flank`, `wa-flank:end`, `wa-grid` -- layout
- `wa-flex-nowrap` -- keeps Mixer strips and fader rows on one line
- `wa-gap-*` -- spacing between items
- `wa-align-items-center`, `wa-align-items-start`, `wa-align-self-stretch`, `wa-justify-content-center`, `wa-justify-content-end` -- alignment
- `wa-heading-xl`, `wa-heading-l`, `wa-heading-m`, `wa-heading-s`, `wa-body-m`, `wa-caption-l`, `wa-caption-m`, `wa-caption-s`, `wa-form-control-label`, `wa-form-control-hint`, `wa-font-size-xs`, `wa-font-size-s`, `wa-font-size-2xs` -- typography
- `wa-zebra-rows`, `wa-hover-rows`, `wa-tabular-nums`, `wa-list-plain` -- Session Musician's tables and lists
- `wa-text-truncate` -- clips long track names in strip headers and the toolbar status text; it needs a block element
- `wa-visually-hidden` -- the Mixer's status live region and Session Musician's `#announcer`, which screen readers hear and the page does not show; also the slot labels of Session Musician's Mute and Solo checkboxes, the spoken chord name in `#position-readout` and the part note `#mix-part-note`
- `wa-visually-hidden-label` -- a component label that screen readers hear and the page does not show
- `wa-tooltip` -- hover descriptions on effect card headers, EQ band sliders, and every Mixer control
- `wa-slider[hint]` -- inline descriptions on Signal Chain effect sliders, and screen-reader text on Mixer controls

## Running Locally

```sh
python3 tools/serve.py
```

Open `http://localhost:8642/`. Use `localhost`, not `127.0.0.1`: the kit's domain allowlist rejects 127.0.0.1, so icons fail to load. `serve.py` sends the two isolation headers and `Cache-Control: no-cache`, so Session Musician passes its gate. Any other static server, such as `uv run python -m http.server`, still serves Signal Chain and the Mixer, but the Session Musician panel then says the server sends no isolation headers.

Splitting a song needs WebGPU, which needs a secure context; `localhost` is one. The first split downloads the 216 MB model from Hugging Face and the runtime's wasm from jsDelivr. Session Musician's first import downloads its own models (about 216 MB and 30 MB). To use a local mirror instead, fetch the pinned models once into a directory outside the repository and serve them:

```sh
python3 -I tools/fetch-models.py --dest ~/.cache/session-dev/session-build/models
python3 tools/serve.py --models-dir ~/.cache/session-dev/session-build/models
```

Then open `http://localhost:8642/?models=local`.

## Testing

Unit tests run in Node (24 here). Quote the glob so Node expands it; `node --test test/unit/` runs no test on Node 22 and later:

```sh
node --test "test/unit/*.test.mjs"
```

Browser tests run in Playwright's Chrome for Testing, headless, each run with its own profile and server port. Generated files (Playwright, models, test songs, profiles, results) live in a scratch directory outside the repository; on this machine that is `~/.cache/session-dev/session-build`. One-time setup and the full list of environment variables are in `docs/ARCHITECTURE.md` §13.2. Then:

```sh
export S=~/.cache/session-dev/session-build
export SESSION_PW=$S/pw
node tools/run-browser-tests.mjs                 # every browser page and spec (about 27 minutes)
node tools/run-browser-tests.mjs host            # one spec or page (substring filter)
SESSION_STEPS='mixer restores' node tools/run-browser-tests.mjs host   # only the steps whose names contain a substring
```

- **One test browser at a time.** Every browser the tests start goes through `tools/pw.mjs`, which takes a lock shared by every process on the computer (`~/.cache/session-dev/browser.lock`, or `SESSION_BROWSER_LOCK`). A second run waits and prints `[pw] waiting for the browser lock` once a minute. Several test browsers separating songs at once can use up the memory of a 16 GB computer and restart it. Never start a test browser any other way, never bypass the lock, and run one real-song import at a time. `node tools/pw.mjs --lock-status` shows who holds it.
- **The full run shares one profile** (`$S/pw-profiles/all`; a filtered run uses the filter's name), so OPFS, localStorage and settings carry over from one spec to the next. A spec that checks a setting's value sets the value it starts from itself.
- **`SESSION_STEPS`** (comma-separated substrings) runs only the matching steps of a spec. `host.spec.mjs` step names are fixed so that `mixer restores` and `signal-chain restores` select the two steps that never start Session Musician. A spec whose steps all miss the filter fails with "0 steps ran", and the summary line names the filter, so a mistyped or forgotten `SESSION_STEPS` cannot pass a run that tested nothing.
- **The kit is a network dependency.** Every UI test loads the Web Awesome kit and its icons, so browser tests need network access, and a kit outage turns the UI suite red. `test/browser/wa.mjs` `openSession()` then fails with "Web Awesome did not load".
- **Helpers**: specs drive components through `test/browser/wa.mjs` (`openSession`, `selectTab`, `selectView`, `setValue`, `setChecked`, `choose`, `importSong`, `openSong`, and others).
- **Static checks**: `node tools/check-converted.mjs <files>` checks converted files for the rules of the Session Musician section.
- **Real hardware**: the checks that need a person (real songs through WebGPU, a real instrument, a physical footswitch, Edge, Bluetooth output, Firefox and Safari on the host tabs) are listed in `docs/ARCHITECTURE.md` §13.6.

## Publishing

Cloudflare Pages serves the site. `tools/build-site.mjs` copies only the published files into `dist/`, byte for byte: the `SITE` list (`index.html`, `styles.css`, the root modules, `js/`, `workers/`, `worklets/`, `vendor/`, `assets/`, `robots.txt`, `sitemap.xml`) and `_headers`. It fails on a file over 25 MiB, Cloudflare's limit. `test/unit/deploy.test.mjs` fails when a root entry is in none of `SITE`, `PAGES_CONFIG` or `NOT_SITE`, so a new root file must be added to one of them.

The Pages project still publishes the repository root as it is. Until it is switched to the build command `node tools/build-site.mjs` with the output directory `dist`, `docs/`, `test/` and `tools/` are public URLs; they hold no secret. Serving the root keeps working because the build only leaves files out.

With a build command set, the Pages build image may first run `npm clean-install`, because `package.json` and `package-lock.json` are at the root. The one dependency, `@web.awesome.me/webawesome-pro`, comes from a private registry whose token (`WEBAWESOME_NPM_TOKEN`, read by `.npmrc`) only `.dev.vars` holds, so that install would fail the deploy. `build-site.mjs` needs no package: set the Pages environment variable `SKIP_DEPENDENCY_INSTALL=1` when switching (or give the project the token as a secret).

## NPM with `.dev.vars`

`.dev.vars` holds `WEBAWESOME_NPM_TOKEN` (gitignored). To run any `npm` command with that token exported as an env var, pipe the file through `xargs` into `env`:

```sh
env $(cat .dev.vars | xargs) npm <command>
```

`cat` emits `KEY=value` lines, `xargs` collapses them into a space-separated arg list, and `env` applies them to the `npm` invocation without leaking them into the parent shell. Do **not** `source .dev.vars` — the values are unquoted and would persist in the current shell.

## Web Awesome Reference

Use the `webawesome` skill for component API docs. It ships in the npm package at `node_modules/@web.awesome.me/webawesome-pro/dist/skills/webawesome/` (`SKILL.md` and one reference file per component). Components auto-load via the kit script -- no cherry-pick imports needed. The kit also loads a custom "Awesome" theme variant.

### Versioning

Two version knobs exist, and they are independent:

1. **The kit** (`https://kit.webawesome.com/<token>.js`) pins `product_version` server-side -- this is what the browser actually loads. Change it in the kit settings at <https://webawesome.com/> (account dashboard); it cannot be bumped from this repo.
2. **The npm package** (`@web.awesome.me/webawesome-pro` in `package.json`) is local reference/tooling only -- nothing the page loads imports from `node_modules`. It is still tracked in git: `package.json` and `package-lock.json` are the only record of which version the bundled `webawesome` skill docs and type definitions came from, and the lockfile is what makes the install reproducible and dependency versions auditable. `node_modules/` stays ignored.

When updating, bump both and keep them in sync. Both are currently on **3.16.0**.

The generic `base` CSS part is deprecated in favor of a part named after the component itself -- `wa-button` exposes `button`, `wa-details` exposes `details`. Existing `::part(base)` selectors keep working until the next major version, but new styles should target the component's own name, as the FAB button's `::part(button)` rule in `styles.css` does. `wa-button` still emits `part="base button"`.

`label` is **not** a replacement for `base`. It is a separate, non-deprecated part on `wa-button` that wraps the default slot (`<slot part="label" class="label">`), which is what `.fab wa-button::part(label)` sizes.

To check what the kit currently serves:

```sh
curl -s "https://kit.webawesome.com/c091c003930a4b78.js" | head -c 800
```
