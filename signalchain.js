// Signal Chain tab: one audio file played through a reorderable chain of effect cards, built on Web Audio.

import { EFFECTS, makeImpulseResponse, makeDistortionCurve, signedDb } from './effects.js';
import { onRoute } from './tabs.js';

const EQ_FREQUENCIES = [32, 64, 125, 250, 500, 1000, 2000, 8000, 16000];
const EQ_BAND_KEYS = ['sub', 'low', 'lowMid', 'mid', 'highMid', 'presence', 'high', 'brilliance', 'air'];

let chain = [];
let outputVolume = 100;
let sourceCard;
let outputCard;

// Web Audio API state
let audioCtx = null;
let sourceNode = null;
let outputGainNode = null;
let activeNodes = [];

// --- Audio graph ---

function initAudio() {
  if (audioCtx) return;
  audioCtx = new AudioContext();
  const player = sourceCard.querySelector('.source-player');
  sourceNode = audioCtx.createMediaElementSource(player);
  outputGainNode = audioCtx.createGain();
  outputGainNode.gain.value = outputVolume / 100;
  outputGainNode.connect(audioCtx.destination);
  buildAudioGraph();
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
  feedback.gain.value = Math.min(effect.params.feedback / 100, 0.95);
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
      <wa-file-input class="source-file-input" size="s" accept="audio/*">
        <wa-icon slot="dropzone" name="upload" class="wa-font-size-2xl"></wa-icon>
        <span slot="dropzone" class="wa-font-weight-semibold">Drop an audio file here or click to browse</span>
      </wa-file-input>
      <audio class="source-player" aria-label="Source audio" controls hidden></audio>
    </div>
  `;
  const fileInput = card.querySelector('.source-file-input');
  const player = card.querySelector('.source-player');

  fileInput.addEventListener('change', () => {
    card.querySelector('wa-callout')?.remove();
    if (player.src.startsWith('blob:')) URL.revokeObjectURL(player.src);
    const file = fileInput.files[0];
    player.hidden = !file;
    if (!file) {
      player.pause();
      player.removeAttribute('src');
      return;
    }
    initAudio();
    player.src = URL.createObjectURL(file);
    player.volume = 1;
  });

  player.addEventListener('error', () => {
    if (!player.hasAttribute('src')) return;
    player.hidden = true;
    player.insertAdjacentHTML('afterend', `
      <wa-callout variant="danger" size="s" role="alert">
        <wa-icon slot="icon" name="triangle-exclamation"></wa-icon>
        This browser cannot play this file’s format.
      </wa-callout>`);
  });

  player.addEventListener('play', () => {
    if (audioCtx?.state === 'suspended') audioCtx.resume();
  });

  player.addEventListener('volumechange', () => {
    if (audioCtx) player.volume = 1;
  });

  return card;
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
      if (outputGainNode) {
        outputGainNode.gain.value = v / 100;
      } else {
        const player = sourceCard.querySelector('.source-player');
        if (player) player.volume = v / 100;
      }
    },
  });

  card.appendChild(slider);
  return card;
}

function makeSlider(opts) {
  const slider = document.createElement('wa-slider');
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
  if (opts.formatter) slider.valueFormatter = opts.formatter;
  slider.addEventListener('input', () => { opts.onInput(slider.value); });
  return slider;
}

function createEqControls(effect) {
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
  for (const band of bands) {
    const slider = makeSlider({
      label: band.label, hint: band.tooltip,
      min: -12, max: 12, value: effect.params[band.key], step: 1,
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
    const tip = document.createElement('wa-tooltip');
    tip.setAttribute('for', slider.id);
    tip.textContent = band.tooltip;
    container.appendChild(slider);
    container.appendChild(tip);
  }
  scroller.appendChild(container);
  return scroller;
}

const milliseconds = v => `${v} ms`;
const percent = v => `${v}%`;

// The gate reads effect.params on every poll, so its rows need no `apply`.
const CONTROLS = {
  compressor: [
    { key: 'threshold', label: 'Threshold', min: -60, max: 0, step: 1, formatter: signedDb, hint: 'How loud a sound has to be before it gets turned down.', apply: (nodes, v) => { nodes.comp.threshold.value = v; } },
    { key: 'ratio', label: 'Ratio', min: 1, max: 20, step: 0.5, formatter: v => `${v}:1`, hint: 'How much the loud parts get squished down.', apply: (nodes, v) => { nodes.comp.ratio.value = v; } },
    { key: 'attack', label: 'Attack', min: 0, max: 200, step: 1, formatter: milliseconds, hint: 'How quickly the compressor kicks in after a loud sound.', apply: (nodes, v) => { nodes.comp.attack.value = v / 1000; } },
    { key: 'release', label: 'Release', min: 10, max: 1000, step: 10, formatter: milliseconds, hint: 'How quickly the compressor lets go after the sound gets quiet.', apply: (nodes, v) => { nodes.comp.release.value = v / 1000; } },
  ],
  delay: [
    { key: 'time', label: 'Time', min: 1, max: 2000, step: 1, formatter: milliseconds, hint: 'How long before each echo repeats.', apply: (nodes, v) => { nodes.delay.delayTime.value = v / 1000; } },
    { key: 'feedback', label: 'Feedback', min: 0, max: 100, step: 1, formatter: percent, hint: 'How many times the echo repeats — higher means more echoes.', apply: (nodes, v) => { nodes.feedback.gain.value = Math.min(v / 100, 0.95); } },
    { key: 'mix', label: 'Mix', min: 0, max: 100, step: 1, formatter: percent, hint: 'How much echo you hear compared to the original sound.', apply: setMix },
  ],
  reverb: [
    { key: 'decay', label: 'Decay', min: 0.1, max: 5, step: 0.1, formatter: v => `${v} s`, hint: 'How long the reverb tail lasts — longer feels like a bigger room.', apply: (nodes, v) => { nodes.convolver.buffer = makeImpulseResponse(audioCtx, v); } },
    { key: 'mix', label: 'Mix', min: 0, max: 100, step: 1, formatter: percent, hint: 'How much reverb you hear compared to the original sound.', apply: setMix },
  ],
  distortion: [
    { key: 'drive', label: 'Drive', min: 0, max: 100, step: 1, formatter: percent, hint: 'How much the sound gets crunched and distorted.', apply: (nodes, v) => { nodes.shaper.curve = makeDistortionCurve(v); } },
    { key: 'mix', label: 'Mix', min: 0, max: 100, step: 1, formatter: percent, hint: 'How much distortion you hear compared to the original sound.', apply: setMix },
  ],
  gate: [
    { key: 'threshold', label: 'Threshold', min: -80, max: 0, step: 1, formatter: signedDb, hint: 'Sounds quieter than this get silenced.' },
    { key: 'attack', label: 'Attack', min: 0, max: 100, step: 1, formatter: milliseconds, hint: 'How quickly the gate opens when sound is detected.' },
    { key: 'release', label: 'Release', min: 5, max: 500, step: 5, formatter: milliseconds, hint: 'How quickly the gate closes after the sound stops.' },
  ],
  panner: [
    { key: 'pan', label: 'Pan', min: -100, max: 100, step: 1, formatter: v => (v === 0 ? 'Center' : `${Math.abs(v)}% ${v < 0 ? 'L' : 'R'}`), hint: 'Move the sound between the left and right speakers.', apply: (nodes, v) => { nodes.panner.pan.value = v / 100; } },
  ],
};

function createControls(effect) {
  const container = document.createElement('div');
  container.className = 'wa-stack wa-gap-s';
  for (const { key, apply, ...opts } of CONTROLS[effect.type]) {
    container.appendChild(makeSlider({
      ...opts,
      value: effect.params[key],
      onInput: v => {
        effect.params[key] = v;
        if (effect._audioNodes) apply?.(effect._audioNodes, v);
      },
    }));
  }
  return container;
}

/** The kit draws `plus` and `xmark` wholly in the faint duotone layer, so those icons take `swap-opacity`. */
function actionButton(action, icon, label, attrs = '', iconAttrs = '') {
  return `<wa-button size="xs" appearance="plain" data-action="${action}" ${attrs}><wa-icon name="${icon}" label="${label}" ${iconAttrs}></wa-icon></wa-button>`;
}

function createEffectCard(effect, index, total) {
  const meta = EFFECTS[effect.type];
  const card = document.createElement('wa-card');
  card.setAttribute('appearance', 'filled-outlined');

  const titleId = `effect-title-${effect.id}`;
  card.setAttribute('role', 'group');
  card.setAttribute('aria-labelledby', titleId);

  // The tooltip appends its id to the title's aria-labelledby, so the title names itself first to keep its own text.
  card.innerHTML = `
    <h2 slot="header" id="${titleId}" class="wa-heading-m wa-cluster wa-flex-nowrap wa-gap-xs" tabindex="0" aria-labelledby="${titleId}"><wa-icon name="${meta.icon}"></wa-icon>${meta.label}</h2>
    <div slot="header-actions" class="wa-cluster wa-flex-nowrap wa-gap-0">
      ${effect.type === 'equalization' ? actionButton('reset', 'arrow-rotate-left', `Reset ${meta.label}`) : ''}
      ${actionButton('move-up', 'arrow-up', `Move ${meta.label} up`, index === 0 ? 'disabled' : '')}
      ${actionButton('move-down', 'arrow-down', `Move ${meta.label} down`, index === total - 1 ? 'disabled' : '')}
      ${actionButton('delete', 'xmark', `Remove ${meta.label}`, 'variant="danger"', 'swap-opacity')}
    </div>
    <wa-tooltip for="${titleId}">${meta.description}</wa-tooltip>
  `;
  for (const button of card.querySelectorAll('wa-button')) button.dataset.id = effect.id;

  card.appendChild(effect.type === 'equalization' ? createEqControls(effect) : createControls(effect));
  return card;
}

// --- Render (effects only) ---

function render() {
  effectsContainer.replaceChildren();

  for (let i = 0; i < chain.length; i++) {
    effectsContainer.appendChild(createConnector());
    effectsContainer.appendChild(createEffectCard(chain[i], i, chain.length));
  }

  buildAudioGraph();
}

// --- Init ---

const container = document.getElementById('chain');

sourceCard = createSourceCard();
const effectsContainer = document.createElement('div');
effectsContainer.id = 'effects-container';
effectsContainer.className = 'wa-stack wa-gap-0';
// The Add button is in the markup, between these two groups.
container.prepend(sourceCard, effectsContainer, createConnector());

outputCard = createOutputCard();
container.append(createConnector(), outputCard);

// --- Events ---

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
  if (route.tab !== 'signal-chain') sourceCard.querySelector('.source-player').pause();
});
