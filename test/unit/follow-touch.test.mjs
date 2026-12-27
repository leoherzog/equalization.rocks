// Follow mode, the microphone, calibration and takes on phones and tablets (ARCHITECTURE.md §8.6, §10.1, §10.2, §15.9), on
// stand-ins: the audio session of WebKit, inputs whose tracks go silent and end, one tap from off to listening, the guided
// setup, and what an interruption or a restart of the audio leaves. test/browser/specs/follow.spec.mjs shows the same in a page.
// Run: node --test test/unit/follow-touch.test.mjs
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { getDevice, setDevice } from '../../shared/device.js';
import { openInstrumentInput, pickInput, probeChannels } from '../../js/audio/input.js';
import { createInputService, inputErrorText } from '../../js/audio/input-service.js';
import {
  calibrationKey, findCalibration, followConfigureArgs, keyOf, loadCalibration, makeCalibration, saveCalibration,
} from '../../js/audio/calibrate.js';
import { createCalibrationService, mount as mountCalibration, statusText } from '../../js/bench/calibration-flow.js';
import { createTakesService } from '../../js/bench/takes.js';
import { ENGINE_EV, EV, emit, on } from '../../js/contracts/events.js';
import { OP } from '../../js/contracts/messages.js';
import { FEATURE_VERSION, SAMPLE_RATE } from '../../js/contracts/constants.js';
import { FOLLOW_TEXT, createFollowService, followText, outputDelay } from '../../js/follow/follow-service.js';
import { SETUP_TEXT } from '../../js/follow/setup.js';
import { createStore } from '../../js/state/store.js';
import { songPaths } from '../../js/storage/song-store.js';
import { rungTimes } from '../../js/ui/bench-view.js';

// ---- the stand-ins ----------------------------------------------------------------------------

const DESKTOP = getDevice();
const IPHONE = /** @type {any} */ ({ ...DESKTOP, tier: 'low', ios: true, handheld: true, phone: true, webkit: true });
const ANDROID = /** @type {any} */ ({ ...DESKTOP, tier: 'mid', android: true, handheld: true, phone: true });

const BUILTIN = { deviceId: 'mic', label: 'Built-in Microphone' };
const USB = { deviceId: 'usb', label: 'Scarlett' };

/** Samples that a channel of the input has now. */
const sound = [0, 0];
class Node_ {
  constructor() { this.gain = { value: 1 }; }
  connect(/** @type {any} */ to, channel = 0) { to.channel = channel; }
  disconnect() {}
}
class Analyser extends Node_ {
  channel = 0;
  getFloatTimeDomainData(/** @type {Float32Array} */ out) { out.fill(sound[this.channel]); }
}
Object.assign(globalThis, {
  GainNode: Node_, ChannelSplitterNode: Node_, MediaStreamAudioSourceNode: Node_, AnalyserNode: Analyser,
  AudioContext: class {}, // no setSinkId, as in Safari
});

class Track extends EventTarget {
  live = true;
  muted = false;
  constructor(/** @type {string} */ label, /** @type {any} */ settings) {
    super();
    Object.assign(this, { label, settings });
  }
  getSettings() { return /** @type {any} */ (this).settings; }
  stop() { this.live = false; }
  mute(on = true) {
    this.muted = on;
    this.dispatchEvent(new Event(on ? 'mute' : 'unmute'));
  }
  end() {
    this.live = false;
    this.dispatchEvent(new Event('ended'));
  }
}

/** A browser with a microphone: `navigator` with WebKit's audio session, which refuses the microphone while it plays only. */
function browser({ inputs = [{ deviceId: 'mic', label: 'iPhone Microphone' }], channelCount = /** @type {number|undefined} */ (undefined) } = {}) {
  const b = {
    /** @type {string[]} */ types: [],
    /** @type {any[]} */ tracks: [],
    /** @type {any[]} */ asked: [],
    /** @type {string|null} */ refuse: null,
    /** The user's answer to the browser's question, when a test wants to wait for it. @type {Promise<void>|null} */ prompt: null,
    /** Safari forgot the permission: inputs have no id and no name until the next microphone. */ forgotten: false,
    inputs,
    type: 'playback',
  };
  const mediaDevices = Object.assign(new EventTarget(), {
    enumerateDevices: async () => (b.forgotten ? [{ kind: 'audioinput', deviceId: '', label: '' }] : b.inputs).map((d) => ({ ...d, kind: 'audioinput', label: b.tracks.length ? d.label : '' })),
    getUserMedia: async (/** @type {any} */ { audio }) => {
      b.asked.push(audio);
      if (b.type !== 'play-and-record') throw new DOMException('not compatible', 'InvalidStateError');
      await b.prompt;
      if (b.refuse) throw new DOMException('no', b.refuse);
      const id = audio.deviceId?.exact;
      const d = id ? b.inputs.find((i) => i.deviceId === id) : b.inputs[0];
      if (!d) throw new DOMException('gone', 'OverconstrainedError');
      const track = new Track(d.label, { deviceId: d.deviceId, ...(channelCount && { channelCount }) });
      b.tracks.push(track);
      return { getTracks: () => [track], getAudioTracks: () => [track] };
    },
  });
  const audioSession = {
    get type() { return b.type; },
    set type(v) {
      if (v !== b.type) b.types.push(v);
      b.type = v;
    },
  };
  Object.defineProperty(globalThis, 'navigator', { value: { mediaDevices, audioSession }, configurable: true });
  return Object.assign(b, { mediaDevices, live: () => b.tracks.filter((t) => t.live).length });
}

function memStorage() {
  const data = new Map();
  return {
    getItem: (/** @type {string} */ k) => data.get(k) ?? null,
    setItem: (/** @type {string} */ k, /** @type {string} */ v) => { data.set(k, String(v)); },
    removeItem: (/** @type {string} */ k) => { data.delete(k); },
  };
}

/** Let every promise that can settle do so. */
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => { setImmediate(r); }); };

const fakeContext = () => Object.assign(new EventTarget(), {
  state: 'running', currentTime: 10, sampleRate: SAMPLE_RATE, outputLatency: 0.02, baseLatency: 0.005, renderQuantumSize: 128, destination: {},
  async resume() { this.state = 'running'; },
});

const SONG = 'ab'.repeat(32);
/** The Settings of the tests, with subscriptions that run at once, as in js/state/settings.js. */
function fakeSettings(values = {}) {
  const map = new Map(Object.entries({ followKnob: 0.6, headphones: true, feelOffsetMs: 0, sinkId: '', instrument: 'guitar', ...values }));
  const subs = new Map();
  return {
    get: (/** @type {string} */ k) => map.get(k),
    snapshot: () => Object.fromEntries(map),
    set(/** @type {string} */ k, /** @type {any} */ v) { map.set(k, v); for (const f of subs.get(k) ?? []) f(v); },
    subscribe(/** @type {string} */ k, /** @type {any} */ f) { subs.set(k, [...(subs.get(k) ?? []), f]); return () => {}; },
  };
}

const CAL = {
  method: 'acoustic', rttFrames: 2646, sampleRate: SAMPLE_RATE, runs: 5, psr: 30, renderQuantumSize: 128, baseLatency: 0.005, outputLatency: 0.02,
  engineOffsetMs: 0, loopChannel: 0, headphones: true, inputLabel: 'iPhone Microphone', sinkId: '', outputLabel: '',
};

/**
 * Follow mode with the real input service on stand-ins: a song that is loaded and paused, an engine that a test starts and
 * stops, a calibration service whose steps succeed, and the calls to the follower.
 * @param {{ device?: any, cal?: any, settings?: Record<string, any>, inputs?: any }} [o]
 */
async function rig({ device = IPHONE, cal = null, settings: set = {}, inputs } = {}) {
  setDevice(device);
  const b = browser(inputs && { inputs });
  const store = createStore();
  const bus = new EventTarget();
  const settings = fakeSettings(set);
  /** @type {string[]} */ const said = [];
  const ac = fakeContext();
  const engine = Object.assign(new EventTarget(), {
    context: ac, song: {}, backingTap: {}, tempoPct: 110, state: 'paused', planner: { /** @type {any} */ run: null }, latencyS: 0.01,
    log: { segments: [], edges: [], clicks: [], clips: [], resets: [] },
    /** @type {any} */ rate: null, setRateSource(/** @type {any} */ fn) { this.rate = fn; },
    xAtT: () => 42, aPlanAt: () => 3, timeMap: { toXSegments: () => [] },
  });
  const session = Object.assign(new EventTarget(), {
    songId: SONG, loaded: true, busy: false, engine, localBpm: () => 120, analysis: { stageB: 'done' }, instrument: 'guitar', instrumentStem: 'guitar',
    manifest: { separation: { modelId: 'htdemucs6s' }, followerRefs: [{ sr: SAMPLE_RATE, featureVersion: FEATURE_VERSION, modelId: 'htdemucs6s', stem: 'guitar', file: 'x' }] },
    grid: { meter: 4, toFollowerGrid: () => ({}) },
    paused: 0, pause() { this.paused++; },
  });
  /** @type {string[]} */ const steps = [];
  const measured = (/** @type {string} */ step, /** @type {any} */ change) => async () => {
    steps.push(step);
    if (calibration.fail) throw calibration.fail;
    if (change) {
      calibration.current = { ...CAL, parts: {}, outputLatency: ac.outputLatency, ...change };
      store.set('calibration', calibration.current);
    }
    return calibration.current;
  };
  /** @type {any} */
  const calibration = {
    current: cal, key: 'k', busy: null, fail: null, cancel() {}, refresh() { return this.current; }, currentOutputLabel: async () => '', saveBias() {},
    measureRoom: measured('room', null), measure: measured('measure', { method: 'acoustic' }), useEstimate: measured('estimate', { method: 'estimate' }),
  };
  /** @type {any} */
  const ctx = {
    store, settings, bus, announce: (/** @type {string} */ m) => { said.push(m); }, getAudioContext: async () => ac,
    services: { session, calibration, songs: { paths: songPaths } },
  };
  const input = createInputService(ctx, { testHooks: false });
  ctx.services.input = input;
  await input.ready;
  /** @type {any[]} */ const calls = [];
  const client = { call: async (/** @type {string} */ op, /** @type {any} */ args) => { calls.push([op, args]); return {}; }, on: () => () => {} };
  const svc = createFollowService(ctx, {
    getWorker: () => client, createCapture: /** @type {any} */ (async () => ({ ring: {}, start() {}, dispose() {} })),
    outputLooksBluetooth: (/** @type {any} */ a) => a.outputLatency > 0.06, testHooks: false,
  });
  ctx.services.follow = svc;
  svc.start();
  running.push(svc);
  await settle();
  const fire = (/** @type {string} */ name, /** @type {any} */ detail) => engine.dispatchEvent(new CustomEvent(name, { detail }));
  return {
    b, svc, store, bus, settings, said, ac, engine, session, calibration, input, calls, steps, ctx,
    get follow() { return store.get('follow'); },
    ops: () => calls.map(([op]) => op),
    play(runId = 1) {
      engine.state = 'playing';
      engine.planner.run = { runId, x0: 0, a0: 0, tStart: 9 };
      fire(ENGINE_EV.RUN_START, { runId, x0: 40, a0: 2, tStart: 10.1 });
    },
    pause() {
      engine.state = 'paused';
      engine.planner.run = null;
      fire(ENGINE_EV.TRANSPORT, { state: 'paused' });
    },
  };
}

/** rig() with the real calibration service, `cal`. @param {Parameters<typeof rig>[0]} [o] */
async function calRig(o) {
  const r = await rig(o);
  const storage = memStorage();
  /** @type {(v: any) => void} */ let answer = () => {};
  const worker = {
    call: (/** @type {string} */ op, /** @type {any} */ args, /** @type {any} */ opts) => (op !== OP.FOL_ESTIMATE_BLEED ? Promise.resolve({}) : new Promise((resolve, reject) => {
      r.calls.push([op, args]);
      answer = resolve;
      opts.signal.addEventListener('abort', () => reject(opts.signal.reason));
    })),
  };
  const cal = createCalibrationService(r.ctx, {
    storage, getWorker: () => worker, createCapture: /** @type {any} */ (async () => ({ ring: {}, start() {}, dispose() {} })), outputLooksBluetooth: () => false,
  });
  r.ctx.services.calibration = cal;
  /** @type {string[]} */ const errors = [];
  on(r.bus, EV.ERROR, (/** @type {any} */ d) => errors.push(d.message));
  return Object.assign(r, { cal, storage, errors, answer: (/** @type {any} */ v) => answer(v) });
}

/** Follow services that may still hold the microphone, which is one for the whole process. @type {any[]} */
const running = [];

afterEach(async () => {
  for (const svc of running.splice(0)) await svc.disable();
  setDevice(DESKTOP);
  sound.fill(0);
});

// ---- the microphone -----------------------------------------------------------------------------

describe('the microphone', () => {
  test('the session goes to play-and-record before getUserMedia and back after the last track has stopped, also after a double release', async () => {
    setDevice(IPHONE);
    const b = browser();
    const one = await openInstrumentInput();
    const two = await openInstrumentInput();
    assert.equal(b.asked[0].echoCancellation, false);
    one.release();
    one.release();
    assert.equal(b.type, 'play-and-record', 'the second input still needs it');
    two.release();
    two.release();
    assert.deepEqual(b.types, ['play-and-record', 'playback']);
    b.refuse = 'NotAllowedError';
    await assert.rejects(openInstrumentInput(), { name: 'NotAllowedError' });
    assert.equal(b.type, 'playback', 'a refusal gives it back');
  });

  test('probe: a second channel of zeros is no channel; a real one ends the search early', async () => {
    const split = new Node_();
    sound[0] = 0.1;
    assert.deepEqual(await probeChannels(/** @type {any} */ ({}), /** @type {any} */ (split)), [true, false]);
    sound[1] = 1e-6;
    const t0 = performance.now();
    assert.deepEqual(await probeChannels(/** @type {any} */ ({}), /** @type {any} */ (split)), [true, true]);
    assert.ok(performance.now() - t0 < 500);
  });

  test('without a channel count a silent second channel ends on input 1; a second one with sound stays', async () => {
    for (const [second, channel, channels] of [[0, 0, 1], [0.2, 1, 2]]) {
      setDevice(IPHONE);
      browser();
      Object.assign(sound, [0.2, second]);
      const store = createStore();
      const svc = createInputService(/** @type {any} */ ({ store, bus: new EventTarget(), services: {} }), { testHooks: false });
      await svc.select({ channel: 1 });
      const chain = await svc.openChain(/** @type {any} */ (fakeContext()));
      assert.deepEqual([chain.channel, svc.current.channel, svc.current.channels], [channel, channel, channels]);
      chain.close();
    }
  });

  test('Android: USB, then a wired headset, then the phone; never Bluetooth; again when one comes or goes', async (t) => {
    const list = ['Default', 'Speakerphone', 'Bluetooth headset', 'Wired headset', 'USB audio device'].map((label, i) => ({ deviceId: i ? `d${i}` : 'default', label }));
    assert.equal(pickInput(list)?.label, 'USB audio device');
    assert.equal(pickInput(list.slice(0, 4))?.label, 'Wired headset');
    assert.equal(pickInput(list.slice(0, 3))?.label, 'Speakerphone');
    assert.equal(pickInput([list[0], list[2]]), undefined);
    assert.equal(pickInput(list.map((d) => ({ ...d, label: '' }))), undefined, 'no names before the permission');

    setDevice(ANDROID);
    const b = browser({ inputs: list.slice(0, 3), channelCount: 1 });
    const store = createStore();
    const svc = createInputService(/** @type {any} */ ({ store, bus: new EventTarget(), services: {} }), { testHooks: false });
    const chosen = t.mock.fn();
    globalThis.localStorage = /** @type {any} */ ({ getItem: () => null, setItem: (/** @type {string} */ _, /** @type {string} */ text) => chosen(JSON.parse(text).deviceId) });
    t.after(() => { delete (/** @type {any} */ (globalThis).localStorage); });
    const chain = await svc.openChain(/** @type {any} */ (fakeContext()));
    assert.equal(svc.current.label, 'Speakerphone');
    b.inputs = list;
    b.mediaDevices.dispatchEvent(new Event('devicechange'));
    await settle();
    assert.equal(svc.current.label, 'USB audio device');
    assert.equal(b.live(), 1);
    assert.ok(chosen.mock.callCount() > 0 && chosen.mock.calls.every(({ arguments: [id] }) => id === ''), 'an input that the service chose is saved as no choice');
    // What the user chose stays.
    await svc.select({ deviceId: 'd1' });
    assert.equal(chosen.mock.calls.at(-1)?.arguments[0], 'd1');
    b.mediaDevices.dispatchEvent(new Event('devicechange'));
    await settle();
    assert.equal(svc.current.label, 'Speakerphone');
    chain.close();
    assert.equal(b.live(), 0);
  });

  test('the search for a second channel waits for a context that runs', async () => {
    setDevice(IPHONE);
    browser();
    Object.assign(sound, [0.2, 0]);
    const bus = new EventTarget();
    const svc = createInputService(/** @type {any} */ ({ store: createStore(), bus, services: {} }), { testHooks: false });
    await svc.select({ channel: 1 });
    const ac = fakeContext();
    ac.state = 'interrupted';
    const chain = await svc.openChain(/** @type {any} */ (ac));
    assert.equal(svc.current.channels, 0);
    ac.state = 'running';
    emit(bus, EV.AUDIO_LIFE, { state: 'running' });
    await new Promise((r) => { setTimeout(r, 1200); });
    assert.deepEqual([svc.current.channels, chain.channel], [1, 0]);
    chain.close();
  });

  test('the error texts say what to do on this device', () => {
    const refused = new DOMException('no', 'NotAllowedError');
    assert.match(inputErrorText(refused), /address bar/);
    setDevice(IPHONE);
    assert.match(inputErrorText(refused), /page menu or in the Settings app/);
    setDevice(ANDROID);
    assert.match(inputErrorText(refused), /icon beside the address/);
    assert.match(inputErrorText(new DOMException('no', 'InvalidStateError')), /end a call/);
  });
});

// ---- one tap ------------------------------------------------------------------------------------

describe('the Follow switch on a phone', () => {
  test('with a measurement one tap leads from off to listening, and off gives the session back', async () => {
    const r = await rig({ cal: { ...CAL, parts: {} } });
    assert.deepEqual([r.follow.available, r.follow.startable, r.follow.code], [false, true, 'no-permission']);
    assert.equal(await r.svc.enable(), true);
    assert.equal(r.b.asked.length, 1, 'the microphone is asked for once');
    assert.equal(r.b.type, 'play-and-record');
    r.play();
    assert.deepEqual([r.follow.display, r.follow.warning], ['IDLE', null]);
    assert.ok(r.ops().includes(OP.FOL_START));
    await r.svc.disable();
    assert.deepEqual([r.b.type, r.b.live(), r.follow.enabled], ['playback', 0, false]);
  });

  test('the microphone is asked for in the tap itself, not after an answer of the browser: Safari would ask the user again', async () => {
    const r = await rig({ cal: { ...CAL, parts: {} } });
    const { promise, resolve } = Promise.withResolvers();
    r.calibration.currentOutputLabel = () => promise;
    const started = r.svc.enable();
    await settle();
    assert.equal(r.b.asked.length, 1);
    resolve('');
    assert.equal(await started, true);
  });

  test('a refusal switches back with one sentence', async () => {
    const r = await rig();
    r.b.refuse = 'NotAllowedError';
    assert.equal(await r.svc.enable(), false);
    const text = inputErrorText(new DOMException('', 'NotAllowedError'));
    assert.deepEqual([r.follow.enabled, r.follow.setup, r.follow.denied, r.follow.reason], [false, null, text, text]);
    assert.deepEqual(r.said, [text]);
    assert.equal(r.b.type, 'playback');
  });

  test('a microphone that is busy: the card says so also when the permission is there and nothing is measured', async () => {
    const r = await rig();
    await r.input.allow();
    r.b.refuse = 'InvalidStateError';
    assert.equal(await r.svc.enable(), false);
    assert.deepEqual([r.follow.code, r.follow.denied], ['no-calibration', inputErrorText(new DOMException('', 'InvalidStateError'))]);
    r.b.refuse = null;
    await r.svc.enable();
    assert.deepEqual([r.follow.denied, r.follow.setup.step], [null, 'listen']);
  });

  test('leaving the Play view while the browser asks for the microphone: nothing starts after the answer', async () => {
    for (const [device, cal] of /** @type {[any, any][]} */ ([[DESKTOP, { ...CAL, parts: {} }], [IPHONE, { ...CAL, parts: {} }], [IPHONE, null], [ANDROID, null]])) {
      const r = await rig({ device, cal });
      for (const start of [() => r.svc.enable(), () => r.svc.openSetup()]) {
        r.said.length = 0;
        /** @type {(v?: any) => void} */ let allow = () => {};
        r.b.prompt = new Promise((resolve) => { allow = resolve; });
        const started = start();
        await settle();
        r.svc.closeSetup(); // what the view does
        allow();
        assert.ok(!await started);
        await settle();
        assert.deepEqual([r.follow.enabled, r.follow.setup, r.b.live(), r.b.type, r.said], [false, null, 0, 'playback', []]);
      }
      r.b.prompt = null;
      await r.svc.enable();
      assert.ok(r.follow.enabled || r.follow.setup, 'the next tap works');
      await r.svc.disable();
    }
  });

  test('a context that sleeps is woken, and a saved input 2 of a mono microphone ends on input 1', async () => {
    const r = await rig({ cal: { ...CAL, parts: {} } });
    await r.input.select({ channel: 1 });
    Object.assign(sound, [0.2, 0]);
    r.ac.state = 'suspended';
    assert.equal(await r.svc.enable(), true);
    const { channel, channels } = r.store.get('input');
    assert.deepEqual([r.ac.state, channel, channels, r.follow.warning], ['running', 0, 1, null]);
  });

  test('a computer whose saved interface is gone: Follow mode does not run with its latency on another input', async () => {
    const r = await calRig({ device: DESKTOP, inputs: [BUILTIN, USB] });
    saveCalibration(makeCalibration({ ...CAL, inputLabel: USB.label }, null), { storage: r.storage });
    await r.input.select({ deviceId: 'usb' });
    await r.input.allow();
    await settle();
    assert.equal(r.follow.available, true);
    r.b.inputs = [BUILTIN];
    assert.equal(await r.svc.enable(), false);
    assert.deepEqual([r.follow.enabled, r.follow.code, r.b.live()], [false, 'no-calibration', 0]);
    assert.deepEqual(r.errors, [`Follow mode could not start: ${FOLLOW_TEXT['no-calibration']}`]);
  });

  test('on a computer the switch asks for the microphone too, and a missing measurement stays the task of the Test bench', async () => {
    const r = await rig({ device: DESKTOP });
    assert.equal(r.follow.startable, true);
    assert.equal(await r.svc.enable(), false);
    assert.deepEqual([r.follow.code, r.follow.startable, r.follow.setup], ['no-calibration', false, null]);
    assert.deepEqual(r.said, [FOLLOW_TEXT['no-calibration']]);
    assert.equal(r.b.live(), 0);
  });

  test('setup: headphones, silence, the earpiece; then Follow mode runs', async () => {
    const r = await rig({ settings: { headphones: false } });
    assert.equal(await r.svc.enable(), false);
    assert.equal(r.session.paused, 1);
    assert.deepEqual([r.follow.setup.step, r.follow.setup.text], ['headphones', SETUP_TEXT.headphones]);
    await r.svc.setupAction('headphones');
    assert.deepEqual([r.settings.get('headphones'), r.follow.setup.step], [true, 'listen']);
    await r.svc.setupAction('listen');
    assert.deepEqual([r.follow.setup.step, r.follow.setup.text], ['measure', 'Hold one earpiece to the microphone, then press Measure.']);
    assert.equal(r.b.live(), 1, 'the microphone stays open from step to step');
    await r.svc.setupAction('measure');
    assert.deepEqual(r.steps, ['room', 'measure']);
    assert.deepEqual([r.follow.enabled, r.follow.setup, r.follow.warning], [true, null, null]);
    assert.equal(r.b.asked.length, 1);
    await r.svc.disable();
    assert.equal(r.b.live(), 0);
  });

  test('setup: "Use the estimate" at any step, with its warning', async () => {
    const r = await rig();
    await r.svc.enable();
    await r.svc.setupAction('estimate');
    assert.equal(r.follow.enabled, true);
    assert.deepEqual(r.follow.warningCodes, ['estimate']);
    assert.doesNotMatch(r.follow.warning, /Test bench/);
  });

  test('setup: a step that fails says why and can be repeated; Not now, Play and another song end it', async () => {
    const r = await rig();
    await r.svc.enable();
    r.calibration.fail = new Error('Too quiet.');
    await r.svc.setupAction('listen');
    assert.deepEqual([r.follow.setup.step, r.follow.setup.error, r.follow.setup.busy], ['listen', 'Too quiet.', false]);
    r.calibration.fail = null;
    await r.svc.setupAction('listen');
    assert.equal(r.follow.setup.step, 'measure');
    const ends = [() => r.svc.closeSetup(), () => emit(r.bus, EV.TRANSPORT, { state: 'playing' }), () => r.session.dispatchEvent(new Event('loading')), () => r.svc.disable()];
    for (const end of ends) {
      await r.svc.enable();
      assert.ok(r.follow.setup);
      await end();
      assert.deepEqual([r.follow.setup, r.b.live(), r.b.type], [null, 0, 'playback']);
    }
  });

  test('setup: a call ended the microphone: a refusal has its sentence, and Not now while it is opened again ends the setup', async () => {
    const r = await rig();
    await r.svc.enable();
    r.b.tracks[0].end();
    r.b.refuse = 'InvalidStateError';
    await r.svc.setupAction('listen');
    assert.equal(r.follow.setup.error, inputErrorText(new DOMException('', 'InvalidStateError')));
    r.b.refuse = null;
    /** @type {(v?: any) => void} */ let allow = () => {};
    r.b.prompt = new Promise((resolve) => { allow = resolve; });
    const listening = r.svc.setupAction('listen');
    await settle();
    r.svc.closeSetup();
    allow();
    await listening;
    await settle();
    assert.deepEqual([r.follow.setup, r.steps, r.b.live(), r.b.type], [null, [], 0, 'playback']);
  });

  test('with the speaker: a warning, not a refusal; and no text on a phone names the Test bench or praises the speaker', async () => {
    const r = await rig({ cal: { ...CAL, parts: {} }, settings: { headphones: false } });
    assert.equal(await r.svc.enable(), true);
    assert.deepEqual([r.follow.warningCodes, r.follow.warning], [['speaker'], 'Use headphones. With the speaker the device hears the band and loses you.']);
    for (const code of Object.keys(FOLLOW_TEXT)) {
      if (code !== 'bleed-unmeasured') assert.doesNotMatch(/** @type {string} */ (followText(code, 'guitar')), /Test bench|or speakers/, code);
    }
  });
});

// ---- the delay of the output --------------------------------------------------------------------

describe('the delay of the output', () => {
  test('a phone: a measurement within 30 ms settles it, else 60 ms warns and 120 ms refuses', () => {
    const at = (/** @type {number} */ outputLatency, extra = {}) => ({ ...CAL, outputLatency, ...extra });
    /** @type {[number, any, string|null][]} */
    const rows = [
      [0.06, null, null], [0.07, null, 'delay'], [0.12, null, 'delay'], [0.13, null, 'bluetooth'],
      [0.18, at(0.17), null], [0.18, at(0.14), 'bluetooth'], [0.1, at(0.02), 'delay'],
      [0.18, at(0.18, { method: 'estimate' }), 'bluetooth'], [0.18, at(0.18, { restarted: true }), 'bluetooth'],
    ];
    for (const [latencyS, cal, want] of rows) assert.equal(outputDelay(latencyS, cal), want, JSON.stringify([latencyS, cal?.outputLatency]));
  });

  test('a phone whose output changes while Follow mode runs: it goes off and says why, until the measured output is back', async () => {
    const r = await calRig();
    saveCalibration(makeCalibration({ ...CAL, route: ['', 20] }, null), { storage: r.storage });
    await r.cal.getOutput(); // the context is known now
    assert.equal(await r.svc.enable(), true);
    r.said.length = 0;
    const output = async (/** @type {number} */ latencyS) => {
      r.ac.outputLatency = latencyS;
      r.b.mediaDevices.dispatchEvent(new Event('devicechange'));
      await settle();
    };
    await output(0.1);
    const text = followText('output-changed', 'guitar');
    assert.deepEqual([r.follow.enabled, r.follow.code, r.follow.warning, r.said], [false, 'no-calibration', text, [text]]);
    await output(0.02);
    assert.deepEqual([r.follow.enabled, r.follow.available, r.follow.warning], [false, true, null]);
  });

  test('a phone with 90 ms: the warning goes when that delay is measured', async () => {
    const r = await rig();
    r.ac.outputLatency = 0.09;
    await r.svc.enable();
    await r.svc.setupAction('estimate');
    assert.deepEqual(r.follow.warningCodes, ['estimate', 'delay']);
    r.calibration.current = { ...CAL, parts: {}, outputLatency: 0.1 };
    r.store.set('calibration', r.calibration.current);
    await settle();
    assert.deepEqual([r.follow.enabled, r.follow.warningCodes], [true, []]);
  });
});

// ---- interruptions --------------------------------------------------------------------------------

describe('a microphone that goes silent', () => {
  const on = async () => {
    const r = await rig({ cal: { ...CAL, parts: {} } });
    await r.svc.enable();
    r.play(1);
    await settle();
    r.calls.length = 0;
    r.said.length = 0;
    return r;
  };

  test('muted while the band plays: the follower is held at once, the band keeps its tempo; unmute goes on in the same run', async () => {
    const r = await on();
    const kappa = r.svc.controller.kappaHat;
    const t0 = performance.now();
    r.b.tracks[0].mute();
    await settle();
    assert.ok(performance.now() - t0 < 500);
    assert.deepEqual(r.ops(), [OP.FOL_STOP]);
    assert.deepEqual([r.follow.display, r.follow.warning, r.follow.warningCodes], ['waiting', 'Follow mode is waiting for the microphone.', ['interrupted']]);
    assert.deepEqual(r.engine.rate({ now: 60 }), { rate: kappa, seek: null });
    assert.deepEqual(r.said, [FOLLOW_TEXT.interrupted]);
    r.b.tracks[0].mute(false);
    await settle();
    assert.deepEqual([r.follow.display, r.follow.warning], ['IDLE', null]);
    assert.deepEqual(r.calls.find(([op]) => op === OP.FOL_START)[1], { runId: 1, x0: 42, a0: 3, tStart: 10 }, 'at the position of the band');
  });

  test('a call stops the context: held; Play after unmute starts a new run', async () => {
    const r = await on();
    r.ac.state = 'interrupted';
    r.b.tracks[0].mute();
    emit(r.bus, EV.AUDIO_LIFE, { state: 'interrupted' });
    r.pause();
    await settle();
    assert.equal(r.follow.display, 'waiting');
    r.ac.state = 'running';
    r.b.tracks[0].mute(false);
    emit(r.bus, EV.AUDIO_LIFE, { state: 'running' });
    await settle();
    assert.ok(!r.ops().includes(OP.FOL_START), 'nothing starts by itself');
    r.play(2);
    await settle();
    assert.deepEqual(r.calls.find(([op]) => op === OP.FOL_START)[1], { runId: 2, x0: 40, a0: 2, tStart: 10.1 });
    assert.deepEqual([r.follow.enabled, r.follow.warning, r.b.asked.length], [true, null, 1]);
  });

  test('the system stops the audio alone: held until it runs again', async () => {
    const r = await on();
    r.ac.state = 'interrupted';
    emit(r.bus, EV.AUDIO_LIFE, { state: 'interrupted' });
    await settle();
    assert.deepEqual([r.follow.display, r.follow.warningCodes, r.ops()], ['waiting', ['interrupted'], [OP.FOL_STOP]]);
    r.pause();
    r.ac.state = 'running';
    emit(r.bus, EV.AUDIO_LIFE, { state: 'running' });
    await settle();
    assert.deepEqual([r.follow.display, r.follow.warning, r.b.asked.length], ['IDLE', null, 1]);
  });

  test('a restart of the audio switches Follow mode off and gives the session back', async () => {
    const r = await on();
    emit(r.bus, EV.AUDIO_LIFE, { state: 'running', restarted: true });
    await settle();
    assert.deepEqual([r.follow.enabled, r.engine.rate, r.b.live(), r.b.type], [false, null, 0, 'playback']);
  });

  test('Play itself wakes the audio, so the run starts before the news of it: a track that ended or stays muted is opened again', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const call of ['end', 'mute']) {
      const r = await on();
      r.ac.state = 'interrupted';
      emit(r.bus, EV.AUDIO_LIFE, { state: 'interrupted' });
      r.b.tracks[0][call]();
      r.pause();
      await settle();
      r.ac.state = 'running';
      r.play(2);
      emit(r.bus, EV.AUDIO_LIFE, { state: 'running' });
      await settle();
      if (call === 'mute') t.mock.timers.tick(3100);
      await settle();
      assert.deepEqual([r.b.asked.length, r.follow.display, r.follow.warning], [2, 'IDLE', null], call);
      assert.equal(r.calls.filter(([op]) => op === OP.FOL_START).at(-1)[1].runId, 2);
      await r.svc.disable();
    }
  });

  test('an interface that drops out: Play opens no other input in its place, and Follow mode goes on when it is back', async () => {
    for (const device of [DESKTOP, IPHONE]) {
      const r = await rig({ device, cal: { ...CAL, parts: {} }, inputs: [BUILTIN, USB] });
      await r.input.select({ deviceId: 'usb' });
      await r.svc.enable();
      r.play(1);
      await settle();
      r.b.inputs = [BUILTIN];
      r.b.tracks[0].end();
      r.b.mediaDevices.dispatchEvent(new Event('devicechange'));
      r.pause();
      r.play(2);
      await settle();
      assert.deepEqual([r.follow.enabled, r.follow.display, r.input.current.label, r.b.asked.length], [true, 'waiting', USB.label, 1]);
      r.b.inputs = [BUILTIN, USB];
      r.b.mediaDevices.dispatchEvent(new Event('devicechange'));
      await settle();
      assert.deepEqual([r.follow.enabled, r.follow.display, r.follow.warning, r.b.tracks.at(-1).label], [true, 'IDLE', null, USB.label]);
      assert.equal(r.calls.filter(([op]) => op === OP.FOL_START).at(-1)[1].runId, 2);
      await r.svc.disable();
    }
  });

  test('a track that has ended is opened again with Play; one that stays muted after 3 s', async (t) => {
    const r = await on();
    r.b.tracks[0].end();
    r.pause();
    await settle();
    assert.equal(r.b.type, 'playback', 'an ended track gives the session back');
    r.play(2);
    await settle();
    assert.deepEqual([r.b.asked.length, r.b.type, r.follow.warning], [2, 'play-and-record', null]);
    assert.equal(r.calls.filter(([op]) => op === OP.FOL_START).at(-1)[1].runId, 2);

    r.b.tracks[1].mute();
    r.pause();
    await settle();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    r.play(3);
    await settle();
    t.mock.timers.tick(2900);
    await settle();
    assert.equal(r.b.asked.length, 2);
    t.mock.timers.tick(200);
    await settle();
    assert.deepEqual([r.b.asked.length, r.b.live(), r.follow.display], [3, 1, 'IDLE']);
    assert.equal(r.calls.filter(([op]) => op === OP.FOL_START).at(-1)[1].runId, 3);
  });

  test('after a long call Safari names no inputs: the microphone is asked for again', async () => {
    const r = await on();
    r.b.tracks[0].end();
    r.pause();
    r.b.forgotten = true;
    r.play(2);
    await settle();
    assert.deepEqual([r.b.asked.length, r.b.asked.at(-1).deviceId, r.follow.display], [2, { exact: 'mic' }, 'IDLE']);
  });

  test('when it cannot be opened again Follow mode goes off with one sentence', async () => {
    const r = await on();
    r.b.tracks[0].end();
    r.pause();
    r.b.refuse = 'NotReadableError';
    r.play(2);
    await settle();
    assert.deepEqual([r.follow.enabled, r.follow.warning, r.follow.warningCodes], [false, FOLLOW_TEXT['mic-lost'], ['mic-lost']]);
    assert.equal(r.engine.rate, null);
    assert.equal(r.b.type, 'playback');
  });
});

// ---- calibrations -----------------------------------------------------------------------------------

describe('calibrations of an output without a name', () => {
  const cal = (/** @type {any} */ o = {}) => makeCalibration({ ...CAL, ...o }, null);

  test('the key holds the label, the latency in steps of 10 ms and, on Android, the audio buffer', () => {
    assert.equal(calibrationKey({ inputLabel: 'mic' }), '["mic","default",128]');
    assert.equal(calibrationKey({ inputLabel: 'mic', route: ['', 20] }), '["mic","default",128,"",20]');
    assert.notEqual(calibrationKey({ inputLabel: 'mic', route: ['', 20, 'fast'] }), calibrationKey({ inputLabel: 'mic', route: ['', 20, 'steady'] }));
    assert.equal(keyOf(cal({ route: ['', 20] })), calibrationKey({ inputLabel: CAL.inputLabel, route: ['', 20] }));
  });

  test('found within 30 ms of the latency, for the buffer in use, and not for another output', () => {
    const storage = memStorage();
    saveCalibration(cal({ route: ['', 20, 'fast'] }), { storage });
    saveCalibration(cal({ route: ['', 180, 'fast'], outputLatency: 0.18, rttFrames: 9000 }), { storage });
    const find = (/** @type {number|null} */ latencyS, audioBuffer = 'fast') => findCalibration({ inputLabel: CAL.inputLabel, latencyS, audioBuffer }, { storage })?.rttFrames;
    assert.deepEqual([find(0.024), find(0.19), find(0.1), find(0.02, 'steady')], [2646, 9000, undefined, undefined]);
  });

  test('after a restart a measurement counts as an estimate until the next one', async () => {
    const r = await rig({ cal: { ...CAL, parts: {}, restarted: true } });
    assert.equal(await r.svc.enable(), true);
    assert.deepEqual([r.follow.warning, r.follow.warningCodes], ['The audio was restarted. Measure the latency again.', ['restarted']]);
    assert.equal(r.svc.controller.latencyMeasured, false);
  });

  test('2 s of silence first: the noise floor waits for the measurement and is used with headphones; another channel drops the bleed', async () => {
    const r = await calRig();
    const room = r.cal.measureRoom();
    await settle();
    assert.deepEqual(r.calls, [[OP.FOL_ESTIMATE_BLEED, { seconds: 2, rtFrames: 0 }]]);
    r.answer({ noiseFloorDb: -58, bleedG: null });
    await room;
    assert.equal(r.cal.current, null);
    assert.equal(r.b.type, 'playback');
    const est = await r.cal.useEstimate();
    assert.deepEqual(est.parts.guitar, { bleedG: null, noiseFloorDb: -58, channel: 0, biasMs: 0 });
    assert.equal(followConfigureArgs(est, true, { instrument: 'guitar', channel: 0 }).noiseFloorDb, -58);

    saveCalibration({ ...est, parts: { guitar: { bleedG: [0.1], noiseFloorDb: -70, channel: 1, biasMs: 4 } } }, { storage: r.storage });
    r.cal.refresh();
    const again = r.cal.measureRoom();
    await settle();
    r.answer({ noiseFloorDb: -60, bleedG: null });
    await again;
    assert.deepEqual(r.cal.current.parts.guitar, { bleedG: null, noiseFloorDb: -60, channel: 0, biasMs: 4 });
  });

  test('the noise floor of one input is not given to the calibration of another', async () => {
    const r = await calRig({ inputs: [BUILTIN, USB] });
    const room = r.cal.measureRoom();
    await settle();
    r.answer({ noiseFloorDb: -38, bleedG: null });
    await room;
    await r.input.select({ deviceId: 'usb' });
    const est = await r.cal.useEstimate();
    assert.deepEqual([est.inputLabel, est.parts], [USB.label, {}]);
  });

  test('restartAudio(): every stored measurement is marked, and a new one is not', async () => {
    const r = await calRig();
    saveCalibration(cal(), { storage: r.storage });
    await r.input.allow();
    await settle();
    assert.equal(r.cal.current?.method, 'acoustic');
    emit(r.bus, EV.AUDIO_LIFE, { state: 'running', restarted: true });
    const marked = /** @type {any} */ (r.cal.current);
    assert.equal(marked.restarted, true);
    assert.equal(loadCalibration(r.cal.key, { storage: r.storage })?.restarted, true, 'also after a reload');
    assert.match(statusText(marked, true, 'guitar', 0), /The audio was restarted\. Measure the latency again\./);
    assert.equal(makeCalibration({ ...CAL }, marked).restarted, undefined);
  });

  test('an interruption ends a calibration: it says so and stores nothing', async () => {
    const r = await calRig();
    const room = r.cal.measureRoom();
    await settle();
    r.b.tracks.at(-1).mute();
    await assert.rejects(room, { name: 'InterruptedError', message: 'The measurement was interrupted and does not count. Measure again.' });
    assert.equal(r.cal.busy, null);
    assert.equal((await r.cal.useEstimate()).parts.guitar?.noiseFloorDb ?? null, null);
  });
});

// ---- takes and the bench ----------------------------------------------------------------------------

describe('the Test bench', () => {
  test('a take that crosses an interruption ends, is marked and says so', async () => {
    const r = await rig({ cal: { ...CAL, parts: {} } });
    const files = new Map();
    const opfs = /** @type {any} */ ({
      writeFile: async (/** @type {string[]} */ p, /** @type {any} */ v) => { files.set(p.join('/'), v); },
      readFile: async (/** @type {string[]} */ p) => {
        if (!files.has(p.join('/'))) throw new DOMException('', 'NotFoundError');
        return new TextEncoder().encode(files.get(p.join('/'))).buffer;
      },
      fileSize: async () => 0, remove: async () => true,
      list: async () => [...new Set([...files.keys()].map((k) => k.split('/')[1]))].map((name) => ({ name, kind: 'directory' })),
    });
    const client = {
      call: async (/** @type {string} */ op, /** @type {any} */ a) => (op === OP.FOL_RECORD && a.takeId === null ? { firstFrame: 0, frames: 0, gaps: [], control: [], stateFile: null } : {}),
      on: () => () => {},
    };
    Object.assign(r.session, { setTempo() {}, open: async () => {} });
    r.session.grid = /** @type {any} */ ({ meter: 4, toFollowerGrid: () => ({}) });
    const takes = createTakesService(r.ctx, {
      getWorker: () => client, createCapture: /** @type {any} */ (async () => ({ ring: {}, start() {}, dispose() {}, status: () => ({ dropped: 0 }) })), opfs,
    });
    await r.input.allow();
    await settle();
    const { takeId } = await takes.record({ songId: SONG, play: false });
    assert.equal(takes.status.recording, true);
    r.b.tracks.at(-1).mute();
    await settle();
    assert.equal(takes.status.recording, false);
    assert.equal((await takes.load(takeId)).meta.invalid, 'interrupted');
    assert.equal((await takes.list())[0].invalid, 'interrupted');
    assert.ok(r.said.includes('The take was interrupted and does not count.') && !r.said.includes('Take saved.'));
    assert.equal(r.b.live(), 0);
  });

  test('a take in Follow mode does not open the guided setup, which only the Play view shows', async () => {
    const r = await rig({ cal: { ...CAL, parts: {} } });
    await r.input.allow();
    r.ac.outputLatency = 0.1; // another output than the measured one
    const takes = createTakesService(r.ctx, { getWorker: () => /** @type {any} */ ({}), opfs: /** @type {any} */ ({}) });
    await assert.rejects(takes.record({ songId: SONG, mode: 'follow' }), { name: 'TakeError' });
    assert.deepEqual([r.follow.code, r.follow.setup, r.session.paused, r.b.live()], ['output-changed', null, 0, 0]);
  });

  test('with headphones Measure latency listens to the room first, but not while Follow mode is on or the band plays', async () => {
    const r = await calRig({ device: DESKTOP });
    /** @type {string[]} */ const steps = [];
    Object.assign(r.cal, { measureRoom: async () => { steps.push('room'); }, measure: async () => { steps.push('sweeps'); return CAL; } });
    const el = () => ({ value: '', on: /** @type {any} */ ({}), addEventListener(/** @type {string} */ t, /** @type {any} */ f) { this.on[t] = f; } });
    const els = /** @type {Record<string, any>} */ ({ 'latency-card': el(), 'measure-latency': el() });
    mountCalibration(r.ctx, /** @type {any} */ ({ getElementById: (/** @type {string} */ id) => els[id] ?? null }));
    const press = async () => {
      steps.length = 0;
      els['measure-latency'].on.click();
      await settle();
      return steps.join();
    };
    assert.equal(await press(), 'room,sweeps');
    r.engine.state = 'playing';
    assert.equal(await press(), 'sweeps');
    r.engine.state = 'paused';
    r.store.set('follow', { ...r.follow, enabled: true });
    assert.equal(await press(), 'sweeps');
    assert.deepEqual(r.errors, []);
  });

  test('the seconds per segment: the last import of each model and backend, from the log', () => {
    const log = ['2026-01-02T10:00:00.000Z separated {"modelId":"htdemucs6s","backend":"wasm","segments":30,"s":12.5}',
      '2026-01-02T10:10:00.000Z audio {"from":"running","to":"interrupted"}',
      '2026-01-03T10:00:00.000Z separated {"modelId":"scnet4","backend":"wasm","segments":30,"s":4.1}',
      '2026-01-04T10:00:00.000Z separated {"modelId":"htdemucs6s","backend":"wasm","segments":20,"s":11}'].join('\n');
    assert.deepEqual(rungTimes(log).map((r) => [r.modelId, r.s, r.at.slice(0, 10)]), [['htdemucs6s', 11, '2026-01-04'], ['scnet4', 4.1, '2026-01-03']]);
    assert.deepEqual(rungTimes(''), []);
  });
});
