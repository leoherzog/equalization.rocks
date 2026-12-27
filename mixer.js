// Mixer tab: loads a multitrack session into one channel strip per track and plays it with one shared transport.
// mixer-worker.js unpacks and serves the audio, and each track plays through a `track-player` node from
// mixer-worklet.js; every node starts on the same context frame, so the tracks stay sample-aligned. A split session
// instead takes one finished song, which separation-worker.js splits into six stems while they play, on the graphics
// processor or, where there is none that it can use, on the processor. The last complete session can be opened again with
// its desk after the tab was closed, and a split on the processor goes on where it was.

import { EFFECTS, makeImpulseResponse, makeDistortionCurve, signedDb } from './effects.js';
import { activeTab, onRoute } from './tabs.js';
import { audioAccept, splitAccepted } from './shared/accept.js';
import { beginAttempt, clearKills, lastKill } from './shared/attempts.js';
import { claimMedia, ensureRunning, suspendOwn, usePlayback, watchContext } from './shared/audio-session.js';
import { getDevice, isCoarse } from './shared/device.js';
import { closeLargeSong, heapOwner, holdPlaying, onPlaying, setHeapOwner, SMALL_SONG, withHeavyLock } from './shared/heavy-lock.js';
import { lastInput } from './shared/input-mode.js';
import { clock, mediaSeconds } from './shared/media-length.js';
import { mpegSeconds } from './shared/mpeg-length.js';
import { WARM, paceOf, timeLeft } from './shared/pace.js';
import { isSliderDragging } from './shared/touch-sliders.js';
import { holdAwake } from './shared/wake-lock.js';

const FLOOR_DB = -60;
const GATE_OFF = -80;
const STREAM_FACTORS = [1, 2, 4];
// Large sessions starve Chrome's 'playback' output buffer of about 1024 frames on slow machines.
const LATENCY = 0.2;
const START_LEAD = 0.05;
const STOP_LEAD = 0.03;
const SMOOTHING = 0.01;
const PRIME_TIMEOUT_MS = 3000;
const SEEK_DEBOUNCE_MS = 150;
const METER_FALL_DB_PER_S = 24;
const METER_INTERVAL_MS = 30;
const METER_STEP_DB = 0.5;
// The drive curve spans ±4, so EQ boosts past full scale bend softly instead of clipping at the curve's ends.
const DRIVE_HEADROOM = 4;
// Private windows keep unpacked audio in memory, so the threshold is sized for RAM rather than disk.
const STORAGE_WARN_BYTES = 1.5e9;
// The worklet keeps up to four seconds of each track, as floats.
const TRACK_BYTES_PER_FRAME = 4 * 4;
const ACCEPT = audioAccept({ extra: ['.zip', '.wave', '.aifc'] });
const SPLIT_ACCEPT = audioAccept({ extra: ['.wave', '.aifc'] });
// The last complete session: { v: 1, name, desk }, where `name` is its PCM file.
const MIX_KEY = 'equalization.mix';
const DESK_SAVE_MS = 500;
const PLACE_SAVE_S = 5;
const { handheld, limits } = getDevice();
// Bounds main's copies of the decoded song and the separation worker's copy of the whole song. The length is read
// before the decode too, since decodeAudioData holds the whole song as floats before it reports one. 0 = no splits.
const SPLIT_MAX_SECONDS = limits.splitMinutes * 60;
const SPLIT_MAX_BYTES = 2 ** 30;
// Start waits until this much split audio lies past the position, so playback does not catch up at once.
const SPLIT_LEAD_SECONDS = 2;
// Strip order, rhythm section first and the catch-all last. `key` is the model's name for the stem.
const STEMS = [
  { key: 'drums', name: 'Drums' }, { key: 'bass', name: 'Bass' }, { key: 'guitar', name: 'Guitar' },
  { key: 'piano', name: 'Piano' }, { key: 'vocals', name: 'Vocals' }, { key: 'other', name: 'Other' },
];
const LEVEL_ATTRS = `class="level" min="${FLOOR_DB}" max="0" low="-18" high="-3" optimum="${FLOOR_DB}" value="${FLOOR_DB}"`;
const FADER_ATTRS = `class="fader wa-visually-hidden-hint" orientation="vertical" size="xs" label="Volume" min="${FLOOR_DB}" max="6" step="0.5" tooltip-placement="right"`;
// A phone or a tablet held sideways has no room for whole strips, so it gets the compact desk, as in styles.css.
const compact = matchMedia('(pointer: coarse) and ((width < 48rem) or (height < 50rem))');

const TIPS = {
  name: 'One recorded track. Its controls run top to bottom in the order the sound flows through them, except Delay and Reverb, which pick up the sound after Pan and Volume, so turning a track down also turns down its echo and reverb.',
  gate: `${EFFECTS.gate.description} Slide right to cut more. All the way left turns it off.`,
  comp: `${EFFECTS.compressor.description} Higher settings squeeze harder, so the track sounds steadier and closer.`,
  low: 'Turns the bass up or down: the deep thump and rumble below about 100 Hz.',
  mid: 'Turns the middle up or down, around 1,000 Hz, where voices and most instruments live. A small cut here can tame a honky or nasal track.',
  high: 'Turns the treble up or down: the sparkle and air above about 10,000 Hz.',
  drive: `${EFFECTS.distortion.description} A little adds warmth. A lot adds fuzz.`,
  pan: `${EFFECTS.panner.description} Spreading tracks apart gives each one room to be heard.`,
  delay: `${EFFECTS.delay.description} This sends some of the track to the echo on the Master card, where you set its timing.`,
  reverb: `${EFFECTS.reverb.description} This sends some of the track to the reverb on the Master card, where you set how long it rings.`,
  mute: 'Silences this track so you can hear the mix without it.',
  solo: 'Plays only the soloed tracks, so you can hear this one by itself. Solo several to hear them together.',
  fader: 'Sets how loud this track is in the mix. The bottom is silent, and 0 dB leaves it as it was recorded.',
  meter: 'How loud this track is right now. Green and yellow are healthy levels. Red means it is close to clipping.',
  masterName: 'Every track, plus the shared echo and reverb, adds up here into the finished song.',
  decay: 'How long the shared reverb keeps ringing after a sound stops, from a small room to a huge hall.',
  time: 'How long the shared echo waits before each repeat.',
  feedback: 'How many times the echo repeats. Higher settings keep it going longer.',
  master: 'Sets the volume of the whole mix. Many tracks add up, so it starts lower when there are more of them.',
  masterMeter: 'How loud the whole mix is on this side. If it reaches red, turn the master or the loudest tracks down so the song does not distort.',
  seek: 'Where you are in the song. Drag to jump to another part.',
  start: 'Plays every track together from the current position.',
  stop: 'Stops playback and keeps the position, like pausing a tape.',
  reload: 'Choose or drop a different .zip or set of audio files. The current session closes.',
  stem: 'One instrument that the model separated from the song. Separation is never perfect, so a little of the other instruments can leak in. Its controls run top to bottom in the order the sound flows through them, except Delay and Reverb, which pick up the sound after Pan and Volume.',
  resplit: 'Choose or drop one finished song to split into stems. The current session closes.',
};

const FROM_COMPUTER = 'use a computer: add the song in Session Musician there, choose “Save as file” and open that ZIP here.';
const LITTLE_MEMORY = `This device has too little memory to split songs. To mix the stems of a song, ${FROM_COMPUTER}`;
const OUT_OF_MEMORY = `This device ran out of memory while splitting. If that happens again, ${FROM_COMPUTER}`;
const LONGEST = `Songs up to ${limits.splitMinutes} minutes long can be split.`;
const MOBILE_DATA = ' You are on mobile data.';
if (!SPLIT_MAX_SECONDS) TIPS.resplit = LITTLE_MEMORY;

// Keyed by the separation worker's error code, plus `crash` for the worker failing outright.
const SPLIT_ERRORS = {
  'no-shared-memory': 'This browser blocks a WebAssembly feature that the stem splitter needs on this site. Try a current version of Chrome or Edge.',
  'gpu-limits': 'This graphics processor cannot hold the model’s largest step, so the song cannot be split here.',
  runtime: 'The stem splitter’s engine could not be loaded. Check your connection and try again.',
  download: 'The stem model could not be downloaded from Hugging Face. Check your connection and try again.',
  integrity: 'The downloaded stem model was damaged, so it was thrown away. Try again later.',
  session: 'The graphics processor could not load the stem model. Closing other tabs and apps may free enough memory.',
  'gpu-mismatch': 'The graphics processor gave two different answers for the same audio, so its stems would not be reliable.',
  nan: 'The graphics processor returned invalid audio, so splitting stopped.',
  failed: 'Splitting stopped because of a graphics processor error.',
  crash: 'The stem splitter stopped unexpectedly. Reload the page and try again.',
  'song-open': 'The split stopped because a song was opened in Session Musician.',
  'heap-mixer': 'In this version of iOS a tab can split only once. Close this tab and open the site again.',
  'heap-import': 'In this version of iOS a tab cannot split a song after an import. Close this tab and open the site again.',
};
// The same for a split on the processor, where they differ.
const PROCESSOR_ERRORS = {
  session: handheld ? OUT_OF_MEMORY : 'There was too little memory to split this song. Closing other tabs and apps may free enough.',
  nan: 'The stem splitter returned invalid audio, so splitting stopped.',
  failed: 'Splitting stopped because of an error in the stem splitter.',
};

const percent = (v) => `${v}%`;
const baseName = (file) => file.name.replace(/\.[^.]*$/, '');

const FORMATS = {
  gate: (v) => (v <= GATE_OFF ? 'Off' : signedDb(v)),
  comp: percent,
  low: signedDb,
  mid: signedDb,
  high: signedDb,
  drive: percent,
  pan: (v) => (v < 0 ? `${-v}% L` : v > 0 ? `${v}% R` : 'Center'),
  delay: percent,
  reverb: percent,
  fader: (v) => (v <= FLOOR_DB ? '−∞ dB' : signedDb(v)),
  decay: (v) => `${v} s`,
  time: (v) => `${v} ms`,
  feedback: percent,
};

// Horizontal strip sliders, top to bottom in signal order, except the sends, which are taken after Volume.
const KNOBS = [
  { key: 'gate', label: 'Gate', min: GATE_OFF, max: 0 },
  { key: 'comp', label: 'Comp', min: 0, max: 100 },
  { key: 'low', label: 'Low', min: -12, max: 12 },
  { key: 'mid', label: 'Mid', min: -12, max: 12 },
  { key: 'high', label: 'High', min: -12, max: 12 },
  { key: 'drive', label: 'Drive', min: 0, max: 100 },
  { key: 'pan', label: 'Pan', min: -100, max: 100 },
  { key: 'delay', label: 'Delay', min: 0, max: 100 },
  { key: 'reverb', label: 'Reverb', min: 0, max: 100 },
];

const MASTER_KNOBS = [
  { key: 'decay', label: 'Reverb decay', min: 0.1, max: 5, step: 0.1 },
  { key: 'time', label: 'Delay time', min: 10, max: 1000, step: 10 },
  { key: 'feedback', label: 'Delay feedback', min: 0, max: 90 },
];

const FADER = { key: 'fader', min: FLOOR_DB, max: 6 };

const dbToGain = (db) => (db <= FLOOR_DB ? 0 : 10 ** (db / 20));
const escapeHtml = (s) => String(s).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
// Screen readers announce a control's hint, so it carries the teaching text; wa-visually-hidden-hint hides it on screen.
const hintAttr = (key) => `hint="${escapeHtml(TIPS[key])}"`;
const calloutHtml = (variant, size, message, icon = 'triangle-exclamation') =>
  `<wa-callout variant="${variant}" size="${size}"><wa-icon slot="icon" name="${icon}"></wa-icon>${escapeHtml(message)}</wa-callout>`;

/** One slider for each control of a track or of Master. */
const knobsHtml = (owner, knobs, values, attrs, after = () => '') => knobs.map(({ key, label, min, max, step = 1 }) => `
    <wa-slider id="mx-${owner}-${key}" data-tip="${key}" ${attrs} label="${label}" ${hintAttr(key)} min="${min}" max="${max}" step="${step}" value="${values[key]}"${min < 0 && max > 0 ? ' indicator-offset="0"' : ''}></wa-slider>${after(key)}`).join('');

/** A file picker's dropzone content. The picker's label does not name its button, so the text does, out of sight. */
const dropzoneHtml = (label, text) => `<wa-icon slot="dropzone" name="upload" class="wa-font-size-2xl"></wa-icon>
        <span slot="dropzone" class="wa-font-weight-semibold"><span class="wa-visually-hidden">${label}: </span>${text}</span>`;

/** Soft-clip curve over ±DRIVE_HEADROOM with the drive's makeup gain built in, so one curve swap changes both. */
function driveCurve(drive) {
  const curve = makeDistortionCurve(drive, DRIVE_HEADROOM);
  const makeup = Math.sqrt(Math.PI / (Math.PI + 2 * drive));
  for (let i = 0; i < curve.length; i++) curve[i] *= makeup;
  return curve;
}

// --- Panel ---

const root = document.getElementById('mx-root');
root.innerHTML = `
  <div id="mx-empty">
    <div class="wa-stack">
      <p>
        Songs are usually recorded one instrument at a time, each on its own track.
        Mixing balances those tracks into one finished song. If you only have the finished song,
        the Mixer can split it into instrument stems for you. Your files stay on this device.
      </p>
      <div id="mx-last" hidden>
        <div class="wa-cluster wa-gap-s">
          <wa-button id="mx-reopen" variant="brand"><wa-icon slot="start" name="clock-rotate-left"></wa-icon>Open the last mix</wa-button>
          <span id="mx-last-title" class="wa-caption-m"></span>
          <wa-button id="mx-forget" appearance="outlined">Remove</wa-button>
        </div>
      </div>
      <wa-file-input id="mx-load" label="Load a session" hint="A .zip of WAV or AIFF files, or several audio files." multiple accept="${ACCEPT}">
        ${dropzoneHtml('Load a session', isCoarse() ? 'Choose files' : 'Drop files here or click to browse')}
      </wa-file-input>
      <wa-file-input id="mx-split" label="Split a song into stems" hint="${escapeHtml(SPLIT_MAX_SECONDS ? 'One finished song, split on this device into drums, bass, guitar, piano, vocals, and everything else. The first split downloads a 216 MB model from Hugging Face; your song is never uploaded.' : LITTLE_MEMORY)}" accept="${SPLIT_ACCEPT}"${SPLIT_MAX_SECONDS ? '' : ' disabled'}>
        ${dropzoneHtml('Split a song into stems', isCoarse() ? 'Choose a file' : 'Drop a file here or click to browse')}
      </wa-file-input>
      <div id="mx-empty-notices" aria-live="polite"></div>
    </div>
  </div>
  <div id="mx-session" hidden>
    <div class="wa-stack wa-gap-s">
      <div id="mx-toolbar" class="wa-flank">
        <div class="wa-cluster wa-gap-xs">
          <wa-button id="mx-start" variant="brand" size="s" disabled><wa-icon slot="start" name="play"></wa-icon>Start</wa-button>
          <wa-tooltip for="mx-start">${TIPS.start}</wa-tooltip>
          <wa-button id="mx-stop" size="s" appearance="outlined" disabled><wa-icon slot="start" name="stop"></wa-icon>Stop</wa-button>
          <wa-tooltip for="mx-stop">${TIPS.stop}</wa-tooltip>
        </div>
        <div class="wa-flank:end">
          <div id="mx-position" class="wa-flank:end wa-gap-s">
            <wa-slider id="mx-seek" class="wa-visually-hidden-label wa-visually-hidden-hint" label="Position" ${hintAttr('seek')} size="s" min="0" max="1" step="0.1" value="0" data-tap="set" with-tooltip disabled></wa-slider>
            <wa-tooltip for="mx-seek">${TIPS.seek}</wa-tooltip>
            <span id="mx-clock" class="wa-caption-m">0:00 / 0:00</span>
          </div>
          <div class="wa-cluster">
            <div id="mx-unpack" hidden>
              <div class="wa-stack wa-gap-2xs">
                <div id="mx-status" class="wa-caption-s wa-text-truncate"></div>
                <wa-progress-bar id="mx-progress" label="Unpacking"></wa-progress-bar>
              </div>
            </div>
            <wa-file-input id="mx-reload" size="xs" multiple accept="${ACCEPT}">
              <span slot="dropzone" class="wa-cluster wa-gap-xs wa-caption-m"><wa-icon name="folder-open"></wa-icon><span>Load another session</span></span>
            </wa-file-input>
            <wa-tooltip id="mx-reload-tip" for="mx-reload">${TIPS.reload}</wa-tooltip>
            <wa-file-input id="mx-resplit" size="xs" accept="${SPLIT_ACCEPT}"${SPLIT_MAX_SECONDS ? '' : ' disabled'}>
              <span slot="dropzone" class="wa-cluster wa-gap-xs wa-caption-m"><wa-icon name="scissors"></wa-icon><span>Split a song</span></span>
            </wa-file-input>
            <wa-tooltip for="mx-resplit">${TIPS.resplit}</wa-tooltip>
          </div>
        </div>
      </div>
      <div id="mx-notices" class="wa-stack wa-gap-s" aria-live="polite"></div>
      <div id="mx-desk" class="wa-flank:end wa-gap-s wa-align-items-start">
        <wa-scroller>
          <div id="mx-strips" class="wa-cluster wa-flex-nowrap wa-gap-s wa-align-items-start"></div>
        </wa-scroller>
        <div id="mx-master"></div>
      </div>
      <div id="mx-panel" hidden></div>
    </div>
  </div>`;

const emptyEl = document.getElementById('mx-empty');
const sessionEl = document.getElementById('mx-session');
const startButton = document.getElementById('mx-start');
const stopButton = document.getElementById('mx-stop');
const seek = document.getElementById('mx-seek');
const clockEl = document.getElementById('mx-clock');
const unpackEl = document.getElementById('mx-unpack');
const statusEl = document.getElementById('mx-status');
const progressBar = document.getElementById('mx-progress');
const reloadInput = document.getElementById('mx-reload');
const reloadTip = document.getElementById('mx-reload-tip');
const announcer = document.getElementById('announcer');
const emptyNoticesEl = document.getElementById('mx-empty-notices');
const noticesEl = document.getElementById('mx-notices');
const stripsEl = document.getElementById('mx-strips');
const masterSlot = document.getElementById('mx-master');
const panelEl = document.getElementById('mx-panel');
const lastEl = document.getElementById('mx-last');
const reopenButton = document.getElementById('mx-reopen');
const splitInput = document.getElementById('mx-split');

seek.valueFormatter = clock;

/**
 * Adds a callout above the strips, or under the file pickers while no session is open, and returns it, so a notice
 * that goes stale can be removed.
 */
function notice(variant, message, icon) {
  const parent = mix ? noticesEl : emptyNoticesEl;
  parent.insertAdjacentHTML('beforeend', calloutHtml(variant, 's', message, icon));
  const callout = parent.lastElementChild;
  // On a touch screen the strips fill the window, so the place above them is out of it or behind the toolbar.
  if (isCoarse()) reveal(callout);
  return callout;
}

/** Scrolls to a new callout. The kit loads wa-callout on first use, and it has its full height only once it has rendered. */
function reveal(callout) {
  customElements.whenDefined('wa-callout').then(() => callout.updateComplete).then(() => callout.scrollIntoView({ block: 'nearest' }));
}

/**
 * Writes the toolbar status line: `text` above the bar, which fills to `value` percent, or moves while `value` is null.
 * wa-progress-bar renders no label while indeterminate and clips one to its filled part, so the text sits outside it.
 * Showing and hiding the line is left to the caller.
 */
function setStatus(label, text, value) {
  statusEl.textContent = text;
  progressBar.label = label;
  progressBar.indeterminate = value === null;
  if (value !== null) progressBar.value = value;
  // An indeterminate bar still reports 0%, so it leaves the accessibility tree and the text speaks for it.
  if (value === null) progressBar.setAttribute('aria-hidden', 'true');
  else progressBar.removeAttribute('aria-hidden');
}

let announced = '';

/**
 * Reads `text` out through the page's live region, which works while another tab is open; writing the same text again
 * announces nothing. Session Musician writes there too, so an empty `text` clears only what the Mixer wrote.
 */
function announce(text) {
  if (text ? announcer.textContent === text : announcer.textContent !== announced) return;
  announcer.textContent = announced = text;
}

// --- Session ---

let loadId = 0;
// Counts picks apart from loadId: a split checks the device before it opens a session, and only the latest pick goes on.
let pickId = 0;
let refusal = null;
let mix = null;

/**
 * Closes the current session and opens an empty one with its own worker, shared by `load()`, `split()` and `reopen()`.
 * @param {string} title What the system's media controls call the session.
 */
function startSession(title) {
  const session = ++loadId;
  const focused = document.activeElement;
  const focusLost = [emptyEl, noticesEl, stripsEl, masterSlot, panelEl].some((el) => el.contains(focused));
  teardown();
  const worker = new Worker('mixer-worker.js', { type: 'module' });
  const m = {
    id: session, title, worker, ctx: null, rate: 0, strips: [], state: 'opening',
    position: 0, duration: 0, frontier: 0, done: false, ready: false, lost: false,
    generation: 0, transport: null, primeWait: null, master: null, open: null,
    autoStopTimer: 0, suspendTimer: 0, seekTimer: 0, deskTimer: 0, shownSecond: null,
    files: null, split: null, separator: null, asWav: null,
    // The PCM file of a complete session or of a split that can go on, the desk that a reopened one had, and the way in
    // which its split goes on.
    saved: null, desk: null, way: null,
    // What the unpacked audio takes in all, and what of it is in memory, in a browser without OPFS.
    bytes: 0, memory: 0, warned: false,
    unwatch: null, media: null, playHolds: null, stopNotice: null,
    // Until endLoad(): the screen stays on, and an import of Session Musician waits.
    awake: holdAwake('mixer-load'), loading: new AbortController(), unpacked: null,
  };
  mix = m;
  worker.onmessage = (e) => {
    if (session === loadId) onWorkerMessage(m, e.data);
  };
  worker.onerror = () => {
    if (session !== loadId) return;
    m.asWav?.(null);
    failSession(m, 'The mixer stopped reading the files unexpectedly. Reload the page and try again.');
  };
  seek.value = 0;
  seek.max = 1;
  emptyEl.hidden = true;
  sessionEl.hidden = false;
  unpackEl.hidden = false;
  setStatus('Unpacking', 'Unpacking', null);
  announce('');
  updateClock(m, true);
  updateTransport();
  if (focusLost) focusToolbar();
  return m;
}

/** The control that held the focus is hidden or gone, and this one is always enabled. */
function focusToolbar() {
  // Opened by this focus, the tooltip would cover the toolbar until the next click.
  reloadTip.trigger = 'hover';
  reloadInput.focus();
  reloadTip.trigger = 'hover focus';
}

/** Nothing more is unpacked, so the screen may go dark and an import may go on. Idempotent. */
function endLoad(m) {
  m.awake();
  m.split?.attempt?.end();
  m.loading.abort();
  m.unpacked?.();
}

/** Ends a session that cannot go on: hides the status line, stops a split and says why. */
function failSession(m, message) {
  endLoad(m);
  unpackEl.hidden = true;
  if (m.split) stopSplit(m);
  announce('');
  failNotice(m, message);
}

/** Says why a session stopped. A split whose song is on the disk can go on. */
function failNotice(m, message) {
  const callout = notice('danger', message);
  if (m.done || !(m.saved || m.way)) return;
  addButtons(callout, 'Continue the split');
  callout.querySelector('wa-button').addEventListener('click', continueLast);
}

function load(files) {
  pickId++;
  const m = startSession(files.length === 1 ? baseName(files[0]) : `${files.length} tracks`);
  announce('Loading the session');
  m.files = Array.from(files);
  m.worker.postMessage({ type: 'open', files });
}

function teardown() {
  const m = mix;
  mix = null;
  stopMeters();
  if (!m) return;
  if (m.deskTimer) saveDesk(m);
  endLoad(m);
  clearTimeout(m.split?.restTimer);
  // split() may wait for one of these, and the screen stays on until it ends.
  m.split?.resolveSupported(false);
  m.asWav?.(null);
  releasePlay(m);
  m.media?.release();
  m.unwatch?.();
  clearTimeout(m.autoStopTimer);
  clearTimeout(m.suspendTimer);
  clearTimeout(m.seekTimer);
  m.worker.terminate();
  // Terminating stops ORT, the GPU device, and any model download at once; a partial download resumes next time.
  m.separator?.terminate();
  m.ctx?.close().catch(() => {});
  stripObserver.disconnect();
  stripsEl.replaceChildren();
  masterSlot.replaceChildren();
  panelEl.replaceChildren();
  panelEl.hidden = true;
  noticesEl.replaceChildren();
}

function onWorkerMessage(m, msg) {
  if (msg.type === 'tracks') onTracks(m, msg.tracks);
  else if (msg.type === 'reopened' && msg.half) continueSplit(m, msg);
  else if (msg.type === 'reopened') onTracks(m, msg.tracks, msg.rate);
  else if (msg.type === 'format') onFormat(m, msg.id, msg.channels, msg.frames);
  else if (msg.type === 'progress') onProgress(m, msg);
  else if (msg.type === 'saved') onSaved(m, msg.name);
  else if (msg.type === 'song') onSong(m, msg);
  else if (msg.type === 'decode') onDecode(m, msg);
  else if (msg.type === 'as-wav') m.asWav?.(msg.blob);
  else if (msg.type === 'error') onError(m, msg);
}

/**
 * Picks the context rate so streaming tracks only need integer decimation.
 * @param {Array} tracks The worker's track list.
 * @returns {number} The rate in Hz, or 0 to use the device default.
 */
function sessionRate(tracks) {
  const counts = new Map();
  for (const t of tracks) if (t.kind === 'pcm') counts.set(t.rate, (counts.get(t.rate) ?? 0) + 1);
  let common = 0;
  for (const [rate, n] of counts) if (!common || n > counts.get(common)) common = rate;
  for (const k of [4, 2, 1]) {
    if (common / k >= 44100 && Number.isInteger(common / k)) return common / k;
  }
  return 0;
}

/**
 * @param {Array} tracks The worker's track list.
 * @param {number|null} [saved] The rate of a reopened session, whose audio is stored at it.
 */
async function onTracks(m, tracks, saved = null) {
  if (!tracks.length) {
    endLoad(m);
    unpackEl.hidden = true;
    announce('');
    notice('warning', 'No audio files were found. Choose a .zip of WAV or AIFF files, or several audio files.');
    return;
  }
  // Stems come out at the model's rate, and a streaming track needs the context at exactly that rate.
  const rate = saved ?? (m.split ? m.split.rate : sessionRate(tracks));
  usePlayback();
  try {
    m.ctx = rate ? new AudioContext({ sampleRate: rate, latencyHint: LATENCY }) : new AudioContext({ latencyHint: LATENCY });
  } catch {
    failSession(m, `This browser cannot mix audio recorded at ${rate} Hz.`);
    return;
  }
  m.unwatch = watchContext(m.ctx, {
    onExternalStop: () => stopOutside(m),
    onRemotePlay: () => playRemote(m),
  });
  m.media = claimMedia({ title: m.title, onPlay: () => playRemote(m), onPause: () => stopOutside(m) });
  try {
    // Constructing an AudioWorkletNode before this resolves throws.
    await m.ctx.audioWorklet.addModule('mixer-worklet.js');
  } catch {
    if (m.id !== loadId) return;
    failSession(m, 'The mixer could not start its audio engine. Reload the page and try again.');
    return;
  }
  if (m.id !== loadId) return;
  m.rate = m.ctx.sampleRate;
  const playable = tracks.filter((t) => t.kind !== 'error').length;
  // The stems sum back to the song's own level, so a split session's master starts at 0 dB.
  buildMaster(m, m.split ? 1 : playable);
  buildStrips(m, tracks);
  if (!saved) {
    // The worker folds more than two channels into stereo.
    for (const t of tracks) if (m.strips[t.id].streaming) countStorage(m, Math.min(t.channels, 2), t.frames * (m.rate / t.rate));
    warnStorage(m);
  }
  offerSplit(m, tracks);
  m.state = 'stopped';
  // A split has had its turn since before the decode, and a reopened session has nothing to unpack.
  const extract = () => m.worker.postMessage({ type: 'extract', sampleRate: m.rate });
  if (m.split || saved) extract();
  else {
    takeTurn(m, 'mixer-load').then((mine) => {
      if (!mine) return;
      setStatus('Unpacking', 'Unpacking', null);
      extract();
    });
  }
  scheduleSuspend(m);
  updateTransport();
}

/**
 * Waits, on a phone or tablet, for an import of Session Musician to pause. The import then waits until endLoad().
 * @param {'mixer-load'|'mixer-split'} name
 * @returns {Promise<boolean>} false when the session ended meanwhile
 */
function takeTurn(m, name) {
  const { signal } = m.loading;
  let dark = false;
  return new Promise((resolve) => {
    const start = () => {
      resolve(!signal.aborted);
      if (signal.aborted) return undefined;
      if (dark) m.awake = holdAwake(name);
      return new Promise((end) => { m.unpacked = end; });
    };
    const onWait = (holder) => {
      if (signal.aborted) return;
      const text = holder ? 'Waiting for the import to pause' : 'Waiting for another tab: close it';
      setStatus(m.split ? 'Splitting' : 'Unpacking', text, null);
      announce(text);
      if (holder) return;
      // A tab that the phone has stopped can keep the lock for ever, so the screen may go dark.
      dark = true;
      m.awake();
      endPicking();
    };
    // Refused when the session ended meanwhile or the browser blocks the site's storage. Taken away, once it has begun, by
    // another tab that runs Session Musician instead of this one.
    withHeavyLock(name, start, { onWait, signal }).catch(start);
  });
}

/** Adds a track's stored size, two bytes a sample. A track that the browser decodes tells its length only then. */
function countStorage(m, channels, frames) {
  m.bytes += Math.ceil(frames) * channels * 2;
}

function warnStorage(m) {
  if (m.warned || m.bytes <= STORAGE_WARN_BYTES) return;
  m.warned = true;
  notice('warning', `This session unpacks to at least ${(m.bytes / 1e9).toFixed(1)} GB. The browser keeps that in its own storage while you mix, and a private window keeps it in memory, so it may run out of room.`);
}

// One loose song was probably meant to be split; splitting is never chosen for the user.
function offerSplit(m, tracks) {
  const one = m.files?.length === 1 && !/\.zip$/i.test(m.files[0].name);
  if (!SPLIT_MAX_SECONDS || !one || tracks.length !== 1 || tracks[0].kind === 'error') return;
  noticesEl.insertAdjacentHTML('beforeend', `
    <wa-callout variant="brand" size="s">
      <wa-icon slot="icon" name="scissors"></wa-icon>
      <div class="wa-cluster wa-gap-s">
        <span>This is one track. To mix its instruments separately, split it into stems.</span>
        <wa-button id="mx-offer-split" size="xs" appearance="outlined">Split into stems</wa-button>
      </div>
    </wa-callout>`);
}

function onFormat(m, id, channels, frames) {
  const t = m.strips[id];
  if (t.failed) return;
  t.card.querySelector('wa-progress-bar')?.remove();
  if (!t.streaming) {
    countStorage(m, channels, frames);
    warnStorage(m);
  }
  if (frames > m.duration) {
    m.duration = frames;
    seek.max = Math.ceil((frames / m.rate) * 10) / 10;
    updateClock(m, true);
    if (m.state === 'playing') scheduleAutoStop(m);
  }
  createPlayer(m, t, channels, frames);
  updateTransport();
}

function onProgress(m, { frontier, done, memory }) {
  Object.assign(m, { frontier, done, memory });
  // The split status owns the bar while the song splits. A grown frontier moves the stop at its edge.
  if (m.split) {
    if (m.desk) seekTo(m, m.desk.place);
    m.desk = null;
    if (done) endSplit(m);
    if (m.state === 'playing') scheduleAutoStop(m);
    updateTransport();
    return;
  }
  if (done) endLoad(m);
  // Decode-path strips show their own progress, so the bar hides once every streaming track is unpacked.
  if (done || (m.duration && frontier >= m.duration)) {
    unpackEl.hidden = true;
  } else if (m.duration) {
    const pct = Math.min(100, Math.floor((frontier / m.duration) * 100));
    setStatus('Unpacking', `Unpacking ${pct}%`, pct);
  }
  updateTransport();
  // The place of a reopened session. Its audio is all there with the first progress.
  if (m.desk && done) seekTo(m, m.desk.place);
  if (done && !livePlayers(m).length) {
    announce('No track could be read.');
    // The compact desk says why only in the panel.
    if (compact.matches && m.open === null) togglePanel(m, 0);
  }
}

function onError(m, msg) {
  if (msg.id !== null) {
    failStrip(m, m.strips[msg.id], msg.message);
    return;
  }
  if (msg.reopen) {
    closeSession();
    if (msg.reopen === 'gone') forgetMix();
    refuse(msg.message);
    return;
  }
  // The stored audio cannot be read any more, so nothing can play.
  if (msg.lost) {
    m.lost = true;
    stop(m);
    failSession(m, msg.message);
    updateTransport();
    return;
  }
  // The worker stopped storing audio; what it stored stays playable. Its message is the notice.
  if (msg.storage) failSession(m, msg.message);
  else notice('danger', msg.message);
}

// Decode path: the browser decodes and resamples files the worker cannot stream; one track at a time.
async function onDecode(m, { id, blob, path, seconds: known }) {
  const fail = (error) => {
    m.worker.postMessage({ type: 'pcm-error', id, error });
    failStrip(m, m.strips[id], error);
  };
  if (handheld) {
    const { seconds, exact } = known === null ? await codedSeconds(blob, path) : { seconds: known, exact: true };
    if (m.id !== loadId) return;
    if (seconds > (exact ? 1 : 2) * limits.decodeMinutes * 60) {
      fail(`This file is ${clock(seconds)} long. This device can decode ${limits.decodeMinutes} minutes at once; a WAV file can be longer.`);
      return;
    }
  }
  try {
    const buffer = await m.ctx.decodeAudioData(await blob.arrayBuffer());
    if (m.id !== loadId) return;
    const channels = Array.from({ length: buffer.numberOfChannels }, (_, c) => {
      const data = new Float32Array(buffer.length);
      buffer.copyFromChannel(data, c);
      return data;
    });
    m.worker.postMessage({ type: 'pcm', id, channels }, channels.map((c) => c.buffer));
  } catch {
    if (m.id === loadId) fail('This browser cannot play this file’s format.');
  }
}

/** Files that the picker leaves out of the pick that it reports next. */
let unread = [];

/** Shows why a pick is refused, in place of the last such message. */
function refuse(message) {
  removeRefusal();
  unread = [];
  refusal = notice('danger', message);
  reveal(refusal);
}

/** Removes the last message about a pick, or the question. The focus in it goes to a control that stays. */
function removeRefusal() {
  const focused = refusal?.contains(document.activeElement);
  refusal?.remove();
  if (!focused) return;
  if (mix) focusToolbar();
  else splitInput.focus();
}

function refuseUnread() {
  if (unread.length) refuse(unread.length === 1 ? `${unread[0].name} is not an audio file.` : `${unread.length} files are not audio files.`);
}

// wa-file-input drops a file that `accept` does not name without a word, and says nothing when no file is left. The
// native input inside it still reports every file, and so does a drop. Dropped folders are searched by the component.
for (const input of root.querySelectorAll('wa-file-input')) {
  const check = (files) => {
    const { ok, dropped } = splitAccepted(files, input.accept);
    unread = dropped;
    if (ok.length) return;
    endPicking();
    refuseUnread();
  };
  input.addEventListener('input', (e) => {
    const inner = e.composedPath()[0];
    if (inner !== input) check(inner.files);
  });
  input.addEventListener('drop', ({ dataTransfer }) => {
    const items = [...dataTransfer?.items ?? []].filter((item) => item.webkitGetAsEntry?.()?.isFile);
    if (!input.disabled) check(items.map((item) => item.getAsFile()));
  }, true);
}

for (const input of [document.getElementById('mx-load'), reloadInput]) {
  input.addEventListener('change', () => {
    const files = input.files;
    if (!files.length) return;
    // Clearing fires no event and keeps the multiple-file list from growing with every pick.
    input.files = [];
    load(files);
    refuseUnread();
  });
}

// On a phone or tablet the screen stays on from the tap that opens the picker of a song: iOS can take long to hand the
// file over.
let picking = null;
function endPicking() {
  picking?.();
  picking = null;
}

for (const input of [splitInput, document.getElementById('mx-resplit')]) {
  input.addEventListener('click', (e) => {
    const inner = e.composedPath()[0];
    if (!handheld || inner.type !== 'file') return;
    picking ??= holdAwake('file picker');
    // This event does not leave the component.
    inner.addEventListener('cancel', endPicking);
  });
  input.addEventListener('change', () => {
    const file = input.files[0];
    if (!file) return;
    input.files = [];
    split(file).finally(endPicking);
  });
}

noticesEl.addEventListener('click', (e) => {
  const m = mix;
  if (e.target.closest('#mx-offer-split') && m?.files?.length) split(m.files[0]);
});

// --- The last mix ---
// mixer-worker.js keeps the audio of the last complete session, and localStorage its desk, so that a closed tab, which
// a phone does by itself, costs no work.

const inRange = (values, knobs) => Object.fromEntries(knobs
  .filter(({ key }) => Number.isFinite(values[key]))
  .map(({ key, min, max }) => [key, Math.min(max, Math.max(min, values[key]))]));

/**
 * What localStorage holds of the last mix. Everything in it is checked, and a missing value takes its default later.
 * @param {string|null} text
 * @returns {{ name: string, desk: { title: string, place: number, master: object, tracks: object[] } }|null}
 */
export function readMix(text) {
  try {
    const { v, name, desk } = JSON.parse(text);
    if (v !== 1 || !/^mixer-[\w-]+\.pcm$/.test(name)) return null;
    return {
      name,
      desk: {
        title: String(desk.title),
        place: Number.isFinite(desk.place) ? Math.max(0, desk.place) : 0,
        master: inRange(desk.master, [...MASTER_KNOBS, FADER]),
        tracks: desk.tracks.map((t) => ({ values: inRange(t.values, [...KNOBS, FADER]), mute: t.mute === true, solo: t.solo === true })),
      },
    };
  } catch {
    return null;
  }
}

/** The desk of a session as readMix() reads it. `place` is in seconds. */
export function deskOf(m) {
  return {
    title: m.title, place: positionFrames(m, m.ctx.currentTime) / m.rate, master: m.master,
    tracks: m.strips.map(({ values, mute, solo }) => ({ values, mute, solo })),
  };
}

function lastMix() {
  try {
    return readMix(localStorage.getItem(MIX_KEY));
  } catch {
    // Expected where site storage is blocked.
    return null;
  }
}

function forgetMix() {
  lastEl.hidden = true;
  try {
    localStorage.removeItem(MIX_KEY);
  } catch {
    // Expected where site storage is blocked.
  }
}

function saveDesk(m) {
  clearTimeout(m.deskTimer);
  m.deskTimer = 0;
  if (!m.saved) return;
  try {
    localStorage.setItem(MIX_KEY, JSON.stringify({ v: 1, name: m.saved, desk: deskOf(m) }));
  } catch {
    // Expected where site storage is blocked.
  }
}

/** Saves the desk of a complete session soon, once for a whole drag. */
function deskChanged(m) {
  if (m.saved) m.deskTimer ||= setTimeout(() => saveDesk(m), DESK_SAVE_MS);
}

/** The worker has the whole session stored under this name, or what a split needs to go on. */
function onSaved(m, name) {
  m.saved = name;
  saveDesk(m);
}

// A phone can end a hidden tab without another event. With two tabs, the mix that was left last is the last mix.
document.addEventListener('visibilitychange', () => {
  if (document.hidden && mix) saveDesk(mix);
});

/**
 * Offers the last mix, or the split that did not end, if its files are still there, and has the files of closed tabs
 * removed. Says so when the last split was too much for this device. Runs once, when the Mixer first shows.
 */
async function offerLastMix() {
  const last = lastMix();
  const { kept, half } = await clean(last?.name ?? null);
  // A session may have been loaded meanwhile.
  if (kept && lastMix()?.name === last.name) offerLast(last, half);
  if (!mix && lastKill('split')) offerRetry(half);
}

/** Removes the files of ended sessions but for `keep`, and tells what is there of that. */
function clean(keep) {
  const worker = new Worker('mixer-worker.js', { type: 'module' });
  return new Promise((resolve) => {
    worker.onmessage = ({ data }) => {
      worker.terminate();
      resolve(data);
    };
    worker.postMessage({ type: 'clean', keep });
  });
}

/** Whether the last mix is a split that did not end. */
let lastHalf = false;

/** Shows the button for the last mix above the pickers. */
function offerLast({ desk }, half) {
  lastHalf = half;
  document.getElementById('mx-last-title').textContent = desk.title;
  reopenButton.lastChild.textContent = half ? 'Continue the split' : 'Open the last mix';
  lastEl.hidden = false;
}

/** Tells that the device ended the page during a split. @param {boolean} half The split can go on. */
function offerRetry(half) {
  refusal = notice('warning', OUT_OF_MEMORY);
  // Above the pickers, where a page that just opened shows it.
  lastEl.before(refusal);
  addButtons(refusal, 'Try again').then(() => {
    clearKills('split');
    removeRefusal();
    if (half) continueLast();
    else splitInput.input.click();
  });
}

/** Adds buttons to a notice. @returns {Promise<string>} the text of the one that is pressed */
function addButtons(callout, ...texts) {
  callout.insertAdjacentHTML('beforeend', `
    <div class="wa-stack wa-gap-s">
      <span></span>
      <div class="wa-cluster wa-gap-xs">${texts.map((text) => `
        <wa-button size="xs" appearance="outlined">${text}</wa-button>`).join('')}
      </div>
    </div>`);
  callout.querySelector('span').append(callout.childNodes[1]);
  return new Promise((resolve) => {
    for (const button of callout.querySelectorAll('wa-button')) button.addEventListener('click', () => resolve(button.textContent.trim()));
  });
}

reopenButton.addEventListener('click', () => {
  if (lastHalf) continueLast();
  else openLast();
});

document.getElementById('mx-forget').addEventListener('click', () => {
  removeRefusal();
  forgetMix();
  clean(null);
  announce('The last mix is removed');
  document.getElementById('mx-load').focus();
});

/** Goes on with the split that did not end, once the device passes the checks of a new one. */
async function continueLast() {
  const way = await wayToSplit(++pickId, { gpu: false });
  if (way) openLast(way);
}

/** Opens the last mix. @param {object|null} [way] How its split goes on. */
function openLast(way = null) {
  if (mix) saveDesk(mix);
  const last = lastMix();
  if (!last) {
    forgetMix();
    return;
  }
  pickId++;
  offerLast(last, way !== null);
  const m = startSession(last.desk.title);
  Object.assign(m, { desk: last.desk, way });
  setStatus('Opening', 'Opening the last mix', null);
  announce('Opening the last mix');
  m.worker.postMessage({ type: 'reopen', name: last.name });
}

/** Goes back to the file pickers. */
function closeSession() {
  loadId++;
  teardown();
  sessionEl.hidden = true;
  emptyEl.hidden = false;
  announce('');
  updateTransport();
}

// --- Splitting ---
// separation-worker.js splits the song and posts each finished range of stems straight to mixer-worker.js over a
// MessagePort, which stores them as streaming tracks. Main only decodes the song and relays control messages.

/** How this device splits a song: splitWay() of separation-runtime.js, which a browser too old for it cannot load. */
async function findWay(options) {
  let way;
  try {
    way = await (await import('./separation-runtime.js')).splitWay(getDevice(), options);
    if (limits.askDownload) await import('./separation-model.js'); // for wayToSplit(): here a lost connection is told
  } catch (err) {
    way = { code: 'runtime', detail: err };
  }
  if (way.code) console.warn('Stem split refused', way.code, way.detail);
  return way;
}

/**
 * Finds how a song can be split before the current session closes, and shows why it cannot. A phone or tablet asks before
 * it downloads the model.
 * @param {number} pick The number that `pickId` has while nothing newer is picked.
 * @returns {Promise<object|null>} null also when the user declines, or when a newer pick has replaced this one.
 */
async function wayToSplit(pick, options) {
  removeRefusal();
  const owner = heapOwner();
  const way = owner ? { code: `heap-${owner}` } : await findWay(options);
  if (pick !== pickId) return null;
  if (way.code) {
    refuse(SPLIT_ERRORS[way.code]);
    return null;
  }
  if (!limits.askDownload || await (await import('./separation-model.js')).hasModel()) return pick === pickId ? way : null;
  if (pick !== pickId) return null;
  endPicking();
  const cellular = navigator.connection?.type === 'cellular';
  refusal = notice('brand', `Splitting a song needs a 216 MB model from Hugging Face. It is downloaded once and stays on this device. Your song is never uploaded.${cellular ? MOBILE_DATA : ''}`, 'cloud-arrow-down');
  reveal(refusal);
  const answer = await addButtons(refusal, 'Download', 'Cancel');
  if (pick !== pickId) return null;
  removeRefusal();
  return answer === 'Download' ? way : null;
}

/** Starts the separation worker of a session. */
function startSplit(m, way, phase, decoding = false) {
  const separator = new Worker('separation-worker.js', { type: 'module' });
  m.separator = separator;
  separator.onmessage = (e) => {
    if (m.id === loadId) onSeparatorMessage(m, e.data);
  };
  separator.onerror = (e) => {
    if (m.id === loadId) splitFailed(m, 'crash', e.message || 'The worker failed to load or threw.');
  };
  let supported;
  m.split = {
    way, phase, decoding, failed: false, stopped: false, caughtUp: false,
    loaded: 0, total: 0, segment: 0, segments: 0, rate: 0, stems: null, adapter: null,
    downloadNotice: null, caughtUpNotice: null, warmNotice: null,
    // On the processor: the times of the segments and the time left, the record of the split, and the rest of a hidden page.
    pace: { at: 0, first: 0, last: [] }, left: '', attempt: null, restTimer: 0, rests: false, pauses: 0, turn: 'here',
    supported: new Promise((resolve) => { supported = resolve; }),
  };
  m.split.resolveSupported = supported;
  separator.postMessage({ type: 'init', ...way, ...splitOverrides() });
  showSplitStatus(m);
}

/**
 * Waits for the turn of a split, which lasts until endLoad(). A phone has no memory for the open song of Session Musician
 * beside it. One that ends the page during the split is remembered.
 */
async function splitTurn(m) {
  if (handheld && limits.whilePlaying !== 'pause') await closeLargeSong();
  if (!await takeTurn(m, 'mixer-split')) return false;
  if (heapOwner()) { // of an import that had its turn first
    splitFailed(m, 'heap-import', '');
    return false;
  }
  if (handheld) m.split.attempt = beginAttempt('split', { step: 'decode' });
  showSplitStatus(m);
  return true;
}

/**
 * Opens a split session once the device passes wayToSplit(): decodes it at the model's rate, then connects the separation
 * worker to mixer-worker, which answers with six stem tracks. Playback can start once the first ranges are stored. On the
 * processor mixer-worker stores the song first, and onSong() hands it on.
 * @param {File} file One finished song.
 */
async function split(file) {
  const pick = ++pickId;
  if (file.size > SPLIT_MAX_BYTES) {
    refuse(`This file is too large to split. ${LONGEST}`);
    return;
  }
  // The length is read first: a song far too long to split asks for no model, closes no session, and is not held whole as
  // floats, which decodeAudioData does. An estimated length refuses a song only past twice the limit, so a wrong estimate
  // cannot refuse a song that fits; the decode checks the exact length.
  const { seconds, exact } = await songSeconds(file);
  if (pick !== pickId) return;
  if (seconds !== null && seconds > (exact ? 1 : 2) * SPLIT_MAX_SECONDS) {
    refuse(`${LONGEST} This one is ${clock(seconds)}.`);
    return;
  }
  const way = await wayToSplit(pick);
  if (!way) return;
  const m = startSession(baseName(file));
  refuseUnread();
  startSplit(m, way, way.light ? 'load' : 'check', way.light);
  if (!await splitTurn(m)) return;

  // The probe runs before any download, so an unusable GPU costs no time and no bandwidth.
  if (!await m.split.supported || m.id !== loadId) return;
  m.split.decoding = true;
  showSplitStatus(m);
  const rate = m.split.rate;
  let song;
  try {
    song = await decodeMix(m, file);
  } catch (err) {
    // Only the copies can throw, when a long song leaves too little memory for them.
    console.warn('Song decode failed', err);
    song = { frames: Infinity };
  }
  // A download error, or mixer-worker failing, may have stopped the split while the song decoded.
  if (m.id !== loadId || m.split.stopped) return;
  if (!song) {
    failSession(m, 'This browser cannot read this song’s format.');
    return;
  }
  const { channels, planes, unit, frames, peak } = song;
  if (frames === Infinity) {
    failSession(m, `This file is too large to split. ${LONGEST}`);
    return;
  }
  if (frames > SPLIT_MAX_SECONDS * rate) {
    failSession(m, `${LONGEST} This one is ${clock(frames / rate)}.`);
    return;
  }
  if (!frames || !peak) {
    failSession(m, 'This song has no audio.');
    return;
  }
  const stems = STEMS.map((s) => ({ name: s.name, path: `Separated from ${file.name}`, stem: m.split.stems.indexOf(s.key) }));
  if (stems.some((s) => s.stem < 0)) {
    splitFailed(m, 'crash', `Unexpected stem names: ${m.split.stems.join(', ')}`);
    return;
  }
  if (way.light) {
    m.worker.postMessage({ type: 'split', rate, frames, peak, stems, planes, unit }, [planes.buffer]);
  } else {
    const { port1, port2 } = new MessageChannel();
    m.worker.postMessage({ type: 'split', rate, frames, peak, stems, port: port2 }, [port2]);
    m.separator.postMessage({ type: 'separate', channels, frames, port: port1 }, [channels[0].buffer, channels[1].buffer, port1]);
  }
  m.split.decoding = false;
  showSplitStatus(m);
}

// A song that is opened later stops the split, except on iOS before Safari 27.3, where that would free nothing.
onPlaying((list) => {
  if (limits.whilePlaying === 'end' && mix?.separator && !mix.done && list.some((p) => p.who === 'session' && p.bytes > SMALL_SONG)) {
    splitFailed(mix, 'song-open', '');
  }
});

/** Goes on with a split that did not end, from what mixer-worker found of it. */
async function continueSplit(m, { tracks, rate }) {
  if (!m.way) {
    // Its index was there but could not be read, so it was taken for a complete mix.
    closeSession();
    continueLast();
    return;
  }
  startSplit(m, m.way, 'load');
  if (await splitTurn(m)) onTracks(m, tracks, rate);
}

/** mixer-worker hands over the song of a split on the processor, with the checkpoint that it begins at. */
function onSong(m, { planes, unit, frames, from, port }) {
  if (!m.separator) return;
  m.split.attempt?.step('separation', 'cpu6');
  m.separator.postMessage({ type: 'separate', planes, unit, frames, from, port }, [planes.buffer, from.overlap.buffer, port]);
  restHidden(m);
}

/** A phone stops a hidden page, or ends one that works on, so there a split rests after the segment that runs. */
function restHidden(m) {
  const s = m.split;
  clearTimeout(s.restTimer);
  if (limits.hiddenPauseMs === null || !m.separator) return;
  if (!document.hidden) rest(m, false);
  else if (limits.hiddenPauseMs === 0) rest(m, true);
  else s.restTimer = setTimeout(rest, limits.hiddenPauseMs, m, true);
}

/** Has a split rest or go on. While it rests its turn goes to another tab, so it goes on with a new one. */
async function rest(m, rests) {
  const s = m.split;
  s.rests = rests;
  s.pace.at = 0;
  if (!rests && s.turn === 'over') {
    s.turn = 'asked';
    if (!await takeTurn(m, 'mixer-split')) return;
    s.turn = 'here';
    if (s.rests) {
      turnOver(m);
      return;
    }
    showSplitStatus(m);
  }
  if (s.turn === 'here') m.separator?.postMessage({ type: 'pause', paused: rests && ++s.pauses });
}

/** Nothing of a split runs, so another tab may work. */
function turnOver(m) {
  m.split.turn = 'over';
  m.unpacked?.();
}

document.addEventListener('visibilitychange', () => {
  if (mix?.split) restHidden(mix);
});

/** The song's length in seconds, read without decoding it: mixer-worker parses a WAV or AIFF header. @returns as codedSeconds */
async function songSeconds(file) {
  const worker = new Worker('mixer-worker.js', { type: 'module' });
  const header = await new Promise((resolve) => {
    worker.onmessage = ({ data }) => resolve(data.seconds);
    worker.onerror = () => resolve(null);
    worker.postMessage({ type: 'length', file });
  });
  worker.terminate();
  return header === null ? codedSeconds(file, file.name) : { seconds: header, exact: true };
}

/**
 * The length of a file that is neither WAV nor AIFF: a phone or tablet counts the frames of an MP3 or AAC file, and any other
 * loads only its metadata into an <audio> element.
 * @returns {Promise<{seconds: number|null, exact: boolean}>} `seconds` is null when none can tell. What a media element
 *   says is not `exact`: it estimates some lengths, such as a VBR MP3's without a Xing header, from the first frames.
 */
async function codedSeconds(file, name) {
  const counted = handheld && /\.(mp3|aac)$/i.test(name) ? await mpegSeconds(file).catch(() => null) : null;
  if (counted !== null) return { seconds: counted, exact: true };
  return { seconds: await mediaSeconds(file).catch(() => null), exact: false };
}

/**
 * Decodes the song at the model's rate and folds it to two finite channels, the way mixer-worker folds tracks.
 * @returns {Promise<{channels: Float32Array[]|null, frames: number, peak: number}|null>} null when the browser cannot
 *   read it. A song too long to split comes back with its length only, and one for the processor as songPlanes().
 */
async function decodeMix(m, file) {
  const rate = m.split.rate;
  // decodeAudioData resamples to its context's rate, and an OfflineAudioContext needs no audio device.
  const decode = async (blob) => new OfflineAudioContext(2, 1, rate).decodeAudioData(await blob.arrayBuffer());
  let buffer = null;
  try {
    buffer = await decode(file);
  } catch {
    // decodeAudioData in Chrome and Firefox cannot read AIFF, so mixer-worker rewrites one as a float WAV.
    if (m.id !== loadId) return null;
    const wav = await new Promise((resolve) => {
      m.asWav = resolve;
      m.worker.postMessage({ type: 'as-wav', file });
    });
    m.asWav = null;
    if (m.id !== loadId || !wav) return null;
    buffer = await decode(wav).catch(() => null);
  }
  if (m.id !== loadId || !buffer) return null;
  const n = buffer.numberOfChannels;
  const frames = buffer.length;
  if (frames > SPLIT_MAX_SECONDS * rate) return { channels: null, frames, peak: 0 };
  if (m.split.way.light) return songPlanes(buffer);
  const channels = [new Float32Array(frames), new Float32Array(frames)];
  if (n === 1) {
    buffer.copyFromChannel(channels[0], 0);
    channels[1].set(channels[0]);
  } else if (n === 2) {
    buffer.copyFromChannel(channels[0], 0);
    buffer.copyFromChannel(channels[1], 1);
  } else {
    // Channel c adds into c mod 2, scaled so the fold stays near the original level.
    const gain = 1 / Math.sqrt(Math.ceil(n / 2));
    for (let c = 0; c < n; c++) {
      const src = buffer.getChannelData(c);
      const dst = channels[c % 2];
      for (let i = 0; i < frames; i++) dst[i] += src[i];
    }
    for (const d of channels) for (let i = 0; i < frames; i++) d[i] *= gain;
  }
  // The separation worker needs finite input, and mixer-worker sizes the stems' storage scale from the peak.
  let peak = 0;
  for (const d of channels) {
    for (let i = 0; i < frames; i++) {
      const v = d[i];
      if (v - v !== 0) d[i] = 0;
      else if (Math.abs(v) > peak) peak = Math.abs(v);
    }
  }
  return { channels, frames, peak };
}

/**
 * A decoded song in 16 bits, a quarter of the bytes that decodeMix() needs beside the AudioBuffer: the left channel, then
 * the right one, in units that bring the peak to full scale. More than two channels fold as there.
 * @param {AudioBuffer} buffer
 * @returns {{planes: Int16Array, unit: number, frames: number, peak: number}}
 */
export function songPlanes(buffer) {
  const { length: frames, numberOfChannels: n } = buffer;
  const sources = Array.from({ length: n }, (_, c) => buffer.getChannelData(c));
  const sides = n === 1 ? [sources, sources] : [0, 1].map((side) => sources.filter((_, c) => c % 2 === side));
  const gain = n > 2 ? 1 / Math.sqrt(Math.ceil(n / 2)) : 1;
  const sample = (side, i) => {
    let v = 0;
    for (const source of side) v += source[i];
    return v - v === 0 ? v * gain : 0;
  };
  let peak = 0;
  for (const side of sides) for (let i = 0; i < frames; i++) peak = Math.max(peak, Math.abs(sample(side, i)));
  const unit = peak / 32767 || 1;
  const planes = new Int16Array(frames * 2);
  sides.forEach((side, c) => {
    for (let i = 0, q = c * frames; i < frames; i++) planes[q++] = Math.round(sample(side, i) / unit);
  });
  return { planes, unit, frames, peak };
}

function onSeparatorMessage(m, msg) {
  const s = m.split;
  if (s.stopped) return;
  if (msg.type === 'gpu') {
    Object.assign(s, { rate: msg.sampleRate, stems: msg.stems, adapter: msg.adapter });
    s.resolveSupported(true);
  } else if (msg.type === 'progress') {
    s.phase = msg.phase;
    setHeapOwner(msg.phase === 'download' ? null : 'mixer');
    if (msg.phase === 'download') {
      Object.assign(s, { loaded: msg.loaded, total: msg.total });
      s.downloadNotice ??= notice('brand', 'Downloading the stem model, 216 MB, from Hugging Face. This happens once; the browser keeps it for later splits. Your song stays on this device.', 'cloud-arrow-down');
    } else {
      removeDownloadNotice(s);
      if (msg.phase === 'separate') {
        Object.assign(s, { segment: msg.segment, segments: msg.segments });
        if (s.way.light) {
          const { seconds, warm } = paceOf(s.pace, s.segments - s.segment);
          s.left = seconds ? ` · ${timeLeft(seconds)}` : '';
          if (warm) s.warmNotice ??= notice('brand', WARM, 'circle-info');
        }
      }
    }
    showSplitStatus(m);
  } else if (msg.type === 'resting') {
    // The page may have been shown again meanwhile, and hidden once more: then a later pause is on its way.
    if (s.rests && msg.pause === s.pauses) turnOver(m);
  } else if (msg.type === 'notice' && msg.code === 'model-not-saved') {
    console.warn('Stem model not saved', msg.detail);
    notice('warning', 'This browser could not keep the stem model, so the next split downloads it again.');
  } else if (msg.type === 'done') {
    // Ranges already posted on the port still arrive after the sender is gone.
    console.info('Stems split', msg);
    m.separator?.terminate();
    m.separator = null;
    if (m.done) splitOver(m);
  } else if (msg.type === 'error') {
    splitFailed(m, msg.code, msg.detail);
  }
}

/**
 * Writes the one status line, with precedence download > reading the song > loading > splitting > checking. The live
 * region reads out each phase once; only the visible line carries the numbers.
 */
function showSplitStatus(m) {
  const s = m.split;
  if (s.stopped || m.done) return;
  let phase = 'Checking graphics';
  let detail = '';
  let value = null;
  if (s.phase === 'download') {
    phase = 'Downloading';
    value = s.total ? Math.floor((s.loaded / s.total) * 100) : 0;
    detail = ` ${Math.round(s.loaded / 1e6)} of ${Math.round(s.total / 1e6)} MB`;
  } else if (s.decoding) {
    phase = 'Reading song';
  } else if (s.phase === 'load') {
    phase = 'Loading model';
  } else if (s.phase === 'separate') {
    phase = 'Splitting';
    value = s.segments ? Math.floor((s.segment / s.segments) * 100) : 0;
    detail = ` ${value}%${s.left}`;
  }
  unpackEl.hidden = false;
  setStatus(phase, phase + detail, value);
  announce(phase);
}

function removeDownloadNotice(s) {
  s.downloadNotice?.remove();
  s.downloadNotice = null;
}

/** Removes the notices that hold only while the song splits. */
function removeSplitNotices(s) {
  removeDownloadNotice(s);
  s.caughtUpNotice?.remove();
  s.caughtUpNotice = null;
  s.warmNotice?.remove();
  s.warmNotice = null;
}

/** Ends a split with the copy for `code`. Idempotent: only the first failure shows. */
function splitFailed(m, code, detail) {
  const s = m.split;
  if (s.failed) return;
  s.failed = true;
  console.warn('Stem split failed', code, detail);
  // These come before the engine has its memory.
  if (['runtime', 'download', 'integrity'].includes(code)) setHeapOwner(null);
  s.resolveSupported(false);
  stopSplit(m);
  const kept = m.frontier > 0 ? ' What is already split still plays.' : '';
  const errors = s.way.light ? { ...SPLIT_ERRORS, ...PROCESSOR_ERRORS } : SPLIT_ERRORS;
  failNotice(m, (errors[code] ?? errors.failed) + kept);
  updateTransport();
}

/** Stops splitting for good; mixer-worker keeps what it stored playable, the way it does after a storage error. */
function stopSplit(m) {
  const s = m.split;
  m.separator?.terminate();
  m.separator = null;
  if (s.stopped) return;
  s.stopped = true;
  endLoad(m);
  m.worker.postMessage({ type: 'split-stopped' });
  unpackEl.hidden = true;
  removeSplitNotices(s);
  announce('');
}

/** Every stem is stored, so the whole song plays and seeks. */
function endSplit(m) {
  unpackEl.hidden = true;
  removeSplitNotices(m.split);
  // A split that stopped early has a notice saying what still plays.
  if (!m.split.stopped) announce('All six stems are ready.');
  if (!m.separator) splitOver(m);
}

/** The stems are stored and the separation worker is gone with its memory, so an import may go on. */
function splitOver(m) {
  m.split.attempt?.done();
  endLoad(m);
}

// Test hook: lets a harness fetch the model or ONNX Runtime's wasm from another URL. The worker still checks the
// pinned SHA-256 and SRI hash, so an override can change only where identical bytes come from.
function splitOverrides() {
  const overrides = {};
  try {
    const modelUrl = localStorage.getItem('equalization.rocks:model-url');
    const wasmUrl = localStorage.getItem('equalization.rocks:ort-wasm-url');
    if (modelUrl !== null) overrides.modelUrl = modelUrl;
    if (wasmUrl !== null) overrides.wasmUrl = wasmUrl;
  } catch {
    // Expected where site storage is blocked.
  }
  return overrides;
}

// --- Audio graph ---

/**
 * One analyser per channel: an AnalyserNode mixes its input to mono, which hides one-sided and out-of-phase sound.
 * Each holds one output buffer plus one meter interval, since the audio thread renders a whole buffer between reads.
 */
function meterTap(ctx, source, channels) {
  const fftSize = Math.min(32768, 2 ** Math.ceil(Math.log2((ctx.baseLatency + METER_INTERVAL_MS / 1000) * ctx.sampleRate)));
  const split = new ChannelSplitterNode(ctx, { numberOfOutputs: channels });
  source.connect(split);
  return Array.from({ length: channels }, (_, ch) => {
    const analyser = new AnalyserNode(ctx, { fftSize });
    split.connect(analyser, ch);
    return analyser;
  });
}

function buildMaster(m, trackCount) {
  const ctx = m.ctx;
  m.master = {
    decay: 2, time: 350, feedback: 35, fader: Math.min(0, Math.max(-24, Math.round(-10 * Math.log10(Math.max(1, trackCount))))),
    ...m.desk?.master,
  };
  m.bus = new GainNode(ctx);
  m.masterFader = new GainNode(ctx, { gain: dbToGain(m.master.fader) });
  m.bus.connect(m.masterFader).connect(ctx.destination);
  m.masterMeters = meterTap(ctx, m.masterFader, 2).map((analyser) => ({ analysers: [analyser], el: null, shown: FLOOR_DB }));

  // A mono reverb input gives every source the IR's full stereo width, whatever its pan.
  m.reverbIn = new GainNode(ctx, { channelCount: 1, channelCountMode: 'explicit' });
  m.convolver = new ConvolverNode(ctx, { buffer: makeImpulseResponse(ctx, m.master.decay) });
  m.reverbIn.connect(m.convolver).connect(m.bus);

  m.delayIn = new GainNode(ctx);
  m.delay = new DelayNode(ctx, { maxDelayTime: 2, delayTime: m.master.time / 1000 });
  m.feedback = new GainNode(ctx, { gain: m.master.feedback / 100 });
  m.delayIn.connect(m.delay).connect(m.bus);
  m.delay.connect(m.feedback).connect(m.delay);

  drawMaster(m);
}

/** Fills the Master card for the desk that shows. */
function drawMaster(m) {
  const meters = (tip) => ['Left', 'Right'].map((side) => `
          <div class="wa-stack wa-gap-xs wa-align-items-center">
            <meter id="mx-master-${side.toLowerCase()}" ${LEVEL_ATTRS} aria-label="${side} level"></meter>
            <span class="wa-form-control-label wa-font-size-xs" aria-hidden="true">${side[0]}</span>
          </div>${tip(side.toLowerCase())}`).join('');
  const tip = (key, text = TIPS[key], attrs = '') => `
        <wa-tooltip for="mx-master-${key}"${attrs}>${text}</wa-tooltip>`;
  const fader = `<wa-slider id="mx-master-fader" ${FADER_ATTRS} ${hintAttr('master')} value="${m.master.fader}" with-tooltip></wa-slider>`;
  // A name's tooltip appends its id to the heading's aria-labelledby, so each name refers to itself first.
  masterSlot.innerHTML = compact.matches ? `
    <wa-card class="strip" role="group" aria-labelledby="mx-master-name">
      ${openerHtml('master', 'Master')}
      <div class="wa-cluster wa-flex-nowrap wa-gap-2xs wa-align-items-start wa-justify-content-center">
        ${fader}${meters(() => '')}
      </div>
    </wa-card>` : `
    <wa-card class="strip" role="group" aria-labelledby="mx-master-name">
      <h2 slot="header" id="mx-master-name" class="wa-heading-m wa-text-truncate" tabindex="0" aria-labelledby="mx-master-name">Master</h2>${tip('name', TIPS.masterName)}
      <div class="wa-stack wa-gap-s">${knobsHtml('master', MASTER_KNOBS, m.master, 'class="wa-visually-hidden-hint" size="xs" with-tooltip', tip)}
        <wa-divider></wa-divider>
        <div class="wa-cluster wa-flex-nowrap wa-gap-xs wa-align-items-start wa-justify-content-center">
          ${fader}${tip('fader', TIPS.master, ' placement="left"')}${meters((side) => tip(side, TIPS.masterMeter))}
        </div>
      </div>
    </wa-card>`;
  prepareCard(masterSlot);
  m.masterMeters[0].el = document.getElementById('mx-master-left');
  m.masterMeters[1].el = document.getElementById('mx-master-right');
}

/** Gives a card's sliders their units, and the name on the compact desk its closed state. */
function prepareCard(card) {
  for (const slider of card.querySelectorAll('wa-slider')) slider.valueFormatter = FORMATS[slider.id.split('-')[2]];
  const opener = card.querySelector('[id$="-open"]');
  if (opener) setInnerAria(opener, { 'aria-expanded': false });
}

function buildStrips(m, tracks) {
  const fragment = document.createDocumentFragment();
  m.strips = tracks.map((info) => {
    const t = createStrip(m, info);
    fragment.append(t.card);
    stripObserver.observe(t.card);
    return t;
  });
  stripsEl.replaceChildren(fragment);
  updateAudible(m);
  requestAnimationFrame(() => setTimeout(() => enableValueBubbles(m, 0)));
}

// A value bubble renders a tooltip inside its slider, and one per slider up front makes first paint much slower.
function enableValueBubbles(m, from) {
  if (m.id !== loadId) return;
  const end = Math.min(from + 4, m.strips.length);
  for (let i = from; i < end; i++) showValueBubbles(m.strips[i]);
  if (end < m.strips.length) setTimeout(() => enableValueBubbles(m, end));
}

function showValueBubbles(t) {
  if (t.bubbles) return;
  t.bubbles = true;
  for (const slider of t.card.querySelectorAll('wa-slider')) slider.withTooltip = true;
}

function createStrip(m, info) {
  // Every stem shares the song's file name, so a name like x.L.wav or one with "click" in it must not pan or mute them.
  const stem = info.stem !== undefined;
  const side = stem ? undefined : /\.([LR])\.[^.]+$/i.exec(info.path)?.[1].toUpperCase();
  const desk = m.desk?.tracks[info.id];
  const mute = desk?.mute ?? (!stem && /click/i.test(info.name));
  const t = {
    id: info.id, name: info.name, path: info.path, stem: info.stem,
    streaming: info.kind === 'pcm' && STREAM_FACTORS.includes(info.rate / m.rate),
    values: {
      gate: GATE_OFF, comp: 0, low: 0, mid: 0, high: 0, drive: 0, pan: side === 'L' ? -100 : side === 'R' ? 100 : 0, delay: 0, reverb: 0, fader: 0,
      ...desk?.values,
    },
    mute, solo: desk?.solo ?? false, audible: !mute, failed: false, error: null, player: null, channels: 0, bubbles: false,
  };
  t.card = document.createElement('wa-card');
  t.card.className = 'strip';
  t.card.setAttribute('role', 'group');
  t.card.setAttribute('aria-labelledby', `mx-${t.id}-name`);
  t.level = { analysers: [], el: null, shown: FLOOR_DB };
  drawStrip(t);
  buildStripAudio(m, t);
  if (info.kind === 'error') failStrip(m, t, info.error || 'This track could not be read.');
  return t;
}

/** Fills a strip's card from the state of its track, for the desk that shows. */
function drawStrip(t) {
  t.card.innerHTML = compact.matches ? compactStripHtml(t) : stripHtml(t);
  t.stack = t.card.querySelector('.wa-stack');
  t.level.el = t.card.querySelector('meter');
  t.level.el.value = t.level.shown;
  t.bubbles = false;
  prepareCard(t.card);
  for (const button of t.card.querySelectorAll('[data-tip="mute"], [data-tip="solo"]')) setToggle(button, t[button.dataset.tip]);
  if (t.failed) drawFailure(t);
  else if (!t.streaming && !t.player) t.stack.insertAdjacentHTML('afterbegin', '<wa-progress-bar indeterminate label="Decoding"></wa-progress-bar>');
}

const togglesHtml = (i) => `
        <wa-button id="mx-${i}-mute" data-tip="mute" size="xs">Mute</wa-button>
        <wa-button id="mx-${i}-solo" data-tip="solo" size="xs">Solo</wa-button>`;

const faderHtml = (t) => `
      <div class="wa-cluster wa-flex-nowrap wa-gap-xs wa-align-items-start wa-justify-content-center">
        <wa-slider id="mx-${t.id}-fader" data-tip="fader" ${FADER_ATTRS} ${hintAttr('fader')} value="${t.values.fader}"></wa-slider>
        <meter id="mx-${t.id}-meter" data-tip="meter" ${LEVEL_ATTRS} aria-hidden="true"></meter>
      </div>`;

function stripHtml(t) {
  const i = t.id;
  return `
    <h2 slot="header" id="mx-${i}-name" data-tip="name" class="wa-heading-m wa-text-truncate" tabindex="0" aria-labelledby="mx-${i}-name">${escapeHtml(t.name)}</h2>
    <div class="wa-stack wa-gap-s">${knobsHtml(i, KNOBS, t.values, 'class="wa-visually-hidden-hint" size="xs"')}
      <div class="wa-cluster wa-flex-nowrap wa-gap-xs">${togglesHtml(i)}
      </div>${faderHtml(t)}
    </div>`;
}

/** The compact desk's strip holds what a mix needs at every moment. Its name opens the rest in the panel. */
function compactStripHtml(t) {
  return `
    ${openerHtml(t.id, t.name)}
    <div class="wa-stack wa-gap-xs">${faderHtml(t)}${togglesHtml(t.id)}
    </div>`;
}

const openerHtml = (owner, name) =>
  `<h2 slot="header" id="mx-${owner}-name"><wa-button id="mx-${owner}-open" size="xs" appearance="plain">${escapeHtml(name)}</wa-button></h2>`;

// The player applies gate and comp before the EQ. Routing never changes.
function buildStripAudio(m, t) {
  const ctx = m.ctx;
  t.low = new BiquadFilterNode(ctx, { type: 'lowshelf', frequency: 100, gain: t.values.low });
  t.mid = new BiquadFilterNode(ctx, { type: 'peaking', frequency: 1000, Q: 0.7, gain: t.values.mid });
  t.high = new BiquadFilterNode(ctx, { type: 'highshelf', frequency: 10000, gain: t.values.high });
  for (const filter of [t.low, t.mid, t.high]) {
    for (const param of [filter.frequency, filter.Q, filter.gain, filter.detune]) param.automationRate = 'k-rate';
  }
  t.headroom = new GainNode(ctx, { gain: 1 / DRIVE_HEADROOM });
  // Oversampling adds latency in Chrome, which would shift this track against the others.
  t.shaper = new WaveShaperNode(ctx, { oversample: 'none', curve: driveCurve(t.values.drive) });
  t.fader = new GainNode(ctx, { gain: t.audible ? dbToGain(t.values.fader) : 0 });
  t.panner = new StereoPannerNode(ctx, { pan: t.values.pan / 100 });
  t.delaySend = new GainNode(ctx, { gain: t.values.delay / 100 });
  t.reverbSend = new GainNode(ctx, { gain: t.values.reverb / 100 });
  t.low.connect(t.mid).connect(t.high).connect(t.headroom).connect(t.shaper).connect(t.fader).connect(t.panner).connect(m.bus);
  t.panner.connect(t.delaySend).connect(m.delayIn);
  t.panner.connect(t.reverbSend).connect(m.reverbIn);
}

function createPlayer(m, t, channels, frames) {
  t.channels = channels;
  t.player = new AudioWorkletNode(m.ctx, 'track-player', {
    numberOfInputs: 0,
    numberOfOutputs: 1,
    outputChannelCount: [channels],
    processorOptions: { frames },
    parameterData: { gate: t.values.gate, comp: t.values.comp / 100 },
  });
  t.player.connect(t.low);
  // Tapped before the panner, so the meter reads the track's own channels whatever its pan.
  t.level.analysers = meterTap(m.ctx, t.fader, channels);
  t.player.port.onmessage = (e) => {
    if (m.id === loadId && e.data.type === 'primed' && e.data.generation === m.generation) settlePrime(m, t);
  };
  t.player.onprocessorerror = () => {
    if (m.id === loadId) failStrip(m, t, 'This track stopped playing because of an error.');
  };
  const { port1, port2 } = new MessageChannel();
  t.player.port.postMessage({ type: 'connect', port: port1 }, [port1]);
  m.worker.postMessage({ type: 'connect', id: t.id, port: port2 }, [port2]);
  // A track that arrives mid-play joins on the stored transport, so it lands in sync with the rest.
  if (m.state === 'playing') {
    const { generation, frame, when } = m.transport;
    t.player.port.postMessage({ type: 'prime', generation, frame });
    t.player.port.postMessage({ type: 'play', generation, when });
  } else if (m.state === 'priming') {
    // Position and generation are fixed while priming; every change goes through stop() first.
    t.player.port.postMessage({ type: 'prime', generation: m.generation, frame: m.position });
  }
}

function failStrip(m, t, message) {
  if (t.failed) return;
  t.failed = true;
  t.error = message;
  t.card.querySelector('wa-progress-bar')?.remove();
  // A song the browser cannot read cannot be split either.
  document.getElementById('mx-offer-split')?.closest('wa-callout').remove();
  drawFailure(t);
  if (m.open === t.id) drawPanel(m);
  settlePrime(m, t);
  // A strip can fail while it is being built, before it is in m.strips.
  t.audible = false;
  applyFader(m, t);
  updateAudible(m);
  updateTransport();
}

/** Shows why a track does not play: in its strip, or where that is too narrow, in the panel that its name opens. */
function drawFailure(t) {
  for (const el of t.card.querySelectorAll('wa-slider, wa-button[data-tip]')) el.disabled = true;
  const opener = t.card.querySelector(`#mx-${t.id}-open`);
  if (opener) {
    opener.variant = 'danger';
    opener.insertAdjacentHTML('afterbegin', '<wa-icon slot="start" name="triangle-exclamation" label="Does not play:"></wa-icon>');
  } else {
    t.stack.insertAdjacentHTML('afterbegin', calloutHtml('danger', 'xs', t.error));
  }
}

// --- Compact desk ---

/**
 * Opens a track's controls, or Master's, in the panel below the compact desk, or closes them when they are open.
 * @param {number|'master'} owner
 */
function togglePanel(m, owner) {
  const before = m.open;
  m.open = owner === before ? null : owner;
  if (before !== null) setExpanded(before, false);
  if (m.open !== null) setExpanded(m.open, true);
  drawPanel(m);
  if (m.open === null) return;
  // The sliders reach their full height only once they have rendered, and the card shows its header.
  Promise.all(Array.from(panelEl.querySelectorAll('wa-card, wa-slider'), (el) => el.updateComplete)).then(() => {
    // The panel comes after every strip and Master: who pressed the name with a key goes on there.
    if (lastInput() !== 'touch' && document.activeElement?.id === `mx-${owner}-open`) document.getElementById('mx-panel-name')?.focus({ preventScroll: true });
    panelEl.scrollIntoView({ block: 'start' });
  });
}

function setExpanded(owner, open) {
  setInnerAria(document.getElementById(`mx-${owner}-open`), { 'aria-expanded': open });
}

function drawPanel(m) {
  panelEl.hidden = m.open === null;
  if (m.open === null) {
    panelEl.replaceChildren();
    return;
  }
  const t = m.strips[m.open];
  const attrs = 'size="s" with-tooltip';
  const body = !t ? knobsHtml('master', MASTER_KNOBS, m.master, attrs)
    : t.failed ? calloutHtml('danger', 's', t.error) : knobsHtml(t.id, KNOBS, t.values, attrs);
  panelEl.innerHTML = `
    <wa-card role="group" aria-labelledby="mx-panel-name">
      <h2 slot="header" id="mx-panel-name" class="wa-heading-m" tabindex="-1">${t ? escapeHtml(t.name) : 'Master'}</h2>
      <div class="wa-grid">${body}</div>
    </wa-card>`;
  prepareCard(panelEl);
}

// A rotation changes the desk of a tablet. The cards are drawn again from the state of the session.
compact.addEventListener('change', () => {
  const m = mix;
  if (!m?.master) return;
  const focused = document.activeElement;
  const lost = [masterSlot, stripsEl, panelEl].some((el) => el.contains(focused));
  const owner = /^mx-(\d+|master)-/.exec(focused?.id)?.[1] ?? m.open ?? 'master';
  m.open = null;
  drawPanel(m);
  drawMaster(m);
  for (const t of m.strips) drawStrip(t);
  enableValueBubbles(m, 0);
  if (!lost) return;
  // The same control on the new desk, or the name of its track.
  const name = document.getElementById(`mx-${owner}-${compact.matches ? 'open' : 'name'}`);
  const el = focused.id.endsWith('-name') ? name : document.getElementById(focused.id) ?? name;
  Promise.all([el.closest('wa-card').updateComplete, el.updateComplete]).then(() => el.focus());
});

// --- Controls ---

function setStripControl(m, t, key, value) {
  const now = m.ctx.currentTime;
  t.values[key] = value;
  if (key === 'gate') t.player?.parameters.get('gate').setValueAtTime(value, now);
  else if (key === 'comp') t.player?.parameters.get('comp').setValueAtTime(value / 100, now);
  else if (key === 'low' || key === 'mid' || key === 'high') t[key].gain.setTargetAtTime(value, now, SMOOTHING);
  else if (key === 'drive') t.shaper.curve = driveCurve(value);
  else if (key === 'pan') t.panner.pan.setTargetAtTime(value / 100, now, SMOOTHING);
  else if (key === 'delay') t.delaySend.gain.setTargetAtTime(value / 100, now, SMOOTHING);
  else if (key === 'reverb') t.reverbSend.gain.setTargetAtTime(value / 100, now, SMOOTHING);
  else if (key === 'fader') applyFader(m, t);
}

function setMasterControl(m, key, value, committed) {
  const now = m.ctx.currentTime;
  m.master[key] = value;
  if (key === 'fader') {
    m.masterFader.gain.setTargetAtTime(dbToGain(value), now, SMOOTHING);
    return;
  }
  if (key === 'time') {
    m.delay.delayTime.setTargetAtTime(value / 1000, now, SMOOTHING);
  } else if (key === 'feedback') {
    m.feedback.gain.setTargetAtTime(value / 100, now, SMOOTHING);
  } else if (key === 'decay' && committed) {
    // Rebuilding a long IR on every input event would stall the page and drop the reverb out.
    m.convolver.buffer = makeImpulseResponse(m.ctx, value);
  }
  // A longer tail must keep an idle context running until it has died away.
  if (m.state === 'stopped' && m.ctx.state === 'running') scheduleSuspend(m);
}

function applyFader(m, t) {
  t.fader.gain.setTargetAtTime(t.audible ? dbToGain(t.values.fader) : 0, m.ctx.currentTime, SMOOTHING);
}

// Audible = not muted, and soloed whenever any strip is soloed. The shared delay and reverb returns stay open.
function updateAudible(m) {
  const soloing = m.strips.some((t) => t.solo && !t.failed);
  for (const t of m.strips) {
    const audible = !t.failed && !t.mute && (!soloing || t.solo);
    if (audible === t.audible) continue;
    t.audible = audible;
    applyFader(m, t);
  }
}

function onControl(e, committed) {
  const m = mix;
  const match = /^mx-(\d+|master)-(\w+)$/.exec(e.target.id);
  if (!m?.ctx || !match) return;
  const [, owner, key] = match;
  const el = e.target;
  deskChanged(m);
  if (owner === 'master') {
    setMasterControl(m, key, el.value, committed);
    return;
  }
  if (!committed) setStripControl(m, m.strips[Number(owner)], key, el.value);
}

root.addEventListener('input', (e) => onControl(e, false));
root.addEventListener('change', (e) => onControl(e, true));

/** Shows a Mute or Solo button as solid red when on and neutral when off. */
function setToggle(button, on) {
  button.variant = on ? 'danger' : 'neutral';
  button.appearance = on ? 'accent' : 'outlined';
  setInnerAria(button, { 'aria-pressed': on, 'aria-description': TIPS[button.dataset.tip] });
}

/** wa-button has no pressed or expanded state and does not forward ARIA from its host, so it goes on its inner button. */
function setInnerAria(button, attributes) {
  customElements.whenDefined('wa-button').then(() => button.updateComplete).then(() => {
    const inner = button.shadowRoot.querySelector('button');
    for (const [name, value] of Object.entries(attributes)) inner.setAttribute(name, value);
  });
}

stripsEl.addEventListener('click', (e) => {
  const button = e.target.closest('wa-button');
  const m = mix;
  if (!button || button.disabled || !m) return;
  const t = m.strips[Number(button.id.split('-')[1])];
  const key = button.dataset.tip;
  if (!key) {
    togglePanel(m, t.id);
    return;
  }
  t[key] = !t[key];
  setToggle(button, t[key]);
  updateAudible(m);
  deskChanged(m);
});

masterSlot.addEventListener('click', (e) => {
  if (mix && e.target.closest('#mx-master-open')) togglePanel(mix, 'master');
});

// Browsers make a click only of a touch with one finger. While a finger holds a fader, the tap of another on a button
// gets its click here.
let fingers = 0;
let clicked = false;
window.addEventListener('touchstart', (e) => { fingers = e.touches.length; }, { capture: true, passive: true });
root.addEventListener('pointerup', (e) => {
  const button = e.pointerType === 'touch' && fingers > 1 && e.target.closest('wa-button');
  clicked = button && document.elementFromPoint(e.clientX, e.clientY)?.closest('wa-button') === button;
  if (clicked) button.click();
});
// One click is enough, should a browser make its own after all.
root.addEventListener('touchend', (e) => {
  if (clicked && e.cancelable) e.preventDefault();
});

// Teaching tooltips are created on first contact: one per control up front would double first paint.
const tipped = new WeakSet();

function onTipContact(e) {
  // Strips that render under a resting pointer get pointerover, and some browsers send a motionless pointermove.
  if (e.type === 'pointermove' && !e.movementX && !e.movementY) return;
  const el = e.target.closest('[data-tip]');
  if (!el || tipped.has(el)) return;
  const key = el.dataset.tip;
  const t = mix.strips[Number(el.id.split('-')[1])];
  showValueBubbles(t);
  // Nothing closes a tooltip that a finger opened over the control it is setting.
  if ((e.pointerType ?? lastInput()) === 'touch') return;
  tipped.add(el);
  const tip = document.createElement('wa-tooltip');
  tip.setAttribute('for', el.id);
  if (key === 'fader') tip.placement = 'left';
  tip.innerHTML = key === 'name' ? `${escapeHtml(t.path)}<br>${TIPS[t.stem === undefined ? 'name' : 'stem']}` : TIPS[key];
  el.after(tip);
  tip.open = true;
}

stripsEl.addEventListener('pointermove', onTipContact);
stripsEl.addEventListener('focusin', onTipContact);

// --- Transport ---

function canStart(m) {
  if (m.lost) return false;
  if (!(m.strips.every((t) => !t.streaming || t.player || t.failed) && m.frontier > 0)) return false;
  // While a song splits, Start waits for some audio past the position, so playback does not stop again at once.
  // A split that stopped early plays what it has.
  return !m.split || m.done || m.split.stopped || m.frontier >= m.position + SPLIT_LEAD_SECONDS * m.rate;
}

/** The frame where playback must stop: the split frontier while a split is unfinished, else the song's end. */
function playableEnd(m) {
  return m.split && !m.done ? Math.min(m.duration, m.frontier) : m.duration;
}

function livePlayers(m) {
  return m.strips.filter((t) => t.player && !t.failed);
}

function updateTransport() {
  const m = mix;
  const focused = document.activeElement;
  startButton.disabled = !(m?.state === 'stopped' && canStart(m));
  startButton.loading = m?.state === 'priming';
  // Start turns on again after every stop, but the session becomes ready only once; a split reads out its own phases.
  if (m && !m.ready && !startButton.disabled) {
    m.ready = true;
    if (!m.split) announce('The session is ready.');
  }
  stopButton.disabled = !(m?.state === 'playing' || m?.state === 'priming');
  seek.disabled = !(m?.ctx && m.duration && m.frontier > 0);
  // Disabling the focused button drops focus to <body>, so it moves to the control that takes over.
  let next = null;
  if (focused === startButton && startButton.disabled) next = stopButton.disabled ? seek : stopButton;
  else if (focused === stopButton && stopButton.disabled) next = startButton.disabled ? seek : startButton;
  // A wa-button focuses its inner <button>, which stays disabled until the component's update lands.
  if (next && !next.disabled) next.updateComplete.then(() => next.focus());
}

function positionFrames(m, now) {
  if (m.state !== 'playing') return m.position;
  return Math.min(m.duration, m.transport.frame + Math.max(0, now - m.transport.when) * m.rate);
}

/** Seconds into the song of the audio now reaching the speakers. */
function heardSeconds(m) {
  return m.rate ? positionFrames(m, m.ctx.getOutputTimestamp().contextTime) / m.rate : 0;
}

// Redraws the timecode, and the seek bar when the user is not holding it, once per displayed second.
function updateClock(m, force = false) {
  const rate = m.rate || 1;
  const seconds = heardSeconds(m);
  // Rounded so a resampled track a few frames short of 30 s still reads 0:30, and the end matches it.
  const total = Math.round(m.duration / rate);
  const second = seconds >= m.duration / rate ? total : Math.floor(seconds);
  if (!force && second === m.shownSecond) return;
  m.shownSecond = second;
  // A phone can end a tab while it plays, without another event.
  if (m.state === 'playing' && second % PLACE_SAVE_S === 0) deskChanged(m);
  clockEl.textContent = `${clock(second)} / ${clock(total)}`;
  if (m.seekTimer || isSliderDragging(seek)) return;
  seek.value = Math.min(seek.max, Math.round(seconds * 10) / 10);
}

function waitPrimed(m, players) {
  return new Promise((resolve) => {
    if (!players.length) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, PRIME_TIMEOUT_MS);
    m.primeWait = {
      pending: new Set(players),
      resolve: () => {
        clearTimeout(timer);
        resolve();
      },
    };
  });
}

function settlePrime(m, t) {
  if (m.primeWait?.pending.delete(t) && !m.primeWait.pending.size) m.primeWait.resolve();
}

// Chrome renders a whole output buffer per callback, so a message must arrive about one buffer before its `when`.
function lead(m, min) {
  return Math.max(min, m.ctx.baseLatency);
}

/** From Start to Stop the screen stays on, an import waits and the system shows its media controls. */
function holdPlay(m) {
  const bytes = m.memory + livePlayers(m).reduce((sum, t) => sum + t.channels * m.rate * TRACK_BYTES_PER_FRAME, 0);
  m.playHolds ??= [holdAwake('mixer'), holdPlaying('mixer', bytes)];
  m.media.setState('playing');
}

function releasePlay(m) {
  for (const release of m.playHolds ?? []) release();
  m.playHolds = null;
  m.media?.setState('paused');
}

/** Says why the mix does not play, in place of the last such message. */
function sayStopped(m, message) {
  m.stopNotice?.remove();
  m.stopNotice = message && notice('warning', message, 'circle-pause');
}

/** The system stopped the context: for a call, another app, or its own Pause button. */
function stopOutside(m) {
  if (m.state !== 'playing' && m.state !== 'priming') return;
  stop(m);
  stopMeters();
  dropMeters(m);
  sayStopped(m, 'The device paused the sound, so the mix stopped here. Press Start to go on.');
}

// Primes every player at the current position, then starts them all on one context time.
async function play(m) {
  usePlayback();
  const resumed = ensureRunning(m.ctx, { timeoutMs: PRIME_TIMEOUT_MS });
  holdPlay(m);
  sayStopped(m, null);
  clearTimeout(m.suspendTimer);
  if (m.position >= playableEnd(m)) m.position = 0;
  const generation = ++m.generation;
  const frame = m.position;
  m.state = 'priming';
  updateTransport();
  const players = livePlayers(m);
  const primed = waitPrimed(m, players);
  for (const t of players) t.player.port.postMessage({ type: 'prime', generation, frame });
  const [state] = await Promise.all([resumed, primed]);
  if (m.id !== loadId || m.generation !== generation) return;
  m.primeWait = null;
  if (state !== 'running') {
    stop(m);
    sayStopped(m, 'The sound did not start. A call or another app may be using it. Press Start to try again.');
    return;
  }
  const when = m.ctx.currentTime + lead(m, START_LEAD);
  for (const t of livePlayers(m)) t.player.port.postMessage({ type: 'play', generation, when });
  m.transport = { generation, frame, when };
  m.state = 'playing';
  scheduleAutoStop(m);
  startMeters();
  updateTransport();
}

function stop(m) {
  halt(m);
  releasePlay(m);
}

/** Stops the tracks and keeps the place. */
function halt(m) {
  if (m.state === 'playing') {
    // A context that the system stopped would play the lead when it runs again.
    const at = m.ctx.currentTime + (m.ctx.state === 'running' ? lead(m, STOP_LEAD) : 0);
    for (const t of livePlayers(m)) t.player.port.postMessage({ type: 'stop', when: at });
    m.position = Math.round(positionFrames(m, at));
    m.transport = null;
  } else if (m.state === 'priming') {
    // Bumping the generation cancels the play that is waiting on this prime.
    m.generation++;
    m.primeWait = null;
    for (const t of livePlayers(m)) t.player.port.postMessage({ type: 'stop', when: m.ctx.currentTime });
  } else {
    return;
  }
  m.state = 'stopped';
  clearTimeout(m.autoStopTimer);
  scheduleSuspend(m);
  updateClock(m, true);
  updateTransport();
  deskChanged(m);
}

// rAF pauses in hidden tabs, so the end of the song, or of what is split so far, is caught by a timer.
function scheduleAutoStop(m) {
  clearTimeout(m.autoStopTimer);
  if (m.state !== 'playing') return;
  const end = playableEnd(m);
  const seconds = (end - positionFrames(m, m.ctx.currentTime)) / m.rate + Math.max(0, m.transport.when - m.ctx.currentTime);
  m.autoStopTimer = setTimeout(() => {
    if (m.id !== loadId || m.state !== 'playing') return;
    // An overloaded audio thread lets the context clock fall behind the wall clock, so check before stopping.
    if (end - positionFrames(m, m.ctx.currentTime) > 0.01 * m.rate) {
      scheduleAutoStop(m);
      return;
    }
    stop(m);
    m.position = end;
    if (end < m.duration && !m.split.stopped && !m.split.caughtUp) {
      m.split.caughtUp = true;
      m.split.caughtUpNotice = notice('brand', 'Playback caught up with the split, so it stopped. Press Start again once more of the song is ready.', 'circle-info');
    }
    updateClock(m, true);
    // Start's state depends on the position while a song splits.
    updateTransport();
  }, Math.max(0, seconds * 1000));
}

// An idle context still renders every strip, so it is suspended once the reverb and echo tails have died away.
function scheduleSuspend(m) {
  clearTimeout(m.suspendTimer);
  // Echoes fall 60 dB after ln(1e-3) / ln(feedback) repeats.
  const echo = (m.master.time / 1000) * (1 + Math.log(1e-3) / Math.log(m.master.feedback / 100));
  m.suspendTimer = setTimeout(() => {
    if (m.id !== loadId || m.state !== 'stopped') return;
    suspendOwn(m.ctx);
    dropMeters(m);
    stopMeters();
  }, (Math.max(m.master.decay, echo) + 2) * 1000);
}

function seekTo(m, seconds) {
  let frame = Math.max(0, Math.min(Math.round(seconds * m.rate), m.duration));
  if (!m.done && frame > m.frontier) {
    frame = m.frontier;
    seek.value = Math.floor((frame / m.rate) * 10) / 10;
  }
  const moving = m.state === 'playing' || m.state === 'priming';
  if (moving) halt(m);
  m.position = frame;
  deskChanged(m);
  // A seek near a split's frontier stays stopped until more of the song is ready.
  if (moving && frame < playableEnd(m) && canStart(m)) {
    play(m);
    return;
  }
  if (moving) releasePlay(m);
  updateClock(m, true);
  // Start's state depends on the position while a song splits.
  updateTransport();
}

startButton.addEventListener('click', () => {
  const m = mix;
  if (m?.state === 'stopped' && canStart(m)) play(m);
});

/** The system's Play button. On another tab the mix stays silent, since nothing there shows or stops it. */
function playRemote(m) {
  if (m.state !== 'stopped') return;
  if (activeTab() === 'mixer' && canStart(m)) play(m);
  else scheduleSuspend(m);
}

stopButton.addEventListener('click', () => {
  if (mix) stop(mix);
});

// Arrow keys step from the thumb, which moves only once a second while playing, so it catches up first.
seek.addEventListener('keydown', () => {
  const m = mix;
  if (m?.state === 'playing' && !m.seekTimer) seek.value = Math.min(seek.max, Math.round(heardSeconds(m) * 10) / 10);
}, true);

// Arrow keys fire change on every press, so seeks are debounced.
seek.addEventListener('change', () => {
  const m = mix;
  if (!m?.ctx) return;
  const seconds = seek.value;
  clearTimeout(m.seekTimer);
  m.seekTimer = setTimeout(() => {
    m.seekTimer = 0;
    if (m.id === loadId) seekTo(m, seconds);
  }, SEEK_DEBOUNCE_MS);
});

// --- Meters ---

let meterBuffer = new Float32Array(0);
let meterFrame = 0;
let meterTime = 0;

// Strips scrolled out of view are not metered.
const onScreen = new WeakSet();
const stripObserver = new IntersectionObserver((entries) => {
  for (const entry of entries) {
    if (entry.isIntersecting) onScreen.add(entry.target);
    else onScreen.delete(entry.target);
  }
});

function startMeters() {
  if (meterFrame) return;
  meterTime = performance.now();
  meterFrame = requestAnimationFrame(tickMeters);
}

function stopMeters() {
  cancelAnimationFrame(meterFrame);
  meterFrame = 0;
}

/**
 * Shows the peak dBFS across the level's channels, falling at a fixed rate so short peaks stay readable.
 * @param {{analysers: AnalyserNode[], el: HTMLMeterElement, shown: number}} level
 * @param {number} dt Seconds since the last update.
 * @returns {boolean} Whether the meter is above the floor.
 */
function updateMeter(level, dt) {
  let peak = 0;
  for (const analyser of level.analysers) {
    if (meterBuffer.length !== analyser.fftSize) meterBuffer = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(meterBuffer);
    for (let i = 0; i < meterBuffer.length; i++) {
      const v = Math.abs(meterBuffer[i]);
      if (v > peak) peak = v;
    }
  }
  const db = peak > 0 ? 20 * Math.log10(peak) : -Infinity;
  const shown = Math.max(FLOOR_DB, db, level.shown - METER_FALL_DB_PER_S * dt);
  // Every meter write costs a style and layout pass, so small moves are skipped.
  if (shown === FLOOR_DB ? level.shown !== FLOOR_DB : Math.abs(shown - level.shown) >= METER_STEP_DB) {
    level.shown = shown;
    level.el.value = shown;
  }
  return level.shown > FLOOR_DB;
}

function dropMeter(level) {
  if (level.shown === FLOOR_DB) return;
  level.shown = FLOOR_DB;
  level.el.value = FLOOR_DB;
}

function tickMeters(time) {
  const m = mix;
  if (time - meterTime < METER_INTERVAL_MS) {
    meterFrame = requestAnimationFrame(tickMeters);
    return;
  }
  meterFrame = 0;
  const dt = Math.min(0.25, (time - meterTime) / 1000);
  meterTime = time;
  let active = false;
  for (const t of m.strips) {
    if (!t.player) continue;
    if (onScreen.has(t.card)) active = updateMeter(t.level, dt) || active;
    else dropMeter(t.level);
  }
  for (const level of m.masterMeters) active = updateMeter(level, dt) || active;
  updateClock(m);
  if (active || m.state === 'playing' || m.state === 'priming') meterFrame = requestAnimationFrame(tickMeters);
}

function dropMeters(m) {
  for (const t of m.strips) dropMeter(t.level);
  for (const level of m.masterMeters ?? []) dropMeter(level);
}

// --- Tabs ---

let shown = false;

// Stopping here also keeps the meter loop off while the Mixer panel is hidden.
onRoute((route, previous) => {
  if (route.tab === 'mixer' && !shown) {
    shown = true;
    offerLastMix();
  }
  if (previous?.tab !== 'mixer' || route.tab === 'mixer') return;
  stopMeters();
  if (!mix) return;
  stop(mix);
  dropMeters(mix);
});
