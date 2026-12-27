// The "Follow mode" card (ARCHITECTURE.md §2.11, §8.6, §11.2).
//
// - `#follow-toggle` (a wa-switch) turns follow mode on and off through `ctx.services.follow`. While the switch can
//   do nothing (`store.follow.startable`) it is disabled and `#follow-warning` (a wa-callout) says why; the
//   warning text is then copied into the `aria-description` of the switch's inner control (an id reference on the
//   host cannot reach the control inside its shadow root). Warnings raised while running (the spiral guard, an
//   output that turned out to be Bluetooth, an output or input change) stay there as well, and so do
//   the latency guard (`FOLLOW_TEXT.latency`: the round trip no longer matches its measurement) and the output
//   check (`FOLLOW_TEXT['output-changed']`: "System default" became another device), which stay after follow mode
//   is off (the output warning until the calibrated output is back or follow mode is switched on again).
// - `#follow-setup` (a wa-callout) shows the guided setup of phones and tablets (js/follow/setup.js) while
//   `store.follow.setup` is set. There the warning offers a button to it instead of the link to the Test bench.
// - `#allow-input` asks for input permission (hidden once granted); `#input-device` and `#input-channel` (wa-selects)
//   choose the instrument input through `ctx.services.input` (refilled on `devicechange`). Before permission the
//   device select has no options and is disabled, so its placeholder ("Allow audio input first") shows. A failed
//   permission request or choice is shown in `#follow-warning` until the input changes, another attempt
//   succeeds or the switch is used.
// - `#follow-lead` (a wa-slider) is the knob f ("The band": 0 leads … 1 follows), stored as `settings.followKnob`;
//   its `valueFormatter` gives the words a screen reader announces for the value.
// - `#follow-state` (polite: it changes rarely) shows Off / Listening / Locked on / Waiting for you / Lost you;
//   `#follow-tempo`, `#follow-position` (aria-live off), `#follow-confidence` and `#input-level` are refreshed in
//   requestAnimationFrame while the Play view shows and follow mode runs, from `follow.latest()`.
// The card shows while a song is open (like the mixer). No DOM access at import time.

import { fmtBpm, barBeat, fmtDb } from './format.js';
import { onViewChange, viewVisible } from './router.js';
import { setOptions, setInnerAria, applyInnerAria, readControl, setText } from './wa.js';
import { getDevice } from '../../shared/device.js';
import { STATE_TEXT } from '../follow/follow-service.js';
import { SETUP_BUTTON } from '../follow/setup.js';
import { inputErrorText, inputOptions } from '../audio/input-service.js';

/** @typedef {import('../contracts/types.js').AppContext} AppContext */

/** Meter floor of `#input-level`. */
const LEVEL_MIN_DB = -60;

/** The FOLLOW_TEXT codes that a measurement on the Test bench solves: only these show the link to it. */
const BENCH_CODES = new Set(['no-calibration', 'sink-changed', 'output-changed', 'input-changed', 'estimate', 'restarted',
  'spiral', 'latency', 'bleed-unmeasured']);
/** What a measurement solves on a phone or tablet, where a long delay need not be Bluetooth: these show the button to the setup. */
const SETUP_CODES = new Set([...BENCH_CODES, 'bluetooth', 'delay']);
/** What the switch itself asks for on a phone or tablet, so nothing is said before. */
const ASKED_CODES = new Set(['no-permission', 'no-calibration']);

/**
 * The words for a value of the "The band" slider (its `valueFormatter`, which the slider also uses as its
 * accessible value text).
 * @param {number} f knob 0…1
 */
function knobText(f) {
  const pct = Math.round(f * 100);
  if (f < 0.15) return `The band keeps its own time (${pct} percent)`;
  if (f < 0.45) return `The band mostly leads (${pct} percent)`;
  if (f < 0.8) return `The band mostly follows you (${pct} percent)`;
  return `The band follows you (${pct} percent)`;
}

/**
 * @param {AppContext} ctx
 */
export function mount(ctx) {
  const $ = (/** @type {string} */ id) => /** @type {any} */ (document.getElementById(id));
  const card = $('follow');
  const toggle = $('follow-toggle');
  if (!card || !toggle) return;
  const follow = /** @type {any} */ (ctx.services).follow;
  const input = /** @type {any} */ (ctx.services).input;
  const warning = $('follow-warning');
  const warningText = $('follow-warning-text');
  const benchLink = $('follow-bench-link');
  const setupLink = card.querySelector('[data-setup="open"]');
  const setupBox = $('follow-setup');
  const { handheld, beforeSafari273 } = getDevice();
  const allow = $('allow-input');
  const device = $('input-device');
  const channel = $('input-channel');
  const level = $('input-level');
  const lead = $('follow-lead');
  const stateOut = $('follow-state');
  const tempoOut = $('follow-tempo');
  const posOut = $('follow-position');
  const conf = $('follow-confidence');
  const view = $('play');
  const { store, settings } = ctx;
  let raf = /** @type {number|null} */ (null);
  let busy = false;
  /** The description last given to the switch, so a store update that changes nothing writes nothing. */
  let described = /** @type {string|null} */ (null);
  /** Counts device-list refreshes: a slow list() must not overwrite a newer one. */
  let fillSeq = 0;
  /** Why the last permission request or input choice failed ('' when it did not). */
  let inputError = '';
  /** The input that `inputError` was reported against. */
  let inputKey = '';

  // The switch declares its key hint as data-aria-keyshortcuts; the inner control gets it here.
  applyInnerAria(card);

  // ---- the switch and the warning
  function syncFollow() {
    const f = store.get('follow') ?? {};
    const song = store.get('song');
    card.hidden = !song;
    const on = Boolean(f.enabled || f.setup);
    if (toggle.checked !== on) toggle.checked = on;
    // While on, the switch stays usable to switch off; while off it needs the preconditions that it cannot ask for.
    toggle.disabled = busy || (!on && !f.startable);
    const asked = handheld && ASKED_CODES.has(f.code);
    const unavailable = !on && !f.available && f.code !== 'no-song' && !asked;
    // After a refused permission, "Allow audio input first" would only repeat the error.
    const covered = f.setup || (inputError && f.code === 'no-permission');
    const why = unavailable ? f.reason : (handheld && f.denied) || f.warning;
    const text = [inputError, covered ? '' : why].filter(Boolean).join(' ');
    const codes = unavailable ? [f.code] : f.warningCodes ?? [];
    const has = (/** @type {Set<string>} */ solved) => codes.some((/** @type {string} */ c) => solved.has(c));
    if (warning) {
      if (benchLink) benchLink.hidden = handheld || !has(BENCH_CODES);
      if (setupLink) setupLink.hidden = !handheld || !has(SETUP_CODES);
      if (warningText) setText(warningText, text);
      warning.hidden = !text;
    }
    syncSetup(f.setup ?? null);
    const description = text || null;
    if (description !== described) {
      described = description;
      // The switch's input carries a static aria-describedby="hint" that points at the empty hint slot, and Chrome
      // lets that empty description win over aria-description. The hint slot is never used here, so the reference goes.
      void setInnerAria(toggle, { 'aria-describedby': null, 'aria-description': description });
    }
    const st = /** @type {keyof typeof STATE_TEXT} */ (f.display ?? (on ? 'IDLE' : 'off'));
    if (stateOut) setText(stateOut, STATE_TEXT[st] ?? STATE_TEXT.off);
    if (!on) {
      if (tempoOut) setText(tempoOut, '—');
      if (posOut) setText(posOut, '—');
      if (conf) conf.value = 0;
      if (level) level.value = LEVEL_MIN_DB;
    }
    kick();
  }

  // ---- the guided setup of phones and tablets
  /** @param {import('../follow/setup.js').SetupState|null} setup */
  function syncSetup(setup) {
    if (!setupBox) return;
    const opens = setupBox.hidden && Boolean(setup);
    const focused = /** @type {HTMLElement|null} */ (setupBox.contains(document.activeElement) ? document.activeElement : null);
    setupBox.hidden = !setup;
    if (!setup) {
      if (focused) $('follow-title').focus();
      return;
    }
    const { step, text, error, busy: working } = setup;
    setText(setupBox.querySelector('[data-field="text"]'), text);
    setText(setupBox.querySelector('[data-field="error"]'), error ?? '');
    const button = setupBox.querySelector('[data-setup="step"]');
    setText(button, SETUP_BUTTON[step]);
    button.loading = working;
    setupBox.querySelector('[data-setup="speaker"]').hidden = step !== 'headphones';
    setupBox.querySelector('[data-setup="estimate"]').disabled = working;
    if (opens || focused?.hidden) button.focus();
  }

  setupLink?.addEventListener('click', () => { void follow?.openSetup(); });
  setupBox?.addEventListener('click', (/** @type {Event} */ e) => {
    const action = /** @type {any} */ (e.target).closest?.('[data-setup]')?.dataset.setup;
    if (action === 'close') follow?.closeSetup();
    else if (action) void follow?.setupAction(action === 'step' ? store.get('follow')?.setup?.step : action);
  });

  toggle.addEventListener('change', async () => {
    if (!follow) return;
    inputError = '';
    const want = toggle.checked; // read before syncFollow() puts the store's value back
    busy = true;
    syncFollow();
    if (toggle.checked !== want) toggle.checked = want;
    try {
      if (want) await follow.enable();
      else await follow.disable();
    } finally {
      busy = false;
      syncFollow();
    }
  });

  // ---- input permission, device and channel
  /** @param {string} text '' clears the error */
  function setInputError(text) {
    if (text === inputError) return;
    inputError = text;
    syncFollow();
  }

  async function fillDevices() {
    if (!device || !input) return;
    const seq = ++fillSeq;
    let list = [];
    try {
      list = await input.list();
    } catch (e) {
      console.warn('follow-view: could not list the audio inputs', e);
    }
    if (seq !== fillSeq) return;
    const st = store.get('input') ?? {};
    device.disabled = !st.granted || Boolean(st.test);
    await setOptions(device, inputOptions(st, list), st.deviceId);
  }

  function syncInput() {
    const st = store.get('input') ?? {};
    const key = JSON.stringify([st.granted, st.deviceId, st.channel]);
    if (key !== inputKey) setInputError('');
    inputKey = key;
    if (allow) allow.hidden = Boolean(st.granted);
    if (channel) {
      const v = String(st.channel ?? 0);
      if (readControl(channel) !== v) channel.value = v;
      channel.disabled = !st.granted || (handheld && st.channels === 1);
    }
    fillDevices();
  }

  allow?.addEventListener('click', async () => {
    if (!input) return;
    setInputError('');
    try {
      await input.allow();
    } catch (e) {
      setInputError(inputErrorText(e));
    }
  });
  device?.addEventListener('change', () => {
    const deviceId = readControl(device);
    if (typeof deviceId !== 'string') return; // nothing selected: the select has no options
    input?.select({ deviceId }).then(() => setInputError(''), (/** @type {unknown} */ e) => {
      fillDevices(); // the previous input stays selected: show it again
      setInputError(inputErrorText(e));
    });
  });
  channel?.addEventListener('change', () => {
    const picked = readControl(channel);
    if (picked === null) return;
    const v = picked === 'sum' ? 'sum' : Number(picked);
    input?.select({ channel: v }).then(() => setInputError(''), (/** @type {any} */ e) => setInputError(`That channel could not be chosen: ${e?.message ?? e}`));
  });
  globalThis.navigator?.mediaDevices?.addEventListener?.('devicechange', () => fillDevices());

  // ---- the knob
  if (lead) lead.valueFormatter = knobText;
  function syncKnob() {
    if (!lead) return;
    const f = Number(settings.get('followKnob') ?? 0.6);
    if (!Number.isFinite(f)) return;
    // A wa-slider value must sit on its step grid; a stored value from elsewhere is shown at the nearest step
    // (the setting itself is left as it is).
    const step = Number(lead.step) > 0 ? Number(lead.step) : 0.05;
    const shown = Math.min(1, Math.max(0, Math.round(f / step) * step));
    const rounded = Number(shown.toFixed(6));
    if (Number(lead.value) !== rounded) lead.value = rounded;
  }
  lead?.addEventListener('input', () => {
    const f = Number(lead.value);
    if (Number.isFinite(f)) settings.set('followKnob', f);
  });

  // ---- readouts (rAF while following and visible)
  function kick() {
    if (raf === null && store.get('follow')?.enabled && view && !view.hidden && !card.hidden) raf = requestAnimationFrame(frame);
  }

  function frame() {
    raf = null;
    const f = store.get('follow') ?? {};
    if (!f.enabled || !view || view.hidden || card.hidden) return;
    const { update, level: lv } = follow?.latest() ?? {};
    if (tempoOut) setText(tempoOut, fmtBpm(f.bpm));
    const grid = /** @type {any} */ (ctx.services).session?.grid;
    if (posOut) {
      if (update && grid && (update.state === 'TRACK' || update.state === 'SETTLE')) {
        const mp = grid.musicalPos(update.refSec);
        setText(posOut, barBeat(mp.bar, mp.beat));
      } else setText(posOut, '—');
    }
    if (conf) conf.value = update ? update.conf : 0;
    if (level) {
      const db = lv && Number.isFinite(lv.levelDb) ? Math.max(LEVEL_MIN_DB, Math.min(0, lv.levelDb)) : LEVEL_MIN_DB;
      level.value = db;
      level.textContent = fmtDb(db, { unit: 'dBFS' });
    }
    raf = requestAnimationFrame(frame);
  }

  store.subscribe('follow', () => syncFollow());
  store.subscribe('song', () => syncFollow());
  store.subscribe('input', () => syncInput());
  settings.subscribe('followKnob', () => syncKnob());
  onViewChange(() => {
    kick();
    if (!viewVisible('play')) follow?.closeSetup(); // it keeps the microphone open, or waits for it
  });
  card.hidden = !store.get('song');
  const updateIos = $('follow-update-ios');
  if (updateIos) updateIos.hidden = !beforeSafari273;
  syncKnob();
  syncInput();
  syncFollow();
}
