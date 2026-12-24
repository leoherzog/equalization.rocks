// The screen wake lock (js/ui/wake-lock.js) on the app's own store and a stand-in Screen Wake Lock API.
// Run: node --test test/unit/wake-lock.test.mjs
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { createStore } from '../../js/state/store.js';
import { installWakeLock } from '../../js/ui/wake-lock.js';

const settle = () => new Promise((r) => { setTimeout(r, 0); });

function rig() {
  const store = createStore({ transport: { state: 'stopped' }, imports: {} });
  const doc = /** @type {any} */ (Object.assign(new EventTarget(), { visibilityState: 'visible' }));
  const r = {
    store, requests: 0, held: 0, refuse: false, /** @type {Promise<void>|null} */ gate: null,
    async play(/** @type {string} */ state) { store.set('transport', { state }); await settle(); },
    async show(/** @type {string} */ v) { doc.visibilityState = v; doc.dispatchEvent(new Event('visibilitychange')); await settle(); },
  };
  const wakeLock = /** @type {any} */ ({
    async request() {
      r.requests += 1;
      await r.gate;
      if (r.refuse) throw new DOMException('low battery', 'NotAllowedError');
      r.held += 1;
      return { async release() { r.held -= 1; } };
    },
  });
  installWakeLock({ store }, { wakeLock, doc });
  return r;
}

describe('installWakeLock', () => {
  test('held from count-in to pause, asked for once', async () => {
    const r = rig();
    for (const state of ['count-in', 'playing', 'playing']) await r.play(state);
    assert.deepEqual([r.requests, r.held], [1, 1]);
    await r.play('paused');
    assert.equal(r.held, 0);
  });

  test('held while an import is queued or runs, not for a failed one', async () => {
    const r = rig();
    for (const [status, held] of /** @type {const} */ ([['queued', 1], ['running', 1], ['failed', 0]])) {
      r.store.set('imports.job-1', { status });
      await settle();
      assert.equal(r.held, held, status);
    }
  });

  test('given up while the page is hidden and asked for again on return', async () => {
    const r = rig();
    await r.play('playing');
    await r.show('hidden');
    assert.equal(r.held, 0);
    await r.show('visible');
    assert.deepEqual([r.requests, r.held], [2, 1]);
  });

  test('a request that resolves after a pause is released, and quick changes leave one lock', async () => {
    const r = rig();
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
    const r = rig();
    r.refuse = true;
    for (let i = 0; i < 3; i++) await r.play('playing');
    assert.equal(r.requests, 1);
    installWakeLock({ store: r.store }, { wakeLock: /** @type {any} */ (null), doc: /** @type {any} */ (null) });
  });
});
