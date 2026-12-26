// Unit tests for shell: node --test test/unit/shell.test.mjs
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { DEFAULT_SETTINGS, LS } from '../../js/contracts/constants.js';
import { EV, COMMANDS, on } from '../../js/contracts/events.js';
import { FEATURES } from '../../js/features.js';
import { createStore } from '../../js/state/store.js';
import { createSettings, mergeSettings, normalizeSetting } from '../../js/state/settings.js';
import { fmtTime, fmtIsoDuration, fmtDb, fmtBytes, fmtBpm, fmtPct, barBeat } from '../../js/ui/format.js';
import { showStorage } from '../../js/ui/storage-meter.js';
import { createAnnouncer } from '../../js/ui/announcer.js';
import { commandForKey, installShortcuts, isEditableTarget, usesKeyNatively, shouldIgnore } from '../../js/ui/shortcuts.js';
import { dialogOpen, inPopup, innerTarget } from '../../js/ui/key-target.js';
import { deviceChoice, noteError, reportText } from '../../js/ui/device-report.js';
import { normalizeError } from '../../js/ui/errors.js';
import { readDevice, setDevice, setDeviceOverride } from '../../shared/device.js';
import { VIEWS, currentView, onViewChange, route as routeTo, startRouter, viewVisible } from '../../js/ui/router.js';
import { onSessionTab, sessionActive } from '../../js/ui/host-tab.js';
import { SESSION_VIEWS, initTabs, route as hostRoute } from '../../tabs.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MINUS = '−';
const tick = () => new Promise((r) => setTimeout(r, 0));

/** A Map-backed localStorage stand-in. */
function memoryStorage(initial = {}) {
  const m = new Map(Object.entries(initial));
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: (k) => { m.delete(k); },
    map: m,
  };
}

// =============================================================================================
describe('module purity', () => {
  test('shell modules import in Node with DOM globals trapped (no window/document/navigator at import)', () => {
    const modules = [
      'js/features.js', 'js/state/store.js', 'js/state/settings.js', 'js/ui/format.js', 'js/ui/announcer.js',
      'js/ui/shortcuts.js', 'js/ui/router.js', 'js/ui/modal.js', 'js/ui/errors.js', 'js/ui/device-report.js', 'js/ui/settings-view.js',
      'js/ui/storage-meter.js',
      'js/ui/token-color.js', 'js/ui/host-tab.js', 'js/ui/key-target.js', 'js/ui/leave.js', 'js/ui/wa.js', 'js/ui/wake-lock.js',
    ];
    const trapped = ['window', 'document', 'navigator', 'location', 'localStorage', 'sessionStorage', 'self',
      'AudioContext', 'OfflineAudioContext', 'AudioWorkletNode', 'matchMedia', 'innerWidth', 'addEventListener'];
    const urls = modules.map((m) => new URL(m, `file://${ROOT}/`).href);
    const code = `
      for (const name of ${JSON.stringify(trapped)}) {
        Object.defineProperty(globalThis, name, { configurable: true, get() { throw new Error('touched ' + name + ' at import time'); } });
      }
      const out = [];
      for (const u of ${JSON.stringify(urls)}) { const m = await import(u); out.push(Object.keys(m).length); }
      process.stdout.write(JSON.stringify(out));
    `;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
    assert.equal(r.status, 0, r.stderr);
    const counts = JSON.parse(r.stdout);
    assert.equal(counts.length, modules.length);
    assert.ok(counts.every((n) => n > 0), 'every module has exports');
  });
});

// =============================================================================================
describe('router on the host tab owner', () => {
  const STATIC_TITLE = 'Equalization Rocks! · Session Musician, Signal Chain and Mixer';
  const LABEL = { library: 'Songs', play: 'Play', footswitch: 'Footswitch', bench: 'Test bench' };

  /** A fake page: the host tab group, the nested group, four sections and their headings. */
  function fakePage(hash) {
    const listeners = { win: {}, tabs: {}, views: {} };
    const add = (bag) => (type, fn) => { (bag[type] ??= []).push(fn); };
    const writes = [];
    const focused = [];
    const location = { hash };
    const win = {
      location,
      history: { state: null, replaceState(_s, _u, url) { writes.push(url); location.hash = url; } },
      addEventListener: add(listeners.win),
    };
    const sessionTab = { localName: 'wa-tab' };
    const tabsEl = { active: '', setAttribute() {}, addEventListener: add(listeners.tabs) };
    const sessionViews = { active: '', updateComplete: Promise.resolve(true), addEventListener: add(listeners.views), querySelectorAll: () => [] };
    const els = { tabs: tabsEl, 'session-views': sessionViews };
    for (const id of SESSION_VIEWS) {
      els[id] = { id, hidden: id !== 'library' };
      els[`${id}-title`] = { textContent: ` ${LABEL[id]} `, focus: () => focused.push(id) };
    }
    const body = {};
    const doc = {
      title: STATIC_TITLE, body, activeElement: body,
      getElementById: (id) => els[id] ?? null,
      querySelector: (sel) => (sel === '#tabs > wa-tab[panel="session"]' ? sessionTab : null),
    };
    return {
      doc, win, els, writes, focused, sessionTab, sessionViews, tabsEl,
      shown: () => SESSION_VIEWS.filter((id) => !els[id].hidden),
      go(next) { location.hash = next; for (const fn of listeners.win.hashchange ?? []) fn({}); },
      pickTab(name) { tabsEl.active = name; for (const fn of listeners.tabs['wa-tab-show'] ?? []) fn({ target: tabsEl, detail: { name } }); },
      pickView(name, target = sessionViews) { for (const fn of listeners.views['wa-tab-show'] ?? []) fn({ target, detail: { name } }); },
    };
  }
  /** Long enough for the router's "panel rendered, one frame later" focus move. */
  const settle = async () => { for (let i = 0; i < 4; i++) await tick(); };

  test('VIEWS is the host list', () => {
    assert.equal(VIEWS, SESSION_VIEWS);
    assert.deepEqual([...VIEWS], ['library', 'play', 'footswitch', 'bench']);
  });

  test('views follow the route; only the showing view of the selected tab is un-hidden', async () => {
    const page = fakePage('');
    const saved = ['document', 'requestAnimationFrame', 'ResizeObserver'].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]);
    Object.defineProperty(globalThis, 'document', { configurable: true, value: page.doc });
    Object.defineProperty(globalThis, 'requestAnimationFrame', { configurable: true, value: (fn) => setTimeout(fn, 0) });
    Object.defineProperty(globalThis, 'ResizeObserver', { configurable: true, value: class { observe() {} } });
    try {
      assert.equal(currentView(), null);
      assert.equal(viewVisible('library'), false);
      initTabs(page.doc, page.win);
      const bus = new EventTarget();
      let kicks = 0;
      onViewChange(() => { kicks++; });
      const tabChanges = [];
      onSessionTab((active) => tabChanges.push(active));
      startRouter({ bus });

      // Load on the empty hash: the default view, no focus move, nothing written.
      await settle();
      assert.deepEqual(page.shown(), ['library']);
      assert.equal(currentView(), 'library');
      assert.equal(page.sessionViews.active, 'library');
      assert.ok(viewVisible('library') && !viewVisible('play'));
      assert.deepEqual(page.focused, []);
      assert.deepEqual(page.writes, []);
      assert.equal(page.doc.title, STATIC_TITLE);
      assert.equal(kicks, 1);
      assert.deepEqual(tabChanges, [], 'onSessionTab is not called on joining');

      // A song opens: the default view becomes Play, and our own `active = 'play'` (echoed by the group) writes no hash.
      bus.dispatchEvent(new Event(EV.SONG_OPENED));
      assert.deepEqual(page.shown(), ['play']);
      assert.equal(page.sessionViews.active, 'play');
      page.pickView('play');
      assert.deepEqual(page.writes, []);
      assert.deepEqual(hostRoute(), { tab: 'session', sub: null });
      await settle();
      assert.deepEqual(page.focused, [], 'following the song moves no focus');

      // The user picks a nested tab: hash, title and focus follow; no history entry (replaceState only).
      page.sessionViews.active = 'bench';
      page.pickView('bench');
      assert.deepEqual(page.writes, ['#session/bench']);
      assert.deepEqual(page.shown(), ['bench']);
      assert.equal(page.doc.title, 'Test bench · Session Musician · Equalization Rocks!');
      await settle();
      assert.deepEqual(page.focused, ['bench']);
      // An event of some other tab group that bubbles through is not ours.
      page.pickView('library', {});
      assert.deepEqual(page.shown(), ['bench']);

      // With a view in the route the song events change nothing.
      bus.dispatchEvent(new Event(EV.SONG_CLOSED));
      assert.deepEqual(page.shown(), ['bench']);

      // route(): code navigation, focus on the heading.
      routeTo('play');
      assert.deepEqual(page.writes, ['#session/bench', '#session/play']);
      assert.deepEqual(page.shown(), ['play']);
      assert.equal(page.sessionViews.active, 'play');
      await settle();
      assert.deepEqual(page.focused, ['bench', 'play']);
      assert.throws(() => routeTo('nope'), TypeError);
      assert.throws(() => routeTo('mixer'), TypeError);

      // Leaving the tab hides all four sections; the showing view is kept for the return.
      const before = kicks;
      page.pickTab('mixer');
      assert.deepEqual(page.shown(), []);
      assert.equal(sessionActive(), false);
      assert.equal(viewVisible('play'), false);
      assert.equal(currentView(), 'play');
      assert.equal(kicks, before + 1);
      assert.deepEqual(tabChanges, [false]);
      await settle();
      assert.deepEqual(page.focused, ['bench', 'play'], 'a host tab keeps focus on the tab');

      page.pickTab('session');
      assert.deepEqual(page.shown(), ['play']);
      assert.deepEqual(hostRoute(), { tab: 'session', sub: 'play' });
      assert.deepEqual(tabChanges, [false, true]);
      await settle();
      assert.deepEqual(page.focused, ['bench', 'play', 'play']);

      // Back to the landing URL: the default view (no song is open now), the hash stays empty, the static title returns.
      page.go('');
      assert.deepEqual(page.shown(), ['library']);
      assert.equal(page.win.location.hash, '');
      assert.equal(page.doc.title, STATIC_TITLE);
      await settle();
      assert.equal(page.focused.at(-1), 'library');

      // A foreign hash (the skip link) changes nothing.
      const n = page.focused.length;
      page.go('#main-content');
      await settle();
      assert.deepEqual(page.shown(), ['library']);
      assert.equal(page.focused.length, n);

      // A router that joins after a tab pick (the page opened on another tab) focuses the heading on its first
      // call, unless the user has moved focus elsewhere while Session was loading.
      page.pickTab('mixer');
      page.pickTab('session');
      await settle();
      const late = async (activeElement) => {
        page.doc.activeElement = activeElement;
        page.focused.length = 0;
        const fresh = await import(`../../js/ui/router.js?late=${Math.random()}`);
        fresh.startRouter({});
        await settle();
        return [...page.focused];
      };
      assert.deepEqual(await late(page.sessionTab), ['library']);
      assert.deepEqual(await late(page.doc.body), ['library']);
      assert.deepEqual(await late(null), ['library']);
      assert.deepEqual(await late({ localName: 'input' }), []);
    } finally {
      for (const [k, d] of saved) {
        if (d) Object.defineProperty(globalThis, k, d);
        else delete globalThis[k];
      }
    }
  });
});

// =============================================================================================
describe('FEATURES', () => {
  // The core modules; others may stand between them.
  const CORE = [
    './storage/song-store.js', './import/pipeline.js', './play/session.js', './input/footswitch-service.js',
    './nav/cue-router.js', './audio/input-service.js', './follow/follow-service.js', './nav/improviser.js',
    './bench/calibration-flow.js', './bench/takes.js', './ui/library-view.js', './ui/play-view.js',
    './ui/mixer-view.js', './ui/grid-tools.js', './ui/follow-view.js', './ui/cues-view.js',
    './ui/footswitch-view.js', './ui/bench-view.js',
  ];

  test('has no duplicates', () => {
    assert.equal(new Set(FEATURES).size, FEATURES.length);
  });

  test('holds the 18 core modules of §2.1 in this order, relative to js/', () => {
    assert.deepEqual(FEATURES.filter((f) => CORE.includes(f)), CORE);
    for (const f of FEATURES) assert.match(f, /^\.\/[a-z]+\/[a-z-]+\.js$/);
    assert.ok(Object.isFrozen(FEATURES));
  });
});

// =============================================================================================
describe('store', () => {
  test('get/set on dot paths, root and missing paths', () => {
    const s = createStore({ transport: { state: 'stopped', x: 0 }, library: [] });
    assert.equal(s.get('transport.state'), 'stopped');
    assert.deepEqual(s.get('library'), []);
    assert.equal(s.get('nope.deeper'), undefined);
    s.set('transport.state', 'playing');
    assert.equal(s.get('transport.state'), 'playing');
    assert.equal(s.get('transport.x'), 0);
    s.set('a.b.c', 3); // intermediate objects are created
    assert.deepEqual(s.get('a'), { b: { c: 3 } });
    assert.equal(s.get().transport.state, 'playing');
    assert.equal(s.get('').a.b.c, 3);
    assert.throws(() => s.get('a..b'), TypeError);
    assert.throws(() => s.set(5, 1), TypeError);
  });

  test('copy-on-write: old references are untouched, untouched branches are shared', () => {
    const s = createStore({ transport: { state: 'stopped' }, mix: { drums: { mute: false } } });
    const t0 = s.get('transport');
    const mix0 = s.get('mix');
    s.set('transport.state', 'playing');
    assert.equal(t0.state, 'stopped');
    assert.notEqual(s.get('transport'), t0);
    assert.equal(s.get('mix'), mix0);
  });

  test('update(path, fn) passes the old value', () => {
    const s = createStore({ n: 1 });
    s.update('n', (v) => v + 41);
    assert.equal(s.get('n'), 42);
    assert.throws(() => s.update('n', 5), TypeError);
  });

  test('subscribe fires on the path and its ancestors, not at subscribe time', async () => {
    const s = createStore({ transport: { state: 'stopped', x: 0 }, mix: {} });
    const calls = [];
    s.subscribe('transport.state', (v, p) => calls.push(['transport.state', v, p]));
    s.subscribe('transport', (v) => calls.push(['transport', v.state]));
    s.subscribe('', (v) => calls.push(['root', v.transport.state]));
    s.subscribe('transport.x', (v) => calls.push(['transport.x', v]));
    s.subscribe('mix', () => calls.push(['mix']));
    assert.deepEqual(calls, []);
    s.set('transport.state', 'playing');
    assert.deepEqual(calls, [], 'not synchronous');
    await tick();
    assert.deepEqual(calls.sort(), [
      ['root', 'playing'], ['transport', 'playing'], ['transport.state', 'playing', 'transport.state'],
    ].sort());
  });

  test('microtask batching: several writes, one call per subscriber with the final value', async () => {
    const s = createStore({ transport: { state: 'stopped', x: 0 } });
    const seen = [];
    s.subscribe('transport', (v) => seen.push({ ...v }));
    s.set('transport.x', 1);
    s.set('transport.x', 2);
    s.set('transport.state', 'playing');
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(seen, [{ state: 'playing', x: 2 }]);
    s.set('transport.x', 3);
    await tick();
    assert.equal(seen.length, 2);
  });

  test('replacing an ancestor notifies descendants only when their value changed', async () => {
    const s = createStore({ transport: { state: 'stopped', x: 0 } });
    const state = [];
    const x = [];
    s.subscribe('transport.state', (v) => state.push(v));
    s.subscribe('transport.x', (v) => x.push(v));
    s.set('transport', { state: 'stopped', x: 5 });
    await tick();
    assert.deepEqual(state, []);
    assert.deepEqual(x, [5]);
  });

  test('a write of the same value still notifies the path (in-place mutation then set)', async () => {
    const imports = {};
    const s = createStore({ imports });
    let n = 0;
    s.subscribe('imports', () => n++);
    imports.job1 = { stage: 'hash' };
    s.set('imports', imports);
    await tick();
    assert.equal(n, 1);
  });

  test('unsubscribe stops calls; a throwing subscriber does not stop the others', async () => {
    const s = createStore({ a: 1 });
    const seen = [];
    const off = s.subscribe('a', (v) => seen.push(v));
    const origReport = globalThis.reportError;
    const reported = [];
    globalThis.reportError = (e) => reported.push(e);
    try {
      s.subscribe('a', () => { throw new Error('boom'); });
      s.subscribe('a', (v) => seen.push(`second ${v}`));
      s.set('a', 2);
      await tick();
      off();
      s.set('a', 3);
      await tick();
    } finally {
      if (origReport === undefined) delete globalThis.reportError;
      else globalThis.reportError = origReport;
    }
    assert.deepEqual(seen, [2, 'second 2', 'second 3']);
    assert.equal(reported.length, 2);
  });

  test('writes made by a subscriber are delivered in a later batch', async () => {
    const s = createStore({ a: 0, b: 0 });
    const b = [];
    s.subscribe('a', (v) => s.set('b', v * 10));
    s.subscribe('b', (v) => b.push(v));
    s.set('a', 4);
    await tick();
    await tick();
    assert.deepEqual(b, [40]);
  });
});

// =============================================================================================
describe('format.js', () => {
  test('fmtTime', () => {
    assert.equal(fmtTime(62.5), '1:02.5');
    assert.equal(fmtTime(0), '0:00.0');
    assert.equal(fmtTime(59.96), '1:00.0');
    assert.equal(fmtTime(222.44), '3:42.4');
    assert.equal(fmtTime(30, 0), '0:30');
    assert.equal(fmtTime(-1), `${MINUS}0:01.0`);
    assert.equal(fmtTime(-0.01), '0:00.0');
    assert.equal(fmtTime(NaN), '—');
    assert.equal(fmtTime(605.125, 2), '10:05.13');
  });

  test('fmtIsoDuration', () => {
    assert.equal(fmtIsoDuration(62.5), 'PT1M2.5S');
    assert.equal(fmtIsoDuration(222), 'PT3M42S');
    assert.equal(fmtIsoDuration(0), 'PT0S');
    assert.equal(fmtIsoDuration(120), 'PT2M');
    assert.equal(fmtIsoDuration(3725.25), 'PT1H2M5.25S');
    assert.equal(fmtIsoDuration(0.0004), 'PT0S');
    assert.equal(fmtIsoDuration(Infinity), 'PT0S');
  });

  test('barBeat takes 0-based bar and beat and shows them 1-based', () => {
    assert.equal(barBeat(11, 2), 'Bar 12.3');
    assert.equal(barBeat(0, 0), 'Bar 1.1');
    assert.equal(barBeat(11), 'Bar 12');
    assert.equal(barBeat(-1, 2), 'Pickup.3');
    assert.equal(barBeat(NaN, 1), '—');
  });

  test('fmtDb', () => {
    assert.equal(fmtDb(-12), `${MINUS}12.0 dB`);
    assert.equal(fmtDb(3), '+3.0 dB');
    assert.equal(fmtDb(0), '0.0 dB');
    assert.equal(fmtDb(-0.04), '0.0 dB');
    assert.equal(fmtDb(-0.5), `${MINUS}0.5 dB`);
    assert.equal(fmtDb(-Infinity), `${MINUS}∞ dB`);
    assert.equal(fmtDb(-60, { unit: 'dBFS', decimals: 0 }), `${MINUS}60 dBFS`);
    assert.equal(fmtDb(NaN), '— dB');
  });

  test('fmtBytes (decimal units)', () => {
    assert.equal(fmtBytes(0), '0 B');
    assert.equal(fmtBytes(512), '512 B');
    assert.equal(fmtBytes(23896), '24 KB');
    assert.equal(fmtBytes(1574039), '1.6 MB');
    assert.equal(fmtBytes(216370774), '216 MB');
    assert.equal(fmtBytes(412000000), '412 MB');
    assert.equal(fmtBytes(1.2e9), '1.2 GB');
    assert.equal(fmtBytes(64e9), '64 GB');
    assert.equal(fmtBytes(999999), '1.0 MB');
    assert.equal(fmtBytes(-1), '—');
  });

  test('fmtBpm and fmtPct', () => {
    assert.equal(fmtBpm(118.46), '118.5 BPM');
    assert.equal(fmtBpm(120, 0), '120 BPM');
    assert.equal(fmtBpm(null), '—');
    assert.equal(fmtPct(0.82), '82%');
    assert.equal(fmtPct(1), '100%');
    assert.equal(fmtPct(0.825, 1), '82.5%');
    assert.equal(fmtPct(-0.001), '0%');
    assert.equal(fmtPct(undefined), '—');
  });
});

// =============================================================================================
describe('settings', () => {
  test('defaults when nothing is stored; the snapshot is a copy', () => {
    const storage = memoryStorage();
    const s = createSettings({ storage });
    assert.deepEqual(s.snapshot(), { ...DEFAULT_SETTINGS });
    const snap = s.snapshot();
    snap.clickVolume = 0;
    assert.equal(s.get('clickVolume'), DEFAULT_SETTINGS.clickVolume);
  });

  test('stored values merge over the defaults; unknown keys and bad values are dropped', () => {
    const stored = { colorScheme: 'dark', vampBars: 4, clickVolume: 2, modelPolicy: 'bogus', extra: 1, renderSize: 64, countInBars: '2' };
    const s = createSettings({ storage: memoryStorage({ [LS.settings]: JSON.stringify(stored) }) });
    const v = s.snapshot();
    assert.equal('colorScheme' in v, false, 'the retired colour scheme of a stored Session is dropped');
    assert.equal(v.vampBars, 4);
    assert.equal(v.renderSize, 64);
    assert.equal(v.countInBars, 2, 'numeric strings are accepted for number settings');
    assert.equal(v.clickVolume, DEFAULT_SETTINGS.clickVolume, 'out-of-range value dropped');
    assert.equal(v.modelPolicy, 'auto', 'unknown enum value dropped');
    assert.equal('extra' in v, false);
    assert.deepEqual(Object.keys(v).sort(), Object.keys(DEFAULT_SETTINGS).sort());
    assert.deepEqual(mergeSettings(stored), v);
  });

  test('unreadable stored JSON falls back to the defaults', (t) => {
    t.mock.method(console, 'warn', () => {});
    const s = createSettings({ storage: memoryStorage({ [LS.settings]: '{oops' }) });
    assert.deepEqual(s.snapshot(), { ...DEFAULT_SETTINGS });
  });

  test('set persists, and notifies subscribers once per change', () => {
    const storage = memoryStorage();
    const s = createSettings({ storage });
    const seen = [];
    const xfades = [];
    const off = s.subscribe('vampBars', (v) => seen.push(v));
    s.subscribe('defaultXfadeMs', (v) => xfades.push(v));
    s.set('vampBars', 4);
    s.set('vampBars', 4); // no change: no call
    s.set('defaultXfadeMs', '60');
    off();
    s.set('vampBars', 1);
    assert.deepEqual(seen, [4]);
    assert.deepEqual(xfades, [60]);
    const persisted = JSON.parse(storage.getItem(LS.settings));
    assert.equal(persisted.vampBars, 1);
    assert.equal(persisted.defaultXfadeMs, 60);
    // a new instance on the same storage reads the saved values
    const again = createSettings({ storage });
    assert.equal(again.get('vampBars'), 1);
    assert.equal(again.get('defaultXfadeMs'), 60);
  });

  test('unknown keys and invalid values throw', () => {
    const s = createSettings({ storage: memoryStorage() });
    assert.throws(() => s.set('nope', 1), TypeError);
    assert.throws(() => s.get('nope'), TypeError);
    assert.throws(() => s.set('vampBars', 3), TypeError);
    assert.throws(() => s.set('countIn', 'yes'), TypeError);
    assert.throws(() => s.set('defaultXfadeMs', 5), TypeError);
    assert.throws(() => s.subscribe('nope', () => {}), TypeError);
    assert.equal(normalizeSetting('renderSize', '64'), 64);
    assert.equal(normalizeSetting('renderSize', 'default'), 'default');
    assert.equal(normalizeSetting('renderSize', 128), undefined);
    assert.equal(normalizeSetting('audioBuffer', 'steady'), 'steady');
    assert.equal(normalizeSetting('audioBuffer', 'slow'), undefined);
  });

  test('instrument: stored values are validated, set() throws on an unknown instrument', () => {
    const stored = (v) => createSettings({ storage: memoryStorage({ [LS.settings]: JSON.stringify({ instrument: v }) }) }).get('instrument');
    for (const v of ['banjo', '', 'Bass', 'piano', 'other', 'guitar ', 3, null]) assert.equal(stored(v), 'guitar', `stored ${JSON.stringify(v)}`);
    for (const i of ['guitar', 'bass', 'keys', 'vocals', 'drums']) assert.equal(stored(i), i);
    assert.equal(mergeSettings({ instrument: 'banjo', vampBars: 4 }).instrument, 'guitar');
    assert.equal(normalizeSetting('instrument', 'keys'), 'keys');
    assert.equal(normalizeSetting('instrument', 'ukulele'), undefined);

    const storage = memoryStorage();
    const s = createSettings({ storage });
    const seen = [];
    s.subscribe('instrument', (v) => seen.push(v));
    s.set('instrument', 'bass');
    assert.equal(s.get('instrument'), 'bass');
    assert.deepEqual(seen, ['bass']);
    assert.equal(JSON.parse(storage.getItem(LS.settings)).instrument, 'bass');
    assert.equal(createSettings({ storage }).get('instrument'), 'bass', 'persisted');
    assert.throws(() => s.set('instrument', 'ukulele'), TypeError);
    assert.throws(() => s.set('instrument', ''), TypeError);
    assert.throws(() => s.set('instrument', 'Bass'), TypeError);
    assert.throws(() => s.set('instrument', null), TypeError);
    assert.equal(s.get('instrument'), 'bass', 'a rejected value changes nothing');
    assert.equal(seen.length, 1);
  });

  test('the colour scheme is the host page\'s: no such setting, and the host key stays', () => {
    const storage = memoryStorage({
      [LS.settings]: JSON.stringify({ colorScheme: 'light', vampBars: 1 }), colorScheme: 'dark',
    });
    const s = createSettings({ storage });
    assert.equal(storage.getItem('colorScheme'), 'dark', 'the host page\'s own key is left alone');
    assert.equal('colorScheme' in LS, false);
    assert.equal('colorScheme' in DEFAULT_SETTINGS, false);
    assert.throws(() => s.get('colorScheme'), TypeError);
    assert.throws(() => s.set('colorScheme', 'dark'), TypeError);
    s.set('vampBars', 4);
    assert.equal('colorScheme' in JSON.parse(storage.getItem(LS.settings)), false, 'the next save drops the stale value');
  });

  test('a storage that throws on write keeps working in memory', (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    const storage = { getItem: () => null, setItem: () => { throw new Error('QuotaExceededError'); } };
    const s = createSettings({ storage });
    s.set('debugOverlay', true);
    assert.equal(s.get('debugOverlay'), true);
    assert.ok(warn.mock.callCount() >= 1);
  });
});

// =============================================================================================
describe('shortcuts helpers', () => {
  const el = (localName, type, extra = {}) => ({ nodeType: 1, localName, type, getAttribute: (k) => extra[k] ?? null, ...extra });

  test('commandForKey matches e.code, Shift selects the ±5 % tempo steps', () => {
    assert.equal(commandForKey({ code: 'Space' }), 'play-pause');
    assert.equal(commandForKey({ code: 'Home' }), 'to-start');
    assert.equal(commandForKey({ code: 'KeyL' }), 'loop-section');
    assert.equal(commandForKey({ code: 'BracketLeft' }), 'tempo-down');
    assert.equal(commandForKey({ code: 'BracketLeft', shiftKey: true }), 'tempo-down-5');
    assert.equal(commandForKey({ code: 'BracketRight' }), 'tempo-up');
    assert.equal(commandForKey({ code: 'BracketRight', shiftKey: true }), 'tempo-up-5');
    assert.equal(commandForKey({ code: 'KeyC' }), 'count-in-toggle');
    assert.equal(commandForKey({ code: 'KeyM' }), 'guide-toggle');
    assert.equal(commandForKey({ code: 'KeyF' }), 'follow-toggle');
    assert.equal(commandForKey({ code: 'PageDown' }), null);
    assert.equal(commandForKey({ code: 'End' }), null);
    assert.equal(commandForKey({ code: 'toString' }), null);
    const all = ['Space', 'Home', 'KeyL', 'BracketLeft', 'BracketRight', 'KeyC', 'KeyM', 'KeyF']
      .flatMap((code) => [commandForKey({ code }), commandForKey({ code, shiftKey: true })]);
    assert.deepEqual([...new Set(all)].sort(), [...COMMANDS].sort(), 'every Command is reachable');
  });

  test('isEditableTarget and usesKeyNatively', () => {
    assert.equal(isEditableTarget(el('input', 'text')), true);
    assert.equal(isEditableTarget(el('input', 'number')), true);
    assert.equal(isEditableTarget(el('input', 'search')), true);
    assert.equal(isEditableTarget(el('textarea')), true);
    assert.equal(isEditableTarget(el('select')), true);
    assert.equal(isEditableTarget(el('div', undefined, { isContentEditable: true })), true);
    assert.equal(isEditableTarget(el('input', 'range')), false);
    assert.equal(isEditableTarget(el('input', 'checkbox')), false);
    assert.equal(isEditableTarget(el('button', 'button')), false);
    assert.equal(isEditableTarget(el('body')), false);
    assert.equal(isEditableTarget(null), false);

    for (const code of ['Space', 'Home', 'End']) {
      assert.equal(usesKeyNatively(el('button', 'button'), code), true, code);
      assert.equal(usesKeyNatively(el('input', 'range'), code), true, code);
      assert.equal(usesKeyNatively(el('input', 'checkbox'), code), true, code);
      assert.equal(usesKeyNatively(el('input', 'radio'), code), true, code);
      assert.equal(usesKeyNatively(el('select'), code), true, code);
      assert.equal(usesKeyNatively(el('summary'), code), true, code);
      assert.equal(usesKeyNatively(el('body'), code), false, code);
      assert.equal(usesKeyNatively(el('a'), code), false, code);
    }
    assert.equal(usesKeyNatively(el('button', 'button'), 'KeyL'), false);
    assert.equal(usesKeyNatively(el('input', 'range'), 'BracketLeft'), false);
  });

  test('shouldIgnore', () => {
    const body = el('body');
    const ev = (o) => ({ code: 'Space', target: body, defaultPrevented: false, repeat: false, isComposing: false,
      ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, ...o });
    assert.equal(shouldIgnore(ev({})), false);
    assert.equal(shouldIgnore(ev({ shiftKey: true })), false, 'Shift is allowed');
    assert.equal(shouldIgnore(ev({ defaultPrevented: true })), true);
    assert.equal(shouldIgnore(ev({ repeat: true })), true);
    assert.equal(shouldIgnore(ev({ isComposing: true })), true);
    assert.equal(shouldIgnore(ev({ ctrlKey: true })), true);
    assert.equal(shouldIgnore(ev({ altKey: true })), true);
    assert.equal(shouldIgnore(ev({ metaKey: true })), true);
    assert.equal(shouldIgnore(ev({}), { dialogOpen: true }), true);
    assert.equal(shouldIgnore(ev({ target: el('input', 'text') })), true);
    assert.equal(shouldIgnore(ev({ target: el('button', 'submit') })), true);
    assert.equal(shouldIgnore(ev({ code: 'KeyL', target: el('button', 'submit') })), false);
    assert.equal(shouldIgnore(ev({ code: 'Home', target: el('input', 'range') })), true);
    assert.equal(shouldIgnore(ev({ code: 'BracketLeft', target: el('input', 'range') })), false);
  });

  // Web Awesome controls: the window sees the host; composedPath()[0] is the element that has focus.
  const host = (localName, inner, extra = {}) => ({ ...el(localName, undefined, extra), inner });
  const viaPath = (code, path) => ({ code, target: path.at(-1), composedPath: () => path, defaultPrevented: false,
    repeat: false, isComposing: false, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false });

  test('innerTarget: the first element of the composed path, else the target', () => {
    const inner = el('input', 'text');
    const wa = host('wa-input', inner);
    assert.equal(innerTarget(viaPath('KeyL', [inner, { nodeType: 11 }, wa])), inner);
    assert.equal(innerTarget({ target: wa, composedPath: () => [{ nodeType: 9 }, wa] }), wa, 'a non-element first: the target');
    assert.equal(innerTarget({ target: wa }), wa, 'no composedPath');
  });

  test('shouldIgnore looks through shadow roots: inner text fields, switches, buttons, sliders, tabs, comboboxes', () => {
    const cases = [
      ['KeyL', el('input', 'search'), 'wa-input'],
      ['Space', el('input', 'checkbox', { role: 'switch' }), 'wa-switch'],
      ['Space', el('input', 'checkbox'), 'wa-checkbox'],
      ['Space', el('button', 'button'), 'wa-button'],
      ['Home', el('div', undefined, { role: 'slider' }), 'wa-slider'],
      ['Space', el('div', undefined, { role: 'slider' }), 'wa-slider'],
    ];
    for (const [code, inner, tag] of cases) {
      const wa = host(tag, inner);
      assert.equal(shouldIgnore(viaPath(code, [inner, wa])), true, `${code} in ${tag}`);
      assert.equal(shouldIgnore({ ...viaPath(code, [wa]), composedPath: () => [wa] }), false, `${code} on a bare ${tag} host`);
    }
    for (const role of ['tab', 'combobox', 'menuitem']) {
      assert.equal(usesKeyNatively(el('div', undefined, { role }), 'Space'), true, role);
      assert.equal(shouldIgnore(viaPath('Space', [el('wa-tab', undefined, { role })])), true, role);
    }
    assert.equal(shouldIgnore(viaPath('KeyL', [el('wa-tab', undefined, { role: 'tab' })])), false, 'L on a tab is a shortcut');
  });

  test('dialogOpen sees native and Web Awesome dialogs', () => {
    const doc = (open) => ({ querySelector: (sel) => (sel === 'wa-dialog[open], dialog[open]' && open ? {} : null) });
    assert.equal(dialogOpen(doc(true)), true);
    assert.equal(dialogOpen(doc(false)), false);
    assert.equal(dialogOpen(undefined), false);
  });

  test('inPopup: an open dropdown or popover, any select, role menu or listbox; a closed dropdown does not count', () => {
    const trigger = el('button', 'button');
    const triggerHost = host('wa-button', trigger);
    const dropdown = (open) => ({ ...el('wa-dropdown'), open });
    assert.equal(inPopup(viaPath('PageDown', [trigger, triggerHost, dropdown(true)])), true, 'open theme menu');
    assert.equal(inPopup(viaPath('PageDown', [trigger, triggerHost, dropdown(false)])), false, 'closed: focus back on the trigger');
    assert.equal(inPopup(viaPath('PageDown', [el('div'), { ...el('wa-popover'), open: true }])), true);
    assert.equal(inPopup(viaPath('PageDown', [el('div'), { ...el('wa-popover'), open: false }])), false);
    assert.equal(inPopup(viaPath('PageDown', [el('input', 'text'), el('wa-select')])), true, 'a select, open or not');
    assert.equal(inPopup(viaPath('PageDown', [el('div', undefined, { role: 'menu' })])), true);
    assert.equal(inPopup(viaPath('PageDown', [el('div', undefined, { role: 'listbox' })])), true);
    assert.equal(inPopup(viaPath('PageDown', [el('body')])), false);
    assert.equal(inPopup({ target: { ...el('div'), parentNode: el('wa-select') } }), true, 'no composedPath: the parents');
    assert.equal(shouldIgnore(viaPath('KeyL', [trigger, triggerHost, dropdown(true)])), true, 'shortcuts leave an open menu alone');
    assert.equal(shouldIgnore(viaPath('KeyL', [trigger, triggerHost, dropdown(false)])), false);
  });

  test('installShortcuts acts only while active() is true and then prevents nothing', (t) => {
    const win = new EventTarget();
    const saved = { add: globalThis.addEventListener, remove: globalThis.removeEventListener, doc: globalThis.document };
    globalThis.addEventListener = win.addEventListener.bind(win);
    globalThis.removeEventListener = win.removeEventListener.bind(win);
    globalThis.document = /** @type {any} */ ({ querySelector: () => null });
    t.after(() => {
      globalThis.addEventListener = saved.add;
      globalThis.removeEventListener = saved.remove;
      if (saved.doc === undefined) delete globalThis.document; else globalThis.document = saved.doc;
    });
    const bus = new EventTarget();
    const cmds = [];
    on(bus, EV.COMMAND, (d) => cmds.push(d.command));
    let active = false;
    const settings = createSettings({ storage: memoryStorage() });
    const off = installShortcuts({ bus, settings }, { active: () => active });
    const press = (type, code) => {
      const e = new Event(type, { cancelable: true });
      Object.assign(e, { code, repeat: false, isComposing: false, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false });
      win.dispatchEvent(e);
      return e.defaultPrevented;
    };
    assert.equal(press('keydown', 'Space'), false, 'another tab: Space is left to the page');
    assert.equal(press('keyup', 'Space'), false);
    assert.deepEqual(cmds, []);
    active = true;
    assert.equal(press('keydown', 'Space'), true);
    assert.equal(press('keyup', 'Space'), true, 'the keyup of a handled Space is swallowed');
    assert.deepEqual(cmds, ['play-pause']);
    cmds.length = 0;
    settings.set('letterShortcuts', false);
    for (const code of ['KeyL', 'KeyC', 'KeyM', 'KeyF', 'BracketLeft', 'BracketRight']) assert.equal(press('keydown', code), false, code);
    assert.deepEqual(cmds, [], 'the letter shortcuts are off');
    assert.equal(press('keydown', 'Space'), true);
    assert.equal(press('keydown', 'Home'), true);
    assert.deepEqual(cmds, ['play-pause', 'to-start'], 'Space and Home stay');
    settings.set('letterShortcuts', true);
    assert.equal(press('keydown', 'KeyL'), true);
    assert.equal(cmds.at(-1), 'loop-section');
    off();
  });
});

// =============================================================================================
describe('storage meter', () => {
  test('a quota shows only where it is real', (t) => {
    t.after(() => setDevice(null));
    const show = (/** @type {any} */ device, /** @type {any} */ estimate) => {
      setDevice({ ...readDevice(), android: false, webkit: false, ...device });
      const meter = /** @type {any} */ ({});
      const text = /** @type {any} */ ({});
      showStorage(meter, text, estimate);
      return [text.textContent, meter.hidden, meter.value];
    };
    const estimate = { usage: 50e6, quota: 200e6 };
    assert.deepEqual(show({}, estimate), ['50 MB used of about 200 MB this site may use.', false, 0.25]);
    for (const device of [{ android: true }, { webkit: true }]) assert.deepEqual(show(device, estimate), ['50 MB used.', true, 0]);
    assert.deepEqual(show({}, {}), ['0 B used.', true, 0], 'a browser that tells nothing');
  });
});

// =============================================================================================
describe('announcer and error normalisation', () => {
  test('writes messages and drops repeats within 1 s; a later repeat is re-announced', () => {
    let t = 0;
    const deferred = [];
    const out = { textContent: '' };
    const announce = createAnnouncer(out, { now: () => t, defer: (fn) => deferred.push(fn) });
    announce('Stems ready');
    assert.equal(out.textContent, 'Stems ready');
    t = 500;
    out.textContent = 'changed by hand';
    announce('Stems ready');
    assert.equal(out.textContent, 'changed by hand', 'duplicate within 1 s dropped');
    t = 600;
    announce('Next: Chorus 2 at bar 33');
    assert.equal(out.textContent, 'Next: Chorus 2 at bar 33');
    t = 2000;
    announce('Next: Chorus 2 at bar 33');
    assert.equal(out.textContent, '', 'cleared first');
    deferred.shift()();
    assert.equal(out.textContent, 'Next: Chorus 2 at bar 33');
    announce('   ');
    assert.equal(out.textContent, 'Next: Chorus 2 at bar 33', 'blank messages ignored');
  });

  test('normalizeError', () => {
    const e = new Error('disk full');
    const n = normalizeError({ message: 'Could not save', detail: e, fatal: true });
    assert.equal(n.message, 'Could not save');
    assert.equal(n.fatal, true);
    assert.match(n.detail, /disk full/);
    assert.equal(normalizeError('plain').message, 'plain');
    assert.equal(normalizeError(undefined).message, 'Something went wrong.');
    assert.equal(normalizeError({ message: 'x', detail: { a: 1 } }).detail, '{\n  "a": 1\n}');
    assert.equal(normalizeError({ message: 'x' }).fatal, false);
  });
});

// =============================================================================================
describe('the report under "This device"', () => {
  const NAME = 'Mozilla/5.0 (iPhone; CPU iPhone OS 27_0 like Mac OS X)';
  const fake = {
    localStorage: memoryStorage(), navigator: { userAgent: NAME, hardwareConcurrency: 6 }, crossOriginIsolated: true,
    innerWidth: 390, innerHeight: 664, screen: { width: 390, height: 844 }, devicePixelRatio: 3, matchMedia: () => ({ matches: false }),
  };
  /** Run `fn` with the globals of a phone. */
  function onPhone(fn) {
    const saved = Object.keys(fake).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]);
    for (const [k, value] of Object.entries(fake)) Object.defineProperty(globalThis, k, { configurable: true, value });
    setDevice(readDevice({ ...fake, CSS: { supports: () => true } }));
    try {
      return fn();
    } finally {
      setDevice(null);
      for (const [k, d] of saved) {
        if (d) Object.defineProperty(globalThis, k, d);
        else delete globalThis[k];
      }
    }
  }

  test('names the browser, the tier with its limits, the choice and the errors of this and earlier visits', () => onPhone(() => {
    assert.equal(deviceChoice(), 'auto');
    setDeviceOverride('tablet');
    assert.equal(deviceChoice(), 'tablet');
    noteError(normalizeError({ message: 'Audio engine stopped; reload', detail: new Error('worklet gone') }));
    const text = reportText();
    assert.ok(text.includes(`Browser: ${NAME}\n`));
    assert.match(text, /"tier":"low".*"choice":"tablet"/);
    assert.match(text, /^Limits: \{.*"threads":2/m);
    assert.match(text, /^Window: 390x664 of 390x844 at 3$/m);
    assert.match(text, /^\S+ error \{"message":"Audio engine stopped; reload","detail":"Error: worklet gone/m);
  }));

  test('holds no song names', () => onPhone(() => {
    const err = new Error('“My “live” Song” cannot be decoded');
    noteError(normalizeError({ message: `Could not import “My “live” Song”: ${err.message}`, detail: err }));
    const text = reportText();
    assert.match(text, /Could not import “…”/);
    assert.match(text, /“…” cannot be decoded/);
    assert.doesNotMatch(text, /Song|live/);
  }));
});
