// Makes Chromium look like the browser of a phone (ARCHITECTURE.md §12): takes away the APIs that it does not have and
// adds the events that only a phone sends. A spec asks for it with `export const fakes = 'ios'`; a context of its own gets it
// with `launch({ fakes: 'android' })`. The fakes are not the engine: tools/run-engine-tests.mjs
// runs WebKit and Firefox.

/**
 * @typedef {'ios'|'android'|'android-small'|'firefox-android'} FakeProfile
 * ios: Safari on an iPhone whose GPU gives no adapter, as in the simulator.
 * android: Chrome on an Android 16 phone with 8 GB. android-small: the same with 2 GB. firefox-android: Firefox on Android.
 *
 * @typedef {object} Fakes globalThis.__fakes, in the page
 * @property {string[]} missed what could not be taken away, in the page or in a worker
 * @property {(state: 'interrupted'|'suspended'|'running') => Promise<void>} setAudioState the system stops every running
 *   AudioContext, or starts again those that it stopped. While 'interrupted' (a call, another app) every open context has that
 *   state, new ones too, and resume() and suspend() do not settle, as in WebKit
 * @property {() => Promise<void>} settleResume the interruption is over and no context starts by itself: all are 'suspended',
 *   then the calls it held up are done, in their order
 * @property {() => void} hide the user goes to another app: 'hidden', and the system drops the wake locks. Scripts and sound go on
 * @property {() => void} show the user comes back
 * @property {() => void} failDirectory getDirectory() rejects from now on, as in a private window of Safari
 * @property {() => number} awake how many wake locks the page holds
 * @property {() => void} refuseWakeLock the next request for a wake lock is refused
 * @property {() => void} loseLock another tab takes the lock `session-app` and keeps it
 */

/** @type {FakeProfile[]} */
export const FAKE_PROFILES = ['ios', 'android', 'android-small', 'firefox-android'];

/**
 * Put a profile in place, before any other script of the page. Self-contained: it is also run as text, in the page
 * (`fakesScript`) and in every worker that the page starts.
 * @param {FakeProfile} profile
 */
export function installFakes(profile) {
  const g = globalThis;
  const inPage = typeof document === 'object';
  const chromeOnAndroid = (memory) => ({
    remove: [], values: { deviceMemory: memory, platform: 'Linux armv81' }, chrome: true,
    ua: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/160.0.0.0 Mobile Safari/537.36',
  });
  const p = {
    ios: {
      remove: ['Navigator.requestMIDIAccess', 'Navigator.bluetooth', 'Navigator.hid', 'Navigator.usb', 'Navigator.vibrate',
        'Navigator.userAgentData', 'Navigator.deviceMemory', 'Navigator.connection', 'AudioContext.setSinkId', 'AudioContext.sinkId',
        'AudioContext.playbackStats', 'BaseAudioContext.renderQuantumSize', 'requestIdleCallback', 'cancelIdleCallback', 'scheduler',
        'BeforeInstallPromptEvent'],
      values: { platform: 'iPhone' },
      busyFile: 'InvalidStateError',
      safari: true,
      ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Mobile/15E148 Safari/604.1',
    },
    android: chromeOnAndroid(8),
    'android-small': chromeOnAndroid(2),
    'firefox-android': {
      remove: ['Navigator.requestMIDIAccess', 'Navigator.bluetooth', 'Navigator.hid', 'Navigator.usb', 'Navigator.vibrate', 'Navigator.gpu',
        'Navigator.userAgentData', 'Navigator.deviceMemory', 'Navigator.connection', 'AudioContext.setSinkId', 'AudioContext.sinkId',
        'AudioContext.playbackStats', 'BaseAudioContext.renderQuantumSize'],
      values: { platform: 'Linux armv81' },
      busyFile: 'NoModificationAllowedError',
      ua: 'Mozilla/5.0 (Android 16; Mobile; rv:163.0) Gecko/163.0 Firefox/163.0',
    },
  }[profile];
  if (!p) throw new TypeError(`no fakes for ${profile}`);

  // ---- what the browser does not have ----
  const missed = [];
  for (const path of p.remove) {
    const [name, cls] = path.split('.').reverse();
    const owner = cls ? (g[cls] ?? (cls === 'Navigator' ? g.WorkerNavigator : null))?.prototype : g;
    for (let o = owner; o; o = Object.getPrototypeOf(o)) delete o[name];
    if (owner && name in owner) missed.push(path);
  }

  // ---- who it says it is ----
  const nav = Object.getPrototypeOf(g.navigator);
  const answer = (name, value) => Object.defineProperty(nav, name, { get: () => value, configurable: true, enumerable: true });
  for (const [name, value] of Object.entries({ ...p.values, userAgent: p.ua, appVersion: p.ua.slice('Mozilla/'.length) })) answer(name, value);
  if (p.chrome) {
    const low = { brands: [{ brand: 'Google Chrome', version: '160' }, { brand: 'Chromium', version: '160' }], mobile: true, platform: 'Android' };
    answer('userAgentData', {
      ...low,
      toJSON: () => low,
      getHighEntropyValues: async () => ({ ...low, architecture: '', model: 'K', platformVersion: '16.0.0', fullVersionList: low.brands }),
    });
  }

  // ---- files: every sync access handle is exclusive, and `mode` is not known ----
  if (p.busyFile) {
    for (const name of ['createSyncAccessHandle', 'createWritable']) {
      const real = g.FileSystemFileHandle?.prototype[name];
      if (!real) continue;
      g.FileSystemFileHandle.prototype[name] = async function (...args) {
        try {
          return await real.apply(this, name === 'createWritable' ? args : []);
        } catch (e) {
          throw e?.name === 'NoModificationAllowedError' ? new DOMException(e.message, p.busyFile) : e;
        }
      };
    }
  }

  if (p.safari && g.GPU) g.GPU.prototype.requestAdapter = async () => null;

  if (!inPage) {
    if (missed.length) new BroadcastChannel('session-fakes').postMessage(missed);
    return;
  }

  // ---- workers get the same: init scripts do not reach them ----
  const RealWorker = g.Worker;
  const script = `(${installFakes})(${JSON.stringify(profile)});`;
  let fromWorkers = null;
  g.Worker = class Worker extends RealWorker {
    constructor(url, opts = {}) {
      if (!fromWorkers) {
        fromWorkers = new BroadcastChannel('session-fakes');
        fromWorkers.onmessage = (e) => { missed.push(...e.data.map((path) => `${path} (worker)`)); };
      }
      const real = JSON.stringify(new URL(url, document.baseURI).href);
      // The fakes come before the worker's own modules, so those are imported at run time. Messages that arrive until then
      // are kept and given to the worker afterwards.
      const code = opts.type === 'module'
        ? `${script}
const early = [], keep = (e) => { e.stopImmediatePropagation(); early.push(e); };
addEventListener('message', keep);
await import(${real});
removeEventListener('message', keep);
for (const e of early) dispatchEvent(new MessageEvent('message', { data: e.data, ports: [...e.ports] }));`
        : `${script} importScripts(${real});`;
      super(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })), opts);
    }
  };

  // ---- Safari ----
  if (p.safari) {
    const supports = CSS.supports.bind(CSS);
    CSS.supports = (...a) => String(a[0]).includes('-webkit-touch-callout') || supports(...a);
    g.GestureEvent = class GestureEvent extends UIEvent {};
    const TYPES = ['auto', 'playback', 'transient', 'transient-solo', 'ambient', 'play-and-record'];
    let type = 'auto';
    answer('audioSession', { get type() { return type; }, set type(v) { if (TYPES.includes(v)) type = v; } });
    const media = g.MediaDevices?.prototype;
    const getUserMedia = media?.getUserMedia;
    if (getUserMedia) {
      media.getUserMedia = async function (constraints) {
        if (constraints?.audio && type !== 'auto' && type !== 'play-and-record') {
          throw new DOMException('AudioSession category is not compatible with audio capture.', 'InvalidStateError');
        }
        return getUserMedia.call(this, constraints);
      };
    }
  }

  // ---- audio that the system stops ----
  const contexts = new Set();
  const stopped = new Set(); // the contexts that the system may start again
  let interrupted = false;
  let held = [];
  const { resume, suspend } = g.AudioContext.prototype;
  const realState = Object.getOwnPropertyDescriptor(g.BaseAudioContext.prototype, 'state').get;
  Object.defineProperty(g.BaseAudioContext.prototype, 'state', {
    get() { return interrupted && contexts.has(this) && realState.call(this) !== 'closed' ? 'interrupted' : realState.call(this); },
    configurable: true, enumerable: true,
  });
  for (const [name, real] of Object.entries({ resume, suspend })) {
    g.AudioContext.prototype[name] = function () {
      const wait = this.state === 'interrupted';
      if (wait && name === 'resume') stopped.add(this);
      else stopped.delete(this);
      if (!wait) return real.call(this);
      return new Promise((resolve, reject) => { held.push(() => real.call(this).then(resolve, reject)); });
    };
  }
  const stop = (c) => {
    stopped.add(c);
    return suspend.call(c);
  };
  g.AudioContext = new Proxy(g.AudioContext, {
    construct(T, args, target) {
      const c = Reflect.construct(T, args, target);
      contexts.add(c);
      if (interrupted) stop(c).catch(() => {}); // the page may close it at once
      return c;
    },
  });

  // ---- the page in the background, and its locks ----
  let hidden = false;
  Object.defineProperty(document, 'hidden', { get: () => hidden, configurable: true });
  Object.defineProperty(document, 'visibilityState', { get: () => (hidden ? 'hidden' : 'visible'), configurable: true });
  const setHidden = (on) => {
    hidden = on;
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
  };
  // A page that goes away is hidden too, before its own listeners hear of it.
  g.addEventListener('pagehide', () => { hidden = true; }, true);
  g.addEventListener('pageshow', () => { hidden = false; }, true);
  const awake = new Set();
  let refuse = false;
  const wakeLock = g.WakeLock?.prototype;
  const request = wakeLock?.request;
  if (request) {
    wakeLock.request = async function (kind) {
      const no = hidden || refuse;
      if (!hidden) refuse = false;
      if (no) throw new DOMException('Permission was denied', 'NotAllowedError');
      const lock = await request.call(this, kind);
      awake.add(lock);
      lock.addEventListener('release', () => awake.delete(lock));
      return lock;
    };
  }

  /** @type {Fakes} */
  g.__fakes = {
    missed,
    async setAudioState(state) {
      const turned = interrupted !== (state === 'interrupted');
      interrupted = state === 'interrupted';
      for (const c of contexts) {
        const real = realState.call(c);
        if (real === 'closed') continue;
        if (state === 'running' && stopped.delete(c)) await resume.call(c);
        else if (state !== 'running' && real === 'running') await stop(c);
        else if (turned) c.dispatchEvent(new Event('statechange')); // for Chromium it was suspended before and still is
      }
      if (state === 'running') await g.__fakes.settleResume();
    },
    async settleResume() {
      if (interrupted) await g.__fakes.setAudioState('suspended');
      const calls = held;
      held = [];
      for (const call of calls) await call();
    },
    hide() {
      setHidden(true);
      for (const lock of awake) void lock.release();
    },
    show() { setHidden(false); },
    failDirectory() {
      // An init script also runs in about:blank, which is no secure context and has no storage.
      if (g.StorageManager) g.StorageManager.prototype.getDirectory = async () => { throw new DOMException('The operation failed.', 'UnknownError'); };
    },
    awake: () => awake.size,
    refuseWakeLock() { refuse = true; },
    loseLock() { void navigator.locks?.request('session-app', { steal: true }, () => new Promise(() => {})); },
  };
}

/**
 * The fakes as a classic script, for `addInitScript({ content })`.
 * @param {FakeProfile} profile
 */
export function fakesScript(profile) {
  return `(${installFakes})(${JSON.stringify(profile)});`;
}
