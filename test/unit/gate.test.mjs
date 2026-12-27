// Unit tests for what comes before Session Musician starts: js/gate.js (browser check, its texts, the wait for the
// components) and js/lock.js (the one-tab lock and its take-over). node --test test/unit/gate.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, mock, test } from 'node:test';
import { Worker } from 'node:worker_threads';

import { checkBrowser, componentsReady, refusal } from '../../js/gate.js';

const UA = {
  iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Mobile/15E148 Safari/604.1',
  ipad: 'Mozilla/5.0 (iPad; CPU OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.7 Mobile/15E148 Safari/604.1',
  chromeIos: 'Mozilla/5.0 (iPhone; CPU iPhone OS 27_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/149.0.0.0 Mobile/15E148 Safari/604.1',
  iosApp: 'Mozilla/5.0 (iPhone; CPU iPhone OS 27_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 ChatApp/9.1',
  samsung: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/29.0 Chrome/136.0.0.0 Mobile Safari/537.36',
  webview: 'Mozilla/5.0 (Linux; Android 16; Pixel 9 Build/X; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0.0.0 Mobile Safari/537.36',
  firefox: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:144.0) Gecko/20100101 Firefox/144.0',
};

/**
 * The globals of a browser that has everything.
 * @param {{ userAgent?: string, ios?: boolean, navigator?: object } & Record<string, unknown>} [changes]
 */
function browser({ userAgent = '', ios = false, navigator = {}, ...changes } = {}) {
  return {
    isSecureContext: true,
    crossOriginIsolated: true,
    SharedArrayBuffer,
    WebAssembly,
    AudioWorkletNode: class {},
    FileSystemFileHandle: class { createWritable() {} },
    HTMLButtonElement: class { get commandForElement() { return null; } },
    CSS: { supports: (/** @type {string} */ p) => ios && p === '-webkit-touch-callout' },
    location: { hostname: 'equalization.rocks', port: '' },
    navigator: { userAgent, storage: { getDirectory: async () => ({}) }, locks: { request() {} }, ...navigator },
    ...changes,
  };
}

/** What an iOS version before 26 lacks. */
const OLD_IOS = { FileSystemFileHandle: class {}, HTMLButtonElement: class {} };
const LOCKDOWN = {
  WebAssembly: undefined, AudioWorkletNode: undefined, FileSystemFileHandle: undefined, SharedArrayBuffer: undefined,
  crossOriginIsolated: false,
};
const UPDATE = 'Please update your browser';
const IN_APP = 'Open this page in your browser';
const VERSION = 'A browser version from 2025 or later';

describe('checkBrowser', () => {
  for (const [name, env] of /** @type {[string, any][]} */ ([
    ['Safari on an iPhone with iOS 27.2', browser({ ios: true, userAgent: UA.iphone })],
    ['a Home Screen app on that iPhone', browser({ ios: true, userAgent: UA.iosApp, navigator: { standalone: true } })],
    ['Samsung Internet', browser({ userAgent: UA.samsung, navigator: { userAgentData: { brands: [{ brand: 'Samsung Internet', version: '29' }] } } })],
    ['Firefox 144', browser({ userAgent: UA.firefox })],
    ['a current web view in another app', browser({ userAgent: UA.webview })],
  ])) {
    test(`lets in ${name}`, async () => assert.deepEqual(await checkBrowser(env), { ok: true }));
  }

  for (const [name, env, want] of /** @type {[string, any, any][]} */ ([
    ['iPadOS 18.7', browser({ ios: true, userAgent: UA.ipad, ...OLD_IOS }),
      { reason: 'missing', title: UPDATE, text: /Safari 26\.2/, links: false, missing: ['Origin private file system', VERSION] }],
    ['Firefox 143', browser({ HTMLButtonElement: class {} }),
      { reason: 'missing', title: UPDATE, text: /from 2025 or later/, links: true, missing: [VERSION] }],
    ['Lockdown Mode', browser({ ios: true, userAgent: UA.iphone, ...LOCKDOWN }),
      { reason: 'missing', title: 'Lockdown Mode is on', text: /Page Menu, Website Settings/, links: false }],
    ['an old web view on Android', browser({ userAgent: UA.webview, HTMLButtonElement: class {} }),
      { reason: 'missing', title: IN_APP, text: /inside another app/, links: true }],
    ['a web view on iOS without shared memory', browser({ ios: true, userAgent: UA.iosApp, SharedArrayBuffer: undefined }),
      { reason: 'isolation', title: IN_APP, text: /inside another app/, links: false }],
    ['the protected mode of iOS 27', browser({ ios: true, userAgent: UA.iphone, SharedArrayBuffer: undefined }),
      { reason: 'isolation', title: 'This page is not isolated', text: /Wait two minutes/, links: false }],
    ['Chrome on iOS in that mode', browser({ ios: true, userAgent: UA.chromeIos, SharedArrayBuffer: undefined }),
      { reason: 'isolation', title: 'This page is not isolated', text: /Wait two minutes/, links: false }],
    ['a server without isolation headers', browser({ crossOriginIsolated: false, SharedArrayBuffer: undefined }),
      { reason: 'isolation', title: 'This page is not isolated', text: /browser or server/, links: false }],
    ['a private window', browser({ navigator: { storage: { getDirectory: async () => { throw new DOMException('no', 'SecurityError'); } } } }),
      { reason: 'private', title: 'Private window', text: /normal window/, links: false }],
    ['the site over http', browser({ isSecureContext: false, crossOriginIsolated: false }),
      { reason: 'insecure', title: 'Session Musician needs a secure connection', text: /https:\/\//, links: false }],
    ['the dev server at a LAN address', browser({ isSecureContext: false, location: { hostname: '192.168.1.20', port: '8642' } }),
      { reason: 'insecure', title: 'Open Session Musician from its dev server', text: /on this device/, links: false }],
  ])) {
    test(`names the cause: ${name}`, async () => {
      const got = /** @type {any} */ (await checkBrowser(env));
      assert.equal(got.ok, false);
      const { text, missing = got.missing, ...rest } = want;
      assert.deepEqual({ reason: got.reason, title: got.title, links: got.links }, rest);
      assert.match(got.text, text);
      assert.deepEqual(got.missing, missing);
      assert.equal(got.missing.length > 0, got.reason === 'missing');
    });
  }

  test('one missing feature at a time is named', async () => {
    const lacks = /** @type {[string, any][]} */ ([
      ['WebAssembly', { WebAssembly: undefined }],
      ['AudioWorklet', { AudioWorkletNode: undefined }],
      ['Origin private file system', { navigator: { storage: {} } }],
      ['Origin private file system', { FileSystemFileHandle: undefined }],
      ['Web Locks', { navigator: { locks: undefined } }],
      [VERSION, { HTMLButtonElement: class {} }],
    ]);
    for (const [name, change] of lacks) {
      assert.deepEqual(/** @type {any} */ (await checkBrowser(browser(change))).missing, [name]);
    }
  });

  test('the lock and a failed start have the same shape', () => {
    for (const reason of /** @type {const} */ (['locked', 'old', 'moved', 'failed'])) {
      const { ok, missing, links, title, text } = refusal(reason, browser());
      assert.deepEqual({ ok, missing, links }, { ok: false, missing: [], links: false });
      assert.ok(title && text);
    }
  });
});

describe('componentsReady', () => {
  /** A CustomElementRegistry whose tags the test defines. */
  function fakeRegistry(/** @type {string[]} */ defined = []) {
    const waits = new Map();
    const wait = (/** @type {string} */ tag) => {
      if (!waits.has(tag)) waits.set(tag, Promise.withResolvers());
      return waits.get(tag);
    };
    const known = new Set(defined);
    return {
      get: (/** @type {string} */ tag) => (known.has(tag) ? class {} : undefined),
      whenDefined: (/** @type {string} */ tag) => wait(tag).promise,
      define(/** @type {string} */ tag) {
        known.add(tag);
        wait(tag).resolve();
      },
    };
  }
  const settle = async () => { for (let i = 0; i < 5; i++) await null; };
  /** @param {any} registry @param {string[]} [tags] */
  function start(registry, tags = ['wa-a', 'wa-b', 'wa-c']) {
    const state = { done: false };
    componentsReady(tags, { registry }).then(() => { state.done = true; });
    return state;
  }
  /** Let `ms` pass and report whether the wait is over. */
  const after = async (/** @type {{ done: boolean }} */ state, /** @type {number} */ ms) => {
    await settle();
    mock.timers.tick(ms);
    await settle();
    return state.done;
  };
  beforeEach(() => mock.timers.enable({ apis: ['setTimeout'] }));
  afterEach(() => mock.timers.reset());

  test('ends at once when every tag is defined, and with the last tag', async () => {
    const all = start(fakeRegistry(['wa-a', 'wa-b', 'wa-c']));
    assert.equal(await after(all, 0), true);
    const registry = fakeRegistry(['wa-a']);
    const state = start(registry);
    registry.define('wa-b');
    assert.equal(await after(state, 1000), false);
    registry.define('wa-c');
    assert.equal(await after(state, 0), true);
  });

  test('a tag that never comes costs two seconds after the last one that did', async () => {
    const registry = fakeRegistry();
    const state = start(registry);
    assert.equal(await after(state, 6000), false, 'nothing has come yet: a slow connection');
    registry.define('wa-a');
    assert.equal(await after(state, 1500), false);
    registry.define('wa-b');
    assert.equal(await after(state, 1999), false);
    assert.equal(await after(state, 1), true);
  });

  test('the two seconds start at once when the page has defined the others already', async () => {
    const state = start(fakeRegistry(['wa-a', 'wa-b']));
    assert.equal(await after(state, 1999), false);
    assert.equal(await after(state, 1), true);
  });

  test('ends after 15 seconds in any case', async () => {
    const none = start(fakeRegistry());
    assert.equal(await after(none, 14999), false);
    assert.equal(await after(none, 1), true);
    const tags = Array.from({ length: 12 }, (_, i) => `wa-${i}`);
    const registry = fakeRegistry();
    const slow = start(registry, tags);
    for (const tag of tags.slice(0, 9)) {
      registry.define(tag);
      assert.equal(await after(slow, 1600), false);
    }
    assert.equal(await after(slow, 600), true);
  });
});

describe('the one-tab lock', () => {
  const webLocks = navigator.locks;
  /**
   * The part of LockManager that js/lock.js uses, with one lock. `drop()` is what the back/forward cache does. While
   * `stopped` is a list, a holder that loses the lock learns it only when the test calls the functions in it.
   */
  function fakeLocks() {
    /** @type {{ reject: (e: unknown) => void }|null} */
    let held = null;
    /** @type {(() => void)[]|null} */
    let stopped = null;
    /** @type {(() => void)[]} */
    const queue = [];
    const next = () => { if (!held) queue.shift()?.(); };
    const drop = () => {
      const was = held;
      held = null;
      was?.reject(new DOMException('gone', 'AbortError'));
      next();
    };
    return {
      drop,
      get held() { return held !== null; },
      get stopped() { return stopped; },
      set stopped(list) { stopped = list; },
      /** @type {() => Promise<{ held: { name: string, clientId: string }[] }>} */
      query: async () => ({ held: [] }),
      request(/** @type {string} */ name, /** @type {any} */ { signal, steal }, /** @type {Function} */ fn) {
        if (name === 'session-app.take-over') return fn({ name });
        assert.equal(name, 'session-app');
        return new Promise((resolve, reject) => {
          const grant = () => {
            const me = { reject };
            held = me;
            Promise.resolve(fn({ name })).then((v) => {
              if (held === me) held = null;
              resolve(v);
              next();
            });
          };
          if (steal) {
            const was = held;
            held = null;
            const tell = () => was?.reject(new DOMException('stolen', 'AbortError'));
            if (stopped) stopped.push(tell);
            else tell();
            grant();
          } else if (!held) grant();
          else {
            queue.push(grant);
            signal.addEventListener('abort', () => {
              if (!queue.includes(grant)) return;
              queue.splice(queue.indexOf(grant), 1);
              reject(signal.reason);
            });
          }
        });
      },
    };
  }

  /** A page: its own copy of js/lock.js, and which functions it ran, with or without the lock. */
  async function page() {
    const lock = await import(`../../js/lock.js?page=${Math.random()}`);
    /** @type {string[]} */
    const log = [];
    const note = (/** @type {string} */ what) => { log.push(`${what} ${lock.holdsLock() ? 'with' : 'without'} the lock`); };
    lock.onLockAsked(() => note('save'));
    lock.onLockLost(() => note('stop'));
    return { ...lock, log };
  }

  /** @type {Set<any>} */ let channels;
  /** @type {ReturnType<typeof fakeLocks>} */ let locks;
  const originals = Object.getOwnPropertyDescriptors(globalThis);
  beforeEach(() => {
    channels = new Set();
    locks = fakeLocks();
    /** Pages in `frozen` get their messages when the test says so, like a page that a phone has stopped. */
    class FakeChannel extends EventTarget {
      constructor(/** @type {string} */ name) {
        super();
        this.name = name;
        this.frozen = false;
        channels.add(this);
      }
      postMessage(/** @type {unknown} */ data) {
        for (const c of channels) {
          if (c === this || c.name !== this.name) continue;
          c.last = () => c.dispatchEvent(new MessageEvent('message', { data }));
          if (!c.frozen) queueMicrotask(c.last);
        }
      }
    }
    const define = (/** @type {string} */ key, /** @type {unknown} */ value) => Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
    define('navigator', { locks });
    define('document', Object.assign(new EventTarget(), { prerendering: false }));
    define('BroadcastChannel', FakeChannel);
  });
  afterEach(() => {
    for (const key of ['navigator', 'document', 'BroadcastChannel']) {
      delete (/** @type {any} */ (globalThis)[key]);
      if (originals[key]) Object.defineProperty(globalThis, key, originals[key]);
    }
  });
  const settle = () => new Promise((r) => setTimeout(r, 20));

  test('a second page gets no lock, and gets it when the first lets go within the grace time', async () => {
    const [a, b] = [await page(), await page()];
    assert.equal(a.holdsLock(), false);
    assert.equal(await a.takeLock(), true);
    const t0 = Date.now();
    assert.equal(await b.takeLock(), false);
    assert.deepEqual([a.holdsLock(), b.holdsLock()], [true, false]);
    assert.ok(Date.now() - t0 >= 1400, 'waits for a reloading tab');
    assert.deepEqual(a.log, [], 'the first page is not disturbed');
    const again = b.takeLock();
    locks.drop();
    assert.equal(await again, true);
  });

  test('a take-over: the holder saves, then stops, then lets go', async () => {
    const [a, b] = [await page(), await page()];
    await a.takeLock();
    /** @type {boolean[]} */
    const heldWhile = [];
    a.onLockAsked(async () => {
      await settle();
      heldWhile.push(locks.held);
    });
    a.onLockLost(() => { throw new Error('one function that fails does not stop the hand-over'); });
    const error = mock.method(console, 'error', () => {});
    const t0 = Date.now();
    assert.equal(await b.takeLock({ steal: true }), true);
    assert.ok(Date.now() - t0 < 900, 'no steal was needed');
    error.mock.restore();
    assert.deepEqual(a.log, ['save with the lock', 'stop with the lock']);
    assert.deepEqual(heldWhile, [true]);
    assert.deepEqual(b.log, []);
    assert.deepEqual([a.holdsLock(), b.holdsLock()], [false, true]);
    let late = false;
    a.onLockLost(() => { late = true; });
    assert.equal(late, true, 'a function that comes too late runs at once');
    // Back again.
    const c = await page();
    assert.equal(await c.takeLock({ steal: true }), true);
    assert.deepEqual(b.log, ['save with the lock', 'stop with the lock']);
  });

  for (const first of ['message', 'loss of the lock']) {
    test(`a holder that does not answer loses the lock after a second, and stops without it when it wakes up to the ${first}`, async () => {
      const [a, b] = [await page(), await page()];
      await a.takeLock();
      const [channel] = channels;
      channel.frozen = true;
      locks.stopped = [];
      const t0 = Date.now();
      assert.equal(await b.takeLock({ steal: true }), true);
      assert.ok(Date.now() - t0 >= 900);
      const events = [channel.last, ...locks.stopped];
      if (first !== 'message') events.reverse();
      for (const event of events) {
        event();
        await settle();
      }
      assert.deepEqual(a.log, ['stop without the lock']);
      assert.equal(a.holdsLock(), false);
      assert.deepEqual([locks.held, b.holdsLock()], [true, true], 'the second page keeps the lock');
    });
  }

  // With the real Web Locks of Node, in which a thread is a page.
  test('a stopped holder loses the lock for heavy work as well; a third page keeps it', { timeout: 5000 }, async () => {
    Object.defineProperty(globalThis, 'navigator', { value: { locks: webLocks }, configurable: true, writable: true });
    const HEAVY = 'equalization-heavy-work';
    const forEver = () => new Promise(() => {});
    void webLocks.request('session-app', forEver).catch(() => {});
    void webLocks.request(HEAVY, forEver).catch(() => {});
    let waited = false;
    const waits = webLocks.request(HEAVY, () => { waited = true; });
    const b = await page();
    assert.equal(await b.takeLock({ steal: true }), true);
    await waits;
    assert.equal(waited, true, 'who waited for it goes on');
    const free = () => webLocks.request(HEAVY, { ifAvailable: true }, (/** @type {unknown} */ lock) => lock !== null);
    assert.equal(await free(), true);

    const third = new Worker(`navigator.locks.request('${HEAVY}', () => {
      require('node:worker_threads').parentPort.postMessage('held');
      return new Promise(() => {});
    }); setInterval(() => {}, 1e6);`, { eval: true });
    await new Promise((r) => { third.once('message', r); });
    const c = await page();
    b.onLockAsked(forEver);
    assert.equal(await c.takeLock({ steal: true }), true);
    assert.equal(await free(), false);
    await third.terminate();
  });

  test('a page from before the take-over keeps the lock: it would go on writing', async () => {
    void locks.request('session-app', {}, () => new Promise(() => {})).catch(() => {});
    const held = [{ name: 'session-app.take-over', clientId: 'this' }, { name: 'session-app', clientId: 'other' }];
    locks.query = async () => ({ held });
    const a = await page();
    assert.equal(await a.takeLock({ steal: true }), false);
    assert.deepEqual([await a.heldByOldPage(), a.holdsLock()], [true, false]);
    held.push({ name: 'session-app.take-over', clientId: 'other' });
    assert.equal(await a.heldByOldPage(), false);
    assert.equal(await a.takeLock({ steal: true }), true);
  });

  test('a holder that needs more than a second to save stops without the lock', async () => {
    const [a, b] = [await page(), await page()];
    await a.takeLock();
    a.onLockAsked(() => new Promise((r) => setTimeout(r, 1200)));
    assert.equal(await b.takeLock({ steal: true }), true);
    await settle();
    assert.deepEqual(a.log, ['save with the lock', 'stop without the lock']);
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual([a.log.length, locks.held, b.holdsLock()], [2, true, true]);
  });

  test('a page that lost the lock does not take it again by itself, even when it is free', async () => {
    const a = await page();
    await a.takeLock();
    locks.drop();
    await settle();
    // Another page may have had the lock, and changed the files, in between.
    assert.deepEqual(a.log, ['stop without the lock']);
    assert.deepEqual([locks.held, a.holdsLock()], [false, false]);
  });

  test('take-over with no other page needs no wait', async () => {
    const a = await page();
    const t0 = Date.now();
    assert.equal(await a.takeLock({ steal: true }), true);
    assert.ok(Date.now() - t0 < 200);
  });

  test('a prerendered page asks only once it is shown', async () => {
    const other = Promise.withResolvers();
    void locks.request('session-app', {}, () => other.promise);
    const a = await page();
    /** @type {any} */ (document).prerendering = true;
    /** @type {boolean|null} */
    let got = null;
    const taken = a.takeLock().then((/** @type {boolean} */ ok) => { got = ok; });
    await new Promise((r) => setTimeout(r, 1700));
    assert.equal(got, null, 'no answer yet, so no "already open"');
    // The visit: the page before it goes away and this one is shown.
    other.resolve();
    /** @type {any} */ (document).prerendering = false;
    document.dispatchEvent(new Event('prerenderingchange'));
    await taken;
    assert.equal(got, true);
  });
});

test('the buttons of the gate are hidden in the markup: an older js/boot.js from the cache does not know them', () => {
  const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
  const [gate] = /** @type {RegExpMatchArray} */ (html.match(/<template id="tpl-session-gate">[^]*?<\/template>/));
  assert.deepEqual([...gate.matchAll(/<div hidden><wa-button data-action="([\w-]+)"/g)].map((m) => m[1]), ['take-over', 'reload']);
  assert.equal(gate.match(/data-action=/g)?.length, 2);
});
