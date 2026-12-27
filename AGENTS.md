# equalization.rocks

A client-side audio workbench with three tabs, built on the Web Audio API. **Session Musician** is the first tab and the default one: a musician picks a song file, the tab separates it into stems, mutes the player's instrument and plays the rest of the band back, which can follow the player's tempo and position and take footswitch cues; it needs a browser from 2025 or later (Chrome or Edge 135, Firefox 144, Safari 26.2). **Signal Chain** plays one audio file through effect cards that the user adds, reorders, and removes between a fixed Source and Output. **Mixer** loads a multitrack session, a .zip or several loose audio files, into one channel strip per track and plays every track in sample-accurate sync. It can also split one finished song into six instrument stems, on the GPU or on the processor, which then play like any session. Nothing is uploaded; all decoding and processing happen in the browser.

## Tech Stack

- **Web Awesome Pro** loaded via CDN kit script -- all UI components (`wa-page`, `wa-tab-group`, `wa-card`, `wa-dropdown`, `wa-button`, `wa-icon`, `wa-slider`, `wa-file-input`, `wa-scroller`, `wa-tooltip`, `wa-progress-bar`, `wa-callout`, `wa-divider`; Session Musician adds `wa-dialog`, `wa-select`, `wa-option`, `wa-switch`, `wa-checkbox`, `wa-radio-group`, `wa-radio`, `wa-input`, `wa-number-input`, `wa-details`, `wa-button-group`, `wa-badge`, `wa-tag`, `wa-spinner` and a nested `wa-tab-group`) and Font Awesome icons
- **Web Audio API** -- native nodes in every tab, plus an AudioWorklet processor that streams Mixer tracks; Session Musician adds AudioWorklets for capture and loopback recording, and Signalsmith Stretch for tempo changes without pitch changes
- **Web Worker, DecompressionStream, OPFS** -- the Mixer reads zips, unpacks audio, and stores it off the main thread; Session Musician keeps its songs, stems and analysis in OPFS under `session/v1/`
- **WebGPU and ONNX Runtime Web 1.31.1** -- split a song into stems with the HTDemucs-6s model. The runtime's entry modules and wasm glue are vendored in `vendor/`; its 28.7 MB wasm comes from jsDelivr (unpkg as a second mirror) with Subresource Integrity, because Cloudflare Pages caps an asset at 25 MiB. A second, plain build for the processor alone (14.8 MB) is vendored the same way, for phones, tablets, and splits in the Mixer without a usable GPU. The 216 MB model downloads from Hugging Face at a pinned revision. Session Musician also runs SCNet, Beat This!, LinkSeg and ChordMini through the same runtime
- **Cross-origin isolation, SharedArrayBuffer, Web Locks** -- `_headers` isolates the page so Session Musician gets shared memory and wasm threads; a Web Lock keeps Session Musician to one browser tab
- **Web MIDI, Web Bluetooth, WebHID, WebUSB** -- footswitches in Session Musician
- **Screen Wake Lock** -- keeps the screen on while Session Musician plays, counts in or imports, and while the Mixer unpacks, splits or plays (`shared/wake-lock.js`, `js/ui/wake-lock.js`)
- **Vanilla JS modules** -- no framework, no bundler, no transformation. The site runs straight from the repository; `tools/build-site.mjs` only copies the published files (see Publishing)
- Static HTML/CSS/JS served directly

## File Structure

| File | Purpose |
|---|---|
| `index.html` | Page shell: the inline theme script (before the kit script), `#kit-failed` (first in `<body>`), `<wa-page>` header with the theme picker, `<main id="main-content">` around a `wa-tab-group` with the Session Musician, Signal Chain and Mixer panels, and `#session-overlays` (the page's live region `#announcer` and Session Musician's dialogs). The Signal Chain panel holds `#chain` with the Add effect dropdown. Session Musician's markup lives in two templates at the end, `#tpl-session-gate` and `#tpl-session`. Loads only `app.js`, with a `modulepreload` link for every module that it imports, directly or not; `test/unit/dom-rules.test.mjs` compares the two |
| `404.html` | What Cloudflare Pages serves for a missing path, at any depth, so its URLs are root-absolute. Without it Pages answers with the home page and status 200 |
| `app.js` | Entry module: imports `signalchain.js` and `mixer.js`, unhides `#kit-failed` when `window.WebAwesomeKitConfig` is missing, calls `initTabs()`, imports `js/boot.js` the first time the route's tab is Session Musician, and applies the header picker's color theme through the head script's `applyColorScheme()` |
| `tabs.js` | The one owner of the selected tab, the URL hash and `document.title` for every tab: `route()`, `onRoute()`, `navigate()`, `activeTab()`. No DOM or `location` access at import, so Node can import it |
| `_headers` | Cloudflare Pages headers for every path: COOP `same-origin` and COEP `require-corp` (see Isolation) |
| `js/` | Session Musician's code: `js/boot.js` (start and gate), `js/gate.js` (browser check), `js/lock.js` (one-tab lock), `js/app.js` (composition root), feature modules and views. `docs/ARCHITECTURE.md` §1 lists every file |
| `shared/` | Modules for all three tabs: device tiers and limits, audio session, wake lock, the lock for heavy work, crash record, event log, file picker lists, the slider guard, the last input, how long a song and the rest of a split take, and the rewrite that makes a model light (see Phones and Tablets). They import nothing from `js/` |
| `workers/`, `worklets/` | Session Musician's Web Workers (separation, analysis, both in one for phones and tablets, file I/O, songs as files, follower) and AudioWorklet processors (capture, loopback recorder) |
| `signalchain.js` | Signal Chain tab: chain state, render loop, add/delete/move/reset logic, and Web Audio graph |
| `effects.js` | `EFFECTS` metadata with the range of every parameter, `packChain()` and `unpackChain()` for the stored chain, the `signedDb` decibel format (true minus sign, U+2212), and the `makeImpulseResponse` and `makeDistortionCurve` DSP helpers, shared by Signal Chain and the Mixer |
| `mixer.js` | Mixer tab: panel UI with the whole and the compact desk, AudioContext, strip and bus graph, transport, meters, teaching tooltips, the desk of the last mix, and the split flow (its way and its turn, song decode, status, errors) |
| `mixer-worker.js` | Module Worker, one per session, and a short one that clears old files when the Mixer first shows: zip, WAV, and AIFF reading, unpacking, 16-bit storage of tracks or split stems, the checkpoints of a split, opening the last session again, and chunk serving |
| `mixer-worklet.js` | AudioWorklet processor `track-player`: plays one track from streamed chunks at absolute context frames, with a built-in gate and compressor |
| `separation-worker.js` | Module Worker, one per split: the protocol with main, the segment loop that runs the model on the GPU or the processor and the inverse STFT, the repeat check, and error codes |
| `separation-runtime.js` | Probes WebGPU, chooses the way to split, loads ONNX Runtime (two vendored builds, SRI-checked wasm), and creates the inference session |
| `separation-model.js` | The pinned HTDemucs-6s model: Hugging Face download with Range resume, OPFS cache or Session Musician's copy, SHA-256 check, and a memory fallback |
| `vendor/` | Byte copies of ONNX Runtime Web 1.31.1 (two builds), fft.js 4.0.4 and the patched Signalsmith Stretch 1.3.2 with their MIT licenses. The Mixer and Session Musician load the same ORT and fft.js files |
| `vendor/VENDOR.md` | Sources, versions, SHA-256 hashes and licences of every vendored file, the run-time models and the ported code, with the ported code's licence notices. `test/unit/vendor.test.mjs` parses its tables, so keep their format |
| `styles.css` | Tab panels, the shared 600px column and the card-title margin; the Signal Chain's player width, header button height, EQ scroller fade color and 50px EQ slider minimum; the Mixer's layout, strips, faders, and meters; a short "Session Musician" section; and at the end the "Touch" parts, whose rules hold only for `(pointer: coarse)` |
| `assets/` | Favicons, app icons, web app manifest, Open Graph card, and `generate.py`, which renders the raster images |
| `robots.txt`, `sitemap.xml` | Crawler directives; must stay at the site root |
| `test/` | Unit tests (`test/unit`, Node), browser pages and specs (`test/browser`), fixtures and the optional real-song suite |
| `tools/` | Dev server (`serve.py`), browser test runners and launcher (`run-browser-tests.mjs`, `run-engine-tests.mjs`, `pw.mjs`), site build (`build-site.mjs`), model fetcher, vendoring, test-song and static-check scripts |
| `docs/` | `docs/ARCHITECTURE.md`, Session Musician's architecture (code comments cite its section numbers), `docs/PHONE-CHECKS.md`, the steps for a person with a real phone or tablet, and `docs/research/`, the research notes that the architecture cites |
| `package.json` | Private and MIT. `"type": "module"` (Node loads the repository's `.js` files as modules) and the unit-test script; the Web Awesome npm package for reference only |
| `README.md` | Public project description, credits and license |

## SEO and Icons

`index.html` carries the description, canonical link, Open Graph and Twitter card tags, and `WebApplication` JSON-LD. The canonical, `og:url`, `og:image`, and JSON-LD URLs are absolute to `https://equalization.rocks/`, since social crawlers reject relative image URLs. Keep the description identical across the meta tag, `og:description`, the JSON-LD, and `assets/site.webmanifest`.

`assets/favicon.svg` is the hand-placed Font Awesome Pro `message-music` duotone glyph and the single source for every other icon. `uv run assets/generate.py` reads its two paths and renders `og-image.png`, the app icons, and `favicon.ico`, using Inter fetched from Fontsource and colors from the kit's elegant palette. Commit the rendered images; nothing renders them at deploy time.

## Color Theme and the Kit

The inline script in `<head>` defines `applyColorScheme(mode)` and runs it on the `colorScheme` key of localStorage, so the theme is set before the first paint. It must stay classic, inline and before the kit script, and after the `color-scheme` and `theme-color` metas that it writes. `app.js` calls the same function on every change; nothing else toggles `wa-dark`.

When the kit is blocked or offline, no component is defined and `#kit-failed` explains it in plain text, with a native button for a reload.

## Tabs and the URL

- **Order**: Session Musician, Signal Chain, Mixer. Session Musician is the first `wa-tab`, so it is the default with no `active` attribute on `#tabs`.
- **Owner**: `tabs.js` owns the selected tab, the URL hash and `document.title`. Code that needs the selected tab reads `route()` or `activeTab()` and subscribes with `onRoute(fn(route, previous, cause))`; nothing reads `tabs.active`, `location.hash` or writes the title. A subscriber is called once when it joins, with the cause of the latest route change (`'init'`, `'user'`, `'url'` or `'code'`). `app.js` calls `initTabs()` once, after the host modules are imported.
- **Activation**: `#tabs` (and Session Musician's nested `#session-views`) have `activation="manual"`: arrow keys move focus along the strip, and Enter, Space or a click selects. Selecting a tab rewrites the URL, can start Session Musician, and stops the Mixer's transport, so arrows must not select.
- **Hashes**: `#session`, `#session/<view>` (`library`, `play`, `footswitch`, `bench`), `#signal-chain`, `#mixer`. Every other hash, `#main-content` included, is foreign: it is ignored and never rewritten. An empty hash at load is the default route, and nothing is written. An empty hash reached by Back (`hashchange`) is also the default route, and the static title comes back.
- **History**: with a mouse, tab and view picks use `history.replaceState`, so they add no history entry. Only real fragment links add entries, such as `<a href="#session/library">` inside Session Musician. On `(pointer: coarse)` every pick is an entry (`writeUrl()`), because phones go back with the system's Back. Before the first push the current entry gets the hash of the view that shows, since `#session` alone can mean another view later. Picking the view that shows adds nothing, and Back closes an open dialog first.
- **Rows that do not fit**: `keepActiveTabInView()` moves the inner `nav` of `#tabs` and `#session-views` when the row or its tabs change their width. Never call `scrollIntoView()` on a tab: it moves the page too.
- **Title**: written only while the hash names a route: `Play · Session Musician · Equalization Rocks!`, `Mixer · Equalization Rocks!`. While the hash names none, the static `<title>` stays.
- **Reload**: every pick is in the URL, so a reload returns to the same tab and view. One exception: after the skip link the hash is `#main-content`, which names no route, so a reload before the next pick opens the default tab.
- **Restoring at load**: when the hash names another tab, `initTabs()` sets the `active` attribute on `#tabs`. That works before and after the group's first update; the first selection may fire no `wa-tab-show`, so code that must know the tab at load reads `activeTab()`.

## Signal Chain

- **State**: `chain` array of `{ id, type, params }` objects in `signalchain.js`; `outputVolume` scalar; Web Audio refs (`audioCtx`, `sourceNode`, `outputGainNode`, `activeNodes`)
- **Storage**: every `render()` and every slider `change` writes the chain and the volume to `localStorage['equalization.chain']`. `unpackChain()` clamps each value to its range and drops unknown effect types. The song is not kept, so the file picker's hint asks for it again.
- **Rendering**: the Add effect dropdown is static markup in `#chain`. At init `signalchain.js` prepends the Source card, `#effects-container` and a connector, and appends a connector and the Output card. `#effects-container` is rebuilt on every state change; the rest persists. A connector is a vertical `wa-divider` above an arrow icon. Slider `input` events update `params` and `AudioParam` values in-place without re-render.
- **Audio graph**: `initAudio()` creates AudioContext and MediaElementSourceNode lazily on first file selection; `sourceNode` is a gain after the MediaElementSourceNode, which also mutes. `buildAudioGraph()` reconnects the full chain (source → effects → outputGain → destination) at the end of every `render()` call. Each effect stores its audio nodes on `effect._audioNodes` for real-time parameter updates from sliders.
- **Events**: `wa-select` on the Add dropdown, which sits in the flow above Output; click delegation on `#chain` for action buttons (`data-action` / `data-id` attributes). `render()` replaces the clicked button, so `focusAction()` then focuses the matching button of the rebuilt cards. `addEffect()` scrolls the new card into view.
- **Playing**: `wake()` runs `ensureRunning()` on `play` and on every `statechange`, and pauses the player with a message when the context cannot run. After a stop `sleepLater()` suspends the context once the longest tail (`chainTail()`) has faded.
- **Seeking**: after a seek WebKit plays on at the old place (bug 328316). `trySeek()` looks for the fault once, at the first play; where it is, `jump()` loads the file again for a seek and stays silent until the sound is at the new place. A pause around the seek is not enough.
- **Tabs**: an `onRoute()` subscriber pauses the player when the route's tab is not `signal-chain`.
- **Effect types** defined in the `EFFECTS` map in `effects.js` with label, icon, description, `defaults` for initial parameter values and `ranges` for the limits of the sliders. The Mixer reuses the descriptions in its tooltips.
  - **Equalization**: 9-band graphic EQ (32 Hz–16 kHz) using peaking BiquadFilterNodes. Vertical sliders inside a `<wa-scroller>` for mobile support. Has a reset button.
  - **Compressor**: DynamicsCompressorNode with threshold, ratio, attack, release
  - **Delay**: DelayNode with feedback loop (capped at 0.95) and dry/wet mix
  - **Reverb**: ConvolverNode with an impulse response from `makeImpulseResponse` (stereo noise under a `(1 − t/decay)^decay` envelope that reaches silence at `decay` seconds). Decay (0.1–5s) and dry/wet mix. IR buffer regenerated on slider input, with a finger on `change`.
  - **Distortion**: WaveShaperNode with the soft-clip curve from `makeDistortionCurve` and 4x oversampling. Drive (0–100) and dry/wet mix.
  - **Noise Gate**: AnalyserNode + GainNode with 20ms polling loop computing RMS→dB. Gate opens/closes via `setTargetAtTime` ramps. Threshold, attack, release. Polling interval cleaned up via `group.cleanup()` in `disconnectNodeGroup`.
  - **Stereo Panner**: StereoPannerNode. `params.pan` is stored as -100 to 100, like the slider, and divided by 100 for the node.
- **Controls**: `createEqControls()` builds the EQ's nine vertical `<wa-slider>` elements in a `<wa-scroller>`. `createControls()` builds every other effect from the `CONTROLS` table, whose rows hold the key, label, step, `formatter`, `hint` and an optional `apply(nodes, v)`. The gate's rows have no `apply`, because the gate reads `effect.params` on every poll. Output card has a volume slider controlling a GainNode.
- **Source card**: Uses `<wa-file-input>` for audio file selection with drag-and-drop support. It stays visible after a pick, so the song can be replaced or removed. Native `<audio>` element for playback with volume slider hidden via CSS (volume controlled by output GainNode). A file the browser cannot read hides the player and shows a danger `wa-callout`. So does a file that `accept` does not name: the component drops it without a word, but its inner `input` event and `drop` still carry it.
- **Shared helper**: `makeSlider(opts)` builds configured `<wa-slider>` elements with formatter, input binding, the value beside the label (`aria-hidden`, as the slider announces it itself), and optional `hint` text. The EQ bands hide theirs with `wa-visually-hidden-hint`, so only screen readers get it
- **Tooltips**: each effect card has a `<wa-tooltip>` anchored to its focusable `h2` title, describing what the effect does. EQ band sliders use `<wa-tooltip for="...">` as siblings in the light DOM, since slotted content inside the `wa-slider` shadow DOM isn't reachable by tooltip `for`. Sliders on the other effects show their `hint` instead. `wa-tooltip` requires a `for` attribute pointing to the target element's `id`; it does not wrap its target or take a `content` attribute.
- **Accessibility**: Signal Chain and Mixer card titles are `h2` in the card's `header` slot. Effect cards and Mixer strips are `role="group"`, named by their title. Action buttons are named by their icon's `label`.

## Mixer

`mixer.js` builds the panel once at import. A session pick calls `load(files)` and a song to split calls `split(file)`. `load()` starts a session at once; `split()` first awaits `wayToSplit()`, so a refused song leaves the open session alone. "Open the last mix" starts a session whose audio is on the disk already. `pickId` counts picks, and only the latest one goes on. `startSession()` bumps `loadId`, tears down the previous session's workers and AudioContext, and starts a new session. `failSession()` ends a load or split that cannot go on, and `endLoad()` marks the moment when nothing is unpacked any more. Every await continuation and message handler compares its session with `loadId` and returns early once a newer load has started.

### Threads

The work is split across three threads, and a fourth in a split session, so unpacking gigabytes of audio never blocks the UI and every track plays on one sample clock. The Mixer needs Chrome 103, Firefox 114, or Safari 16.4 for `DecompressionStream('deflate-raw')`, module Workers, and AudioWorklet; splitting a song also needs WebAssembly shared memory.

- **Main** (`mixer.js`): UI, the AudioContext and native nodes, the transport, and meters
- **Worker** (`mixer-worker.js`, one per session, and a short one that clears old files when the Mixer first shows): all file I/O, unzipping, WAV and AIFF parsing, PCM conversion, decimation, storage, and chunk serving. A Worker cannot create AudioNodes.
- **Audio thread**: one `track-player` AudioWorkletNode per track, plus the native nodes
- **Separation worker** (`separation-worker.js`, split sessions only, one per split): ONNX Runtime, the model, and the segment loop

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

The file is named `mixer-<uuid>.pcm`, after a Web Lock that its worker holds until it ends. `removeEnded()` deletes the files of every session whose lock is free. Only the `.pcm` name is a lock, so a file beside it, such as the index, goes with it and never by a lock of its own. `openStore()` runs it before a load, so new files replace the last session; when none of them can be read, it does not run and the last session stays. It then opens the session's file before unpacking starts, because in Chromium, opens that overlapped unpacking sometimes never settled.

**The last mix.** Once every track is finished or failed, `saveIndex()` writes `mixer-<uuid>.json` beside the audio, with the rate, the piece length and each track's offsets, and posts `saved { name }`. A session with an index is complete. Main keeps `{ v: 1, name, desk }` under `localStorage['equalization.mix']`: the title, the place, and the faders, controls, mutes and solos. `deskChanged()` writes it half a second after a change and every 5 seconds while it plays, and a page that is hidden writes it at once, because a phone ends a hidden tab without another event. `readMix()` checks and clamps everything it reads. When the Mixer first shows, a short-lived worker gets `clean { keep }`: it removes what closed tabs left, spares that one session if it is complete or a split that can go on, and answers `cleaned { kept, half }`, on which the empty state offers "Open the last mix" or "Continue the split", and "Remove", since nothing else on the page frees that space. The button's `reopen { name }` takes the session's lock, reads the index and answers `reopened { half, tracks, rate, frames }`; `extract` then has nothing to unpack. The context gets the saved rate and the master its saved level, since the default would turn the mix down by its number of tracks. A session that another tab has open is refused after 2 seconds.

Where OPFS is unavailable, as in a Firefox private window, pieces stay in worker memory. They cannot be opened again. `mixer.js` warns once the session comes to more than 1.5 GB; a decoded track counts when its length is known. A disk is full when a write throws `QuotaExceededError` or, in WebKit, `InvalidStateError`, or writes less than it got: `storageFull()` stops unpacking, and what is already unpacked stays playable. Any other failed write and every failed read means that the file is gone, as after the death of WebKit's network process: `audioLost()` ends the session with "The mixer lost its audio. Load the session again."

On a phone or tablet, unpacking and decoding run inside `withHeavyLock('mixer-load')`. While an import of Session Musician holds the lock, the status line says "Waiting for the import to pause", and "Waiting for another tab: close it" when that one has it: a phone can stop a tab that holds the lock. The screen stays on until `endLoad()`, but for the wait for another tab. A split does the same as `mixer-split`, from before its decode until its worker is gone, except for its rest in a hidden page.

A phone has no memory for a split beside an open song of Session Musician above 64 MB. So `splitTurn()` closes that song first (`closeLargeSong()`), and one that is opened later stops the split with a notice that offers to go on. On an iPad with room for both (`whilePlaying: 'pause'`) neither happens. On iOS before Safari 27.3 a later song does not stop the split, since the memory of its worker would stay.

### Transport and Sync

Start bumps the session's `generation`, wakes the context with `ensureRunning()`, posts `prime { generation, frame }` to every node, and waits for every `primed` reply or 3 seconds. A node is primed once it holds one second from `frame`, or up to the track's end. The wait for the context ends after 3 seconds too: when it does not run by then, as during a call, Start stops again and says so. Else it posts `play { generation, when }`, and the processor outputs file frame `frame + currentFrame + i - round(when × sampleRate)` at output sample i, so every track starts on the same context frame. Missing data plays as silence while the position keeps advancing, so a late chunk never moves a track out of sync, and data after a gap fades in over 256 frames.

The context uses `latencyHint: 0.2`, because large sessions on slow machines underrun Chrome's `'playback'` buffer of about 1024 frames. Chrome renders a whole output buffer per callback, so a message must arrive about one buffer before its `when`. `lead()` therefore puts `when` max(50 ms, `ctx.baseLatency`) ahead for play and max(30 ms, `ctx.baseLatency`) ahead for stop.

Stop posts `stop { when }`, and each node fades out over 256 frames from that context frame. Stopping while priming also bumps the generation, which cancels the waiting play. Nodes keep their buffered chunks, so Start at the same position primes at once. A node created mid-play, as a decoded track can be, gets prime and play with the stored transport values and joins in sync. The processor requests 1-second chunks to stay 2 seconds ahead; the worker drops requests from stale generations and never answers past a track's end.

The end of the song is caught by a `setTimeout`, because rAF pauses in hidden tabs, and it reschedules itself while the context clock lags the wall clock. A stopped context still renders every strip, so `scheduleSuspend()` suspends it 2 seconds after the longer of the reverb decay and the echo tail, which falls 60 dB after ln(10⁻³) / ln(feedback) repeats. Changing a Master reverb or delay setting while the stopped context still runs restarts that timer. Leaving the Mixer tab stops the transport.

When the system stops the sound (a call, another app, its Pause button), which on Android pauses the silent `<audio>` of `claimMedia()` and not the context, `stopOutside()` stops the transport, keeps the place and says why, and nothing plays again until the user presses Start or the system's own Play button; `playRemote()` ignores that button on another tab. From Start to Stop, `holdPlay()` keeps the screen on, tells an import with `holdPlaying()` to pause, and shows the session's title in the media controls of Android. A seek while playing calls `halt()`, not `stop()`, so these holds stay.

### Splitting a Song

`split(file)` turns one finished song into a session of six stems. The separation worker runs HTDemucs-6s (the `yanivbl/stem-splitter-htdemucs-6s` ONNX export, whose graph stops before the inverse STFT, which `js/separation/htdemucs.js` does in JS) through ONNX Runtime Web, on WebGPU or on the processor, and posts each finished range of the stems to mixer-worker, which stores them as streaming tracks. Playback can start a few seconds after the model is ready, while the rest of the song splits. The DSP is Session Musician's own: the worker imports `js/separation/htdemucs.js` and `js/separation/ola.js`, which bring in only `js/dsp/fft.js`, `js/dsp/window.js` and fft.js. Everything these files reach must run in every browser the Mixer supports, so keep JSON modules, and with them `js/contracts/models.js` and `js/separation/separator.js`, out of their imports. The runtime and model loaders are separate from Session Musician's (`js/separation/backend.js`, `js/util/ort.js`, `js/storage/model-cache.js`), because they must work without isolation or JSON modules; change both sides together. `docs/ARCHITECTURE.md` §2.7 and §5 describe the shared recipe.

`splitWay()` chooses the way. A computer whose adapter passes `probe()` splits on the GPU. Every other device splits on the processor: `init` and the messages below call that way `light`.

1. `split()` refuses a file over 1 GiB unread, and then reads the song's length without decoding it: the `length` of a mixer-worker of its own parses a WAV or AIFF header, a phone or tablet counts the frames of an MP3 or AAC file (`mpegSeconds()` in `shared/mpeg-length.js`), and any other format loads only its metadata into an `<audio>` element, for up to 5 seconds. `decodeAudioData` holds the whole song as floats before it reports a length, about 2.5 GB for a two-hour MP3, so a song too long stops here, while the open session stays and before a model is asked for: over `limits.splitMinutes` (15 minutes on a computer) by a header or counted frames, and over twice that by the element, which estimates some lengths from the first frames, such as a VBR MP3's without a Xing header. The decoded length is checked against the limit again, which also covers songs whose length neither source knows, such as a stream that reports Infinity. So the limit bounds the separation worker's whole-song copy, and the checks before the decode bound main's to about twice that, except for a song whose length neither source knows.
2. `wayToSplit()` refuses a browser without shared memory, and gets the way from `splitWay()` in `separation-runtime.js`, on main. A phone or tablet then asks before it downloads the model (`limits.askDownload`, `hasModel()`). A refusal shows in `#mx-notices`, or in `#mx-empty-notices` when no session is open. `findWay()` loads `separation-model.js` for that question too, so that a lost connection is told. On iOS before Safari 27.3 an ended worker can keep its memory, so there `wayToSplit()` also refuses once a split or an import of this page has had memory for a model (`heapOwner()` in `shared/heavy-lock.js`), and `splitTurn()` looks again after the wait for an import. `split()` then starts a session, creates the separation worker, posts `init` with the way, and waits for its turn with the heavy lock (`splitTurn()`). The worker answers `gpu` with the model's rate, 44.1 kHz, and its stem order, on the GPU after it has run the same probe itself and before anything downloads. There it loads the runtime and the model while main decodes the song. On the processor it loads them when `separate` arrives, because a phone has no room for them beside the decode.
3. Main decodes with `OfflineAudioContext(2, 1, 44100).decodeAudioData`, which resamples any source rate and needs no audio device. When that rejects, mixer-worker's `as-wav` rewrites an AIFF as a float WAV. The song folds to stereo by the mixer's rule (channel c into c mod 2, times 1 / √⌈n / 2⌉; mono is duplicated), non-finite samples become 0, and main measures the peak. For the processor `songPlanes()` does this straight into int16, a quarter of the memory.
4. Main posts `split` to mixer-worker with one end of a new `MessageChannel`, and `separate` with the other end and both channels, transferred, to the separation worker. mixer-worker answers with six `tracks`, and the session builds like any other, on a 44.1 kHz AudioContext, so every stem streams at k = 1. For the processor only `split` is posted, with the song. mixer-worker stores it and answers with `song`, and `onSong()` passes it on as `separate`.
5. Main terminates the separation worker after `done`, after `error`, and in `teardown()`. There is no cancel message: `terminate()` stops ORT, the GPU device, the wasm heap, and any download at once.

| From → to | Message | Meaning |
|---|---|---|
| main → separation | `init { light, threads, maxPages, modelUrl?, wasmUrl? }` | Once, first. The way from `splitWay()`; the threads and the largest heap only with `light`. Both URLs are test overrides |
| main → separation | `separate { channels, frames, port }` | Once, after `gpu` and the decode; it may arrive before the model is ready |
| main → separation | `separate { planes, unit, frames, from, port }` | The same with `light`: the song as int16, left then right, and the checkpoint to begin at |
| main → separation | `pause { paused }` | With `light`: rest after the segment that runs; `paused` is the number of the pause, or false to go on |
| separation → main | `resting { pause }` | With `light`: the pause with this number has begun, and nothing runs |
| separation → main | `gpu { adapter, sampleRate, stems }` | It can split, before any download; `adapter` is null with `light`. `stems` is the order of `data` on the port |
| separation → main | `progress { phase: 'load' }` | Verifying the cached model, or starting the engine after a download |
| separation → main | `progress { phase: 'download', loaded, total }` | Bytes, monotonic, at most every 250 ms |
| separation → main | `progress { phase: 'separate', segment, segments }` | Segments finished so far |
| separation → main | `notice { code: 'model-not-saved', detail }` | The model works but the browser could not keep it |
| separation → main | `done { segments, seconds, rtf, repeatDb, timings }` | Every range is posted; main logs it. `repeatDb` is the weakest stem's agreement between the two runs of segment 0, null with `light` |
| separation → main | `error { code, detail }` | Terminal. Main shows `SPLIT_ERRORS[code]`, or `PROCESSOR_ERRORS[code]` with `light`, and logs `detail` |
| separation → mixer-worker | `stems { start, frames, data }` | `data[s * 2 + c]` is stem s (in `gpu.stems` order), channel c, at true level. Ranges run contiguously from frame 0 to the song's end |
| separation → mixer-worker | `checkpoint { segment, overlap }` | With `light`, after every segment but the last: the next one, and what the segments so far add to it |
| separation → mixer-worker | `abort` | No more ranges will come |
| main → mixer-worker | `split { rate, frames, peak, stems, port }` | Replaces `open`. `stems` lists `{ name, path, stem }` in strip order, `stem` being the index in `gpu.stems`. With `light` it has `planes` and `unit` in place of `port` |
| mixer-worker → main | `song { planes, unit, frames, from, port }` | With `light`, once the song is stored or read again: what `separate` needs |
| main → mixer-worker | `split-stopped` | The same as `abort` |
| main ↔ mixer-worker | `as-wav { file }`, then `as-wav { blob }` | A float WAV copy of a readable AIFF, else `null` |
| main ↔ mixer-worker | `length { file }`, then `length { seconds }` | A WAV's or AIFF's length from its header, else `null` |

**Storage.** Each stem is a streaming track with k = 1, two channels, and `total` equal to the song's length, so it gets its `format` and player at extract and fills in like an unpacking track. Its scale is fixed before splitting: 2^max(1, ⌈log2(peak)⌉ + 1), 6 dB above the song's peak and at least 2, because the stems sum to the song and one rarely exceeds twice its peak. `receiveSplit()` quantizes each range into a per-stem Int16 stage one piece long, stores every full stage through `storePiece()`, and stores the remainder as the short last piece, so the frontier advances in 5-second steps. `haltSplit()` handles `abort` and `split-stopped` alike: it stores the partial stages and stops, as `storageFull()` does, so what is split stays playable.

**On the processor.** The plain runtime build and the light graph of `shared/onnx-rewrite.js` need 0.8 GB (`docs/ARCHITECTURE.md` §5.4), in a heap of at most `limits.maxPages`. `limits.threads` says how many threads run, or up to four on a computer, and one where the page is not isolated. The test song of 30 s takes 14 s on an M2 Pro with four threads and 39 s with one, against 4 s on its GPU. The stems of the two ways differ by −60 to −73 dB re the mix. That comes from ORT's own processor backend (`STEM_SNR_FLOOR_DB` in `js/separation/policy.js`); what the light graph adds is below −98 dB. A run blocks the worker, so nothing overlaps, and the repeat check is left out, since it guards against a fault of GPUs. The status line has the time left, from the last five segments, and a notice says once that the device got warm when a segment takes twice as long as the first. When a page is hidden, `restHidden()` lets the split rest after its segment, at once on iOS and after `limits.hiddenPauseMs` on Android. With the `resting` of the latest pause its turn with the heavy lock ends, so that another tab can work, and when the page shows again the split waits for a new one. The answer to an older pause counts for nothing, since the split went on after it. The model stays in its worker.

**Going on after a break.** A split on the processor takes minutes, and a phone may end the page meanwhile. So mixer-worker keeps the song beside the PCM file as `mixer-<uuid>.song`, and after each segment writes `.a` or `.b` in turn: the next segment, the overlap that is not final yet, the pieces and the partial stages. One of the two is always whole, and a torn one is known by its length. `saved { name }` comes at the start here, so `equalization.mix` names the split, and `clean` finds a session without an index but with a song and a checkpoint: `half`. `continueLast()` asks `wayToSplit()` first, as for a new song. `reopen` then restores the tracks, and `continueSplit()` starts a new separation worker at that segment, on the processor on every device. At most one finished segment runs again, and the result is the same to the last bit. `saveIndex()` removes the three files. A split on the GPU keeps none of them.

`beginAttempt('split')` records a split on a phone or tablet. When the system ended the visible page during one, the empty state says that the device ran out of memory, with "Try again", which goes on with the split or opens the picker. The notice of a split that stops in the open page, as without a network or on a full disk, has the button "Continue the split" (`failNotice()`).

**Strips.** The stems run Drums, Bass, Guitar, Piano, Vocals, Other, the rhythm section first and the catch-all last; `STEMS` maps them by name from the model's own order (drums, bass, other, vocals, guitar, piano). Each starts centered, at 0 dB, and unmuted, and its path reads "Separated from" the song's file name.

**Transport.** While the split runs, Start waits until the frontier is at least `SPLIT_LEAD_SECONDS` (2 s) past the position, and the auto-stop timer ends at the frontier rather than the song's end. Every progress message reschedules it, since a grown frontier moves the stop. A stop at the frontier shows a one-time notice, which goes when the split ends or stops. Seeking clamps to the frontier, as during unpacking, and a seek that lands too close to it stays stopped. Start's state depends on the position, so every seek and the frontier stop call `updateTransport()`. A split that stopped early plays what it has and restarts from the top at its end. Leaving the tab stops playback; splitting continues.

**Status.** The toolbar's `#mx-unpack` is the one status line, for unpacking too: the text in `#mx-status` above a thin progress bar, 14rem wide. `showSplitStatus()` picks, in order of precedence: downloading (with a notice that the model downloads once), reading the song, loading the model, splitting with a percentage and, on the processor, the time left, and checking the graphics processor. mixer-worker's `done` hides it.

**Announcements.** `announce()` writes to the page's live region `#announcer`, which is heard on every tab. Session Musician writes there too, so clearing removes only the Mixer's own text. A load reads out "Loading the session", "Waiting for the import to pause" or "Waiting for another tab" if it has to, then "The session is ready." or "No track could be read." The last mix reads out "Opening the last mix" first. A split reads out each phase's name once, never its numbers, and "All six stems are ready." at the end; a split that stops clears its phase, since its notice is read out instead.

**Model cache.** The worker keeps the model in the OPFS directory `models/`, writes it through a sync access handle, and resumes an interrupted download with a Range request; Hugging Face supports Range, and the Cache API cannot resume. Every load verifies the file's SHA-256, about 1 second, so a partial or corrupt file is never trusted and no record file is needed. Without a file of its own the worker reads the copy that Session Musician keeps, after the same check, and never writes there. A Web Lock, `separation-model`, serializes tabs and the worker that replaces a terminated one. Without OPFS or room in it, the model downloads into memory and main warns that the next split downloads it again. Only an OPFS failure costs the cached file: a browser that cannot allocate the model's 216 MB throws a RangeError, which keeps a complete file and shows the `session` copy about memory. The Mixer never calls `navigator.storage.persist()`, because Firefox prompts for it. Session Musician does call it on its first import, so Firefox asks there.

**Runtime.** `ort.webgpu.min.mjs` and its glue `ort-wasm-simd-threaded.asyncify.mjs` are vendored, because a cross-origin `import()` cannot carry integrity. The worker fetches the wasm itself with SRI, from jsDelivr and then unpkg, and passes it as `env.wasm.wasmBinary`, so ORT fetches nothing. On the GPU it runs with `numThreads = 1` and no proxy; the WebGPU kernels do not depend on threads. The session uses the WebGPU provider with graph optimization off and no graph capture. The processor gets the plain build, `ort.wasm.min.mjs` with `ort-wasm-simd-threaded.mjs`, in the same way: the default build takes WebKit's compiler more than 1 GB. Its session needs `executionMode: 'parallel'` for the small heap, also on one thread. `ORT_BUILDS` in `separation-runtime.js` repeats the pins of `js/contracts/ort-wasm.json`, which a browser without JSON modules cannot import; `test/unit/vendor.test.mjs` compares them.

**Safeguards.** Kept from Session Musician's separation code: the adapter probe (no fallback adapter, buffers of at least 256 MiB for the attention step's 231 MB input) before the download; a check of the device's limits and the model's input and output names; a NaN and infinity check on every output; the repeat check, which runs segment 0 twice and requires 60 dB or more per stem before any audio reaches the player; running segment k + 1 during the iSTFT of segment k, with macrotask yields; never two runs in flight, and awaiting a pending run before release; a `device.lost` watch; and terminating the worker after the job, since wasm memory never shrinks. On the processor the checks of the names and of every output, the one run at a time and the end of the worker remain. Dropped: the GPU-versus-WASM parity check (a second 216 MB session at one thread) and the end-of-song spot check (replaced by the repeat check).

**Browsers.** Splitting needs WebAssembly shared memory, which ORT's glue always allocates. It must also work without cross-origin isolation, because the Mixer may not rely on it (see Isolation). Both ways are tested in Chrome, and the way on the processor in WebKit's web view and in Firefox on a Mac. No iPhone or Android phone has split a song yet. `limits.splitMinutes` is 0 on a device with too little memory, and main then disables both split inputs and says why. Every other failure shows after a pick, from `wayToSplit()` or the worker. A session loaded from one loose file offers to split it instead.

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

The empty state shares one centered 600px column rule with `#chain`, `#gate` and `#session-loading`, and a loaded session spans the window. Whole strips, through the fader and Mute/Solo, must fit a 900px-tall window; that sets the condensed labels, the 7rem faders, and the panels' `--padding` of `--wa-space-m`. `.strip` also sets `--wa-form-control-padding-inline`, so Mute and Solo fit side by side in its 10rem. `#mx-desk` pins the Master card beside the strip scroller and wraps it below when fewer than two strips would fit. In the toolbar, `#mx-position` (the seek bar and timecode) yields down to 40% of its row, not `wa-flank`'s default 50%, before the status line and the two file inputs wrap below it, because a second toolbar row would cost the strips that height.

**The compact desk.** Under `(pointer: coarse) and ((width < 48rem) or (height < 50rem))`, a query that `mixer.js` and `styles.css` share, a strip is 5.5rem wide and holds its name, one meter, the fader, and Mute above Solo. The fader is `clamp(7rem, 100vh - 22rem, 16rem)` long, so a whole strip fits below the toolbar on a phone held either way; `vh` and not `dvh`, so it keeps its length while the browser's bars move. The name is a button that opens `#mx-panel` below the desk, with the nine controls of that one track and their help text. The panel is built when it opens, so the page holds nine sliders and not nine per track, and it has the same `mx-<track>-<control>` ids as the whole desk. The toolbar is one row, with a second one for the seek bar below 20rem, and stays at the top while the page scrolls. On a touch screen `notice()` scrolls to each new message, which would otherwise stand behind the toolbar or above the window. Browsers make a click only of a touch with one finger, so a `pointerup` listener gives a button its click when another finger taps it while one holds a fader. `drawStrip()` and `drawMaster()` fill a card from the state in `t.values` and `m.master` for the desk that shows, so a rotation that changes the desk loses nothing. A strip too narrow for a message shows a failed track by its red name, and the panel says why; it opens by itself when no track could be read.

### Tooltips and Hints

Copy comes from the `TIPS` table, which reuses `EFFECTS` descriptions where they fit. A stem's name tooltip uses `TIPS.stem` in place of `TIPS.name`. Every Mixer slider carries its tip in `hint` for screen readers, and `wa-visually-hidden-hint` hides it on screen, except in the compact desk's panel, which shows it. The seek bar's label is hidden the same way. Mute and Solo carry theirs as `aria-description`. Strip meters are `aria-hidden`; the master meters are labeled Left level and Right level, and their visible L and R are `aria-hidden`.

Strip tooltips are created on a control's first `focusin` or first `pointermove` with nonzero movement, delegated on the strips container, because one per control up front would double first paint. Strips that render under a resting pointer get `pointerover` and, in some browsers, a motionless `pointermove`, and neither opens a tooltip. A touch opens none either, because nothing would close it over the control: `onTipContact()` skips it, and `html[data-by-touch]`, which `shared/input-mode.js` keeps while the last press was a finger's, hides the others. The next key or mouse press brings them back. Slider value bubbles (`withTooltip`) are switched on four strips per task after the first frame, and at once for a strip the user reaches first. The Master card and transport tooltips are created eagerly; the compact Master card has none.

A pick that hides the focused control moves focus to `#mx-reload`. Its tooltip's focus trigger is off during that call, or the tooltip would cover the toolbar until the next click.

### Traps

- **Zip offsets**: entries can set the data-descriptor flag and leave local sizes at zero, so sizes come only from the central directory. Data starts at `lho + 30 + nameLen + extraLen`, read from the local header, whose extra length can differ from the central one. DecompressionStream must get exactly `[dataStart, dataStart + csize)`; extra or missing bytes throw.
- **Unsigned offsets**: offsets and sizes pass 2^31 in real sessions. Read them with `getUint32` or `getBigUint64` and use plain Number math, never `|0`, `<<`, or `>>`.
- **Junk filter order**: drop folders, `__MACOSX/`, `._*`, and `.DS_Store` before the audio-extension test. Each track's AppleDouble `._` twin has a `.wav` extension.
- **WAV format**: classify by format tag (the SubFormat for `0xFFFE`), never by fmt chunk size. Take the data size from the `data` chunk, since metadata chunks follow it. RF64 and BW64 keep the real size in `ds64`, and a size of 0 marks an unfinalized recording whose audio runs to the end of the entry.
- **AIFF format**: samples are big-endian except in AIFC `sowt`, the sample rate is an 80-bit extended float, and audio starts after the `SSND` offset field.
- **Worklet module**: `await ctx.audioWorklet.addModule()` before constructing any AudioWorkletNode, or the constructor throws `InvalidStateError`.
- **Context rate**: `new AudioContext({ sampleRate: null })` throws `NotSupportedError`. Omit the key instead.
- **Worklet scope**: `performance` is undefined there, so time is counted in frames. Size loops from `outputs[0][0].length`, not 128.
- **wa-file-input**: handle `change` only; the component leaks its inner input's `input` event, which carries the previous files. After reading `files`, set `files = []`, which fires no event and keeps the `multiple` list from growing with every pick. A file outside `accept` is dropped without an event, so the Mixer reads the inner input at that leaked event, and a drop in the capture phase, to name the files that are no audio.
- **wa-file-input label**: the label does not name the inner button, so the text in the `dropzone` slot carries the purpose. Slotting that also replaces the default icon.
- **Sizes**: Web Awesome sizes are `xs`, `s`, `m`, `l`, and `xl`. `small`, `medium`, and `large` are deprecated and log warnings.
- **wa-tab**: it has only a default slot, so an icon with `slot="start"` does not render.
- **wa-progress-bar**: it renders no label while `indeterminate`, clips a label to its filled part, and reports `aria-valuenow` 0 while indeterminate. The Mixer's status text therefore sits above the bar, and `setStatus()` hides an indeterminate bar from assistive technology.
- **Toggles**: Mute and Solo are `wa-button`s, solid red (`danger`, `accent`) when on and neutral `outlined` when off. A `wa-button` has no pressed state and does not forward ARIA from its host, so `setToggle()` sets `aria-pressed` and `aria-description` on the inner `<button>` in its open shadow root.
- **Slider values**: a value whose distance from `min` is not a whole number of `step`s makes the slider invalid.
- **Icons that look faint**: the kit draws the `plus` and `xmark` glyphs wholly in the 0.4-opacity duotone layer. Give them `swap-opacity`.
- **Fingers on a slider**: by itself a `wa-slider` jumps to the finger on contact, follows one finger at a time and keeps the page from scrolling. `shared/touch-sliders.js` stops a finger's or pen's `pointerdown` and `touchstart` at the window and moves the slider itself, with the kit's `input` and `change` plus `slider-drag-start` and `slider-drag-end`. So a `pointerdown` listener on a slider or its ancestors never sees a finger; listen on the window in the capture phase, or for `slider-drag-start`. The window hears such a touch twice, because the guard sends one more `pointerdown` from `<html>`: the kit closes an open menu on it. Ask `isSliderDragging()`, not `:state(dragging)`. A tap sets the value only with `data-tap="set"` (the two song positions), and not when it stops a gliding page. The guard needs the kit's inner nodes `slider`, `track`, `thumb` and `hint`: after a kit update run `touch-sliders.spec.mjs`, because with one of them renamed it logs a warning and leaves the sliders to the kit.
- **Fader length**: a vertical `wa-slider` track's length is set only through `::part(track)`; host height does nothing.
- **wa-file-input in Session Musician**: `#song-file` stays a native `<input type="file">`. `wa-file-input` has no `showPicker()` and no `cancel` event, drops files outside `accept` with no event, and stops propagation of its drop and dragover events, which the card-wide drop target needs.
- **Submit buttons**: a `wa-button type="submit"` clicks a temporary light-DOM copy that carries the same id and `data-*` attributes, so a delegated click handler sees a second click. No `type="submit"` button is used; dialog results come from `wa-button[data-choice]`, and Enter is handled explicitly.
- **loading and disabled**: a `wa-button` that is `loading` or `disabled` swallows clicks with `stopImmediatePropagation()`. Use `loading` only on buttons that are disabled while busy anyway. `disabled` is a property and is not reflected, so test `el.disabled`, never `:not([disabled])`.
- **Keys after a tab click**: a focused `wa-tab` calls `preventDefault()` on Enter, Space, Home, End and the arrows, so window-level shortcuts that skip `defaultPrevented` events go dead. After a route change into a Session Musician view, the router moves focus to the view's `<h2 id="<view>-title" tabindex="-1">` once the panel has rendered; never on load. Signal Chain and Mixer keep focus on the tab.
- **Dialogs in hidden panels**: a `wa-dialog` inside an inactive tab panel is suspended (it closes its inner `<dialog>` and reopens when shown). Page-level dialogs and the live region therefore sit in `#session-overlays`, at body level outside `<wa-page>`.
- **Inactive panels and live regions**: an inactive `wa-tab-panel` is `display: none` and `aria-hidden="true"`, so a live region inside it is silent. `#announcer`, shared by the Mixer and Session Musician, lives in `#session-overlays`, so an import or split that finishes is announced on any tab.
- **`#main-content`**: `wa-page` adds a skip link to `#main-content`. The page provides `<main id="main-content" tabindex="-1">` itself, so `wa-page` adds no wrapper of its own; hash handling must ignore `#main-content`.
- **`hidden`**: works on `wa-*` hosts and on class-less native elements. It does not hide a native element with a `wa-stack`, `wa-cluster`, `wa-grid`, `wa-flank`, `wa-split` or `wa-frame` class, nor a native `button`, `label`, `summary` or `input[type=file|range]`, because the kit's CSS sets their `display`. A group that needs a layout class and `hidden` gets a class-less wrapper (`#mx-empty`, `#mixer-footer`, `#gate-get-browser-row`). `styles.css` has no `[hidden]` rule.
- **Control values**: `wa-switch.value` is always `'on'`, so read `checked`. A `wa-select` with nothing selected has the value `null` and ignores native `<option>` children; use `<wa-option>`, and `<wa-option value="">` works. A `wa-radio-group` holds the `name` and the value, not its radios. `wa-number-input.value` is a string after typing and is not clamped. A `wa-input` that was never typed in has the value `null`, so coerce it before string operations.
- **Naming**: a `wa-tooltip` adds its id to the anchor's `aria-labelledby`, which replaces the anchor's accessible name. An anchor named by its own text, such as a card title, sets `aria-labelledby` to its own id first. A `wa-checkbox` forwards only `title`; its name is its slot text, so an unlabelled checkbox gets a `wa-visually-hidden` span in its slot. ARIA attributes on a host do not reach the control in its shadow root, and `aria-describedby` or `aria-labelledby` cannot cross the shadow boundary: `js/ui/wa.js` `setInnerAria()` sets them on the inner control.
- **Empty hint reference**: the inner input of a `wa-checkbox` and a `wa-switch` carries a fixed `aria-describedby="hint"` that points at the hint slot. When the slot is empty, Chrome reads that empty description and ignores `aria-description`, so a control that gets its description through `setInnerAria()` also passes `'aria-describedby': null` (the Stems mute box, `#follow-toggle`). A control whose `hint` is used (`#tempo`) keeps the reference.
- **Spoken slider values**: a `wa-slider`'s spoken value comes from its `valueFormatter`, which the component writes as `aria-valuetext` on its inner slider. Never set `aria-valuetext` yourself; when the text depends on something other than the value, call `requestUpdate()` after it changes.
- **Options render late**: a value written to a `wa-select` before its new `wa-option`s have rendered does not show. `setOptions()` writes the value, awaits `updateComplete` and writes it again; any other value written right after new options (the loop selects' `renderLoop`) waits for `setOptions()` first.
- **Tooltip anchors**: a `wa-tooltip` opens on its anchor's hover and focus only, so a tooltip on a non-interactive anchor, such as a card title or the "your part" `wa-badge`, needs `tabIndex = 0` for keyboard users.
- **Dialog close twice**: Esc or a backdrop press during a `wa-dialog`'s hide animation fires `wa-hide` and `wa-after-hide` a second time. `js/ui/modal.js` keeps only the first `wa-hide` of a closing for `dataset.choice` and runs its hooks once.
- **Playwright**: `::part()` is not a Playwright selector; use `[part~="header"]`, which pierces open shadow roots. `page.focus()` calls the browser's own `focus()`, not the component's: on a `wa-slider` host it does nothing (focus its inner `[role="slider"]`), on a `wa-number-input` it lands on the tabindex −1 decrement button, which is not a text field, and on a `wa-select` it moves no focus. Call the component's own `focus()` in `page.evaluate` (what a click or Tab reaches) and check where focus landed. Theme screenshots need about 600 ms after toggling `wa-dark`, while the kit's colour transitions run.
- **Package type**: `package.json` has `"type": "module"`. Without it Node loads the repository's `.js` files as CommonJS and the unit tests fail to import them.
- **Isolation is not for the host tabs**: `_headers` makes the page cross-origin isolated in current browsers, but a web view in another app or the protected mode of iOS 27 can lack shared memory, so nothing outside Session Musician may rely on it. The Mixer asks ORT for more than one thread only where `crossOriginIsolated` is true, and works without it.
- **Probe adapter**: never call `requestDevice` on the adapter the probe gets, and leave `ort.env.webgpu.adapter` unset. ORT requests its own adapter with that adapter's maximum limits.
- **Model fetch**: use `cache: 'no-store'` and `credentials: 'omit'`, and no `integrity`, which would buffer the whole 216 MB body and stall progress. Re-resolve the pinned Hugging Face URL for every request; never keep the signed CDN URL it redirects to.
- **OPFS names**: `removeEnded()` deletes every entry whose name starts with `mixer-`, so the model lives in `models/`.
- **Sync access handles** are exclusive. The Web Lock serializes tabs, and opening one retries `NoModificationAllowedError` while a terminated worker's handle is released.
- **Workers cannot `decodeAudioData`**: main decodes the song to split, and mixer-worker only rewrites an AIFF for it.
- **ORT runs**: never start a second `session.run()` while one is in flight, and await a pending run before releasing the session. Decoding a segment yields a macrotask before each stem's iSTFT and once between the two NaN checks, seven per segment, or ORT's WebGPU continuations, which are promise callbacks, never overlap it.
- **Stem defaults**: stems skip the `.L`/`.R` pan and the "click" mute, since every stem carries the song's file name.
- **Stem stages**: never reuse a stored stage. Without OPFS, `storePiece()` keeps the array itself.
- **`aiffAsWav` before `extract`**: `blockFrames` is 0 until extract, so it steps by `blockFrames || 65536`.

## Session Musician

Session Musician is the former standalone Session app, moved into this repository as the first tab. Its architecture, module catalogue, protocols, storage layout and test plan are in `docs/ARCHITECTURE.md`; code comments cite its section numbers (`ARCHITECTURE.md §11.2`), so keep the file name and the numbering. Session-only traps (worklets, shared memory, the Signalsmith patches, the OPFS layout) are documented there.

- **Start**: nothing of Session Musician loads until its tab is the route, at load or later, except the DSP modules that the Mixer's separation worker imports for a split. Then `app.js` imports `js/boot.js`, which asks `js/gate.js` for the first thing that is missing: secure context, features (WebAssembly, AudioWorklet, writable OPFS, Web Locks, invoker commands as the mark of a browser from 2025), cross-origin isolation with `SharedArrayBuffer`, storage that opens (a private window refuses). Then it takes the one-tab Web Lock `session-app` (`js/lock.js`). The checks never read the browser's name; `js/gate.js` uses the platform only to choose a sentence. A failed check clones `#tpl-session-gate` into `#session-root` inside the Session Musician panel only; the header, the other tabs and the title stay as they are. When every check passes, `mountSession()` clones `#tpl-session`: `#app` goes into the panel and `#session-dialogs` into `#session-overlays`, and `js/app.js` is imported. A visitor whose URL names Signal Chain or the Mixer loads no Session code, takes no lock and reads no OPFS.
- **Take-over**: a second tab gets "Use it here", which reloads it with a mark in `sessionStorage`; it then asks the holder over a `BroadcastChannel` to save and let go, and steals the lock after 1 s. The tab that loses stops its features and workers and shows the gate. A module that must save first registers with `onLockAsked(fn)`, one that must stop with `onLockLost(fn)`. When a tab that the system had stopped wakes up, its lock is gone already and its library is old: check `holdsLock()` before you write anything that the other tab may have changed. `js/app.js` does it for the song store.
- **Markup**: Session Musician's markup lives in the two templates in `index.html`; no markup is fetched or built in JS. Repeated rows come from `<template>`s inside `#tpl-session`. Every id in the document and both templates is unique.
- **Views**: Songs, Play, Footswitch and Test bench are the four panels of the nested `#session-views` tab group. Each holds `<section id="library|play|footswitch|bench">`. The adapter rule: `js/ui/router.js` sets `section.hidden` to true unless the Session Musician tab is selected and the section is the showing view, so every reader of `section.hidden` (animation-frame loops, the footswitch service, the learn-cancelling observer) also stops on the host tabs. Views use `viewVisible(id)` and `onViewChange(fn)` from the router, and `sessionActive()` and `onSessionTab(fn)` from `js/ui/host-tab.js`. Session Musician never reads `#tabs`, the hash or the title, and never writes `document.title`.
- **Leaving the tab** (`js/ui/leave.js`): leaving pauses playback with the position kept, switches Follow mode off (the microphone is released), cancels a footswitch learn, a latency calibration and a take, closes Settings and Confirm (the error dialog stays), releases held cue keys, and suspends Session Musician's AudioContext 2 seconds later. It also cancels a playback or take that is still starting. No touch in another tab wakes it. Returning only wakes the context; nothing restarts by itself. Imports and analysis keep running, footswitch devices stay connected, and the lock is kept.
- **Keys**: shortcuts and cue keys act only while the Session Musician tab is selected; on the other tabs they do nothing and prevent nothing, so Space on the Signal Chain player stays the player's. Cue keys also need an open song or the Footswitch view showing; otherwise PageUp, PageDown, End and the arrows scroll the page. The arrows are cue keys by default only where a finger is the main pointer (`defaultBindings()`). The `letterShortcuts` setting switches off `L`, `C`, `M`, `F`, `[` and `]`. Hardware cues (MIDI, HID, USB, Bluetooth) are dropped while the tab is not selected. The key tests look at the element that really has focus (`js/ui/key-target.js` `innerTarget()`), ignore keys inside an open popup (the header theme menu, any `wa-select`) and treat an open `wa-dialog` as a dialog. The cue keys alone make an exception, `ownsKeys()`: after a finger or a pen a slider, a button and a closed `wa-select` do not keep their keys from a bound cue.
- **Wake lock** (`js/ui/wake-lock.js`): the screen stays on while the transport counts in or plays, or an import is queued or running (not while it is paused), and the page is visible. On phones and tablets it also stays on for 5 minutes after a stop. The lock itself is `holdAwake()` in `shared/wake-lock.js`, one for the whole page: it asks again when the page is visible again, when the system drops the lock, and at the next tap or key after a refusal.
- **Errors**: `js/app.js` turns an uncaught error into an alert in `#alerts` only when its file or a stack frame lies under Session Musician's own folders (`js/`, `workers/`, `worklets/`, `vendor/signalsmith-stretch/`). Host and kit errors stay in the console.
- **Web Awesome conversion rules**: no `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `DOMParser` or `setHTML` under `js/`; markup comes from templates, `createElement`, `textContent` and component properties. Delegated selectors name the tag (`closest('wa-button[data-action]')`). `js/ui/wa.js` is the one module that knows how the components differ from native controls (`readControl`, `writeControl`, `setOptions`, `setInnerAria`, `setProgress`); `tools/check-converted.mjs` and `test/unit/dom-rules.test.mjs` enforce these rules.
- **Storage**: Session Musician keeps OPFS data under `session/v1/` and localStorage keys under `session.*`. Nothing of Session Musician may be named `mixer-*` at the OPFS root or live in the root `models/`, because the Mixer deletes the first and owns the second. Each of the two reads the other's copy of the 216 MB HTDemucs model after a hash check and never writes or deletes there. A page writes files above 1 MB with `io/write` of `workers/io-worker.js`, never with `createWritable()`, whose temporary file WebKit does not free. A full disk is a `QuotaExceededError` in every browser (`onDisk()` in `js/storage/opfs.js`); do not try such a write again. The color theme is the header menu's only: Session Musician follows `wa-dark` on `<html>` and stores no theme of its own.
- **Audio**: the three tabs use three independent AudioContexts; Session Musician's runs at 44.1 kHz and wakes at a touch or key after every stop that the app did not make (Audio Life). Each tab silences itself when left, so only one tab is audible at a time. On a desktop a Session Musician import and a Mixer split can run at once, each with its own model copy and GPU device; nothing guards against that. On a phone or tablet the import saves its segment and waits while the Mixer loads, splits or plays (`withHeavyLock()`, `holdPlaying()`).

## Isolation

`_headers` sends `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` on every path, and `tools/serve.py` sends the same two (no `Cross-Origin-Resource-Policy`). `require-corp` and not `credentialless`, because Safari knows only the first. Nothing outside Session Musician may rely on isolation.

A cross-origin resource loads only when it is fetched with CORS (`crossorigin="anonymous"`, `fetch`, a module, a font) or its server sends `Cross-Origin-Resource-Policy: cross-origin`. Check a new one in the browser. The kit needs help with that, so three inline scripts stand around its tag in the head, the same in `index.html` and `test/browser/latency-offline.html`:

- Before the kit: a hook on `document.createElement` that gives every new `<link>` a `crossorigin`, because the kit adds its stylesheets without one, and no address on fonts.bunny.net. It is removed right after the kit has run.
- After the kit: links for the sheets that the kit's stylesheets `@import`. The browser fetches an import without CORS and blocks it, so each needs a link of its own. The imports are still tried, which leaves about 30 `ERR_BLOCKED_BY_RESPONSE` lines in the console; they are harmless, and `classifyConsole()` ignores exactly these.
- On `load`: a sweep that links any import the list lacks, so that a kit update cannot lose styles. Today it adds only `color/variants.css`, which holds nothing but imports that the list has.

Inter comes from the seven `@font-face` rules at the top of `styles.css`, from jsDelivr: the kit's font host, fonts.bunny.net, sends no `Cross-Origin-Resource-Policy`. One request to that host is left, an `@import` in the kit's theme that the browser tries and blocks.

## Phones and Tablets

`shared/` holds one owner for each thing that the three tabs share on a phone or tablet. `docs/ARCHITECTURE.md` §15 has the details. Its localStorage keys start with `equalization.`.

### Tiers and Limits

`shared/device.js` is the one place with platform checks, because no API tells the memory limit of a tab or whether the system stops a hidden page. `getDevice()` gives the tier: `mid` (iPads with 8 cores, Android with 8 GB of memory), `low` (iPhones, other iPads, Android with 4 GB or an unknown size), `mini` (Android with less) and `desktop` for all others, Windows and ChromeOS computers with touch included. `LIMITS` has one row per tier; correct a number there and nowhere else. Memory depends on the tier, layout and input on `(pointer: coarse)`. On phones and tablets only one heavy thing runs at a time: decode, analyse and separate inside `withHeavyLock()`, and announce playing with `holdPlaying()`.

### Gate and Isolation

The gate asks for features, storage and isolation, never for a brand, so WebKit and Firefox get in too. iOS ignores the COEP value `credentialless`, so the page needs `require-corp`.

### Light Models

Where `limits.light` is true, the models run on the processor: HTDemucs-6s with a rewritten graph and six stems (`cpu6`), or SCNet with four (`cpu4`). WebGPU is not used there, because it can fail silently on a phone. `shared/onnx-rewrite.js` makes the light graph in memory from the checked model file; over a whole song every stem is the same to at least 100 dB. `startRung()` in `js/separation/policy.js` picks the first way and goes one lower after a kill in the separation. A runtime whose heap was full once gives nothing back: after a `LowMemoryError` end the worker before a smaller model starts (`afterLowMemory()`). On iOS before Safari 27.3 the user has to close the tab and open the site again, since a reload does not free the memory there.

### Import

The system may stop or end the page at any time, so each finished step of an import belongs on the disk, and `beginAttempt()` names the step that runs: only a death of the page while it is visible counts against that step. `workers/import-worker.js` serves the separation and the analysis ops in one worker, with one heap.

`importPlan()` in `js/import/pipeline.js` lists the steps of an import per tier, and `js/import/lifecycle.js` says when a heavy step may run: it stops after its segment and lets the heavy lock go while the page is hidden, a song or a mix plays, or the Mixer waits. A picked file is copied to `inbox/` first (`js/import/inbox.js`) and removed once the song exists. On iOS before Safari 27.3 an ended worker may keep its memory, so a page makes only one import worker there, and after a split in the Mixer an import asks for a new tab (`heapOwner()`). Whatever writes to OPFS outside the song store checks `holdsLock()` itself.

**The full mix first.** On a phone or tablet the chords come from the mix, before the separation, and from then on the song can be played as one track. `mixReady()` in `js/storage/song-store.js` decides that, not the status of the row. `separation.status: 'skipped'` means that nothing separates the song, and `analysis.stageB` stays `pending` until stage B has read the stems, so chords from the mix never count as a finished analysis. The views ask `session.mixOnly` and `session.noBars`; only `js/play/session.js` knows that the mix sits in the lane `other`. The stems of the open song load when the user taps "Load them", never by themselves.

### Audio Life

Wake a context with `ensureRunning()`, never with a bare `resume()`, which may stay pending for as long as a call lasts. Suspend with `suspendOwn()`, so that `watchContext()` can tell a stop by the system from one of the app. After an interruption the player stays paused; only the user's Play starts sound.

- **A stop by the system** (`js/play/session.js`): `engine.halt()` pauses at the place that was heard, and `store.audioLife` and `EV.AUDIO_LIFE` tell the views. Play that cannot wake the context gives up after 3 seconds and says why. On Android a call only pauses the silent element behind the media controls, which `onStop` of `claimMedia()` tells. Nobody else writes `audioLife`.
- **Asleep**: on a phone or tablet the context is suspended 45 seconds after a pause (`limits.suspendAfterMs`), except while Follow mode, a take or a calibration uses it. After the app's own suspend no touch wakes it, only Play, Follow mode or the return to the tab.
- **Another output**: Chrome stops and starts the context for `setSinkId()`. Call it only through `setSink()` (`js/audio/context.js`), which keeps that from counting as a stop by the system.
- **`session.restartAudio()`** throws the context away with everything on it and loads the song into a new one, paused at its place. Keep no reference to the context, the engine or a node across it: listen to `restarted` in `EV.AUDIO_LIFE`.
- **The heard place**: WebKit's `getOutputTimestamp()` names the frame that is rendered, not the one that is heard. `js/engine/heard-clock.js` finds that out at every start and corrects it; nothing else subtracts `outputLatency`.
- **After a closed page** (`js/play/restore.js`, phones and tablets only): the open song and its place go to `localStorage` at every pause, on a hidden page and every 5 seconds while playing. A page that starts at `#session/play` opens the song again, paused. Every other start only offers it, and so does one after a load that ended the page (`ctx.services.restore`).

### Touch Layout and Sliders

Layout rules for touch sit inside `(pointer: coarse)` in `styles.css`. `shared/touch-sliders.js` guards every `wa-slider`: a finger that scrolls the page changes no value, two fingers move two sliders, and a tap sets the value only on `[data-tap="set"]`.

- **The dock** (Session Musician's Play view, docs/ARCHITECTURE.md 15.7): the Cues card with Play and the four cues sticks to the bottom of the window. No ancestor may get an `overflow` other than `visible`, or the dock stops or is cut off. When its height changes, change `scroll-padding-block-end` with it. While a song is open there, "About and credits" is hidden, because below the cards it would push the dock out of the window.
- **Hidden from a mouse**: `#cue-play`, `#quick-keys`, `#bar-steps` and `#tempo-steps` show on coarse pointers only.
- `test/browser/specs/touch-play.spec.mjs` checks the Play view in five window sizes: the dock at every scroll position, sideways scrolling, and every control that takes the focus.
- `test/browser/specs/touch-audit.spec.mjs` measures every view, card and dialog of the three tabs in five window sizes: a finger meets each control on 44 px (24 px in a table), no text is smaller than 11 px, and nothing is cut off or scrolls sideways. Add a new state of a view there.

### Cues and Pedals

No browser on iOS has Web MIDI, Web Bluetooth, WebHID or WebUSB, so a pedal has to send keys there. The Connect buttons whose API is missing are hidden and named in one sentence.

- **A finger on a cue button** gives its cue on `pointerup`, inside the button, with the time of the `pointerdown`, because a swipe that scrolls may begin there. The mouse still gives it on the press.
- **A touched control must not block a pedal.** `js/input/sources/keyboard.js` remembers whether a pointer or Tab gave the focus, and asks `ownsKeys()`. `lastInput()` is of no use there: during a `keydown` it already says `key`. The kit's sliders, selects and tabs act on prevented keys too, so a key claimed from them is also stopped.
- **Defaults** apply only while nothing is saved. A saved list, an empty one too, is never changed; the button "Page turner" (`pagePreset()`) sets the arrows on request.
- **A pedal that types its key in one go** (released within 40 ms) cannot hold: its Vamp toggles. `V` stays a hold.

### Microphone

`openInstrumentInput()` in `js/audio/input.js` is the only place that calls `getUserMedia()`. It calls `holdMic()` first, because WebKit refuses the microphone while the audio session is set to `playback`; call the input's `release()` after its tracks have stopped.

A track can stop giving sound while its stream is open, for example during a call. `store.input.silent` says so: hold the follower, end a take or a measurement, and never score what came in meanwhile.

No text may tell a player to use the speaker of a phone or tablet with Follow mode: the microphone hears the band and the follower loses the player.

### Header, Settings and the Report

On `(pointer: coarse)` the header scrolls away, `#alerts` sticks to the top, and Settings fills a small screen. Settings has no `light-dismiss`, because a finger beside it would throw the changes away. "This device" sets the tier by hand (`setDeviceOverride()`), restarts the audio, and copies `reportText()` from `js/ui/device-report.js`: browser, tier, limits and the event log with the last errors. Put titles and file names in an error message between “…”, since `noteError()` takes out what stands there. An alert whose message says "reload" gets a button for it.

### Mixer and Signal Chain

On a phone, and on a tablet held sideways, the Mixer has a compact desk (Layout, above). It keeps the last session with its desk for a tab that the system ended, waits for an import before it unpacks or splits, and has an import wait while it plays. A track that the browser has to decode may be `limits.decodeMinutes` long there, by its header, its frames or, over twice that, by the element's estimate. It splits songs on the processor, up to `limits.splitMinutes` long, and goes on with a split after a break (Splitting a Song, above). On `(pointer: coarse)` the file pickers of both tabs say "Choose files" and not "Drop files here". Both tabs also run in browsers that Session Musician refuses, so every file of `shared/` must load in Chrome 103, Firefox 114 and Safari 16.4, and does nothing where an API is missing. `test/unit/shared.test.mjs` checks both.

With a finger there is no hover, so the Signal Chain's `render()` asks `isCoarse()`: effect cards show their description as a line, one line below the EQ bands explains the band last touched, and the player sits outside its card and sticks to the top. While a file plays, `holdAwake('signal-chain')` keeps the screen on.

### Song Files

"Save as file" writes a finished, separated song as `<title>.session.zip`, and the file input of Songs opens it, with no model and no runtime. `js/storage/song-file.js` has the format, `workers/song-file-worker.js` does the work, `js/ui/song-file-view.js` has the button and the cards (`docs/ARCHITECTURE.md` §15.13).

- **Names come from the manifest.** `songParts()` lists what a song has, for the writer and for the reader. A name inside a ZIP is only compared with that list and never becomes a path. Only the beat logits, which the grid tools need, may be missing. Every entry is stored, not compressed, so the Mixer and any other ZIP reader opens the stems.
- **A file from elsewhere can be anything.** Sizes, CRCs, WAV headers, `validateManifest()` and `validateAnalysis()` all have to match, or the file is refused with one sentence (`SongFileError`) and nothing stays. A new field that the reader uses needs a check there.
- **The manifest comes last.** The worker unpacks into `export/open`; the page moves the files into the song's folder and then has the SongStore write the manifest. A song that is replaced counts as not finished meanwhile, so a failure never costs its takes; what a closed page leaves of a new one is removed at the next start.
- **1 MB at a time.** Give each block back with `free()`: left to the garbage collector, a song of four minutes took 80 MB instead of 40.
- **Share is offered on iPhone and iPad only.** Chromium says yes to a ZIP in `canShare()` and then refuses it in `share()`. The download is offered everywhere.

### What Phones Cannot Do

Android devices with less than 4 GB of memory split a song only when the user asks for it ("Separate anyway" in Songs), and then into four stems; the Mixer splits none there. On them, and where every way to split has failed, Session Musician plays a song as one full mix. It has its chords, sections, cues, loop and tempo, but no part to mute, no Follow mode and no intensity. A song whose analysis ended the page twice has no bars either: it plays, seeks and loops in equal parts of 16 seconds, without cues, chords and count-in. On iOS no text promises control from the lock screen: the silent `<audio>` that it needs is off there (`ANCHOR` in `shared/audio-session.js`).

## Web Awesome Utilities Used

- `wa-stack`, `wa-cluster`, `wa-split`, `wa-flank`, `wa-flank:end`, `wa-grid` -- layout
- `wa-flex-nowrap` -- keeps Mixer strips and fader rows, the EQ bands and the effect card headers on one line
- `wa-gap-*` -- spacing between items
- `wa-align-items-center`, `wa-align-items-start`, `wa-justify-content-center`, `wa-justify-content-end` -- alignment
- `wa-heading-xl`, `wa-heading-l`, `wa-heading-m`, `wa-heading-s`, `wa-caption-l`, `wa-caption-m`, `wa-caption-s`, `wa-form-control-label`, `wa-form-control-hint`, `wa-font-size-2xs`, `wa-font-size-xs`, `wa-font-size-s`, `wa-font-size-2xl`, `wa-font-weight-semibold`, `wa-font-weight-normal` -- typography
- `wa-zebra-rows`, `wa-hover-rows`, `wa-tabular-nums`, `wa-list-plain` -- Session Musician's tables and lists
- `wa-text-truncate` -- clips long track names in strip headers and the toolbar status text; it needs a block element
- `wa-visually-hidden` -- the page's live region `#announcer`, which screen readers hear and the page does not show; also the slot labels of Session Musician's Mute and Solo checkboxes, the spoken chord name in `#position-readout` and the purpose text of the Mixer's file pickers
- `wa-visually-hidden-label` -- a component label that screen readers hear and the page does not show, such as the Mixer's seek bar
- `wa-visually-hidden-hint` -- the same for a `hint`: the EQ bands and every Mixer slider but those in the compact desk's panel
- `wa-tooltip` -- hover and focus descriptions on effect card titles, EQ band sliders, and every control of the Mixer's whole desk, where the strip and Master names are focusable `h2` anchors
- `wa-slider[hint]` -- inline descriptions on Signal Chain effect sliders, and screen-reader text on EQ bands and on the Mixer's strips

## Running Locally

```sh
python3 tools/serve.py
```

Open `http://localhost:8642/`. Use `localhost`, not `127.0.0.1`: the kit's domain allowlist rejects 127.0.0.1, so icons fail to load. `serve.py` sends the two isolation headers and `Cache-Control: no-cache`, so Session Musician passes its gate. Any other static server, such as `uv run python -m http.server`, still serves Signal Chain and the Mixer, but the Session Musician panel then says that the page is not isolated.

Splitting a song on the GPU needs a secure context; `localhost` is one. The first split downloads the 216 MB model from Hugging Face and the runtime's wasm from jsDelivr. Session Musician's first import downloads its own models (about 216 MB and 30 MB). To use a local mirror instead, fetch the pinned models once into a directory outside the repository and serve them:

```sh
python3 -I tools/fetch-models.py --dest ~/.cache/session-dev/session-build/models
python3 tools/serve.py --models-dir ~/.cache/session-dev/session-build/models
```

Then open `http://localhost:8642/?models=local`.

## Testing

Unit tests run in Node 24. Quote the glob so Node expands it; `node --test test/unit/` runs no test on Node 22 and later:

```sh
node --test "test/unit/*.test.mjs"
```

Browser tests run in Playwright's Chrome for Testing, headless, each run with its own profile and server port. Generated files (Playwright, models, test songs, profiles, results) live in a scratch directory outside the repository, for example `~/.cache/session-dev/session-build`. One-time setup (`uv run tools/make-test-song.py` renders the test songs) and the full list of environment variables are in `docs/ARCHITECTURE.md` §13.2. Then:

```sh
export S=~/.cache/session-dev/session-build
export SESSION_PW=$S/pw
node tools/run-browser-tests.mjs                 # every browser page and spec (about 50 minutes)
node tools/run-browser-tests.mjs host            # one spec or page (substring filter)
SESSION_STEPS='mixer restores' node tools/run-browser-tests.mjs host   # only the steps whose names contain a substring
node tools/run-engine-tests.mjs --engine webkit flow smoke             # parts in macOS's WebKit (or --engine firefox)
```

- **One test browser at a time.** Every browser the tests start goes through `tools/pw.mjs`, which takes a lock shared by every process on the computer (`~/.cache/session-dev/browser.lock`, or `SESSION_BROWSER_LOCK`). A second run waits and prints `[pw] waiting for the browser lock` once a minute. Several test browsers separating songs at once can use up the memory of a 16 GB computer and restart it. Never start a test browser any other way, never bypass the lock, and run one real-song import at a time. `tools/run-engine-tests.mjs` takes the same lock for its web view and for Firefox. `node tools/pw.mjs --lock-status` shows who holds it.
- **The full run shares one profile** (`$S/pw-profiles/all`; a filtered run uses the filter's name), so OPFS, localStorage and settings carry over from one spec to the next. Specs for a phone or a tablet run in a second and third browser with profiles of their own (`$S/pw-profiles/all-phone`). A spec that checks a setting's value sets the value it starts from itself.
- **`SESSION_STEPS`** (comma-separated substrings) runs only the matching steps of a spec. `host.spec.mjs` step names are fixed so that `mixer restores` and `signal-chain restores` select the two steps that never start Session Musician. A spec whose steps all miss the filter fails with "0 steps ran", and the summary line names the filter, so a mistyped or forgotten `SESSION_STEPS` cannot pass a run that tested nothing.
- **The kit is a network dependency.** Every UI test loads the Web Awesome kit and its icons, so browser tests need network access, and a kit outage turns the UI suite red. `test/browser/wa.mjs` `openSession()` then fails with "Web Awesome did not load".
- **Phones and tablets**: a spec with `export const device = 'phone'` (390x844, a finger) or `'tablet'` (1024x768) runs in a browser of that size, and one with an array runs once for each, with the results `<id>@phone` and `<id>@tablet`. `export const fakes = 'ios'` (or `'android'`, `'android-small'`, `'firefox-android'`) takes away and changes what that browser lacks or does otherwise (`test/browser/fakes.js`); `__fakes` in the page interrupts the audio, hides the page and refuses the screen lock. `ios-paths.spec.mjs` is the example. None of this is a phone: only Chromium with a small window.
- **Other engines**: `tools/run-engine-tests.mjs --engine webkit|firefox [parts]` runs `test/browser/flow.js` (start, a seeded song, open, play 3 s, Next, pause) and nine of the browser pages in an off-screen macOS web view, compiled from `tools/engine-host.swift`, or in the installed Firefox (name the parts there: `separation` cannot pass and `analysis-a` sometimes hangs, §12). It serves the page with COEP `require-corp`, which Safari needs. Without Xcode's `swiftc` or without Firefox it skips and says why. A WebKit run ends by deleting what its web view left in the temporary folder. A web view on a Mac is not an iPhone.
- **A song without a model**: `seedSong(window.__session, {title, state})` of `test/browser/seed.js` writes a finished 32 s song in under a second; `state: 'stage-a'` gives one that has no stems yet.
- **Markup ids** are listed once, in `test/markup-ids.mjs`, by view. `shell.spec.mjs` and `index-contract.test.mjs` read that list; add a new id or `data-hook` there.
- **Helpers**: specs drive components through `test/browser/wa.mjs` (`openSession`, `selectTab`, `selectView`, `setValue`, `setChecked`, `choose`, `importSong`, `openSong`, and others), and send finger gestures with `test/browser/touch.mjs` (`tap`, `drag`, `swipe`, `trace`, `twoFingers`).
- **Static checks**: `node tools/check-converted.mjs <files>` checks converted files for the rules of the Session Musician section.
- **Real hardware**: the checks that need a person (real songs through WebGPU, a real instrument, a physical footswitch, Edge, Bluetooth output, Firefox and Safari on the host tabs) are listed in `docs/ARCHITECTURE.md` §13.6. The ones for an iPhone, an iPad and an Android phone are steps in `docs/PHONE-CHECKS.md`, for a person without developer tools. The steps quote labels and messages, so change them there too when you change such a text.

## Publishing

Cloudflare Pages serves the site. `tools/build-site.mjs` copies only the published files into `dist/`, byte for byte: the `SITE` list (`index.html`, `404.html`, `styles.css`, the root modules, `js/`, `shared/`, `workers/`, `worklets/`, `vendor/`, `assets/`, `robots.txt`, `sitemap.xml`) and `_headers`. It fails on a file over 25 MiB, Cloudflare's limit. `test/unit/deploy.test.mjs` fails when a root entry is in none of `SITE`, `PAGES_CONFIG` or `NOT_SITE`, so a new root file must be added to one of them.

The Pages project still publishes the repository root as it is, so every tracked file is a public URL, `AGENTS.md`, `docs/`, `test/` and `tools/` included. They hold no secret, but `test/browser/capture.html` and `test/browser/latency-offline.html` remove saved `session.*` settings, such as a visitor's latency calibration, when they run on the production origin.

Before pushing this branch to `main`, let browsers check every script again. The zone overrides the headers of Pages today and lets a browser keep a `.js` or `.css` file for four hours, so a returning visitor would run new modules together with old ones, and Session Musician would not start. In the Cloudflare dashboard, open the zone `equalization.rocks`, Caching, Configuration, and set Browser Cache TTL to "Respect Existing Headers". `curl -sI https://equalization.rocks/tabs.js` must then show `max-age=0`. Wait four hours more, until the copies from before are out of date.

Then switch the project, under Workers & Pages, the project, Settings:

1. Under the build configuration, set the build command to `node tools/build-site.mjs` and the build output directory to `dist`. Leave the root directory empty.
2. Under the variables, add `SKIP_DEPENDENCY_INSTALL` with the value `1` for both Production and Preview. The build image would otherwise run `npm clean-install` for `package-lock.json`, whose one dependency, `@web.awesome.me/webawesome-pro`, needs the private registry token that only `.dev.vars` holds. `build-site.mjs` needs no package.
3. Push a branch other than `main` and open its preview deployment. The page must load, and `/AGENTS.md` and `/test/browser/smoke.html` must answer 404. The kit's domain allowlist may reject the preview host, which only costs the icons.
4. Push `main` soon after. The `main` that is live now has no `tools/build-site.mjs`, so any rebuild of it fails once the build command is set.

Then replace these steps, and the matching sentence in `docs/ARCHITECTURE.md` §1 Deployment, with the setting in force.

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

When updating, bump both and keep them in sync. After a kit update run the browser test `kit-style`, and compare the list of imported sheets in the head of `index.html` with the kit's: a new import loads late, through the sweep, until it is in the list. Inter's version is pinned apart from the kit, in the font URLs at the top of `styles.css`. Both are currently on **3.16.0**.

The generic `base` CSS part is deprecated in favor of a part named after the component itself -- `wa-button` exposes `button`, `wa-details` exposes `details`. Existing `::part(base)` selectors keep working until the next major version, but new styles should target the component's own name. `wa-button` still emits `part="base button"`.

`label` is **not** a replacement for `base`. It is a separate, non-deprecated part on `wa-button` that wraps the default slot (`<slot part="label" class="label">`).

To check what the kit currently serves:

```sh
curl -s "https://kit.webawesome.com/c091c003930a4b78.js" | head -c 800
```
