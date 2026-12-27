// The ids and attribute hooks of Session Musician's markup in index.html (ARCHITECTURE.md §11.2), by view.
// test/unit/index-contract.test.mjs checks them in the file, test/browser/specs/shell.spec.mjs in the running page.

/** Every id that must exist exactly once in the document. */
export const IDS = {
  shell: [
    // host page parts Session uses; app.js removes #session-loading when it starts
    'main-content', 'session-root', 'session-loading', 'session-overlays', 'tpl-session', 'tpl-session-gate',
    // the router needs every view's <h2 id="<view>-title">
    'app', 'session-views', 'alerts', 'announcer', 'debug-overlay', 'open-settings', 'about',
  ],
  songs: [
    'library', 'library-title', 'import-form', 'import-instrument', 'song-file', 'song-file-help', 'import-jobs', 'tpl-import-job',
    'library-card', 'library-list-title', 'library-filter', 'library-table', 'library-rows', 'tpl-library-row', 'library-empty',
    'library-continue', 'tpl-library-continue', 'storage-use', 'storage-use-label', 'storage-use-text', 'storage-advice',
  ],
  play: [
    'play', 'play-title', 'play-song-title', 'play-empty', 'play-status', 'play-main', 'play-left', 'play-right',
    // transport
    'transport', 'transport-title', 'timeline', 'chord-strip', 'position', 'position-readout', 'play-pause', 'stop', 'to-start',
    'song-sections', 'section-list', 'tpl-section-item',
    // more of it for fingers
    'mini-play', 'bar-steps', 'bar-back', 'bar-forward', 'quick-keys', 'loop-here', 'part-mute',
    // practice
    'practice', 'practice-title', 'transport-settings', 'tempo', 'tempo-readout', 'tempo-warning', 'count-in', 'count-in-bars',
    'loop', 'loop-from', 'loop-to', 'tempo-steps', 'grid-tools', 'meter-select', 'grid-uncertain',
    // stems
    'mixer-card', 'mixer-title', 'stems-ready', 'mix-only-note', 'stems', 'mixer-rows', 'tpl-mixer-row', 'mixer-footer', 'intensity-follow', 'band-intensity-row',
    'band-intensity-label', 'band-intensity', 'improvise',
    // cues
    'cues', 'cues-title', 'cue-play', 'cue-buttons', 'cue-status',
  ],
  follow: [
    'follow', 'follow-title', 'follow-form', 'follow-toggle', 'headphones', 'allow-input', 'input-device', 'input-channel',
    'input-level', 'input-level-label', 'follow-lead', 'follow-state', 'follow-tempo', 'follow-position', 'follow-confidence',
    'follow-confidence-label', 'follow-warning', 'follow-warning-text', 'follow-bench-link', 'follow-setup', 'follow-update-ios',
  ],
  footswitch: [
    'footswitch', 'footswitch-title', 'pedal-setup', 'connect', 'connect-title', 'reconnect-ble', 'midi-why', 'ble-why', 'hid-why', 'usb-why',
    'devices-card', 'devices-title', 'devices-rows', 'tpl-device-row', 'mapping-card', 'mapping-title', 'mapping', 'mapping-rows',
    'tpl-mapping-row', 'arrow-preset', 'hold-ms', 'raw-monitor-scroller', 'raw-monitor',
  ],
  bench: [
    'bench', 'bench-title', 'bench-top',
    // latency
    'latency-card', 'latency-title', 'latency-allow-input', 'latency-input', 'latency-channel', 'latency-method', 'measure-latency',
    'rtt', 'rtt-reported', 'rtt-spread', 'engine-offset', 'measure-bleed', 'bleed-why', 'latency-offset', 'use-estimate',
    'calibration-status',
    // takes
    'take-card', 'take-title', 'take-form', 'take-song', 'take-mode', 'take-rate', 'take-record', 'take-progress', 'take-readout',
    'results-card', 'results-title', 'error-plot', 'results-rows', 'tpl-result-row', 'result-detail',
    // self-tests
    'developer-tools', 'selftests', 'selftests-title', 'selftest-rows', 'tpl-selftest-row', 'rung-times',
  ],
  dialogs: [
    'session-dialogs', 'settings', 'settings-form', 'instrument', 'output-device', 'click-volume', 'default-count-in-bars',
    'default-xfade', 'steady-audio', 'performance-settings', 'this-device', 'restart-audio', 'copy-report', 'settings-storage', 'settings-storage-label', 'settings-storage-text',
    'confirm-dialog', 'confirm-body', 'error-dialog', 'error-body',
  ],
};

/** The gate is a template, cloned into #session-root only when a check fails: its ids are checked in the template. */
export const GATE_IDS = {
  gate: [
    'gate', 'gate-title', 'gate-reason', 'gate-other-tabs', 'gate-missing', 'gate-get-browser-row', 'gate-get-browser',
  ],
};

/**
 * Elements identified by attributes: selector → exact count in the running document. Every view has an h2 title that
 * takes the focus, and its cards an h3 in their header slot.
 */
export const HOOKS = {
  shell: {
    '#session-views > wa-tab[panel="library"]': 1,
    '#session-views > wa-tab[panel="play"]': 1,
    '#session-views > wa-tab[panel="footswitch"]': 1,
    '#session-views > wa-tab[panel="bench"]': 1,
    '#app wa-button#open-settings[data-dialog="open settings"]': 1,
    '#app > .wa-stack > wa-details#about:last-child': 1,
    '#app #alerts:first-child': 1,
    '#session-overlays > output#announcer': 1,
    'pre#debug-overlay[hidden]': 1,
    '#app h1': 0,
    '#app wa-card[id] > h3.wa-heading-m[slot="header"][id$="-title"]': 13,
    '#app wa-card[aria-labelledby]': 0,
    // Nothing native is left where a component exists; the file input is native on purpose.
    '#app :is(article, fieldset, hgroup, details, select, progress, button)': 0,
    '#app input:not(#song-file)': 0,
    '#app :is(.grid, .secondary, .outline, .contrast, .striped, .overflow-auto, .range-ends)': 0,
  },
  songs: {
    '#import-jobs ~ template#tpl-import-job': 1,
    'search > wa-input#library-filter[type="search"][label="Find a song"][with-clear]': 1,
    'h2#library-title.wa-heading-l[tabindex="-1"]': 1,
    // A native file input on purpose; one file per pick.
    '#library-card form#import-form > input#song-file[type="file"]:not([multiple])': 1,
    'wa-card#library-card > h3[slot="header"]#library-list-title': 1,
    'wa-card#library-card wa-scroller > table#library-table[role="table"]': 1,
    '#library-card [slot="footer"] meter#storage-use.level-row[aria-labelledby="storage-use-label"]': 1,
  },
  play: {
    'h2#play-title.wa-heading-l[tabindex="-1"]': 1,
    // transport
    '#play-main.wa-flank\\:end > #play-left.wa-stack + #play-right.wa-stack': 1,
    '#play-left > wa-card#transport + wa-card#cues + wa-card#practice': 1,
    '#practice form#transport-settings + wa-details#grid-tools + wa-details[summary="Keyboard shortcuts"] + wa-details[summary="What the cues do"]': 1,
    '#practice wa-details[summary="Keyboard shortcuts"] dl > .wa-split > dd > kbd:first-child': 13,
    '#play-right > wa-card#mixer-card + wa-card#follow': 1,
    // Without a song these two cards stay hidden.
    'wa-card#cues[hidden]': 1,
    'wa-card#follow[hidden]': 1,
    'figure > canvas#timeline[aria-hidden="true"] + div#chord-strip[aria-hidden="true"] + wa-slider#position[label="Position"] + figcaption > output#position-readout[aria-live="off"]': 1,
    'wa-button-group[label="Transport"] > wa-button': 3,
    'wa-button-group[label="Transport"] > wa-button#play-pause[variant="brand"]': 1,
    'figure + wa-button-group#bar-steps[label="Move by bars"] > wa-button#bar-back + wa-button#bar-forward': 1,
    'wa-button-group[label="Transport"] + #quick-keys > wa-button#loop-here + wa-button#part-mute + wa-button[data-cue="previous"] + wa-button[data-cue="tap-tempo"]': 1,
    'wa-button#mini-play[hidden] + wa-button#open-settings': 1,
    'wa-button#stop': 1,
    'wa-button#to-start': 1,
    'nav#song-sections[aria-label="Song sections"] > ol#section-list': 1,
    'form#transport-settings wa-slider#tempo[label="Tempo"] > span#tempo-warning[slot="hint"][hidden]': 1,
    'wa-slider#tempo + output#tempo-readout[for="tempo"][aria-live="off"]': 1,
    'form#transport-settings > wa-button-group#tempo-steps[label="Tempo steps"] > wa-button[data-tempo]': 4,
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
    // cues (two nested grids)
    '#cues wa-button[data-cue]': 4,
    '#cue-buttons.wa-grid > .wa-grid > wa-button[size="xl"][data-cue]': 4,
    '#cue-buttons > .wa-grid:first-child > wa-button[data-cue="again"] + wa-button[data-cue="next"]': 1,
    '#cue-buttons > .wa-grid:last-child > wa-button[data-cue="vamp"] + wa-button[data-cue="out"]': 1,
    '#cues .wa-flank > wa-button#cue-play[size="xl"][appearance="outlined"] + #cue-buttons': 1,
    '#cues output#cue-status': 1,
    // stems
    'wa-card#mixer-card > form#stems > wa-scroller > table.wa-tabular-nums[aria-labelledby="mixer-title"] > tbody#mixer-rows': 1,
    '#stems thead th[scope="col"]': 5,
    '#stems thead th[id]': 0,
    // The footer wrapper has no slot until improviser.js un-hides it: a card draws a bar for any slotted child.
    'wa-card#mixer-card > div#mixer-footer[hidden]:not([class]):not([slot])': 1,
    'wa-switch#improvise[name="improvise"][hidden]': 1,
    '#mixer-footer wa-switch#intensity-follow[name="intensityFollow"][hidden]': 1,
    '#mixer-footer wa-switch#improvise + wa-switch#intensity-follow': 1,
    '#mixer-footer div#band-intensity-row[hidden]:not([class]) > meter#band-intensity.level.level-row[aria-labelledby="band-intensity-label"]': 1,
  },
  follow: {
    'form#follow-form': 1,
    'form#follow-form > wa-switch#follow-toggle[name="follow"] + wa-switch#headphones[name="headphones"]': 1,
    'wa-button#allow-input': 1,
    // Disabled and empty only before permission; the 'device selects' check below reads the store for that.
    'wa-select#input-device[name="inputDevice"][label="Input device"][placeholder="Allow audio input first"]': 1,
    'wa-select#input-channel[name="inputChannel"][label="Input channel"][value="0"]': 1,
    'meter#input-level.level.level-row[aria-labelledby="input-level-label"]': 1,
    'wa-callout#follow-warning[variant="warning"][role="alert"][hidden] > div > p#follow-warning-text': 1,
    'wa-callout#follow-warning > div > p#follow-bench-link > a[href="#session/bench"]': 1,
    'wa-callout#follow-warning > div > wa-button[data-setup="open"][hidden]': 1,
    'wa-callout#follow-warning + wa-callout#follow-setup[hidden] > div > p[data-field="error"] + p[data-field="text"]': 1,
    'wa-callout#follow-setup wa-button:is([data-setup="step"], [data-setup="speaker"], [data-setup="estimate"], [data-setup="close"])': 4,
    'wa-slider#follow-lead[name="followLead"][label="The band"][with-tooltip] > span[slot="reference"]': 2,
    '#follow dl > .wa-split > dd > output': 3,
    'output#follow-state:not([aria-live])': 1,
    'output:is(#follow-tempo, #follow-position)[aria-live="off"]': 2,
    'meter#follow-confidence.level.level-row[aria-labelledby="follow-confidence-label"]': 1,
    'wa-card#follow > p[slot="footer"].wa-caption-s': 1,
  },
  footswitch: {
    'h2#footswitch-title.wa-heading-l[tabindex="-1"] + wa-card#pedal-setup > div > p > output': 1,
    '#connect p[data-missing] + .wa-grid > div > .wa-stack > wa-button[data-connect]': 4,
    'form#mapping wa-button#arrow-preset': 1,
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
  },
  bench: {
    'h2#bench-title.wa-heading-l[tabindex="-1"]': 1,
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
    '#selftests table[hidden] > caption ~ tbody#rung-times': 1,
  },
  dialogs: {
    '#session-overlays > #session-dialogs > wa-dialog': 3,
    'wa-dialog#settings[label="Settings"]:not([light-dismiss]) > form#settings-form': 1,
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
    '#settings-form wa-switch[name]': 5,
    '#settings-form wa-switch#steady-audio[name="audioBuffer"][hidden]': 1,
    '#settings-form wa-select#this-device > wa-option': 4,
    '#settings-form output[for="restart-audio"] + wa-button#restart-audio': 1,
    '#settings-form output[for="copy-report"] + wa-button#copy-report': 1,
    '#settings-form meter#settings-storage[aria-labelledby="settings-storage-label"]': 1,
    'wa-dialog#confirm-dialog[light-dismiss] wa-button[data-choice="cancel"]': 1,
    'wa-dialog#confirm-dialog wa-button[data-choice="ok"]': 1,
    'wa-dialog#error-dialog[label="Session Musician stopped working"][light-dismiss] #error-body': 1,
    'wa-dialog#error-dialog wa-button[data-choice="close"]': 1,
    'wa-dialog#error-dialog wa-button[data-choice="reload"]': 1,
    // No submit button anywhere in Session: Enter is handled where it is wanted.
    '#session-overlays [type="submit"]': 0,
    '#session-overlays dialog, #session-overlays select, #session-overlays details, #session-overlays fieldset': 0,
  },
};
