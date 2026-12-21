> Historical note: this research describes the femto UI of the standalone Session app. Session Musician, its successor in equalization.rocks, uses Web Awesome instead (see `docs/ARCHITECTURE.md` §11); femto is no longer a dependency.
# Session UI with femto: a semantic HTML pattern guide

Scope: how the Session prototype builds its UI from plain semantic HTML styled by femto 3.0.0-beta.2, with ARIA only where HTML has no element or attribute for the job, and one small `css/app.css`.

Sources, read 2026-12-05:

- `/Users/leoherzog/Projects/femto/README.md` (all of it), every module in `/Users/leoherzog/Projects/femto/css/` (layout, content, forms, components, utilities, tokens, themes), and `dist/femto.css`. The repo HEAD is `2ede685` ("Prepare 3.0.0 Beta 2").
- The docs index https://femto.style/llms.txt and these section pages: elements, modal, progress, range, switch, group, grid, card, loading, forms, input, dropdown, tooltip, table, media, nav, accordion, themes, color-schemes, tokens.
- The npm registry: `@leoherzog/femto` `latest` and `beta` both point to `3.0.0-beta.2`. The local `dist/femto.min.css`, `dist/femto.css`, `css/themes/pumpkin.css` and `css/themes/violet.css` are byte-identical (sha256) to the files jsDelivr serves for `@3.0.0-beta.2`.
- Render checks: test pages in the scratch dir, loaded headless in Playwright with Chrome for Testing 159 (`~/Library/Caches/ms-playwright/chromium-1255`). The brand check also ran in Google Chrome Beta 160.
- The `modern-web-guidance` skill's guides on dialogs, invoker commands, sliders, toolbars, HTML and accessibility.

Confidence tags used below:

- **[src]**: read in femto's CSS or docs.
- **[render]**: verified in Chromium 159 or Chrome Beta 160.
- **[unverified]**: not checked. Treat as an assumption.

---

## 0. Decisions at a glance

1. **Vendor** `dist/femto.min.css` and `css/themes/pumpkin.css` (plus `LICENSE.md`) into `session/vendor/femto/3.0.0-beta.2/`. Link them in this order: femto, the theme, then `css/app.css`.
2. **Theme: pumpkin.** Primary buttons are orange (`#ff9500`) with black text, about 9.5:1 contrast. The color reads as audio gear, and big cue buttons are easy to see on a dark stage. The color scheme follows the system by default. Settings offers System, Dark or Light, applied with `data-theme` on `<html>` before first paint.
3. **Shell.** The app's `<header>`, `<main>` and `<footer>` must be **direct children of `<body>`** for femto's landmark padding. Each view is a `<section>` inside `<main>`, switched with `hidden`. The header `<nav>` links are hash links with `aria-current="page"`. A second `<main id="gate" hidden>` holds the browser gate. HTML allows a second `<main>` when it is `hidden`.
4. **Mixer = `<form>` + `<table>`**, one row per stem. Mute and Solo are native checkboxes, volume is `input[type=range]`, and level is `<meter>`. Controls get their names from their row and column headers through `aria-labelledby="col-id row-id"`. This is the one place where HTML cannot name a control from table headers. **[render]** The accessibility tree reads "Mute Drums", "Volume Drums" and so on.
5. **Song sections = `<nav aria-label="Song sections"><ol>` of `<button>`s.** The current section has `aria-current="true"`. An app.css rule makes it filled, because femto alone only gives it hover colors, which barely show on outline buttons **[render]**.
6. **Numbers that update often go in `<output aria-live="off">`.** `<output>` has an implicit `status` role **[render]**, so a position readout updated 30 times a second would flood screen readers. One `<output id="announcer">` in the footer is the page's polite live region, for messages with meaning ("Stems ready", "Next: Chorus 2 at bar 33").
7. **`<meter>` is not styled by femto [src].** Six lines of app.css restyle it with femto tokens through `::-webkit-meter-*` **[render]**. Meters are for audio levels, follow confidence and storage use. `<progress>` is for import stages and takes.
8. **Modals are `<dialog>` > `<article>`**, opened declaratively with `<button commandfor="settings" command="show-modal">`. A ~40-line `js/ui/modal.js` cancels the `command` event (which **is** cancelable **[render]**) and runs femto's `.modal-is-*` animation classes. It also closes on overlay clicks, because **`closedby="any"` never fires with femto**: femto's `<dialog>` is itself the full-viewport overlay **[render]**.
9. **Toggle buttons** (Vamp, Learn while listening) use `aria-pressed`. HTML has no toggle button and femto has no pressed style, so app.css adds one rule: unpressed buttons look outlined.
10. **app.css is about 85 lines in 13 numbered rules** (§5). They cover meter, pressed buttons, the current and queued section, the drop target, canvas sizing, a wider play column, big cue buttons, `<dl>` layout, range end labels, error notices, field margins inside tables, card-header margins and tabular numbers.

---

## 1. Vendoring and the page head

```
session/vendor/femto/3.0.0-beta.2/
  femto.min.css          90,950 B  sha256 1da688dc76121a3d794b27b0fcdbc45f19d0beab257dca03ca0b40caeae5d494
  themes/pumpkin.css      1,211 B  sha256 5fed28da39b0b763aed2651b5a563ff160ad05bcd364103688da1883ace8170d
  LICENSE.md                       sha256 a003613097e31d188632ef8283be85ad638fe958a03ab34a73861097b4c1c2e5
```

Copy these from `/Users/leoherzog/Projects/femto/dist/femto.min.css`, `/Users/leoherzog/Projects/femto/css/themes/pumpkin.css` and `/Users/leoherzog/Projects/femto/LICENSE.md`. This is the VENDOR.md row:

| Name | Version | Source | License |
|---|---|---|---|
| @leoherzog/femto (dist/femto.min.css, css/themes/pumpkin.css) | 3.0.0-beta.2 | https://registry.npmjs.org/@leoherzog/femto/-/femto-3.0.0-beta.2.tgz (identical to local repo `2ede685` and to `https://cdn.jsdelivr.net/npm/@leoherzog/femto@3.0.0-beta.2/`) | MIT (c) 2019-2024 Pico, (c) 2026 Leo Herzog |

Use `dist/femto.min.css`, not `css/femto.css`: the latter `@import`s 36 modules **[src]**. The file has no `@import` and its `url()`s are all `data:` URIs **[src]**, so it needs no other files and works under COEP.

```html
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>Session</title>
  <script>
    // Settings > Appearance. No saved value = follow the system (femto's default).
    const scheme = localStorage.getItem("session.colorScheme");
    if (scheme === "light" || scheme === "dark") document.documentElement.dataset.theme = scheme;
  </script>
  <link rel="stylesheet" href="vendor/femto/3.0.0-beta.2/femto.min.css">
  <link rel="stylesheet" href="vendor/femto/3.0.0-beta.2/themes/pumpkin.css">
  <link rel="stylesheet" href="css/app.css">
  <script type="module" src="js/boot.js"></script>
</head>
```

Do not set `--femto-primary` and similar tokens in app.css. A plain token value replaces the theme's light/dark pair in both schemes **[src]**.

Optional: femto steps the root font size up at every breakpoint, to 125% at ≥1280px and 131.25% at ≥1536px **[src]**. If the mixer feels oversized on a laptop, vendor `css/options/fixed-typography.css` (sha256 `d99fac32…334c6f`) as well. Do not add it until the first screenshots show a need.

---

## 2. What femto styles: a catalogue for this app

### 2.1 Styled from elements alone [src]

| Markup | What femto does | Use in Session |
|---|---|---|
| `body > header`, `body > main`, `body > footer` | Vertical padding. **Direct children of `<body>` only.** | App chrome. Do not wrap them in a `<div id="app">`. |
| `.container` / `.container-fluid` | Centered max-width per breakpoint (510/700/950/1200/1450px), or full width | `.container-fluid` for the app (dense panels). `.container` for the gate page. |
| `.grid` | One column; equal columns from 768px, read from `--femto-grid-template-columns` | Panel layout. Override the token on the element for other ratios (§5 rule 8). |
| `section` | Bottom margin | Views and sub-areas |
| `article` | A card: padding, radius, background, shadow. A **direct** `header`/`footer` child reaches the card edges, with its own background and border. Table cells in a card take the card background. | Every panel: Import, Transport, Mixer, Follow, Cues, Devices, Mapping, Latency, Results |
| `nav` | A flex row of lists. `nav ul` is flex; `nav ol` is not, but `nav li` is `inline-block`, so an `<ol>` still flows in a wrapping row **[render]**. Inside `<aside>` it stacks vertically. | Top nav; the song-section strip |
| `nav[aria-label=breadcrumb]` | Breadcrumb dividers | Not needed |
| `details` / `summary` | Accordion with a chevron. `name=""` makes them exclusive. `summary[role=button]` looks like a button. | "Advanced" settings, import log, help text |
| `details.dropdown` | A select-like `summary` with a floating `<ul>`. Items are styled when they are `li a` or `li label`. A click outside closes it. | Only for **link lists or checkbox/radio pickers**, such as choosing stems to export. Plain `<button>`s inside it keep the full button look, so don't use it as an action menu. |
| `dialog > article` | Modal: the dialog covers the viewport (overlay plus backdrop blur) and the article sits centered. `.close` or `[rel=prev]` in the article is an × button. `article > footer` buttons align to the end. | Settings and confirmations (§3.h, §6.2) |
| `button`, `[type=submit/button/reset]`, `[role=button]` | Primary button. `.secondary`, `.contrast` and `.outline` are variants. `disabled` dims it. `aria-current` gives hover colors. | All actions |
| `a` | Primary-colored link. `.secondary`/`.contrast`. `aria-current` gives hover colors. `a[role=button]` is an inline-block button. | Nav, "Get Chrome", downloads |
| `[role=group]` / `[role=search]` | Joins buttons, inputs and selects in one row with shared borders and one focus ring. `search` makes pill ends. The row never wraps, so keep labels short. | Transport buttons; per-row Play/Delete |
| `input` (text/number/search/date/color/file), `select`, `textarea` | Full-width fields, `margin-bottom: var(--femto-spacing)`, focus ring, `disabled`, `readonly`. `type=search` has pill ends and a magnifier. | Forms |
| `input[type=file]` | Muted text; the selector button is a compact **secondary** button | Song import |
| `input[type=checkbox]`, `[type=radio]` | Redrawn box or circle in the primary color; `:indeterminate` shows a minus | Mute/Solo, model choice |
| `input[type=checkbox][role=switch]` | Sliding switch. It **cannot show a tooltip**, because its `::before` is the thumb: put `data-tooltip` on its `<label>`. | Follow on/off, Count-in, Loop, Intensity following |
| `input[type=range]` | Full-width thin track with a round thumb; active colors while focused or pressed. Horizontal geometry only. | Volume, tempo, position scrubber, follow↔lead |
| `fieldset` / `legend` | No border or padding; the legend looks like a label | Groups of settings |
| `label` | Block above its field; inline beside a checkbox or radio | Everywhere |
| `small` right after a field (or after a `fieldset` or `.grid`) | Muted helper text. It takes the valid or invalid color when the field has `aria-invalid`. **It must be the field's next sibling.** | Helper and error text |
| `[aria-invalid=true|false]` | Red or green border, plus an icon in text fields. Also works on `details.dropdown > summary`. | Bad file type, out-of-range latency offset |
| `[aria-busy=true]` | Spinner before the content (centered when empty). Not on fields, `form` or `html`. **Busy buttons and links get `pointer-events: none`.** | Running import stage, "Measuring…", the "Learning…" cell |
| `progress` | Rounded bar in the primary color. With no `value` it is indeterminate, with a sliding stripe unless reduced motion is on. | Import stages, model download, take length |
| `table`, `thead`, `tfoot`, `table.striped` | Full width, padded cells with borders, bold header; `.striped` shades odd rows (skipping `hidden` rows) | Library, mixer, mapping, devices, results |
| `.overflow-auto` | `overflow: auto` | Wrapper for wide tables |
| `figure` / `figcaption` | No margin; muted caption | Waveform and section canvas; error plot |
| `canvas`, `audio`, `video`, `svg`, `img` | Middle-aligned inline blocks. `<audio>` without `controls` is hidden. An `<svg>` without a fill takes the text color. | Canvases (sized in app.css) |
| `kbd`, `code`, `samp`, `pre` | Monospace in code colors; `kbd` is inverted and bolder | `<kbd>` for key bindings, `<samp>` for raw MIDI/HID messages |
| `mark`, `ins`, `del`, `abbr[title]`, `small`, `hgroup`, `blockquote`, `hr`, `h1`–`h6`, `ul`, `ol` | Typography | `<mark>` flags "your part" in the mixer |
| `[data-tooltip]` (+ `data-placement`) | CSS tooltip on hover and focus. **Screen readers do not read it**, so the element needs its own name. | Non-essential hints only |
| `[hidden]` | `display: none !important` | View switching, the gate |
| `[aria-controls]` | Pointer cursor | — |
| `dir="rtl"` | Mirrors icons, groups, modal footer | — |

### 2.2 Not styled by femto (browser defaults, or app.css needed) [src]

`<meter>`, `<output>`, `<search>` (femto only styles the `[role=search]` attribute), `<menu>`, `<caption>`, `<dl>`/`<dt>`/`<dd>`, `<aside>` itself (only a `nav` inside it changes), `<time>`, `<data>`, `<datalist>`, `[popover]`, and `::backdrop`, which femto sets to `background: none` because the `<dialog>` itself is the overlay.

Other gaps:

- No pressed style for `button[aria-pressed]`.
- No visually-hidden utility class.
- No alert, toast, badge or tabs component.
- No vertical range.
- `<datalist>` tick marks on a range are probably lost, because femto sets `appearance: none` on the range **[unverified]**.

### 2.3 femto gotchas that matter here

- **Landmark padding only reaches `body > header/main/footer`** **[src]**. Keep them as direct children of `body`.
- **Field bottom margin.** `input` (except checkbox and radio), `select` and `textarea` get `margin-bottom: var(--femto-spacing)` **[src]**. Remove it inside table cells (app.css rule 2).
- **Helper `<small>` must directly follow the field** **[src]**. `<label>Song <input></label><small>` does **not** match. Use `<label for>` + `<input>` + `<small id>` as siblings, with `aria-describedby` pointing to the small.
- **`aria-busy="true"` on a button makes it ignore the pointer** **[src]**, so a busy "Cancel" can't be clicked. Put `aria-busy` on the element that shows progress (a label, a table cell), not on the button that cancels it.
- **Modal internals.**
  - The `<dialog>` element *is* the overlay: it spans the full viewport (bbox 1280×1100 at a 1280×1100 viewport **[render]**). A click outside the card therefore lands on the dialog, not on `::backdrop`, so `closedby="any"` does nothing **[render]**.
  - Esc fires `cancel` as usual.
  - `.modal-is-open` on `<html>` sets `overflow: hidden` and `pointer-events: none` on the root. Your script owns that class **[src]**.
  - The classes are global, so **do not nest modals**.
- **`article > header` / `article > footer` must be direct children** **[src]**. In a dialog, keep the `<form>` in the body of the card and put the footer buttons outside it, joined with `form="settings-form"`. **[render]**: the Save button outside the form closed the dialog with `returnValue === "save"`.
- **A card header holding an `<h2>`** keeps the heading's bottom margin. femto only removes it inside dialogs, so app.css rule 13 removes it for cards.
- **`aria-current` on a button gives only hover colors** **[src][render]**. That is weak on `.outline.secondary`, so app.css rule 5 restyles the current section.
- **Reading tokens from JS.** `getPropertyValue("--femto-primary")` returns `light-dark(#9c5900, #e48500)` text, which a canvas can't use **[render]**. Resolve the token through a computed `color` instead (§6.4).
- **A runtime `data-theme` switch animates form controls** for 0.2s, through femto transitions. Screenshots taken right after the switch show mid-transition colors **[render]**. Wait about 300ms in visual tests.
- **Tooltips are invisible to screen readers** **[src]**. Never put essential information only in `data-tooltip`.

---

## 3. App shell and screens

### Page skeleton

```html
<body>
  <noscript>
    <main class="container"><article><h1>Session needs JavaScript</h1><p>Turn on JavaScript and reload.</p></article></main>
  </noscript>

  <!-- (a) Browser gate: shown instead of the app on unsupported browsers -->
  <main id="gate" class="container" hidden>…</main>

  <header class="container-fluid" hidden>
    <nav aria-label="Main">
      <ul><li><strong>Session</strong></li></ul>
      <ul>
        <li><a href="#library">Songs</a></li>
        <li><a href="#play">Play</a></li>
        <li><a href="#footswitch">Footswitch</a></li>
        <li><a href="#bench">Test bench</a></li>
        <li><button type="button" class="secondary outline" commandfor="settings" command="show-modal">Settings</button></li>
      </ul>
    </nav>
  </header>

  <main id="app" class="container-fluid" hidden>
    <section id="library" aria-labelledby="library-title">…</section>          <!-- (b) -->
    <section id="play" aria-labelledby="play-title" hidden>…</section>        <!-- (c)(d)(e) + cues -->
    <section id="footswitch" aria-labelledby="footswitch-title" hidden>…</section> <!-- (f) -->
    <section id="bench" aria-labelledby="bench-title" hidden>…</section>      <!-- (g) -->
  </main>

  <footer class="container-fluid" hidden>
    <!-- The page's one polite live region. <output> maps to role=status, so it needs no ARIA. -->
    <p><output id="announcer"></output></p>
  </footer>

  <dialog id="settings" aria-labelledby="settings-title">…</dialog>          <!-- (h) -->
</body>
```

- Each view starts with `<h1 id="…-title" tabindex="-1">`. Only one view is visible at a time.
- On `hashchange`, set `hidden` on the other views and `aria-current="page"` on the matching nav link (remove it from the rest), then move focus to the view's `<h1>`. Default to `#library`, or `#play` once a song is loaded.
- Cue input (pedals and keys) is global: it works whichever view is showing.
- Add a native `<dialog>` for errors that block the app. Non-blocking errors use `<article role="alert">` (app.css rule 12).

### (a) Browser gate (Chrome and Edge only)

```html
<main id="gate" class="container" hidden>
  <article aria-labelledby="gate-title">
    <header><h1 id="gate-title">Session runs in Google Chrome or Microsoft Edge</h1></header>
    <p id="gate-reason">This prototype uses WebGPU, Web MIDI, WebUSB, Web Bluetooth and WebHID together,
      which only Chrome and Edge ship. Open this page in one of them to continue.</p>
    <details>
      <summary>What this browser is missing</summary>
      <ul id="gate-missing"></ul>
    </details>
    <footer>
      <a href="https://www.google.com/chrome/" role="button">Get Chrome</a>
      <a href="https://www.microsoft.com/edge" role="button" class="secondary">Get Edge</a>
    </footer>
  </article>
</main>
```

`js/boot.js` is the only static module script. It checks first and imports the app only if the check passes, so nothing else loads on a rejected browser:

```js
// js/boot.js
const brands = navigator.userAgentData?.brands?.map((b) => b.brand) ?? []; // Chromium-only API
const isChromeOrEdge = brands.includes("Google Chrome") || brands.includes("Microsoft Edge");
// Playwright's Chrome for Testing reports only "Chromium" (verified, 159). Let automation through on localhost only.
const isTestHarness = brands.includes("Chromium") && navigator.webdriver === true
  && ["localhost", "127.0.0.1"].includes(location.hostname);

const features = [
  ["Cross-origin isolation (server COOP/COEP headers)", globalThis.crossOriginIsolated === true],
  ["WebGPU (fast stem separation)", "gpu" in navigator],
  ["Web MIDI", "requestMIDIAccess" in navigator],
  ["Web Bluetooth", "bluetooth" in navigator],
  ["WebHID", "hid" in navigator],
  ["WebUSB", "usb" in navigator],
  ["Origin private file system (stem cache)", typeof navigator.storage?.getDirectory === "function"],
];
const missing = features.filter(([, ok]) => !ok).map(([name]) => name);

function showGate(reason) {
  if (reason) document.getElementById("gate-reason").textContent = reason;
  document.getElementById("gate-missing").replaceChildren(
    ...missing.map((name) => Object.assign(document.createElement("li"), { textContent: name })));
  document.getElementById("gate").hidden = false;
}

if (!isChromeOrEdge && !isTestHarness) {
  showGate();
} else if (!globalThis.crossOriginIsolated) {
  showGate("The page was served without cross-origin isolation. Start it with the project's dev server (serve.py).");
} else {
  for (const el of document.querySelectorAll("body > header, #app, body > footer")) el.hidden = false;
  await import("./app.js"); // the missing WebGPU/MIDI/HID/USB/Bluetooth features degrade inside the app
}
```

Facts behind the brand check **[render]**:

- Chrome Beta 160 reports the brands `Chromium` and `Google Chrome`.
- Chrome for Testing 159, the browser Playwright launches, reports only `Chromium`, with `navigator.webdriver === true`. A test harness that uses `channel: "chrome-beta"` passes the check without the localhost exception.

Edge's brand string "Microsoft Edge" is **[unverified]**: no Edge was installed to test it. Brave, Opera and Vivaldi fail the brand check, as the request asks.

### (b) Song library and file import

```html
<section id="library" aria-labelledby="library-title">
  <h1 id="library-title" tabindex="-1">Songs</h1>

  <article id="import" aria-labelledby="import-title">   <!-- also the drop target -->
    <header><h2 id="import-title">Add a song</h2></header>
    <form id="import-form">
      <label for="song-file">Audio file</label>
      <input type="file" id="song-file" name="song"
             accept="audio/*,.mp3,.m4a,.aac,.wav,.flac,.ogg,.opus" aria-describedby="song-file-help">
      <small id="song-file-help">Or drop a file on this card. The song is separated on this computer and never uploaded.</small>
    </form>
  </article>

  <!-- One card per running import; template-cloned. -->
  <article id="import-job" aria-labelledby="job-title" hidden>
    <header><h2 id="job-title">Importing <cite>Song title.mp3</cite></h2></header>
    <ol>
      <li><label for="stage-decode">Decode audio</label>
          <progress id="stage-decode" max="1" value="1">Done</progress></li>
      <li><label for="stage-model">Download separation model <small>(first time only · 64 of 168 MB)</small></label>
          <progress id="stage-model" max="168" value="64">64 of 168 MB</progress></li>
      <li><label for="stage-separate" aria-busy="true">Separate stems</label>
          <progress id="stage-separate" max="1" value="0.42">42%</progress></li>
      <li><label for="stage-analyze">Find beats, bars and sections</label>
          <progress id="stage-analyze" max="1" value="0">Waiting</progress></li>
      <li><label for="stage-cache">Save to this computer</label>
          <progress id="stage-cache" max="1" value="0">Waiting</progress></li>
    </ol>
    <footer><button type="button" class="secondary" data-action="cancel-import">Cancel</button></footer>
  </article>

  <search>
    <label for="library-filter">Find a song</label>
    <input type="search" id="library-filter" name="q" placeholder="Title or file name">
  </search>

  <div class="overflow-auto">
    <table class="striped" aria-labelledby="library-title">
      <thead>
        <tr><th scope="col">Song</th><th scope="col">Length</th><th scope="col">Tempo</th>
            <th scope="col">Stems</th><th scope="col">On this computer</th><th scope="col">Actions</th></tr>
      </thead>
      <tbody>
        <tr>
          <th scope="row" id="song-7">Song title <small>song.mp3</small></th>
          <td><time datetime="PT3M42S">3:42</time></td>
          <td><data value="118.5">118.5 BPM</data></td>
          <td>6 · HTDemucs</td>
          <td><data value="412000000">412 MB</data></td>
          <td>
            <div role="group">
              <button type="button" data-action="open" data-song="7" aria-describedby="song-7">Play</button>
              <button type="button" class="secondary outline" data-action="delete" data-song="7" aria-describedby="song-7">Delete</button>
            </div>
          </td>
        </tr>
      </tbody>
    </table>
  </div>

  <p>
    <label for="storage-use">Stem cache</label>
    <meter id="storage-use" min="0" max="64000000000" high="51200000000" value="1200000000">1.2 GB of 64 GB</meter>
    <small>1.2 GB used of about 64 GB this site may use.</small>
  </p>
</section>
```

Notes:

- **Stages are an `<ol>`** because they run in order. Each `<progress>` is named by a `<label for>`: `progress` and `meter` are labelable elements **[render]**.
  - Use `value="0"` for a stage that is waiting.
  - Leave out `value` only while a step reports no progress (for example "Preparing model…" during shader compilation). That gives femto's indeterminate stripe.
- **`aria-busy="true"` goes on the running stage's `<label>`.** The spinner then sits inline before its text, and the Cancel button stays clickable.
- **Announce stage changes, not percentages,** through `#announcer`: "Separation finished, analyzing." The guidance is to avoid live regions for interstitial "loading" noise and use `<progress>` instead.
- **Drop handling.** Also block the browser's default drop on `window`: a file dropped outside the card would otherwise *navigate the tab to the file* and end the session.

  ```js
  const card = document.getElementById("import");
  addEventListener("dragover", (e) => e.preventDefault());
  addEventListener("drop", (e) => e.preventDefault());
  card.addEventListener("dragover", (e) => { if (e.dataTransfer?.types.includes("Files")) card.dataset.dropping = ""; });
  card.addEventListener("dragleave", (e) => { if (!card.contains(e.relatedTarget)) delete card.dataset.dropping; });
  card.addEventListener("drop", (e) => { delete card.dataset.dropping; const f = e.dataTransfer.files[0]; if (f) importSong(f); });
  document.getElementById("song-file").addEventListener("change", (e) => { const f = e.target.files[0]; if (f) importSong(f); });
  ```

  To reopen an original later, Chromium's `DataTransferItem.getAsFileSystemHandle()` and `showOpenFilePicker()` return handles that IndexedDB can store **[unverified here]**. They are optional, because stems are cached in OPFS.
- **Unsupported file.** Set `aria-invalid="true"` on the file input and change the helper `<small>` text. femto colors that small red only because it directly follows the input.
- **Per-row actions** sit in a `role="group"`. Each button's name comes from its text, and the song title is added as a description (`aria-describedby`), so "Delete" is announced with the song it applies to. Deleting needs a confirmation modal (§6.2).

### (c) Mixer

```html
<article id="mixer-card" aria-labelledby="mixer-title">
  <header><h2 id="mixer-title">Mixer</h2></header>
  <form id="mixer">
    <table>
      <thead>
        <tr>
          <th scope="col">Stem</th>
          <th scope="col" id="mute-h">Mute</th>
          <th scope="col" id="solo-h">Solo</th>
          <th scope="col" id="vol-h">Volume</th>
          <th scope="col" id="lvl-h">Level</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <th scope="row" id="stem-drums">Drums</th>
          <td><input type="checkbox" name="mute" value="drums" aria-labelledby="mute-h stem-drums"></td>
          <td><input type="checkbox" name="solo" value="drums" aria-labelledby="solo-h stem-drums"></td>
          <td>
            <input type="range" id="vol-drums" name="vol-drums" min="-60" max="6" step="0.5" value="0"
                   aria-labelledby="vol-h stem-drums" aria-valuetext="0 dB">
            <output for="vol-drums" aria-live="off">0.0 dB</output>
          </td>
          <td><meter min="-60" max="0" low="-18" high="-6" optimum="-30" value="-60"
                     aria-labelledby="lvl-h stem-drums">−60 dBFS</meter></td>
        </tr>
        <tr>
          <th scope="row" id="stem-guitar">Guitar <mark>your part</mark></th>
          <td><input type="checkbox" name="mute" value="guitar" checked aria-labelledby="mute-h stem-guitar"></td>
          <!-- …solo, volume, level as above… -->
        </tr>
      </tbody>
    </table>
  </form>
  <footer>
    <!-- Phase 3 -->
    <label><input type="checkbox" role="switch" name="intensityFollow"> Follow my intensity</label>
    <label for="band-intensity">Band intensity</label>
    <meter id="band-intensity" min="0" max="1" value="0.6">60%</meter>
  </footer>
</article>
```

- **Why a table and not a fieldset per stem.** Stems × parameters is a real two-way table. Rows and columns line up without any custom grid CSS. Screen readers announce the row and column header as the user moves. The rendered accessibility tree gave "checkbox Mute Drums", "slider Volume Drums" and "meter Level Drums" **[render]**.
  - A fieldset per stem would need its `<legend>` placed in a grid column, which the legend's special rendering makes awkward.
  - Row-and-column `aria-labelledby` is the standard fix for naming controls inside a table. HTML's `<label>` can't do it without repeating visible text in every row.
- **Mute and Solo are native checkboxes**, not `aria-pressed` buttons. They hold form state, so `new FormData(mixer)` captures the mix, and they need no ARIA state. One delegated `mixer.addEventListener("input", …)` handles every control.
  - The removed instrument (guitar) starts muted and is flagged with `<mark>`.
  - Range bottom margins are removed by app.css rule 2 **[render]**.
- **Meter regions for playback level.** Put `optimum` in the low region, so quiet values count as best. Chromium then draws green below `low` (−18), the primary color between `low` and `high`, and red above `high` (−6), like a VU meter, through app.css rule 3 **[render]**. Update `meter.value` in `requestAnimationFrame`. A meter is not a live region, so the updates are silent.
- **Volume as text.** `aria-valuetext` gives screen readers dB. The `<output>` beside the slider shows the same value, with `aria-live="off"`.

### (d) Transport, position, sections, loop, tempo, count-in

```html
<article id="transport" aria-labelledby="transport-title">
  <header><h2 id="transport-title">Transport</h2></header>

  <figure>
    <label for="position">Position</label>
    <canvas id="timeline" aria-hidden="true"></canvas>            <!-- waveform + section blocks + playhead -->
    <input type="range" id="position" name="position" min="0" max="222.4" step="0.01" value="62.5"
           aria-valuetext="Bar 12 of 96, 1 minute 2 seconds">
    <figcaption>
      <output for="position" aria-live="off">Bar 12.3 · <time datetime="PT1M2.5S">1:02.5</time>
        of <time datetime="PT3M42S">3:42</time></output>
    </figcaption>
  </figure>

  <div role="group" aria-label="Transport">
    <button type="button" id="play-pause" aria-keyshortcuts="Space">Play</button>   <!-- text toggles Play/Pause -->
    <button type="button" class="secondary" id="stop">Stop</button>
    <button type="button" class="secondary" id="to-start" aria-keyshortcuts="Home">To start</button>
  </div>

  <nav id="song-sections" aria-label="Song sections">
    <ol>
      <li><button type="button" class="outline secondary" data-section="0">Intro</button></li>
      <li><button type="button" class="outline secondary" data-section="1" aria-current="true">Verse 1</button></li>
      <li><button type="button" class="outline secondary" data-section="2" data-queued>Chorus 1</button></li>
      <!-- … -->
    </ol>
  </nav>

  <form id="transport-settings">
    <div class="grid">
      <div>
        <label for="tempo">Tempo</label>
        <input type="range" id="tempo" name="tempo" min="50" max="150" step="1" value="100"
               aria-valuetext="100 percent, 120 BPM">
        <output for="tempo" aria-live="off">100% · 120 BPM</output>
      </div>
      <fieldset>
        <legend>Count-in</legend>
        <label><input type="checkbox" role="switch" name="countIn" checked> Count in before playing</label>
        <label for="count-in-bars">Length</label>
        <select id="count-in-bars" name="countInBars">
          <option value="1">1 bar</option><option value="2" selected>2 bars</option>
        </select>
      </fieldset>
    </div>
    <fieldset>
      <legend>Loop</legend>
      <label><input type="checkbox" role="switch" name="loop"> Loop these sections</label>
      <div class="grid">
        <label>From <select name="loopFrom"><option value="1">Verse 1</option>…</select></label>
        <label>To <select name="loopTo"><option value="2">Chorus 1</option>…</select></label>
      </div>
    </fieldset>
  </form>
  <p><small>Keys: <kbd>Space</kbd> play or pause, <kbd>Home</kbd> to start, <kbd>L</kbd> loop the current section.</small></p>
</article>
```

- **Position.** The canvas is decorative (`aria-hidden`). Everything it shows is also in the `<input type=range>` scrubber and the readout. Clicking the canvas to seek is a pointer shortcut only.
  - Label the scrubber with a visible `<label>`, not `aria-label`.
  - Keep `aria-valuetext` human-readable, and update it at most every bar while playing.
- **The sections strip is a `<nav>`** (jump points within the song, like a table of contents) holding an ordered list of **buttons**, because the controls act on the page, not on URLs.
  - femto lays the `<ol>` out as a wrapping row **[render]**.
  - Current section: `aria-current="true"`.
  - Section queued by a cue: `data-queued`, plus a polite announcement such as "Next: Chorus 2 at bar 33".
  - App.css rule 5 draws current as filled and queued as dashed **[render]**.
  - A bar-range hint may go in `data-tooltip` (non-essential).
- **Play/Pause is one button whose text changes**, so it has no `aria-pressed`. A toggle with a changing label must not also carry a pressed state.
- **Loop range** uses two labeled selects, not per-section toggle buttons: fully native, and it fits the bar-graph model.
- **The transport `role="group"`** gets femto's joined-button row. HTML's `<fieldset>` has the same role, but femto's styling hooks on the attribute, and a `<legend>` breaks the flex row.

### (e) Follow-mode panel (Phase 2)

```html
<article id="follow" aria-labelledby="follow-title">
  <header><h2 id="follow-title">Follow me</h2></header>
  <form id="follow-form">
    <label><input type="checkbox" role="switch" name="follow"> Follow my tempo and position</label>

    <button type="button" class="secondary" id="allow-input">Allow audio input</button>  <!-- hidden after permission -->
    <div class="grid">
      <label>Input device
        <select name="inputDevice"><option value="">Allow audio input first</option></select>
      </label>
      <label>Input channel
        <select name="inputChannel">
          <option value="0">1 (left)</option><option value="1">2 (right)</option><option value="sum">1 + 2</option>
        </select>
      </label>
    </div>

    <label for="input-level">Input level</label>
    <meter id="input-level" min="-60" max="0" low="-40" high="-6" optimum="-18" value="-60">−60 dBFS</meter>

    <label for="follow-lead">Who keeps time</label>
    <input type="range" id="follow-lead" name="followLead" min="0" max="100" value="70"
           aria-valuetext="Band mostly follows you">
    <p class="range-ends"><small>Band keeps time</small><small>Band follows you</small></p>
  </form>

  <dl>
    <dt>State</dt>       <dd><output id="follow-state">Listening</output></dd>   <!-- polite: changes rarely -->
    <dt>Your tempo</dt>  <dd><output aria-live="off">121.3 BPM</output></dd>
    <dt>Your position</dt><dd><output aria-live="off">Bar 12.3</output></dd>
    <dt>Confidence</dt>  <dd><meter min="0" max="1" low="0.4" high="0.7" optimum="1" value="0.82">82%</meter></dd>
  </dl>
  <footer><small>Hear your guitar through your amp or your interface's direct monitoring.
    Session never plays your input back.</small></footer>
</article>
```

- Chrome captures at most two input channels, per the background report. That is why the channel select offers only 1, 2 or 1 + 2.
- Device labels are empty until permission is granted, so show "Allow audio input" first. Refill the device list on `navigator.mediaDevices` `devicechange`.
- **Input meter: put `optimum` in the middle region**, so both too quiet and too hot show the warning color.
- **Follow↔lead.** A range with visible end labels (app.css rule 11). Datalist ticks won't render under femto's range styling **[unverified]**.
- **State changes** ("Locked on", "Lost you: holding tempo") go through the `<output>`'s implicit polite live region. Continuous numbers use `aria-live="off"`.
- A loss of lock can additionally show `<article role="alert">` (app.css rule 12) **[render]**. Reserve it for states that need action.

### (f) Footswitch panel

```html
<section id="footswitch" aria-labelledby="footswitch-title" hidden>
  <h1 id="footswitch-title" tabindex="-1">Footswitch</h1>

  <article aria-labelledby="connect-title">
    <header><h2 id="connect-title">Connect a pedal</h2></header>
    <p>Pedals that type keys (most page turners) work without connecting. Press one to test it below.</p>
    <div class="grid">
      <button type="button" data-connect="midi">MIDI (USB or paired Bluetooth)</button>
      <button type="button" data-connect="ble-midi" class="secondary">Bluetooth MIDI (direct)</button>
      <button type="button" data-connect="hid" class="secondary">HID device</button>
      <button type="button" data-connect="usb" class="secondary" disabled aria-describedby="usb-why">USB device</button>
    </div>
    <small id="usb-why">WebUSB is not available in this browser.</small>
  </article>

  <article aria-labelledby="devices-title">
    <header><h2 id="devices-title">Devices</h2></header>
    <table>
      <thead><tr><th scope="col">Device</th><th scope="col">Connection</th><th scope="col">Status</th>
                 <th scope="col">Last input</th><th scope="col">Actions</th></tr></thead>
      <tbody>
        <tr>
          <th scope="row" id="dev-fs1">FS-1-WL</th><td>Bluetooth MIDI</td><td>Connected</td>
          <td><samp>CC 80 = 127 · ch 1</samp></td>
          <td><button type="button" class="secondary outline" data-disconnect="fs1" aria-describedby="dev-fs1">Disconnect</button></td>
        </tr>
        <tr><th scope="row">Computer keyboard</th><td>Keys</td><td>Always on</td><td><kbd>PageDown</kbd></td><td></td></tr>
      </tbody>
    </table>
  </article>

  <article aria-labelledby="mapping-title">
    <header><h2 id="mapping-title">Pedal mapping</h2></header>
    <form id="mapping">
      <table class="striped">
        <thead><tr><th scope="col">Cue</th><th scope="col">Bound to</th><th scope="col" id="action-h">Pedal action</th><th scope="col">Change</th></tr></thead>
        <tbody>
          <tr>
            <th scope="row" id="cue-next">Next</th>
            <td id="bind-next"><samp>CC 80 ≥ 64 · ch 1 · FS-1-WL</samp></td>
            <td><select name="action-next" aria-labelledby="action-h cue-next">
                  <option value="press">Press</option><option value="release">Release</option></select></td>
            <td><div role="group">
                  <button type="button" data-learn="next" aria-describedby="cue-next">Learn</button>
                  <button type="button" class="secondary outline" data-clear="next" aria-describedby="cue-next">Clear</button>
                </div></td>
          </tr>
          <tr>
            <th scope="row" id="cue-vamp">Vamp</th>
            <td id="bind-vamp" aria-busy="true">Press a pedal or key… <kbd>Esc</kbd> cancels</td>  <!-- learning -->
            <td><select name="action-vamp" aria-labelledby="action-h cue-vamp">
                  <option value="hold">Hold to loop</option><option value="toggle">Press on, press off</option></select></td>
            <td><div role="group">
                  <button type="button" data-learn="vamp" aria-describedby="cue-vamp">Stop learning</button>
                  <button type="button" class="secondary outline" data-clear="vamp" aria-describedby="cue-vamp">Clear</button>
                </div></td>
          </tr>
          <!-- Again, Out, Play/Pause, Tap tempo … -->
        </tbody>
      </table>
    </form>
  </article>
</section>
```

The on-screen cue buttons live on the **Play** view, beside the transport:

```html
<article id="cues" aria-labelledby="cues-title">
  <header><h2 id="cues-title">Cues</h2></header>
  <div class="grid">
    <button type="button" data-cue="again" class="secondary" aria-keyshortcuts="PageUp">Again</button>
    <button type="button" data-cue="next" aria-keyshortcuts="PageDown">Next</button>
    <button type="button" data-cue="vamp" aria-pressed="false" aria-keyshortcuts="V">Vamp</button>
    <button type="button" data-cue="out" class="contrast" aria-keyshortcuts="End">Out</button>
  </div>
  <p><output id="cue-status">Next: Chorus 2 at bar 33</output></p>
</article>
```

- **The four Connect buttons** each call a different API, and each needs its own user gesture: `requestMIDIAccess()`, `navigator.bluetooth.requestDevice()`, `navigator.hid.requestDevice()`, `navigator.usb.requestDevice()`.
  - While a request is pending, put `aria-busy` on the button. Nothing needs cancelling, so blocking the pointer is fine.
  - Disable a button whose API is missing, and say why in a `<small>` linked with `aria-describedby`.
- **Raw device messages use `<samp>`** (sample output from a program). Key bindings use `<kbd>`.
- **Learn flow.**
  - The Learn button's text changes to "Stop learning", so it gets no `aria-pressed`.
  - The binding cell gets `aria-busy="true"`, which shows femto's spinner while the button stays clickable.
  - The next MIDI, HID or BLE message or key press binds. Esc cancels.
  - Announce the result: "Next is now CC 80 on FS-1-WL."
  - Learned keys must still work while a slider has focus. Handle cue keys in a capturing `keydown` listener on `window`, and skip text fields and open dialogs.
- **Default keys follow page-turner pedals**, which mostly send PageUp and PageDown (or arrows). Arrows also move focused sliders, which is why the defaults are PageUp/PageDown/End.
- **The Vamp button is the one toggle button** (`aria-pressed`, app.css rule 4 **[render]**). For the on-screen button, press means "start vamping" and press again means "release". A pedal can be set to hold-to-vamp.
- **Bar-quantized cues show their pending state.** The target section gets `data-queued`, and the `#cue-status` `<output>` says when the jump lands.
- **Big targets** come from app.css rule 9: about 4.5rem tall, 2×2 on phones and 4 across from 768px **[render]**.

### (g) Test bench

```html
<section id="bench" aria-labelledby="bench-title" hidden>
  <h1 id="bench-title" tabindex="-1">Test bench</h1>
  <div class="grid">
    <article aria-labelledby="latency-title">
      <header><h2 id="latency-title">Latency calibration</h2></header>
      <ol>
        <li>Connect an output of your interface to an input with a cable, or hold the mic to a speaker.</li>
        <li>Choose that input under <a href="#play">Follow me</a>.</li>
        <li>Press Measure. You will hear eight clicks.</li>
      </ol>
      <button type="button" id="measure-latency">Measure round trip</button>   <!-- aria-busy while measuring -->
      <dl>
        <dt>Round trip</dt><dd><output id="rtt">—</output></dd>
        <dt>Browser reports</dt><dd><output id="rtt-reported">—</output></dd>
        <dt>Spread</dt><dd><output id="rtt-spread">—</output></dd>
      </dl>
      <label for="latency-offset">Latency compensation (ms)</label>
      <input type="number" id="latency-offset" name="latencyOffset" min="0" max="500" step="0.1" value="0"
             aria-describedby="latency-offset-help">
      <small id="latency-offset-help">Filled in by Measure. Raise it if the band sounds early.</small>
    </article>

    <article aria-labelledby="take-title">
      <header><h2 id="take-title">Record a take</h2></header>
      <form id="take-form">
        <label>Song <select name="song">…</select></label>
        <label><input type="checkbox" role="switch" name="follow" checked> Follow while recording</label>
        <label><input type="checkbox" role="switch" name="keepAudio"> Keep the recording for re-analysis</label>
        <button type="submit">Record take</button>      <!-- becomes "Stop" while recording -->
      </form>
      <label for="take-progress">Take</label>
      <progress id="take-progress" max="222" value="0"></progress>
      <p><output for="take-progress" aria-live="off">0:00 of 3:42</output></p>
    </article>
  </div>

  <article aria-labelledby="results-title">
    <header><h2 id="results-title">Results</h2></header>
    <figure>
      <canvas id="error-plot" aria-hidden="true"></canvas>
      <figcaption>Alignment error over time for take 3. The table has the numbers.</figcaption>
    </figure>
    <div class="overflow-auto">
      <table class="striped">
        <thead><tr><th scope="col">Take</th><th scope="col">Song</th><th scope="col">Recorded</th>
          <th scope="col">Median error</th><th scope="col">95th percentile</th><th scope="col">Worst</th>
          <th scope="col">Lock lost</th><th scope="col">Tempo error</th><th scope="col">Export</th></tr></thead>
        <tbody>
          <tr><th scope="row">3</th><td>Song title</td>
            <td><time datetime="2026-12-05T21:40">Today, 9:40 PM</time></td>
            <td><data value="38">38 ms</data></td><td><data value="112">112 ms</data></td>
            <td><data value="410">410 ms</data></td><td>1×</td><td><data value="0.8">0.8 BPM</data></td>
            <td><a href="blob:…" download="take-3.json">JSON</a></td></tr>
        </tbody>
      </table>
    </div>
  </article>
</section>
```

- `<data value>` keeps machine-readable numbers next to formatted text, ready for sorting or export.
- The plot canvas is decorative, because the table carries the same data.

### (h) Settings dialog

```html
<dialog id="settings" aria-labelledby="settings-title">
  <article>
    <header>
      <button type="button" rel="prev" aria-label="Close" commandfor="settings" command="close"></button>
      <h2 id="settings-title">Settings</h2>
    </header>

    <form id="settings-form" method="dialog">
      <fieldset>
        <legend>Stem separation</legend>
        <label><input type="radio" name="model" value="auto" checked> Automatic</label>
        <label><input type="radio" name="model" value="htdemucs6"> HTDemucs, 6 stems (WebGPU)</label>
        <label><input type="radio" name="model" value="scnet4"> SCNet, 4 stems (CPU)</label>
      </fieldset>
      <small>A 4-stem model has no separate guitar stem.</small>

      <label for="instrument">Your instrument</label>
      <select id="instrument" name="instrument">
        <option value="guitar" selected>Guitar</option>
        <option value="bass" disabled>Bass (later)</option>
      </select>

      <fieldset>
        <legend>Audio</legend>
        <label>Output device <select name="sinkId"><option value="">System default</option></select></label>
        <label>Click volume <input type="range" name="clickVolume" min="0" max="1" step="0.05" value="0.6"></label>
      </fieldset>

      <fieldset>
        <legend>Appearance</legend>
        <label><input type="radio" name="colorScheme" value="" checked> Match the system</label>
        <label><input type="radio" name="colorScheme" value="dark"> Dark (best on stage)</label>
        <label><input type="radio" name="colorScheme" value="light"> Light</label>
      </fieldset>

      <details>
        <summary>Storage</summary>
        <label for="settings-storage">Stem cache</label>
        <meter id="settings-storage" min="0" max="1" high="0.8" value="0.02">2%</meter>
        <p>Removing cached stems means the next import of a song separates it again.</p>
        <button type="button" class="secondary outline" data-action="clear-cache">Clear the stem cache…</button>
      </details>

      <label><input type="checkbox" role="switch" name="debugOverlay"> Show timing overlay</label>
    </form>

    <footer>
      <button form="settings-form" value="cancel" formnovalidate class="secondary">Cancel</button>
      <button form="settings-form" value="save">Save</button>
    </footer>
  </article>
</dialog>
```

- **The footer stays a direct child of `<article>`** for femto's card footer. Its buttons join the form through `form=`. The dialog closes with `returnValue` set to the clicked button's `value` **[render]**.
- **No `closedby` attribute.** It has no effect on femto's overlay (§2.3), and `modal.js` handles overlay clicks.
- **"Clear the stem cache…"** first closes Settings, then opens a separate confirmation dialog. femto's modal classes are global, so don't stack modals.
- **First focus.** `showModal()` focuses the first focusable element, which here is the × button **[render]**. Put `autofocus` on the first field if that suits better.

---

## 4. Theme: pumpkin

**Why pumpkin.**

- Session is a music tool used in dim rooms. A warm orange primary reads as audio hardware (amp lamps, VU needles), and it is the most glanceable color femto ships for the big cue and Play buttons.
- Pumpkin is one of femto's "light" theme colors, so primary buttons use **black** text, chevrons and spinners **[src]**.
- Contrast, computed from the theme's hex values with the WCAG formula:
  - black on `#ff9500` ≈ 9.5:1;
  - black on the light hover `#e48500` ≈ 7.7:1;
  - the dark-scheme link `#e48500` on femto's dark background ≈ 6.6:1;
  - the light-scheme link `#9c5900` on white ≈ 5.5:1.
- The meter colors in app.css (green, primary orange, red) read as a VU scale.

**How to apply.**

1. Vendor `css/themes/pumpkin.css`.
2. Link it right after `femto.min.css` and before `css/app.css` (§1). The theme file is one `:root, :host` rule that sets the six light/dark token pairs plus `--femto-primary-background`, `--femto-primary-inverse` and `--femto-switch-thumb-box-shadow` **[src]**.
3. The color scheme follows the system by default. Settings > Appearance stores `"" | "dark" | "light"` and sets or removes `data-theme` on `<html>`. The inline head script applies it before first paint.

**Alternatives.** `amber` (more yellow; also a light theme with black button text) or `violet`/`indigo`, which look cooler and have white button text. Switching later means changing one `<link>`.

---

## 5. `css/app.css` (complete draft)

All rules except 6, 8, 12 and 13 were rendered in Chromium 159 against femto 3.0.0-beta.2 + pumpkin, in both schemes **[render]**.

```css
/*
 * Session: the only custom CSS. Loaded after femto.min.css and themes/pumpkin.css.
 * Every rule reads femto tokens: no new colors, and sizes derive from --femto-spacing.
 */

/* 1. Readouts that change while you watch should not jitter. */
output, time, data, samp, td { font-variant-numeric: tabular-nums; }

/* 2. femto gives stacked fields a bottom margin; controls inside table cells don't need it. */
td > :is(input, select, progress, meter) { margin-bottom: 0; }

/* 3. <meter>: femto styles <progress> but not <meter>. Match progress, keep meter's 3 regions. */
meter {
  display: block;
  inline-size: 100%;
  block-size: 0.5rem;
  margin-bottom: calc(var(--femto-spacing) * 0.5);
}
meter::-webkit-meter-bar {
  block-size: 0.5rem;
  border: 0;
  border-radius: var(--femto-border-radius);
  background: var(--femto-progress-background-color);
}
meter::-webkit-meter-optimum-value { background: var(--femto-ins-color); }
meter::-webkit-meter-suboptimum-value { background: var(--femto-primary-background); }
meter::-webkit-meter-even-less-good-value { background: var(--femto-del-color); }

/* 4. Toggle buttons: HTML has no toggle button and femto no pressed style. Off = outline look. */
button[aria-pressed="false"] {
  --femto-background-color: transparent;
  --femto-color: var(--femto-primary);
  --femto-border-color: var(--femto-primary);
}

/* 5. Current and queued song section: femto's aria-current only swaps in hover colors. */
#song-sections button[aria-current="true"] {
  --femto-background-color: var(--femto-primary-background);
  --femto-border-color: var(--femto-primary-border);
  --femto-color: var(--femto-primary-inverse);
}
#song-sections button[data-queued] {
  outline: var(--femto-outline-width) dashed var(--femto-primary);
  outline-offset: var(--femto-outline-width);
}

/* 6. Drop target while a file is dragged over it (set by JS on dragover, removed on drop/dragleave). */
[data-dropping] {
  outline: var(--femto-outline-width) dashed var(--femto-primary);
  outline-offset: calc(var(--femto-spacing) * -0.5);
}

/* 7. Canvases (waveform + sections, error plot) fill their figure; JS sizes the bitmap. */
figure > canvas {
  display: block;
  inline-size: 100%;
  block-size: 6rem;
  border-radius: var(--femto-border-radius);
  background: var(--femto-card-sectioning-background-color);
}

/* 8. Play view: a wider left column from 1024px (.grid alone is equal columns from 768px). */
@media (min-width: 1024px) {
  #play > .grid { --femto-grid-template-columns: 3fr 2fr; }
}

/* 9. On-screen cue buttons: big and glanceable; 2 x 2 on phones, 4 across from 768px. */
#cues .grid { --femto-grid-template-columns: repeat(2, minmax(0, 1fr)); }
@media (min-width: 768px) {
  #cues .grid { --femto-grid-template-columns: repeat(4, minmax(0, 1fr)); }
}
#cues button { min-block-size: 4.5rem; font-size: 1.25rem; }

/* 10. Name/value lists (follow status, latency results): femto leaves <dl> to the browser. */
dl { display: grid; grid-template-columns: max-content 1fr; gap: calc(var(--femto-spacing) * 0.25) var(--femto-spacing); }
dd { margin: 0; }

/* 11. End labels under a range, e.g. "Band keeps time" ... "Band follows you". */
.range-ends { display: flex; justify-content: space-between; margin-top: calc(var(--femto-spacing) * -0.75); }

/* 12. Error notices: femto has no alert component. */
article[role="alert"] { border-inline-start: 0.25rem solid var(--femto-del-color); }

/* 13. Card headers: femto drops the heading margin only inside dialogs. */
article > header > :last-child { margin-bottom: 0; }
```

The render check behind these rules: a 1440px play view with the Transport, Cues and Follow cards. It showed the filled current section, the dashed queued section, the outline Vamp, the 4-across cues, a green-to-red meter, the `<dl>` grid and the alert border.

---

## 6. Small JS the markup relies on

### 6.1 View switching

```js
const views = [...document.querySelectorAll("#app > section")];
const links = [...document.querySelectorAll('body > header nav a[href^="#"]')];
function showView() {
  const id = location.hash.slice(1) || "library";
  for (const v of views) v.hidden = v.id !== id;
  for (const a of links) a.hash === `#${id}` ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current");
  document.getElementById(`${id}-title`)?.focus();
}
addEventListener("hashchange", showView);
showView();
```

### 6.2 `js/ui/modal.js`: femto modal and invoker commands

```js
/** femto modals: .modal-is-* animation classes, Esc, overlay click, method=dialog forms, invoker commands. */
const html = document.documentElement;
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
const settle = () => new Promise((r) => setTimeout(r, reducedMotion.matches ? 0 : 400)); // femto docs use 400 ms

export async function openModal(dialog) {
  if (dialog.open) return;
  const scrollbar = innerWidth - html.clientWidth;
  if (scrollbar) html.style.setProperty("--femto-scrollbar-width", `${scrollbar}px`);
  html.classList.add("modal-is-open", "modal-is-opening");
  dialog.showModal();
  await settle();
  html.classList.remove("modal-is-opening");
}

export async function closeModal(dialog, returnValue) {
  if (!dialog.open || html.classList.contains("modal-is-closing")) return;
  html.classList.add("modal-is-closing");
  await settle();
  html.classList.remove("modal-is-open", "modal-is-closing");
  html.style.removeProperty("--femto-scrollbar-width");
  dialog.close(returnValue);
}

/** @param {HTMLDialogElement} dialog */
export function enhanceModal(dialog) {
  // Markup stays declarative: <button commandfor="ID" command="show-modal|close">. The command event is cancelable.
  dialog.addEventListener("command", (event) => {
    if (event.command === "show-modal") { event.preventDefault(); openModal(dialog); }
    else if (event.command === "close") { event.preventDefault(); closeModal(dialog); }
  });
  dialog.addEventListener("cancel", (event) => { event.preventDefault(); closeModal(dialog); }); // Esc
  // femto's <dialog> IS the full-viewport overlay, so closedby="any" never fires. Close on overlay clicks,
  // but only when the press also started on the overlay (a text drag out of a field must not close it).
  let pressedOverlay = false;
  dialog.addEventListener("pointerdown", (event) => { pressedOverlay = event.target === dialog; });
  dialog.addEventListener("click", (event) => { if (pressedOverlay && event.target === dialog) closeModal(dialog); });
  // <form method="dialog"> would close instantly; animate instead and keep returnValue.
  for (const form of dialog.querySelectorAll('form[method="dialog"]')) {
    form.addEventListener("submit", (event) => { event.preventDefault(); closeModal(dialog, event.submitter?.value ?? ""); });
  }
}
document.querySelectorAll("dialog").forEach(enhanceModal);
```

**[render]** in Chromium 159:

- `'commandForElement' in HTMLButtonElement.prototype` and `'closedBy' in HTMLDialogElement.prototype` are both true.
- `command` events carry `cancelable: true`, and `preventDefault()` on `show-modal` kept the dialog closed.

**[unverified]** but standard behavior:

- Cancelling `submit` on a `method="dialog"` form stops the instant close.
- Constraint validation runs before `submit` fires, so `formnovalidate` on Cancel matters.

Every `commandfor` button must have `type="button"`. Without a `type`, a command button inside a form does nothing.

### 6.3 Live regions

- `#announcer` (`<output>` in the footer) is the one polite region. Write a short sentence on each state change, not on every tick.
- Panel-local `<output>`s with low-rate changes (`#follow-state`, `#cue-status`) may stay polite.
- Every high-rate `<output>` gets `aria-live="off"`.
- Use `role="alert"` only for problems that need action: model download failed, an audio device disappeared mid-song.
- Don't write to live regions inside a view that is `hidden`, or while a modal makes the page inert.

### 6.4 Canvas colors from femto tokens

```js
/** Resolve a femto color token (which may be light-dark()) to rgb() for canvas drawing. */
export function tokenColor(scope, token) {
  const probe = document.createElement("i");
  probe.hidden = true;
  probe.style.color = `var(${token})`;
  scope.append(probe);
  const value = getComputedStyle(probe).color;
  probe.remove();
  return value;
}
// e.g. tokenColor(timelineCanvas.parentElement, "--femto-primary") → "rgb(228, 133, 0)" dark, "rgb(156, 89, 0)" light
```

**[render]** in Chromium 159: the probe returned exactly those values in each scheme, while `getPropertyValue` returned `light-dark(#9c5900, #e48500)`.

Re-read the colors and redraw when `matchMedia("(prefers-color-scheme: dark)")` fires `change` and when Settings changes `data-theme`.

---

## 7. What goes in which phase

| Phase | UI |
|---|---|
| 1 | Shell and gate, Songs (import card, stage progress, library table, storage meter), Play (transport, timeline, sections, loop, tempo, count-in, mixer), Settings, Footswitch connect and mapping (cues limited to Play/Pause and loop) |
| 2 | Follow-me card, Test bench (latency, takes, results) |
| 3 | Cues card (Again/Next/Vamp/Out, queued-section feedback), intensity row in the mixer, the full cue list in mapping |

---

## 8. Open items and unverified points

- **[unverified]** Edge's `userAgentData` brand string, `Microsoft Edge`: no Edge was available to test.
- **[unverified]** Whether `<datalist>` ticks appear on femto-styled ranges. Expected not, because of `appearance: none`. The design uses text end labels either way.
- **[unverified]** Vertical faders. femto's range CSS is written for horizontal geometry; don't use `writing-mode: vertical-lr` on femto ranges without testing.
- **[unverified]** Forced-colors mode for the custom `<meter>` styles. femto handles its own `progress` and `range` there **[src]**. Check meters in Windows high contrast before release.
- **[unverified]** `getAsFileSystemHandle()` on drop and `showOpenFilePicker()`. Both are optional.
- **Conflict with modern-web guidance.** The guidance discourages locking scroll with `overflow: hidden` on `<html>`, which is what femto's `.modal-is-open` does. This app keeps femto's documented pattern, because femto pads the root by `--femto-scrollbar-width` to prevent layout shift, and the app shell barely scrolls. Revisit only if `position: sticky` elements are added.
- **For the test harness:** port 8765 on this machine is already in use by another serve.py (`--root site`) with COOP/COEP headers. Pick explicit ports so that tests don't load the wrong site.
