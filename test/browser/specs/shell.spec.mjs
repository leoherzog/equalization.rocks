// F4 shell spec: node tools/run-browser-tests.mjs shell
// Checks the §11.2 id and attribute contract, routing, dialogs, shortcuts, the composition root's
// missing-versus-broken handling and every §11.3 gate case (ARCHITECTURE.md §12 F4). Session Musician is the
// first tab of the host page: its views are a nested tab group, and its gate shows inside its own panel.

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { VIEW_OWNERS } from '../../../js/features.js';
import { openSession, selectTab, selectView, wantStep } from '../wa.mjs';

export const timeout = 240;

// ---- §11.2: every id that must exist exactly once in the document ----
const IDS = [
  // host page parts Session uses
  'main-content', 'session-root', 'session-overlays', 'tpl-session', 'tpl-session-gate',
  // global and views (the router needs every view's <h1 id="<view>-title">)
  'app', 'session-views', 'alerts', 'announcer', 'debug-overlay', 'library', 'play', 'footswitch', 'bench', 'bench-title',
  // songs
  'library-title', 'import', 'import-form', 'song-file', 'song-file-help', 'import-jobs', 'tpl-import-job',
  'library-filter', 'library-table', 'library-rows', 'tpl-library-row', 'library-empty', 'storage-use', 'storage-use-text',
  // play header
  'play-title', 'play-song-title', 'play-empty', 'play-status', 'play-main', 'play-left', 'play-right',
  // transport
  'transport', 'timeline', 'position', 'position-readout', 'play-pause', 'stop', 'to-start', 'song-sections',
  'section-list', 'tpl-section-item', 'transport-settings', 'tempo', 'tempo-readout', 'tempo-warning', 'count-in',
  'count-in-bars', 'loop', 'loop-from', 'loop-to', 'grid-tools', 'meter-select', 'grid-uncertain',
  // mixer
  'mixer-card', 'stems', 'mute-h', 'solo-h', 'vol-h', 'lvl-h', 'mixer-rows', 'tpl-mixer-row', 'intensity-follow', 'band-intensity',
  // follow
  'follow', 'follow-form', 'follow-toggle', 'allow-input', 'input-device', 'input-channel', 'input-level', 'follow-lead',
  'follow-state', 'follow-tempo', 'follow-position', 'follow-confidence', 'follow-warning', 'follow-warning-text',
  // cues
  'cues', 'cue-status', 'improvise',
  // footswitch
  'footswitch-title', 'connect', 'reconnect-ble', 'midi-why', 'ble-why', 'hid-why', 'usb-why', 'devices-rows', 'tpl-device-row',
  'mapping', 'mapping-rows', 'tpl-mapping-row', 'hold-ms', 'raw-monitor',
  // bench: latency
  'latency-card', 'latency-allow-input', 'latency-input', 'latency-channel', 'latency-method', 'measure-latency', 'rtt',
  'rtt-reported', 'rtt-spread', 'engine-offset', 'headphones', 'measure-bleed', 'latency-offset', 'use-estimate',
  'calibration-status',
  // bench: takes
  'take-card', 'take-form', 'take-song', 'take-rate', 'take-record', 'take-progress', 'take-readout', 'results-card',
  'error-plot', 'results-rows', 'tpl-result-row', 'result-detail',
  // bench: self-tests
  'selftests', 'selftest-rows', 'tpl-selftest-row',
  // settings, confirm, error
  'settings', 'settings-form', 'output-device', 'confirm-dialog', 'confirm-title', 'confirm-body', 'error-dialog',
  'error-title', 'error-body',
];
// The gate is a template, cloned into #session-root only when a check fails: its ids are checked in the template.
const GATE_IDS = ['gate', 'gate-title', 'gate-reason', 'gate-missing', 'gate-get-browser-row', 'gate-get-browser'];

// ---- §11.2: elements identified by attributes (selector → exact count in the document) ----
const HOOKS = {
  '#session-views > wa-tab[panel="library"]': 1,
  '#session-views > wa-tab[panel="play"]': 1,
  '#session-views > wa-tab[panel="footswitch"]': 1,
  '#session-views > wa-tab[panel="bench"]': 1,
  '#app button#open-settings[commandfor="settings"][command="show-modal"][type="button"]': 1,
  '#app #alerts:first-child': 1,
  '#session-overlays > output#announcer': 1,
  'pre#debug-overlay[hidden]': 1,
  '#import-jobs ~ template#tpl-import-job': 1,
  'search #library-filter[type="search"]': 1,
  '#grid-tools': 1,
  'details#grid-tools button[data-grid="double"]': 1,
  'details#grid-tools button[data-grid="half"]': 1,
  'details#grid-tools button[data-grid="shift-back"]': 1,
  'details#grid-tools button[data-grid="shift-forward"]': 1,
  'canvas#timeline': 1,
  'nav#song-sections > ol#section-list': 1,
  'form#stems': 1,
  'th#mute-h': 1, 'th#solo-h': 1, 'th#vol-h': 1, 'th#lvl-h': 1,
  'input#intensity-follow[type="checkbox"][role="switch"][hidden]': 1,
  'meter#band-intensity[hidden]': 1,
  'article#follow[hidden]': 1,
  'form#follow-form': 1,
  'input#follow-toggle[type="checkbox"][role="switch"]': 1,
  'meter#input-level': 1,
  'article#follow-warning[role="alert"][hidden] #follow-warning-text': 1,
  'article#follow-warning a[href="#session/bench"]': 1,
  '#follow-lead + .range-ends': 1,
  'article#cues[hidden]': 1,
  '#cues button[data-cue]': 4,
  'input#improvise[type="checkbox"][role="switch"][hidden]': 1,
  'input#count-in[type="checkbox"][role="switch"]': 1,
  'input#loop[type="checkbox"][role="switch"]': 1,
  '#connect button[data-connect="midi"]': 1,
  '#connect button[data-connect="ble-midi"]': 1,
  '#connect button[data-connect="hid"]': 1,
  '#connect button[data-connect="usb"]': 1,
  'button#reconnect-ble[hidden]': 1,
  'form#mapping': 1,
  'ol#raw-monitor': 1,
  'input#headphones[type="checkbox"]': 1,
  'form#take-form input[name="mode"][value="fixed"]': 1,
  'form#take-form input[name="mode"][value="follow"]': 1,
  'dl#result-detail': 1,
  'article#selftests[hidden]': 1,
  'button[data-selftest="benchmark"]': 1,
  'button[data-selftest="istft"]': 1,
  'button[data-selftest="gpu-vs-cpu"]': 1,
  'button[data-selftest="full-parity"]': 1,
  'button[data-selftest="tier-b"]': 1,
  'dialog#settings form#settings-form': 1,
  '#settings-form button[data-action="clear-cache"]': 1,
  '#settings-form button[data-action="reload"][hidden]': 1,
  'select#output-device[name="sinkId"]': 1,
  'dialog#confirm-dialog button[value="cancel"]': 1,
  'dialog#confirm-dialog button[value="ok"]': 1,
  'dialog#error-dialog #error-title': 1,
  'dialog#error-dialog #error-body': 1,
  '#library [data-placeholder]': 1,
  '#play [data-placeholder]': 1,
  '#footswitch [data-placeholder]': 1,
  '#bench [data-placeholder]': 1,
};

// Hooks for cards that are `hidden` until their owner's mount() shows them (§11.2): expected 0 once that owner has
// loaded (B2 shows the Self-tests card).
const HIDDEN_UNTIL_OWNER = {
  'article#selftests[hidden]': './ui/bench-view.js',
  // N3's mount() un-hides its three controls (§2.13); their cards (#cues, #mixer-card) stay hidden without a song.
  'input#improvise[type="checkbox"][role="switch"][hidden]': './nav/improviser.js',
  'input#intensity-follow[type="checkbox"][role="switch"][hidden]': './nav/improviser.js',
  'meter#band-intensity[hidden]': './nav/improviser.js',
};

// ---- §11.2 "Required attributes" (selector → attributes) ----
const ATTRS = [
  ['#tempo', { type: 'range', min: '50', max: '150', step: '1', value: '100' }],
  ['#position', { type: 'range', min: '0', step: '0.01', value: '0' }],
  ['#follow-lead', { type: 'range', min: '0', max: '1', step: '0.05', value: '0.6' }],
  ['#latency-offset', { type: 'number', min: '-50', max: '50', step: '1', value: '0' }],
  ['#hold-ms', { type: 'number', min: '200', max: '1000', step: '10', value: '450' }],
  ['#settings-form [name="clickVolume"]', { type: 'range', min: '0', max: '1', step: '0.05' }],
  ['#settings-form [name="defaultXfadeMs"]', { type: 'number', min: '10', max: '200', step: '10' }],
  ['#cues button[data-cue="again"]', { type: 'button', 'aria-keyshortcuts': 'PageUp' }],
  ['#cues button[data-cue="next"]', { type: 'button', 'aria-keyshortcuts': 'PageDown' }],
  ['#cues button[data-cue="vamp"]', { type: 'button', 'aria-pressed': 'false', 'aria-keyshortcuts': 'V' }],
  ['#cues button[data-cue="out"]', { type: 'button', 'aria-keyshortcuts': 'End' }],
  ['#play-pause', { 'aria-keyshortcuts': 'Space' }],
  ['#to-start', { 'aria-keyshortcuts': 'Home' }],
];

// ---- §11.2 select options and radio groups ----
const OPTIONS = [
  ['#count-in-bars', [['1'], ['2']]],
  ['#input-channel', [['0', 'Input 1'], ['1', 'Input 2'], ['sum', 'Both']]],
  ['#latency-channel', [['0', 'Input 1'], ['1', 'Input 2']]],
  ['#meter-select', [['auto'], ['3'], ['4']]],
  // Instruments round (D26): the five instruments, none disabled (checked below).
  ['#instrument', [['guitar', 'Guitar'], ['bass', 'Bass'], ['keys', 'Keys'], ['vocals', 'Vocals'], ['drums', 'Drums']]],
];
const RADIOS = [
  ['modelPolicy', ['auto', 'htdemucs6s', 'scnet4']],
  ['renderSize', ['default', '64']],
  ['vampBars', ['1', '2', '4']],
  ['nextQuantize', ['bar', 'phrase']],
];
const SETTINGS_FIELDS = ['modelPolicy', 'instrument', 'sinkId', 'clickVolume', 'renderSize', 'countInBars',
  'vampBars', 'nextQuantize', 'defaultXfadeMs', 'pauseSeparationWhilePlaying', 'debugOverlay'];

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
    }
    log(`${name}: ${Date.now() - t0} ms`);
  };

  /** Load the app on `p` and wait for all feature modules to settle. */
  const openApp = (p) => openSession(p, baseURL, 'library');
  const dialogState = (p, id) => p.evaluate((i) => {
    const d = document.getElementById(i);
    return { open: d.open, returnValue: d.returnValue, cls: document.documentElement.className };
  }, id);
  const waitClosed = (p, id) => p.waitForFunction((i) => !document.getElementById(i).open
    && !document.documentElement.classList.contains('modal-is-open'), id, { timeout: 5000 });
  const waitOpen = (p, id) => p.waitForFunction((i) => document.getElementById(i).open
    && !document.documentElement.classList.contains('modal-is-opening'), id, { timeout: 5000 });

  /** Click a view's tab and wait until the router has shown the view and focused its heading. */
  const go = (view) => selectView(page, view);
  /** Wait until the gate shows inside the Session Musician panel. */
  const waitGate = (p) => p.waitForFunction(() => {
    const gate = document.querySelector('#session-root > #gate');
    return gate && !gate.hidden && document.getElementById('gate-title').textContent !== '';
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
    const r = await page.evaluate(({ IDS, GATE_IDS, HOOKS, ATTRS, OPTIONS, RADIOS, SETTINGS_FIELDS, VIEW_OWNERS, HIDDEN_UNTIL_OWNER }) => {
      const out = { idCounts: {}, hooks: {}, attrs: [], options: [], radios: [], fields: [], templates: {} };
      for (const id of IDS) out.idCounts[id] = document.querySelectorAll(`#${CSS.escape(id)}`).length;
      const gateTpl = document.getElementById('tpl-session-gate').content;
      for (const id of GATE_IDS) out.idCounts[`${id} (in #tpl-session-gate)`] = gateTpl.querySelectorAll(`#${CSS.escape(id)}`).length;
      // ids must be unique across the whole document
      const all = new Map();
      for (const el of document.querySelectorAll('[id]')) all.set(el.id, (all.get(el.id) ?? 0) + 1);
      out.duplicates = [...all].filter(([, n]) => n > 1).map(([id]) => id);
      for (const [sel, want] of Object.entries(HOOKS)) {
        // A view's placeholder is removed by its owner's mount() once that module exists (§11.2).
        const view = /^#(\w+) \[data-placeholder\]$/.exec(sel)?.[1];
        const owner = view ? VIEW_OWNERS[view] : HIDDEN_UNTIL_OWNER[sel];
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
        const got = [...(document.querySelector(sel)?.options ?? [])].map((o) => [o.value, o.textContent.trim()]);
        const ok = got.length === want.length && want.every(([v, t], i) => got[i][0] === v && (t === undefined || got[i][1] === t));
        if (!ok) out.options.push(`${sel} options ${JSON.stringify(got)} ≠ ${JSON.stringify(want)}`);
      }
      out.instrumentDisabled = [...(document.querySelector('#instrument')?.options ?? [])].filter((o) => o.disabled).map((o) => o.value);
      const form = document.getElementById('settings-form');
      for (const [name, values] of RADIOS) {
        const got = [...form.querySelectorAll(`input[type="radio"][name="${name}"]`)].map((i) => i.value);
        if (JSON.stringify(got) !== JSON.stringify(values)) out.radios.push(`${name} radios ${JSON.stringify(got)} ≠ ${JSON.stringify(values)}`);
      }
      for (const name of SETTINGS_FIELDS) if (!form.elements.namedItem(name)) out.fields.push(name);
      // help texts and labels the contract names
      const rs = document.getElementById(form.querySelector('[name="renderSize"]').getAttribute('aria-describedby'));
      out.renderHelp = rs?.textContent.trim();
      const cib = form.elements.namedItem('countInBars');
      out.countInLabel = document.querySelector(`label[for="${cib.id}"]`)?.textContent.trim();
      out.feelLabel = document.querySelector('label[for="latency-offset"]')?.textContent.trim();
      out.rangeEnds = [...document.querySelectorAll('#follow-lead + .range-ends small')].map((s) => s.textContent.trim());
      out.mainChildren = [...document.getElementById('play-main').children].map((c) => c.id);
      out.mainIsGrid = document.getElementById('play-main').classList.contains('grid');
      out.leftCards = [...document.querySelectorAll('#play-left > article')].map((c) => c.id);
      out.rightCards = [...document.querySelectorAll('#play-right > article')].map((c) => c.id);
      // templates
      const tpl = (id) => document.getElementById(id).content;
      const job = tpl('tpl-import-job');
      out.templates.jobStages = [...job.querySelectorAll('li[data-stage]')].map((li) => li.dataset.stage);
      out.templates.jobStageParts = [...job.querySelectorAll('li[data-stage]')].every((li) => li.querySelector('label') && li.querySelector('progress'));
      out.templates.jobTitle = job.querySelectorAll('article cite[data-field="title"]').length;
      out.templates.jobCancel = job.querySelectorAll('button[data-action="cancel-import"]').length;
      const row = tpl('tpl-library-row');
      out.templates.libFields = ['title', 'length', 'tempo', 'stems', 'size'].map((f) => row.querySelectorAll(`[data-field="${f}"]`).length);
      out.templates.libTitleTh = row.querySelectorAll('th[data-field="title"]').length;
      out.templates.libActions = ['open', 'delete', 'resume'].map((a) => row.querySelectorAll(`button[data-action="${a}"]`).length);
      out.templates.section = tpl('tpl-section-item').querySelectorAll('li > button.outline.secondary[data-section][type="button"]').length;
      const mix = tpl('tpl-mixer-row');
      out.templates.mixer = [
        mix.querySelectorAll('th[data-field="name"]').length,
        mix.querySelectorAll('input[type="checkbox"][name="mute"]').length,
        mix.querySelectorAll('input[type="checkbox"][name="solo"]').length,
        mix.querySelectorAll('input[type="range"][name="vol"]').length,
        mix.querySelectorAll('input[name="vol"] + output').length,
        mix.querySelectorAll('meter').length,
      ];
      const vol = mix.querySelector('input[name="vol"]');
      out.templates.vol = [vol?.getAttribute('min'), vol?.getAttribute('max'), vol?.getAttribute('step')];
      const map = tpl('tpl-mapping-row');
      out.templates.mapping = [
        map.querySelectorAll('th[data-field="cue"]').length, map.querySelectorAll('[data-field="binding"]').length,
        map.querySelectorAll('select[name="action"]').length, map.querySelectorAll('button[data-learn]').length,
        map.querySelectorAll('button[data-clear]').length,
      ];
      out.templates.idsInside = ['tpl-import-job', 'tpl-library-row', 'tpl-section-item', 'tpl-mixer-row', 'tpl-device-row',
        'tpl-mapping-row', 'tpl-result-row', 'tpl-selftest-row'].filter((id) => tpl(id).querySelector('[id]'));
      out.commandButtonsTyped = [...document.querySelectorAll('button[commandfor]')].every((b) => b.getAttribute('type') === 'button');
      return out;
    }, { IDS, GATE_IDS, HOOKS, ATTRS, OPTIONS, RADIOS, SETTINGS_FIELDS, VIEW_OWNERS, HIDDEN_UNTIL_OWNER });

    for (const [id, n] of Object.entries(r.idCounts)) check(n === 1, `#${id} occurs ${n} times`);
    check(r.duplicates.length === 0, `duplicate ids: ${r.duplicates.join(', ')}`);
    for (const [sel, [got, want]] of Object.entries(r.hooks)) check(got === want, `${sel}: ${got} (expected ${want})`);
    for (const m of [...r.attrs, ...r.options, ...r.radios]) check(false, m);
    check(r.instrumentDisabled.length === 0, `#instrument options disabled: ${r.instrumentDisabled.join(', ')}`);
    check(r.fields.length === 0, `settings fields missing: ${r.fields.join(', ')}`);
    check(r.renderHelp === 'Applies after a reload.', `renderSize help text: ${r.renderHelp}`);
    check(r.countInLabel === 'Default count-in length', `countInBars label: ${r.countInLabel}`);
    check(r.feelLabel === 'Feel offset (ms)', `#latency-offset label: ${r.feelLabel}`);
    check(JSON.stringify(r.rangeEnds) === '["Leads","Follows"]', `range ends: ${r.rangeEnds}`);
    check(JSON.stringify(r.mainChildren) === '["play-left","play-right"]', `#play-main children: ${r.mainChildren}`);
    check(r.mainIsGrid, '#play-main is not a .grid');
    check(JSON.stringify(r.leftCards) === '["transport","cues"]', `#play-left cards: ${r.leftCards}`);
    check(JSON.stringify(r.rightCards) === '["mixer-card","follow"]', `#play-right cards: ${r.rightCards}`);
    const t = r.templates;
    check(JSON.stringify(t.jobStages) === '["hash","decode","model","separate","analyze-a","analyze-b","save"]', `job stages: ${t.jobStages}`);
    check(t.jobStageParts, 'a job stage lacks its <label> or <progress>');
    check(t.jobTitle === 1 && t.jobCancel === 1, 'job template: title or cancel button');
    check(t.libFields.every((n) => n === 1) && t.libTitleTh === 1, `library row fields: ${t.libFields}`);
    check(t.libActions.every((n) => n === 1), `library row actions: ${t.libActions}`);
    check(t.section === 1, 'section item template');
    check(t.mixer.every((n) => n === 1), `mixer row: ${t.mixer}`);
    check(JSON.stringify(t.vol) === '["-60","6","0.5"]', `mixer vol attrs: ${t.vol}`);
    check(t.mapping.every((n) => n === 1), `mapping row: ${t.mapping}`);
    check(t.idsInside.length === 0, `templates containing ids: ${t.idsInside}`);
    check(r.commandButtonsTyped, 'a commandfor button lacks type=button');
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
    // Play grid widths (rule 8 / §11.5 rule 17).
    await go('play');
    const boxes = {};
    for (const w of [1280, 900, 600]) {
      await page.setViewportSize({ width: w, height: 900 });
      boxes[w] = await page.evaluate(() => ['play-left', 'play-right'].map((id) => {
        const r = document.getElementById(id).getBoundingClientRect();
        return { x: Math.round(r.x), w: Math.round(r.width) };
      }));
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    const [l1280, r1280] = boxes[1280];
    const ratio = l1280.w / r1280.w;
    metrics.playColumnRatio1280 = Math.round(ratio * 1000) / 1000;
    metrics.playColumns = boxes;
    check(Math.abs(ratio - 1.5) < 0.02 && r1280.x > l1280.x, `#play-main at 1280 px: ${JSON.stringify(boxes[1280])} (want 3fr 2fr)`);
    const [l900, r900] = boxes[900];
    check(Math.abs(l900.w - r900.w) <= 1 && r900.x > l900.x, `#play-main at 900 px: ${JSON.stringify(boxes[900])} (want equal columns)`);
    const [l600, r600] = boxes[600];
    check(l600.x === r600.x && l600.w === r600.w, `#play-main at 600 px: ${JSON.stringify(boxes[600])} (want stacked)`);
    const nested = await page.evaluate(() => getComputedStyle(document.querySelector('#transport-settings .grid'))
      .getPropertyValue('--femto-grid-template-columns').trim());
    check(nested !== '3fr 2fr', `nested Play grid inherits 3fr 2fr: ${nested}`);
    await go('library');
  });

  // ------------------------------------------------------------------ settings dialog
  await step('settings dialog', async () => {
    const open = async () => {
      await page.click('#open-settings');
      const s = await dialogState(page, 'settings');
      await waitOpen(page, 'settings');
      return s;
    };
    const first = await open();
    check(first.open && first.cls.includes('modal-is-opening') && first.cls.includes('modal-is-open'),
      `opening: ${JSON.stringify(first)}`);
    await page.keyboard.press('Escape');
    await waitClosed(page, 'settings');
    let s = await dialogState(page, 'settings');
    check(s.returnValue === '' && !s.cls.includes('modal-is'), `Esc: ${JSON.stringify(s)}`);

    await open();
    await page.mouse.click(8, 8); // femto's dialog is the full-viewport overlay
    await waitClosed(page, 'settings');
    s = await dialogState(page, 'settings');
    check(s.returnValue === '', `overlay click: ${JSON.stringify(s)}`);

    // A click inside the card does not close it.
    await open();
    await page.click('#settings-title');
    await sleep(500);
    check((await dialogState(page, 'settings')).open, 'a click on the card closed Settings');

    // Save persists a radio setting. (Before the move this was the colour scheme, which the host theme replaced.)
    await page.check('#settings-form input[name="nextQuantize"][value="phrase"]');
    await page.click('#settings button[value="save"]');
    await waitClosed(page, 'settings');
    s = await dialogState(page, 'settings');
    const saved = await page.evaluate(() => ({
      setting: window.__session.settings.get('nextQuantize'),
      stored: JSON.parse(localStorage.getItem('session.settings.v1') ?? '{}').nextQuantize,
    }));
    check(s.returnValue === 'save', `Save returnValue ${s.returnValue}`);
    check(saved.setting === 'phrase' && saved.stored === 'phrase', `Save persisted ${JSON.stringify(saved)}`);

    // Save, reopen, Esc → nothing saved (returnValue was reset to '').
    const reopened = await open();
    check(reopened.returnValue === '', `reopen: returnValue ${reopened.returnValue} (not reset)`);
    const formSaved = await page.isChecked('#settings-form input[name="nextQuantize"][value="phrase"]');
    check(formSaved, 'reopened form does not show the saved value');
    await page.check('#settings-form input[name="nextQuantize"][value="bar"]');
    await page.fill('#settings-form [name="defaultXfadeMs"]', '120');
    await page.keyboard.press('Escape');
    await waitClosed(page, 'settings');
    s = await dialogState(page, 'settings');
    const after = await page.evaluate(() => ({
      setting: window.__session.settings.get('nextQuantize'),
      xfade: window.__session.settings.get('defaultXfadeMs'),
      stored: JSON.parse(localStorage.getItem('session.settings.v1') ?? '{}').nextQuantize,
    }));
    check(s.returnValue === '', `Esc after Save: returnValue ${JSON.stringify(s.returnValue)}`);
    check(after.setting === 'phrase' && after.xfade === 30 && after.stored === 'phrase',
      `Esc after Save saved something: ${JSON.stringify(after)}`);

    // Cancel discards; the next open shows the stored values again.
    await open();
    check(await page.isChecked('#settings-form input[name="nextQuantize"][value="phrase"]'), 'form not reloaded on open');
    check(await page.inputValue('#settings-form [name="defaultXfadeMs"]') === '30', 'xfade field not reloaded on open');
    await page.check('#settings-form input[name="nextQuantize"][value="bar"]');
    await page.click('#settings button[value="cancel"]');
    await waitClosed(page, 'settings');
    check((await page.evaluate(() => window.__session.settings.get('nextQuantize'))) === 'phrase', 'Cancel saved');

    // Enter in a number field saves.
    await open();
    await page.fill('#settings-form [name="defaultXfadeMs"]', '60');
    await page.press('#settings-form [name="defaultXfadeMs"]', 'Enter');
    await waitClosed(page, 'settings');
    check((await page.evaluate(() => window.__session.settings.get('defaultXfadeMs'))) === 60, 'Enter did not save');

    // Enter on a focused radio saves too (implicit submission would pick Cancel and lose the edit).
    await open();
    await page.check('#settings-form input[name="nextQuantize"][value="bar"]');
    await page.press('#settings-form input[name="nextQuantize"][value="bar"]', 'Enter');
    await waitClosed(page, 'settings');
    check((await page.evaluate(() => window.__session.settings.get('nextQuantize'))) === 'bar', 'Enter on a radio did not save');
    await page.evaluate(() => window.__session.settings.set('nextQuantize', 'phrase'));

    // Persistence across a reload; the reload returns to the same tab and view.
    const t0 = Date.now();
    await page.reload();
    await page.waitForFunction(() => window.__session?.ready, null, { timeout: 30000 });
    await page.evaluate(() => window.__session.ready);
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
      await waitOpen(page, 'settings');
      // The Storage <details> keeps its state between openings: open it only when it is closed.
      if (!(await page.evaluate(() => document.querySelector('#settings-form details').open))) await page.click('#settings-form details summary');
      await page.click('#settings-form button[data-action="clear-cache"]');
      await waitOpen(page, 'confirm-dialog');
      return page.evaluate(() => ({
        settingsOpen: document.getElementById('settings').open,
        focus: document.activeElement?.getAttribute('value'),
        title: document.getElementById('confirm-title').textContent,
      }));
    };
    const first = await clear();
    check(!first.settingsOpen, 'Settings still open behind the confirmation');
    check(first.focus === 'cancel', `danger confirmation focuses ${first.focus}, not Cancel`);
    check(first.title === 'Clear the stem cache?', `confirmation title ${first.title}`);
    await page.keyboard.press('Escape');
    await waitClosed(page, 'confirm-dialog');
    check((await page.evaluate(() => window.__calls.length)) === 0, 'Esc on the confirmation still cleared');
    await clear();
    await page.click('#confirm-dialog button[value="ok"]');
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
    await page.click('#confirm-dialog button[value="ok"]');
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
      for (const b of document.querySelectorAll('#alerts button[data-action="dismiss-alert"]')) b.click();
    });
    await page.evaluate(() => {
      Object.assign(window.__session.services, window.__realServices);
      for (const [k, v] of Object.entries(window.__realServices)) if (v === undefined) delete window.__session.services[k];
    });
    await waitClosed(page, 'confirm-dialog');
  });

  // ------------------------------------------------------------------ settings: a reload-only setting
  await step('settings: reload-only setting', async () => {
    const reloadHidden = () => page.evaluate(() => document.querySelector('#settings-form button[data-action="reload"]').hidden);
    await page.click('#open-settings');
    await waitOpen(page, 'settings');
    check(await reloadHidden(), 'Reload now shows before anything changed');
    await page.check('#settings-form input[name="renderSize"][value="64"]');
    await page.click('#settings button[value="save"]');
    await waitOpen(page, 'confirm-dialog');
    const offer = await page.evaluate(() => [document.getElementById('confirm-title').textContent,
      document.querySelector('#confirm-dialog button[value="ok"]').textContent]);
    check(JSON.stringify(offer) === '["Reload Session now?","Reload now"]', `reload offer ${offer}`);
    check((await page.evaluate(() => window.__session.settings.get('renderSize'))) === 64, 'renderSize not saved as 64');
    await page.click('#confirm-dialog button[value="cancel"]'); // "Later"
    await waitClosed(page, 'confirm-dialog');
    await page.click('#open-settings');
    await waitOpen(page, 'settings');
    check(!(await reloadHidden()), 'Reload now hidden while a reload is pending');
    await page.check('#settings-form input[name="renderSize"][value="default"]');
    await page.click('#settings button[value="save"]');
    await waitClosed(page, 'settings');
    const after = await page.evaluate(() => ({
      size: window.__session.settings.get('renderSize'),
      confirm: document.getElementById('confirm-dialog').open,
      hidden: document.querySelector('#settings-form button[data-action="reload"]').hidden,
    }));
    check(after.size === 'default' && !after.confirm && after.hidden, `back to default: ${JSON.stringify(after)}`);
  });

  // ------------------------------------------------------------------ confirmDialog
  await step('confirmDialog', async () => {
    const ask = async (name) => {
      await page.evaluate((n) => import('/js/ui/modal.js').then((m) => {
        window[n] = m.confirmDialog({ title: `Title ${n}`, body: `Body ${n}`, confirmLabel: 'Do it' });
      }), name);
      await waitOpen(page, 'confirm-dialog');
      const texts = await page.evaluate(() => [document.getElementById('confirm-title').textContent,
        document.getElementById('confirm-body').textContent, document.querySelector('#confirm-dialog button[value="ok"]').textContent]);
      check(JSON.stringify(texts) === JSON.stringify([`Title ${name}`, `Body ${name}`, 'Do it']), `confirm texts ${texts}`);
    };
    // Settled value of a confirmDialog promise, or 'pending' if it has not settled within 5 s.
    const result = (name) => page.evaluate((n) => Promise.race([window[n], new Promise((r) => setTimeout(() => r('pending'), 5000))]), name);

    await ask('c1');
    await page.keyboard.press('Escape');
    check(await result('c1') === false, 'Esc did not resolve false');

    await ask('c2');
    await page.click('#confirm-dialog button[value="ok"]');
    check(await result('c2') === true, 'OK did not resolve true');
    check((await dialogState(page, 'confirm-dialog')).returnValue === 'ok', 'OK returnValue');

    await ask('c3');
    check((await dialogState(page, 'confirm-dialog')).returnValue === '', 'returnValue not reset on open');
    await page.keyboard.press('Escape');
    check(await result('c3') === false, 'OK, then a second dialog closed with Esc did not resolve false');

    await ask('c4');
    await page.click('#confirm-dialog button[value="cancel"]');
    check(await result('c4') === false, 'Cancel did not resolve false');

    await ask('c5');
    await page.mouse.click(8, 8);
    check(await result('c5') === false, 'overlay click did not resolve false');
    await waitClosed(page, 'confirm-dialog');

    // Modals never nest: confirm opened while Settings is open closes Settings first.
    await page.click('#open-settings');
    await waitOpen(page, 'settings');
    await ask('c6');
    const both = await page.evaluate(() => [document.getElementById('settings').open, document.getElementById('confirm-dialog').open]);
    check(JSON.stringify(both) === '[false,true]', `nested modals: settings/confirm open = ${both}`);
    await page.click('#confirm-dialog button[value="ok"]');
    check(await result('c6') === true, 'c6');
    await waitClosed(page, 'confirm-dialog');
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
    await waitClosed(page, 'settings');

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
      await waitClosed(page, 'settings');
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
    await page.evaluate(() => { document.getElementById('transport').hidden = false; });
    await page.evaluate(() => { document.getElementById('tempo').value = '120'; });
    await page.focus('#tempo');
    await page.keyboard.press('Home');
    await sleep(100);
    const tempo = await page.inputValue('#tempo');
    const c4 = await cmds();
    check(tempo === '50', `Home on #tempo left value ${tempo} (expected the browser to move it to 50)`);
    check(c4.length === 0, `Home on a focused range emitted ${c4}`);
    metrics.homeOnRangeValue = Number(tempo);
    // Space on a focused checkbox toggles it and emits nothing; [ on the range is still a shortcut.
    await page.focus('#count-in');
    const before = await page.isChecked('#count-in');
    await page.keyboard.press('Space');
    check(await page.isChecked('#count-in') !== before, 'Space did not toggle the focused checkbox');
    await page.focus('#tempo');
    await page.keyboard.press('BracketLeft');
    const c5 = await cmds();
    check(JSON.stringify(c5) === '["tempo-down"]', `keys on focused controls: ${JSON.stringify(c5)}`);
    await page.evaluate(() => {
      const t = document.getElementById('tempo');
      t.value = '100';
      document.getElementById('count-in').checked = false;
      document.getElementById('transport').hidden = true;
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
    await waitOpen(page, 'settings');
    await page.keyboard.press('KeyL');
    check((await cmds()).length === 0, 'a shortcut fired with Settings open');
    await page.keyboard.press('Escape');
    await waitClosed(page, 'settings');
  });

  // ------------------------------------------------------------------ errors
  await step('errors', async () => {
    await page.evaluate(() => {
      const bus = window.__session.bus;
      const fire = (d) => bus.dispatchEvent(new CustomEvent('error', { detail: d }));
      fire({ message: 'Spec alert one', fatal: false });
      fire({ message: 'Spec alert one', fatal: false });
      fire({ message: 'Spec alert two', detail: 'stack here', fatal: false });
    });
    const alerts = await page.evaluate(() => [...document.querySelectorAll('#alerts > article[role="alert"]')]
      .map((a) => a.textContent.replace(/\s+/g, ' ').trim()));
    check(alerts.length === 2 && alerts[0].startsWith('Spec alert two') && /Spec alert one \(2×\)/.test(alerts[1]),
      `alerts: ${JSON.stringify(alerts)}`);
    await page.click('#alerts button[data-action="dismiss-alert"]');
    await page.click('#alerts button[data-action="dismiss-alert"]');
    check(await page.locator('#alerts > article').count() === 0, 'alerts not dismissed');

    await page.evaluate(() => window.__session.bus.dispatchEvent(new CustomEvent('error', {
      detail: { message: 'Spec fatal', detail: new Error('inner'), fatal: true } })));
    await waitOpen(page, 'error-dialog');
    const body = await page.evaluate(() => [document.getElementById('error-title').textContent, document.getElementById('error-body').textContent]);
    check(body[1] === 'Spec fatal', `error dialog body: ${body}`);
    await page.click('#error-dialog button[value="close"]');
    await waitClosed(page, 'error-dialog');
  });

  // ------------------------------------------------------------------ missing vs broken features
  await step('feature modules', async () => {
    const r = await page.evaluate(async () => {
      const { FEATURES, VIEW_OWNERS } = await import('/js/features.js');
      const status = window.__session.features;
      const heads = {};
      for (const f of FEATURES) {
        heads[f] = (await fetch(new URL(f, new URL('/js/app.js', location.href)), { method: 'HEAD', cache: 'no-store' })).status;
      }
      const placeholders = Object.fromEntries(Object.entries(VIEW_OWNERS)
        .map(([view, owner]) => [view, { owner: status[owner], placeholder: Boolean(document.querySelector(`#${view} [data-placeholder]`)) }]));
      return { FEATURES, status, heads, placeholders, services: Object.keys(window.__session.services) };
    });
    check(Object.keys(r.status).length === 18, `feature statuses: ${Object.keys(r.status).length}`);
    for (const f of r.FEATURES) {
      const st = r.status[f];
      check(st === 'missing' || st === 'loaded', `${f} is ${st}`);
      if (st === 'missing') check(r.heads[f] === 404, `${f} missing but HEAD ${r.heads[f]}`);
      if (st === 'loaded') check(r.heads[f] === 200, `${f} loaded but HEAD ${r.heads[f]}`);
    }
    for (const [view, v] of Object.entries(r.placeholders)) {
      if (v.owner === 'missing') check(v.placeholder, `#${view}: owner missing but its placeholder is gone`);
    }
    metrics.featuresMissing = Object.values(r.status).filter((s) => s === 'missing').length;
    metrics.featuresLoaded = Object.values(r.status).filter((s) => s === 'loaded').length;
    log(`features: ${JSON.stringify(r.status)}; services: ${r.services}`);
  });

  // ------------------------------------------------------------------ broken versus missing (own browser)
  // Feature modules are served through page.route: one whose install throws, one with a syntax error, one
  // answering 500, one whose mount throws, and one that works. Broken ones must log console.error and
  // raise EV.ERROR alerts; the working one must install before any mount runs. This runs in its own
  // browser with its own console check, because broken modules log errors on purpose.
  await step('feature modules: broken versus missing', async () => {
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
      '/js/ui/cues-view.js': js("export function mount() { throw new Error('spec: mount failed'); }"),
      '/js/ui/footswitch-view.js': js(`
        export function install(ctx) { (window.__order ??= []).push('install'); ctx.services.specProbe = true; }
        export function mount() {
          (window.__order ??= []).push('mount');
          document.querySelector('#footswitch [data-placeholder]')?.remove();
        }`),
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
      alerts: [...document.querySelectorAll('#alerts > article[role="alert"]')].map((a) => a.querySelector('p').textContent),
      footswitchPlaceholder: Boolean(document.querySelector('#footswitch [data-placeholder]')),
      benchPlaceholder: Boolean(document.querySelector('#bench [data-placeholder]')),
    }));
    const want = {
      './bench/takes.js': 'broken', './nav/improviser.js': 'broken', './ui/bench-view.js': 'broken',
      './ui/cues-view.js': 'broken', './ui/footswitch-view.js': 'loaded',
    };
    for (const [f, st] of Object.entries(want)) check(r.status[f] === st, `${f}: ${r.status[f]} (expected ${st})`);
    check(JSON.stringify(r.order) === '["install","mount"]' && r.probe, `good module: order ${JSON.stringify(r.order)}, probe ${r.probe}`);
    check(!r.footswitchPlaceholder, 'the working view module did not remove its placeholder');
    check(r.benchPlaceholder, 'a broken view lost its placeholder');
    const phases = ['takes.js, install', 'improviser.js, import', 'bench-view.js, import', 'cues-view.js, mount'];
    for (const ph of phases) check(r.alerts.some((a) => a.includes(ph)), `no EV.ERROR alert for ${ph}: ${JSON.stringify(r.alerts)}`);
    check(r.alerts.length === 4, `alerts: ${JSON.stringify(r.alerts)}`);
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
    check(brokenLogs === 4, `console.error for broken features: ${brokenLogs} (expected 4)`);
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
