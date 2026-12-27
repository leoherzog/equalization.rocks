// The modules of shared/ (ARCHITECTURE.md §15): device tiers, accept lists, audio session, heavy lock, attempts, log.
// The wake lock has its own file. Run: node --test test/unit/shared.test.mjs
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEVICE_KEY, LIMITS, getDevice, isCoarse, onCoarseChange, readDevice, setDevice, setDeviceOverride } from '../../shared/device.js';
import { audioAccept, splitAccepted } from '../../shared/accept.js';
import { note, readLog } from '../../shared/flight-log.js';
import { blankComments } from '../../tools/check-converted.mjs';

const SHARED = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../shared');
const FILES = readdirSync(SHARED).filter((f) => f.endsWith('.js'));

const settle = (ms = 0) => new Promise((r) => { setTimeout(r, ms); });

// ---- a stand-in browser -----------------------------------------------------------------------

/** @type {Map<string, PropertyDescriptor|undefined>} */
const replaced = new Map();
/** Replace globals until the end of the test. @param {Record<string, any>} globals */
function stub(globals) {
  for (const [name, value] of Object.entries(globals)) {
    if (!replaced.has(name)) replaced.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  }
}
afterEach(() => {
  for (const [name, own] of replaced) {
    if (own) Object.defineProperty(globalThis, name, own);
    else delete (/** @type {any} */ (globalThis))[name];
  }
  replaced.clear();
  setDevice(null);
});

function fakeStorage(entries = {}) {
  const data = new Map(Object.entries(entries));
  return {
    data,
    getItem: (/** @type {string} */ k) => data.get(k) ?? null,
    setItem: (/** @type {string} */ k, /** @type {string} */ v) => { data.set(k, String(v)); },
    removeItem: (/** @type {string} */ k) => { data.delete(k); },
  };
}

/** `window` as far as events go. */
function fakeWindow() {
  const target = new EventTarget();
  stub({ addEventListener: target.addEventListener.bind(target), removeEventListener: target.removeEventListener.bind(target) });
  return target;
}

let pages = 0;
/** A module as a new page loads it: with its own state. @param {string} file @returns {Promise<any>} */
const load = (file) => import(`../../shared/${file}?page=${++pages}`);

const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Mobile/15E148 Safari/604.1';
const MAC_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Safari/605.1.15';
const chrome = (/** @type {string} */ os) => `Mozilla/5.0 (${os}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/160.0.0.0 Safari/537.36`;

/**
 * @param {string} userAgent
 * @param {{ size?: [number, number], cores?: number, memory?: number, touch?: number, ios?: boolean, memory64?: boolean, webkit?: boolean, connection?: object, platform?: string }} [o]
 */
function env(userAgent, { size = [1440, 900], cores = 8, memory, touch = 0, ios = false, memory64 = true, webkit = ios, connection, platform } = {}) {
  return {
    navigator: {
      userAgent, hardwareConcurrency: cores, maxTouchPoints: touch,
      ...(memory && { deviceMemory: memory }), ...(connection && { connection }), ...(platform && { userAgentData: { platform } }),
    },
    screen: { width: size[0], height: size[1] },
    CSS: { supports: (/** @type {string} */ name) => ios && name === '-webkit-touch-callout' },
    WebAssembly: { validate: () => memory64 },
    ...(webkit && { GestureEvent: class {} }),
  };
}

const DEVICES = {
  mac: env(MAC_UA, { webkit: true }),
  macChrome: env(chrome('Macintosh; Intel Mac OS X 10_15_7'), { memory: 16, platform: 'macOS', connection: { effectiveType: '4g' } }),
  windowsTouch: env(chrome('Windows NT 10.0; Win64; x64'), { size: [1368, 912], memory: 8, touch: 10, platform: 'Windows', connection: { effectiveType: '4g' } }),
  linux: env(chrome('X11; Linux x86_64'), { memory: 8, platform: 'Linux', connection: { effectiveType: '4g' } }),
  // With the flag "Experimental Web Platform features" every Chrome has `connection.type`.
  macFlag: env(chrome('Macintosh; Intel Mac OS X 10_15_7'), { memory: 16, platform: 'macOS', connection: { type: 'unknown' } }),
  windowsFlag: env(chrome('Windows NT 10.0; Win64; x64'), { memory: 8, touch: 10, platform: 'Windows', connection: { type: 'wifi' } }),
  linuxFlag: env(chrome('X11; Linux x86_64'), { memory: 8, platform: 'Linux', connection: { type: 'ethernet' } }),
  chromeOs: env(chrome('X11; CrOS x86_64 14541.0.0'), { size: [1280, 800], cores: 2, memory: 4, touch: 10, connection: { type: 'wifi' } }),
  ipad8: env(MAC_UA, { ios: true, size: [1024, 1366], cores: 8 }),
  ipad6: env(MAC_UA, { ios: true, size: [810, 1080], cores: 6 }),
  iphone: env(IPHONE_UA, { ios: true, size: [393, 852], cores: 6 }),
  iphoneOld: env(IPHONE_UA, { ios: true, size: [375, 667], cores: 6, memory64: false }),
  androidTablet: env(chrome('X11; Linux x86_64'), { size: [800, 1280], memory: 8, platform: 'Android', connection: { type: 'wifi' } }),
  androidTabletFirst: env(chrome('X11; Linux x86_64'), { size: [800, 1280], memory: 8, touch: 5, connection: { type: 'wifi' } }),
  androidPhone: env(chrome('Linux; Android 10; K'), { size: [412, 915], memory: 4, platform: 'Android', connection: { type: 'cellular' } }),
  androidSmall: env(chrome('Linux; Android 10; K'), { size: [360, 640], memory: 2, platform: 'Android', connection: { type: 'cellular' } }),
  firefoxAndroid: env('Mozilla/5.0 (Android 16; Mobile; rv:163.0) Gecko/163.0 Firefox/163.0', { size: [412, 915] }),
};

// ---- the files --------------------------------------------------------------------------------

describe('files of shared/', () => {
  // `navigator.audioSession` and friends are missing in Node, so this is also the import without the optional APIs.
  test('an import has no side effect, also without the optional APIs', () => {
    const code = `
      const calls = [];
      const spy = (name) => (...args) => { calls.push([name, String(args[0])]); };
      for (const name of ['addEventListener', 'removeEventListener', 'setTimeout', 'setInterval', 'fetch', 'matchMedia', 'Audio', 'Worker', 'requestAnimationFrame']) {
        globalThis[name] = spy(name);
      }
      const touched = (name) => new Proxy({}, { get: (_, key) => { calls.push([name, String(key)]); } });
      for (const name of ['navigator', 'document', 'localStorage', 'screen']) {
        Object.defineProperty(globalThis, name, { value: touched(name), configurable: true });
      }
      const before = Object.getOwnPropertyNames(globalThis);
      for (const url of ${JSON.stringify(FILES.map((f) => new URL(`../../shared/${f}`, import.meta.url).href))}) await import(url);
      console.log(JSON.stringify({ calls, added: Object.getOwnPropertyNames(globalThis).filter((n) => !before.includes(n)), css: 'CSS' in globalThis }));`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), { calls: [], added: [], css: false });
  });

  test('everything can be called without the optional APIs', async () => {
    stub({ navigator: { userAgent: MAC_UA, hardwareConcurrency: 4 }, screen: { width: 390, height: 844 }, CSS: undefined, localStorage: undefined });
    assert.equal(getDevice().tier, 'desktop');
    const audio = await load('audio-session.js');
    audio.usePlayback();
    audio.holdMic()();
    const media = audio.claimMedia({ title: 'Song' });
    media.setState('playing');
    media.setTitle('Other');
    media.release();
    (await load('wake-lock.js')).holdAwake('import')();
    const heavy = await load('heavy-lock.js');
    assert.equal(await heavy.withHeavyLock('import', () => 1), 1);
    heavy.holdPlaying('session', 1)();
    const attempts = await load('attempts.js');
    attempts.beginAttempt('import', { step: 'decode' }).end();
    assert.equal(attempts.lastKill('import'), null);
    attempts.clearKills('import');
    note('event');
    assert.equal(readLog(), '');
    setDeviceOverride('phone');
    assert.equal(isCoarse(), false);
    onCoarseChange(() => {})();
    setDevice(readDevice(DEVICES.iphone));
    assert.equal(await heavy.withHeavyLock('import', () => 2), 2, 'a phone without Web Locks');
  });

  test('they import nothing from js/ and use no API that Chrome 103, Firefox 114 or Safari 16.4 lack', () => {
    // First version in Chrome, Firefox, Safari. A file that needs one tests for it and is named in ALLOWED.
    const NEWER = [
      /\bPromise\.withResolvers\b/, // 119, 121, 17.4
      /\bPromise\.try\b/, // 128, 134, 18.2
      /\bAbortSignal\.any\b/, // 116, 124, 17.4
      /\bAbortSignal\.timeout\b/, // 124 with the right error, 100, 16
      /\bArray\.fromAsync\b/, // 121, 115, 16.4
      /\b(Object|Map)\.groupBy\b/, // 117, 119, 17.4
      /\.(toSorted|toReversed|toSpliced|with)\(/, // 110, 115, 16
      /\.(union|intersection|difference|symmetricDifference|isSubsetOf|isSupersetOf|isDisjointFrom)\(/, // 122, 127, 17
      /\.(isWellFormed|toWellFormed)\(/, // 111, 119, 16.4
      /\bURL\.(parse|canParse)\b/, // 126 and 120, 126 and 115, 18 and 17
      /\bIterator\.(from|prototype)\b/, // 122, 131, 18.4
      /\bRegExp\.escape\b/, // 136, 134, 18.2
      /\b(await\s+)?using\s+\w+\s*=/, // 134, 141, none
      /\bwith\s*\{\s*type\s*:/, // import attributes: 123, 138, 17.2
      /\/[dgimsy]*v[dgimsy]*[;,)\s.]/, // regular expression flag v: 112, 116, 17
      /\bscheduler\./, // none in Safari 16.4
    ];
    /** @type {Record<string, RegExp[]>} */
    const ALLOWED = {};
    for (const file of FILES) {
      const code = blankComments(readFileSync(path.join(SHARED, file), 'utf8'));
      for (const spec of code.matchAll(/\b(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)) assert.match(spec[1], /^\.\/[\w-]+\.js$/, `${file} imports ${spec[1]}`);
      for (const re of NEWER) {
        if (!(ALLOWED[file] ?? []).includes(re)) assert.doesNotMatch(code, re, file);
      }
    }
  });
});

// ---- device.js --------------------------------------------------------------------------------

describe('device.js', () => {
  test('the tier of each device', () => {
    const tiers = Object.fromEntries(Object.entries(DEVICES).map(([name, e]) => [name, readDevice(e).tier]));
    assert.deepEqual(tiers, {
      mac: 'desktop', macChrome: 'desktop', windowsTouch: 'desktop', linux: 'desktop',
      macFlag: 'desktop', windowsFlag: 'desktop', linuxFlag: 'desktop', chromeOs: 'desktop',
      ipad8: 'mid', ipad6: 'low', iphone: 'low', iphoneOld: 'low',
      androidTablet: 'mid', androidTabletFirst: 'mid', androidPhone: 'low', androidSmall: 'mini', firefoxAndroid: 'low',
    });
  });

  test('the facts beside the tier', () => {
    const facts = (/** @type {any} */ e) => { const { ios, android, handheld, webkit, phone, beforeSafari273 } = readDevice(e); return { ios, android, handheld, webkit, phone, beforeSafari273 }; };
    assert.deepEqual(facts(DEVICES.mac), { ios: false, android: false, handheld: false, webkit: true, phone: false, beforeSafari273: false });
    assert.deepEqual(facts({ ...DEVICES.mac, WebAssembly: { validate: () => false } }).beforeSafari273, false, 'only on iOS');
    assert.deepEqual(facts(DEVICES.iphoneOld), { ios: true, android: false, handheld: true, webkit: true, phone: true, beforeSafari273: true });
    assert.deepEqual(facts(DEVICES.ipad8), { ios: true, android: false, handheld: true, webkit: true, phone: false, beforeSafari273: false });
    assert.deepEqual(facts(DEVICES.androidTablet), { ios: false, android: true, handheld: true, webkit: false, phone: false, beforeSafari273: false });
  });

  test('the limits, chosen for the platform', () => {
    const pick = (/** @type {any} */ e) => { const { threads, whilePlaying, hiddenPauseMs, light } = readDevice(e).limits; return [light, threads, whilePlaying, hiddenPauseMs]; };
    assert.deepEqual(pick(DEVICES.mac), [false, null, 'setting', null]);
    assert.deepEqual(pick(DEVICES.ipad8), [true, 4, 'pause', 0]);
    assert.deepEqual(pick(DEVICES.iphone), [true, 2, 'end', 0]);
    assert.deepEqual(pick(DEVICES.iphoneOld), [true, 2, 'release', 0]);
    assert.deepEqual(pick(DEVICES.androidTablet), [true, 4, 'pause', 45000]);
    assert.deepEqual(pick(DEVICES.androidSmall), [true, 2, 'end', 45000]);
    assert.equal(readDevice({ ...DEVICES.androidTablet, navigator: { ...DEVICES.androidTablet.navigator, hardwareConcurrency: 2 } }).limits.threads, 2);
    assert.deepEqual(Object.keys(LIMITS), ['desktop', 'mid', 'low', 'mini']);
    const keys = Object.keys(LIMITS.desktop);
    for (const row of Object.values(LIMITS)) {
      assert.deepEqual(Object.keys(row), keys);
      assert.ok(Object.isFrozen(row) && Object.isFrozen(row.linkseg));
    }
    assert.ok(Object.isFrozen(LIMITS) && Object.isFrozen(readDevice(DEVICES.mac).limits));
  });

  test('64-bit memory is asked of the real WebAssembly', () => {
    assert.equal(readDevice({ ...DEVICES.iphone, WebAssembly }).beforeSafari273, false, 'this Node knows it');
  });

  test('the user’s choice gives the tier after a reload; the platform stays', () => {
    const localStorage = fakeStorage();
    stub({ ...DEVICES.mac, localStorage });
    assert.equal(getDevice().tier, 'desktop');
    for (const [choice, tier] of [['phone', 'low'], ['tablet', 'mid'], ['desktop', 'desktop']]) {
      setDeviceOverride(/** @type {any} */ (choice));
      setDevice(null);
      assert.equal(getDevice().tier, tier);
      assert.equal(getDevice().limits.light, tier !== 'desktop');
      assert.deepEqual([getDevice().handheld, getDevice().limits.hiddenPauseMs], [false, null]);
    }
    setDeviceOverride('phone');
    assert.equal(getDevice().tier, 'desktop', 'not before the reload');
    setDeviceOverride('auto');
    assert.equal(localStorage.data.has(DEVICE_KEY), false);
    localStorage.setItem(DEVICE_KEY, 'constructor');
    setDevice(null);
    assert.equal(getDevice().tier, 'desktop', 'an unknown stored value counts as automatic');
    assert.throws(() => setDeviceOverride(/** @type {any} */ ('watch')), TypeError);
  });

  test('isCoarse and onCoarseChange follow the main pointer', () => {
    const query = Object.assign(new EventTarget(), { matches: true });
    stub({ matchMedia: (/** @type {string} */ q) => { assert.equal(q, '(pointer: coarse)'); return query; } });
    /** @type {boolean[]} */ const seen = [];
    const off = onCoarseChange((coarse) => seen.push(coarse));
    assert.equal(isCoarse(), true);
    query.matches = false;
    query.dispatchEvent(Object.assign(new Event('change'), { matches: false }));
    off();
    query.dispatchEvent(Object.assign(new Event('change'), { matches: true }));
    assert.deepEqual([isCoarse(), seen], [false, [false]]);
  });
});

// ---- accept.js --------------------------------------------------------------------------------

describe('accept.js', () => {
  test('extensions alone on iOS, audio/* in front elsewhere', () => {
    const list = '.mp3,.m4a,.aac,.wav,.flac,.ogg,.oga,.opus,.aif,.aiff,.qta';
    setDevice(readDevice(DEVICES.iphone));
    assert.equal(audioAccept(), list);
    assert.equal(audioAccept({ extra: ['.zip'] }), `${list},.zip`);
    for (const e of [DEVICES.mac, DEVICES.androidPhone]) {
      setDevice(readDevice(e));
      assert.equal(audioAccept(), `audio/*,${list}`);
    }
  });

  test('splitAccepted keeps what the picker keeps', () => {
    const file = (/** @type {string} */ name, type = '') => new File([], name, { type });
    const files = [file('Song.MP3'), file('clip.mov', 'video/quicktime'), file('voice', 'audio/mp4'), file('notes.txt', 'text/plain'), file('stems.zip', 'application/zip')];
    const names = (/** @type {{ ok: File[], dropped: File[] }} */ { ok, dropped }) => [ok.map((f) => f.name), dropped.map((f) => f.name)];
    assert.deepEqual(names(splitAccepted(files, 'audio/*,.mp3')), [['Song.MP3', 'voice'], ['clip.mov', 'notes.txt', 'stems.zip']]);
    assert.deepEqual(names(splitAccepted(files, '.mp3, .zip')), [['Song.MP3', 'stems.zip'], ['clip.mov', 'voice', 'notes.txt']]);
    assert.deepEqual(names(splitAccepted(files, 'application/zip')), [['stems.zip'], ['Song.MP3', 'clip.mov', 'voice', 'notes.txt']]);
    assert.equal(splitAccepted(files, '').dropped.length, 0);
  });
});

// ---- audio-session.js -------------------------------------------------------------------------

/** An audio context that stops and starts as told. `resume()` never settles while `stuck`. */
class FakeContext extends EventTarget {
  state = 'suspended';
  stuck = false;
  become(/** @type {string} */ state) {
    this.state = state;
    this.dispatchEvent(new Event('statechange'));
  }
  resume() {
    if (this.stuck) return new Promise(() => {});
    return Promise.resolve().then(() => this.become('running'));
  }
  suspend() {
    if (this.stuck) return new Promise(() => {});
    if (this.state === 'closed') return Promise.reject(new DOMException('closed', 'InvalidStateError'));
    return Promise.resolve().then(() => { if (this.state === 'running') this.become('suspended'); });
  }
}

/** Chrome changes the state in suspend() and sends the event in a later task. A resume() that waits is given up then. */
class ChromeContext extends FakeContext {
  waking = false;
  resume() {
    this.waking = true;
    return settle(2).then(() => { if (this.waking) this.become('running'); });
  }
  suspend() {
    this.waking = false;
    if (this.state === 'running') {
      this.state = 'suspended';
      setTimeout(() => this.dispatchEvent(new Event('statechange')));
    }
    return Promise.resolve();
  }
}

/** WebKit and Firefox change the state when the audio thread has answered, one request after the other. */
class WebKitContext extends FakeContext {
  queue = Promise.resolve();
  later(/** @type {string} */ state) {
    this.queue = this.queue.then(() => settle(2)).then(() => { if (this.state !== state) this.become(state); });
    return this.queue;
  }
  suspend() { return this.later('suspended'); }
  resume() { return this.later('running'); }
}

async function audioRig(state = 'running', Context = FakeContext) {
  const win = fakeWindow();
  const audio = await load('audio-session.js');
  const ctx = new Context();
  ctx.state = state;
  /** @type {string[]} */ const seen = [];
  const off = audio.watchContext(ctx, {
    onExternalStop: (/** @type {string} */ s) => seen.push(`stop ${s}`), onRemotePlay: () => seen.push('play'), onRecovered: () => seen.push('recovered'),
  });
  return { audio, ctx, seen, off, win };
}

describe('audio-session.js: the kind of session', () => {
  test('playback, and play-and-record exactly while somebody holds the microphone', async () => {
    const audioSession = { type: 'auto' };
    stub({ navigator: { audioSession } });
    const { usePlayback, holdMic } = await load('audio-session.js');
    usePlayback();
    assert.equal(audioSession.type, 'playback');
    const a = holdMic();
    const b = holdMic();
    usePlayback();
    assert.equal(audioSession.type, 'play-and-record', 'a start of the sound keeps the microphone');
    a();
    a();
    assert.equal(audioSession.type, 'play-and-record', 'the second release of one hold does not end the other');
    b();
    assert.equal(audioSession.type, 'playback');
    b();
    assert.equal(audioSession.type, 'playback');
    holdMic();
    b();
    assert.equal(audioSession.type, 'play-and-record');
  });
});

describe('audio-session.js: the state of a context', () => {
  test('ensureRunning wakes at once and answers with the state', async () => {
    const { audio, ctx, seen } = await audioRig('suspended');
    let asked = 0;
    const resume = ctx.resume.bind(ctx);
    ctx.resume = () => { asked += 1; return resume(); };
    const answer = audio.ensureRunning(ctx);
    assert.equal(asked, 1, 'resume() is called inside the tap');
    assert.equal(await answer, 'running');
    assert.equal(await audio.ensureRunning(ctx), 'running');
    assert.equal(asked, 1);
    assert.deepEqual(seen, []);
    ctx.state = 'closed';
    assert.equal(await audio.ensureRunning(ctx), 'closed');
  });

  test('a resume() that never settles or fails does not hold the app', async () => {
    const { audio, ctx, seen } = await audioRig();
    ctx.become('interrupted');
    ctx.stuck = true;
    const t0 = performance.now();
    assert.equal(await audio.ensureRunning(ctx, { timeoutMs: 40 }), 'interrupted');
    assert.ok(performance.now() - t0 < 1000);
    ctx.become('running');
    assert.deepEqual(seen, ['stop interrupted', 'recovered'], 'the call is over');
    ctx.become('suspended');
    ctx.resume = () => Promise.reject(new DOMException('no', 'InvalidStateError'));
    assert.equal(await audio.ensureRunning(ctx), 'suspended');
  });

  test('the app’s own suspend is no external stop, the system’s is one', async () => {
    const { audio, ctx, seen, off } = await audioRig();
    await audio.suspendOwn(ctx);
    assert.equal(ctx.state, 'suspended');
    assert.deepEqual(seen, []);
    await audio.ensureRunning(ctx);
    ctx.become('suspended');
    ctx.become('running');
    ctx.become('interrupted');
    ctx.become('suspended');
    ctx.become('running');
    ctx.become('closed');
    assert.deepEqual(seen, ['stop suspended', 'play', 'stop interrupted', 'play', 'stop closed']);
    off();
    ctx.become('running');
    ctx.become('interrupted');
    assert.equal(seen.length, 5, 'nothing after off()');
  });

  test('suspendOwn returns while the context is interrupted or closed, and leaves no mark behind', async () => {
    const { audio, ctx, seen } = await audioRig();
    ctx.become('interrupted');
    ctx.stuck = true;
    await audio.suspendOwn(ctx);
    ctx.stuck = false;
    ctx.become('running');
    await audio.ensureRunning(ctx);
    ctx.become('suspended');
    assert.deepEqual(seen, ['stop interrupted', 'recovered', 'stop suspended']);
    ctx.state = 'closed';
    await audio.suspendOwn(ctx);
  });

  test('suspendOwn waits a second at most for a context that does not stop', async (t) => {
    const { audio, ctx } = await audioRig();
    ctx.stuck = true;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const done = audio.suspendOwn(ctx);
    t.mock.timers.tick(1000);
    await done;
  });

  for (const [engine, Context] of /** @type {const} */ ([['Chrome', ChromeContext], ['WebKit', WebKitContext]])) {
    test(`requests that overtake each other in ${engine}: the last one counts and none is an external stop`, async () => {
      for (const [name, ask, end] of /** @type {[string, (audio: any, ctx: any) => Promise<any>, string][]} */ ([
        ['two owners suspend', (audio, ctx) => { audio.suspendOwn(ctx); return audio.suspendOwn(ctx); }, 'suspended'],
        ['Play just after a suspend', (audio, ctx) => { audio.suspendOwn(ctx); return audio.ensureRunning(ctx); }, 'running'],
        ['Play just after two suspends', (audio, ctx) => { audio.suspendOwn(ctx); audio.suspendOwn(ctx); return audio.ensureRunning(ctx); }, 'running'],
        ['a suspend just after Play', async (audio, ctx) => { await audio.suspendOwn(ctx); await settle(10); audio.ensureRunning(ctx); return audio.suspendOwn(ctx); }, 'suspended'],
      ])) {
        const { audio, ctx, seen } = await audioRig('running', Context);
        const answer = await ask(audio, ctx);
        if (end === 'running') assert.equal(answer, end, name);
        await settle(20);
        await (/** @type {any} */ (ctx)).queue;
        assert.deepEqual([ctx.state, seen], [end, []], name);
        await audio.ensureRunning(ctx);
        await settle(10);
        ctx.become('suspended');
        assert.deepEqual(seen, ['stop suspended'], `${name}, then the system`);
      }
    });
  }

  test('remote Play: suspended to running without a request; an interruption that ends is a recovery', async () => {
    const { ctx, seen } = await audioRig();
    ctx.become('suspended');
    ctx.become('running');
    ctx.become('interrupted');
    ctx.become('running');
    assert.deepEqual(seen, ['stop suspended', 'play', 'stop interrupted', 'recovered']);
  });

  test('a new context that starts by itself is no remote Play', async () => {
    const { ctx, seen } = await audioRig('suspended');
    ctx.become('running');
    assert.deepEqual(seen, []);
  });

  test('an external stop, then a tap on the page: the context runs and it is no remote Play', async () => {
    for (const type of ['pointerdown', 'pointerup', 'keydown']) {
      const { ctx, seen, win } = await audioRig();
      ctx.become('suspended');
      win.dispatchEvent(new Event(type));
      ctx.become('running');
      assert.deepEqual(seen, ['stop suspended', 'recovered'], type);
    }
    const { audio, ctx, seen } = await audioRig();
    ctx.become('suspended');
    assert.equal(await audio.ensureRunning(ctx), 'running');
    assert.deepEqual(seen, ['stop suspended', 'recovered'], 'the app asked');
  });

  test('a tap long ago does not count', async (t) => {
    const { ctx, seen, win } = await audioRig();
    ctx.become('suspended');
    win.dispatchEvent(new Event('pointerup'));
    const now = performance.now();
    t.mock.method(performance, 'now', () => now + 1500);
    ctx.become('running');
    assert.deepEqual(seen, ['stop suspended', 'play']);
  });
});

describe('audio-session.js: media controls', () => {
  /** @param {any} device */
  async function mediaRig(device) {
    /** @type {Record<string, any>} */ const handlers = {};
    const mediaSession = {
      metadata: /** @type {any} */ (null), playbackState: 'none',
      setActionHandler(/** @type {string} */ name, /** @type {any} */ fn) {
        if (name === 'nexttrack') throw new TypeError('unknown action');
        handlers[name] = fn;
      },
    };
    /** @type {any[]} */ const elements = [];
    class FakeAudio extends EventTarget {
      paused = true;
      loop = false;
      constructor(/** @type {string} */ url) { super(); this.url = url; elements.push(this); }
      async play() { this.set(false); }
      pause() { this.set(true); }
      /** Events come later, as in a browser. */
      set(/** @type {boolean} */ paused) {
        if (this.paused === paused) return;
        this.paused = paused;
        queueMicrotask(() => this.dispatchEvent(new Event(paused ? 'pause' : 'play')));
      }
    }
    /** @type {Blob[]} */ const blobs = [];
    stub({
      navigator: { mediaSession }, Audio: FakeAudio, MediaMetadata: class { constructor(/** @type {any} */ o) { Object.assign(this, o); } },
      URL: class extends URL { static createObjectURL(/** @type {Blob} */ b) { blobs.push(b); return `blob:${blobs.length}`; } },
    });
    setDevice(readDevice(device));
    const { claimMedia, releaseMedia } = await load('audio-session.js');
    /** @type {string[]} */ const seen = [];
    const claim = (/** @type {string} */ title) => claimMedia({
      title, onPlay: () => seen.push(`${title}: play`), onPause: () => seen.push(`${title}: pause`),
      onNext: () => seen.push(`${title}: next`), onPrevious: () => seen.push(`${title}: previous`),
    });
    return { mediaSession, handlers, elements, blobs, claim, claimMedia, releaseMedia, seen };
  }

  test('Android: title, buttons and a silent looping element while it plays', async () => {
    const { mediaSession, handlers, elements, blobs, claim, seen } = await mediaRig(DEVICES.androidPhone);
    const song = claim('Song');
    song.setState('paused');
    assert.equal(elements.length, 0, 'nothing before the first Play');
    song.setState('playing');
    await settle();
    assert.deepEqual([mediaSession.metadata.title, mediaSession.playbackState], ['Song', 'playing']);
    assert.deepEqual([elements.length, elements[0].loop, elements[0].paused], [1, true, false]);
    const wav = new Uint8Array(await blobs[0].arrayBuffer());
    assert.equal(wav.length, 80044);
    assert.equal(new TextDecoder().decode(wav.subarray(0, 4)) + new TextDecoder().decode(wav.subarray(8, 16)), 'RIFFWAVEfmt ');
    assert.ok(wav.subarray(44).every((v) => v === 128));
    handlers.pause();
    handlers.play();
    handlers.previoustrack();
    song.setTitle('Song 2');
    assert.equal(mediaSession.metadata.title, 'Song 2');
    song.setState('paused');
    song.setState('playing');
    song.setState('paused');
    await settle();
    assert.deepEqual(seen, ['Song: pause', 'Song: play', 'Song: previous'], 'the app’s own changes are no events');
    song.release();
    song.release();
    assert.deepEqual([mediaSession.metadata, mediaSession.playbackState, handlers.play, elements[0].paused], [null, 'none', null, true]);
  });

  test('the system pauses the element: an external stop; when it starts it again no sound follows', async () => {
    const { elements, claim, seen } = await mediaRig(DEVICES.androidPhone);
    const song = claim('Song');
    song.setState('playing');
    await settle();
    elements[0].pause();
    await settle();
    assert.deepEqual(seen, ['Song: pause']);
    song.setState('paused');
    elements[0].play();
    await settle();
    assert.deepEqual([seen, elements[0].paused], [['Song: pause'], true]);
    song.setState('playing');
    song.setState('paused');
    await settle();
    elements[0].play();
    await settle();
    assert.deepEqual(seen, ['Song: pause', 'Song: play'], 'a start after the app’s own pause is a remote Play');
  });

  test('a tool can tell that stop from the user’s Pause', async () => {
    const { handlers, elements, claimMedia, seen } = await mediaRig(DEVICES.androidPhone);
    claimMedia({ title: 'Song', onPause: () => seen.push('pause'), onStop: () => seen.push('stop') }).setState('playing');
    await settle();
    handlers.pause();
    elements[0].pause();
    await settle();
    assert.deepEqual(seen, ['pause', 'stop']);
  });

  test('an audible element of the page gets the controls', async () => {
    const { mediaSession, handlers, elements, claim, releaseMedia } = await mediaRig(DEVICES.androidPhone);
    releaseMedia();
    assert.equal(mediaSession.playbackState, 'none');
    const song = claim('Song');
    song.setState('playing');
    song.setState('paused');
    releaseMedia();
    assert.deepEqual([mediaSession.metadata, mediaSession.playbackState, handlers.play, handlers.pause, elements[0].paused], [null, 'none', null, null, true]);
    song.setState('playing');
    assert.equal(mediaSession.metadata.title, 'Song');
  });

  test('the controls belong to the claim that played last', async () => {
    const { mediaSession, handlers, elements, claim, seen } = await mediaRig(DEVICES.androidPhone);
    const song = claim('Song');
    const mix = claim('Mix');
    song.setState('playing');
    song.setState('paused');
    mix.setState('playing');
    song.setState('paused');
    song.setTitle('Song 2');
    song.release();
    assert.deepEqual([mediaSession.metadata.title, mediaSession.playbackState, elements.length], ['Mix', 'playing', 1]);
    handlers.pause();
    assert.deepEqual(seen, ['Mix: pause']);
  });

  test('nothing on desktop, and nothing on iOS while its anchor is off', async () => {
    for (const device of [DEVICES.macChrome, DEVICES.iphone]) {
      const { mediaSession, handlers, elements, claim } = await mediaRig(device);
      const song = claim('Song');
      song.setState('playing');
      song.setTitle('Other');
      song.release();
      assert.deepEqual([mediaSession.metadata, mediaSession.playbackState, handlers, elements], [null, 'none', {}, []]);
    }
  });
});

// ---- heavy-lock.js ----------------------------------------------------------------------------

/** The Web Locks of one device, for several pages. */
function fakeLocks() {
  let held = false;
  /** @type {(() => void)[]} */ const queue = [];
  const stats = { requests: 0 };
  const run = async (/** @type {any} */ callback) => {
    held = true;
    try {
      return await callback({ name: 'lock' });
    } finally {
      held = false;
      queue.shift()?.();
    }
  };
  return {
    stats,
    query: async () => ({ held: held ? [{ name: 'equalization-heavy-work' }] : [] }),
    async request(/** @type {string} */ name, /** @type {any} */ { ifAvailable = false, signal }, /** @type {any} */ callback) {
      stats.requests += 1;
      assert.equal(name, 'equalization-heavy-work');
      if (!held) return run(callback);
      if (ifAvailable) return callback(null);
      await new Promise((resolve, reject) => {
        const go = () => resolve(undefined);
        queue.push(go);
        signal?.addEventListener('abort', () => { queue.splice(queue.indexOf(go), 1); reject(signal.reason); });
      });
      return run(callback);
    },
  };
}

describe('heavy-lock.js', () => {
  /** A job that runs until told. */
  const job = () => {
    /** @type {(v?: any) => void} */ let end = () => {};
    const done = new Promise((r) => { end = r; });
    const o = { runs: 0, end, fn: () => { o.runs += 1; return done; } };
    return o;
  };

  test('one job at a time; the holder is asked and the waiting one is told', async () => {
    stub({ navigator: { locks: fakeLocks() } });
    setDevice(readDevice(DEVICES.iphone));
    const { withHeavyLock } = await load('heavy-lock.js');
    /** @type {string[]} */ const log = [];
    const [a, b, c] = [job(), job(), job()];
    const first = withHeavyLock('import', a.fn, { onWait: (/** @type {string} */ n) => log.push(`import waits for ${n}`), onAsked: (/** @type {string} */ n) => log.push(`import asked by ${n}`) });
    await settle();
    const second = withHeavyLock('mixer-load', b.fn, { onWait: (/** @type {string} */ n) => log.push(`load waits for ${n}`), onAsked: (/** @type {string} */ n) => log.push(`load asked by ${n}`) });
    await settle();
    assert.deepEqual([a.runs, b.runs], [1, 0]);
    assert.deepEqual(log.splice(0), ['load waits for import', 'import asked by mixer-load']);
    const third = withHeavyLock('import', c.fn);
    await settle();
    assert.deepEqual(log.splice(0), ['import asked by import']);
    a.end('saved');
    assert.equal(await first, 'saved');
    await settle();
    assert.deepEqual([b.runs, c.runs], [1, 0]);
    assert.deepEqual(log.splice(0), ['load asked by import'], 'the new holder hears of the one that still waits');
    b.end(2);
    assert.equal(await second, 2);
    c.end(3);
    assert.equal(await third, 3);
  });

  test('a failed job lets the lock go, and the waiting can be ended', async () => {
    stub({ navigator: { locks: fakeLocks() } });
    setDevice(readDevice(DEVICES.androidPhone));
    const { withHeavyLock } = await load('heavy-lock.js');
    await assert.rejects(withHeavyLock('import', () => { throw new Error('decode'); }), /decode/);
    const a = job();
    const first = withHeavyLock('import', a.fn);
    await settle();
    const stop = new AbortController();
    const b = job();
    const second = withHeavyLock('mixer-split', b.fn, { signal: stop.signal });
    await settle();
    stop.abort();
    await assert.rejects(second, { name: 'AbortError' });
    a.end();
    await first;
    /** @type {string[]} */ const asked = [];
    assert.equal(await withHeavyLock('import', () => 4, { onAsked: (/** @type {string} */ n) => asked.push(n) }), 4);
    assert.deepEqual([b.runs, asked], [0, []], 'the one that gave up is not waiting any more');
  });

  test('another tab only waits', async () => {
    stub({ navigator: { locks: fakeLocks() } });
    setDevice(readDevice(DEVICES.iphone));
    const [one, two] = [await load('heavy-lock.js'), await load('heavy-lock.js')];
    const a = job();
    /** @type {string[]} */ const log = [];
    const first = one.withHeavyLock('import', a.fn, { onAsked: () => log.push('asked') });
    await settle();
    const second = two.withHeavyLock('import', () => 2, { onWait: (/** @type {any} */ n) => log.push(`waits for ${n}`) });
    await settle();
    assert.deepEqual(log, ['waits for null']);
    a.end(1);
    assert.deepEqual([await first, await second], [1, 2]);
  });

  test('who works elsewhere: the Mixer or another tab, not an import of this page', async () => {
    stub({ navigator: { locks: fakeLocks() } });
    setDevice(readDevice(DEVICES.iphone));
    const [one, two] = [await load('heavy-lock.js'), await load('heavy-lock.js')];
    assert.equal(await one.heldElsewhere(), false);
    for (const [name, here] of [['import', false], ['mixer-split', true]]) {
      const a = job();
      const work = one.withHeavyLock(name, a.fn);
      await settle();
      assert.deepEqual([await one.heldElsewhere(), await two.heldElsewhere()], [here, true], String(name));
      a.end();
      await work;
    }
    stub({ navigator: {} });
    assert.equal(await one.heldElsewhere(), false, 'without Web Locks');
  });

  test('a split closes the open song, not a small one', async () => {
    setDevice(readDevice(DEVICES.iphone));
    const { closeLargeSong, holdPlaying, SMALL_SONG } = await load('heavy-lock.js');
    /** @type {string[]} */ const closed = [];
    holdPlaying('mixer', 2 * SMALL_SONG);
    const small = holdPlaying('session', SMALL_SONG, async () => closed.push('small'));
    await closeLargeSong();
    small();
    holdPlaying('session', SMALL_SONG + 1, async () => { closed.push('large'); throw new Error('x'); });
    await closeLargeSong();
    assert.deepEqual(closed, ['large']);
  });

  test('before Safari 27.3 a page knows whose model has had its memory; elsewhere nobody asks', async () => {
    const { heapOwner, setHeapOwner } = await load('heavy-lock.js');
    for (const [name, on] of [['iphone', true], ['windowsTouch', false]]) {
      setDevice({ ...readDevice(DEVICES[name]), beforeSafari273: on });
      setHeapOwner('import');
      assert.equal(heapOwner(), on ? 'import' : null, name);
      setHeapOwner(null);
      assert.equal(heapOwner(), null);
    }
  });

  test('two tools that play', async () => {
    setDevice(readDevice(DEVICES.iphone));
    const { holdPlaying, onPlaying } = await load('heavy-lock.js');
    /** @type {any[]} */ const seen = [];
    const off = onPlaying((/** @type {any} */ list) => seen.push(list));
    const session = holdPlaying('session', 100);
    const mixer = holdPlaying('mixer', 200);
    session();
    session();
    mixer();
    off();
    holdPlaying('mixer', 300);
    assert.deepEqual(seen, [
      [], [{ who: 'session', bytes: 100 }], [{ who: 'session', bytes: 100 }, { who: 'mixer', bytes: 200 }], [{ who: 'mixer', bytes: 200 }], [],
    ]);
  });

  test('on desktop nothing waits and nothing is recorded', async () => {
    const locks = fakeLocks();
    stub({ navigator: { locks } });
    setDevice(readDevice(DEVICES.windowsTouch));
    const { withHeavyLock, holdPlaying, onPlaying } = await load('heavy-lock.js');
    /** @type {any[]} */ const seen = [];
    onPlaying((/** @type {any} */ list) => seen.push(list));
    holdPlaying('session', 100)();
    const a = job();
    const first = withHeavyLock('import', a.fn);
    assert.equal(await withHeavyLock('mixer-load', () => 2), 2);
    a.end(1);
    assert.equal(await first, 1);
    assert.deepEqual([seen, locks.stats.requests], [[[]], 0]);
  });
});

// ---- attempts.js ------------------------------------------------------------------------------

describe('attempts.js', () => {
  const localStorage = fakeStorage();
  /** A new page on the same device. The old one gets no event any more. */
  async function openPage(visibilityState = 'visible') {
    await settle(2); // no two attempts begin in the same millisecond
    const doc = Object.assign(new EventTarget(), { visibilityState });
    const win = fakeWindow();
    stub({ localStorage, document: doc });
    const attempts = await load('attempts.js');
    return {
      ...attempts,
      leave() {
        win.dispatchEvent(new Event('pagehide'));
        this.show('hidden');
      },
      show(/** @type {string} */ state) {
        doc.visibilityState = state;
        doc.dispatchEvent(new Event('visibilitychange'));
      },
    };
  }
  /** Another window of the same device, while the page in front stays alive. */
  const openWindow = () => load('attempts.js');
  const kill = (/** @type {any} */ page, kind = 'import') => { const k = page.lastKill(kind); return k && [k.step, k.rung, k.count]; };

  test('nothing is left after end() and after pagehide', async () => {
    localStorage.data.clear();
    let page = await openPage();
    const a = page.beginAttempt('import', { step: 'decode' });
    a.step('analysis');
    a.end();
    page = await openPage();
    assert.equal(page.lastKill('import'), null);
    page.beginAttempt('import', { step: 'decode' });
    page.leave();
    page = await openPage();
    assert.equal(page.lastKill('import'), null);
  });

  test('a death while hidden does not count, one while visible does, with its step and its count', async () => {
    localStorage.data.clear();
    let page = await openPage();
    page.beginAttempt('import', { step: 'decode' }).step('separation', 'cpu6');
    page.show('hidden');
    page = await openPage();
    assert.equal(kill(page), null, 'hidden');
    page.beginAttempt('import', { step: 'separation', rung: 'cpu6' });
    page.show('hidden');
    page.show('visible');
    const before = Date.now();
    page = await openPage();
    assert.deepEqual(kill(page), ['separation', 'cpu6', 1]);
    assert.ok(page.lastKill('import').at <= before);
    assert.equal(kill(page, 'split'), null, 'the kinds are separate');
    page.beginAttempt('import', { step: 'separation', rung: 'cpu4' });
    page = await openPage();
    assert.deepEqual(kill(page), ['separation', 'cpu4', 2]);
    assert.deepEqual(kill(await openPage()), ['separation', 'cpu4', 2], 'counted once');
    page.beginAttempt('import', { step: 'analysis' });
    page = await openPage();
    assert.deepEqual(kill(page), ['analysis', null, 1], 'another step starts a new row');
    page.clearKills('import');
    assert.equal(kill(page), null);
    assert.equal(kill(await openPage()), null);
  });

  test('a damaged record counts as none', async () => {
    for (const damaged of ['x', 'null', '1', '[]', '{"running":null,"kills":null}', '{"running":{"import":null},"kills":{"import":"x"}}']) {
      localStorage.data.set('equalization.attempts', damaged);
      const page = await openPage();
      assert.equal(page.lastKill('import'), null, damaged);
      page.beginAttempt('import', { step: 'decode' });
      assert.deepEqual(kill(await openPage()), ['decode', null, 1], damaged);
      page.clearKills('import');
    }
  });

  test('a page that starts its job while hidden, and one that comes back from the page cache', async () => {
    localStorage.data.clear();
    let page = await openPage('hidden');
    page.beginAttempt('split', { step: 'decode' });
    page = await openPage();
    assert.equal(kill(page, 'split'), null);
    page.beginAttempt('split', { step: 'decode' });
    page.leave();
    page.show('visible');
    page = await openPage();
    assert.deepEqual(kill(page, 'split'), ['decode', null, 1]);
  });

  test('the row ends when the step goes well in the way that died, not in a lighter one', async () => {
    localStorage.data.clear();
    let page = await openPage();
    page.beginAttempt('import', { step: 'separation', rung: 'cpu6' });
    page = await openPage();
    const light = page.beginAttempt('import', { step: 'separation', rung: 'cpu4' });
    light.step('analysis');
    light.end();
    assert.deepEqual(kill(page), ['separation', 'cpu6', 1]);
    const same = page.beginAttempt('import', { step: 'separation', rung: 'cpu6' });
    same.end();
    assert.deepEqual(kill(page), ['separation', 'cpu6', 1], 'a job that ends early proves nothing');
    page.beginAttempt('import', { step: 'separation', rung: 'cpu6' }).step('analysis');
    assert.equal(kill(page), null);
  });

  test('done() ends the row as well as the next step does, and leaves nothing behind', async () => {
    localStorage.data.clear();
    let page = await openPage();
    page.beginAttempt('import', { step: 'separation', rung: 'cpu6' });
    page = await openPage();
    page.beginAttempt('import', { step: 'separation', rung: 'cpu4' }).done();
    assert.deepEqual(kill(page), ['separation', 'cpu6', 1], 'a lighter way');
    page.beginAttempt('import', { step: 'separation', rung: 'cpu6' }).done();
    assert.equal(kill(page), null);
    assert.equal(kill(await openPage()), null);
  });

  test('a page that ends its job leaves the job of another window alone', async () => {
    localStorage.data.clear();
    const page = await openPage();
    const mine = page.beginAttempt('import', { step: 'decode' });
    await settle(2);
    const other = await openWindow();
    other.beginAttempt('import', { step: 'analysis' });
    mine.end();
    assert.deepEqual(kill(await openPage()), ['analysis', null, 1]);
  });

  test('a page that is alive beside a second window takes back the death that the other one saw', async () => {
    localStorage.data.clear();
    let page = await openPage();
    page.beginAttempt('split', { step: 'separation', rung: 'cpu6' });
    page = await openPage();
    const job = page.beginAttempt('split', { step: 'separation', rung: 'cpu4' });
    assert.deepEqual(kill(await openWindow(), 'split'), ['separation', 'cpu4', 2]);
    job.step('analysis');
    assert.deepEqual(kill(page, 'split'), ['separation', 'cpu6', 1], 'the real one is back');
    assert.deepEqual(kill(await openWindow(), 'split'), ['analysis', null, 1]);
    job.end();
    assert.deepEqual(kill(page, 'split'), ['separation', 'cpu6', 1]);

    page.clearKills('split');
    page.beginAttempt('split', { step: 'decode' }).step('separation', 'cpu6');
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(kill(await openWindow(), 'split'), ['separation', 'cpu6', 1], 'one attempt counts once');
      page.show('hidden');
      assert.equal(kill(page, 'split'), null, 'alive');
      page.show('visible');
    }
    (await openWindow()).lastKill('split');
    page.leave();
    page = await openPage();
    assert.equal(kill(page, 'split'), null, 'a normal end');
    page.beginAttempt('split', { step: 'decode' });
    assert.deepEqual(kill(await openWindow(), 'split'), ['decode', null, 1]);
    await settle(2);
    page.beginAttempt('split', { step: 'separation', rung: 'cpu6' }).end();
    assert.equal(kill(page, 'split'), null, 'a new job before the old one has ended');
  });

  test('an old handle does not end a newer job', async () => {
    localStorage.data.clear();
    let page = await openPage();
    const old = page.beginAttempt('import', { step: 'decode' });
    page.beginAttempt('import', { step: 'analysis' });
    old.step('separation');
    old.end();
    page = await openPage();
    assert.deepEqual(kill(page), ['analysis', null, 1]);
  });

  test('a broken record and blocked storage are ignored', async () => {
    localStorage.data.set('equalization.attempts', '{');
    assert.equal(kill(await openPage()), null);
    const page = await openPage();
    stub({ localStorage: { getItem() { throw new DOMException('no', 'SecurityError'); }, setItem() { throw new DOMException('no', 'SecurityError'); } } });
    page.beginAttempt('import', { step: 'decode' }).end();
    assert.equal(page.lastKill('import'), null);
  });
});

// ---- flight-log.js ----------------------------------------------------------------------------

describe('flight-log.js', () => {
  test('one line per event, the last 200', () => {
    stub({ localStorage: fakeStorage() });
    note('start');
    assert.match(readLog(), /^\d{4}-\d\d-\d\dT[\d:.]+Z start$/);
    for (let i = 0; i < 205; i++) note('event', { i });
    const lines = readLog().split('\n');
    assert.equal(lines.length, 200);
    assert.match(lines[0], / event \{"i":5\}$/);
    assert.match(lines[199], / event \{"i":204\}$/);
  });

  test('full or blocked storage is ignored', () => {
    stub({ localStorage: { getItem: () => null, setItem() { throw new DOMException('full', 'QuotaExceededError'); } } });
    note('event');
    assert.equal(readLog(), '');
  });
});
