// Unit tests for F4 shell: node --test test/unit/shell.test.mjs
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { DEFAULT_SETTINGS, LS } from '../../js/contracts/constants.js';
import { EV, COMMANDS, on } from '../../js/contracts/events.js';
import { FEATURES, VIEW_OWNERS } from '../../js/features.js';
import { createStore } from '../../js/state/store.js';
import { createSettings, mergeSettings, normalizeSetting } from '../../js/state/settings.js';
import { fmtTime, fmtIsoDuration, fmtDb, fmtBytes, fmtBpm, fmtPct, barBeat } from '../../js/ui/format.js';
import { createAnnouncer } from '../../js/ui/announcer.js';
import { commandForKey, isEditableTarget, usesKeyNatively, shouldIgnore } from '../../js/ui/shortcuts.js';
import { normalizeError } from '../../js/ui/errors.js';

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

/** A minimal element stand-in for data-theme. */
function fakeRoot() {
  const attrs = new Map();
  return {
    attrs,
    setAttribute: (k, v) => attrs.set(k, String(v)),
    removeAttribute: (k) => attrs.delete(k),
  };
}

// =============================================================================================
describe('module purity', () => {
  test('shell modules import in Node with DOM globals trapped (no window/document/navigator at import)', () => {
    const modules = [
      'js/features.js', 'js/state/store.js', 'js/state/settings.js', 'js/ui/format.js', 'js/ui/announcer.js',
      'js/ui/shortcuts.js', 'js/ui/router.js', 'js/ui/modal.js', 'js/ui/errors.js', 'js/ui/settings-view.js',
      'js/ui/token-color.js',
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
describe('FEATURES', () => {
  const SPEC = [
    './storage/song-store.js', './import/pipeline.js', './play/session.js', './input/footswitch-service.js',
    './nav/cue-router.js', './audio/input-service.js', './follow/follow-service.js', './nav/improviser.js',
    './bench/calibration-flow.js', './bench/takes.js', './ui/library-view.js', './ui/play-view.js',
    './ui/mixer-view.js', './ui/grid-tools.js', './ui/follow-view.js', './ui/cues-view.js',
    './ui/footswitch-view.js', './ui/bench-view.js',
  ];

  test('has 18 entries and no duplicates', () => {
    assert.equal(FEATURES.length, 18);
    assert.equal(new Set(FEATURES).size, 18);
  });

  test('is exactly the §2.1 list, in order, relative to js/', () => {
    assert.deepEqual([...FEATURES], SPEC);
    for (const f of FEATURES) assert.match(f, /^\.\/[a-z]+\/[a-z-]+\.js$/);
    assert.ok(Object.isFrozen(FEATURES));
  });

  test('every view owner is a FEATURES entry', () => {
    assert.deepEqual(Object.keys(VIEW_OWNERS), ['library', 'play', 'footswitch', 'bench']);
    for (const owner of Object.values(VIEW_OWNERS)) assert.ok(FEATURES.includes(owner), owner);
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
    const s = createSettings({ storage, root: null });
    assert.deepEqual(s.snapshot(), { ...DEFAULT_SETTINGS });
    const snap = s.snapshot();
    snap.clickVolume = 0;
    assert.equal(s.get('clickVolume'), DEFAULT_SETTINGS.clickVolume);
  });

  test('stored values merge over the defaults; unknown keys and bad values are dropped', () => {
    const stored = { colorScheme: 'dark', vampBars: 4, clickVolume: 2, modelPolicy: 'bogus', extra: 1, renderSize: 64, countInBars: '2' };
    const s = createSettings({ storage: memoryStorage({ [LS.settings]: JSON.stringify(stored) }), root: null });
    const v = s.snapshot();
    assert.equal(v.colorScheme, 'dark');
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
    const s = createSettings({ storage: memoryStorage({ [LS.settings]: '{oops' }), root: null });
    assert.deepEqual(s.snapshot(), { ...DEFAULT_SETTINGS });
  });

  test('set persists, notifies subscribers and emits EV.SETTINGS_CHANGED once per change', () => {
    const storage = memoryStorage();
    const bus = new EventTarget();
    const events = [];
    on(bus, EV.SETTINGS_CHANGED, (d) => events.push(d));
    const s = createSettings({ storage, bus, root: null });
    const seen = [];
    const off = s.subscribe('vampBars', (v) => seen.push(v));
    s.set('vampBars', 4);
    s.set('vampBars', 4); // no change: no event
    s.set('defaultXfadeMs', '60');
    off();
    s.set('vampBars', 1);
    assert.deepEqual(seen, [4]);
    assert.deepEqual(events, [{ key: 'vampBars', value: 4 }, { key: 'defaultXfadeMs', value: 60 }, { key: 'vampBars', value: 1 }]);
    const persisted = JSON.parse(storage.getItem(LS.settings));
    assert.equal(persisted.vampBars, 1);
    assert.equal(persisted.defaultXfadeMs, 60);
    // a new instance on the same storage reads the saved values
    const again = createSettings({ storage, root: null });
    assert.equal(again.get('vampBars'), 1);
    assert.equal(again.get('defaultXfadeMs'), 60);
  });

  test('unknown keys and invalid values throw', () => {
    const s = createSettings({ storage: memoryStorage(), root: null });
    assert.throws(() => s.set('nope', 1), TypeError);
    assert.throws(() => s.get('nope'), TypeError);
    assert.throws(() => s.set('vampBars', 3), TypeError);
    assert.throws(() => s.set('countIn', 'yes'), TypeError);
    assert.throws(() => s.set('defaultXfadeMs', 5), TypeError);
    assert.throws(() => s.subscribe('nope', () => {}), TypeError);
    assert.equal(normalizeSetting('renderSize', '64'), 64);
    assert.equal(normalizeSetting('renderSize', 'default'), 'default');
    assert.equal(normalizeSetting('renderSize', 128), undefined);
  });

  test('instrument: stored values are validated, piano means keys, set() throws on an unknown instrument', () => {
    const stored = (v) => createSettings({ storage: memoryStorage({ [LS.settings]: JSON.stringify({ instrument: v }) }), root: null }).get('instrument');
    for (const v of ['banjo', '', 'Bass', 'other', 'guitar ', 3, null]) assert.equal(stored(v), 'guitar', `stored ${JSON.stringify(v)}`);
    assert.equal(stored('piano'), 'keys');
    for (const i of ['guitar', 'bass', 'keys', 'vocals', 'drums']) assert.equal(stored(i), i);
    assert.equal(mergeSettings({ instrument: 'banjo', vampBars: 4 }).instrument, 'guitar');
    assert.equal(normalizeSetting('instrument', 'piano'), 'keys');
    assert.equal(normalizeSetting('instrument', 'ukulele'), undefined);

    const storage = memoryStorage();
    const bus = new EventTarget();
    const events = [];
    on(bus, EV.SETTINGS_CHANGED, (d) => events.push(d));
    const s = createSettings({ storage, bus, root: null });
    const seen = [];
    s.subscribe('instrument', (v) => seen.push(v));
    s.set('instrument', 'bass');
    assert.equal(s.get('instrument'), 'bass');
    assert.deepEqual(seen, ['bass']);
    assert.deepEqual(events, [{ key: 'instrument', value: 'bass' }]);
    assert.equal(JSON.parse(storage.getItem(LS.settings)).instrument, 'bass');
    assert.equal(createSettings({ storage, root: null }).get('instrument'), 'bass', 'persisted');
    assert.throws(() => s.set('instrument', 'ukulele'), TypeError);
    assert.throws(() => s.set('instrument', ''), TypeError);
    assert.throws(() => s.set('instrument', 'Bass'), TypeError);
    assert.throws(() => s.set('instrument', null), TypeError);
    assert.equal(s.get('instrument'), 'bass', 'a rejected value changes nothing');
    assert.equal(events.length, 1);
    s.set('instrument', 'piano');
    assert.equal(s.get('instrument'), 'keys');
    assert.deepEqual(events.at(-1), { key: 'instrument', value: 'keys' });
  });

  test('colorScheme drives data-theme and the head script key', () => {
    const storage = memoryStorage({ [LS.settings]: JSON.stringify({ colorScheme: 'light' }) });
    const root = fakeRoot();
    const s = createSettings({ storage, root });
    assert.equal(root.attrs.get('data-theme'), 'light');
    assert.equal(storage.getItem(LS.colorScheme), 'light', 'the head-script key is synced at start');
    s.set('colorScheme', 'dark');
    assert.equal(root.attrs.get('data-theme'), 'dark');
    assert.equal(storage.getItem(LS.colorScheme), 'dark');
    s.set('colorScheme', '');
    assert.equal(root.attrs.has('data-theme'), false);
    assert.equal(storage.getItem(LS.colorScheme), '');
  });

  test('a storage that throws on write keeps working in memory', (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    const storage = { getItem: () => null, setItem: () => { throw new Error('QuotaExceededError'); } };
    const s = createSettings({ storage, root: null });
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
