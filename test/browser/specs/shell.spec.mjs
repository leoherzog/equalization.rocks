// F4 shell spec: node tools/run-browser-tests.mjs shell
// Checks the §11.2 id and attribute contract, routing, the Web Awesome dialogs and alerts, shortcuts, the composition root's
// broken feature modules and every §11.3 gate case (ARCHITECTURE.md §12 F4). Session Musician is the
// first tab of the host page: its views are a nested tab group, and its gate shows inside its own panel.

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  choose, chooseOption, dialogHidden, dialogShown, innerAttr, isChecked, openSession, selectTab, selectView, setChecked, toggleDetails,
  typeInto, valueOf, wantStep,
} from '../wa.mjs';

export const timeout = 240;

// ---- §11.2: every id that must exist exactly once in the document ----
const IDS = [
  // host page parts Session uses
  'main-content', 'session-root', 'session-overlays', 'tpl-session', 'tpl-session-gate',
  // global and views (the router needs every view's <h2 id="<view>-title">)
  'app', 'session-views', 'alerts', 'announcer', 'debug-overlay', 'library', 'play', 'footswitch', 'bench', 'bench-title',
  // songs
  'library-title', 'import', 'import-title', 'import-form', 'song-file', 'song-file-help', 'import-jobs', 'tpl-import-job',
  'library-card', 'library-list-title', 'library-filter', 'library-table', 'library-rows', 'tpl-library-row', 'library-empty',
  'storage-use', 'storage-use-label', 'storage-use-text',
  // play header
  'play-title', 'play-song-title', 'play-empty', 'play-status', 'play-main', 'play-left', 'play-right',
  // transport
  'transport', 'transport-title', 'timeline', 'position', 'position-readout', 'play-pause', 'stop', 'to-start', 'song-sections',
  'section-list', 'tpl-section-item', 'transport-settings', 'tempo', 'tempo-readout', 'tempo-warning', 'count-in',
  'count-in-bars', 'loop', 'loop-from', 'loop-to', 'grid-tools', 'meter-select', 'grid-uncertain',
  'practice', 'practice-title',
  // stems
  'mixer-card', 'mixer-title', 'stems', 'mixer-rows', 'tpl-mixer-row', 'mixer-footer', 'intensity-follow', 'band-intensity-row',
  'band-intensity-label', 'band-intensity',
  // follow
  'follow', 'follow-title', 'follow-form', 'input-level-label', 'follow-confidence-label', 'follow-toggle', 'allow-input', 'input-device', 'input-channel', 'input-level', 'follow-lead',
  'follow-state', 'follow-tempo', 'follow-position', 'follow-confidence', 'follow-warning', 'follow-warning-text',
  // cues
  'cues', 'cues-title', 'cue-buttons', 'cue-status', 'improvise',
  // footswitch
  'footswitch-title', 'connect', 'connect-title', 'reconnect-ble', 'midi-why', 'ble-why', 'hid-why', 'usb-why',
  'devices-card', 'devices-title', 'devices-rows', 'tpl-device-row', 'mapping-card', 'mapping-title', 'mapping', 'mapping-rows',
  'tpl-mapping-row', 'hold-ms', 'raw-monitor-scroller', 'raw-monitor',
  // bench: latency
  'bench-top', 'latency-card', 'latency-title', 'latency-allow-input', 'latency-input', 'latency-channel', 'latency-method', 'measure-latency', 'rtt',
  'rtt-reported', 'rtt-spread', 'engine-offset', 'headphones', 'measure-bleed', 'bleed-why', 'latency-offset', 'use-estimate',
  'calibration-status',
  // bench: takes
  'take-card', 'take-title', 'take-form', 'take-song', 'take-mode', 'take-rate', 'take-record', 'take-progress', 'take-readout', 'results-card',
  'results-title', 'error-plot', 'results-rows', 'tpl-result-row', 'result-detail',
  // bench: self-tests
  'developer-tools', 'selftests', 'selftests-title', 'selftest-rows', 'tpl-selftest-row',
  // settings, confirm, error
  'session-dialogs', 'settings', 'settings-form', 'instrument', 'output-device', 'click-volume',
  'default-count-in-bars', 'default-xfade', 'settings-storage', 'settings-storage-label', 'settings-storage-text',
  'confirm-dialog', 'confirm-body', 'error-dialog', 'error-body', 'open-settings', 'about',
];
// The gate is a template, cloned into #session-root only when a check fails: its ids are checked in the template.
const GATE_IDS = ['gate', 'gate-title', 'gate-reason', 'gate-other-tabs', 'gate-missing', 'gate-get-browser-row', 'gate-get-browser'];

// ---- §11.2: elements identified by attributes (selector → exact count in the document) ----
const HOOKS = {
  '#session-views > wa-tab[panel="library"]': 1,
  '#session-views > wa-tab[panel="play"]': 1,
  '#session-views > wa-tab[panel="footswitch"]': 1,
  '#session-views > wa-tab[panel="bench"]': 1,
  '#app wa-button#open-settings[data-dialog="open settings"]': 1,
  '#app > .wa-stack > wa-details#about:last-child': 1,
  '#app #alerts:first-child': 1,
  '#session-overlays > output#announcer': 1,
  'pre#debug-overlay[hidden]': 1,
  '#import-jobs ~ template#tpl-import-job': 1,
  'search > wa-input#library-filter[type="search"][label="Find a song"][with-clear]': 1,
  'h2#library-title.wa-heading-l[tabindex="-1"]': 1,
  'wa-card#import > h3[slot="header"]#import-title': 1,
  // A native file input on purpose (DESIGN F.3); one file per pick.
  'wa-card#import > form#import-form > input#song-file[type="file"]:not([multiple])': 1,
  'wa-card#library-card > h3[slot="header"]#library-list-title': 1,
  'wa-card#library-card wa-scroller > table#library-table': 1,
  '#library-card [slot="footer"] meter#storage-use.level-row[aria-labelledby="storage-use-label"]': 1,
  // Headings (DESIGN C.7): h2 view titles that take focus, h3 card titles in the cards' header slot.
  'h2#play-title.wa-heading-l[tabindex="-1"]': 1,
  'h2#footswitch-title.wa-heading-l[tabindex="-1"]': 1,
  'h2#bench-title.wa-heading-l[tabindex="-1"]': 1,
  '#app h1': 0,
  '#app wa-card[id] > h3.wa-heading-m[slot="header"][id$="-title"]': 14,
  '#app wa-card[aria-labelledby]': 0,
  // Nothing native is left where a component exists; the file input is native on purpose.
  '#app :is(article, fieldset, hgroup, details, select, progress, button)': 0,
  '#app input:not(#song-file)': 0,
  '#app :is(.grid, .secondary, .outline, .contrast, .striped, .overflow-auto, .range-ends)': 0,
  // Play: transport
  '#play-main.wa-flank\\:end > #play-left.wa-stack + #play-right.wa-stack': 1,
  '#play-left > wa-card#transport + wa-card#cues + wa-card#practice': 1,
  '#practice form#transport-settings + wa-details#grid-tools + wa-details[summary="Keyboard shortcuts"]': 1,
  '#practice wa-details[summary="Keyboard shortcuts"] dl > .wa-split > dd > kbd:first-child': 13,
  '#play-right > wa-card#mixer-card + wa-card#follow': 1,
  // Without a song these two cards stay hidden.
  'wa-card#cues[hidden]': 1,
  'wa-card#follow[hidden]': 1,
  'figure > canvas#timeline[aria-hidden="true"] + wa-slider#position[label="Position"] + figcaption > output#position-readout[aria-live="off"]': 1,
  'wa-button-group[label="Transport"] > wa-button': 3,
  'wa-button-group[label="Transport"] > wa-button#play-pause[variant="brand"]': 1,
  'wa-button#stop': 1,
  'wa-button#to-start': 1,
  'nav#song-sections[aria-label="Song sections"] > ol#section-list': 1,
  'form#transport-settings wa-slider#tempo[label="Tempo"] > span#tempo-warning[slot="hint"][hidden]': 1,
  'wa-slider#tempo + output#tempo-readout[for="tempo"][aria-live="off"]': 1,
  'form#transport-settings wa-switch#count-in[name="countIn"]': 1,
  'form#transport-settings wa-select#count-in-bars[name="countInBars"][label="Count-in length"][value="1"]': 1,
  'form#transport-settings wa-switch#loop[name="loop"]': 1,
  'form#transport-settings wa-select#loop-from[name="loopFrom"][label="From"]': 1,
  'form#transport-settings wa-select#loop-to[name="loopTo"][label="To"]': 1,
  'wa-details#grid-tools[summary="Beat grid"] p#grid-uncertain[hidden]': 1,
  'wa-details#grid-tools wa-button-group[label="Tempo of the grid"] > wa-button[data-grid="double"]': 1,
  'wa-details#grid-tools wa-button-group[label="Tempo of the grid"] > wa-button[data-grid="half"]': 1,
  'wa-details#grid-tools wa-button-group[label="Where the one falls"] > wa-button[data-grid="shift-back"]': 1,
  'wa-details#grid-tools wa-button-group[label="Where the one falls"] > wa-button[data-grid="shift-forward"]': 1,
  'wa-details#grid-tools wa-select#meter-select[name="meter"][label="Meter"][value="auto"]': 1,
  // Play: cues (two nested grids, DESIGN G.1 rule 5)
  '#cues wa-button[data-cue]': 4,
  '#cue-buttons.wa-grid > .wa-grid > wa-button[size="xl"][data-cue]': 4,
  '#cue-buttons > .wa-grid:first-child > wa-button[data-cue="again"] + wa-button[data-cue="next"]': 1,
  '#cue-buttons > .wa-grid:last-child > wa-button[data-cue="vamp"] + wa-button[data-cue="out"]': 1,
  '#cues output#cue-status': 1,
  'wa-switch#improvise[name="improvise"][hidden]': 1,
  // Play: stems
  'wa-card#mixer-card > form#stems > wa-scroller > table.wa-tabular-nums[aria-labelledby="mixer-title"] > tbody#mixer-rows': 1,
  '#stems thead th[scope="col"]': 5,
  '#stems thead th[id]': 0,
  // The footer wrapper has no slot until improviser.js un-hides it: a card draws a bar for any slotted child.
  'wa-card#mixer-card > div#mixer-footer[hidden]:not([class]):not([slot])': 1,
  '#mixer-footer wa-switch#intensity-follow[name="intensityFollow"][hidden]': 1,
  '#mixer-footer div#band-intensity-row[hidden]:not([class]) > meter#band-intensity.level.level-row[aria-labelledby="band-intensity-label"]': 1,
  // Play: follow me
  'form#follow-form': 1,
  'form#follow-form > wa-switch#follow-toggle[name="follow"] + wa-switch#headphones[name="headphones"]': 1,
  'wa-button#allow-input': 1,
  // Disabled and empty only before permission; the 'device selects' check below reads the store for that.
  'wa-select#input-device[name="inputDevice"][label="Input device"][placeholder="Allow audio input first"]': 1,
  'wa-select#input-channel[name="inputChannel"][label="Input channel"][value="0"]': 1,
  'meter#input-level.level.level-row[aria-labelledby="input-level-label"]': 1,
  'wa-callout#follow-warning[variant="warning"][role="alert"][hidden] > div > p#follow-warning-text': 1,
  'wa-callout#follow-warning > div > p#follow-bench-link > a[href="#session/bench"]': 1,
  'wa-slider#follow-lead[name="followLead"][label="The band"][with-tooltip] > span[slot="reference"]': 2,
  '#follow dl > .wa-split > dd > output': 3,
  'output#follow-state:not([aria-live])': 1,
  'output:is(#follow-tempo, #follow-position)[aria-live="off"]': 2,
  'meter#follow-confidence.level.level-row[aria-labelledby="follow-confidence-label"]': 1,
  'wa-card#follow > p[slot="footer"].wa-caption-s': 1,
  // Footswitch
  '#connect wa-button[data-connect="midi"][variant="brand"] + span#midi-why': 1,
  '#connect wa-button[data-connect="ble-midi"] + span#ble-why': 1,
  '#connect wa-button[data-connect="hid"] + span#hid-why': 1,
  '#connect wa-button[data-connect="usb"] + span#usb-why': 1,
  '#connect wa-button[variant="brand"]': 1,
  'wa-button#reconnect-ble[hidden]': 1,
  'wa-card#devices-card wa-scroller > table[aria-labelledby="devices-title"] > tbody#devices-rows': 1,
  'wa-card#mapping-card > form#mapping wa-scroller > table[aria-labelledby="mapping-title"] > tbody#mapping-rows': 1,
  'form#mapping > wa-number-input#hold-ms[name="holdMs"]': 1,
  'wa-card#devices-card wa-details[summary="Raw input monitor"]:not([open]) wa-scroller#raw-monitor-scroller[orientation="vertical"] > ol#raw-monitor': 1,
  // Test bench
  '#bench-top.wa-grid > wa-card#latency-card + wa-card#take-card': 1,
  'wa-button#latency-allow-input': 1,
  'wa-select#latency-input[name="latencyInput"][label="Input device"][placeholder="Allow audio input first"]': 1,
  'wa-select#latency-channel[name="latencyChannel"][label="Loopback channel"][value="0"]': 1,
  'wa-select#latency-method[name="latencyMethod"][label="Method"][value="cable"]': 1,
  'wa-button#measure-latency[variant="brand"]': 1,
  '#latency-card dl output[aria-live="off"]': 4,
  'wa-button#measure-bleed + span#bleed-why': 1,
  'wa-number-input#latency-offset[name="latencyOffset"]': 1,
  'wa-button#use-estimate': 1,
  '#latency-card output#calibration-status:not([aria-live])': 1,
  'form#take-form > wa-select#take-song[name="song"][label="Song"][placeholder="Import a song first"]': 1,
  'form#take-form > wa-radio-group#take-mode[name="mode"][label="Mode"][value="fixed"] > wa-radio': 2,
  'form#take-form > wa-select#take-rate[name="rate"][label="Rate"][value="1"]': 1,
  'form#take-form > wa-button#take-record[variant="brand"]': 1,
  '#take-card output#take-readout[aria-live="off"]': 1,
  '#take-card wa-progress-bar#take-progress[label="Take"][value="0"]': 1,
  'wa-card#results-card figure > canvas#error-plot[aria-hidden="true"]': 1,
  'wa-card#results-card wa-scroller > table[aria-labelledby="results-title"] > tbody#results-rows': 1,
  'dl#result-detail.wa-stack': 1,
  'wa-details#developer-tools[summary="Developer tools"]:not([open]) > wa-card#selftests': 1,
  'wa-card#selftests[hidden]': 1,
  '#selftests wa-button[data-selftest="benchmark"]': 1,
  '#selftests wa-button[data-selftest="istft"]': 1,
  '#selftests wa-button[data-selftest="gpu-vs-cpu"]': 1,
  '#selftests wa-button[data-selftest="full-parity"]': 1,
  '#selftests wa-button[data-selftest="tier-b"]': 1,
  '#selftests wa-scroller > table[aria-labelledby="selftests-title"] > tbody#selftest-rows': 1,
  '#session-overlays > #session-dialogs > wa-dialog': 3,
  'wa-dialog#settings[label="Settings"][light-dismiss] > form#settings-form': 1,
  '#settings > wa-button[slot="footer"][data-choice="cancel"]': 1,
  '#settings > wa-button[slot="footer"][data-choice="save"][data-validate]': 1,
  '#settings-form wa-details[summary="Storage"] wa-button[data-action="clear-cache"]': 1,
  '#settings-form wa-details[summary="Advanced"] :is([name="modelPolicy"], [name="renderSize"], [name="debugOverlay"])': 3,
  '#settings-form wa-details[summary="Advanced"] wa-button[data-action="reload"][hidden]': 1,
  '#settings-form > wa-select#instrument:first-child': 1,
  'wa-select#instrument[name="instrument"][value="guitar"]': 1,
  'wa-select#output-device[name="sinkId"][value=""] > wa-option[value=""]': 1,
  '#settings-form wa-slider#click-volume[name="clickVolume"][with-tooltip]': 1,
  '#settings-form wa-number-input#default-xfade[name="defaultXfadeMs"]': 1,
  '#settings-form wa-switch[name]': 4,
  '#settings-form meter#settings-storage[aria-labelledby="settings-storage-label"]': 1,
  'wa-dialog#confirm-dialog[light-dismiss] wa-button[data-choice="cancel"]': 1,
  'wa-dialog#confirm-dialog wa-button[data-choice="ok"]': 1,
  'wa-dialog#error-dialog[label="Session Musician stopped working"][light-dismiss] #error-body': 1,
  'wa-dialog#error-dialog wa-button[data-choice="close"]': 1,
  'wa-dialog#error-dialog wa-button[data-choice="reload"]': 1,
  // No submit button anywhere in Session: Enter is handled where it is wanted (DESIGN F.0 rule 5).
  '#session-overlays [type="submit"]': 0,
  '#session-overlays dialog, #session-overlays select, #session-overlays details, #session-overlays fieldset': 0,
};

// Hooks for cards that are `hidden` until their owner's mount() shows them (§11.2): expected 0 once that owner has
// loaded (B2 shows the Self-tests card).
const HIDDEN_UNTIL_OWNER = {
  'wa-card#selftests[hidden]': './ui/bench-view.js',
  // N3's mount() un-hides its three controls and their two wrappers (§2.13, DESIGN F.5); their cards (#cues,
  // #mixer-card) stay hidden without a song. It also gives #mixer-footer its slot, so that hook reads 0 as well.
  'wa-switch#improvise[name="improvise"][hidden]': './nav/improviser.js',
  'wa-card#mixer-card > div#mixer-footer[hidden]:not([class]):not([slot])': './nav/improviser.js',
  '#mixer-footer wa-switch#intensity-follow[name="intensityFollow"][hidden]': './nav/improviser.js',
  '#mixer-footer div#band-intensity-row[hidden]:not([class]) > meter#band-intensity.level.level-row[aria-labelledby="band-intensity-label"]': './nav/improviser.js',
};

// ---- §11.2 "Required attributes" (selector → attributes) ----
const ATTRS = [
  ['wa-slider#tempo', { min: '50', max: '150', step: '1', value: '100', 'data-aria-keyshortcuts': '[ ]' }],
  ['wa-slider#position', { min: '0', step: '0.01', value: '0' }],
  ['wa-slider#follow-lead', { min: '0', max: '1', step: '0.05', value: '0.6' }],
  ['wa-number-input#latency-offset', { label: 'Feel offset (ms)', min: '-50', max: '50', step: '1', value: '0',
    hint: 'Raise it if the band sounds early, lower it if the band sounds late.' }],
  ['wa-number-input#hold-ms', { label: 'Hold time (ms)', min: '200', max: '1000', step: '10', value: '450',
    hint: 'How long a pedal stays down before a press counts as a hold.' }],
  ['#settings-form [name="clickVolume"]', { label: 'Click volume', min: '0', max: '1', step: '0.05' }],
  ['#settings-form [name="defaultXfadeMs"]', { label: 'Jump crossfade (ms)', min: '10', max: '200', step: '10',
    hint: 'Used for jumps that have no better crossfade of their own.' }],
  ['#settings-form [name="renderSize"]', { label: 'Audio block size', hint: 'Applies after a reload.' }],
  ['#settings-form [name="countInBars"]', { label: 'Default count-in length' }],
  ['#instrument', { label: 'Your instrument' }],
  ['#output-device', { label: 'Output device' }],
  // Key hints are declared on the host and copied to the inner control by applyInnerAria (DESIGN F.0 rule 7).
  ['#cues wa-button[data-cue="again"]', { appearance: 'outlined', 'data-aria-keyshortcuts': 'PageUp' }],
  ['#cues wa-button[data-cue="next"]', { variant: 'brand', 'data-aria-keyshortcuts': 'PageDown' }],
  ['#cues wa-button[data-cue="vamp"]', { variant: 'brand', appearance: 'outlined', 'data-aria-keyshortcuts': 'V' }],
  ['#cues wa-button[data-cue="out"]', { variant: 'neutral', appearance: 'accent', 'data-aria-keyshortcuts': 'End' }],
  ['wa-button#play-pause', { 'data-aria-keyshortcuts': 'Space' }],
  ['wa-button#to-start', { 'data-aria-keyshortcuts': 'Home' }],
  ['wa-switch#count-in', { 'data-aria-keyshortcuts': 'C' }],
  ['wa-switch#loop', { 'data-aria-keyshortcuts': 'L' }],
  ['wa-switch#follow-toggle', { 'data-aria-keyshortcuts': 'F' }],
];

// ---- §11.2 select options and radio groups ----
const OPTIONS = [
  ['#count-in-bars', [['1', '1 bar'], ['2', '2 bars']]],
  ['#input-channel', [['0', 'Input 1'], ['1', 'Input 2'], ['sum', 'Both']]],
  ['#latency-channel', [['0', 'Input 1'], ['1', 'Input 2']]],
  ['#latency-method', [['cable', 'Cable from an output to an input'], ['acoustic', 'Microphone near a speaker']]],
  ['#meter-select', [['auto', 'As detected'], ['3', '3/4'], ['4', '4/4']]],
  ['#take-rate', [['0.9', '90%'], ['1', '100%'], ['1.1', '110%']]],
  // Instruments round (D26): the five instruments, none disabled (checked below).
  ['#instrument', [['guitar', 'Guitar'], ['bass', 'Bass'], ['keys', 'Keys'], ['vocals', 'Vocals'], ['drums', 'Drums']]],
  ['#default-count-in-bars', [['1', '1 bar'], ['2', '2 bars']]],
  ['#output-device', [['', 'System default']]],
];
const RADIOS = [
  ['modelPolicy', ['auto', 'htdemucs6s', 'scnet4']],
  ['renderSize', ['default', '64']],
  ['vampBars', ['1', '2', '4']],
  ['nextQuantize', ['bar', 'phrase']],
];
const SETTINGS_FIELDS = ['modelPolicy', 'instrument', 'sinkId', 'clickVolume', 'renderSize', 'countIn', 'countInBars',
  'vampBars', 'nextQuantize', 'defaultXfadeMs', 'pauseSeparationWhilePlaying', 'letterShortcuts', 'debugOverlay'];

// ---- §11.3 exact gate strings ----
const GATE = {
  brand: { title: 'Session Musician runs in Google Chrome or Microsoft Edge', footer: true },
  isolation: {
    title: 'The server is misconfigured',
    reason: 'Session Musician needs cross-origin isolation. Start it with the project’s dev server (tools/serve.py).',
    footer: false,
  },
  lock: {
    title: 'Session Musician is already open',
    reason: 'Session Musician is already open in another tab. Close it there, then reload.',
    footer: false,
  },
  insecure: {
    title: 'Open Session Musician from its dev server',
    reason: 'Session Musician needs a secure origin. Open http://localhost:8642/ on this computer.',
    footer: false,
  },
  old: { title: 'Please update your browser', reason: 'This version of Chrome or Edge is too old for Session Musician.', footer: true },
};
const SITE_TITLE = ' · Session Musician · Equalization Rocks!';
const VIEW_LABELS = { library: 'Songs', play: 'Play', footswitch: 'Footswitch', bench: 'Test bench' };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export default async ({ page, context, baseURL, startServer, launch, log, repoRoot }) => {
  const failures = [];
  const metrics = {};
  const check = (cond, msg) => {
    if (!cond) failures.push(msg);
    return Boolean(cond);
  };
  const step = async (name, fn) => {
    if (!wantStep(name)) return;
    const t0 = Date.now();
    try {
      await fn();
    } catch (e) {
      failures.push(`${name}: ${e?.stack ?? e}`);
      // A step that stopped with a dialog open would leave the page inert for every later step.
      await page.evaluate(async () => {
        for (const d of document.querySelectorAll('wa-dialog[open]')) d.open = false;
        await new Promise((r) => setTimeout(r, 600));
      }).catch(() => {});
    }
    log(`${name}: ${Date.now() - t0} ms`);
  };

  /** Load the app on `p` and wait for all feature modules to settle. */
  const openApp = (p) => openSession(p, baseURL, 'library');
  /** Click a view's tab and wait until the router has shown the view and focused its heading. */
  const go = (view) => selectView(page, view);
  /** Wait until the gate shows inside the Session Musician panel. */
  const waitGate = (p) => p.waitForFunction(() => {
    const gate = document.querySelector('#session-root > #gate');
    return gate && !gate.hidden && document.getElementById('gate-title').textContent !== ''
      && !document.querySelector('#session-root :not(:defined)') && !document.documentElement.classList.contains('wa-cloak');
  }, null, { timeout: 10000 });
  /** Gate state of a page (after boot settles). */
  const gateState = (p) => p.evaluate(() => {
    const gate = document.querySelector('#session-root > #gate');
    return {
      gateHidden: !gate || gate.hidden,
      appHidden: !document.getElementById('app') || document.getElementById('app').hidden,
      headerHidden: document.querySelector('wa-page > header').hidden,
      title: document.getElementById('gate-title')?.textContent ?? null,
      reason: document.getElementById('gate-reason')?.textContent ?? null,
      footerHidden: document.getElementById('gate-get-browser-row')?.hidden ?? null,
      missing: [...document.querySelectorAll('#gate-missing li')].map((li) => li.textContent),
      // The Web Awesome gate: a warning callout in the panel, an h2 title, two link buttons in a class-less row.
      tag: gate?.localName ?? null,
      variant: gate?.getAttribute('variant') ?? null,
      titleTag: document.getElementById('gate-title')?.localName ?? null,
      visible: Boolean(gate?.checkVisibility() && gate.getBoundingClientRect().height > 20),
      inPanel: Boolean(gate?.closest('#tabs > wa-tab-panel[name="session"]')),
      rowShown: gate ? getComputedStyle(document.getElementById('gate-get-browser-row')).display !== 'none' : null,
      detailsShown: gate ? getComputedStyle(document.getElementById('gate-missing').closest('wa-details')).display !== 'none' : null,
      links: [...document.querySelectorAll('#gate-get-browser > wa-button')].map((b) => [b.textContent.trim(), b.getAttribute('href')]),
      otherTabs: [...document.querySelectorAll('#gate-other-tabs:not([hidden]) a')].map((a) => a.getAttribute('href')),
      loading: Boolean(document.getElementById('session-loading')),
      hasSession: Boolean(window.__session),
    };
  });
  /** The other tabs keep working behind a gate: Signal Chain and Mixer can be selected, then Session again. */
  const otherTabsWork = async (name, p) => {
    const shown = [];
    for (const tab of ['signal-chain', 'mixer']) {
      try {
        await selectTab(p, tab);
        shown.push(await p.evaluate((n) => document.querySelector(`#tabs > wa-tab-panel[name="${n}"]`).checkVisibility(), tab));
      } catch (e) {
        shown.push(`${tab}: ${String(e?.message ?? e).split('\n')[0]}`);
      }
    }
    check(JSON.stringify(shown) === '[true,true]', `${name}: Signal Chain and Mixer behind the gate: ${JSON.stringify(shown)}`);
    await selectTab(p, 'session').catch(() => {});
  };
  const expectGate = (name, s, want, appRequested) => {
    check(!s.gateHidden, `${name}: #gate is not shown in #session-root`);
    check(s.appHidden, `${name}: the app is visible behind the gate`);
    check(!s.headerHidden, `${name}: the page header is hidden`);
    check(s.title === want.title, `${name}: title ${JSON.stringify(s.title)} ≠ ${JSON.stringify(want.title)}`);
    if (want.reason) check(s.reason === want.reason, `${name}: reason ${JSON.stringify(s.reason)} ≠ ${JSON.stringify(want.reason)}`);
    check(s.footerHidden === !want.footer, `${name}: #gate-get-browser hidden=${s.footerHidden}, expected ${!want.footer}`);
    check(s.tag === 'wa-callout' && s.variant === 'warning' && s.titleTag === 'h2', `${name}: gate is <${s.tag} variant=${s.variant}> with a <${s.titleTag}> title`);
    check(s.visible && s.inPanel && !s.loading, `${name}: gate visible=${s.visible}, in the Session panel=${s.inPanel}, starting line still there=${s.loading}`);
    check(s.rowShown === want.footer, `${name}: the browser links show=${s.rowShown}, expected ${want.footer}`);
    check(s.detailsShown === s.missing.length > 0, `${name}: the missing list shows=${s.detailsShown} with ${s.missing.length} entries`);
    check(JSON.stringify(s.links) === '[["Get Chrome","https://www.google.com/chrome/"],["Get Edge","https://www.microsoft.com/edge"]]', `${name}: gate links ${JSON.stringify(s.links)}`);
    check(!s.hasSession, `${name}: window.__session exists`);
    if (appRequested !== undefined) check(!appRequested, `${name}: js/app.js was requested`);
  };

  await page.setViewportSize({ width: 1280, height: 900 });

  // ------------------------------------------------------------------ boot
  await step('boot', async () => {
    const t0 = Date.now();
    await openApp(page);
    metrics.bootMs = Date.now() - t0;
    const s = await gateState(page);
    check(s.gateHidden, 'boot: #gate is visible in CfT on localhost');
    check(!s.appHidden && !s.headerHidden, 'boot: the app is hidden');
  });

  // ------------------------------------------------------------------ §11.2 contract
  await step('id contract', async () => {
    const r = await page.evaluate(({ IDS, GATE_IDS, HOOKS, ATTRS, OPTIONS, RADIOS, SETTINGS_FIELDS, HIDDEN_UNTIL_OWNER }) => {
      const out = { idCounts: {}, hooks: {}, attrs: [], options: [], radios: [], fields: [], templates: {} };
      for (const id of IDS) out.idCounts[id] = document.querySelectorAll(`#${CSS.escape(id)}`).length;
      const gateTpl = document.getElementById('tpl-session-gate').content;
      for (const id of GATE_IDS) out.idCounts[`${id} (in #tpl-session-gate)`] = gateTpl.querySelectorAll(`#${CSS.escape(id)}`).length;
      // ids must be unique across the whole document
      const all = new Map();
      for (const el of document.querySelectorAll('[id]')) all.set(el.id, (all.get(el.id) ?? 0) + 1);
      out.duplicates = [...all].filter(([, n]) => n > 1).map(([id]) => id);
      for (const [sel, want] of Object.entries(HOOKS)) {
        const owner = HIDDEN_UNTIL_OWNER[sel];
        const ownerLoaded = Boolean(owner && window.__session?.features?.[owner] === 'loaded');
        out.hooks[sel] = [document.querySelectorAll(sel).length, ownerLoaded ? 0 : want];
      }
      for (const [sel, want] of ATTRS) {
        const el = document.querySelector(sel);
        for (const [k, v] of Object.entries(want)) {
          const got = el?.getAttribute(k) ?? null;
          if (got !== v) out.attrs.push(`${sel} [${k}] = ${JSON.stringify(got)}, expected ${JSON.stringify(v)}`);
        }
      }
      for (const [sel, want] of OPTIONS) {
        // Every select is a wa-select holding wa-option elements.
        const el = document.querySelector(`wa-select${sel}`);
        const got = [...(el?.querySelectorAll('wa-option') ?? [])].map((o) => [o.getAttribute('value'), o.textContent.trim()]);
        const ok = got.length === want.length && want.every(([v, t], i) => got[i][0] === v && (t === undefined || got[i][1] === t));
        if (!ok) out.options.push(`${sel} options ${JSON.stringify(got)} ≠ ${JSON.stringify(want)}`);
      }
      out.instrumentDisabled = [...document.querySelectorAll('#instrument > wa-option')].filter((o) => o.disabled).map((o) => o.value);
      const form = document.getElementById('settings-form');
      for (const [name, values] of RADIOS) {
        const got = [...form.querySelectorAll(`wa-radio-group[name="${name}"] > wa-radio`)].map((i) => i.getAttribute('value'));
        if (JSON.stringify(got) !== JSON.stringify(values)) out.radios.push(`${name} radios ${JSON.stringify(got)} ≠ ${JSON.stringify(values)}`);
      }
      for (const name of SETTINGS_FIELDS) if (form.querySelectorAll(`[name="${name}"]`).length !== 1) out.fields.push(name);
      // Every `hidden` element of Session really is hidden: the kit keeps some elements displayed, and no stylesheet
      // rule of ours forces it (DESIGN F.0 rule 1).
      const hiddenEls = [...document.querySelectorAll('#app [hidden], #session-overlays [hidden]')];
      out.hiddenCount = hiddenEls.length;
      out.hiddenShown = hiddenEls.filter((el) => getComputedStyle(el).display !== 'none').map((el) => el.id || el.localName);
      out.takeMode = [...document.querySelectorAll('#take-mode > wa-radio')].map((o) => o.getAttribute('value'));
      out.aboutParagraphs = document.querySelectorAll('#about > .wa-stack > p.wa-caption-s').length;
      out.rangeEnds = [...document.querySelectorAll('#follow-lead > [slot="reference"]')].map((s) => s.textContent.trim());
      out.mainChildren = [...document.getElementById('play-main').children].map((c) => c.id);
      out.leftCards = [...document.querySelectorAll('#play-left > wa-card')].map((c) => c.id);
      out.rightCards = [...document.querySelectorAll('#play-right > wa-card')].map((c) => c.id);
      out.followFooter = document.querySelector('#follow > [slot="footer"]')?.textContent.trim();
      // Card titles, in document order (the job cards have none until an import runs).
      out.cardTitles = [...document.querySelectorAll('#app wa-card[id] > h3[slot="header"]')].map((h) => h.textContent.trim());
      // templates
      const tpl = (id) => document.getElementById(id).content;
      const job = tpl('tpl-import-job');
      out.templates.jobStages = [...job.querySelectorAll('li[data-stage]')].map((li) => li.dataset.stage);
      out.templates.jobStageParts = [...job.querySelectorAll('li[data-stage]')].every((li) => li.querySelector('[data-field="label"]')
        && li.querySelector('[data-field="state"]') && li.querySelector('wa-progress-bar')?.getAttribute('label') === li.querySelector('[data-field="label"]').textContent);
      out.templates.jobTitle = job.querySelectorAll('wa-card > h3[slot="header"] cite[data-field="title"]').length;
      out.templates.jobCancel = job.querySelectorAll('wa-card > wa-button[slot="footer"][data-action="cancel-import"]').length;
      const row = tpl('tpl-library-row');
      out.templates.libFields = ['title', 'length', 'tempo', 'stems', 'size'].map((f) => row.querySelectorAll(`[data-field="${f}"]`).length);
      out.templates.libTitleTh = row.querySelectorAll('th[data-field="title"]').length;
      out.templates.libActions = ['open', 'delete', 'resume'].map((a) => row.querySelectorAll(`wa-button-group > wa-button[data-action="${a}"]`).length);
      out.templates.section = tpl('tpl-section-item').querySelectorAll('li > wa-button[size="s"][appearance="outlined"][data-section] + wa-tooltip').length;
      const mix = tpl('tpl-mixer-row');
      out.templates.mixer = [
        mix.querySelectorAll('th[data-field="name"]').length,
        mix.querySelectorAll('wa-checkbox[name="mute"] > span.wa-visually-hidden[data-field="mute-label"]').length,
        mix.querySelectorAll('wa-checkbox[name="solo"] > span.wa-visually-hidden[data-field="solo-label"]').length,
        mix.querySelectorAll('wa-slider[name="vol"][size="xs"].wa-visually-hidden-label').length,
        mix.querySelectorAll('wa-slider[name="vol"] + output[aria-live="off"]').length,
        mix.querySelectorAll('meter.level.level-row').length,
      ];
      const vol = mix.querySelector('wa-slider[name="vol"]');
      out.templates.vol = [vol?.getAttribute('min'), vol?.getAttribute('max'), vol?.getAttribute('step'), vol?.getAttribute('value')];
      const map = tpl('tpl-mapping-row');
      out.templates.mapping = [
        map.querySelectorAll('th[data-field="cue"]').length, map.querySelectorAll('[data-field="binding"]').length,
        map.querySelectorAll('wa-select[name="action"][size="s"].wa-visually-hidden-label:empty').length,
        map.querySelectorAll('wa-button-group > wa-button[size="s"][data-learn]').length,
        map.querySelectorAll('wa-button-group > wa-button[size="s"][data-clear]').length,
      ];
      const dev = tpl('tpl-device-row');
      out.templates.device = [...['name', 'source', 'status', 'last'].map((f) => dev.querySelectorAll(`[data-field="${f}"]`).length),
        dev.querySelectorAll('wa-button[size="s"][data-action="disconnect"]').length];
      const res = tpl('tpl-result-row');
      out.templates.result = [...['take', 'song', 'recorded', 'median', 'p95', 'worst', 'lost', 'tempo'].map((f) => res.querySelectorAll(`[data-field="${f}"]`).length),
        ...['show', 'replay', 'export'].map((a) => res.querySelectorAll(`wa-button-group > wa-button[size="xs"][data-action="${a}"]`).length)];
      out.templates.selftest = ['name', 'status', 'result', 'detail'].map((f) => tpl('tpl-selftest-row').querySelectorAll(`[data-field="${f}"]`).length);
      out.templates.idsInside = ['tpl-import-job', 'tpl-library-row', 'tpl-section-item', 'tpl-mixer-row', 'tpl-device-row',
        'tpl-mapping-row', 'tpl-result-row', 'tpl-selftest-row'].filter((id) => tpl(id).querySelector('[id]'));
      return out;
    }, { IDS, GATE_IDS, HOOKS, ATTRS, OPTIONS, RADIOS, SETTINGS_FIELDS, HIDDEN_UNTIL_OWNER });

    for (const [id, n] of Object.entries(r.idCounts)) check(n === 1, `#${id} occurs ${n} times`);
    check(r.duplicates.length === 0, `duplicate ids: ${r.duplicates.join(', ')}`);
    for (const [sel, [got, want]] of Object.entries(r.hooks)) check(got === want, `${sel}: ${got} (expected ${want})`);
    for (const m of [...r.attrs, ...r.options, ...r.radios]) check(false, m);
    check(r.instrumentDisabled.length === 0, `#instrument options disabled: ${r.instrumentDisabled.join(', ')}`);
    check(r.fields.length === 0, `settings fields missing: ${r.fields.join(', ')}`);
    check(r.hiddenShown.length === 0, `hidden elements that still show: ${r.hiddenShown}`);
    check(r.hiddenCount >= 10, `only ${r.hiddenCount} hidden elements found under #app and #session-overlays`);
    check(JSON.stringify(r.takeMode) === '["fixed","follow"]', `#take-mode radios: ${r.takeMode}`);
    check(r.aboutParagraphs === 3, `credits paragraphs: ${r.aboutParagraphs}`);
    check(JSON.stringify(r.rangeEnds) === '["Leads","Follows"]', `range ends: ${r.rangeEnds}`);
    check(JSON.stringify(r.mainChildren) === '["play-left","play-right"]', `#play-main children: ${r.mainChildren}`);
    check(r.followFooter?.endsWith('Session Musician never plays your input back.'), `Follow card footer: ${r.followFooter}`);
    check(JSON.stringify(r.cardTitles) === JSON.stringify(['Add a song', 'Your songs', 'Transport', 'Cues', 'Tempo, count-in and loop', 'Stems', 'Follow mode',
      'Connect a pedal', 'Devices', 'Pedal mapping', 'Latency calibration', 'Record a take', 'Results',
      'Self-tests']), `card titles: ${r.cardTitles}`);
    check(JSON.stringify(r.leftCards) === '["transport","cues","practice"]', `#play-left cards: ${r.leftCards}`);
    check(JSON.stringify(r.rightCards) === '["mixer-card","follow"]', `#play-right cards: ${r.rightCards}`);
    const t = r.templates;
    check(JSON.stringify(t.jobStages) === '["hash","decode","model","separate","analyze-a","analyze-b","save"]', `job stages: ${t.jobStages}`);
    check(t.jobStageParts, 'a job stage lacks its label, state text or named wa-progress-bar');
    check(t.jobTitle === 1 && t.jobCancel === 1, 'job template: title or cancel button');
    check(t.libFields.every((n) => n === 1) && t.libTitleTh === 1, `library row fields: ${t.libFields}`);
    check(t.libActions.every((n) => n === 1), `library row actions: ${t.libActions}`);
    check(t.section === 1, 'section item template');
    check(t.mixer.every((n) => n === 1), `mixer row: ${t.mixer}`);
    check(JSON.stringify(t.vol) === '["-60","6","0.5","0"]', `mixer vol attrs: ${t.vol}`);
    check(t.mapping.every((n) => n === 1), `mapping row: ${t.mapping}`);
    check(t.device.every((n) => n === 1), `device row: ${t.device}`);
    check(t.result.every((n) => n === 1), `result row: ${t.result}`);
    check(t.selftest.every((n) => n === 1), `self-test row: ${t.selftest}`);
    check(t.idsInside.length === 0, `templates containing ids: ${t.idsInside}`);
    // The device selects depend on microphone permission, which the test browser may already report as granted
    // (--use-fake-ui-for-media-stream): before permission each is disabled with no option, so its placeholder shows.
    const dev = await page.evaluate(() => ({
      granted: window.__session.store.get('input')?.granted === true,
      selects: ['input-device', 'latency-input'].map((id) => {
        const el = document.getElementById(id);
        return { id, disabled: el.disabled, options: el.querySelectorAll('wa-option').length };
      }),
    }));
    metrics.deviceSelects = dev;
    for (const d of dev.selects) {
      if (!dev.granted) check(d.disabled && d.options === 0, `#${d.id} before permission: ${JSON.stringify(d)}`);
      else check(d.options >= 1, `#${d.id} with permission has no option: ${JSON.stringify(d)}`);
    }
    metrics.contractIds = IDS.length;
    metrics.contractHooks = Object.keys(HOOKS).length;
  });

  // ------------------------------------------------------------------ landmarks
  await step('landmarks', async () => {
    const snap = await page.locator('body').ariaSnapshot();
    for (const role of ['banner', 'main']) {
      check(new RegExp(`^\\s*- ${role}\\b`, 'm').test(snap), `accessibility snapshot lacks ${role}`);
      check(await page.getByRole(role).count() === 1, `${role} count ≠ 1`);
    }
    // The host page has no footer: no contentinfo landmark (DESIGN C.7).
    check(!/^\s*- contentinfo\b/m.test(snap), 'accessibility snapshot has a contentinfo landmark');
    check(await page.getByRole('contentinfo').count() === 0, 'contentinfo count ≠ 0');
  });

  // ------------------------------------------------------------------ routing
  await step('routing', async () => {
    for (const view of ['play', 'footswitch', 'bench', 'library']) {
      await selectView(page, view).catch((e) => check(false, `${view}: ${String(e?.message ?? e).split('\n')[0]}`));
      const s = await page.evaluate(() => ({
        visible: ['library', 'play', 'footswitch', 'bench'].filter((id) => !document.getElementById(id).hidden),
        active: document.getElementById('session-views').active,
        focus: document.activeElement?.id,
        hash: location.hash,
        title: document.title,
      }));
      check(JSON.stringify(s.visible) === JSON.stringify([view]), `${view}: visible views ${s.visible}`);
      check(s.active === view, `${view}: #session-views.active ${JSON.stringify(s.active)}`);
      check(s.focus === `${view}-title`, `${view}: focus on ${s.focus}`);
      check(s.hash === `#session/${view}`, `${view}: hash ${s.hash}`);
      check(s.title === `${VIEW_LABELS[view]}${SITE_TITLE}`, `${view}: title ${s.title}`);
    }
    // Play layout (DESIGN G.1 rule 5): a wa-flank whose right column is fixed and drops below when Transport would
    // get less than 55 % of the row.
    await go('play');
    const boxes = {};
    for (const w of [1280, 600]) {
      await page.setViewportSize({ width: w, height: 900 });
      boxes[w] = await page.evaluate(() => ['play-left', 'play-right'].map((id) => {
        const r = document.getElementById(id).getBoundingClientRect();
        return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width) };
      }));
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    const [l1280, r1280] = boxes[1280];
    const ratio = l1280.w / r1280.w;
    metrics.playColumnRatio1280 = Math.round(ratio * 1000) / 1000;
    metrics.playColumns = boxes;
    check(ratio > 1.1 && r1280.x > l1280.x && r1280.y === l1280.y && l1280.w > 0 && r1280.w > 0,
      `#play-main at 1280 px: ${JSON.stringify(boxes[1280])} (want two columns, the left one wider)`);
    const [l600, r600] = boxes[600];
    check(l600.x === r600.x && l600.w === r600.w && r600.y > l600.y && l600.w > 0,
      `#play-main at 600 px: ${JSON.stringify(boxes[600])} (want stacked)`);
    await go('library');
  });

  // ------------------------------------------------------------------ mount (DESIGN L row 13)
  await step('mount', async () => {
    // A second load of the same page: the kit and Session's modules come from the cache, so this is the warm case.
    await openApp(page);
    const m = await page.evaluate(() => {
      const app = document.getElementById('app');
      const preload = (app.dataset.waPreload ?? '').split(/\s+/).filter(Boolean);
      return {
        preload: preload.length,
        undefinedTags: preload.filter((t) => !customElements.get(t)),
        tooltip: Boolean(customElements.get('wa-tooltip')),
        mountMs: performance.getEntriesByName('session-mount', 'measure')[0]?.duration ?? null,
        notDefined: document.querySelectorAll('#app :not(:defined), #session-overlays :not(:defined)').length,
      };
    });
    metrics.warmMountMs = m.mountMs === null ? null : Math.round(m.mountMs);
    check(m.tooltip, 'wa-tooltip is not defined after the mount (data-wa-preload on the late-added #app was not honoured)');
    check(m.preload === 12 && m.undefinedTags.length === 0, `preload tags not defined: ${JSON.stringify(m)}`);
    check(m.notDefined === 0, `${m.notDefined} undefined elements after the mount`);
    // mountSession() gives up waiting after 2 s; a warm mount near that means a tag never became defined.
    check(m.mountMs !== null && m.mountMs < 1500, `warm mountSession() took ${m.mountMs} ms`);
  });

  // ------------------------------------------------------------------ adapter (DESIGN L row 4)
  await step('adapter: inner ARIA survives a re-render', async () => {
    await page.evaluate(async () => {
      const wa = await import('/js/ui/wa.js');
      const b = document.createElement('wa-button');
      b.id = 'spec-button';
      b.textContent = 'Spec button';
      b.setAttribute('data-aria-keyshortcuts', 'Space');
      const box = document.createElement('div');
      box.id = 'spec-adapter';
      box.append(b);
      document.getElementById('library').append(box);
      wa.applyInnerAria(box);
      await wa.setPressed(b, true);
      await wa.setInnerAria(b, { 'aria-description': 'Spec description' });
    });
    const read = async () => [await innerAttr(page, '#spec-button', 'aria-pressed'), await innerAttr(page, '#spec-button', 'aria-description'),
      await innerAttr(page, '#spec-button', 'aria-keyshortcuts')];
    const first = await read();
    check(JSON.stringify(first) === '["true","Spec description","Space"]', `inner ARIA after setting: ${JSON.stringify(first)}`);
    const look = await page.evaluate(() => [document.getElementById('spec-button').variant, document.getElementById('spec-button').appearance]);
    check(JSON.stringify(look) === '["brand","accent"]', `setPressed look: ${look}`);
    // Re-renders: a changed size, then a link (the inner <button> becomes an <a>) and back to a button.
    const kinds = await page.evaluate(async () => {
      const b = document.getElementById('spec-button');
      const inner = () => b.shadowRoot.querySelector('button, a');
      const before = inner();
      const out = [before.localName];
      b.size = 's';
      b.loading = true;
      await b.updateComplete;
      b.loading = false;
      b.href = 'https://example.org/';
      await b.updateComplete;
      await new Promise((r) => setTimeout(r, 50));
      out.push(inner().localName, inner().getAttribute('aria-pressed'));
      b.href = '';
      await b.updateComplete;
      await new Promise((r) => setTimeout(r, 50));
      out.push(inner().localName, inner() === before ? 'same node' : 'new node');
      return out;
    });
    metrics.innerAriaRerender = kinds;
    check(kinds[1] === 'a' && kinds[2] === 'true', `as a link the inner control lost aria-pressed: ${JSON.stringify(kinds)}`);
    const again = await read();
    check(JSON.stringify(again) === '["true","Spec description","Space"]', `inner ARIA after re-renders: ${JSON.stringify(again)} (${JSON.stringify(kinds)})`);
    await page.evaluate(async () => {
      const wa = await import('/js/ui/wa.js');
      const b = document.getElementById('spec-button');
      await wa.setPressed(b, false);
      await wa.setInnerAria(b, { 'aria-description': null });
    });
    const off = await read();
    check(JSON.stringify(off) === '["false",null,"Space"]', `inner ARIA after switching off: ${JSON.stringify(off)}`);
    // setOptions against the real select: options replaced, value shown, unchanged items not rewritten.
    const opts = await page.evaluate(async () => {
      const wa = await import('/js/ui/wa.js');
      const sel = document.createElement('wa-select');
      sel.id = 'spec-select';
      sel.setAttribute('label', 'Spec select');
      document.getElementById('spec-adapter').append(sel);
      await customElements.whenDefined('wa-select');
      const items = [{ value: '', label: 'None' }, { value: 'a', label: 'A' }, { value: 'b', label: 'B' }];
      const first = await wa.setOptions(sel, items, 'b');
      const firstNode = sel.querySelector('wa-option');
      const second = await wa.setOptions(sel, items, '');
      await sel.updateComplete;
      return { first, second, kept: sel.querySelector('wa-option') === firstNode, count: sel.querySelectorAll('wa-option').length,
        shown: sel.shadowRoot.querySelector('input')?.value ?? null, read: wa.readControl(sel) };
    });
    check(opts.first === 'b' && opts.second === '' && opts.kept && opts.count === 3 && opts.read === '', `setOptions: ${JSON.stringify(opts)}`);
    check(opts.shown === 'None', `the select does not show the option of the empty value: ${JSON.stringify(opts.shown)}`);
    await page.evaluate(() => document.getElementById('spec-adapter').remove());
  });

  // ------------------------------------------------------------------ settings dialog
  await step('settings dialog', async () => {
    const QUANTIZE = '#settings-form wa-radio-group[name="nextQuantize"]';
    const XFADE = '#settings-form wa-number-input[name="defaultXfadeMs"]';
    const open = async () => {
      await page.click('#open-settings');
      await dialogShown(page, 'settings');
    };
    const setting = (key) => page.evaluate((k) => window.__session.settings.get(k), key);
    // The full run shares one profile, and play.spec leaves the count-in default at 2 bars; the listbox check
    // below needs the stored default to be 1 so that picking 2 is a change.
    await page.evaluate(() => window.__session.settings.set('countInBars', 1));

    // Opens from the button and loads the stored values; Esc dismisses with no choice.
    await open();
    const loaded = await page.evaluate(() => {
      const f = document.getElementById('settings-form');
      const v = (name) => f.querySelector(`[name="${name}"]`);
      return {
        label: document.getElementById('settings').label,
        choice: document.getElementById('settings').dataset.choice,
        quantize: v('nextQuantize').value, policy: v('modelPolicy').value, instrument: v('instrument').value,
        sink: v('sinkId').value, click: v('clickVolume').value, render: v('renderSize').value,
        countIn: v('countIn').checked, bars: v('countInBars').value, vamp: v('vampBars').value, xfade: v('defaultXfadeMs').value,
        readout: v('clickVolume').shadowRoot.querySelector('[role="slider"]').getAttribute('aria-valuetext'),
        want: window.__session.settings.snapshot(),
      };
    });
    const w = loaded.want;
    check(loaded.label === 'Settings' && loaded.choice === '', `Settings label/choice: ${JSON.stringify([loaded.label, loaded.choice])}`);
    check(loaded.quantize === w.nextQuantize && loaded.policy === w.modelPolicy && loaded.instrument === w.instrument
      && loaded.sink === w.sinkId && Number(loaded.click) === w.clickVolume && String(loaded.render) === String(w.renderSize)
      && loaded.countIn === w.countIn && String(loaded.bars) === String(w.countInBars) && String(loaded.vamp) === String(w.vampBars)
      && Number(loaded.xfade) === w.defaultXfadeMs, `the form does not show the stored settings: ${JSON.stringify(loaded)}`);
    check(loaded.readout === `${Math.round(w.clickVolume * 100)}%`, `click volume readout ${loaded.readout}`);
    await page.keyboard.press('Escape');
    check(await dialogHidden(page, 'settings') === '', 'Esc: a choice was reported');

    // A press on the backdrop dismisses (light-dismiss).
    await open();
    await page.mouse.click(8, 8);
    check(await dialogHidden(page, 'settings') === '', 'backdrop press: a choice was reported');

    // A click inside the dialog does not close it; the header's close button dismisses.
    await open();
    await page.click('#settings-form h3');
    await sleep(500);
    check(await page.evaluate(() => document.getElementById('settings').open), 'a click inside Settings closed it');
    await page.click('#settings wa-button[part~="close-button"]');
    check(await dialogHidden(page, 'settings') === '', 'close button: a choice was reported');

    // Save persists a radio setting.
    await open();
    await setChecked(page, `${QUANTIZE} wa-radio[value="phrase"]`, true);
    check(await choose(page, 'settings', 'save') === 'save', 'Save: the choice is not "save"');
    const saved = await page.evaluate(() => ({
      setting: window.__session.settings.get('nextQuantize'),
      stored: JSON.parse(localStorage.getItem('session.settings.v1') ?? '{}').nextQuantize,
    }));
    check(saved.setting === 'phrase' && saved.stored === 'phrase', `Save persisted ${JSON.stringify(saved)}`);

    // Save, reopen, Esc → nothing saved (the choice was reset when the dialog opened).
    await open();
    check(await page.evaluate(() => document.getElementById('settings').dataset.choice) === '', 'reopen: the choice was not reset');
    check(await valueOf(page, QUANTIZE) === 'phrase', 'reopened form does not show the saved value');
    await setChecked(page, `${QUANTIZE} wa-radio[value="bar"]`, true);
    await typeInto(page, XFADE, '120');
    await page.keyboard.press('Escape');
    check(await dialogHidden(page, 'settings') === '', 'Esc after Save: a choice was reported');
    const after = await page.evaluate(() => ({
      setting: window.__session.settings.get('nextQuantize'),
      xfade: window.__session.settings.get('defaultXfadeMs'),
      stored: JSON.parse(localStorage.getItem('session.settings.v1') ?? '{}').nextQuantize,
    }));
    check(after.setting === 'phrase' && after.xfade === 30 && after.stored === 'phrase',
      `Esc after Save saved something: ${JSON.stringify(after)}`);

    // Cancel discards; the next open shows the stored values again.
    await open();
    check(await valueOf(page, QUANTIZE) === 'phrase', 'form not reloaded on open');
    check(String(await valueOf(page, XFADE)) === '30', 'xfade field not reloaded on open');
    await setChecked(page, `${QUANTIZE} wa-radio[value="bar"]`, true);
    check(await choose(page, 'settings', 'cancel') === 'cancel', 'Cancel: the choice is not "cancel"');
    check(await setting('nextQuantize') === 'phrase', 'Cancel saved');

    // A select inside the dialog fires its own show and hide events: picking through the listbox must not
    // close Settings or be taken for a choice.
    await open();
    await chooseOption(page, '#default-count-in-bars', '2');
    await sleep(400);
    const afterPick = await page.evaluate(() => {
      const d = document.getElementById('settings');
      return { open: d.open, choice: d.dataset.choice, bars: document.getElementById('default-count-in-bars').value };
    });
    check(afterPick.open && afterPick.choice === '' && afterPick.bars === '2', `after a listbox pick: ${JSON.stringify(afterPick)}`);
    await toggleDetails(page, '#settings-form wa-details[summary="Storage"]', true);
    await toggleDetails(page, '#settings-form wa-details[summary="Storage"]', false);
    check(await page.evaluate(() => document.getElementById('settings').open), 'closing the Storage details closed Settings');
    check(await choose(page, 'settings', 'cancel') === 'cancel', 'Cancel after the listbox pick');
    check(await setting('countInBars') === 1, 'a cancelled listbox pick was saved');

    // Save validates: an out-of-range crossfade keeps the dialog open and saves nothing.
    await open();
    await typeInto(page, XFADE, '500');
    await page.click('#settings wa-button[data-choice="save"]');
    await sleep(600);
    const invalid = await page.evaluate(() => ({
      open: document.getElementById('settings').open,
      valid: document.querySelector('#settings-form [name="defaultXfadeMs"]').checkValidity(),
      xfade: window.__session.settings.get('defaultXfadeMs'),
    }));
    check(invalid.open && !invalid.valid && invalid.xfade === 30, `Save with a crossfade of 500: ${JSON.stringify(invalid)}`);

    // Enter in a number field saves.
    await typeInto(page, XFADE, '60');
    await page.press(`${XFADE} input`, 'Enter');
    check(await dialogHidden(page, 'settings') === 'save', 'Enter in the number field: the choice is not "save"');
    check(await setting('defaultXfadeMs') === 60, 'Enter did not save');

    // Enter on a switch is the switch's own key: it does not save or close.
    await open();
    await toggleDetails(page, '#settings-form wa-details[summary="Advanced"]', true);
    await page.focus('#settings-form wa-switch[name="debugOverlay"]');
    await page.keyboard.press('Enter');
    await sleep(400);
    check(await page.evaluate(() => document.getElementById('settings').open), 'Enter on a switch closed Settings');
    await page.keyboard.press('Escape');
    await dialogHidden(page, 'settings');
    check(await setting('debugOverlay') === false, 'Enter on a switch, then Esc, saved the overlay setting');

    // Persistence across a reload; the reload returns to the same tab and view.
    const t0 = Date.now();
    await page.reload();
    await page.waitForFunction(() => window.__session?.ready, null, { timeout: 30000 });
    await page.evaluate(() => window.__session.ready);
    await page.waitForFunction(() => !document.querySelector('#app :not(:defined), #session-overlays :not(:defined)'), null, { timeout: 30000 });
    metrics.reloadBootMs = Date.now() - t0;
    const reloaded = await page.evaluate(() => ({
      gate: Boolean(document.getElementById('gate')),
      view: document.getElementById('library').hidden ? null : 'library',
      quantize: window.__session.settings.get('nextQuantize'),
      xfade: window.__session.settings.get('defaultXfadeMs'),
    }));
    check(!reloaded.gate, 'after reload the gate shows (one-tab lock not released?)');
    check(reloaded.view === 'library' && reloaded.quantize === 'phrase' && reloaded.xfade === 60, `after reload: ${JSON.stringify(reloaded)}`);
    // Restore the defaults for later runs on this profile.
    await page.evaluate(() => {
      window.__session.settings.set('nextQuantize', 'bar');
      window.__session.settings.set('defaultXfadeMs', 30);
    });
  });

  // ------------------------------------------------------------------ settings: clear the stem cache
  await step('settings: clear the stem cache', async () => {
    // Stand-in services record the calls (the real song store would clear this profile's OPFS).
    await page.evaluate(() => {
      window.__realServices = { songs: window.__session.services.songs, importer: window.__session.services.importer };
      window.__calls = [];
      window.__session.services.importer = { cancelAll: async () => { window.__calls.push('cancelAll'); } };
      window.__session.services.songs = { clearAll: async () => { window.__calls.push('clearAll'); } };
    });
    const clear = async () => {
      await page.click('#open-settings');
      await dialogShown(page, 'settings');
      // The Storage details keeps its state between openings: toggleDetails opens it only when it is closed.
      await toggleDetails(page, '#settings-form wa-details[summary="Storage"]', true);
      await page.click('#settings-form wa-button[data-action="clear-cache"]');
      await dialogShown(page, 'confirm-dialog');
      return page.evaluate(() => ({
        settingsOpen: document.getElementById('settings').open,
        focus: document.activeElement?.dataset?.choice ?? document.activeElement?.localName,
        title: document.getElementById('confirm-dialog').label,
        okVariant: document.querySelector('#confirm-dialog wa-button[data-choice="ok"]').variant,
        description: document.getElementById('confirm-dialog').shadowRoot.querySelector('dialog').getAttribute('aria-description'),
        body: document.getElementById('confirm-body').textContent,
      }));
    };
    const first = await clear();
    check(Boolean(first.body) && first.description === first.body, `the confirmation does not describe itself with its body: ${JSON.stringify(first)}`);
    check(!first.settingsOpen, 'Settings still open behind the confirmation');
    check(first.focus === 'cancel', `danger confirmation focuses ${first.focus}, not Cancel`);
    check(first.okVariant === 'danger', `danger confirmation: OK is ${first.okVariant}`);
    check(first.title === 'Clear the stem cache?', `confirmation title ${first.title}`);
    await page.keyboard.press('Escape');
    await dialogHidden(page, 'confirm-dialog');
    check((await page.evaluate(() => window.__calls.length)) === 0, 'Esc on the confirmation still cleared');
    await clear();
    await choose(page, 'confirm-dialog', 'ok');
    await page.waitForFunction(() => window.__calls.length >= 2, null, { timeout: 5000 });
    await page.waitForFunction(() => document.getElementById('announcer').textContent === 'Stem cache cleared.', null, { timeout: 3000 })
      .catch(() => {});
    const r = await page.evaluate(() => ({ calls: window.__calls, said: document.getElementById('announcer').textContent }));
    check(JSON.stringify(r.calls) === '["cancelAll","clearAll"]', `clear-cache calls ${JSON.stringify(r.calls)}`);
    check(r.said === 'Stem cache cleared.', `announcement ${JSON.stringify(r.said)}`);
    // A refused clear (SongStore.clearAll resolves {ok: false, reason: 'busy'}) is an alert, not "cleared".
    await page.evaluate(() => {
      window.__calls = [];
      document.getElementById('announcer').textContent = '';
      window.__session.services.songs = { clearAll: async () => { window.__calls.push('clearAll'); return { ok: false, reason: 'busy', removed: 0 }; } };
    });
    await clear();
    await choose(page, 'confirm-dialog', 'ok');
    await page.waitForFunction(() => /stem cache was not cleared/.test(document.getElementById('alerts').textContent), null, { timeout: 5000 })
      .catch(() => {});
    const busy = await page.evaluate(() => ({
      calls: window.__calls,
      said: document.getElementById('announcer').textContent,
      alert: document.getElementById('alerts').textContent,
    }));
    check(JSON.stringify(busy.calls) === '["cancelAll","clearAll"]', `busy clear-cache calls ${JSON.stringify(busy.calls)}`);
    check(busy.said !== 'Stem cache cleared.', 'a refused clear announced "Stem cache cleared."');
    check(/stem cache was not cleared/.test(busy.alert), `no alert for a refused clear: ${JSON.stringify(busy.alert.slice(0, 120))}`);
    await page.evaluate(() => {
      for (const b of document.querySelectorAll('#alerts wa-button[data-action="dismiss-alert"]')) b.click();
    });
    await page.evaluate(() => {
      Object.assign(window.__session.services, window.__realServices);
      for (const [k, v] of Object.entries(window.__realServices)) if (v === undefined) delete window.__session.services[k];
    });
    await dialogHidden(page, 'confirm-dialog');
  });

  // ------------------------------------------------------------------ settings: a reload-only setting
  await step('settings: reload-only setting', async () => {
    const RENDER = '#settings-form wa-radio-group[name="renderSize"]';
    const reloadHidden = () => page.evaluate(() => {
      const b = document.querySelector('#settings-form wa-button[data-action="reload"]');
      return b.hidden && getComputedStyle(b).display === 'none';
    });
    await page.click('#open-settings');
    await dialogShown(page, 'settings');
    await toggleDetails(page, '#settings-form wa-details[summary="Advanced"]', true);
    check(await reloadHidden(), 'Reload now shows before anything changed');
    await setChecked(page, `${RENDER} wa-radio[value="64"]`, true);
    await page.click('#settings wa-button[data-choice="save"]');
    await dialogShown(page, 'confirm-dialog');
    const offer = await page.evaluate(() => [document.getElementById('confirm-dialog').label,
      document.getElementById('confirm-body').textContent,
      document.querySelector('#confirm-dialog wa-button[data-choice="ok"]').textContent.trim(),
      document.querySelector('#confirm-dialog wa-button[data-choice="cancel"]').textContent.trim(),
      document.querySelector('#confirm-dialog wa-button[data-choice="ok"]').variant]);
    check(JSON.stringify(offer) === JSON.stringify(['Reload the page now?',
      'The new audio block size applies after a reload. Playback stops, and the Signal Chain and Mixer tabs start empty again.',
      'Reload now', 'Later', 'brand']), `reload offer ${JSON.stringify(offer)}`);
    check((await page.evaluate(() => window.__session.settings.get('renderSize'))) === 64, 'renderSize not saved as 64');
    await choose(page, 'confirm-dialog', 'cancel'); // "Later"
    await page.click('#open-settings');
    await dialogShown(page, 'settings');
    check(!(await reloadHidden()), 'Reload now hidden while a reload is pending');
    await setChecked(page, `${RENDER} wa-radio[value="default"]`, true);
    await choose(page, 'settings', 'save');
    await sleep(300);
    const after = await page.evaluate(() => ({
      size: window.__session.settings.get('renderSize'),
      confirm: document.getElementById('confirm-dialog').open,
      hidden: document.querySelector('#settings-form wa-button[data-action="reload"]').hidden,
    }));
    check(after.size === 'default' && !after.confirm && after.hidden, `back to default: ${JSON.stringify(after)}`);
  });

  // ------------------------------------------------------------------ confirmDialog
  await step('confirmDialog', async () => {
    const ask = async (name) => {
      await page.evaluate((n) => import('/js/ui/modal.js').then((m) => {
        window[n] = m.confirmDialog({ title: `Title ${n}`, body: `Body ${n}`, confirmLabel: 'Do it' });
      }), name);
      // A question asked while another dialog shows replaces it: wait for this question's own title.
      await page.waitForFunction((n) => document.getElementById('confirm-dialog').label === `Title ${n}`, name, { timeout: 5000 });
      await dialogShown(page, 'confirm-dialog');
      const texts = await page.evaluate(() => [document.getElementById('confirm-dialog').label,
        document.getElementById('confirm-body').textContent,
        document.querySelector('#confirm-dialog wa-button[data-choice="ok"]').textContent.trim(),
        document.activeElement?.dataset?.choice ?? document.activeElement?.localName]);
      check(JSON.stringify(texts) === JSON.stringify([`Title ${name}`, `Body ${name}`, 'Do it', 'ok']), `confirm texts and focus ${texts}`);
    };
    // Settled value of a confirmDialog promise, or 'pending' if it has not settled within 5 s.
    const result = (name) => page.evaluate((n) => Promise.race([window[n], new Promise((r) => setTimeout(() => r('pending'), 5000))]), name);
    const choice = () => page.evaluate(() => document.getElementById('confirm-dialog').dataset.choice);

    await ask('c1');
    await page.keyboard.press('Escape');
    check(await result('c1') === false, 'Esc did not resolve false');

    await ask('c2');
    await page.click('#confirm-dialog wa-button[data-choice="ok"]');
    check(await result('c2') === true, 'OK did not resolve true');
    check(await choice() === 'ok', 'OK: the choice is not "ok"');

    await ask('c3');
    check(await choice() === '', 'the choice was not reset on open');
    await page.keyboard.press('Escape');
    check(await result('c3') === false, 'OK, then a second dialog closed with Esc did not resolve false');

    await ask('c4');
    await page.click('#confirm-dialog wa-button[data-choice="cancel"]');
    check(await result('c4') === false, 'Cancel did not resolve false');

    await ask('c5');
    await page.mouse.click(8, 8);
    check(await result('c5') === false, 'a backdrop press did not resolve false');
    await dialogHidden(page, 'confirm-dialog');

    await ask('c7');
    await page.click('#confirm-dialog wa-button[part~="close-button"]');
    check(await result('c7') === false, 'the close button did not resolve false');
    await dialogHidden(page, 'confirm-dialog');

    // Enter on the focused OK button confirms.
    await ask('c8');
    await page.keyboard.press('Enter');
    check(await result('c8') === true, 'Enter on the focused OK button did not resolve true');
    await dialogHidden(page, 'confirm-dialog');

    // A newer question replaces the one on screen, which resolves false.
    await ask('c9');
    await ask('c10');
    check(await result('c9') === false, 'a replaced question did not resolve false');
    await page.click('#confirm-dialog wa-button[data-choice="ok"]');
    check(await result('c10') === true, 'the replacing question did not resolve true');
    await dialogHidden(page, 'confirm-dialog');

    // Modals never nest: confirm opened while Settings is open closes Settings first.
    await page.click('#open-settings');
    await dialogShown(page, 'settings');
    await ask('c6');
    const both = await page.evaluate(() => [document.getElementById('settings').open, document.getElementById('confirm-dialog').open]);
    check(JSON.stringify(both) === '[false,true]', `nested modals: settings/confirm open = ${both}`);
    await page.click('#confirm-dialog wa-button[data-choice="ok"]');
    check(await result('c6') === true, 'c6');
    await dialogHidden(page, 'confirm-dialog');
  });

  // ------------------------------------------------------------------ shortcuts
  await step('shortcuts', async () => {
    await page.evaluate(() => {
      window.__cmds = [];
      window.__session.bus.addEventListener('command', (e) => window.__cmds.push(e.detail.command));
      window.__clicks = 0;
      document.getElementById('open-settings').addEventListener('click', () => { window.__clicks++; });
      // Bubble-phase keyup observer: shortcuts.js swallows (preventDefault) the keyup of a Space it handled.
      window.__spaceUps = [];
      window.addEventListener('keyup', (e) => { if (e.code === 'Space') window.__spaceUps.push(e.defaultPrevented); });
    });
    const cmds = () => page.evaluate(() => window.__cmds.splice(0));

    // Settings button focused + Space: the button clicks once, no command.
    await page.focus('#open-settings');
    await page.keyboard.press('Space');
    await sleep(600);
    const btn = await page.evaluate(() => ({ clicks: window.__clicks, open: document.getElementById('settings').open }));
    const c1 = await cmds();
    check(c1.length === 0, `Space on the Settings button emitted ${c1}`);
    check(btn.clicks === 1 && btn.open, `Space on the Settings button: ${JSON.stringify(btn)}`);
    metrics.spaceOnButtonClicks = btn.clicks;
    const upsOnButton = await page.evaluate(() => window.__spaceUps.splice(0));
    check(JSON.stringify(upsOnButton) === '[false]', `keyup of Space on the button was prevented: ${JSON.stringify(upsOnButton)}`);
    await page.keyboard.press('Escape');
    await dialogHidden(page, 'settings');

    // Space on a focused wa-switch toggles it; Space, Home and End on a focused wa-slider are the slider's.
    // No command either way (DESIGN L row 3). The views are not converted yet, so the two controls are made here.
    await page.evaluate(async () => {
      const box = document.createElement('div');
      box.id = 'spec-controls';
      const sw = document.createElement('wa-switch');
      sw.id = 'spec-switch';
      sw.textContent = 'Spec switch';
      const sl = document.createElement('wa-slider');
      sl.id = 'spec-slider';
      for (const [k, v] of Object.entries({ label: 'Spec slider', min: '0', max: '10', step: '1', value: '5' })) sl.setAttribute(k, v);
      box.append(sw, sl);
      document.getElementById('library').append(box);
      await Promise.all([customElements.whenDefined('wa-switch'), customElements.whenDefined('wa-slider')]);
      await Promise.all([sw.updateComplete, sl.updateComplete]);
    });
    await page.focus('#spec-switch');
    await page.keyboard.press('Space');
    await sleep(200);
    const sw = await page.evaluate(() => document.getElementById('spec-switch').checked);
    const cSwitch = await cmds();
    check(sw === true, 'Space did not toggle the focused wa-switch');
    check(cSwitch.length === 0, `Space on a wa-switch emitted ${cSwitch}`);
    // The slider's focusable part is the element with role=slider inside it (the host does not delegate focus).
    await page.focus('#spec-slider [role="slider"]');
    await page.keyboard.press('Space');
    await page.keyboard.press('Home');
    await sleep(200);
    const slHome = await valueOf(page, '#spec-slider');
    await page.keyboard.press('End');
    await sleep(200);
    const slEnd = await valueOf(page, '#spec-slider');
    const cSlider = await cmds();
    check(slHome === 0 && slEnd === 10, `Home and End on a wa-slider: ${slHome}, ${slEnd} (expected 0, 10)`);
    check(cSlider.length === 0, `Space, Home and End on a wa-slider emitted ${cSlider}`);
    // [ on the slider is still a shortcut: only the keys a control uses itself are left to it.
    await page.keyboard.press('BracketLeft');
    check(JSON.stringify(await cmds()) === '["tempo-down"]', 'a shortcut key on a focused wa-slider emitted nothing');
    metrics.spaceOnSwitch = sw;
    await page.evaluate(() => { window.__spaceUps.splice(0); document.getElementById('spec-controls').remove(); });

    // A cue key while the theme menu is open does nothing; after it closes the key is a cue again.
    const cueProbe = await page.evaluate(() => {
      window.__cues = [];
      window.__session.bus.addEventListener('cue', (e) => window.__cues.push(`${e.detail.cue}:${e.detail.phase}`));
      return Boolean(window.__session.services.footswitch?.manager?.isBound('keyboard', 'key:PageDown', 'keyboard'));
    });
    if (check(cueProbe, 'PageDown is not bound to a cue (default bindings expected)')) {
      await go('footswitch'); // with no song open, cue keys are claimed on this view only
      await page.click('#theme-dropdown > wa-button[slot="trigger"]');
      await page.waitForFunction(() => document.getElementById('theme-dropdown').open === true, null, { timeout: 5000 });
      await page.keyboard.press('PageDown');
      await page.keyboard.press('KeyL');
      await sleep(300);
      const inMenu = await page.evaluate(() => ({ cues: window.__cues.splice(0), cmds: window.__cmds.splice(0) }));
      check(inMenu.cues.length === 0 && inMenu.cmds.length === 0, `keys in the open theme menu: ${JSON.stringify(inMenu)}`);
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => document.getElementById('theme-dropdown').open === false, null, { timeout: 5000 });
      await page.evaluate(() => document.activeElement?.blur());
      await page.keyboard.press('PageDown');
      await sleep(300);
      const afterMenu = await page.evaluate(() => window.__cues.splice(0));
      check(afterMenu.length > 0, 'PageDown after the theme menu closed fired no cue (the check above proves nothing)');
      await go('library');
    }
    await cmds();

    // Space on <body>: one play-pause, no scroll. A tall spacer makes the page scrollable.
    await page.setViewportSize({ width: 1280, height: 400 });
    await page.evaluate(() => {
      const spacer = document.createElement('div');
      spacer.id = 'spec-spacer';
      spacer.style.blockSize = '3000px';
      document.getElementById('library').append(spacer);
      window.scrollTo(0, 0);
      document.activeElement?.blur();
    });
    const focus = await page.evaluate(() => document.activeElement === document.body);
    check(focus, 'focus is not on <body>');
    await page.keyboard.press('Space');
    await sleep(300);
    const c2 = await cmds();
    const scrollY = await page.evaluate(() => window.scrollY);
    check(JSON.stringify(c2) === '["play-pause"]', `Space on body emitted ${JSON.stringify(c2)}`);
    const upsOnBody = await page.evaluate(() => window.__spaceUps.splice(0));
    check(JSON.stringify(upsOnBody) === '[true]', `keyup of Space on body not swallowed: ${JSON.stringify(upsOnBody)}`);
    check(scrollY === 0, `Space on body scrolled to ${scrollY}`);
    metrics.spaceOnBodyScrollY = scrollY;
    // The keyup of a handled Space is swallowed: focus moving to a button between keydown and keyup must
    // not make that button click.
    await page.evaluate(() => { window.scrollTo(0, 0); document.activeElement?.blur(); });
    await page.keyboard.down('Space');
    await page.focus('#open-settings');
    await page.keyboard.up('Space');
    await sleep(600);
    const swallowed = await page.evaluate(() => ({ clicks: window.__clicks, open: document.getElementById('settings').open }));
    const ups = await page.evaluate(() => window.__spaceUps.splice(0));
    check(JSON.stringify(ups) === '[true]', `keyup of a handled Space not swallowed (defaultPrevented: ${JSON.stringify(ups)})`);
    check(swallowed.clicks === 1 && !swallowed.open, `keyup of a handled Space clicked a button: ${JSON.stringify(swallowed)}`);
    check(JSON.stringify(await cmds()) === '["play-pause"]', 'Space keydown before the focus move did not emit play-pause');
    if (swallowed.open) {
      await page.keyboard.press('Escape');
      await dialogHidden(page, 'settings');
    }
    await page.evaluate(() => { window.scrollTo(0, 0); document.activeElement?.blur(); });
    // Control: a key the shell does not handle does scroll this page. (ArrowDown: PageDown is the
    // footswitch's default Next cue once N1 is installed, which claims it, §11.4.)
    await page.keyboard.press('ArrowDown');
    await sleep(300);
    const scrolled = await page.evaluate(() => window.scrollY);
    check(scrolled > 0, `control: ArrowDown did not scroll (${scrolled}), so the no-scroll check proves nothing`);
    metrics.arrowDownScrollY = scrolled;
    check((await cmds()).length === 0, 'ArrowDown emitted a command');

    // Other keys on body, Shift variants, modifiers, repeat.
    await page.evaluate(() => window.scrollTo(0, 0));
    for (const k of ['Home', 'KeyL', 'BracketLeft', 'Shift+BracketLeft', 'BracketRight', 'Shift+BracketRight', 'KeyC', 'KeyM', 'KeyF']) {
      await page.keyboard.press(k);
    }
    await page.keyboard.press('Control+KeyL');
    await page.keyboard.press('Alt+KeyM');
    await page.keyboard.press('Meta+KeyF');
    const c3 = await cmds();
    check(JSON.stringify(c3) === JSON.stringify(['to-start', 'loop-section', 'tempo-down', 'tempo-down-5', 'tempo-up',
      'tempo-up-5', 'count-in-toggle', 'guide-toggle', 'follow-toggle']), `keys on body: ${JSON.stringify(c3)}`);
    await page.keyboard.down('KeyL');
    await page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyL', key: 'l', repeat: true, bubbles: true })));
    await page.keyboard.up('KeyL');
    check(JSON.stringify(await cmds()) === '["loop-section"]', 'auto-repeat was not ignored');
    // A held Space: its auto-repeats emit nothing but are preventDefault()ed (no page scroll), and the
    // keyup after them is still swallowed.
    await page.evaluate(() => { window.scrollTo(0, 0); document.activeElement?.blur(); window.__spaceUps.splice(0); });
    await page.keyboard.down('Space');
    const repeatsPrevented = await page.evaluate(() => [1, 2].map(() => !document.body.dispatchEvent(
      new KeyboardEvent('keydown', { code: 'Space', key: ' ', repeat: true, bubbles: true, cancelable: true }))));
    await page.keyboard.up('Space');
    check(JSON.stringify(repeatsPrevented) === '[true,true]', `Space auto-repeats not prevented: ${JSON.stringify(repeatsPrevented)}`);
    check(JSON.stringify(await cmds()) === '["play-pause"]', 'a held Space emitted more than one play-pause');
    const upsAfterRepeat = await page.evaluate(() => window.__spaceUps.splice(0));
    check(JSON.stringify(upsAfterRepeat) === '[true]', `keyup after a held Space not swallowed: ${JSON.stringify(upsAfterRepeat)}`);
    // A key claimed in the capture phase (the footswitch source) is left alone.
    await page.evaluate(() => {
      window.__claim = (e) => { if (e.code === 'KeyM') e.preventDefault(); };
      window.addEventListener('keydown', window.__claim, { capture: true });
    });
    await page.keyboard.press('KeyM');
    await page.evaluate(() => window.removeEventListener('keydown', window.__claim, { capture: true }));
    check((await cmds()).length === 0, 'a defaultPrevented key emitted a command');
    await page.evaluate(() => {
      document.getElementById('spec-spacer').remove();
      window.scrollTo(0, 0);
    });
    await page.setViewportSize({ width: 1280, height: 900 });

    // Home on a focused range: the browser moves the slider, no command. (The Transport card is shown here
    // as S8's mount would.)
    await go('play');
    await page.evaluate(() => { document.getElementById('practice').hidden = false; });
    await page.evaluate(() => { document.getElementById('tempo').value = 120; });
    // A wa-slider host does not take page.focus(); its inner [role="slider"] does.
    await page.focus('#tempo [role="slider"]');
    await page.keyboard.press('Home');
    await sleep(100);
    const tempo = await valueOf(page, '#tempo');
    const c4 = await cmds();
    check(tempo === 50, `Home on #tempo left value ${tempo} (expected the slider to move it to 50)`);
    check(c4.length === 0, `Home on a focused slider emitted ${c4}`);
    metrics.homeOnRangeValue = Number(tempo);
    // Space on a focused switch toggles it and emits nothing; [ on the slider is still a shortcut.
    await page.focus('#count-in');
    const before = await isChecked(page, '#count-in');
    await page.keyboard.press('Space');
    check(await isChecked(page, '#count-in') !== before, 'Space did not toggle the focused switch');
    await page.focus('#tempo [role="slider"]');
    await page.keyboard.press('BracketLeft');
    const c5 = await cmds();
    check(JSON.stringify(c5) === '["tempo-down"]', `keys on focused controls: ${JSON.stringify(c5)}`);
    await page.evaluate(() => {
      const t = document.getElementById('tempo');
      t.value = 100;
      document.getElementById('count-in').checked = false;
      document.getElementById('practice').hidden = true;
    });
    // Typing in a text field emits nothing.
    await go('library');
    await page.evaluate(() => { document.getElementById('library-card').hidden = false; });
    await page.click('#library-filter');
    await page.keyboard.type('lcmf [ ]');
    check((await cmds()).length === 0, 'typing in the search field emitted commands');
    await page.evaluate(() => {
      document.getElementById('library-filter').value = '';
      document.getElementById('library-card').hidden = true;
    });
    // Any open dialog swallows shortcuts.
    await page.click('#open-settings');
    await dialogShown(page, 'settings');
    await page.keyboard.press('KeyL');
    check((await cmds()).length === 0, 'a shortcut fired with Settings open');
    await page.keyboard.press('Escape');
    await dialogHidden(page, 'settings');
  });

  // ------------------------------------------------------------------ errors
  await step('errors', async () => {
    const fire = (detail) => page.evaluate((d) => window.__session.bus.dispatchEvent(new CustomEvent('error', { detail: d })), detail);
    const alertList = () => page.evaluate(() => [...document.querySelectorAll('#alerts > wa-callout[role="alert"]')].map((a) => ({
      message: a.querySelector('[data-field="message"]').textContent,
      count: a.dataset.count,
      badge: a.querySelector('wa-badge[data-field="count"]').textContent,
      badgeShown: getComputedStyle(a.querySelector('wa-badge[data-field="count"]')).display !== 'none',
      detail: a.querySelector('wa-details pre[data-field="detail"]')?.textContent ?? null,
      variant: a.getAttribute('variant'),
    })));
    await fire({ message: 'Spec alert one', fatal: false });
    await fire({ message: 'Spec alert one', fatal: false });
    await fire({ message: 'Spec alert two', detail: 'stack here', fatal: false });
    await page.waitForFunction(() => !document.querySelector('#alerts :not(:defined)'), null, { timeout: 10000 });
    const alerts = await alertList();
    check(alerts.length === 2 && alerts[0].message === 'Spec alert two' && alerts[1].message === 'Spec alert one', `alerts: ${JSON.stringify(alerts)}`);
    check(alerts[1]?.count === '2' && alerts[1]?.badge === '×2' && alerts[1]?.badgeShown, `a repeated alert is not counted: ${JSON.stringify(alerts[1])}`);
    check(alerts[0]?.count === '1' && !alerts[0]?.badgeShown, `a single alert shows a count: ${JSON.stringify(alerts[0])}`);
    check(alerts[0]?.detail === 'stack here' && alerts[1]?.detail === null, `alert details: ${JSON.stringify(alerts)}`);
    check(alerts.every((a) => a.variant === 'danger'), 'an alert is not a danger callout');
    // The newest five stay.
    for (let i = 0; i < 6; i++) await fire({ message: `Spec flood ${i}`, fatal: false });
    const flood = await alertList();
    check(flood.length === 5 && flood[0].message === 'Spec flood 5', `more than five alerts stay: ${JSON.stringify(flood.map((a) => a.message))}`);
    // Dismissing with the keyboard moves the focus to the next alert's button, then to the view heading.
    await page.focus('#alerts > wa-callout:first-child wa-button[data-action="dismiss-alert"]');
    for (let i = 0; i < 4; i++) {
      await page.keyboard.press('Enter');
      await sleep(100);
    }
    const one = await page.evaluate(() => ({
      left: document.querySelectorAll('#alerts > wa-callout').length,
      focus: document.activeElement?.dataset?.action ?? document.activeElement?.id,
    }));
    check(one.left === 1 && one.focus === 'dismiss-alert', `after four dismissals: ${JSON.stringify(one)}`);
    await page.click('#alerts wa-button[data-action="dismiss-alert"]');
    await sleep(100);
    const none = await page.evaluate(() => ({ left: document.querySelectorAll('#alerts > wa-callout').length, focus: document.activeElement?.id }));
    check(none.left === 0 && none.focus === 'library-title', `after the last dismissal: ${JSON.stringify(none)}`);

    // A fatal error opens the dialog; it sits outside the tabs, so it shows on any tab.
    await selectTab(page, 'mixer');
    await fire({ message: 'Spec fatal', detail: new Error('inner'), fatal: true });
    await dialogShown(page, 'error-dialog');
    const fatal = await page.evaluate(() => {
      const d = document.getElementById('error-dialog');
      const inner = d.shadowRoot.querySelector('dialog');
      return {
        label: d.label, body: document.getElementById('error-body').textContent,
        detail: d.querySelector('[data-field="detail"] wa-details pre')?.textContent.split('\n')[0] ?? null,
        visible: inner.checkVisibility() && inner.getBoundingClientRect().width > 100,
        tab: document.getElementById('tabs').active,
        buttons: [...d.querySelectorAll('wa-button[data-choice]')].map((b) => b.textContent.trim()),
        description: inner.getAttribute('aria-description'),
      };
    });
    check(fatal.label === 'Session Musician stopped working' && fatal.body === 'Spec fatal' && fatal.detail === 'Error: inner',
      `error dialog: ${JSON.stringify(fatal)}`);
    check(fatal.description === 'Spec fatal', `the error dialog does not describe itself with the message: ${fatal.description}`);
    check(fatal.visible && fatal.tab === 'mixer', `the error dialog does not show on the Mixer tab: ${JSON.stringify(fatal)}`);
    check(JSON.stringify(fatal.buttons) === '["Close","Reload the page"]', `error dialog buttons: ${fatal.buttons}`);
    // A second fatal error while the dialog is open keeps the first on screen and becomes an alert.
    await fire({ message: 'Spec fatal two', title: 'Other title', fatal: true });
    await sleep(200);
    const second = await page.evaluate(() => ({
      body: document.getElementById('error-body').textContent,
      alerts: [...document.querySelectorAll('#alerts [data-field="message"]')].map((e) => e.textContent),
    }));
    check(second.body === 'Spec fatal' && JSON.stringify(second.alerts) === '["Spec fatal two"]', `second fatal error: ${JSON.stringify(second)}`);
    check(await choose(page, 'error-dialog', 'close') === 'close', 'Close: the choice is not "close"');
    await sleep(300);
    check(await page.evaluate(() => Boolean(window.__session)), 'Close on the error dialog reloaded the page');
    // A title of its own is shown as the dialog's label; Esc dismisses.
    await fire({ message: 'Spec fatal three', title: 'Spec title', fatal: true });
    await dialogShown(page, 'error-dialog');
    check(await page.evaluate(() => document.getElementById('error-dialog').label) === 'Spec title', 'the error title is not the dialog label');
    await page.keyboard.press('Escape');
    check(await dialogHidden(page, 'error-dialog') === '', 'Esc on the error dialog reported a choice');
    await selectTab(page, 'session');
    await page.evaluate(() => {
      for (const b of document.querySelectorAll('#alerts wa-button[data-action="dismiss-alert"]')) b.click();
    });
    check(await page.locator('#alerts > wa-callout').count() === 0, 'alerts not dismissed');
  });

  // ------------------------------------------------------------------ feature modules
  await step('feature modules', async () => {
    const r = await page.evaluate(async () => {
      const { FEATURES } = await import('/js/features.js');
      const status = window.__session.features;
      const preloads = [...document.querySelectorAll('link[rel="modulepreload"]')].map((l) => new URL(l.href).pathname);
      const wanted = ['./app.js', ...FEATURES].map((f) => new URL(f, new URL('/js/app.js', location.href)).pathname);
      return {
        FEATURES, status, preloads, wanted, services: Object.keys(window.__session.services),
        starting: Boolean(document.getElementById('session-loading')),
      };
    });
    check(Object.keys(r.status).length === 18, `feature statuses: ${Object.keys(r.status).length}`);
    for (const f of r.FEATURES) {
      check(r.status[f] === 'loaded', `${f} is ${r.status[f]}`);
    }
    check(JSON.stringify(r.preloads) === JSON.stringify(r.wanted), `module preloads: ${JSON.stringify(r.preloads)}`);
    check(!r.starting, 'the starting line is still there after the views mounted');
    metrics.featuresLoaded = Object.values(r.status).filter((s) => s === 'loaded').length;
    log(`features: ${JSON.stringify(r.status)}; services: ${r.services}`);
  });

  // ------------------------------------------------------------------ broken feature modules (own browser)
  // Feature modules are served through page.route: one whose install throws, one with a syntax error, one
  // answering 500, one answering 404, one whose mount throws, and one that works. Broken ones must log console.error and
  // raise EV.ERROR alerts; the working one must install before any mount runs. This runs in its own
  // browser with its own console check, because broken modules log errors on purpose.
  await step('feature modules: broken', async () => {
    const c = await launch({ consoleCheck: false, contextOptions: { baseURL } });
    const p = c.pages()[0] ?? await c.newPage();
    const consoleErrors = [];
    p.on('console', (m) => { if (m.type() === 'error' || m.type() === 'assert') consoleErrors.push({ text: m.text(), url: m.location()?.url ?? '' }); });
    p.on('pageerror', (e) => consoleErrors.push({ text: `uncaught: ${e.message}`, url: '' }));
    const js = (body) => ({ status: 200, contentType: 'text/javascript', body });
    const routes = {
      '/js/bench/takes.js': js("export function install() { throw new Error('spec: install failed'); }"),
      '/js/nav/improviser.js': js('export const = ;'),
      '/js/ui/bench-view.js': { status: 500, contentType: 'text/plain', body: 'spec: server error' },
      '/js/ui/grid-tools.js': { status: 404, contentType: 'text/plain', body: 'spec: not found' },
      '/js/ui/cues-view.js': js("export function mount() { throw new Error('spec: mount failed'); }"),
      '/js/ui/footswitch-view.js': js(`
        export function install(ctx) { (window.__order ??= []).push('install'); ctx.services.specProbe = true; }
        export function mount() { (window.__order ??= []).push('mount'); }`),
    };
    for (const [pathname, response] of Object.entries(routes)) {
      await p.route((url) => url.pathname === pathname, (route) => route.fulfill(response));
    }
    // Every other module install must have finished before the first mount: record each install.
    await p.addInitScript(() => { window.__order = []; });
    await openApp(p);
    const r = await p.evaluate(() => ({
      status: window.__session.features,
      order: window.__order,
      probe: window.__session.services.specProbe === true,
      alerts: [...document.querySelectorAll('#alerts > wa-callout[role="alert"]')].map((a) => a.querySelector('[data-field="message"]').textContent),
      count: document.querySelector('#alerts [data-field="count"]')?.textContent,
      detail: document.querySelector('#alerts [data-field="detail"]')?.textContent ?? '',
    }));
    const want = {
      './bench/takes.js': 'broken', './nav/improviser.js': 'broken', './ui/bench-view.js': 'broken',
      './ui/grid-tools.js': 'broken', './ui/cues-view.js': 'broken', './ui/footswitch-view.js': 'loaded',
    };
    for (const [f, st] of Object.entries(want)) check(r.status[f] === st, `${f}: ${r.status[f]} (expected ${st})`);
    check(JSON.stringify(r.order) === '["install","mount"]' && r.probe, `good module: order ${JSON.stringify(r.order)}, probe ${r.probe}`);
    const phases = ['js/bench/takes.js (install)', 'js/nav/improviser.js (import)', 'js/ui/bench-view.js (import)', 'js/ui/grid-tools.js (import)', 'js/ui/cues-view.js (mount)'];
    for (const ph of phases) check(r.detail.includes(ph), `the technical details do not name ${ph}: ${JSON.stringify(r.detail)}`);
    check(JSON.stringify(r.alerts) === '["Part of Session Musician failed to start."]' && r.count === '×5', `alerts: ${JSON.stringify([r.alerts, r.count])}`);
    const { FEATURES } = await import(pathToFileURL(path.join(repoRoot, 'js/features.js')).href);
    const featurePaths = new Set(FEATURES.map((f) => new URL(f, 'http://x/js/app.js').pathname));
    const allowed = (e) => {
      if (/^Session: feature \.\/[a-z/-]+\.js failed \((import|install|mount)\)/.test(e.text)) return true;
      if (/Failed to load resource: the server responded with a status of (404|500)/.test(e.text)) {
        try { return featurePaths.has(new URL(e.url).pathname); } catch { return false; }
      }
      return false;
    };
    const unexpected = consoleErrors.filter((e) => !allowed(e));
    check(unexpected.length === 0, `unexpected console errors: ${JSON.stringify(unexpected)}`);
    const brokenLogs = consoleErrors.filter((e) => /^Session: feature/.test(e.text)).length;
    check(brokenLogs === 5, `console.error for broken features: ${brokenLogs} (expected 5)`);
    metrics.brokenFeatureLogs = brokenLogs;
    await c.close();
  });

  // ------------------------------------------------------------------ gate: brand
  await step('gate: brand', async () => {
    const p = await context.newPage();
    const urls = [];
    p.on('request', (req) => urls.push(new URL(req.url()).pathname));
    await p.addInitScript(() => {
      Object.defineProperty(NavigatorUAData.prototype, 'brands', { configurable: true, get: () => [{ brand: 'Firefox', version: '140' }] });
    });
    await p.goto('/');
    await waitGate(p);
    await sleep(300);
    const s = await gateState(p);
    expectGate('brand', s, GATE.brand, urls.includes('/js/app.js'));
    check(s.reason.includes('Chrome and Edge'), `brand: reason ${s.reason}`);
    check(JSON.stringify(s.otherTabs) === '["#signal-chain","#mixer"]', `brand: links to the other tabs ${JSON.stringify(s.otherTabs)}`);
    log(`brand gate: requests ${JSON.stringify(urls)}; missing list ${JSON.stringify(s.missing)}`);
    await otherTabsWork('brand', p);
    await p.close();

    // The brand rule itself, without the automation exception (navigator.webdriver overridden to false).
    // Chrome and Edge pass the brand check and then meet the first page's lock; Chromium and forks do not.
    const cases = [
      [['Chromium', 'Not_A Brand'], GATE.brand],
      [['Brave', 'Chromium', 'Not_A Brand'], GATE.brand],
      [['Google Chrome', 'Chromium', 'Not_A Brand'], GATE.lock],
      [['Microsoft Edge', 'Chromium', 'Not_A Brand'], GATE.lock],
    ];
    for (const [brands, want] of cases) {
      const q = await context.newPage();
      const reqs = [];
      q.on('request', (req) => reqs.push(new URL(req.url()).pathname));
      await q.addInitScript((list) => {
        Object.defineProperty(NavigatorUAData.prototype, 'brands', { configurable: true, get: () => list.map((brand) => ({ brand, version: '160' })) });
        Object.defineProperty(Navigator.prototype, 'webdriver', { configurable: true, get: () => false });
      }, brands);
      await q.goto('/');
      await waitGate(q);
      expectGate(`brands ${brands[0]}`, await gateState(q), want, reqs.includes('/js/app.js'));
      await q.close();
    }
  });

  // ------------------------------------------------------------------ gate: blocking feature missing
  await step('gate: old browser', async () => {
    const p = await context.newPage();
    const urls = [];
    p.on('request', (req) => urls.push(new URL(req.url()).pathname));
    await p.addInitScript(() => { delete HTMLButtonElement.prototype.commandForElement; });
    await p.goto('/');
    await waitGate(p);
    const s = await gateState(p);
    expectGate('old browser', s, GATE.old, urls.includes('/js/app.js'));
    check(JSON.stringify(s.missing) === '["Chrome or Edge 135 or later"]', `old browser: missing ${JSON.stringify(s.missing)}`);
    await otherTabsWork('old browser', p);
    await p.close();
  });

  // ------------------------------------------------------------------ gate: second tab
  await step('gate: second page', async () => {
    const p = await context.newPage();
    const urls = [];
    p.on('request', (req) => urls.push(new URL(req.url()).pathname));
    const t0 = Date.now();
    await p.goto('/');
    await waitGate(p);
    metrics.secondTabGateMs = Date.now() - t0;
    expectGate('second page', await gateState(p), GATE.lock, urls.includes('/js/app.js'));
    await otherTabsWork('second page', p);
    await p.close();
    // The first page still runs.
    check(await page.evaluate(() => !document.getElementById('gate') && Boolean(window.__session)), 'first page lost the app');
  });

  // ------------------------------------------------------------------ gate: --coep none
  await step('gate: no isolation', async () => {
    const srv = await startServer({ coep: 'none' });
    const p = await context.newPage();
    const urls = [];
    p.on('request', (req) => urls.push(new URL(req.url()).pathname));
    await p.goto(srv.url);
    await waitGate(p);
    const isolated = await p.evaluate(() => crossOriginIsolated);
    check(!isolated, '--coep none page is isolated');
    expectGate('coep none', await gateState(p), GATE.isolation, urls.includes('/js/app.js'));
    await otherTabsWork('coep none', p);
    await p.close();
    await srv.stop();
  });

  // ------------------------------------------------------------------ gate: insecure LAN origin
  await step('gate: insecure origin', async () => {
    const port = new URL(baseURL).port;
    // Own console check: Chromium itself logs an error that it ignores COOP on an untrustworthy origin,
    // which is exactly the situation this case sets up. Every other error-level message fails the test.
    const c = await launch({ args: ['--host-resolver-rules=MAP lan.test 127.0.0.1'], consoleCheck: false });
    const p = c.pages()[0] ?? await c.newPage();
    const urls = [];
    const consoleErrors = [];
    p.on('console', (m) => { if (m.type() === 'error' || m.type() === 'assert') consoleErrors.push(m.text()); });
    p.on('pageerror', (e) => consoleErrors.push(`uncaught: ${e.message}`));
    p.on('request', (req) => urls.push(req.url()));
    await p.goto(`http://lan.test:${port}/`);
    await waitGate(p);
    const secure = await p.evaluate(() => [location.href, isSecureContext]);
    check(secure[0].startsWith('http://lan.test:') && secure[1] === false, `lan.test page: ${secure}`);
    expectGate('lan.test', await gateState(p), GATE.insecure, urls.some((u) => u.endsWith('/js/app.js')));
    await otherTabsWork('lan.test', p);
    const unexpected = consoleErrors.filter((t) => !/^The Cross-Origin-Opener-Policy header has been ignored, because the URL's origin was untrustworthy/.test(t));
    check(unexpected.length === 0, `lan.test console errors: ${JSON.stringify(unexpected)}`);
    log(`lan.test console: ${JSON.stringify(consoleErrors)}`);
    await c.close();
  });

  return { ok: failures.length === 0, failures, metrics };
};
