// The screen wake lock of Session Musician (js/ui/wake-lock.js) on the app's own store, the page's one lock
// (shared/wake-lock.js) and a stand-in Screen Wake Lock API.
// Run: node --test test/unit/wake-lock.test.mjs
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { createStore } from '../../js/state/store.js';
import { installWakeLock } from '../../js/ui/wake-lock.js';
import { readDevice, setDevice } from '../../shared/device.js';

const settle = () => new Promise((r) => { setTimeout(r, 5); });
const GLOBALS = ['navigator', 'document', 'addEventListener', 'removeEventListener'];
const saved = GLOBALS.map((name) => /** @type {const} */ ([name, Object.getOwnPropertyDescriptor(globalThis, name)]));
let page = 0;

afterEach(() => {
  for (const [name, own] of saved) {
    if (own) Object.defineProperty(globalThis, name, own);
    else delete (/** @type {any} */ (globalThis))[name];
  }
});

/** A new page with its own copy of the shared module. @param {{ afterStopMs?: number }} [o] */
async function rig({ afterStopMs = 0 } = {}) {
  const store = createStore({ transport: { state: 'stopped' }, imports: {} });
  const doc = /** @type {any} */ (Object.assign(new EventTarget(), { visibilityState: 'visible' }));
  const win = new EventTarget();
  /** @type {any[]} */
  const locks = [];
  const r = {
    store, requests: 0, refuse: false, /** @type {Promise<void>|null} */ gate: null,
    get held() { return locks.filter((l) => !l.released).length; },
    async play(/** @type {string} */ state) { store.set('transport', { state }); await settle(); },
    async show(/** @type {string} */ v) { doc.visibilityState = v; doc.dispatchEvent(new Event('visibilitychange')); await settle(); },
    /** The system takes the lock away. */
    async drop() { locks.at(-1).release(); await settle(); },
    async tap(type = 'pointerup') { win.dispatchEvent(new Event(type)); await settle(); },
  };
  const wakeLock = {
    async request() {
      r.requests += 1;
      await r.gate;
      if (r.refuse) throw new DOMException('low battery', 'NotAllowedError');
      const lock = Object.assign(new EventTarget(), {
        released: false,
        async release() {
          if (lock.released) return;
          lock.released = true;
          lock.dispatchEvent(new Event('release'));
        },
      });
      locks.push(lock);
      return lock;
    },
  };
  const globals = {
    navigator: { wakeLock }, document: doc, addEventListener: win.addEventListener.bind(win), removeEventListener: win.removeEventListener.bind(win),
  };
  for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  page += 1;
  const { holdAwake } = await import(`../../shared/wake-lock.js?page=${page}`);
  installWakeLock({ store }, { hold: holdAwake, afterStopMs });
  return { r, holdAwake };
}

describe('installWakeLock', () => {
  test('held from count-in to pause, asked for once', async () => {
    const { r } = await rig();
    for (const state of ['count-in', 'playing', 'playing']) await r.play(state);
    assert.deepEqual([r.requests, r.held], [1, 1]);
    await r.play('paused');
    assert.equal(r.held, 0);
  });

  test('held while an import is queued or runs, not for a failed one', async () => {
    const { r } = await rig();
    for (const [status, held] of /** @type {const} */ ([['queued', 1], ['running', 1], ['failed', 0]])) {
      r.store.set('imports.job-1', { status });
      await settle();
      assert.equal(r.held, held, status);
    }
  });

  test('not held by an import that waits behind a paused one', async () => {
    const { r } = await rig();
    r.store.set('imports.job-2', { status: 'queued' });
    for (const [status, held] of /** @type {const} */ ([['running', 1], ['paused', 0], ['running', 1]])) {
      r.store.set('imports.job-1', { status });
      await settle();
      assert.equal(r.held, held, status);
    }
  });

  test('given up while the page is hidden and asked for again on return', async () => {
    const { r } = await rig();
    await r.play('playing');
    await r.show('hidden');
    assert.equal(r.held, 0);
    await r.show('visible');
    assert.deepEqual([r.requests, r.held], [2, 1]);
  });

  test('a request that resolves after a pause is released, and quick changes leave one lock', async () => {
    const { r } = await rig();
    /** @type {() => void} */ let go = () => {};
    r.gate = new Promise((res) => { go = () => res(undefined); });
    await r.play('playing');
    await r.play('paused');
    go();
    await settle();
    assert.equal(r.held, 0);
    r.gate = new Promise((res) => { go = () => res(undefined); });
    for (const state of ['playing', 'paused', 'playing']) await r.play(state);
    go();
    await settle();
    assert.equal(r.held, 1);
    await r.play('paused');
    assert.equal(r.held, 0);
  });

  test('a refusal is ignored and not repeated on every transport update', async () => {
    const { r } = await rig();
    r.refuse = true;
    for (let i = 0; i < 3; i++) await r.play('playing');
    assert.equal(r.requests, 1);
  });

  test('on a phone or tablet the screen stays on for a while after a stop', async () => {
    const { r } = await rig({ afterStopMs: 60 });
    await r.play('playing');
    await r.play('paused');
    assert.equal(r.held, 1, 'just after the stop');
    await r.play('playing');
    await new Promise((res) => { setTimeout(res, 80); });
    assert.deepEqual([r.requests, r.held], [1, 1], 'played again in time');
    await r.play('stopped');
    await r.play('stopped');
    await new Promise((res) => { setTimeout(res, 80); });
    assert.equal(r.held, 0, 'after the time');
  });

  test('the device says how long: 5 minutes on an iPhone, no time on a computer', async (t) => {
    t.after(() => setDevice(null));
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const later = () => new Promise((res) => { setImmediate(res); });
    for (const [ios, ms] of /** @type {const} */ ([[true, 300000], [false, 0]])) {
      setDevice(readDevice({ CSS: { supports: () => ios } }));
      const store = createStore({ transport: { state: 'playing' }, imports: {} });
      let held = 0;
      installWakeLock({ store }, { hold: () => { held += 1; return () => { held -= 1; }; } });
      store.set('transport', { state: 'count-in' });
      await later();
      store.set('transport', { state: 'stopped' });
      await later();
      if (ms) {
        t.mock.timers.tick(ms - 1);
        assert.equal(held, 1, 'just before the end');
        t.mock.timers.tick(1);
      }
      assert.equal(held, 0);
    }
  });
});

describe('holdAwake', () => {
  test('one lock for all holds; a second release changes nothing', async () => {
    const { r, holdAwake } = await rig();
    const a = holdAwake('import');
    const b = holdAwake('mixer');
    await settle();
    a();
    a();
    await settle();
    assert.deepEqual([r.requests, r.held], [1, 1], 'the other hold still counts');
    b();
    b();
    await settle();
    assert.equal(r.held, 0);
  });

  test('after a refusal the next tap or key asks again, once', async () => {
    const { r, holdAwake } = await rig();
    for (const type of ['pointerup', 'keydown']) {
      r.requests = 0;
      r.refuse = true;
      const release = holdAwake('import');
      await settle();
      await r.tap(type);
      assert.deepEqual([r.requests, r.held], [2, 0], `${type}: refused again`);
      r.refuse = false;
      await r.tap(type);
      await r.tap(type);
      assert.deepEqual([r.requests, r.held], [3, 1], type);
      release();
      await settle();
      assert.equal(r.held, 0);
    }
  });

  test('asked for again when the system drops the lock of a visible page, not of a hidden one', async () => {
    const { r, holdAwake } = await rig();
    const release = holdAwake('import');
    await settle();
    await r.drop();
    assert.deepEqual([r.requests, r.held], [2, 1]);
    await r.show('hidden');
    assert.deepEqual([r.requests, r.held], [2, 0]);
    release();
    await r.show('visible');
    assert.deepEqual([r.requests, r.held], [2, 0]);
  });

  test('without the API nothing happens', async () => {
    const { holdAwake } = await rig();
    Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true });
    holdAwake('import')();
  });
});
