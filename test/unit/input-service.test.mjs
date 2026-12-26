// The instrument-input service (js/audio/input-service.js) on stand-in devices and nodes: quick device choices, a
// device that cannot be opened, an interface that drops out, and the options of the device selects. The sound of the
// chains is checked in test/browser/capture.html.
// Run: node --test test/unit/input-service.test.mjs
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { createInputService, inputErrorText, inputOptions } from '../../js/audio/input-service.js';
import { EV, on } from '../../js/contracts/events.js';

class StandInNode {
  constructor() { this.gain = { value: 1 }; }
  connect() {}
  disconnect() {}
}
Object.assign(globalThis, { GainNode: StandInNode, ChannelSplitterNode: StandInNode, MediaStreamAudioSourceNode: StandInNode });

const sleep = (/** @type {number} */ ms) => new Promise((r) => { setTimeout(r, ms); });

/** A service whose devices A, B and C open after `delays` ms, or fail with the DOMException name in `refuse`. */
function rig() {
  /** @type {Record<string, number>} */ const delays = {};
  /** @type {Record<string, string>} */ const refuse = {};
  const listed = new Set(['A', 'B', 'C']);
  /** @type {any[]} */ const opened = [];
  /** @type {string[]} */ const errors = [];
  /** @type {any} */ let published = null;
  const bus = new EventTarget();
  on(bus, EV.ERROR, (/** @type {any} */ d) => errors.push(d.message));
  const mediaDevices = new EventTarget();
  const svc = createInputService(/** @type {any} */ ({ bus, store: { set: (/** @type {string} */ _k, /** @type {any} */ v) => { published = v; } }, services: {} }), {
    testHooks: false,
    mediaDevices,
    listInputs: async () => [...listed].map((id) => /** @type {any} */ ({ deviceId: id, label: `Interface ${id}`, kind: 'audioinput' })),
    openInput: async (id = 'A') => {
      await sleep(delays[id] ?? 0);
      if (refuse[id]) throw new DOMException('no', refuse[id]);
      const track = Object.assign(new EventTarget(), { label: `Interface ${id}`, live: true, stop() { this.live = false; } });
      opened.push({ id, track });
      return /** @type {any} */ ({ stream: { id, getTracks: () => [track] }, track, settings: { deviceId: id, channelCount: 2 }, release() {} });
    },
  });
  return {
    svc, delays, refuse, listed, opened, errors, mediaDevices,
    get published() { return published; },
    live: () => opened.filter((o) => o.track.live).map((o) => o.id),
    dropOut() {
      const last = opened.at(-1);
      last.track.live = false;
      last.track.dispatchEvent(new Event('ended'));
    },
    async open() {
      await svc.select({ deviceId: 'A' });
      return /** @type {any} */ (await svc.openChain(/** @type {any} */ ({})));
    },
  };
}

describe('choosing a device', () => {
  test('of two quick choices the last one wins, however long the first takes to open', async () => {
    const r = rig();
    const chain = await r.open();
    Object.assign(r.delays, { B: 40, C: 1 });
    await Promise.all([r.svc.select({ deviceId: 'B' }), sleep(5).then(() => r.svc.select({ deviceId: 'C' }))]);
    assert.equal(chain.stream.id, 'C');
    assert.deepEqual([r.published.deviceId, r.published.label], ['C', 'Interface C']);
    assert.deepEqual(r.live(), ['C'], 'every other stream is stopped');
  });

  test('a device that cannot be opened leaves the previous one selected, and choosing it again tries again', async () => {
    const r = rig();
    const chain = await r.open();
    r.refuse.B = 'NotReadableError';
    for (let i = 0; i < 2; i++) {
      await assert.rejects(r.svc.select({ deviceId: 'B' }), { name: 'NotReadableError' });
      assert.deepEqual([r.svc.current.deviceId, r.svc.current.label, r.svc.current.channels], ['A', 'Interface A', 2]);
      assert.equal(r.published.deviceId, 'A');
      assert.equal(chain.stream.id, 'A');
    }
    delete r.refuse.B;
    await r.svc.select({ deviceId: 'B' });
    assert.equal(chain.stream.id, 'B');
  });

  test('without an open chain a choice is only recorded', async () => {
    const r = rig();
    await r.svc.select({ deviceId: 'B' });
    assert.deepEqual([r.opened.length, r.published.deviceId, r.published.label], [0, 'B', 'Interface B']);
  });

  test('a chain opened while a chosen device is opening shares that open', async () => {
    const r = rig();
    const first = await r.open();
    r.dropOut();
    r.delays.B = 20;
    const choice = r.svc.select({ deviceId: 'B' });
    await sleep(5);
    const second = /** @type {any} */ (await r.svc.openChain(/** @type {any} */ ({})));
    await choice;
    assert.deepEqual([first.stream.id, second.stream.id], ['B', 'B']);
    assert.deepEqual(r.opened.map((o) => o.id), ['A', 'B']);
  });
});

describe('an interface that drops out', () => {
  for (const id of ['A', 'C']) {
    test(`choosing ${id === 'A' ? 'the same input again' : 'another input'} feeds the open chains`, async () => {
      const r = rig();
      const chain = await r.open();
      r.dropOut();
      assert.equal(chain.stream, null);
      assert.equal(r.errors.length, 1);
      await r.svc.select({ deviceId: id });
      assert.equal(chain.stream.id, id);
    });
  }

  test('it is opened again once the browser lists it, and never replaced by another input', async () => {
    const r = rig();
    const chain = await r.open();
    r.listed.delete('A');
    r.dropOut();
    r.mediaDevices.dispatchEvent(new Event('devicechange'));
    await sleep(5);
    assert.equal(chain.stream, null, 'another input is still listed');
    r.listed.add('A');
    r.mediaDevices.dispatchEvent(new Event('devicechange'));
    r.mediaDevices.dispatchEvent(new Event('devicechange'));
    await sleep(5);
    assert.equal(chain.stream.id, 'A');
    assert.equal(r.opened.length, 2, 'opened once more');
    chain.close();
    r.mediaDevices.dispatchEvent(new Event('devicechange'));
    await sleep(5);
    assert.equal(r.opened.length, 2, 'no chain needs it now');
  });
});

describe('inputErrorText', () => {
  test('a refused permission names the fix; any other failure keeps the browser’s reason', () => {
    assert.equal(inputErrorText(Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' })),
      'Audio input was blocked. Allow the microphone for this site in the browser’s address bar, then try again.');
    assert.equal(inputErrorText(new Error('Device in use')), 'The audio input could not be opened: Device in use');
    assert.equal(inputErrorText('gone'), 'The audio input could not be opened: gone');
  });
});

describe('inputOptions', () => {
  const list = [{ deviceId: 'a', label: 'Mic' }, { deviceId: 'b', label: '' }];
  const values = (/** @type {any} */ state, /** @type {any[]} */ devices) => inputOptions(state, devices).map((o) => [o.value, o.label]);

  test('nothing before permission, and the test source alone while one is set', () => {
    assert.deepEqual(values({ granted: false, deviceId: 'a', label: 'Mic' }, list), []);
    assert.deepEqual(values(undefined, list), []);
    assert.deepEqual(values({ granted: true, test: true, deviceId: 'test-source', label: 'Test source' }, list), [['test-source', 'Test source']]);
  });

  test('the listed devices, and the saved one when it is not listed', () => {
    assert.deepEqual(values({ granted: true, deviceId: 'a' }, list), [['a', 'Mic'], ['b', 'Input 2']]);
    assert.deepEqual(values({ granted: true, deviceId: 'gone', label: 'Interface' }, list), [['a', 'Mic'], ['b', 'Input 2'], ['gone', 'Interface']]);
  });

  test('"Default input" when no device is chosen or listed', () => {
    assert.deepEqual(values({ granted: true, deviceId: '' }, []), [['', 'Default input']]);
    assert.deepEqual(values({ granted: true, deviceId: '' }, list).at(-1), ['', 'Default input']);
    assert.deepEqual(values({ granted: true, deviceId: '' }, [{ deviceId: 'default', label: 'Default - Mic' }]), [['default', 'Default - Mic']]);
  });
});
