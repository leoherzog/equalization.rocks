// Tier B's bleed estimate per part (js/bench/warp-render.js, D35): the follower's bleed gain and
// noise floor come from the first TIER_B.calibS of a mic in which the part is silent. 'start' takes the render's
// mic itself, which holds only where the part is tacet there; 'muted' rebuilds the exact instrument-muted mic from
// the render's own delayed bleed and the noise it added (`mutedMic`). The render itself needs Web Audio; these
// tests build the mic the way its graph does (float32 gains and sums, a whole-sample delay) from known signals.
// tierB itself runs here with its Web Audio steps replaced, and the in-app Tier B (js/ui/bench-view.js) up to its
// reference read, with a fake io worker and a fake OPFS: its refusals and the reference file of the player's part.
//
//   node --test test/unit/warp-render.test.mjs

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { TIER_B, mutedMic, tierBBleed, estimateBleed, tierB, warpSchedule } from '../../js/bench/warp-render.js';
import { syntheticGt } from '../../js/bench/ground-truth.js';
import { runSelftest } from '../../js/ui/bench-view.js';
import { setWorkerFactory, terminateWorker } from '../../js/util/worker-pool.js';
import { KIND, OP } from '../../js/contracts/messages.js';
import { SAMPLE_RATE, FEATURE_VERSION } from '../../js/contracts/constants.js';
import { STEMS_4, STEMS_6, instrumentStem } from '../../js/contracts/stems.js';
import { songPaths } from '../../js/storage/song-store.js';
import { takeText } from '../../js/bench/takes.js';
import { getDevice, LIMITS, setDevice } from '../../shared/device.js';
import { makeRng, ks, midiHz } from '../fixtures/ks-guitar.mjs';

const SR = 44100;
const RT = TIER_B.rtFrames;
/** The bleed gain estimateBleedGain reports for a bleed at TIER_B.bleedDb: 1.5 × 10^(−20/10). */
const G_BLEED = 1.5 * 10 ** (TIER_B.bleedDb / 10);

/** Seeded standard-normal samples (Box–Muller on makeRng's uniforms). @param {number} n @param {number} sigma @param {number} seed */
function gaussian(n, sigma, seed) {
  const rng = makeRng(seed);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = sigma * rng.normal();
  return out;
}

/**
 * A backing tap: a broadband band pad (noise at −10 dBFS RMS under a slow swell) with a kick and snare every
 * half second, as the other stems of a song would bleed.
 * @param {number} seconds @param {number} seed
 */
function backing(seconds, seed) {
  const n = Math.round(seconds * SR);
  const pad = gaussian(n, 10 ** (-10 / 20), seed);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = pad[i] * (0.75 + 0.25 * Math.sin((2 * Math.PI * i) / (1.7 * SR)));
  const hit = gaussian(Math.round(0.06 * SR), 0.5, seed + 1);
  for (let t = 0.25; t < seconds - 0.1; t += 0.5) {
    const at = Math.round(t * SR);
    for (let k = 0; k < hit.length && at + k < n; k++) out[at + k] += hit[k] * Math.exp(-k / (0.012 * SR)) + 0.6 * Math.sin((2 * Math.PI * 60 * k) / SR) * Math.exp(-k / (0.02 * SR));
  }
  return out;
}

/**
 * The player's part: Karplus-Strong notes (a bass-and-guitar line, one every 0.25 s) from `fromS` on, silent
 * (exact zeros) before.
 * @param {number} seconds @param {number} fromS @param {number} seed
 */
function part(seconds, fromS, seed) {
  const rng = makeRng(seed);
  const out = new Float32Array(Math.round(seconds * SR));
  const notes = [40, 47, 52, 55, 45, 52, 57, 60];
  let k = 0;
  for (let t = fromS; t < seconds - 0.5; t += 0.25, k++) {
    const p = ks(rng, midiHz(notes[k % notes.length]), 0.5, 0.5, 0.996);
    const at = Math.round(t * SR);
    for (let j = 0; j < p.length && at + j < out.length; j++) out[at + j] += 0.35 * p[j];
  }
  return out;
}

/**
 * The render's mic channel, as its graph computes it: the part's chain output and the bleed gain node meet at the
 * delay's input (one float32 sum), the delay moves them RT whole samples, and the noise joins at the output (a
 * second float32 sum). The part goes in as its chain's output (drive, tilt and level are not needed here).
 * @param {Float32Array} partOut @param {Float32Array} bleed @param {Float32Array} noise
 */
function renderMic(partOut, bleed, noise) {
  const g = Math.fround(10 ** (TIER_B.bleedDb / 20));
  const out = new Float32Array(noise.length);
  for (let i = 0; i < out.length; i++) {
    const j = i - RT;
    const atDelay = j >= 0 ? Math.fround(partOut[j] + Math.fround(g * bleed[j])) : 0;
    out[i] = Math.fround(atDelay + noise[i]);
  }
  return out;
}

/** A Tier B render's fields that the bleed estimate reads, for a part entering at `fromS`. */
function render({ seconds = 10, fromS = 0, seed = 11 } = {}) {
  const bleed = backing(seconds, seed);
  const noise = gaussian(bleed.length, 10 ** (TIER_B.noiseDbfs / 20), seed + 100);
  const live = renderMic(part(seconds, fromS, seed + 200), bleed, noise);
  return { live, bleed, noise, rtFrames: RT, sr: SR };
}

/**
 * Assert two sample arrays are equal, value for value (a failure names the first difference instead of diffing
 * hundreds of thousands of samples).
 * @param {ArrayLike<number>} a @param {ArrayLike<number>} b @param {string} msg
 */
function sameSamples(a, b, msg) {
  assert.equal(a.length, b.length, `${msg}: length`);
  for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) assert.fail(`${msg}: sample ${i} is ${a[i]}, expected ${b[i]}`);
}

/** Median of the bands with a positive gain (as tierB reports it). @param {number[]} G */
function medianG(G) {
  const s = G.filter((x) => x > 0).sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

describe('Tier B bleed estimate per part (D35)', () => {
  test('mutedMic is deterministic and equals the render’s mic without the part, sample for sample', () => {
    const r = render({ seconds: 3 });
    const bleed0 = Float32Array.from(r.bleed);
    const noise0 = Float32Array.from(r.noise);
    const a = mutedMic(r.bleed, r.noise);
    const b = mutedMic(r.bleed, r.noise, { rtFrames: RT, bleedDb: TIER_B.bleedDb });
    assert.ok(a instanceof Float32Array && a.length === r.noise.length);
    sameSamples(a, b, 'two calls');
    sameSamples(a, renderMic(new Float32Array(r.bleed.length), r.bleed, r.noise), 'the graph’s mic with a silent part');
    sameSamples(a.subarray(0, RT), r.noise.subarray(0, RT), 'only the noise before the round trip');
    assert.notEqual(a[RT + 100], r.noise[RT + 100], 'the bleed after it');
    sameSamples(r.bleed, bleed0, 'bleed untouched');
    sameSamples(r.noise, noise0, 'noise untouched');
    // `frames` builds a prefix; a gain of 0 dB is the bleed itself, delayed.
    sameSamples(mutedMic(r.bleed, r.noise, { frames: 5000 }), a.subarray(0, 5000), 'a prefix');
    assert.equal(mutedMic(r.bleed, r.noise, { frames: 10 * r.noise.length }).length, r.noise.length);
    const plain = mutedMic(r.bleed, new Float32Array(r.noise.length), { bleedDb: 0 });
    sameSamples(plain.subarray(RT), r.bleed.subarray(0, r.bleed.length - RT), 'the bleed at 0 dB');
  });

  test('estimateBleed on the muted mic recovers the bleed gain: median G within 5 % of 1.5 × 10^(−20/10)', () => {
    const r = render();
    const est = estimateBleed(mutedMic(r.bleed, r.noise), r.bleed, { rtFrames: RT });
    const g = medianG(est.bleedG);
    assert.ok(Math.abs(g / G_BLEED - 1) <= 0.05, `median G ${g} against ${G_BLEED}`);
    assert.ok(est.bleedG.filter((x) => x > 0).length > 60, 'most bands estimated');
    // tierBBleed('muted') is this estimate over the first TIER_B.calibS.
    assert.deepEqual(tierBBleed(r, { bleedFrom: 'muted' }), est);
  });

  test('with the part playing in the first 5 s, the mic’s own estimate is far off; the muted one is not', () => {
    const r = render({ fromS: 0 });
    const start = tierBBleed(r, { bleedFrom: 'start' });
    assert.deepEqual(start, estimateBleed(r.live, r.bleed, { rtFrames: RT }), "'start' is today's estimate");
    const gs = medianG(start.bleedG);
    assert.ok(gs > 2 * G_BLEED, `the contaminated estimate ${gs} is not far above ${G_BLEED}`);
    const gm = medianG(tierBBleed(r, { bleedFrom: 'muted' }).bleedG);
    assert.ok(Math.abs(gm / G_BLEED - 1) <= 0.05, `muted: median G ${gm} against ${G_BLEED}`);
  });

  test("'start' and 'muted' are equal when the part is silent in the window", () => {
    // The part enters at 7 s, after the 5 s window and its round trip.
    const r = render({ fromS: 7 });
    const muteMic = mutedMic(r.bleed, r.noise);
    const at = Math.round(7.2 * SR);
    sameSamples(r.live.subarray(0, at - SR), muteMic.subarray(0, at - SR), 'the mic is the muted mic before the part');
    assert.ok(r.live.subarray(at).some((v, i) => v !== muteMic[at + i]), 'the part plays later');
    const start = tierBBleed(r, { bleedFrom: 'start' });
    const muted = tierBBleed(r, { bleedFrom: 'muted' });
    assert.deepEqual(muted, start);
    assert.ok(Math.abs(medianG(start.bleedG) / G_BLEED - 1) <= 0.05);
  });

  test('bad arguments are refused; the app estimates on the muted mic, the Tier B test page keeps the default', async () => {
    const r = render({ seconds: 6 });
    assert.throws(() => tierBBleed(r, { bleedFrom: 'mic' }), RangeError);
    const { noise: _n, ...noNoise } = r;
    assert.throws(() => tierBBleed(noNoise, { bleedFrom: 'muted' }), TypeError);
    assert.deepEqual(tierBBleed(noNoise), tierBBleed(r, { bleedFrom: 'start' }), "'start' is the default and needs no noise");
    // Refused before anything is rendered (no Web Audio in Node).
    await assert.rejects(tierB({ bleedFrom: 'first-seconds' }), RangeError);
    const view = fs.readFileSync(new URL('../../js/ui/bench-view.js', import.meta.url), 'utf8');
    const at = view.indexOf('await tierB({');
    assert.ok(at > 0, 'the in-app Tier B call');
    assert.match(view.slice(at, view.indexOf('});', at)), /\bbleedFrom: 'muted'/, 'the in-app call estimates on the muted mic');
    const page = fs.readFileSync(new URL('../browser/follower-tierB.html', import.meta.url), 'utf8');
    assert.doesNotMatch(page, /bleedFrom/, 'the guitar Tier B page keeps the default');
  });
});

describe('tierB without Web Audio: the estimate reaches the follower and the report', () => {
  /**
   * tierB's Web Audio steps replaced: the stretcher offset is given, every render is `r` (the mic of a part playing
   * from 0 s, with the warp's own schedule and truth for the curve asked for), and every follower run is recorded.
   * @param {ReturnType<typeof render>} r
   */
  function steps(r) {
    /** @type {any[]} */
    const renders = [];
    /** @type {any[]} */
    const runs = [];
    return {
      renders,
      runs,
      measureStretchOffset: async () => ({ offsetS: 0.0012, psr: 40 }),
      renderWarped: async (/** @type {any} */ o) => {
        renders.push(o);
        const { pieces, liveDurationS, jumpAt } = warpSchedule({ curve: o.curve, durationS: r.live.length / SR });
        return {
          ...r, gt: syntheticGt(pieces, { delayS: o.rtFrames / SR + o.offsetS }), edges: [], schedule: pieces, liveDurationS,
          renderMs: 0, jumpAt, jumpMode: null, offsetS: o.offsetS,
        };
      },
      streamFollower: (/** @type {any} */ o) => {
        runs.push(o);
        return { updates: [], diag: [], relocations: 0, edgeLog: [] };
      },
    };
  }
  const args = { ref: { nRef: 1 }, grid: {}, stem: new Float32Array(SR), others: [new Float32Array(SR)], variants: ['drift', 'step'] };

  /**
   * Every variant reports the estimate `want` from `from` and configures its follower with exactly that estimate.
   * @param {any} res @param {ReturnType<typeof steps>} st @param {{bleedG: number[], noiseFloorDb: number}} want @param {string} from
   */
  function sameEstimate(res, st, want, from) {
    assert.deepEqual(Object.keys(res.variants), ['drift', 'step']);
    assert.deepEqual(st.renders.map((o) => o.curve), ['drift', 'step'], 'one render per curve');
    assert.ok(st.renders.every((o) => o.offsetS === 0.0012), 'the measured stretcher offset reaches the render');
    for (const [k, name] of ['drift', 'step'].entries()) {
      assert.deepEqual(res.variants[name].bleed, { medianG: medianG(want.bleedG), noiseFloorDb: want.noiseFloorDb, from }, name);
      const configure = st.runs[k].controls.find((/** @type {any} */ c) => c.op === 'configure');
      assert.deepEqual(configure.args.bleedG, want.bleedG, `${name}: the follower’s bleed gain`);
      assert.equal(configure.args.noiseFloorDb, want.noiseFloorDb, `${name}: the follower’s noise floor`);
    }
  }

  test("the default is 'start' (the guitar Tier B page): the mic’s own first seconds", async () => {
    const r = render({ fromS: 0 });
    const st = steps(r);
    const res = await tierB(args, st);
    assert.deepEqual(res.offset, { offsetS: 0.0012, psr: 40 });
    const want = tierBBleed(r, { bleedFrom: 'start' });
    sameEstimate(res, st, want, 'start');
    assert.ok(res.variants.drift.bleed.medianG > 2 * G_BLEED, 'with the part playing from 0 s that estimate is far off');
  });

  test("bleedFrom 'muted' (the app) estimates on the instrument-muted mic: right although the part plays from 0 s", async () => {
    const r = render({ fromS: 0 });
    const st = steps(r);
    const res = await tierB({ ...args, bleedFrom: 'muted' }, st);
    const want = tierBBleed(r, { bleedFrom: 'muted' });
    sameEstimate(res, st, want, 'muted');
    const g = res.variants.drift.bleed.medianG;
    assert.ok(Math.abs(g / G_BLEED - 1) <= 0.05, `median G ${g} against ${G_BLEED}`);
  });

  test('renderWarped returns the very noise it adds to the mic (the muted mic is rebuilt from it)', () => {
    // renderWarped needs an OfflineAudioContext, so this reads its source: the array that fills the noise buffer
    // is the one returned as `noise`, and nothing else touches it.
    const src = fs.readFileSync(new URL('../../js/bench/warp-render.js', import.meta.url), 'utf8');
    const at = src.indexOf('export async function renderWarped(');
    assert.ok(at > 0);
    const body = src.slice(at, src.indexOf('\n}\n', at));
    const set = body.match(/\bnoiseBuf\.getChannelData\(0\)\.set\((\w+)\);/);
    assert.ok(set, 'the noise buffer is filled from one array');
    const name = set[1];
    assert.match(body, new RegExp(`\\bconst ${name} = gaussianNoise\\(length, 10 \\*\\* \\(TIER_B\\.noiseDbfs / 20\\), seed\\);`));
    assert.match(body, new RegExp(`\\breturn \\{[^}]*\\bnoise: ${name}\\b[,}]`));
    assert.equal(body.match(new RegExp(`\\b${name}\\b`, 'g'))?.length, 3, `${name} is declared, copied into the buffer and returned, nothing more`);
  });
});

describe('the in-app Tier B (js/ui/bench-view.js): the part, its refusals and its reference', () => {
  const SONG = 'ab'.repeat(32);
  /** @param {string} modelId @param {string} stem */
  const entry = (modelId, stem) => ({ sr: SAMPLE_RATE, featureVersion: FEATURE_VERSION, modelId, stem, file: 'f' });
  /**
   * An open song as the session service shows it: the model, its references, the part, and an intensity table of
   * 8 bars when `levels` is given (every stem at −10 dB except the ones named).
   * @param {{ modelId?: string, instrument?: string, stem?: string, refs?: any[], levels?: Record<string, number> }} [o]
   */
  const session = ({ modelId = 'htdemucs6s', instrument = 'guitar', stem, refs, levels } = {}) => {
    const stems = modelId === 'scnet4' ? STEMS_4 : STEMS_6;
    return {
      songId: SONG, loaded: true, grid: {}, instrument, instrumentStem: stem ?? instrumentStem(/** @type {any} */ (modelId), /** @type {any} */ (instrument)),
      analysis: levels ? { intensity: { stems: [...stems], barDb: stems.map((st) => Array(8).fill(levels[st] ?? -10)) } } : {},
      manifest: { songId: SONG, frames: 4410, durationS: 0.1, separation: { modelId }, followerRefs: refs ?? [entry(modelId, instrumentStem(/** @type {any} */ (modelId), 'guitar'))] },
    };
  };
  /** Run the Tier B self-test (not mounted, so no rows are drawn; no import queue). @param {any} s */
  const run = (s) => runSelftest({ services: { session: s }, announce() {} }, 'tier-b');

  test('no self-test runs on a phone or tablet: they load the models of a computer or the stems once more', async (t) => {
    t.after(() => setDevice(null));
    setWorkerFactory(() => assert.fail('no worker'));
    t.after(() => setWorkerFactory(null));
    for (const tier of ['mid', 'low', 'mini']) {
      setDevice({ ...getDevice(), tier, limits: LIMITS[tier] });
      for (const name of ['benchmark', 'istft', 'gpu-vs-cpu', 'full-parity', 'tier-b']) {
        const r = await runSelftest({ services: { session: session() }, announce() {} }, name);
        assert.deepEqual(r, { ok: false, refused: 'This device has too little memory for the self-tests.', rows: [] }, `${tier}, ${name}`);
      }
    }
  });

  test('refused without an open song, for a part a take could not follow, and without that part’s reference', async () => {
    const noSong = 'Open a song first: Tier B uses its reference and stems.';
    assert.deepEqual(await run(null), { ok: false, refused: noSong, rows: [] });
    assert.equal((await run({ ...session(), loaded: false })).refused, noSong);
    // A bass stem that holds almost none of the part, with or without its reference.
    const bassRefs = [entry('htdemucs6s', 'guitar'), entry('htdemucs6s', 'bass')];
    assert.deepEqual(await run(session({ instrument: 'bass', refs: bassRefs, levels: { bass: -80 } })), { ok: false, refused: takeText('part-missing', 'bass'), rows: [] });
    assert.equal((await run(session({ instrument: 'keys', refs: [entry('htdemucs6s', 'guitar')], levels: { piano: -80 } }))).refused, takeText('part-missing', 'keys'));
    // Only another stem's and another model's bass reference: not this part's.
    assert.deepEqual(await run(session({ instrument: 'bass', refs: [entry('htdemucs6s', 'guitar'), entry('htdemucs6s', 'drums'), entry('scnet4', 'bass')] })),
      { ok: false, refused: 'This song’s bass reference is not ready yet.', rows: [] });
    assert.equal((await run(session({ instrument: 'vocals' }))).refused, 'This song’s vocal reference is not ready yet.');
    assert.equal((await run(session({ refs: [entry('htdemucs6s', 'bass')] }))).refused, 'This song’s guitar reference is not ready yet.');
  });

  test('it loads the model’s stems and reads the part’s own reference file', async (t) => {
    /** @type {string[][]} the OPFS files asked for */
    const reads = [];
    /** @type {any[]} */
    const loads = [];
    // The io worker answers io/load-stems (the stems stay silent).
    class FakeIo extends EventTarget {
      /** @param {any} msg */
      postMessage(msg) {
        if (msg?.kind !== KIND.REQ) return;
        if (msg.op === OP.IO_LOAD_STEMS) loads.push(msg.args);
        queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: { kind: KIND.RES, id: msg.id, ok: true, result: {} } })));
      }
      terminate() {}
    }
    setWorkerFactory(() => new FakeIo());
    // OPFS where every directory exists and no file does.
    const dirHandle = (/** @type {string[]} */ path) => ({
      getDirectoryHandle: async (/** @type {string} */ name) => dirHandle([...path, name]),
      getFileHandle: async (/** @type {string} */ name) => {
        reads.push([...path, name]);
        throw new DOMException(`no file ${name}`, 'NotFoundError');
      },
    });
    const nav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { storage: { getDirectory: async () => dirHandle([]) } } });
    t.after(() => {
      terminateWorker('io');
      setWorkerFactory(null);
      if (nav) Object.defineProperty(globalThis, 'navigator', nav);
      else delete (/** @type {any} */ (globalThis)).navigator;
    });
    /** The reference file one run reads (it then fails: Node has no Web Audio). @param {any} s */
    const refRead = async (s) => {
      reads.length = 0;
      loads.length = 0;
      const res = await run(s);
      assert.deepEqual(res, { ok: false, rows: [] }, 'not refused; it stops at the missing file');
      assert.equal(loads.length, 1, 'the stems were loaded first');
      assert.deepEqual(loads[0].paths, songPaths(SONG).stems(s.manifest.separation.modelId));
      assert.equal(reads.length, 1, JSON.stringify(reads));
      return reads[0];
    };
    const expect = (/** @type {string[]} */ got, /** @type {string[]} */ want) => assert.deepEqual(got.slice(-want.length), want);
    const bass = await refRead(session({ instrument: 'bass', refs: [entry('htdemucs6s', 'guitar'), entry('htdemucs6s', 'bass')] }));
    expect(bass, songPaths(SONG).followerRef(SAMPLE_RATE, 'htdemucs6s', 'bass'));
    assert.equal(bass.at(-1), 'follower-44100-f2-htdemucs6s-bass.bin');
    const guitar = await refRead(session({ refs: [entry('htdemucs6s', 'guitar'), entry('htdemucs6s', 'bass')] }));
    assert.equal(guitar.at(-1), 'follower-44100-f2-htdemucs6s-guitar.bin');
    const keys4 = await refRead(session({ modelId: 'scnet4', instrument: 'keys' }));
    assert.equal(keys4.at(-1), 'follower-44100-f2-scnet4-other.bin');
    const drums4 = await refRead(session({ modelId: 'scnet4', instrument: 'drums', refs: [entry('scnet4', 'other'), entry('scnet4', 'drums')] }));
    assert.equal(drums4.at(-1), 'follower-44100-f2-scnet4-drums.bin');
  });
});
