// The stored signal chain and its tail (effects.js). Run: node --test test/unit/chain-store.test.mjs
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { EFFECTS, chainTail, packChain, unpackChain } from '../../effects.js';

const effect = (type, params = {}) => ({ type, params: { ...EFFECTS[type].defaults, ...params } });
const stored = (chain, outputVolume = 100) => unpackChain(JSON.stringify({ v: 1, chain, outputVolume }));

describe('the stored chain', () => {
  test('every setting has a range, and its default lies within', () => {
    for (const [type, { defaults, ranges }] of Object.entries(EFFECTS)) {
      assert.deepEqual(Object.keys(ranges), Object.keys(defaults), type);
      for (const [key, [min, max]] of Object.entries(ranges)) {
        assert.ok(min < max && defaults[key] >= min && defaults[key] <= max, `${type}.${key}`);
      }
    }
  });

  test('all seven effects and the volume come back in their order, without ids and nodes', () => {
    const chain = Object.keys(EFFECTS).reverse().map((type) => effect(type));
    chain[1].params.attack = 7;
    const kept = chain.map((e, i) => ({ id: `id-${i}`, _audioNodes: { type: e.type }, ...e }));
    const text = packChain(kept, 35);
    assert.deepEqual(JSON.parse(text), { v: 1, chain, outputVolume: 35 });
    assert.deepEqual(unpackChain(text), { chain, outputVolume: 35 });
  });

  test('numbers out of range are clamped, for the delay to 1 to 2,000 ms on every device', () => {
    const { chain, outputVolume } = stored([
      effect('reverb', { decay: 1e9, mix: -5 }), effect('delay', { time: 0 }), effect('delay', { time: 1e9 }),
      effect('delay', { time: 7 }), effect('equalization', { sub: -99, air: 99 }),
    ], 400);
    assert.deepEqual(chain[0].params, { decay: 5, mix: 0 });
    assert.deepEqual(chain.slice(1, 4).map((e) => e.params.time), [1, 2000, 7]);
    assert.equal(chain[4].params.sub, -12);
    assert.equal(chain[4].params.air, 12);
    assert.equal(outputVolume, 100);
  });

  test('a value that is no number takes its default, a setting that nobody knows goes', () => {
    const { chain, outputVolume } = stored([{ type: 'reverb', params: { decay: '3', mix: null, size: 4 } }, { type: 'panner' }], 'loud');
    assert.deepEqual(chain, [effect('reverb'), effect('panner')]);
    assert.equal(outputVolume, 100);
  });

  test('unknown effects are left out', () => {
    assert.deepEqual(stored([{ type: 'flanger', params: {} }, { type: 'toString' }, null, 5, effect('gate')]).chain, [effect('gate')]);
  });

  test('anything else is an empty chain at full volume', () => {
    for (const text of [null, '', '{', 'null', '[]', '7', '{"v":2,"chain":[{"type":"gate"}],"outputVolume":5}', '{"v":1,"chain":{}}']) {
      assert.deepEqual(unpackChain(text), { chain: [], outputVolume: 100 }, String(text));
    }
  });
});

describe('the tail', () => {
  test('is as long as echoes and reverb need to fall silent, one after the other', () => {
    assert.equal(chainTail([]), 0);
    assert.equal(chainTail([effect('compressor'), effect('distortion')]), 0);
    assert.equal(chainTail([effect('reverb', { decay: 3 })]), 3);
    assert.equal(chainTail([effect('delay', { time: 500, feedback: 0 })]), 0.5);
    // At half the gain an echo loses 6 dB: ten of them after the first are 60 dB down.
    assert.ok(Math.abs(chainTail([effect('delay', { time: 100, feedback: 50 })]) - 1.1) < 0.01);
    assert.ok(Math.abs(chainTail([effect('delay', { time: 100, feedback: 50 }), effect('reverb', { decay: 2 })]) - 3.1) < 0.01);
  });

  test('ends also at the longest delay with full feedback', () => {
    const tail = chainTail([effect('delay', { time: 2000, feedback: 100 })]);
    assert.ok(tail > 60 && tail < 300, String(tail));
  });
});
