// Footswitch view (#footswitch): Connect a pedal, Devices, Pedal mapping, Raw input monitor
// (ARCHITECTURE.md §2.12, §9.3, §11.2; [UI §3f], [IN §7]).
//
// - Connect buttons: each click handler makes its request call (requestMIDIAccess, bluetooth/hid/usb
//   requestDevice) as its FIRST statement, then hands the pending promise to the service. A source that
//   cannot be used here has its button disabled, and its `#<kind>-why` line says why; an available
//   source's line says what it is for.
// - "Reconnect «name»" (#reconnect-ble) shows when a Bluetooth MIDI pedal was used before and none is
//   connected in this page (Web Bluetooth forgets the grant on reload).
// - Devices: one row per device from `store.footswitch.devices`, its status as a wa-badge, with a Disconnect
//   button for pedals.
// - Mapping: one row per cue (Again … Count-in) with its bindings (`<kbd>` for keys), the pedal action
//   (a wa-select; vamp: hold to loop / press on, press off; others: press / long press), Learn ("Stop
//   learning" while learning; Esc cancels) and Clear in a wa-button-group. `#hold-ms` (a wa-number-input)
//   edits the hold time. A learn belongs to this view: leaving the view or the Session Musician tab (the
//   router hides #footswitch in both cases) cancels it and announces "Learning cancelled.", so a key
//   pressed elsewhere is never learned by a forgotten learn.
//
// The controls are Web Awesome hosts: ARIA reaches the control inside through setInnerAria, options are
// wa-option elements built by setOptions, and a busy Connect button shows `loading` (it is disabled while
// busy anyway).
// - Raw monitor: the last 20 inputs, newest first, each in a `<samp>`.
//
// Browser only (mount runs in the page).

import { CUES, EV, emit } from '../contracts/events.js';
import { CUE_LABELS, SOURCE_LABELS, actionOptions, describeBinding, describeEvent } from '../input/default-bindings.js';
import { bleRequestOptions } from '../input/sources/ble-midi.js';
import { USB_FILTERS } from '../input/sources/usb.js';
import { quietBadge, readControl, setInnerAria, setOptions, setText, writeControl } from './wa.js';

/** @typedef {import('../contracts/types.js').Cue} Cue */

/** How many raw messages the monitor keeps. */
export const RAW_MONITOR_SIZE = 20;

/** The caption under each Connect button that says what it is for, or why it cannot be used (§11.2 ids). */
export const WHY_IDS = Object.freeze({ midi: 'midi-why', 'ble-midi': 'ble-why', hid: 'hid-why', usb: 'usb-why' });

/** @param {string} id */
const $ = (id) => document.getElementById(id);

/**
 * Bind the Footswitch view. Leaves the placeholder in place when the footswitch service is missing.
 * @param {import('../contracts/types.js').AppContext} ctx
 */
export function mount(ctx) {
  const svc = /** @type {any} */ (ctx.services).footswitch;
  const section = $('footswitch');
  if (!svc || !section) return;
  section.querySelector('[data-placeholder]')?.remove();
  for (const id of ['connect', 'devices-card', 'mapping-card', 'raw-monitor-card']) {
    const el = $(id);
    if (el) el.hidden = false;
  }
  const announce = (/** @type {string} */ msg) => ctx.announce?.(msg);
  const report = (/** @type {string} */ message, /** @type {unknown} */ detail) => emit(ctx.bus, EV.ERROR, { message, detail, fatal: false });

  bindConnect(svc, announce, report);
  const renderDevices = bindDevices(ctx, svc, announce);
  const renderMapping = bindMapping(svc, announce, report);
  bindHoldMs(svc);
  bindRawMonitor(svc);

  new MutationObserver(() => {
    if (section.hidden && svc.cancelLearn()) announce('Learning cancelled.');
  }).observe(section, { attributes: true, attributeFilter: ['hidden'] });

  ctx.store.subscribe('footswitch', () => { renderDevices(); renderMapping(); refreshReconnect(svc); });
  svc.events?.addEventListener('change', () => { renderDevices(); renderMapping(); refreshReconnect(svc); });
  svc.manager.addEventListener('change', () => { renderMapping(); syncHoldMs(svc); });
  renderDevices();
  renderMapping();
}

// ---- Connect a pedal ----

/** @type {Record<string, { available: boolean, reason: string|null, hint: string }>} */
let availability = {};

/**
 * @param {any} svc
 * @param {(msg: string) => void} announce
 * @param {(message: string, detail?: unknown) => void} report
 */
function bindConnect(svc, announce, report) {
  /** @type {Record<string, () => Promise<any>>} each makes the request call first, synchronously */
  const requests = {
    midi: () => navigator.requestMIDIAccess(),
    'ble-midi': () => /** @type {any} */ (navigator).bluetooth.requestDevice(bleRequestOptions()),
    hid: () => /** @type {any} */ (navigator).hid.requestDevice({ filters: [] }),
    usb: () => /** @type {any} */ (navigator).usb.requestDevice({ filters: [...USB_FILTERS] }),
  };
  for (const btn of /** @type {NodeListOf<any>} */ (document.querySelectorAll('#connect wa-button[data-connect]'))) {
    const kind = /** @type {string} */ (btn.dataset.connect);
    btn.addEventListener('click', () => {
      const request = attempt(requests[kind]);              // FIRST statement: keeps the user activation
      run(btn, svc.connect(kind, { request }), kind, announce, report);
    });
  }
  const reconnect = /** @type {any} */ ($('reconnect-ble'));
  reconnect?.addEventListener('click', () => {
    const request = attempt(() => /** @type {any} */ (navigator).bluetooth.requestDevice(bleRequestOptions({ name: svc.lastBle }))); // FIRST
    run(reconnect, svc.connect('ble-midi', { request }), 'ble-midi', announce, report).then(() => refreshReconnect(svc));
  });
  // Synchronous first pass (API presence) so a missing API never leaves an enabled button, then the
  // asynchronous pass (Bluetooth adapter, MIDI permission).
  for (const kind of Object.keys(requests)) applyAvailability(kind, svc.syncAvailability(kind));
  refreshAvailability(svc);
  /** @type {any} */ (navigator).bluetooth?.addEventListener?.('availabilitychanged', () => refreshAvailability(svc));
  /** @type {any} */ (navigator).permissions?.query({ name: 'midi' }).then((/** @type {PermissionStatus} */ p) => {
    p.addEventListener('change', () => refreshAvailability(svc));
  }).catch(() => {});
}

/**
 * @param {any} btn a wa-button
 * @param {Promise<any>} pending
 * @param {string} kind
 * @param {(msg: string) => void} announce
 * @param {(message: string, detail?: unknown) => void} report
 */
async function run(btn, pending, kind, announce, report) {
  // `loading` swallows clicks, which is right here: a second request while one is pending would only fail.
  btn.loading = true;
  try {
    const r = await pending;
    if (r.cancelled) return;
    if (!r.ok && r.message) { report(`The pedal could not be connected (${SOURCE_LABELS[kind] ?? kind}). ${r.message}`); return; }
    for (const w of r.warnings ?? []) announce(w);
    if (r.names?.length) announce(`Connected: ${r.names.join(', ')}.`);
    else if (r.message) announce(r.message);
  } finally {
    btn.loading = false;
  }
}

/**
 * Call a request function; a synchronous throw becomes a rejected promise.
 * @param {(() => Promise<any>) | undefined} fn
 * @returns {Promise<any>}
 */
function attempt(fn) {
  try {
    return fn ? fn() : Promise.reject(new TypeError('unknown connection type'));
  } catch (e) {
    return Promise.reject(e);
  }
}

/** @param {any} svc */
async function refreshAvailability(svc) {
  availability = await svc.availability();
  for (const [kind, a] of Object.entries(availability)) applyAvailability(kind, a);
  refreshReconnect(svc);
}

/**
 * Enable or disable one Connect button and say why.
 * @param {string} kind @param {{ available: boolean, reason: string|null, hint: string }} a
 */
function applyAvailability(kind, a) {
  const btn = /** @type {any} */ (document.querySelector(`#connect wa-button[data-connect="${kind}"]`));
  const why = $(WHY_IDS[kind] ?? `${kind}-why`);
  const text = a.available ? a.hint : `${btnLabel(btn)}: ${a.reason}`;
  if (why) setText(why, text);
  if (btn) {
    btn.disabled = !a.available;
    // The caption sits in the light DOM and the button in a shadow root, so an id reference cannot cross
    // over to it; the same text goes onto the inner button as its description.
    void setInnerAria(btn, { 'aria-description': text || null });
  }
}

/** @param {any} btn a wa-button (its light-DOM text is its label) */
const btnLabel = (btn) => (btn?.textContent ?? '').trim() || 'This source';

/** @param {any} svc */
function refreshReconnect(svc) {
  const btn = /** @type {any} */ ($('reconnect-ble'));
  if (!btn) return;
  const name = svc.lastBle;
  const show = Boolean(name) && availability['ble-midi']?.available === true && !svc.bleConnected;
  btn.hidden = !show;
  if (show) setText(btn, `Reconnect «${name}»`);
}

// ---- Devices ----

/**
 * @param {import('../contracts/types.js').AppContext} ctx
 * @param {any} svc
 * @param {(msg: string) => void} announce
 */
function bindDevices(ctx, svc, announce) {
  const tbody = $('devices-rows');
  const tpl = /** @type {HTMLTemplateElement|null} */ ($('tpl-device-row'));
  if (!tbody || !tpl) return () => {};
  /** The device name each Disconnect button was last described with, so a re-render writes nothing new. */
  /** @type {WeakMap<object, string>} */
  const described = new WeakMap();
  tbody.addEventListener('click', (e) => {
    const btn = /** @type {HTMLElement} */ (e.target).closest?.('wa-button[data-action="disconnect"]');
    if (!btn) return;
    const key = /** @type {HTMLElement} */ (btn.closest('tr')).dataset.key ?? '';
    const name = /** @type {HTMLElement} */ (btn.closest('tr')).querySelector('[data-field="name"]')?.textContent ?? key;
    if (svc.disconnect(key)) announce(`Disconnected ${name}.`);
  });
  return () => {
    /** @type {{ key: string, name: string, source: string, status: string, last: string }[]} */
    const rows = ctx.store.get('footswitch')?.devices ?? svc.devices;
    const byKey = new Map([...tbody.querySelectorAll('tr[data-key]')].map((tr) => [/** @type {HTMLElement} */ (tr).dataset.key, tr]));
    /** @type {HTMLTableRowElement[]} */
    const want = [];
    rows.forEach((d, i) => {
      let tr = /** @type {HTMLTableRowElement|undefined} */ (byKey.get(d.key));
      if (!tr) {
        tr = /** @type {HTMLTableRowElement} */ (/** @type {DocumentFragment} */ (tpl.content.cloneNode(true)).firstElementChild);
        tr.dataset.key = d.key;
      }
      const th = /** @type {HTMLElement} */ (tr.querySelector('[data-field="name"]'));
      th.id = `fs-dev-${i}`;
      th.textContent = d.name;
      /** @type {HTMLElement} */ (tr.querySelector('[data-field="source"]')).textContent = SOURCE_LABELS[d.source] ?? d.source;
      renderStatus(/** @type {HTMLElement} */ (tr.querySelector('[data-field="status"]')), d.status);
      if (tr.dataset.status !== d.status) {
        // The status badge is not a live region: a change on a row already shown (a Bluetooth pedal that drops,
        // reconnects or goes away by itself) is announced once. New rows are announced by the connect request.
        if (tr.dataset.status) announce(`${d.name}: ${d.status.replace(/[.…]+$/, '')}.`);
        tr.dataset.status = d.status;
      }
      const last = /** @type {HTMLElement} */ (tr.querySelector('[data-field="last"]'));
      if (last.textContent !== d.last) {
        last.replaceChildren();
        if (d.last) {
          const samp = document.createElement('samp');
          samp.textContent = d.last;
          last.append(samp);
        }
      }
      const btn = /** @type {any} */ (tr.querySelector('wa-button[data-action="disconnect"]'));
      btn.hidden = d.source === 'keyboard' || d.source === 'screen' || d.status === 'Disconnected';
      // The row header cannot be referenced from inside the button's shadow root: the name is copied instead.
      if (described.get(btn) !== d.name) {
        described.set(btn, d.name);
        void setInnerAria(btn, { 'aria-description': d.name });
      }
      want.push(tr);
    });
    // Update in place: rows that stay where they are are not detached, so a focused Disconnect button
    // keeps its focus while key presses and pedal messages re-render the table.
    for (const tr of byKey.values()) if (!want.includes(/** @type {HTMLTableRowElement} */ (tr))) tr.remove();
    want.forEach((tr, i) => {
      const at = tbody.children[i] ?? null;
      if (at === tr) return;
      const t = /** @type {any} */ (tbody);
      if (tr.isConnected && typeof t.moveBefore === 'function') t.moveBefore(tr, at);
      else tbody.insertBefore(tr, at);
    });
  };
}

/**
 * The badge look of a device status. The service reports 'Always on' (keys, on-screen buttons), 'Connected',
 * 'Reconnecting…' (a Bluetooth pedal that dropped) and 'Disconnected' (a pedal that went away by itself; the
 * user's own Disconnect removes the row).
 * @param {string} status
 * @returns {{ variant: string, attention: string|null }}
 */
export function statusLook(status) {
  if (/^connected$/i.test(status)) return { variant: 'success', attention: null };
  if (/connecting/i.test(status)) return { variant: 'neutral', attention: 'pulse' };
  if (/^disconnected$|fail/i.test(status)) return { variant: 'danger', attention: null };
  return { variant: 'neutral', attention: null };
}

/**
 * Show a status as one wa-badge in its cell, updated in place: the table re-renders on every pedal message.
 * @param {HTMLElement} td
 * @param {string} status
 */
function renderStatus(td, status) {
  let badge = /** @type {HTMLElement|null} */ (td.querySelector('wa-badge'));
  if (!badge) {
    badge = document.createElement('wa-badge');
    td.replaceChildren(badge);
    void quietBadge(badge); // the device table is not a live region
  }
  const { variant, attention } = statusLook(status);
  if (badge.getAttribute('variant') !== variant) badge.setAttribute('variant', variant);
  if (attention) {
    if (badge.getAttribute('attention') !== attention) badge.setAttribute('attention', attention);
  } else if (badge.hasAttribute('attention')) {
    badge.removeAttribute('attention');
  }
  setText(badge, status);
}

// ---- Pedal mapping ----

/**
 * @param {any} svc
 * @param {(msg: string) => void} announce
 * @param {(message: string, detail?: unknown) => void} report
 */
function bindMapping(svc, announce, report) {
  const tbody = $('mapping-rows');
  const tpl = /** @type {HTMLTemplateElement|null} */ ($('tpl-mapping-row'));
  if (!tbody || !tpl) return () => {};
  /** @type {Map<Cue, HTMLTableRowElement>} */
  const rows = new Map();
  for (const cue of CUES) {
    const tr = /** @type {HTMLTableRowElement} */ (/** @type {DocumentFragment} */ (tpl.content.cloneNode(true)).firstElementChild);
    tr.dataset.cue = cue;
    const th = /** @type {HTMLElement} */ (tr.querySelector('[data-field="cue"]'));
    th.id = `fs-cue-${cue}`;
    th.textContent = CUE_LABELS[cue];
    const cell = /** @type {HTMLElement} */ (tr.querySelector('[data-field="binding"]'));
    cell.id = `fs-bind-${cue}`;
    const select = /** @type {any} */ (tr.querySelector('wa-select[name="action"]'));
    select.id = `fs-action-${cue}`;
    // The label is visually hidden (class wa-visually-hidden-label); the column header shows it on screen.
    select.label = `Pedal action for ${CUE_LABELS[cue]}`;
    void setOptions(select, actionOptions(cue), svc.modeFor(cue));
    select.addEventListener('change', () => {
      const mode = readControl(select);
      if (mode !== 'tap' && mode !== 'hold') return;
      const { blocked } = svc.setMode(cue, mode);
      if (blocked.length) announce(`${CUE_LABELS[cue]}: one pedal kept its action, because that pedal latches or its other action is in use.`);
    });
    // The group's label names the cue for both buttons ("Change Next": Learn, Clear).
    const group = /** @type {any} */ (tr.querySelector('wa-button-group'));
    group.label = `Change ${CUE_LABELS[cue]}`;
    const learnBtn = /** @type {any} */ (tr.querySelector('wa-button[data-learn]'));
    learnBtn.dataset.learn = cue;
    learnBtn.addEventListener('click', () => {
      if (svc.learnState?.cue === cue) { svc.cancelLearn(); announce('Learning cancelled.'); return; }
      const mode = readControl(select) === 'hold' ? 'hold' : 'tap';
      svc.learn(cue, { mode }).then((/** @type {any} */ r) => {
        const d = describeBinding(r.binding, cue);
        const what = d.kbd ?? d.samp ?? '';
        announce(`${CUE_LABELS[cue]} is now on ${what}${r.trigger ? ' (a latching pedal: every press is one tap)' : ''}.`);
      }).catch((/** @type {any} */ e) => {
        if (e?.name !== 'AbortError') report(`Learning ${CUE_LABELS[cue]} failed.`, e);
      });
    });
    const clearBtn = /** @type {any} */ (tr.querySelector('wa-button[data-clear]'));
    clearBtn.dataset.clear = cue;
    clearBtn.addEventListener('click', () => {
      if (svc.learnState?.cue === cue) svc.cancelLearn();
      if (svc.clear(cue)) announce(`${CUE_LABELS[cue]}: no pedal or key.`);
    });
    rows.set(cue, tr);
    tbody.append(tr);
  }

  return () => {
    const ls = svc.learnState;
    for (const [cue, tr] of rows) {
      const cell = /** @type {HTMLElement} */ (tr.querySelector('[data-field="binding"]'));
      const learnBtn = /** @type {any} */ (tr.querySelector('wa-button[data-learn]'));
      const clearBtn = /** @type {any} */ (tr.querySelector('wa-button[data-clear]'));
      const select = /** @type {any} */ (tr.querySelector('wa-select[name="action"]'));
      const bindings = svc.manager.bindingsFor(cue);
      if (ls?.cue === cue) {
        // aria-busy stays on the cell (a td), not on the button: the cell's text is what changes.
        cell.setAttribute('aria-busy', 'true');
        if (ls.stage === 'latch') cell.replaceChildren('Release the pedal…');
        else {
          const kbd = document.createElement('kbd');
          kbd.textContent = 'Esc';
          cell.replaceChildren('Press a pedal or key… ', kbd, ' cancels');
        }
        setText(learnBtn, 'Stop learning');
      } else {
        cell.removeAttribute('aria-busy');
        cell.replaceChildren(...bindingNodes(bindings, cue));
        setText(learnBtn, 'Learn');
      }
      clearBtn.disabled = bindings.length === 0;
      // A focused select (document.activeElement is the host) may have its list open: leave it alone.
      const mode = svc.modeFor(cue);
      if (document.activeElement !== select && readControl(select) !== mode) writeControl(select, mode);
    }
  };
}

/**
 * The "Bound to" cell content: each binding as `<kbd>` (keys) or `<samp>` (pedals) plus a `<small>` note.
 * @param {any[]} bindings
 * @param {Cue} cue
 * @returns {(Node|string)[]}
 */
function bindingNodes(bindings, cue) {
  if (!bindings.length) return ['Not bound'];
  /** @type {(Node|string)[]} */
  const out = [];
  bindings.forEach((b, i) => {
    if (i) out.push(', ');
    const d = describeBinding(b, cue);
    const el = document.createElement(d.kbd ? 'kbd' : 'samp');
    el.textContent = d.kbd ?? d.samp ?? '';
    out.push(el);
    if (d.note) {
      const small = document.createElement('small');
      small.textContent = ` (${d.note})`;
      out.push(small);
    }
  });
  return out;
}

// ---- Hold time ----

/** @param {any} svc */
function bindHoldMs(svc) {
  const input = /** @type {any} */ ($('hold-ms'));
  if (!input) return;
  syncHoldMs(svc);
  const commit = () => {
    const value = readControl(input);
    // checkValidity() mirrors the inner input's min, max and step (the component does not clamp).
    if (value !== '' && input.checkValidity()) svc.setHoldMs(Number(value));
    // Show what is stored now, also while the field still has focus: `change` fires before focus leaves, so
    // syncHoldMs (which leaves a focused field alone) would keep a refused value on screen.
    writeControl(input, svc.manager.holdMs);
  };
  input.addEventListener('change', commit);
  // Enter in the field: the component calls form.requestSubmit(null) (it is the form's only submittable
  // field); app.js cancels the navigation and this listener commits.
  $('mapping')?.addEventListener('submit', commit);
}

/** @param {any} svc */
function syncHoldMs(svc) {
  const input = /** @type {any} */ ($('hold-ms'));
  if (input && document.activeElement !== input) writeControl(input, svc.manager.holdMs);
}

// ---- Raw monitor ----

/** @param {any} svc */
function bindRawMonitor(svc) {
  const ol = $('raw-monitor');
  if (!ol) return;
  svc.manager.addEventListener('raw', (/** @type {Event} */ e) => {
    const ev = /** @type {CustomEvent<any>} */ (e).detail;
    const li = document.createElement('li');
    const samp = document.createElement('samp');
    const from = ev.source === 'keyboard' || ev.source === 'screen' ? SOURCE_LABELS[ev.source] : (ev.deviceName || ev.deviceKey);
    samp.textContent = `${from}: ${describeEvent(ev)}${ev.synthetic ? ' (released automatically)' : ''}`;
    li.append(samp);
    ol.prepend(li);
    while (ol.children.length > RAW_MONITOR_SIZE) ol.lastElementChild?.remove();
  });
}
