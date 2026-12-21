// The "Follow me" card (ARCHITECTURE.md §2.11, §8.6, §11.2; [UI §3e]).
//
// - `#follow-toggle` (a wa-switch) turns follow mode on and off through `ctx.services.follow`. While follow mode is
//   unavailable it is disabled and `#follow-warning` (a wa-callout with a link to the test bench) says why; the
//   warning text is then copied into the `aria-description` of the switch's inner control (an id reference on the
//   host cannot reach the control inside its shadow root). Warnings raised while running (the spiral guard, an
//   output that turned out to be Bluetooth, an output or input change) stay there as well, and so do fix round 4's:
//   the latency guard (`FOLLOW_TEXT.latency`: the round trip no longer matches its measurement) and the output
//   check (`FOLLOW_TEXT['output-changed']`: "System default" became another device), which stay after follow mode
//   is off (the output warning until the calibrated output is back or follow mode is switched on again).
// - `#allow-input` asks for input permission (hidden once granted); `#input-device` and `#input-channel` (wa-selects)
//   choose the instrument input through `ctx.services.input` (refilled on `devicechange`). Before permission the
//   device select has no options and is disabled, so its placeholder ("Allow audio input first") shows.
// - `#follow-lead` (a wa-slider) is the knob f ("The band": 0 leads … 1 follows), stored as `settings.followKnob`;
//   its `valueFormatter` gives the words a screen reader announces for the value.
// - `#follow-state` (polite: it changes rarely) shows Off / Listening / Locked on / Waiting for you / Lost you;
//   `#follow-tempo`, `#follow-position` (aria-live off), `#follow-confidence` and `#input-level` are refreshed in
//   requestAnimationFrame while the Play view shows and follow mode runs, from `follow.latest()`.
// The card shows while a song is open (like the mixer). No DOM access at import time.

import { fmtBpm, barBeat, fmtDb } from './format.js';
import { onViewChange } from './router.js';
import { setOptions, setInnerAria, applyInnerAria, readControl, setText } from './wa.js';
import { STATE_TEXT } from '../follow/follow-service.js';

/** @typedef {import('../contracts/types.js').AppContext} AppContext */

/** Meter floor of `#input-level`. */
const LEVEL_MIN_DB = -60;

/**
 * The words for a value of the "The band" slider (its `valueFormatter`, which the slider also uses as its
 * accessible value text).
 * @param {number} f knob 0…1
 */
export function knobText(f) {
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

  // The switch declares its key hint as data-aria-keyshortcuts; the inner control gets it here.
  applyInnerAria(card);

  // ---- the switch and the warning
  function syncFollow() {
    const f = store.get('follow') ?? {};
    const song = store.get('song');
    card.hidden = !song;
    const on = Boolean(f.enabled);
    if (toggle.checked !== on) toggle.checked = on;
    // While on, the switch stays usable to switch off; while off it needs the preconditions.
    toggle.disabled = busy || (!on && !f.available);
    const text = !on && !f.available && f.code !== 'no-song' ? f.reason : f.warning;
    if (warning) {
      warning.hidden = !text;
      if (warningText) setText(warningText, text ?? '');
    }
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

  toggle.addEventListener('change', async () => {
    if (!follow) return;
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
  async function fillDevices() {
    if (!device || !input) return;
    const seq = ++fillSeq;
    const st = store.get('input') ?? {};
    /** @type {{ value: string, label: string }[]} */
    let opts = [];
    if (st.test) opts = [{ value: st.deviceId, label: st.label || 'Test source' }];
    else if (st.granted) {
      try {
        const list = await input.list();
        opts = list.map((d, i) => ({ value: d.deviceId, label: d.label || `Input ${i + 1}` }));
      } catch (e) {
        console.warn('follow-view: could not list the audio inputs', e);
      }
      if (seq !== fillSeq) return;
      // With permission but no device listed, the browser's default input is still a real choice.
      if (!opts.length) opts = [{ value: '', label: 'Default input' }];
    }
    // Without permission there is nothing to choose: no options, and the select's placeholder says why.
    device.disabled = !st.granted || Boolean(st.test);
    await setOptions(device, opts, st.deviceId);
  }

  function syncInput() {
    const st = store.get('input') ?? {};
    if (allow) allow.hidden = Boolean(st.granted);
    if (channel) {
      const v = String(st.channel ?? 0);
      if (readControl(channel) !== v) channel.value = v;
      channel.disabled = !st.granted;
    }
    fillDevices();
  }

  allow?.addEventListener('click', async () => {
    if (!input) return;
    try {
      await input.allow();
    } catch (e) {
      const blocked = /** @type {any} */ (e)?.name === 'NotAllowedError';
      ctx.announce(blocked ? 'Audio input was blocked. Allow the microphone for this site in the browser’s address bar.' : `Audio input could not be opened: ${/** @type {any} */ (e)?.message ?? e}`);
    }
  });
  device?.addEventListener('change', () => {
    const deviceId = readControl(device);
    if (typeof deviceId !== 'string') return; // nothing selected: the select has no options
    input?.select({ deviceId }).catch((/** @type {any} */ e) => ctx.announce(`That input could not be opened: ${e?.message ?? e}`));
  });
  channel?.addEventListener('change', () => {
    const picked = readControl(channel);
    if (picked === null) return;
    const v = picked === 'sum' ? 'sum' : Number(picked);
    input?.select({ channel: v }).catch((/** @type {any} */ e) => ctx.announce(`That channel could not be chosen: ${e?.message ?? e}`));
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
  onViewChange(() => kick());
  card.hidden = !store.get('song');
  syncKnob();
  syncInput();
  syncFollow();
}
