// Signal Chain tab: one audio file played through a reorderable chain of effect cards, built on Web Audio. The chain
// and the output volume are kept for the next visit, the file is not.

import {
  EFFECTS, chainTail, delayFeedback, makeImpulseResponse, makeDistortionCurve, packChain, signedDb, unpackChain,
} from './effects.js';
import { activeTab, onRoute } from './tabs.js';
import { audioAccept, splitAccepted } from './shared/accept.js';
import { ensureRunning, releaseMedia, suspendOwn, usePlayback } from './shared/audio-session.js';
import { getDevice, isCoarse, onCoarseChange } from './shared/device.js';
import { holdAwake } from './shared/wake-lock.js';

const CHAIN_KEY = 'equalization.chain';

const EQ_FREQUENCIES = [32, 64, 125, 250, 500, 1000, 2000, 8000, 16000];
const EQ_BAND_KEYS = ['sub', 'low', 'lowMid', 'mid', 'highMid', 'presence', 'high', 'brilliance', 'air'];

let chain = [];
let outputVolume = 100;
let player;

// Web Audio API state
let audioCtx = null;
let sourceNode = null;
let outputGainNode = null;
let activeNodes = [];

function save() {
  try {
    localStorage.setItem(CHAIN_KEY, packChain(chain, outputVolume));
  } catch {
    // Expected where site storage is blocked.
  }
}

// --- Audio graph ---

function initAudio() {
  if (audioCtx) return;
  usePlayback();
  audioCtx = new AudioContext();
  sourceNode = audioCtx.createGain();
  audioCtx.createMediaElementSource(player).connect(sourceNode);
  outputGainNode = audioCtx.createGain();
  outputGainNode.gain.value = outputVolume / 100;
  outputGainNode.connect(audioCtx.destination);
  buildAudioGraph();
  audioCtx.addEventListener('statechange', wake);
  sleepLater();
}

function buildAudioGraph() {
  if (!audioCtx) return;

  sourceNode.disconnect();
  for (const group of activeNodes) disconnectNodeGroup(group);

  activeNodes = chain.map(effect => createAudioNodes(effect));

  let prev = sourceNode;
  for (const group of activeNodes) {
    prev.connect(group.input);
    prev = group.output;
  }
  prev.connect(outputGainNode);
}

function createAudioNodes(effect) {
  if (effect.type === 'equalization') return createEqNodes(effect);
  if (effect.type === 'compressor') return createCompressorNodes(effect);
  if (effect.type === 'delay') return createDelayNodes(effect);
  if (effect.type === 'reverb') return createReverbNodes(effect);
  if (effect.type === 'distortion') return createDistortionNodes(effect);
  if (effect.type === 'gate') return createGateNodes(effect);
  if (effect.type === 'panner') return createPannerNodes(effect);
}

function createEqNodes(effect) {
  const filters = EQ_BAND_KEYS.map((key, i) => {
    const f = audioCtx.createBiquadFilter();
    f.type = 'peaking';
    f.frequency.value = EQ_FREQUENCIES[i];
    f.Q.value = 1.4;
    f.gain.value = effect.params[key];
    return f;
  });
  for (let i = 0; i < filters.length - 1; i++) {
    filters[i].connect(filters[i + 1]);
  }
  const filterMap = {};
  EQ_BAND_KEYS.forEach((key, i) => { filterMap[key] = filters[i]; });
  effect._audioNodes = { type: 'equalization', filterMap };
  return { input: filters[0], output: filters[filters.length - 1] };
}

function createCompressorNodes(effect) {
  const comp = audioCtx.createDynamicsCompressor();
  comp.threshold.value = effect.params.threshold;
  comp.ratio.value = effect.params.ratio;
  comp.attack.value = effect.params.attack / 1000;
  comp.release.value = effect.params.release / 1000;
  effect._audioNodes = { type: 'compressor', comp };
  return { input: comp, output: comp };
}

function createDelayNodes(effect) {
  const input = audioCtx.createGain();
  const output = audioCtx.createGain();
  const delay = audioCtx.createDelay(5.0);
  const feedback = audioCtx.createGain();
  const dry = audioCtx.createGain();
  const wet = audioCtx.createGain();

  delay.delayTime.value = effect.params.time / 1000;
  feedback.gain.value = delayFeedback(effect.params.feedback);
  setMix({ dry, wet }, effect.params.mix);

  input.connect(dry);
  dry.connect(output);
  input.connect(delay);
  delay.connect(wet);
  wet.connect(output);
  delay.connect(feedback);
  feedback.connect(delay);

  effect._audioNodes = { type: 'delay', delay, feedback, dry, wet };
  return { input, output };
}

function createReverbNodes(effect) {
  const input = audioCtx.createGain();
  const output = audioCtx.createGain();
  const convolver = audioCtx.createConvolver();
  convolver.buffer = makeImpulseResponse(audioCtx, effect.params.decay);
  const dry = audioCtx.createGain();
  const wet = audioCtx.createGain();

  setMix({ dry, wet }, effect.params.mix);

  input.connect(dry);
  dry.connect(output);
  input.connect(convolver);
  convolver.connect(wet);
  wet.connect(output);

  effect._audioNodes = { type: 'reverb', convolver, dry, wet };
  return { input, output };
}

function createDistortionNodes(effect) {
  const input = audioCtx.createGain();
  const output = audioCtx.createGain();
  const shaper = audioCtx.createWaveShaper();
  shaper.curve = makeDistortionCurve(effect.params.drive);
  shaper.oversample = '4x';
  const dry = audioCtx.createGain();
  const wet = audioCtx.createGain();

  setMix({ dry, wet }, effect.params.mix);

  input.connect(dry);
  dry.connect(output);
  input.connect(shaper);
  shaper.connect(wet);
  wet.connect(output);

  effect._audioNodes = { type: 'distortion', shaper, dry, wet };
  return { input, output };
}

function createGateNodes(effect) {
  const input = audioCtx.createGain();
  const output = audioCtx.createGain();
  const analyser = audioCtx.createAnalyser();
  const gateGain = audioCtx.createGain();

  analyser.fftSize = 2048;
  const dataArray = new Float32Array(analyser.fftSize);

  input.connect(analyser);
  analyser.connect(gateGain);
  gateGain.connect(output);

  let isOpen = true;
  const intervalId = setInterval(() => {
    analyser.getFloatTimeDomainData(dataArray);
    let sum = 0;
    for (let i = 0; i < dataArray.length; i++) sum += dataArray[i] * dataArray[i];
    const rms = Math.sqrt(sum / dataArray.length);
    const dB = rms > 0 ? 20 * Math.log10(rms) : -Infinity;

    const now = audioCtx.currentTime;
    if (dB >= effect.params.threshold && !isOpen) {
      isOpen = true;
      gateGain.gain.cancelScheduledValues(now);
      gateGain.gain.setTargetAtTime(1, now, effect.params.attack / 1000 / 3);
    } else if (dB < effect.params.threshold && isOpen) {
      isOpen = false;
      gateGain.gain.cancelScheduledValues(now);
      gateGain.gain.setTargetAtTime(0, now, effect.params.release / 1000 / 3);
    }
  }, 20);

  effect._audioNodes = { type: 'gate', analyser, gateGain };

  const group = { input, output };
  group.cleanup = () => clearInterval(intervalId);
  return group;
}

function createPannerNodes(effect) {
  const panner = audioCtx.createStereoPanner();
  panner.pan.value = effect.params.pan / 100;
  effect._audioNodes = { type: 'panner', panner };
  return { input: panner, output: panner };
}

/** Sets the dry and wet gains from a mix of 0 to 100. */
function setMix({ dry, wet }, mix) {
  dry.gain.value = 1 - mix / 100;
  wet.gain.value = mix / 100;
}

function disconnectNodeGroup(group) {
  group.cleanup?.();
  group.input.disconnect();
  if (group.output !== group.input) group.output.disconnect();
}

// --- Playing ---

let sleepTimer;
let releaseScreen = null;

/** Keeps the audio context running while the player plays. A call may refuse it, and then the player must not run on in silence. */
async function wake() {
  if (player.paused || !audioCtx) return;
  clearTimeout(sleepTimer);
  usePlayback();
  const state = await ensureRunning(audioCtx);
  if (player.paused) return;
  if (state !== 'running') {
    player.pause();
    say('The device is still using the audio. End the call or the other sound, then press Play.');
  } else if (seekLags === null) {
    seekLags = false;
    seekLags = await trySeek().catch(() => null);
  }
}

/** Suspends the context once the echoes have faded, so that other apps get their sound back. */
function sleepLater() {
  clearTimeout(sleepTimer);
  sleepTimer = setTimeout(() => suspendOwn(audioCtx), (chainTail(chain) + 2) * 1000);
}

function onPlay() {
  // The system's Play button starts the file also while another tool shows, where nothing could stop it.
  if (activeTab() !== 'signal-chain') {
    player.pause();
    return;
  }
  releaseMedia();
  say(null);
  if (getDevice().handheld) releaseScreen ??= holdAwake('signal-chain');
  wake();
  if (stale) jump();
}

function onStop() {
  if (jumpTo !== null) return;
  releaseScreen?.();
  releaseScreen = null;
  if (audioCtx) sleepLater();
}

// --- Seeking while playing ---

// After a seek WebKit plays on at the old place for up to two seconds and then often stays more than a second late (bug
// 328316). A pause around the seek does not help, only a fresh load does. Where the fault is, the player loads its file
// again for a seek and stays silent until the sound is at the new place.

/** Whether this browser has the fault; null until it has been tried. */
let seekLags = null;
/** Whether there was a seek during a pause, which the next Play has to make good. */
let stale = false;
/** Where the file goes on once it has loaded again, or null. */
let jumpTo = null;
let jumpTimer;

/** Seeks from a tone into silence on a player that nobody hears. Resolves to whether the tone goes on, or null. */
async function trySeek() {
  const seconds = 4;
  const rate = 44100; // WebKit gives Web Audio no sound of a file with 8 kHz
  const bytes = seconds * rate;
  // The 44 bytes before the samples of a WAV file: mono, 8 bit.
  const header = new Uint32Array([0x46464952, 36 + bytes, 0x45564157, 0x20746d66, 16, 0x10001, rate, rate, 0x80001, 0x61746164, bytes]);
  const samples = Uint8Array.from({ length: bytes }, (_, i) => 128 + (i < bytes / 2 ? 64 * Math.sin(i / 16) : 0));
  const url = URL.createObjectURL(new Blob([header, samples], { type: 'audio/wav' }));
  const probe = new Audio(url);
  const analyser = audioCtx.createAnalyser();
  const silence = audioCtx.createGain();
  silence.gain.value = 0;
  audioCtx.createMediaElementSource(probe).connect(analyser).connect(silence).connect(audioCtx.destination);
  const data = new Float32Array(analyser.fftSize);
  const sounds = () => {
    analyser.getFloatTimeDomainData(data);
    return data.some((v) => Math.abs(v) > 0.05);
  };
  const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
  try {
    await probe.play();
    for (let i = 0; !sounds(); i++) {
      if (i === 20) return null;
      await pause(50);
    }
    await pause(500); // the longer it has played, the longer it lags
    const seeked = new Promise((resolve) => { probe.addEventListener('seeked', resolve, { once: true }); });
    probe.currentTime = seconds - 1;
    await Promise.race([seeked, pause(1000)]);
    await pause(250);
    return sounds();
  } finally {
    probe.pause();
    silence.disconnect();
    URL.revokeObjectURL(url);
  }
}

/** WebKit ignores `muted` once Web Audio plays the element. */
function openSource() {
  sourceNode.gain.value = player.muted ? 0 : 1;
}

/** Loads the file again and goes on where the player stands. */
function jump() {
  clearTimeout(jumpTimer);
  stale = false;
  jumpTo = player.currentTime;
  sourceNode.gain.value = 0;
  const { playbackRate } = player;
  player.load(); // this sets the speed back
  player.playbackRate = playbackRate;
}

function onSeeking() {
  if (!seekLags || jumpTo !== null) return;
  if (player.paused) stale = true;
  else jump();
}

function onSeeked() {
  if (jumpTo === null) return;
  jumpTo = null;
  if (player.ended || activeTab() !== 'signal-chain') onStop();
  else player.play().catch(onStop);
  jumpTimer = setTimeout(openSource, 300);
}

// --- Chain mutations ---

function addEffect(type) {
  chain.push({ id: crypto.randomUUID(), type, params: { ...EFFECTS[type].defaults } });
  render();
  // The new card reaches its full height once its components have rendered.
  requestAnimationFrame(() => {
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    effectsContainer.lastElementChild?.scrollIntoView({ block: 'nearest', behavior: reduced ? 'auto' : 'smooth' });
  });
}

function removeEffect(id) {
  chain = chain.filter(e => e.id !== id);
  render();
}

function moveEffect(id, dir) {
  const idx = chain.findIndex(e => e.id === id);
  const newIdx = idx + dir;
  if (newIdx < 0 || newIdx >= chain.length) return;
  [chain[idx], chain[newIdx]] = [chain[newIdx], chain[idx]];
  render();
}

// --- UI builders ---

function createConnector() {
  const div = document.createElement('div');
  div.className = 'wa-stack wa-gap-0 wa-align-items-center';
  div.innerHTML = '<wa-divider orientation="vertical"></wa-divider><wa-icon name="arrow-down" class="wa-caption-s"></wa-icon>';
  return div;
}

function createSourceCard() {
  const card = document.createElement('wa-card');
  card.innerHTML = `
    <h2 slot="header" class="wa-heading-m wa-cluster wa-gap-xs"><wa-icon name="music"></wa-icon>Source</h2>
    <div class="wa-stack">
      <wa-file-input class="source-file-input" size="s" accept="${audioAccept()}">
        <wa-icon slot="dropzone" name="upload" class="wa-font-size-2xl"></wa-icon>
        <span slot="dropzone" class="wa-font-weight-semibold">${isCoarse() ? 'Choose an audio file' : 'Drop an audio file here or click to browse'}</span>
      </wa-file-input>
      <audio class="source-player" aria-label="Source audio" controls hidden></audio>
    </div>
  `;
  player = card.querySelector('.source-player');
  const fileInput = card.querySelector('.source-file-input');
  if (chain.length) fileInput.setAttribute('hint', 'Your effects are still here. Choose the song again.');

  fileInput.addEventListener('change', () => {
    say(null);
    fileInput.removeAttribute('hint');
    if (player.src.startsWith('blob:')) URL.revokeObjectURL(player.src);
    const file = fileInput.files[0];
    stale = false;
    jumpTo = null;
    player.hidden = !file;
    if (!file) {
      player.pause();
      player.removeAttribute('src');
      return;
    }
    initAudio();
    openSource();
    player.src = URL.createObjectURL(file);
    player.volume = 1;
  });

  // The component drops a file that `accept` does not name without a word. The input inside it still reports that file,
  // and so does a drop.
  const check = (files) => {
    if (splitAccepted(files, fileInput.accept).dropped.length) say('This is not an audio file.');
  };
  fileInput.addEventListener('input', (e) => {
    const [inner] = e.composedPath();
    if (inner !== fileInput) check(inner.files);
  });
  fileInput.addEventListener('drop', (e) => check(e.dataTransfer?.files ?? []), true);

  player.addEventListener('error', () => {
    if (!player.hasAttribute('src')) return;
    jumpTo = null;
    player.hidden = true;
    say('This browser cannot play this file’s format.');
  });

  player.addEventListener('play', onPlay);
  // A new file stops the last one without a `pause`.
  for (const type of ['pause', 'ended', 'emptied', 'error']) player.addEventListener(type, onStop);
  player.addEventListener('loadedmetadata', () => {
    // A place that was chosen during the load is newer.
    if (jumpTo !== null) player.currentTime = player.currentTime || jumpTo;
  });
  player.addEventListener('seeking', onSeeking);
  player.addEventListener('seeked', onSeeked);

  player.addEventListener('volumechange', () => {
    if (!audioCtx) return;
    player.volume = 1;
    openSource();
  });

  return card;
}

/** Shows one message under the file picker, or none. */
function say(message) {
  sourceCard.querySelector('wa-callout')?.remove();
  if (!message) return;
  sourceCard.querySelector('.source-file-input').insertAdjacentHTML('afterend', `
    <wa-callout variant="danger" size="s" role="alert">
      <wa-icon slot="icon" name="triangle-exclamation"></wa-icon>
      ${message}
    </wa-callout>`);
}

function createOutputCard() {
  const card = document.createElement('wa-card');

  card.innerHTML = '<h2 slot="header" class="wa-heading-m wa-cluster wa-gap-xs"><wa-icon name="volume-high"></wa-icon>Output</h2>';

  const slider = makeSlider({
    label: 'Volume',
    min: 0, max: 100, value: outputVolume, step: 1,
    formatter: v => `${v}%`,
    onInput: v => {
      outputVolume = v;
      if (outputGainNode) outputGainNode.gain.value = v / 100;
    },
  });

  card.appendChild(slider);
  return card;
}

function makeSlider(opts) {
  const slider = document.createElement('wa-slider');
  const vertical = opts.orientation === 'vertical';
  slider.setAttribute('label', opts.label);
  slider.setAttribute('min', opts.min);
  slider.setAttribute('max', opts.max);
  slider.setAttribute('value', opts.value);
  slider.setAttribute('step', opts.step);
  slider.setAttribute('size', 's');
  slider.setAttribute('with-tooltip', '');
  if (opts.hint) slider.setAttribute('hint', opts.hint);
  if (opts.orientation) slider.setAttribute('orientation', opts.orientation);
  if (opts.indicatorOffset != null) slider.setAttribute('indicator-offset', opts.indicatorOffset);
  slider.valueFormatter = opts.formatter;

  // The label names the slider, and its value is announced by itself.
  const value = document.createElement('span');
  value.setAttribute('aria-hidden', 'true');
  value.className = 'wa-font-weight-normal';
  value.textContent = opts.formatter(opts.value);
  const label = document.createElement('span');
  label.slot = 'label';
  label.className = vertical ? 'wa-stack wa-gap-0 wa-align-items-center' : 'wa-split wa-gap-xs';
  label.append(opts.label, value);
  slider.append(label);

  slider.addEventListener('input', () => {
    value.textContent = opts.formatter(slider.value);
    opts.onInput(slider.value);
  });
  return slider;
}

const caption = (text) => {
  const p = document.createElement('p');
  p.className = 'wa-caption-s';
  p.textContent = text;
  return p;
};

/** With a finger there is no hover: a line below the bands tells what the last touched one does. */
function createEqControls(effect, coarse) {
  const bands = [
    { key: 'sub', label: '32 Hz', tooltip: 'Sub-bass — the deep rumble you feel more than hear.' },
    { key: 'low', label: '64 Hz', tooltip: 'Bass — the thump of kick drums and bass guitars.' },
    { key: 'lowMid', label: '125 Hz', tooltip: 'Low mids — adds warmth and body to sounds.' },
    { key: 'mid', label: '250 Hz', tooltip: 'Mids — where most vocals and instruments live.' },
    { key: 'highMid', label: '500 Hz', tooltip: 'Upper mids — controls clarity and punch.' },
    { key: 'presence', label: '1 kHz', tooltip: 'Presence — makes sounds feel closer and more detailed.' },
    { key: 'high', label: '2 kHz', tooltip: 'Highs — adds brightness and edge to sounds.' },
    { key: 'brilliance', label: '8 kHz', tooltip: 'Brilliance — the sparkle and shimmer of cymbals and strings.' },
    { key: 'air', label: '16 kHz', tooltip: 'Air — the very top, adds openness and space.' },
  ];
  const scroller = document.createElement('wa-scroller');
  const container = document.createElement('div');
  container.className = 'eq-sliders wa-split wa-flex-nowrap wa-gap-xs';
  const help = caption('Tap a band to read what it does.');
  help.classList.add('eq-help');
  for (const band of bands) {
    const [min, max] = EFFECTS.equalization.ranges[band.key];
    const slider = makeSlider({
      label: band.label, hint: band.tooltip,
      min, max, value: effect.params[band.key], step: 1,
      orientation: 'vertical',
      indicatorOffset: 0,
      formatter: signedDb,
      onInput: v => {
        effect.params[band.key] = v;
        if (effect._audioNodes?.filterMap?.[band.key]) {
          effect._audioNodes.filterMap[band.key].gain.value = v;
        }
      },
    });
    slider.id = `eq-band-${effect.id}-${band.key}`;
    slider.classList.add('wa-visually-hidden-hint');
    container.appendChild(slider);
    if (coarse) {
      const explain = () => { help.textContent = `${band.label}: ${band.tooltip}`; };
      slider.addEventListener('click', explain);
      slider.addEventListener('slider-drag-start', explain);
    } else {
      const tip = document.createElement('wa-tooltip');
      tip.setAttribute('for', slider.id);
      tip.textContent = band.tooltip;
      container.appendChild(tip);
    }
  }
  scroller.appendChild(container);
  return coarse ? [scroller, help] : [scroller];
}

const milliseconds = v => `${v} ms`;
const percent = v => `${v}%`;

// The gate reads effect.params on every poll, so its rows need no `apply`. `coarse` replaces what a finger, which has a
// few hundred px for the whole range, cannot set. `slow`: a phone cannot apply it many times a second.
const CONTROLS = {
  compressor: [
    { key: 'threshold', label: 'Threshold', step: 1, formatter: signedDb, hint: 'How loud a sound has to be before it gets turned down.', apply: (nodes, v) => { nodes.comp.threshold.value = v; } },
    { key: 'ratio', label: 'Ratio', step: 0.5, formatter: v => `${v}:1`, hint: 'How much the loud parts get squished down.', apply: (nodes, v) => { nodes.comp.ratio.value = v; } },
    { key: 'attack', label: 'Attack', step: 1, formatter: milliseconds, hint: 'How quickly the compressor kicks in after a loud sound.', apply: (nodes, v) => { nodes.comp.attack.value = v / 1000; } },
    { key: 'release', label: 'Release', step: 10, formatter: milliseconds, hint: 'How quickly the compressor lets go after the sound gets quiet.', apply: (nodes, v) => { nodes.comp.release.value = v / 1000; } },
  ],
  delay: [
    { key: 'time', label: 'Time', step: 1, coarse: { min: 10, step: 10 }, formatter: milliseconds, hint: 'How long before each echo repeats.', apply: (nodes, v) => { nodes.delay.delayTime.value = v / 1000; } },
    { key: 'feedback', label: 'Feedback', step: 1, formatter: percent, hint: 'How many times the echo repeats — higher means more echoes.', apply: (nodes, v) => { nodes.feedback.gain.value = delayFeedback(v); } },
    { key: 'mix', label: 'Mix', step: 1, formatter: percent, hint: 'How much echo you hear compared to the original sound.', apply: setMix },
  ],
  reverb: [
    { key: 'decay', label: 'Decay', step: 0.1, slow: true, formatter: v => `${v} s`, hint: 'How long the reverb tail lasts — longer feels like a bigger room.', apply: (nodes, v) => { nodes.convolver.buffer = makeImpulseResponse(audioCtx, v); } },
    { key: 'mix', label: 'Mix', step: 1, formatter: percent, hint: 'How much reverb you hear compared to the original sound.', apply: setMix },
  ],
  distortion: [
    { key: 'drive', label: 'Drive', step: 1, formatter: percent, hint: 'How much the sound gets crunched and distorted.', apply: (nodes, v) => { nodes.shaper.curve = makeDistortionCurve(v); } },
    { key: 'mix', label: 'Mix', step: 1, formatter: percent, hint: 'How much distortion you hear compared to the original sound.', apply: setMix },
  ],
  gate: [
    { key: 'threshold', label: 'Threshold', step: 1, formatter: signedDb, hint: 'Sounds quieter than this get silenced.' },
    { key: 'attack', label: 'Attack', step: 1, formatter: milliseconds, hint: 'How quickly the gate opens when sound is detected.' },
    { key: 'release', label: 'Release', step: 5, formatter: milliseconds, hint: 'How quickly the gate closes after the sound stops.' },
  ],
  panner: [
    { key: 'pan', label: 'Pan', step: 1, formatter: v => (v === 0 ? 'Center' : `${Math.abs(v)}% ${v < 0 ? 'L' : 'R'}`), hint: 'Move the sound between the left and right speakers.', apply: (nodes, v) => { nodes.panner.pan.value = v / 100; } },
  ],
};

function createControls(effect, coarse) {
  return CONTROLS[effect.type].map(({ key, apply, slow, coarse: forFingers, ...opts }) => {
    const [min, max] = EFFECTS[effect.type].ranges[key];
    const late = coarse && slow;
    const use = () => {
      if (effect._audioNodes) apply?.(effect._audioNodes, effect.params[key]);
    };
    const slider = makeSlider({
      ...opts, min, max, ...(coarse && forFingers),
      value: effect.params[key],
      onInput: v => {
        effect.params[key] = v;
        if (!late) use();
      },
    });
    if (late) slider.addEventListener('change', use);
    return slider;
  });
}

/** The kit draws `plus` and `xmark` wholly in the faint duotone layer, so those icons take `swap-opacity`. */
function actionButton(action, icon, label, attrs = '', iconAttrs = '') {
  return `<wa-button size="xs" appearance="plain" data-action="${action}" ${attrs}><wa-icon name="${icon}" label="${label}" ${iconAttrs}></wa-icon></wa-button>`;
}

function createEffectCard(effect, index, total, coarse) {
  const meta = EFFECTS[effect.type];
  const card = document.createElement('wa-card');
  card.setAttribute('appearance', 'filled-outlined');

  const titleId = `effect-title-${effect.id}`;
  card.setAttribute('role', 'group');
  card.setAttribute('aria-labelledby', titleId);

  // The tooltip appends its id to the title's aria-labelledby, so the title names itself first to keep its own text.
  card.innerHTML = `
    <h2 slot="header" id="${titleId}" class="wa-heading-m wa-cluster wa-flex-nowrap wa-gap-xs" ${coarse ? '' : `tabindex="0" aria-labelledby="${titleId}"`}><wa-icon name="${meta.icon}"></wa-icon>${meta.label}</h2>
    <div slot="header-actions" class="wa-cluster wa-flex-nowrap wa-gap-0">
      ${effect.type === 'equalization' ? actionButton('reset', 'arrow-rotate-left', `Reset ${meta.label}`) : ''}
      ${actionButton('move-up', 'arrow-up', `Move ${meta.label} up`, index === 0 ? 'disabled' : '')}
      ${actionButton('move-down', 'arrow-down', `Move ${meta.label} down`, index === total - 1 ? 'disabled' : '')}
      ${actionButton('delete', 'xmark', `Remove ${meta.label}`, 'variant="danger"', 'swap-opacity')}
    </div>
    ${coarse ? '' : `<wa-tooltip for="${titleId}">${meta.description}</wa-tooltip>`}
  `;
  for (const button of card.querySelectorAll('wa-button')) button.dataset.id = effect.id;

  const body = document.createElement('div');
  body.className = 'wa-stack wa-gap-s';
  if (coarse) body.append(caption(meta.description));
  body.append(...(effect.type === 'equalization' ? createEqControls : createControls)(effect, coarse));
  card.append(body);
  return card;
}

// --- Render (effects only) ---

function render() {
  const coarse = isCoarse();
  effectsContainer.replaceChildren();

  for (let i = 0; i < chain.length; i++) {
    effectsContainer.appendChild(createConnector());
    effectsContainer.appendChild(createEffectCard(chain[i], i, chain.length, coarse));
  }

  buildAudioGraph();
  save();
}

// --- Init ---

const container = document.getElementById('chain');

try {
  const stored = unpackChain(localStorage.getItem(CHAIN_KEY));
  outputVolume = stored.outputVolume;
  chain = stored.chain.map((effect) => ({ id: crypto.randomUUID(), ...effect }));
} catch {
  // Expected where site storage is blocked.
}

const sourceCard = createSourceCard();
const effectsContainer = document.createElement('div');
effectsContainer.id = 'effects-container';
effectsContainer.className = 'wa-stack wa-gap-0';
// The Add button is in the markup, between these two groups.
container.prepend(sourceCard, effectsContainer, createConnector());

container.append(createConnector(), createOutputCard());

// A finger scrolls through a long page to the effect that it sets, so there the player stays at the top (styles.css).
if (isCoarse()) sourceCard.after(player);

if (chain.length) render();
onCoarseChange(render);

// --- Events ---

container.addEventListener('change', save);

document.getElementById('add-dropdown').addEventListener('wa-select', (e) => {
  addEffect(e.detail.item.value);
});

/** Puts focus back after render() replaced the button that had it. */
async function focusAction(action, index) {
  const card = effectsContainer.querySelectorAll('wa-card')[Math.min(index, chain.length - 1)];
  let button = card?.querySelector(`[data-action="${action}"]`) ?? document.querySelector('#add-dropdown wa-button');
  if (button.disabled) button = card.querySelector(`[data-action="${action === 'move-up' ? 'move-down' : 'move-up'}"]`);
  // A new wa-button has no inner <button> to focus until its first update lands.
  await button.updateComplete;
  // Focus scrolls to the inner <button>, which lacks the scroll margin wa-page sets to clear its sticky header.
  card?.scrollIntoView({ block: 'nearest' });
  button.scrollIntoView({ block: 'nearest' });
  button.focus({ preventScroll: true });
}

container.addEventListener('click', (e) => {
  const button = e.target.closest('wa-button[data-action]');
  if (!button) return;

  const { action, id } = button.dataset;
  const index = chain.findIndex(effect => effect.id === id);
  if (action === 'delete') removeEffect(id);
  else if (action === 'move-up') moveEffect(id, -1);
  else if (action === 'move-down') moveEffect(id, 1);
  else if (action === 'reset') {
    Object.assign(chain[index].params, EFFECTS[chain[index].type].defaults);
    render();
  }
  focusAction(action, action === 'delete' ? index : chain.findIndex(effect => effect.id === id));
});

// --- Tabs ---

onRoute((route) => {
  if (route.tab === 'signal-chain') return;
  player.pause();
});
