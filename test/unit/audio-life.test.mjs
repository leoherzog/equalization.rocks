// Unit tests for what the system does to the sound (ARCHITECTURE.md §15.6): the shared audio context (js/audio/context.js),
// the place that is heard (js/engine/heard-clock.js), the session's side of calls, sleep, restart and take-over
// (js/play/session.js) and the song that comes back after a closed page (js/play/restore.js).
// node --test test/unit/audio-life.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { afterEach, beforeEach, describe, mock, test } from 'node:test';

import { closeLargeSong, onPlaying, withHeavyLock } from '../../shared/heavy-lock.js';
import { readDevice, setDevice } from '../../shared/device.js';
import {
  closeSharedContext, getSharedContext, peekSharedContext, setSink, sleepSharedContext, wakeSharedContext,
} from '../../js/audio/context.js';
import { ENGINE_EV, EV, on } from '../../js/contracts/events.js';
import { LS, SAMPLE_RATE } from '../../js/contracts/constants.js';
import { followerRefEntry, mergeFollowerRefs } from '../../js/contracts/instruments.js';
import { KIND } from '../../js/contracts/messages.js';
import { STEMS_6 } from '../../js/contracts/stems.js';
import { HeardClock } from '../../js/engine/heard-clock.js';
import { takeLock } from '../../js/lock.js';
import { install as installRestore, savedPlace } from '../../js/play/restore.js';
import { createSettings } from '../../js/state/settings.js';
import { createStore } from '../../js/state/store.js';
import { setWorkerFactory } from '../../js/util/worker-pool.js';

// ---- a page -----------------------------------------------------------------------------------------------------

const page = new EventTarget();
const local = new Map();
/** The other page's end of the lock's channel. @type {EventTarget|null} */
let lockChannel = null;
const channelClass = class extends EventTarget {
  constructor() { super(); lockChannel = this; }
  postMessage() {}
};
const audioSession = { type: 'auto' };
/** Every context made so far. @type {FakeContext[]} */
const made = [];

/** An audio context that stops and starts as told. `resume()` never settles while `stuck`. */
class FakeContext extends EventTarget {
  sampleRate = SAMPLE_RATE;
  state = 'suspended';
  stuck = false;
  resumes = 0;
  suspends = 0;
  outputLatency = 0;
  /** @param {any} [options] */
  constructor(options) {
    super();
    this.options = { ...options, session: audioSession.type };
    made.push(this);
  }
  become(/** @type {string} */ state) {
    this.state = state;
    this.dispatchEvent(new Event('statechange'));
  }
  resume() {
    this.resumes += 1;
    if (this.stuck) return new Promise(() => {});
    return Promise.resolve().then(() => { if (this.state !== 'running') this.become('running'); });
  }
  suspend() {
    this.suspends += 1;
    return Promise.resolve().then(() => { if (this.state === 'running') this.become('suspended'); });
  }
  close() {
    this.state = 'closed';
    return Promise.resolve();
  }
}

/** The silent element of Android. @type {any} */
let anchor = null;
/** A call or another app takes the sound: Chrome pauses the element, and the context runs on. */
const loseSound = async () => {
  anchor.paused = true;
  anchor.dispatchEvent(new Event('pause'));
  await settle();
};

/** The media controls: what the system shows, and its buttons. */
const media = {
  /** @type {{ title: string }|null} */ metadata: null, playbackState: 'none',
  /** @type {Record<string, (() => void)|null>} */ buttons: {},
  setActionHandler(/** @type {string} */ action, /** @type {(() => void)|null} */ fn) { this.buttons[action] = fn; },
};

for (const [name, value] of Object.entries({
  MediaMetadata: class { constructor(/** @type {any} */ o) { Object.assign(this, o); } },
  Audio: class extends EventTarget {
    paused = true;
    constructor() { super(); anchor = this; }
    async play() { this.paused = false; }
    pause() { this.paused = true; }
  },
  addEventListener: page.addEventListener.bind(page),
  // Node takes a boolean third argument here for no capture.
  removeEventListener: (/** @type {string} */ type, /** @type {any} */ fn, /** @type {any} */ capture) => page.removeEventListener(type, fn, { capture }),
  document: Object.assign(new EventTarget(), { hidden: false }), location: { hash: '' }, AudioContext: FakeContext,
  BroadcastChannel: channelClass,
  localStorage: {
    getItem: (/** @type {string} */ k) => local.get(k) ?? null,
    setItem: (/** @type {string} */ k, /** @type {string} */ v) => { local.set(k, String(v)); },
    removeItem: (/** @type {string} */ k) => { local.delete(k); },
  },
})) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
Object.defineProperty(navigator, 'audioSession', { value: audioSession, configurable: true });
Object.defineProperty(navigator, 'mediaSession', { value: media, configurable: true });
Object.defineProperty(navigator, 'mediaDevices', { value: new EventTarget(), configurable: true });

const DEVICES = {
  desktop: readDevice({}),
  ios: readDevice({ CSS: { supports: () => true }, screen: { width: 390, height: 844 }, navigator: { hardwareConcurrency: 6 } }),
  android: readDevice({ navigator: { userAgent: 'Android', deviceMemory: 8 }, screen: { width: 412, height: 915 } }),
};

/** Lets every promise that waits for nothing but promises settle; the timers of `mock.timers` stand still. */
const settle = async () => { for (let i = 0; i < 40; i++) await new Promise((resolve) => { setImmediate(resolve); }); };
/** A touch somewhere on the page. */
const tap = async () => {
  for (const type of ['pointerdown', 'pointerup', 'touchend', 'click']) page.dispatchEvent(new Event(type));
  await settle();
};
const near = (/** @type {number} */ got, /** @type {number} */ want, /** @type {number} */ eps, /** @type {string} */ what) => {
  assert.ok(Math.abs(got - want) <= eps, `${what}: ${got}, not ${want}`);
};

beforeEach(() => {
  setDevice(DEVICES.ios);
  local.clear();
  /** @type {any} */ (globalThis).location.hash = '';
});
afterEach(async () => {
  mock.timers.reset();
  await closeSharedContext();
  made.length = 0;
  setDevice(null);
});

// ---- the shared context -----------------------------------------------------------------------------------------

describe('js/audio/context.js: what wakes the context', () => {
  test('a touch wakes a new context once; the kind of session is set before it is made', async () => {
    const ctx = /** @type {any} */ (await getSharedContext());
    assert.deepEqual(ctx.options, { sampleRate: 44100, latencyHint: 'interactive', session: 'playback' });
    await tap();
    assert.equal(ctx.state, 'running');
    const { resumes } = ctx;
    await tap();
    assert.equal(ctx.resumes, resumes, 'a running context is left alone');
  });

  for (const state of ['suspended', 'interrupted']) {
    test(`a touch wakes it after the system made it ${state}, as often as it needs`, async () => {
      const ctx = /** @type {any} */ (await getSharedContext());
      await tap();
      ctx.become(state);
      ctx.resume = () => Promise.reject(new DOMException('a call', 'InvalidStateError'));
      await tap();
      assert.equal(ctx.state, state);
      delete ctx.resume;
      await tap();
      assert.equal(ctx.state, 'running');
      ctx.become(state);
      await tap();
      assert.equal(ctx.state, 'running');
    });
  }

  test('no touch wakes it after the app put it to sleep; the return does', async () => {
    const ctx = /** @type {any} */ (await getSharedContext());
    await tap();
    await sleepSharedContext();
    await tap();
    assert.equal(ctx.state, 'suspended');
    await wakeSharedContext();
    assert.equal(ctx.state, 'running');
  });

  test('a context that never ran sleeps too, and a return without a touch leaves the next one to wake it', async () => {
    const ctx = /** @type {any} */ (await getSharedContext());
    await sleepSharedContext();
    await tap();
    assert.equal(ctx.state, 'suspended');
    ctx.resume = () => Promise.reject(new DOMException('no touch yet', 'NotAllowedError'));
    await wakeSharedContext();
    delete ctx.resume;
    await tap();
    assert.equal(ctx.state, 'running');
  });

  test('a closed context is forgotten, also when close() never ends', async () => {
    const ctx = /** @type {any} */ (await getSharedContext());
    ctx.close = () => new Promise(() => {});
    mock.timers.enable({ apis: ['setTimeout'] });
    const closed = closeSharedContext();
    assert.equal(peekSharedContext(), null);
    mock.timers.tick(1000);
    await closed;
    await tap();
    assert.equal(ctx.resumes, 0);
    assert.notEqual(await getSharedContext(), ctx);
  });

  test('the large buffer only on Android, and only when the user chose it', async () => {
    for (const [device, audioBuffer, hint] of /** @type {const} */ ([
      ['android', 'steady', 'playback'], ['android', 'fast', 'interactive'], ['ios', 'steady', 'interactive'], ['desktop', 'steady', 'interactive'],
    ])) {
      setDevice(DEVICES[device]);
      const ctx = /** @type {any} */ (await getSharedContext({ audioBuffer }));
      assert.equal(ctx.options.latencyHint, hint, `${device}, ${audioBuffer}`);
      await closeSharedContext();
    }
  });
});

// ---- the place that is heard --------------------------------------------------------------------------------------

describe('js/engine/heard-clock.js', () => {
  /** A running context whose timestamp is `behindS` behind currentTime. */
  function clockRig(/** @type {number} */ latencyS, /** @type {number} */ behindS) {
    const t0 = performance.now() - 5000;
    const ctx = {
      state: 'running', baseLatency: 0.003, outputLatency: latencyS, behindS,
      get currentTime() { return (performance.now() - t0) / 1000; },
      getOutputTimestamp() { return { contextTime: ctx.currentTime - ctx.behindS, performanceTime: performance.now() }; },
    };
    const clock = new HeardClock(/** @type {any} */ (ctx));
    const look = () => {
      clock.look();
      for (let i = 0; i < 20; i++) clock.sample();
    };
    return { ctx, clock, look, late: () => ctx.currentTime - clock.now() };
  }

  test('a right timestamp stays as it is', () => {
    const { ctx, clock, look, late } = clockRig(0.2, 0.2);
    look();
    assert.equal(clock.early, false);
    near(late(), 0.2, 0.002, 'behind currentTime');
    near(clock.at(performance.now() + 100) - clock.now(), 0.1, 0.002, 'in 100 ms');
    ctx.behindS = 0.17;
    look();
    assert.equal(clock.early, false, 'a timestamp is never exact');
  });

  test('a timestamp of the rendered frame is put back by the latency', () => {
    const { ctx, clock, look, late } = clockRig(0.2, 0.004);
    near(late(), 0.004, 0.002, 'before the first look');
    look();
    assert.equal(clock.early, true);
    near(late(), 0.204, 0.002, 'behind currentTime');
    near(ctx.currentTime + 0.1 - clock.at(performance.now() + 100), 0.204, 0.002, 'in 100 ms');
    ctx.state = 'suspended';
    ctx.outputLatency = 0;
    near(late(), 0.204, 0.002, 'the last latency counts while the context stands still');
  });

  test('each start looks again: other headphones, or a browser that was corrected', () => {
    const { ctx, clock, look, late } = clockRig(0.2, 0);
    look();
    ctx.outputLatency = 0.12;
    look();
    assert.equal(clock.early, true);
    near(late(), 0.12, 0.002, 'the latency of the new output');
    ctx.behindS = 0.12;
    look();
    assert.equal(clock.early, false);
    near(late(), 0.12, 0.002, 'nothing is subtracted twice');
  });

  test('without a usable timestamp the latencies count, and a short latency proves nothing', () => {
    const { ctx, clock, look, late } = clockRig(0.2, 4.9);
    look();
    assert.equal(clock.early, false);
    near(late(), 0.203, 0.002, 'the timestamps count from zero again');
    /** @type {any} */ (ctx).getOutputTimestamp = () => ({ contextTime: 0, performanceTime: 0 });
    near(late(), 0.203, 0.002, 'no timestamp yet');
    const wired = clockRig(0.008, 0);
    wired.look();
    assert.equal(wired.clock.early, false);
  });
});

// ---- the session on a stand-in engine -----------------------------------------------------------------------------

/** What the session asks of an engine, with a place that the test sets (`x`). Tells its transport as the engine does. */
class StandInEngine extends EventTarget {
  /** @param {any} ac */
  static async create(ac) { return new StandInEngine(ac); }
  /** @param {any} ac */
  constructor(ac) {
    super();
    this.context = ac;
    this.state = 'stopped';
    this.starting = false;
    /** @type {any} */ this.song = null;
    this.planner = { resumeX: 0, lSched: 0.1, setDefaultXfadeMs() {} };
    this.heardClock = { early: false };
    this.x = 0;
    /** @type {any[][]} */ this.calls = [];
  }
  /** @param {string} name */
  count(name) { return this.calls.filter((c) => c[0] === name).length; }
  /** @param {string} state */
  become(state) {
    this.state = state;
    this.dispatchEvent(new CustomEvent(ENGINE_EV.TRANSPORT, { detail: { state } }));
  }
  /** @param {any} song */
  async load(song) {
    log.push('load');
    this.song = song;
  }
  async unload() {
    if (this.song) log.push('unload');
    this.song = null;
  }
  async dispose() {
    this.calls.push(['dispose']);
    return new Promise(() => {}); // a worklet on a context that stands still
  }
  setTempo() {}
  setStem() {}
  setClickVolume() {}
  setLoop() {}
  /** @param {number} x */
  async seek(x) { this.planner.resumeX = x; }
  /** @param {any} o */
  async play(o) {
    this.calls.push(['play', o]);
    this.become('playing');
    return { runId: 1, x0: 0, tStart: 0 };
  }
  #end(/** @type {string} */ name) {
    this.calls.push([name]);
    if (this.state !== 'playing') return;
    this.planner.resumeX = this.x;
    this.become('paused');
  }
  pause() { this.#end('pause'); }
  halt() { this.#end('halt'); }
  stop() { this.become('stopped'); }
  audibleState() { return { x: this.x, a: this.x, t: 0, bar: 0, beat: 0, section: 0, rate: 1, state: this.state }; }
}
/** @type {any} */ (globalThis).__AUDIO_LIFE_ENGINE__ = StandInEngine;
const HARNESS_SESSION = `${new URL('../../js/play/session.js', import.meta.url).href}?audio-life`;
const STAND_IN = `data:text/javascript,${encodeURIComponent('export const PlaybackEngine = globalThis.__AUDIO_LIFE_ENGINE__;')}`;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '../engine/engine.js' && context.parentURL === HARNESS_SESSION) return { url: STAND_IN, shortCircuit: true };
    return next(specifier, context);
  },
});
const { SongSession, crackleTest } = await import(HARNESS_SESSION);

/** What happened in the memory: 'stems', 'load', 'unload', 'repair'. @type {string[]} */
const log = [];
class StandInIo extends EventTarget {
  /** @param {any} msg */
  postMessage(msg) {
    if (msg?.kind !== KIND.REQ) return;
    log.push('stems');
    queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: { kind: KIND.RES, id: msg.id, ok: true, result: {} } })));
  }
  terminate() {}
}
setWorkerFactory(() => new StandInIo());

const BASIC = JSON.parse(readFileSync(new URL('../fixtures/analysis-basic.json', import.meta.url), 'utf8'));
const FRAMES = 2048;
const STEM_BYTES = STEMS_6.length * 2 * FRAMES * 2;

/** The page of Session Musician with two songs in its library; the timers stand still. */
async function sessionRig(/** @type {any} */ t, { library = true } = {}) {
  log.length = 0;
  /** @type {Map<string, any>} */ const manifests = new Map();
  for (const id of ['a', 'b']) {
    const followerRefs = mergeFollowerRefs([], followerRefEntry(SAMPLE_RATE, 'htdemucs6s', 'guitar', 'analysis/ref-guitar.bin'));
    manifests.set(id, {
      songId: id, title: `Song ${id}`, durationS: BASIC.durationS, frames: FRAMES, analysis: { stageB: 'done' }, followerRefs, user: { lastX: 1 },
      separation: { status: 'done', modelId: 'htdemucs6s', stems: STEMS_6.map((name) => ({ name })) },
    });
  }
  const songs = Object.assign(new EventTarget(), {
    get: async (/** @type {string} */ id) => structuredClone(manifests.get(id) ?? null),
    loadAnalysis: async () => structuredClone(BASIC),
    paths: () => ({ stems: () => Object.fromEntries(STEMS_6.map((s) => [s, ['songs', s]])) }),
    patch: async (/** @type {string} */ id, /** @type {any} */ p) => Object.assign(manifests.get(id).user, p.user),
  });
  /** The repair that runs. @type {{ songId: string, finish: () => void }|null} */
  let repair = null;
  const importer = {
    jobs: () => [], busy: () => false,
    repair: (/** @type {string} */ songId) => new Promise((resolve, reject) => {
      log.push('repair');
      repair = { songId, finish: () => { manifests.get(songId).analysis.stageB = 'done'; resolve({ ran: ['stage-b'], stageB: 'done' }); } };
      importer.cancelSong = async () => {
        log.push('cancel');
        reject(new DOMException('Cancelled', 'AbortError'));
      };
    }),
    cancelSong: async () => {},
  };
  const bus = new EventTarget();
  const store = createStore();
  store.set('audioLife', { state: 'running' });
  if (library) store.set('library', [...manifests.values()].map((m) => ({ songId: m.songId, title: m.title, status: 'ready' })));
  const settings = createSettings({ storage: null });
  /** @type {string[]} */ const said = [];
  /** @type {any[]} */ const life = [];
  /** @type {any[]} */ const errors = [];
  on(bus, EV.AUDIO_LIFE, (d) => life.push(d));
  on(bus, EV.ERROR, (d) => errors.push(d));
  const services = /** @type {any} */ ({ songs, importer });
  const ctx = /** @type {any} */ ({
    bus, store, settings, services, ready: Promise.resolve(), alert() {}, announce: (/** @type {string} */ text) => said.push(text),
    getAudioContext: () => getSharedContext(settings.snapshot()),
  });
  const session = new SongSession(ctx);
  services.session = session;
  session.start();
  t.after(async () => {
    mock.timers.reset();
    await session.close();
  });
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  return {
    ctx, bus, store, settings, services, session, said, life, errors, manifests,
    get engine() { return session.engine; },
    get ac() { return /** @type {any} */ (peekSharedContext()); },
    get repair() { return repair; },
    /** Open song a and start the band at `x`. */
    async playing(x = 7) {
      await session.open('a');
      await session.play();
      session.engine.x = x;
      assert.equal(session.playing, true);
    },
  };
}
const BLOCKED = 'The device is still using the audio. End the call or the other sound, then press Play.';

describe('the session and the system', () => {
  test('a call pauses the song at its place; the end of the call starts nothing', async (t) => {
    const rig = await sessionRig(t);
    await rig.playing();
    rig.ac.become('interrupted');
    assert.equal(rig.engine.count('halt'), 1);
    assert.equal(rig.engine.count('pause'), 0, 'no fade after the call');
    assert.equal(rig.session.playing, false);
    assert.equal(rig.store.get('transport').state, 'paused');
    assert.equal(rig.session.place.x, 7);
    rig.ac.become('running');
    await settle();
    assert.deepEqual(rig.life, [{ state: 'interrupted' }, { state: 'running' }]);
    assert.deepEqual(rig.store.get('audioLife'), { state: 'running' });
    assert.equal(rig.engine.count('play'), 1);
    await rig.session.play();
    assert.equal(rig.session.playing, true);
  });

  test('Play during a call: paused, after three seconds the sentence, and Play works when the call is over', async (t) => {
    const rig = await sessionRig(t);
    await rig.playing();
    rig.ac.become('interrupted');
    rig.ac.stuck = true;
    const pressed = rig.session.play();
    mock.timers.tick(2900);
    await settle();
    assert.equal(rig.session.status, '');
    mock.timers.tick(200);
    assert.equal(await pressed, null);
    assert.equal(rig.session.status, BLOCKED);
    assert.deepEqual(rig.said, [BLOCKED]);
    assert.equal(rig.store.get('audioLife').state, 'blocked');
    assert.equal(rig.session.playing, false);
    rig.ac.stuck = false;
    rig.ac.become('running');
    await settle();
    assert.equal(rig.session.status, '');
    assert.equal(rig.store.get('audioLife').state, 'running');
    assert.equal(rig.engine.count('play'), 1, 'no sound starts by itself');
    await rig.session.play();
    assert.equal(rig.engine.count('play'), 2);
  });

  test('a first Play that is blocked clears when a touch wakes the context', async (t) => {
    const rig = await sessionRig(t);
    await rig.session.open('a');
    rig.ac.stuck = true;
    const pressed = rig.session.play();
    mock.timers.tick(3000);
    await pressed;
    assert.equal(rig.store.get('audioLife').state, 'blocked');
    rig.ac.stuck = false;
    await tap();
    assert.equal(rig.session.status, '');
    assert.deepEqual(rig.store.get('audioLife'), { state: 'running' });
  });

  test('a pause while the context wakes cancels the start without a word', async (t) => {
    const rig = await sessionRig(t);
    await rig.session.open('a');
    rig.ac.stuck = true;
    const pressed = rig.session.play();
    rig.session.pause();
    mock.timers.tick(3000);
    assert.equal(await pressed, null);
    assert.deepEqual([rig.session.status, rig.said, rig.life], ['', [], []]);
  });

  test('after a stop from outside a touch elsewhere wakes the context, and the song stays paused', async (t) => {
    const rig = await sessionRig(t);
    await rig.playing();
    rig.ac.become('suspended');
    await tap();
    assert.equal(rig.ac.state, 'running');
    assert.equal(rig.store.get('transport').state, 'paused');
    assert.equal(rig.engine.count('play'), 1);
  });

  test('the Play button of the system starts the band without a count-in', async (t) => {
    const rig = await sessionRig(t);
    await rig.playing();
    rig.engine.heardClock.early = true;
    rig.ac.become('suspended');
    const { now } = performance;
    t.mock.method(performance, 'now', () => now.call(performance) + 5000); // long after the last touch
    rig.ac.become('running');
    await settle();
    assert.equal(rig.engine.count('play'), 2);
    assert.equal(rig.engine.calls.at(-1)[1].countIn.enabled, false);
    assert.equal(rig.ac.suspends, 0, 'the latency was read at this start');
  });

  test('that button starts nothing while another tool shows', async (t) => {
    const rig = await sessionRig(t);
    await rig.playing();
    rig.ac.become('suspended');
    /** @type {any} */ (globalThis).location.hash = '#mixer';
    const { now } = performance;
    t.mock.method(performance, 'now', () => now.call(performance) + 5000);
    rig.ac.become('running');
    await settle();
    assert.deepEqual([rig.engine.count('play'), rig.ac.state], [1, 'suspended']);
  });

  test('the Test bench without a song: a call is told, and the context sleeps after 45 seconds', async (t) => {
    const rig = await sessionRig(t);
    const ac = await rig.ctx.getAudioContext();
    rig.session.watch(ac);
    ac.become('running');
    ac.become('interrupted');
    ac.become('running');
    assert.deepEqual(rig.life, [{ state: 'interrupted' }, { state: 'running' }]);
    mock.timers.tick(45000);
    await settle();
    assert.equal(ac.state, 'suspended');
    await rig.session.open('a');
    await wakeSharedContext();
    ac.become('interrupted');
    assert.equal(rig.life.length, 3, 'one watch for each context');
  });

  test('a Play that had not started yet ends with the stop, and the next one works', async (t) => {
    const rig = await sessionRig(t);
    await rig.session.open('a');
    rig.engine.play = () => new Promise(() => {}); // a worklet on a context that stands still never answers
    void rig.session.play();
    await settle();
    rig.ac.become('interrupted');
    delete rig.engine.play;
    await rig.session.play();
    assert.equal(rig.session.playing, true);
  });

  test('each Play sets the kind of session again', async (t) => {
    const rig = await sessionRig(t);
    await rig.session.open('a');
    audioSession.type = 'auto';
    await rig.session.play();
    assert.equal(audioSession.type, 'playback');
  });

  test('leaving the tool suspends the context without a word', async (t) => {
    const rig = await sessionRig(t);
    await rig.playing();
    rig.session.pause();
    await sleepSharedContext();
    await wakeSharedContext();
    assert.deepEqual(rig.life, []);
    assert.equal(rig.engine.count('halt'), 0);
  });
});

describe('another output, chosen in Settings', () => {
  /** Chrome stops a running context for the switch. It starts it again before or after the promise has settled. */
  async function rigWithOutput(/** @type {any} */ t, /** @type {boolean} */ late) {
    setDevice(DEVICES.desktop);
    const rig = await sessionRig(t);
    await rig.playing();
    rig.ac.setSinkId = async () => {
      rig.ac.become('suspended');
      await settle();
      if (late) setImmediate(() => rig.ac.become('running'));
      else rig.ac.become('running');
    };
    return rig;
  }

  for (const late of [false, true]) {
    test(`a band that plays goes on, and a paused one stays paused (${late ? 'late' : 'early'} start)`, async (t) => {
      const rig = await rigWithOutput(t, late);
      await setSink('speaker');
      await settle();
      assert.equal(rig.ac.state, 'running');
      assert.deepEqual([rig.session.playing, rig.engine.count('halt'), rig.life], [true, 0, []]);
      rig.session.pause();
      const { now } = performance;
      t.mock.method(performance, 'now', () => now.call(performance) + 5000); // a slow device: long after the last touch
      await setSink('');
      await settle();
      assert.equal(rig.ac.state, 'running');
      assert.deepEqual([rig.session.playing, rig.engine.count('play'), rig.life], [false, 1, []]);
    });
  }

  test('a stop by the system counts again after it, also after a switch that failed', async (t) => {
    const rig = await rigWithOutput(t, false);
    await setSink('speaker');
    rig.ac.setSinkId = async () => { throw new DOMException('gone', 'NotFoundError'); };
    await assert.rejects(setSink('gone'), { name: 'NotFoundError' });
    rig.ac.become('suspended');
    assert.deepEqual([rig.session.playing, rig.life], [false, [{ state: 'interrupted' }]]);
  });
});

describe('sleep after a pause', () => {
  const paused = async (/** @type {any} */ t) => {
    const rig = await sessionRig(t);
    await rig.playing();
    rig.session.pause();
    return rig;
  };

  test('a phone suspends the context 45 seconds after the pause, and Play wakes it', async (t) => {
    const rig = await paused(t);
    mock.timers.tick(44900);
    await settle();
    assert.equal(rig.ac.state, 'running');
    mock.timers.tick(200);
    await settle();
    assert.equal(rig.ac.state, 'suspended');
    assert.deepEqual(rig.life, []);
    await tap();
    assert.equal(rig.ac.state, 'suspended', 'only Play wakes it');
    await rig.session.play();
    assert.equal(rig.ac.state, 'running');
    mock.timers.tick(100000);
    await settle();
    assert.equal(rig.ac.state, 'running', 'never while the band plays');
  });

  test('not while a Play waits for the end of a call', async (t) => {
    const rig = await paused(t);
    rig.ac.become('interrupted');
    mock.timers.tick(43500);
    /** @type {() => void} */ let over = () => {};
    rig.ac.resume = () => new Promise((resolve) => { over = () => { rig.ac.become('running'); resolve(undefined); }; });
    const pressed = rig.session.play();
    mock.timers.tick(2500);
    assert.equal(rig.ac.suspends, 0);
    over();
    await pressed;
    assert.equal(rig.session.playing, true);
  });

  test('a Play that gave up lets it sleep later', async (t) => {
    const rig = await paused(t);
    rig.ac.become('interrupted');
    rig.ac.stuck = true;
    const pressed = rig.session.play();
    mock.timers.tick(3000);
    assert.equal(await pressed, null);
    mock.timers.tick(45000);
    assert.equal(rig.ac.suspends, 1);
  });

  test('Follow mode wakes it when it is switched on, once', async (t) => {
    const rig = await paused(t);
    mock.timers.tick(45000);
    await settle();
    assert.equal(rig.ac.state, 'suspended');
    rig.store.set('follow', { enabled: true });
    await settle();
    assert.equal(rig.ac.state, 'running');
    assert.deepEqual([rig.engine.count('play'), rig.life], [1, []]);
    rig.ac.become('interrupted');
    const { resumes } = rig.ac;
    rig.store.set('follow', { enabled: true, levelDb: -60 });
    await settle();
    assert.equal(rig.ac.resumes, resumes, 'not at every level that it tells');
  });

  test('a computer never does', async (t) => {
    setDevice(DEVICES.desktop);
    const rig = await paused(t);
    mock.timers.tick(1000000);
    await settle();
    assert.deepEqual([rig.ac.state, rig.ac.suspends], ['running', 0]);
  });

  for (const [what, service] of /** @type {[string, any][]} */ ([
    ['Follow mode', { follow: { enabled: true } }], ['a take', { takes: { status: { busy: true } } }], ['a calibration', { calibration: { busy: true } }],
  ])) {
    test(`it waits for ${what}`, async (t) => {
      const rig = await paused(t);
      Object.assign(rig.services, service);
      mock.timers.tick(50000);
      await settle();
      assert.equal(rig.ac.state, 'running');
      for (const name of Object.keys(service)) delete rig.services[name];
      mock.timers.tick(50000);
      await settle();
      assert.equal(rig.ac.state, 'suspended');
    });
  }
});

describe('the latency of another output', () => {
  const headphones = () => navigator.mediaDevices.dispatchEvent(new Event('devicechange'));

  test('where the timestamps are right, no context is suspended for it', async (t) => {
    const rig = await sessionRig(t);
    await rig.playing();
    rig.session.pause();
    headphones();
    await settle();
    await rig.session.play();
    assert.equal(rig.ac.suspends, 0);
  });

  test('where they are early, a change of the output and the next Play read the latency again', async (t) => {
    const rig = await sessionRig(t);
    await rig.playing();
    rig.engine.heardClock.early = true;
    headphones();
    await settle();
    assert.equal(rig.ac.suspends, 0, 'never while the band plays');
    rig.session.pause();
    headphones();
    await settle();
    assert.deepEqual([rig.ac.suspends, rig.ac.state], [1, 'running']);
    await rig.session.play();
    assert.equal(rig.ac.suspends, 1, 'read just now');
    rig.session.pause();
    await rig.session.play();
    assert.deepEqual([rig.ac.suspends, rig.ac.state, rig.session.playing], [2, 'running', true]);
    assert.deepEqual(rig.life, []);
  });

  test('a computer never suspends for it', async (t) => {
    setDevice(DEVICES.desktop);
    const rig = await sessionRig(t);
    await rig.playing();
    rig.engine.heardClock.early = true;
    rig.session.pause();
    headphones();
    await settle();
    await rig.session.play();
    assert.equal(rig.ac.suspends, 0);
  });
});

describe('the media controls of Android', () => {
  test('the title, Play, Pause, Next and Previous, from the first Play until the song or its context goes', async (t) => {
    setDevice(DEVICES.android);
    const rig = await sessionRig(t);
    /** @type {string[]} */ const cues = [];
    on(rig.bus, EV.CUE, (d) => cues.push(/** @type {any} */ (d).cue));
    await rig.session.open('a');
    assert.equal(media.metadata, null, 'nothing before the first Play');
    await rig.session.play();
    assert.deepEqual([media.metadata?.title, media.playbackState], ['Song a', 'playing']);
    media.buttons.nexttrack?.();
    media.buttons.previoustrack?.();
    assert.deepEqual(cues, ['next', 'previous']);
    media.buttons.pause?.();
    assert.deepEqual([rig.session.playing, media.playbackState], [false, 'paused']);
    media.buttons.play?.();
    await settle();
    assert.deepEqual([rig.session.playing, media.playbackState], [true, 'playing']);
    const done = rig.session.restartAudio();
    await settle();
    mock.timers.tick(1000);
    await done;
    assert.equal(media.metadata, null, 'released with the context');
    await rig.session.play();
    await rig.session.open('b');
    assert.equal(media.metadata, null, 'released with the song');
    await rig.session.play();
    assert.equal(media.metadata?.title, 'Song b');
    await rig.session.close();
    assert.deepEqual([media.metadata, media.playbackState], [null, 'none']);
  });

  test('a Play that is blocked shows paused', async (t) => {
    setDevice(DEVICES.android);
    const rig = await sessionRig(t);
    await rig.session.open('a');
    rig.ac.stuck = true;
    const pressed = rig.session.play();
    await settle();
    assert.equal(media.playbackState, 'playing', 'claimed with the tap');
    mock.timers.tick(3000);
    await pressed;
    assert.equal(media.playbackState, 'paused');
  });

  test('a call pauses the song as a stop by the system; the next Play that works ends that', async (t) => {
    setDevice(DEVICES.android);
    const rig = await sessionRig(t);
    await rig.playing();
    await loseSound();
    assert.deepEqual([rig.session.playing, rig.engine.count('halt'), rig.engine.count('pause')], [false, 1, 0]);
    assert.deepEqual(rig.life, [{ state: 'interrupted' }]);
    assert.deepEqual([media.playbackState, rig.ac.state], ['paused', 'suspended']);
    await tap();
    assert.equal(rig.ac.state, 'suspended', 'only Play wakes it');
    await rig.session.play();
    assert.equal(rig.session.playing, true);
    assert.deepEqual(rig.life.at(-1), { state: 'running' });
  });

  test('a Play during the call says why it is silent', async (t) => {
    setDevice(DEVICES.android);
    const rig = await sessionRig(t);
    await rig.session.open('a');
    rig.engine.play = () => new Promise(() => {}); // it still starts when the system takes the sound back
    void rig.session.play();
    await settle();
    await loseSound();
    delete rig.engine.play;
    assert.deepEqual([rig.session.status, rig.said, rig.life], [BLOCKED, [BLOCKED], [{ state: 'blocked' }]]);
    assert.equal(media.playbackState, 'paused');
    await rig.session.play();
    assert.deepEqual([rig.session.playing, rig.session.status, rig.life.at(-1)], [true, '', { state: 'running' }]);
  });

  test('while another tool shows, the buttons start no song and send no cue', async (t) => {
    setDevice(DEVICES.android);
    const rig = await sessionRig(t);
    /** @type {any[]} */ const cues = [];
    on(rig.bus, EV.CUE, (d) => cues.push(d));
    await rig.playing();
    rig.session.pause();
    /** @type {any} */ (globalThis).location.hash = '#signal-chain';
    for (const name of ['play', 'nexttrack', 'previoustrack']) media.buttons[name]?.();
    await settle();
    assert.deepEqual([rig.engine.count('play'), cues], [1, []]);
  });

  test('an iPhone shows nothing', async (t) => {
    const rig = await sessionRig(t);
    await rig.playing();
    assert.equal(media.metadata, null);
  });
});

describe('restartAudio()', () => {
  test('a new context, the same stems, the same place, and the word that it was restarted', async (t) => {
    const rig = await sessionRig(t);
    await rig.playing(9);
    const { ac, engine } = rig;
    const { pcm } = engine.song;
    ac.become('interrupted');
    const done = rig.session.restartAudio();
    await settle();
    mock.timers.tick(1000);
    assert.equal(await done, true);
    assert.equal(ac.state, 'closed');
    assert.equal(engine.count('dispose'), 1);
    assert.notEqual(rig.ac, ac);
    assert.notEqual(rig.engine, engine);
    assert.equal(rig.engine.song.pcm, pcm, 'no second set of stems');
    assert.equal(rig.session.place.x, 9);
    assert.equal(rig.session.playing, false);
    assert.deepEqual(rig.life.at(-1), { state: 'running', restarted: true });
    assert.match(rig.session.status, /open the page in a new one/);
    ac.become('interrupted');
    assert.equal(rig.life.length, 2, 'the old context is not watched any more');
    await rig.session.play();
    assert.equal(rig.session.playing, true);
    assert.equal(rig.session.status, '');
  });

  test('it fades a band that plays, and takes the setting for the buffer', async (t) => {
    setDevice(DEVICES.android);
    const rig = await sessionRig(t);
    await rig.playing();
    const { ac } = rig;
    rig.settings.set('audioBuffer', 'steady');
    const done = rig.session.restartAudio();
    await settle();
    assert.equal(ac.state, 'running', 'the fade is heard');
    mock.timers.tick(200);
    assert.equal(await done, true);
    assert.equal(rig.ac.options.latencyHint, 'playback');
  });

  test('it ends a take, a calibration and Follow mode while the old context is still there', async (t) => {
    const rig = await sessionRig(t);
    await rig.playing();
    /** @type {string[]} */ const ended = [];
    const end = (/** @type {string} */ what) => async () => { ended.push(`${what}, ${rig.ac?.state}`); };
    Object.assign(rig.services, {
      takes: { cancel: end('take') }, calibration: { cancel: end('calibration') }, follow: { enabled: true, disable: end('Follow mode') },
    });
    const done = rig.session.restartAudio();
    await settle();
    mock.timers.tick(1000);
    await done;
    assert.deepEqual(ended, ['take, running', 'calibration, running', 'Follow mode, running']);
  });

  test('a song that does not open again is closed, and the old latency does not count any more', async (t) => {
    const rig = await sessionRig(t);
    await rig.playing();
    rig.session.pause();
    rig.manifests.get('a').separation.status = 'failed';
    const done = rig.session.restartAudio();
    await settle();
    mock.timers.tick(1000);
    assert.equal(await done, false);
    assert.deepEqual(rig.life, [{ state: 'running', restarted: true }]);
    assert.deepEqual([rig.errors.length, rig.session.loaded, rig.session.songId, rig.session.heldBytes()], [1, false, null, 0]);
  });

  test('without a song it only makes room for a new context', async (t) => {
    const rig = await sessionRig(t);
    await getSharedContext();
    const done = rig.session.restartAudio();
    await settle();
    mock.timers.tick(1000);
    assert.equal(await done, true);
    assert.equal(rig.ac, null);
  });
});

describe('memory', () => {
  test('the stems count before they are there, and until the song is closed', async (t) => {
    /** @type {number[]} */ const seen = [];
    t.after(onPlaying((list) => seen.push(list.reduce((sum, p) => sum + p.bytes, 0))));
    const rig = await sessionRig(t);
    assert.equal(rig.session.heldBytes(), 0);
    await rig.session.open('a');
    assert.equal(rig.session.heldBytes(), STEM_BYTES);
    await rig.session.open('b');
    assert.equal(rig.session.heldBytes(), STEM_BYTES);
    await rig.session.close();
    assert.equal(rig.session.heldBytes(), 0);
    assert.deepEqual(seen, [0, STEM_BYTES, 0, STEM_BYTES, 0]);
  });

  test('a song that closes for one that does not open lets its stems go', async (t) => {
    const rig = await sessionRig(t);
    await rig.session.open('a');
    rig.manifests.get('b').separation.status = 'failed';
    const closed = rig.session.close();
    await assert.rejects(rig.session.open('b'));
    await closed;
    assert.deepEqual([rig.session.songId, rig.session.heldBytes()], [null, 0]);
  });

  test('a phone repairs the analysis before it loads the stems', async (t) => {
    const rig = await sessionRig(t);
    rig.manifests.get('a').analysis.stageB = 'pending';
    const opened = rig.session.open('a');
    await settle();
    assert.deepEqual(log, ['repair']);
    assert.equal(rig.session.status, 'Finishing analysis…');
    rig.repair?.finish();
    await opened;
    assert.deepEqual(log, ['repair', 'stems', 'load']);
    assert.equal(rig.session.loaded, true);
  });

  test('the stems wait until an import has made room for them', async (t) => {
    const rig = await sessionRig(t);
    const room = Promise.withResolvers();
    let held = 0;
    t.after(onPlaying((list) => { held = list.length; }));
    rig.services.importer.makeRoom = () => {
      log.push(`make room, ${held} held`);
      return room.promise;
    };
    const opened = rig.session.open('a');
    await settle();
    assert.deepEqual(log, ['make room, 1 held']);
    room.resolve();
    await opened;
    assert.deepEqual(log, ['make room, 1 held', 'stems', 'load']);
  });

  test('another song does not wait for that repair', async (t) => {
    const rig = await sessionRig(t);
    rig.manifests.get('a').analysis.stageB = 'pending';
    const first = rig.session.open('a');
    await settle();
    await rig.session.open('b');
    await first;
    assert.deepEqual(log, ['repair', 'cancel', 'stems', 'load']);
    assert.equal(rig.session.songId, 'b');
    assert.deepEqual(rig.errors, []);
  });

  test('a paused import is still work: its song stays shut, and another song opens without its repair', async (t) => {
    const rig = await sessionRig(t);
    Object.assign(rig.services.importer, {
      jobs: () => [{ songId: 'a', kind: 'import', status: 'paused' }],
      busy: (/** @type {string} */ id) => id === 'a',
    });
    await assert.rejects(rig.session.open('a'), /“Song a” is still importing/);
    rig.manifests.get('b').analysis.stageB = 'pending';
    await rig.session.open('b');
    assert.deepEqual(log, ['stems', 'load']);
  });

  test('while the Mixer splits a song opens without its repair, also with another part', async (t) => {
    const rig = await sessionRig(t);
    const split = Promise.withResolvers();
    const mixer = withHeavyLock('mixer-split', () => split.promise);
    await rig.session.open('a');
    rig.settings.set('instrument', 'bass');
    await settle();
    assert.deepEqual([log, rig.session.loaded, rig.store.get('song').instrumentStem], [['stems', 'load', 'load'], true, 'bass']);
    split.resolve();
    await mixer;
    rig.settings.set('instrument', 'keys');
    await settle();
    assert.deepEqual(log.slice(3), ['unload', 'repair'], 'afterwards the repair comes first again');
    rig.repair?.finish();
  });

  test('a song without an analysis says that it waits for the Mixer, and counts so that a split can make room', async (t) => {
    /** @type {number[]} */ let held = [];
    t.after(onPlaying((list) => { held = list.map((p) => p.bytes); }));
    const rig = await sessionRig(t);
    let analysed = false;
    rig.services.songs.loadAnalysis = async () => (analysed ? structuredClone(BASIC) : null);
    const { repair } = rig.services.importer;
    /** @type {(why: string|null) => void} */ let tell = () => {};
    rig.services.importer.repair = (/** @type {string} */ songId, /** @type {any} */ { onWait }) => {
      tell = onWait;
      return repair(songId);
    };
    const opened = rig.session.open('a');
    await settle();
    assert.deepEqual([rig.session.status, held], ['Analysing “Song a”…', [STEM_BYTES]]);
    tell('Waiting for the Mixer');
    assert.equal(rig.session.status, 'Waiting for the Mixer');
    tell(null);
    assert.equal(rig.session.status, 'Analysing “Song a”…');
    analysed = true;
    rig.repair?.finish();
    await opened;
    assert.deepEqual([rig.session.loaded, held], [true, [STEM_BYTES]]);
  });

  test('a split closes the open song', async (t) => {
    const rig = await sessionRig(t);
    rig.manifests.get('a').frames = 3e6; // 72 MB
    await rig.session.open('a');
    await closeLargeSong();
    assert.deepEqual([rig.session.songId, rig.session.heldBytes()], [null, 0]);
  });

  test('a computer repairs beside the song', async (t) => {
    setDevice(DEVICES.desktop);
    const rig = await sessionRig(t);
    rig.manifests.get('a').analysis.stageB = 'pending';
    await rig.session.open('a');
    assert.deepEqual(log, ['stems', 'load', 'repair']);
    rig.repair?.finish();
  });
});

describe('underruns', () => {
  test('more than three in ten seconds', () => {
    const steady = crackleTest();
    assert.equal([0, 1, 2, 3, 3, 3].some((n, i) => steady(n, i * 1000)), false);
    const slow = crackleTest();
    for (let s = 0; s < 60; s++) assert.equal(slow(Math.floor(s / 4), s * 1000), false, `one in four seconds, at ${s}`);
    const bad = crackleTest();
    assert.deepEqual([5, 6, 8, 9].map((n, i) => bad(n, i * 1000)), [false, false, false, true], 'the ones before the start do not count');
  });

  test('Android with the small buffer tells it once; the large buffer and other devices never do', async (t) => {
    for (const [device, audioBuffer, want] of /** @type {const} */ ([['android', 'fast', 1], ['android', 'steady', 0], ['ios', 'fast', 0]])) {
      setDevice(DEVICES[device]);
      const rig = await sessionRig(t);
      rig.settings.set('audioBuffer', audioBuffer);
      await rig.session.open('a');
      rig.ac.playbackStats = { underrunEvents: 0 };
      for (let run = 0; run < 2; run++) {
        await rig.session.play();
        for (let s = 0; s < 6; s++) {
          mock.timers.tick(1000);
          rig.ac.playbackStats.underrunEvents += 2;
        }
        rig.session.pause();
      }
      assert.deepEqual(rig.life, Array(want).fill({ state: 'running', crackling: true }), `${device}, ${audioBuffer}`);
      await rig.session.close();
      mock.timers.reset();
      await closeSharedContext();
    }
  });
});

// ---- the song that comes back -------------------------------------------------------------------------------------

describe('js/play/restore.js', () => {
  const record = (/** @type {string} */ key) => JSON.parse(local.get(key) ?? 'null');
  const records = () => [record(LS.open), record(LS.opening)];
  /** A start of the page. */
  async function start(/** @type {any} */ t, /** @type {string} */ hash = '', /** @type {any} */ o = {}) {
    /** @type {any} */ (globalThis).location.hash = hash;
    const rig = await sessionRig(t, o);
    installRestore(rig.ctx);
    await settle();
    return Object.assign(rig, { restore: rig.services.restore });
  }
  const left = (/** @type {object} */ open, /** @type {object|null} */ opening = null) => {
    local.set(LS.open, JSON.stringify({ at: Date.now(), ...open }));
    if (opening) local.set(LS.opening, JSON.stringify(opening));
  };

  test('nothing is written without the one-tab lock', async (t) => {
    const rig = await start(t);
    await rig.playing();
    rig.session.pause();
    assert.deepEqual(records(), [null, null]);
  });

  test('the place is written every five seconds, at a pause, on a hidden and on a left page', async (t) => {
    assert.equal(await takeLock(), true);
    const rig = await start(t);
    await rig.playing(7);
    mock.timers.tick(5000);
    assert.deepEqual([record(LS.open).songId, record(LS.open).x], ['a', 7]);
    rig.engine.x = 8;
    mock.timers.tick(4900);
    assert.equal(record(LS.open).x, 7);
    /** @type {any} */ (document).hidden = true;
    document.dispatchEvent(new Event('visibilitychange'));
    /** @type {any} */ (document).hidden = false;
    assert.equal(record(LS.open).x, 8);
    rig.engine.x = 9;
    page.dispatchEvent(new Event('pagehide'));
    assert.equal(record(LS.open).x, 9);
    rig.engine.x = 10;
    rig.session.pause();
    assert.equal(record(LS.open).x, 10);
    assert.equal(savedPlace('a'), 10);
    assert.equal(savedPlace('b'), null);
  });

  test('the mark stands while a song loads', async (t) => {
    const rig = await start(t);
    rig.manifests.get('a').analysis.stageB = 'pending';
    const opened = rig.session.open('a');
    await settle();
    assert.equal(record(LS.opening).songId, 'a');
    // The system ends hidden pages for reasons of its own, so there the mark would accuse the load.
    for (const hidden of [true, false]) {
      /** @type {any} */ (document).hidden = hidden;
      document.dispatchEvent(new Event('visibilitychange'));
      assert.equal(record(LS.opening)?.songId, hidden ? undefined : 'a');
    }
    rig.repair?.finish();
    await opened;
    assert.equal(record(LS.opening), null);
    // A load that fails did not end the page, and neither did a player who leaves it.
    rig.manifests.get('b').analysis.stageB = 'pending';
    const second = rig.session.open('b');
    await settle();
    assert.equal(record(LS.opening).songId, 'b');
    page.dispatchEvent(new Event('pagehide'));
    assert.equal(record(LS.opening), null);
    rig.repair?.finish();
    await second;
  });

  test('a song that the page cannot open by itself: no mark is left, and the views may offer it at once', async (t) => {
    left({ songId: 'a', x: 5.5 });
    /** @type {any} */ (globalThis).location.hash = '#session/play';
    const rig = await sessionRig(t);
    rig.services.songs.loadAnalysis = async () => { throw new Error('damaged'); };
    installRestore(rig.ctx);
    /** @type {any[]} */ const seen = [];
    for (const type of ['loading', 'closed']) {
      rig.session.addEventListener(type, () => seen.push([type, record(LS.opening)?.songId, rig.services.restore.pending()?.songId]));
    }
    await settle();
    assert.deepEqual(seen, [['loading', 'a', undefined], ['closed', undefined, 'a']]);
    assert.equal(rig.errors.length, 1);
  });

  test('#session/play brings the song back, paused at its place', async (t) => {
    left({ songId: 'a', x: 5.5 });
    const rig = await start(t, '#session/play');
    assert.equal(rig.session.loaded, true);
    assert.deepEqual(rig.session.place, { songId: 'a', x: 5.5 });
    assert.equal(rig.engine.count('play'), 0);
    assert.equal(rig.restore.pending(), null);
  });

  for (const hash of ['', '#session', '#session/library', '#mixer']) {
    test(`a start with "${hash}" offers it instead`, async (t) => {
      left({ songId: 'a', x: 5.5 });
      const rig = await start(t, hash);
      assert.equal(rig.session.songId, null);
      assert.deepEqual(rig.restore.pending(), { songId: 'a', title: 'Song a', x: 5.5 });
      await rig.session.open('b');
      assert.equal(rig.restore.pending(), null, 'gone when any song is open');
    });
  }

  test('left Play before the page is ready: the song is offered', async (t) => {
    left({ songId: 'a', x: 5.5 });
    /** @type {any} */ (globalThis).location.hash = '#session/play';
    const rig = await sessionRig(t);
    installRestore(rig.ctx);
    assert.equal(rig.services.restore.pending(), null, 'about to open');
    /** @type {any[]} */ const told = [];
    rig.store.subscribe('song', () => told.push(rig.services.restore.pending()?.songId));
    /** @type {any} */ (globalThis).location.hash = '#session/library';
    await settle();
    assert.equal(rig.session.songId, null);
    assert.deepEqual(told, ['a'], 'the views are told once');
  });

  test('a leftover mark: the last load ended the page, so the song is only offered', async (t) => {
    left({ songId: 'a', x: 5.5 }, { songId: 'a', at: 1 });
    const rig = await start(t, '#session/play');
    assert.equal(rig.session.songId, null);
    assert.equal(rig.restore.pending().songId, 'a');
    assert.equal(record(LS.opening).songId, 'a', 'until a song has loaded');
    assert.equal(await rig.restore.open(), true);
    assert.equal(rig.session.place.x, 5.5);
    assert.equal(record(LS.opening), null);
  });

  test('a song that is gone, or cannot play, is not offered', async (t) => {
    left({ songId: 'gone', x: 5.5 });
    const rig = await start(t, '#session/play');
    assert.equal(rig.restore.pending(), null);
    assert.equal(await rig.restore.open(), false);
    left({ songId: 'a', x: 5.5 });
    rig.store.set('library', [{ songId: 'a', title: 'Song a', status: 'importing' }]);
    assert.equal(rig.restore.pending(), null);
    rig.store.set('library', [{ songId: 'a', title: 'Song a', status: 'importing', mixReady: true }]);
    assert.equal(rig.restore.pending().songId, 'a', 'it plays as one full mix');
    local.set(LS.open, '{');
    assert.equal(rig.restore.pending(), null);
  });

  test('a song that fails to open says so once and is offered again', async (t) => {
    left({ songId: 'a', x: 5.5 });
    const rig = await start(t);
    /** @type {any} */ (globalThis).location.hash = '#session/play';
    rig.manifests.get('a').separation.status = 'failed';
    assert.equal(await rig.restore.open(), false);
    assert.equal(rig.errors.length, 1);
    assert.match(rig.errors[0].message, /Song a/);
    assert.equal(rig.restore.pending().songId, 'a');
  });

  test('a computer writes, offers and opens nothing', async (t) => {
    setDevice(DEVICES.desktop);
    left({ songId: 'a', x: 5.5 });
    const before = records();
    const rig = await start(t, '#session/play');
    assert.equal(rig.session.songId, null);
    assert.equal(rig.restore.pending(), null);
    assert.equal(await rig.restore.open(), false);
    await rig.session.open('a');
    assert.equal(rig.session.place.x, 1, 'the place of the manifest');
    await rig.session.play();
    mock.timers.tick(20000);
    rig.session.pause();
    page.dispatchEvent(new Event('pagehide'));
    assert.deepEqual(records(), before);
  });

  // Last: the page has the lock since the second test, and none after this one.
  test('another page takes Session over: the place is saved, then the song and its memory go', async (t) => {
    const rig = await start(t);
    await rig.playing(12);
    /** @type {any} */ (lockChannel).dispatchEvent(new MessageEvent('message', { data: { type: 'take-over', at: Date.now() } }));
    assert.equal(rig.engine.count('halt'), 1, 'silent at once');
    assert.equal(record(LS.open).x, 12);
    await settle();
    assert.equal(rig.manifests.get('a').user.lastX, 12);
    assert.equal(rig.session.songId, null);
    assert.equal(rig.session.heldBytes(), 0);
    local.clear();
    await rig.playing();
    rig.session.pause();
    assert.deepEqual(records(), [null, null], 'the other page writes now');
  });
});
