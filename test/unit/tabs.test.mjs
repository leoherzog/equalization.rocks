// Unit tests for tabs.js, the host's tab, hash and title owner: node --test test/unit/tabs.test.mjs
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { LABELS, SESSION_VIEWS, TABS, formatHash, parseHash, route, activeTab } from '../../tabs.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const STATIC_TITLE = 'Equalization Rocks! · Session Musician, Effects Chain and Multitrack Mixer';

/**
 * A fresh copy of tabs.js (its state is module-level) attached to a fake document and window.
 * @param {string} hash the hash at load
 */
async function load(hash = '') {
  const mod = await import(`../../tabs.js?case=${Math.random()}`);
  /** @type {Record<string, Function[]>} */
  const winListeners = {};
  /** @type {Record<string, Function[]>} */
  const tabListeners = {};
  const writes = [];
  const location = { hash };
  const win = {
    location,
    history: {
      state: null,
      replaceState(_state, _unused, url) {
        writes.push(url);
        location.hash = url;
      },
    },
    addEventListener: (type, fn) => { (winListeners[type] ??= []).push(fn); },
  };
  const tabsEl = {
    active: '',
    attrs: {},
    setAttribute(name, value) { this.attrs[name] = value; },
    addEventListener: (type, fn) => { (tabListeners[type] ??= []).push(fn); },
  };
  const doc = { title: STATIC_TITLE, getElementById: (id) => (id === 'tabs' ? tabsEl : null) };
  return {
    mod, win, doc, tabsEl, writes,
    init: () => mod.initTabs(doc, win),
    /** The URL changes without a write of ours (a link, Back, a typed address). */
    go(next) {
      location.hash = next;
      for (const fn of winListeners.hashchange ?? []) fn({ type: 'hashchange' });
    },
    /** The user picks a tab in the group. */
    pick(name, target = tabsEl) {
      if (target === tabsEl) tabsEl.active = name;
      for (const fn of tabListeners['wa-tab-show'] ?? []) fn({ target, detail: { name } });
    },
  };
}

describe('tabs.js grammar', () => {
  test('constants', () => {
    assert.deepEqual([...TABS], ['session', 'signal-chain', 'mixer']);
    assert.deepEqual([...SESSION_VIEWS], ['library', 'play', 'footswitch', 'bench']);
    assert.deepEqual(Object.keys(LABELS), [...TABS]);
    assert.ok(Object.isFrozen(TABS) && Object.isFrozen(SESSION_VIEWS) && Object.isFrozen(LABELS));
  });

  test('tabs and Session views parse', () => {
    for (const tab of TABS) assert.deepEqual(parseHash(`#${tab}`), { tab, sub: null, legacy: false });
    for (const view of SESSION_VIEWS) assert.deepEqual(parseHash(`#session/${view}`), { tab: 'session', sub: view, legacy: false });
  });

  test('the old bare view names parse as legacy', () => {
    for (const view of SESSION_VIEWS) assert.deepEqual(parseHash(`#${view}`), { tab: 'session', sub: view, legacy: true });
  });

  test('everything else is foreign', () => {
    for (const hash of ['', '#', '#main-content', '#x/y', '#session/nope', '#mixer/x', '#Session', '#session/', '#session/play/x',
      '#signal-chain/play', 'mixer', 'session/play', '#/play', '# mixer', undefined, null]) {
      assert.equal(parseHash(hash), null, String(hash));
    }
  });

  test('round trips', () => {
    assert.equal(formatHash({ tab: 'session', sub: 'play' }), '#session/play');
    assert.equal(formatHash({ tab: 'session', sub: null }), '#session');
    assert.equal(formatHash({ tab: 'mixer' }), '#mixer');
    assert.equal(formatHash({ tab: 'mixer', sub: null }), '#mixer');
    for (const hash of ['#session', '#signal-chain', '#mixer', ...SESSION_VIEWS.map((v) => `#session/${v}`)]) {
      assert.equal(formatHash(parseHash(hash)), hash);
    }
    for (const view of SESSION_VIEWS) assert.equal(formatHash(parseHash(`#${view}`)), `#session/${view}`);
  });

  test('with no location the route is the default tab', () => {
    assert.deepEqual(route(), { tab: 'session', sub: null });
    assert.equal(activeTab(), 'session');
  });
});

describe('tabs.js purity', () => {
  test('imports in Node with DOM globals trapped', () => {
    const trapped = ['window', 'document', 'navigator', 'location', 'history', 'localStorage', 'addEventListener'];
    const url = new URL('tabs.js', `file://${ROOT}/`).href;
    const code = `
      for (const name of ${JSON.stringify(trapped)}) {
        Object.defineProperty(globalThis, name, { configurable: true, get() { throw new Error('touched ' + name + ' at import time'); } });
      }
      const m = await import(${JSON.stringify(url)});
      process.stdout.write(JSON.stringify(Object.keys(m).sort()));
    `;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout),
      ['LABELS', 'SESSION_VIEWS', 'TABS', 'activeTab', 'formatHash', 'initTabs', 'navigate', 'onRoute', 'parseHash', 'route', 'setSubLabel']);
  });
});

describe('tabs.js at load', () => {
  test('an empty hash is the default route: nothing is written, the static title stays', async () => {
    const t = await load('');
    const calls = [];
    t.mod.onRoute((r, prev, cause) => calls.push([r, prev, cause]));
    assert.deepEqual(calls, [], 'a subscriber that joins before initTabs() waits for it');
    t.init();
    assert.deepEqual(calls, [[{ tab: 'session', sub: null }, null, 'init']]);
    assert.deepEqual(t.writes, []);
    assert.equal(t.win.location.hash, '');
    assert.equal(t.doc.title, STATIC_TITLE);
    assert.deepEqual(t.tabsEl.attrs, {}, 'the first tab needs no active attribute');
  });

  test('before initTabs() the route is read from the hash', async () => {
    const saved = Object.getOwnPropertyDescriptor(globalThis, 'location');
    Object.defineProperty(globalThis, 'location', { configurable: true, value: { hash: '#mixer' } });
    try {
      const mod = await import(`../../tabs.js?case=${Math.random()}`);
      assert.deepEqual(mod.route(), { tab: 'mixer', sub: null });
      assert.equal(mod.activeTab(), 'mixer');
    } finally {
      if (saved) Object.defineProperty(globalThis, 'location', saved);
      else delete globalThis.location;
    }
  });

  test('a host tab in the hash is restored through the active attribute and titled', async () => {
    const t = await load('#mixer');
    t.init();
    assert.deepEqual(t.mod.route(), { tab: 'mixer', sub: null });
    assert.deepEqual(t.tabsEl.attrs, { active: 'mixer' });
    assert.deepEqual(t.writes, []);
    assert.equal(t.doc.title, 'Mixer · Equalization Rocks!');
  });

  test('a legacy hash is rewritten', async () => {
    const t = await load('#play');
    t.init();
    assert.deepEqual(t.mod.route(), { tab: 'session', sub: 'play' });
    assert.deepEqual(t.writes, ['#session/play']);
    t.mod.setSubLabel('Play');
    assert.equal(t.doc.title, 'Play · Session Musician · Equalization Rocks!');
  });

  test('a foreign hash is left alone and the default tab shows', async () => {
    const t = await load('#main-content');
    t.init();
    assert.deepEqual(t.mod.route(), { tab: 'session', sub: null });
    assert.deepEqual(t.writes, []);
    assert.equal(t.win.location.hash, '#main-content');
    t.mod.setSubLabel('Songs');
    assert.equal(t.doc.title, STATIC_TITLE, 'the URL names no state, so the static title stays');
  });
});

describe('tabs.js route changes', () => {
  test('a tab pick writes the hash with replaceState, titles the page and tells the subscribers "user"', async () => {
    const t = await load('');
    t.init();
    const calls = [];
    t.mod.onRoute((r, prev, cause) => calls.push([r.tab, r.sub, prev?.tab ?? null, cause]));
    t.pick('mixer');
    assert.deepEqual(t.mod.route(), { tab: 'mixer', sub: null });
    assert.deepEqual(t.writes, ['#mixer']);
    assert.equal(t.doc.title, 'Mixer · Equalization Rocks!');
    assert.deepEqual(calls, [['session', null, null, 'init'], ['mixer', null, 'session', 'user']]);
  });

  test('the echo of our own write, and events of a nested tab group, change nothing', async () => {
    const t = await load('#mixer');
    t.init();
    const calls = [];
    t.mod.onRoute((r, _prev, cause) => calls.push(cause));
    t.pick('mixer');
    t.pick('play', { nested: true });
    t.pick('nope');
    assert.deepEqual(calls, ['init']);
    assert.deepEqual(t.writes, []);
  });

  test('picking Session Musician again returns to its last view', async () => {
    const t = await load('#session/bench');
    t.init();
    t.pick('signal-chain');
    assert.deepEqual(t.writes, ['#signal-chain']);
    t.pick('session');
    assert.deepEqual(t.mod.route(), { tab: 'session', sub: 'bench' });
    assert.deepEqual(t.writes, ['#signal-chain', '#session/bench']);
  });

  test('a hashchange selects the tab, tells the subscribers "url" and writes nothing', async () => {
    const t = await load('');
    t.init();
    const calls = [];
    t.mod.onRoute((r, _prev, cause) => calls.push([formatHash(r), cause]));
    t.go('#session/bench');
    assert.equal(t.tabsEl.active, 'session');
    t.go('#mixer');
    assert.equal(t.tabsEl.active, 'mixer');
    assert.deepEqual(calls, [['#session', 'init'], ['#session/bench', 'url'], ['#mixer', 'url']]);
    assert.deepEqual(t.writes, []);
    assert.equal(t.doc.title, 'Mixer · Equalization Rocks!');
  });

  test('a hashchange to a legacy name is rewritten', async () => {
    const t = await load('#mixer');
    t.init();
    t.go('#footswitch');
    assert.deepEqual(t.mod.route(), { tab: 'session', sub: 'footswitch' });
    assert.deepEqual(t.writes, ['#session/footswitch']);
  });

  test('a hashchange to the empty hash is the default route: cause "url", no URL write, the static title back', async () => {
    const t = await load('');
    t.init();
    t.go('#session/bench');
    t.mod.setSubLabel('Test bench');
    assert.equal(t.doc.title, 'Test bench · Session Musician · Equalization Rocks!');
    const calls = [];
    t.mod.onRoute((r, prev, cause) => calls.push([r, prev, cause]));
    calls.length = 0;
    t.go('');
    assert.deepEqual(calls, [[{ tab: 'session', sub: null }, { tab: 'session', sub: 'bench' }, 'url']]);
    assert.deepEqual(t.writes, []);
    assert.equal(t.win.location.hash, '');
    assert.equal(t.doc.title, STATIC_TITLE);
    // The view's label arrives after the route; it must not replace the static title.
    t.mod.setSubLabel('Songs');
    assert.equal(t.doc.title, STATIC_TITLE);
  });

  test('a hashchange to a foreign hash gives nothing: no route, no selection, no title, no rewrite', async () => {
    const t = await load('#mixer');
    t.init();
    const calls = [];
    t.mod.onRoute((r, _prev, cause) => calls.push(cause));
    for (const hash of ['#main-content', '#session/nope', '#mixer/x', '#x/y']) {
      t.go(hash);
      assert.deepEqual(t.mod.route(), { tab: 'mixer', sub: null }, hash);
      assert.equal(t.win.location.hash, hash);
    }
    assert.deepEqual(calls, ['init']);
    assert.deepEqual(t.writes, []);
    assert.equal(t.tabsEl.active, '');
    assert.equal(t.doc.title, 'Mixer · Equalization Rocks!');
  });

  test('navigate() replaces the URL, selects the tab and tells the subscribers "code"', async () => {
    const t = await load('#mixer');
    t.init();
    const calls = [];
    t.mod.onRoute((r, _prev, cause) => calls.push([formatHash(r), cause]));
    t.mod.navigate('session', 'play');
    assert.deepEqual(t.writes, ['#session/play']);
    assert.equal(t.tabsEl.active, 'session');
    assert.deepEqual(calls, [['#mixer', 'init'], ['#session/play', 'code']]);
    assert.throws(() => t.mod.navigate('nope'), TypeError);
    assert.throws(() => t.mod.navigate('session', 'nope'), TypeError);
    assert.throws(() => t.mod.navigate('mixer', 'play'), TypeError);
  });

  test('navigate() with push sets the hash; the hashchange that follows is a no-op', async () => {
    const t = await load('');
    t.init();
    const calls = [];
    t.mod.onRoute((r, _prev, cause) => calls.push([formatHash(r), cause]));
    t.mod.navigate('session', 'bench', { push: true });
    assert.deepEqual(t.writes, [], 'no replaceState');
    assert.equal(t.win.location.hash, '#session/bench');
    t.go('#session/bench');
    assert.deepEqual(calls, [['#session', 'init'], ['#session/bench', 'code']]);
  });

  test('a subscriber that joins late is told the cause of the latest change', async () => {
    const early = await load('#mixer');
    early.init();
    const first = [];
    early.mod.onRoute((r, prev, cause) => first.push([r.tab, prev, cause]));
    assert.deepEqual(first, [['mixer', null, 'init']], 'nothing has changed since load');

    early.pick('session');
    const late = [];
    early.mod.onRoute((r, prev, cause) => late.push([r.tab, prev, cause]));
    assert.deepEqual(late, [['session', null, 'user']]);

    early.go('#signal-chain');
    const later = [];
    const off = early.mod.onRoute((r, _prev, cause) => later.push([r.tab, cause]));
    assert.deepEqual(later, [['signal-chain', 'url']]);
    off();
    early.pick('mixer');
    assert.deepEqual(later, [['signal-chain', 'url']], 'unsubscribed');
  });
});
