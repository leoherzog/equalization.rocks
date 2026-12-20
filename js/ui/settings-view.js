// The Settings dialog (ARCHITECTURE.md §2.4, §11.2).
// - Loads #settings-form from ctx.settings every time the dialog opens; saves only when it closes with the
//   choice 'save' (Esc, Cancel, the close button and a backdrop press discard edits). Save first validates the
//   form's controls and keeps the dialog open when one is out of range.
// - "Clear the stem cache…" closes Settings, asks for confirmation, then cancels running imports
//   (ctx.services.importer?.cancelAll()) and clears songs (ctx.services.songs.clearAll()).
// - Fills the output-device select from enumerateDevices() and the storage meter from
//   navigator.storage.estimate().
// - renderSize is read once when the AudioContext is created, so a change applies after a reload: the
//   field's help text says so, the "Reload now" button shows while a reload is pending, and saving such a
//   change offers to reload. The whole page reloads, so the other tabs start empty again.
// - Fix round 4 (T4): a new output device (`settings.sinkId`, from this dialog or anywhere else) is applied to the
//   running AudioContext (`setSink`, which emits EV.SINK_CHANGED: follow mode switches off and the latency
//   calibration is looked up for the new output, §8.6). Before, the setting only re-keyed the calibration while the
//   audio kept playing through the old device. A device that cannot be opened is reported and the setting goes back.
// No DOM access at import time.

import { DEFAULT_SETTINGS } from '../contracts/constants.js';
import { EV, emit } from '../contracts/events.js';
import { closeModal, confirmDialog, enhanceModal } from './modal.js';
import { peekSharedContext, setSink } from '../audio/context.js';
import { fmtBytes, fmtPct } from './format.js';
import { innerTarget } from './key-target.js';
import { readControl, setOptions, writeControl } from './wa.js';

/** Settings keys that only take effect after a page reload. */
export const RELOAD_KEYS = Object.freeze(['renderSize']);

/**
 * The control of one settings key. A wa-radio-group is one element that carries the name, so a plain attribute
 * lookup finds every kind of control (form.elements does not list custom elements by name reliably).
 * @param {HTMLFormElement} form
 * @param {string} key
 * @returns {any}
 */
const fieldOf = (form, key) => form.querySelector(`[name="${key}"]`);

/**
 * Read the form's value for one settings key, typed like DEFAULT_SETTINGS.
 * @param {HTMLFormElement} form
 * @param {string} key
 * @returns {any} undefined when the form has no such field or nothing is selected in it
 */
function readField(form, key) {
  const el = fieldOf(form, key);
  if (!el) return undefined;
  const raw = readControl(el);
  if (raw === null) return undefined;
  const def = /** @type {any} */ (DEFAULT_SETTINGS)[key];
  if (key === 'renderSize') return raw === 'default' ? 'default' : Number(raw);
  if (typeof def === 'number') return Number(raw);
  if (typeof def === 'boolean') return raw === true || raw === 'true' || raw === 'on';
  return raw;
}

/**
 * @param {HTMLFormElement} form
 * @param {string} key
 * @param {any} value
 */
function writeField(form, key, value) {
  const el = fieldOf(form, key);
  if (el) writeControl(el, value);
}

/**
 * Play through `settings.sinkId` (fix round 4): switch the running context's output when the setting changes. The
 * context is created with the saved device (`getSharedContext`), so nothing happens before it exists. A device that
 * cannot be opened leaves the context where it was and the setting goes back to the device in use.
 * @param {import('../contracts/types.js').AppContext} ctx
 * @param {{ peek?: typeof peekSharedContext, switchTo?: typeof setSink }} [deps] replaceable for tests
 */
export function applyOutputSetting(ctx, { peek = peekSharedContext, switchTo = setSink } = {}) {
  /** @type {Promise<void>} */
  let chain = Promise.resolve();
  return ctx.settings.subscribe('sinkId', (/** @type {string} */ v) => {
    const want = String(v ?? '');
    chain = chain.then(async () => {
      const ac = /** @type {any} */ (peek());
      if (!ac || typeof ac.setSinkId !== 'function') return;
      const now = typeof ac.sinkId === 'string' ? ac.sinkId : null;
      if (now === want) return;
      try {
        await switchTo(want, { bus: ctx.bus });
      } catch (err) {
        emit(ctx.bus, EV.ERROR, { message: 'That audio output could not be opened; Session keeps playing through the previous one.', detail: err, fatal: false });
        if (now !== null && ctx.settings.get('sinkId') === want) ctx.settings.set('sinkId', now);
      }
    });
  });
}

/**
 * Bind the Settings dialog.
 * @param {import('../contracts/types.js').AppContext} ctx
 * @param {{ bootRenderSize?: any }} [opts] the renderSize the page's AudioContext uses (default: current)
 */
export function installSettingsView(ctx, { bootRenderSize = ctx.settings.get('renderSize') } = {}) {
  applyOutputSetting(ctx);
  const dialog = /** @type {any} */ (document.getElementById('settings'));
  const form = /** @type {HTMLFormElement|null} */ (document.getElementById('settings-form'));
  if (!dialog || !form) return;
  const keys = Object.keys(DEFAULT_SETTINGS).filter((k) => fieldOf(form, k));
  const reloadBtn = /** @type {any} */ (form.querySelector('wa-button[data-action="reload"]'));
  const clearBtn = form.querySelector('wa-button[data-action="clear-cache"]');
  const saveBtn = /** @type {any} */ (dialog.querySelector('wa-button[data-choice="save"]'));
  const outputSelect = /** @type {any} */ (document.getElementById('output-device'));
  const clickVolume = fieldOf(form, 'clickVolume');
  const clickReadout = document.getElementById('click-volume-readout');
  let devicesEdited = false;
  // The slider's own value bubble shows the same percentage as the readout beside it.
  if (clickVolume) clickVolume.valueFormatter = fmtPct;

  const updateReadouts = () => {
    if (clickVolume && clickReadout) clickReadout.textContent = fmtPct(Number(clickVolume.value));
  };
  const updateReload = () => {
    if (reloadBtn) reloadBtn.hidden = ctx.settings.get('renderSize') === bootRenderSize;
  };

  async function fillOutputDevices() {
    if (!outputSelect || !navigator.mediaDevices?.enumerateDevices) return;
    let devices = [];
    try {
      devices = await navigator.mediaDevices.enumerateDevices();
    } catch (err) {
      console.warn('settings: enumerateDevices failed', err);
      return;
    }
    const outputs = devices.filter((d) => d.kind === 'audiooutput' && d.deviceId && d.deviceId !== 'default'
      && d.deviceId !== 'communications');
    const saved = ctx.settings.get('sinkId');
    const items = [{ value: '', label: 'System default' }];
    outputs.forEach((d, i) => items.push({ value: d.deviceId, label: d.label || `Output ${i + 1}` }));
    if (saved && !outputs.some((d) => d.deviceId === saved)) items.push({ value: saved, label: 'Saved device (not connected)' });
    // The device list arrives after the dialog opened: a choice the user made meanwhile is kept.
    await setOptions(outputSelect, items, devicesEdited ? outputSelect.value : saved);
  }

  async function fillStorage() {
    const meter = /** @type {HTMLMeterElement|null} */ (document.getElementById('settings-storage'));
    const text = document.getElementById('settings-storage-text');
    if (!meter || !navigator.storage?.estimate) return;
    try {
      const { usage = 0, quota = 0 } = await navigator.storage.estimate();
      meter.max = quota > 0 ? quota : 1;
      meter.high = meter.max * 0.8;
      meter.value = usage;
      meter.textContent = `${fmtBytes(usage)} of ${fmtBytes(quota)}`;
      if (text) text.textContent = `${fmtBytes(usage)} used of about ${fmtBytes(quota)} this site may use.`;
    } catch (err) {
      console.warn('settings: storage estimate failed', err);
    }
  }

  function load() {
    const values = ctx.settings.snapshot();
    for (const key of keys) writeField(form, key, /** @type {any} */ (values)[key]);
    devicesEdited = false;
    updateReadouts();
    updateReload();
    fillOutputDevices();
    fillStorage();
  }

  outputSelect?.addEventListener('change', () => { devicesEdited = true; });
  form.addEventListener('input', updateReadouts);

  // Enter in a text-like field saves. The dialog has no submit button, so nothing happens by itself; the click
  // runs the same validation as a press on Save. Switches, radios and the slider keep Enter for themselves.
  form.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing || e.defaultPrevented) return;
    const t = /** @type {any} */ (innerTarget(e));
    if (t?.localName !== 'input' || ['checkbox', 'radio', 'range', 'button', 'submit', 'reset', 'file'].includes(t.type)) return;
    // A select's inner input is a combobox: Enter opens its list or picks an option.
    if (t.getAttribute('role') === 'combobox') return;
    e.preventDefault();
    saveBtn?.click();
  });

  async function save() {
    const before = ctx.settings.snapshot();
    const changed = [];
    for (const key of keys) {
      const value = readField(form, key);
      if (value === undefined || Object.is(/** @type {any} */ (before)[key], value)) continue;
      try {
        ctx.settings.set(/** @type {any} */ (key), value);
        changed.push(key);
      } catch (err) {
        emit(ctx.bus, EV.ERROR, { message: `Could not save the setting "${key}".`, detail: err, fatal: false });
      }
    }
    updateReload();
    ctx.announce(changed.length ? 'Settings saved.' : 'No settings changed.');
    if (changed.some((k) => RELOAD_KEYS.includes(k)) && ctx.settings.get('renderSize') !== bootRenderSize) {
      const ok = await confirmDialog({
        title: 'Reload the page now?',
        body: 'The new audio block size applies after a reload. Playback stops, and the Signal Chain and Mixer tabs start empty again.',
        confirmLabel: 'Reload now',
        cancelLabel: 'Later',
      });
      if (ok) location.reload();
    }
  }

  // Load whenever the dialog opens, however it was opened (the Settings button, openModal).
  enhanceModal(dialog, {
    onShow: load,
    onClose: (choice) => { if (choice === 'save') void save(); },
  });

  reloadBtn?.addEventListener('click', () => location.reload());

  clearBtn?.addEventListener('click', async () => {
    await closeModal(dialog, '');
    const ok = await confirmDialog({
      title: 'Clear the stem cache?',
      body: 'This removes every song’s stems and analysis from this computer. Downloaded models stay. '
        + 'The next import of a song separates it again.',
      confirmLabel: 'Clear the stem cache',
      danger: true,
    });
    if (!ok) return;
    const songs = /** @type {any} */ (ctx.services).songs;
    if (typeof songs?.clearAll !== 'function') {
      ctx.announce('There is no stem cache to clear yet.');
      return;
    }
    try {
      await /** @type {any} */ (ctx.services).importer?.cancelAll?.();
      // SongStore.clearAll resolves {ok: false, reason: 'busy'|'locked'} instead of throwing (S1).
      const res = await songs.clearAll();
      if (res && res.ok === false) {
        const why = res.reason === 'locked'
          ? 'a song’s files are still in use. Try again in a moment.'
          : 'a song is still being imported. Wait for it to finish or cancel it, then try again.';
        emit(ctx.bus, EV.ERROR, { message: `The stem cache was not cleared: ${why}`, detail: res, fatal: false });
        return;
      }
      ctx.announce('Stem cache cleared.');
    } catch (err) {
      emit(ctx.bus, EV.ERROR, { message: 'Could not clear the stem cache.', detail: err, fatal: false });
    }
  });

  updateReload();
}
