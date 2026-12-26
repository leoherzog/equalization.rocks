// Unit tests for tabs.js, the host's tab, hash and title owner: node --test test/unit/tabs.test.mjs
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { LABELS, SESSION_VIEWS, TABS, formatHash, parseHash, route, activeTab } from '../../tabs.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const STATIC_TITLE = 'Equalization Rocks! · Session Musician, Signal Chain and Mixer';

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
    for (const tab of TABS) assert.deepEqual(parseHash(`#${tab}`), { tab, sub: null });
    for (const view of SESSION_VIEWS) assert.deepEqual(parseHash(`#session/${view}`), { tab: 'session', sub: view });
  });

  test('everything else is foreign', () => {
    for (const hash of ['', '#', '#main-content', '#play', '#library', '#x/y', '#session/nope', '#mixer/x', '#Session', '#session/', '#session/play/x',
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
      ['LABELS', 'SESSION_VIEWS', 'TABS', 'activeTab', 'formatHash', 'initTabs', 'keepActiveTabInView', 'navigate', 'onRoute', 'parseHash', 'route', 'setSubLabel']);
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

  test('a hashchange to the current route is a no-op', async () => {
    const t = await load('#session/bench');
    t.init();
    const calls = [];
    t.mod.onRoute((r, _prev, cause) => calls.push([formatHash(r), cause]));
    t.go('#session/bench');
    assert.deepEqual(t.writes, [], 'no replaceState');
    assert.deepEqual(calls, [['#session/bench', 'init']]);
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

describe('tabs.js history on a touch screen', () => {
  let coarse = true;
  before(() => { globalThis.matchMedia = (query) => ({ matches: query === '(pointer: coarse)' && coarse }); });
  after(() => { delete globalThis.matchMedia; });

  /** A page with a session history of its own; the first entry is the site before this one. */
  async function visit(hash) {
    const listeners = {};
    const entries = [null, hash];
    let at = 1;
    const location = { get hash() { return entries[at]; } };
    const history = {
      state: null,
      replaceState(_state, _unused, url) { entries[at] = url; },
      pushState(_state, _unused, url) { entries.splice(at += 1, Infinity, url); },
      forward() {
        if (at === entries.length - 1) return;
        at += 1;
        listeners.hashchange({});
      },
    };
    const win = { location, history, addEventListener: (type, fn) => { listeners[type] = fn; } };
    const tabsEl = { active: '', setAttribute() {}, addEventListener(type, fn) { listeners[type] = fn; } };
    const dialog = { open: false, shown: false }; // it still shows for a moment after open = false
    const doc = {
      title: STATIC_TITLE, getElementById: () => tabsEl,
      querySelector: (selector) => (selector === 'wa-dialog[open]' && dialog.shown ? dialog : null),
    };
    const mod = await import(`../../tabs.js?case=${Math.random()}`);
    // What the router of Session Musician does: a route without a view shows Songs, or Play while a song is open.
    let song = false;
    const show = () => {
      const r = mod.route();
      if (r.tab === 'session') mod.setSubLabel('View', r.sub ?? (song ? 'play' : 'library'));
    };
    mod.initTabs(doc, win);
    mod.onRoute(show);
    return {
      mod, dialog,
      entries: () => entries.slice(1),
      hash: () => location.hash,
      openSong() { song = true; show(); },
      pick(name) { tabsEl.active = name; listeners['wa-tab-show']({ target: tabsEl, detail: { name } }); },
      /** False when that leaves the site. */
      back() {
        const from = location.hash;
        at -= 1;
        if (at < 1) return false;
        if (location.hash !== from) listeners.hashchange({});
        return true;
      },
    };
  }

  for (const start of ['', '#session', '#session/library']) {
    test(`started on "/${start}": Back from Play shows Songs, and Back again leaves the site`, async () => {
      const t = await visit(start);
      t.mod.navigate('session', 'play');
      t.openSong();
      assert.deepEqual(t.entries(), ['#session/library', '#session/play']);
      assert.ok(t.back());
      assert.deepEqual(t.mod.route(), { tab: 'session', sub: 'library' }, 'Songs, although a song is open');
      assert.equal(t.back(), false);
    });

    test(`started on "/${start}": the first entry gets the view that showed when it was left`, async () => {
      const t = await visit(start);
      t.openSong();
      t.pick('mixer');
      assert.deepEqual(t.entries(), [start === '#session/library' ? start : '#session/play', '#mixer']);
    });
  }

  test('a tab that is picked is an entry too, and the same view adds none', async () => {
    const t = await visit('#mixer');
    t.pick('session');
    t.mod.navigate('session', 'library');
    assert.deepEqual(t.entries(), ['#mixer', '#session/library']);
    t.mod.navigate('session', 'library');
    t.pick('session');
    assert.deepEqual(t.entries(), ['#mixer', '#session/library']);
    t.back();
    assert.deepEqual(t.mod.route(), { tab: 'mixer', sub: null });
  });

  test('Back closes an open dialog first and leaves the entries as they are', async () => {
    const t = await visit('');
    t.mod.navigate('session', 'play');
    t.pick('mixer');
    t.back();
    t.dialog.open = t.dialog.shown = true;
    assert.ok(t.back());
    assert.equal(t.dialog.open, false);
    t.dialog.shown = false;
    assert.deepEqual(t.mod.route(), { tab: 'session', sub: 'play' });
    assert.equal(t.hash(), '#session/play');
    assert.deepEqual(t.entries(), ['#session/library', '#session/play', '#mixer']);
    t.back();
    assert.deepEqual(t.mod.route(), { tab: 'session', sub: 'library' });
  });

  test('with a mouse the history does not grow', async () => {
    coarse = false;
    try {
      const t = await visit('');
      t.mod.navigate('session', 'play');
      t.pick('mixer');
      assert.deepEqual(t.entries(), ['#mixer']);
      assert.equal(t.back(), false);
    } finally {
      coarse = true;
    }
  });
});
