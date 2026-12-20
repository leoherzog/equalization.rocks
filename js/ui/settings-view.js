// The Settings dialog (ARCHITECTURE.md §2.4, §11.2, [UI §3h]).
// - Loads #settings-form from ctx.settings every time the dialog opens; saves only when it closes with
//   returnValue 'save' (Esc, Cancel, × and overlay clicks discard edits).
// - "Clear the stem cache…" closes Settings, asks for confirmation, then cancels running imports
//   (ctx.services.importer?.cancelAll()) and clears songs (ctx.services.songs.clearAll()).
// - Fills the output-device <select> from enumerateDevices() and the storage meter from
//   navigator.storage.estimate().
// - renderSize is read once when the AudioContext is created, so a change applies after a reload: the
//   field's help text says so, `button[data-action=reload]` shows while a reload is pending, and saving
//   such a change offers "Reload now".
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

/** Settings keys that only take effect after a page reload. */
export const RELOAD_KEYS = Object.freeze(['renderSize']);

/**
 * Read the form's value for one settings key, typed like DEFAULT_SETTINGS.
 * @param {HTMLFormElement} form
 * @param {string} key
 * @returns {any} undefined when the form has no such field
 */
function readField(form, key) {
  const item = form.elements.namedItem(key);
  if (!item) return undefined;
  const def = /** @type {any} */ (DEFAULT_SETTINGS)[key];
  let raw;
  if (item instanceof RadioNodeList) raw = item.value;
  else if (item instanceof HTMLInputElement && item.type === 'checkbox') return item.checked;
  else raw = /** @type {HTMLInputElement|HTMLSelectElement} */ (item).value;
  if (key === 'renderSize') return raw === 'default' ? 'default' : Number(raw);
  if (typeof def === 'number') return Number(raw);
  if (typeof def === 'boolean') return raw === 'true' || raw === 'on';
  return raw;
}

/**
 * @param {HTMLFormElement} form
 * @param {string} key
 * @param {any} value
 */
function writeField(form, key, value) {
  const item = form.elements.namedItem(key);
  if (!item) return;
  if (item instanceof RadioNodeList) {
    for (const el of item) /** @type {HTMLInputElement} */ (el).checked = /** @type {HTMLInputElement} */ (el).value === String(value);
  } else if (item instanceof HTMLInputElement && item.type === 'checkbox') {
    item.checked = Boolean(value);
  } else {
    /** @type {HTMLInputElement|HTMLSelectElement} */ (item).value = String(value);
  }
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
  const dialog = /** @type {HTMLDialogElement|null} */ (document.getElementById('settings'));
  const form = /** @type {HTMLFormElement|null} */ (document.getElementById('settings-form'));
  if (!dialog || !form) return;
  enhanceModal(dialog);
  const keys = Object.keys(DEFAULT_SETTINGS).filter((k) => form.elements.namedItem(k));
  const reloadBtn = /** @type {HTMLButtonElement|null} */ (form.querySelector('button[data-action="reload"]'));
  const clearBtn = form.querySelector('button[data-action="clear-cache"]');
  const saveBtn = /** @type {HTMLButtonElement|null} */ (dialog.querySelector('button[value="save"]'));
  const outputSelect = /** @type {HTMLSelectElement|null} */ (document.getElementById('output-device'));
  const clickVolume = /** @type {HTMLInputElement|null} */ (form.elements.namedItem('clickVolume'));
  const clickReadout = document.getElementById('click-volume-readout');
  let devicesEdited = false;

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
    const options = [new Option('System default', '')];
    outputs.forEach((d, i) => options.push(new Option(d.label || `Output ${i + 1}`, d.deviceId)));
    if (saved && !outputs.some((d) => d.deviceId === saved)) options.push(new Option('Saved device (not connected)', saved));
    const keep = devicesEdited ? outputSelect.value : saved;
    outputSelect.replaceChildren(...options);
    outputSelect.value = keep;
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

  // Load whenever the dialog opens, however it was opened (invoker command, openModal, showModal).
  dialog.addEventListener('beforetoggle', (/** @type {any} */ e) => {
    if (e.newState === 'open') load();
  });
  outputSelect?.addEventListener('change', () => { devicesEdited = true; });
  form.addEventListener('input', updateReadouts);

  // Enter in a field saves (implicit submission would pick the first submit button, which is Cancel).
  // That includes radios and switches: Enter on them also triggers implicit submission.
  form.addEventListener('keydown', (e) => {
    const t = /** @type {HTMLElement} */ (e.target);
    if (e.key !== 'Enter' || e.isComposing || !(t instanceof HTMLInputElement)) return;
    if (['button', 'submit', 'reset', 'file'].includes(t.type)) return;
    e.preventDefault();
    if (saveBtn) form.requestSubmit(saveBtn);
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
        title: 'Reload Session now?',
        body: 'The new audio block size applies after a reload. Playback stops while the page reloads.',
        confirmLabel: 'Reload now',
        cancelLabel: 'Later',
      });
      if (ok) location.reload();
    }
  }

  dialog.addEventListener('close', () => {
    if (dialog.returnValue === 'save') save();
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
