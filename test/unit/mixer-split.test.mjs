// The Mixer's split on the processor (AGENTS.md, "Splitting a Song"): which way a device takes, what it says, and how a
// split goes on after the page has ended. separation-worker.js runs here with a stand-in for the model, and mixer-worker.js
// with a fake disk.

import { after, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';

import { LIMITS, readDevice, setDevice } from '../../shared/device.js';
import { HT, HT_IO } from '../../js/separation/htdemucs.js';
import { hasModel, loadModel, MODEL } from '../../separation-model.js';
import { splitWay, MIN_GPU_BUFFER } from '../../separation-runtime.js';

const STRIDE = Math.floor(0.75 * HT.L);
const RATE = HT.SR;
const tick = () => new Promise((resolve) => { setImmediate(resolve); });
const until = async (what, fn) => {
  for (let i = 0; i < 4000; i++) {
    const value = fn();
    if (value) return value;
    await new Promise((resolve) => { setTimeout(resolve, 5); });
  }
  throw new Error(`no ${what}`);
};

describe('the way that a device splits', () => {
  const adapter = (limits = {}, info = {}) => ({
    info: { vendor: 'test', ...info }, limits: { maxStorageBufferBindingSize: MIN_GPU_BUFFER, maxBufferSize: MIN_GPU_BUFFER, ...limits },
  });
  let asked = 0;
  const withGpu = async (gpu, fn) => {
    const had = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    asked = 0;
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: gpu === undefined ? {} : { gpu: { requestAdapter: async () => { asked++; return gpu; } } } });
    try {
      return await fn();
    } finally {
      Object.defineProperty(globalThis, 'navigator', had);
    }
  };
  const computer = { cores: 10, limits: LIMITS.desktop };

  it('is the graphics processor on a computer with a usable adapter', async () => {
    assert.deepEqual(await withGpu(adapter(), () => splitWay(computer)), { light: false });
    assert.equal(asked, 1);
  });

  it('is the processor on a computer without one, on at most four threads and with no limit for the heap', async () => {
    const light = { light: true, threads: 4, maxPages: null };
    for (const gpu of [undefined, null, adapter({ maxBufferSize: MIN_GPU_BUFFER - 1 }), adapter({}, { isFallbackAdapter: true })]) {
      assert.deepEqual(await withGpu(gpu, () => splitWay(computer)), light);
    }
    assert.deepEqual(await withGpu(null, () => splitWay({ ...computer, cores: 2 })), { ...light, threads: 2 });
    assert.deepEqual(await withGpu(adapter(), () => splitWay(computer, { gpu: false })), light);
    assert.equal(asked, 0);
  });

  it('is the processor on every phone and tablet, whatever its graphics processor', async () => {
    for (const [tier, threads] of [['mid', 4], ['low', 2]]) {
      const phone = { cores: 8, limits: LIMITS[tier] };
      assert.deepEqual(await withGpu(adapter(), () => splitWay(phone)), { light: true, threads, maxPages: 16384 });
      assert.equal(asked, 0);
    }
  });

  it('is none where the browser refuses shared memory', async () => {
    const { Memory } = WebAssembly;
    WebAssembly.Memory = class { constructor() { throw new TypeError('no shared memory'); } };
    try {
      assert.deepEqual(await withGpu(adapter(), () => splitWay(computer)), { code: 'no-shared-memory', detail: 'TypeError: no shared memory' });
    } finally {
      WebAssembly.Memory = Memory;
    }
  });
});

describe('what the Mixer says', () => {
  after(() => setDevice(null));

  let page = 0;
  /** Imports mixer.js for a device, with a DOM that only remembers the HTML of the panel. */
  async function mixerOn(tier, coarse) {
    let html = '';
    const nothing = new Proxy(function () {}, {
      get: (_, key) => (key === Symbol.iterator ? function* () {} : key === 'matches' ? coarse : nothing), apply: () => nothing,
      set: (_, key, value) => { if (key === 'innerHTML') html = value; return true; },
    });
    const names = { document: nothing, window: nothing, matchMedia: () => nothing, IntersectionObserver: class {}, customElements: nothing };
    setDevice({ ...readDevice({}), tier, handheld: tier !== 'desktop', limits: LIMITS[tier] });
    Object.assign(globalThis, names);
    try {
      const module = await import(`../../mixer.js?page${page++}`);
      const picker = html.slice(html.indexOf('id="mx-split"'), html.indexOf('id="mx-empty-notices"'));
      return { module, html, hint: /hint="([^"]*)"/.exec(picker)[1], disabled: / disabled>/.test(picker.slice(0, picker.indexOf('<wa-icon'))) };
    } finally {
      for (const key of Object.keys(names)) delete globalThis[key];
    }
  }

  it('invites every device that can split a song, and tells the others why not', async () => {
    for (const tier of ['desktop', 'mid', 'low']) {
      const { hint, disabled } = await mixerOn(tier, false);
      assert.equal(disabled, false, tier);
      assert.match(hint, /^One finished song, split on this device .* 216 MB model/);
    }
    const { hint, disabled, html } = await mixerOn('mini', true);
    assert.equal(disabled, true);
    assert.equal(hint, 'This device has too little memory to split songs. To mix the stems of a song, use a computer: add the song in Session Musician there, choose “Save as file” and open that ZIP here.');
    assert.match(html, /id="mx-resplit"[^>]* disabled>/);
  });

  it('speaks of dropping and clicking only with a mouse', async () => {
    const texts = ({ html }) => [...html.matchAll(/<span class="wa-visually-hidden">[^<]*<\/span>([^<]*)<\/span>/g)].map((m) => m[1]);
    assert.deepEqual(texts(await mixerOn('desktop', false)), ['Drop files here or click to browse', 'Drop a file here or click to browse']);
    assert.deepEqual(texts(await mixerOn('low', true)), ['Choose files', 'Choose a file']);
  });

  it('turns a decoded song into 16 bits, left then right', async () => {
    const { songPlanes } = (await mixerOn('low', true)).module;
    const buffer = (...channels) => ({ length: channels[0].length, numberOfChannels: channels.length, getChannelData: (c) => Float32Array.from(channels[c]) });
    const stereo = songPlanes(buffer([0, 0.5, -0.25], [0.125, NaN, Infinity]));
    assert.deepEqual([...stereo.planes], [0, 32767, -16383, 8192, 0, 0]);
    assert.deepEqual([stereo.frames, stereo.peak, stereo.unit], [3, 0.5, 0.5 / 32767]);
    assert.deepEqual([...songPlanes(buffer([2, -1])).planes], [32767, -16383, 32767, -16383], 'one channel is both, and a loud song fits');
    const four = songPlanes(buffer([0.5], [0.1], [0.5], [-0.1]));
    assert.ok(Math.abs(four.peak - Math.SQRT1_2) < 1e-7 && four.planes[1] === 0, `four channels fold to ${four.peak}`);
    const silent = songPlanes(buffer([0, 0], [0, 0]));
    assert.deepEqual([silent.peak, ...silent.planes], [0, 0, 0, 0, 0]);
  });
});

describe('the model', () => {
  const OWN = `models/htdemucs_6s_core-${MODEL.rev.slice(0, 12)}.onnx`;
  const SESSIONS = `session/v1/models/yanivbl~stem-splitter-htdemucs-6s@${MODEL.rev}/htdemucs_6s_core.onnx`;

  /** A page whose OPFS holds these files, by path, as { size }. */
  async function withFiles(files, fn, { fetch, open = () => {}, navigator = {} } = {}) {
    const had = ['navigator', 'fetch'].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    const folder = (path) => ({
      getDirectoryHandle: async (name, { create = false } = {}) => {
        const next = `${path}${name}/`;
        if (!create && ![...files.keys()].some((key) => key.startsWith(next))) throw new DOMException('no such folder', 'NotFoundError');
        return folder(next);
      },
      getFileHandle: async (name, { create = false } = {}) => {
        const key = path + name;
        if (!files.has(key) && !create) throw new DOMException('no such file', 'NotFoundError');
        if (!files.has(key)) files.set(key, { size: 0 });
        const file = files.get(key);
        return {
          getFile: async () => ({ size: file.size, arrayBuffer: async () => { file.reads = (file.reads ?? 0) + 1; return new ArrayBuffer(4); } }),
          createSyncAccessHandle: async () => {
            open();
            return {
              getSize: () => file.size, truncate: (n) => { file.size = n; }, flush() {}, close() {},
              write: (data, { at }) => { file.size = Math.max(file.size, at + data.byteLength); return data.byteLength; },
            };
          },
        };
      },
      removeEntry: async (name) => { files.delete(path + name); },
      async* keys() { for (const key of files.keys()) if (key.startsWith(path)) yield key.slice(path.length).split('/')[0]; },
      async* entries() {},
    });
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { storage: { getDirectory: async () => folder('') }, ...navigator } });
    if (fetch) Object.defineProperty(globalThis, 'fetch', { configurable: true, value: fetch });
    try {
      return await fn();
    } finally {
      for (const [key, value] of had) Object.defineProperty(globalThis, key, value);
    }
  }

  it('is here when the Mixer or Session Musician has all of it', async () => {
    const all = { size: MODEL.bytes };
    for (const [files, want] of [[{}, false], [{ [OWN]: all }, true], [{ [SESSIONS]: all }, true], [{ [OWN]: { size: 5 }, [SESSIONS]: all }, true], [{ [OWN]: { size: 5 } }, false]]) {
      assert.equal(await withFiles(new Map(Object.entries(files)), hasModel), want, Object.keys(files).join());
    }
  });

  it('comes from Session Musician without a download, if its bytes are right, and is not written there', async () => {
    const files = new Map([[SESSIONS, { size: MODEL.bytes }]]);
    const digest = mock.method(crypto.subtle, 'digest', async () => Uint8Array.from(Buffer.from(MODEL.sha256, 'hex')).buffer);
    try {
      const fetch = () => assert.fail('a request');
      assert.equal((await withFiles(files, () => loadModel({ url: 'https://example.invalid/' }), { fetch })).byteLength, 4);
      assert.deepEqual([...files], [[SESSIONS, { size: MODEL.bytes, reads: 1 }]]);
      digest.mock.mockImplementation(async () => new ArrayBuffer(32));
      const broken = async () => new Response('no', { status: 404 });
      await assert.rejects(withFiles(files, () => loadModel({ url: 'https://example.invalid/' }), { fetch: broken }), { name: 'ModelFetchError' });
      assert.equal(files.get(SESSIONS).size, MODEL.bytes, 'a damaged copy is left to its owner');
    } finally {
      digest.mock.restore();
    }
  });

  it('counts its retries again after each megabyte, waits for the network, and for a file that is open elsewhere', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    mock.method(console, 'warn', () => {});
    try {
      let requests = 0;
      let grows = 6;
      const fetch = async (url, { headers }) => {
        requests++;
        const from = Number(/\d+/.exec(headers.Range)?.[0] ?? 0);
        const body = new ReadableStream({
          pull(c) {
            if (grows-- > 0) c.enqueue(new Uint8Array(1 << 20));
            c.error(new TypeError('the connection broke'));
          },
        }, { highWaterMark: 0 });
        return new Response(body, { status: from ? 206 : 200, headers: from ? { 'content-range': `bytes ${from}-${MODEL.bytes - 1}/${MODEL.bytes}` } : {} });
      };
      let busy = 2;
      const open = () => { if (busy-- > 0) throw new DOMException('in use', 'InvalidStateError'); };
      const nav = { onLine: true };
      const files = new Map();
      let end = null;
      const run = withFiles(files, () => loadModel({ url: 'https://example.invalid/' }), { fetch, open, navigator: nav }).catch((e) => { end = e; });
      for (let i = 0; !end && i < 400; i++) {
        await tick();
        mock.timers.tick(500);
      }
      await run;
      assert.equal(end.name, 'ModelFetchError');
      assert.equal(requests, 6 + 3, 'six with a megabyte each, and three more without');
      assert.equal(files.get(OWN).size, 6 << 20, 'what is there stays for the next time');

      requests = 0;
      nav.onLine = false;
      end = null;
      const events = new EventTarget();
      for (const name of ['addEventListener', 'removeEventListener']) globalThis[name] = events[name].bind(events);
      const offline = withFiles(files, () => loadModel({ url: 'https://example.invalid/' }), { fetch, navigator: nav }).catch((e) => { end = e; });
      let waited = 0;
      for (; !end && waited < 200; waited++) {
        await tick();
        mock.timers.tick(1000);
      }
      await offline;
      assert.equal(requests, 1);
      assert.ok(waited >= 60 && waited < 65, `it waited ${waited} s for the network`);
    } finally {
      for (const name of ['addEventListener', 'removeEventListener']) delete globalThis[name];
      mock.timers.reset();
      mock.restoreAll();
    }
  });
});

// ---- the two workers ------------------------------------------------------------------------------------------------

/** The model of the stand-in: each stem is a part of the input, and something of its own in each segment. */
const STAND_INS = {
  'separation-runtime.js': `
    import { HT, HT_IO } from './js/separation/htdemucs.js';
    export const MIN_GPU_BUFFER = 1;
    export const probe = async () => ({ ok: true, adapter: { vendor: 'test' } });
    export const ortDevice = async () => null;
    export const loadOrt = async (o) => { globalThis.__MIXER_SPLIT__.loads.push(o); return { Tensor: class { constructor(type, data) { this.data = data; } } }; };
    export const createSession = async () => ({
      inputNames: [HT_IO.input], outputNames: [HT_IO.spec, HT_IO.time], release: async () => {},
      run: async (feeds) => {
        const w = globalThis.__MIXER_SPLIT__;
        w.runs++;
        w.run?.();
        const x = feeds[HT_IO.input].data;
        const time = new Float32Array(HT.S * HT.C * HT.L);
        for (let s = 0; s < HT.S; s++) for (let c = 0; c < HT.C; c++) for (let i = 0, q = (s * 2 + c) * HT.L; i < HT.L; i++, q++) time[q] = (x[c * HT.L + i] * (s + 1)) / 21 + x[s * 1000] / 50;
        return { [HT_IO.spec]: { data: w.zero }, [HT_IO.time]: { data: time } };
      },
    });`,
  // The inverse FFTs of an empty spectrum would take most of the time.
  'js/separation/htdemucs.js': `
    export * from './htdemucs.js?real';
    import { HT } from './htdemucs.js?real';
    export class HtIstft {
      async runAsync(Z, XT, out = Array.from({ length: HT.S }, () => [new Float32Array(HT.L), new Float32Array(HT.L)]), pause) {
        await pause();
        out.forEach((stem, s) => stem.forEach((side, c) => side.set(XT.subarray((s * 2 + c) * HT.L, (s * 2 + c + 1) * HT.L))));
        return out;
      }
    }`,
  'separation-model.js': `
    export class ModelIntegrityError extends Error {}
    export const loadModel = async () => new Uint8Array(1);`,
};
registerHooks({
  load(url, context, next) {
    const name = Object.keys(STAND_INS).find((file) => url.endsWith(`${file}?stand-in`));
    return name ? { format: 'module', source: STAND_INS[name], shortCircuit: true } : next(url, context);
  },
  resolve(specifier, context, next) {
    const r = next(specifier, context);
    const mine = /separation-worker\.js[?]split/.test(context.parentURL ?? '') && Object.keys(STAND_INS).some((file) => r.url.endsWith(file));
    return mine ? { ...r, url: `${r.url}?stand-in` } : r;
  },
});
const world = globalThis.__MIXER_SPLIT__ = { loads: [], runs: 0, run: null, zero: new Float32Array(HT.S * HT.C * 2 * HT.NB * HT.NT) };
const SOURCE = fs.readFileSync(new URL('../../mixer-worker.js', import.meta.url), 'utf8');
const STEMS = ['drums', 'bass', 'other', 'vocals', 'guitar', 'piano'].map((name, stem) => ({ name, path: 'Separated from song.wav', stem }));

/**
 * The files of a site. A write of `full` bytes or more in all throws, as on a full disk, and somebody else has the files open
 * whose names end in `busy`.
 */
class Disk {
  files = new Map();
  full = Infinity;
  busy = null;

  root() {
    const { files } = this;
    return {
      async* keys() { yield* [...files.keys()]; },
      removeEntry: async (name) => { files.delete(name); },
      getFileHandle: async (name, { create = false } = {}) => {
        if (!files.has(name) && !create) throw new DOMException('no such file', 'NotFoundError');
        if (!files.has(name)) files.set(name, new Uint8Array(0));
        return {
          getFile: async () => new Blob([files.get(name)]),
          createSyncAccessHandle: async () => {
            if (name.endsWith(this.busy)) throw new DOMException('open elsewhere', 'InvalidStateError');
            return {
              write: (data, { at }) => {
                const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
                if ((this.full -= bytes.length) < 0) throw new DOMException('full', 'QuotaExceededError');
                const old = files.get(name);
                const next = new Uint8Array(Math.max(old.length, at + bytes.length));
                next.set(old);
                next.set(bytes, at);
                files.set(name, next);
                return bytes.length;
              },
              read: (data, { at }) => {
                const part = files.get(name).subarray(at, at + data.byteLength);
                new Uint8Array(data.buffer, data.byteOffset, data.byteLength).set(part);
                return part.length;
              },
              truncate: (size) => { files.set(name, files.get(name).slice(0, size)); },
              getSize: () => files.get(name).length,
              close() {},
            };
          },
        };
      },
    };
  }

  /** The files of the site by what follows the name of the session. */
  kinds() {
    return [...this.files.keys()].map((name) => name.split('.').at(-1)).sort();
  }
}

/** A page: a mixer-worker, a separation worker and, between them, what main does. */
let pages = 0;
const open = [];
after(() => open.forEach((port) => port.close()));

async function startPage(disk, { init = { light: true, threads: 2, maxPages: 16384 } } = {}) {
  const sent = { mixer: [], separator: [] };
  const mixer = {};
  const separator = {};
  let dead = false;
  const on = {};
  class Channel extends MessageChannel {
    constructor() {
      super();
      open.push(this.port1, this.port2);
    }
  }
  const scope = {
    self: mixer, console: { warn() {} }, MessageChannel: Channel,
    navigator: {
      storage: { getDirectory: async () => { if (!disk) throw new DOMException('no OPFS', 'SecurityError'); return disk.root(); } },
      locks: { request: async (name, options, fn = options) => fn({ name }) },
    },
    postMessage: (msg) => {
      if (dead) return;
      sent.mixer.push(msg.type === 'song' ? { type: msg.type, segment: msg.from.segment } : structuredClone(msg));
      if (msg.type === 'song') separator.onmessage({ data: { ...msg, type: 'separate' } });
      on[msg.type]?.(msg);
    },
  };
  // As a function, which is far faster than a script in a context of its own.
  new Function(...Object.keys(scope), SOURCE)(...Object.values(scope));
  globalThis.self = separator;
  globalThis.postMessage = (msg) => {
    if (dead) return;
    sent.separator.push(msg);
    on[`${msg.type}/${msg.phase}`]?.(msg);
  };
  await import(`../../separation-worker.js?split${pages++}`);
  separator.onmessage({ data: { type: 'init', ...init } });
  await until('gpu', () => sent.separator.find((m) => m.type === 'gpu'));
  return {
    sent, on,
    toMixer: (data) => mixer.onmessage({ data }),
    toSeparator: (data) => separator.onmessage({ data }),
    until: (type) => until(type, () => [...sent.mixer, ...sent.separator].find((m) => m.type === type)),
    done: () => until('the end', () => sent.mixer.find((m) => m.type === 'progress' && m.done)),
    die: () => { dead = true; },
    /** All that the worklets would get, one array for each stem. */
    async audio(frames) {
      const out = [];
      for (let id = 0; id < STEMS.length; id++) {
        const got = [];
        const port = { postMessage: (msg) => { got.push(msg); } };
        mixer.onmessage({ data: { type: 'connect', id, port } });
        port.onmessage({ data: { type: 'need', generation: 1, frame: 0, frames } });
        await tick();
        out.push(got[0].channels);
      }
      return out;
    },
  };
}

/** A song of 5 segments, as songPlanes() gives it. */
const FRAMES = 4 * STRIDE + 200_000;
const unit = 0.7 / 32767;
const planes = () => Int16Array.from({ length: 2 * FRAMES }, (_, i) => 20000 * Math.sin(i * (i < FRAMES ? 0.013 : 0.021)) * (0.5 + 0.5 * Math.sin(i / 70000)));
const splitMessage = () => ({ type: 'split', rate: RATE, frames: FRAMES, peak: 0.45, stems: STEMS, planes: planes(), unit });

async function splitOn(page) {
  page.toMixer(splitMessage());
  await page.until('tracks');
  page.toMixer({ type: 'extract', sampleRate: RATE });
}

/** Starts a split and ends its page after `segments` of them. @returns {Promise<Disk>} */
async function endedAfter(segments) {
  const disk = new Disk();
  const page = await startPage(disk);
  page.on['progress/separate'] = (msg) => { if (msg.segment === segments) page.toSeparator({ type: 'pause', paused: 1 }); };
  await splitOn(page);
  await until('the pause', () => page.sent.separator.some((m) => m.segment === segments));
  await new Promise((resolve) => { setTimeout(resolve, 100); });
  assert.deepEqual(page.sent.separator.filter((m) => m.phase === 'separate').map((m) => m.segment), Array.from({ length: segments + 1 }, (_, k) => k), 'a paused split goes on');
  assert.deepEqual(page.sent.separator.at(-1), { type: 'resting', pause: 1 }, 'main hears when nothing runs');
  page.die();
  return disk;
}

async function goOn(disk) {
  const [name] = [...disk.files.keys()].filter((key) => key.endsWith('.pcm'));
  const cleaner = await startPage(disk);
  cleaner.toMixer({ type: 'clean', keep: name });
  const cleaned = await cleaner.until('cleaned');
  cleaner.die();
  const page = await startPage(disk);
  page.toMixer({ type: 'reopen', name });
  const reopened = await page.until('reopened');
  page.toMixer({ type: 'extract', sampleRate: RATE });
  return { page, cleaned, reopened };
}

describe('a split on the processor', () => {
  let whole;

  it('stores the stems of a song and leaves the files of a complete mix', async () => {
    const disk = new Disk();
    const page = await startPage(disk);
    world.runs = 0;
    world.loads = [];
    await splitOn(page);
    const before = await page.until('saved');
    assert.deepEqual(disk.kinds(), ['a', 'b', 'pcm', 'song'], 'the files while it splits');
    await page.done();
    await until('the index', () => page.sent.mixer.filter((m) => m.type === 'saved').length === 2);
    assert.deepEqual(disk.kinds(), ['json', 'pcm']);
    assert.ok(disk.files.has(before.name));
    assert.deepEqual([world.runs, world.loads], [5, [{ build: 'wasm', threads: 2, maxPages: 16384, wasmUrl: undefined }]], 'one run for each segment, on the plain runtime');
    const [gpu, load, ...rest] = page.sent.separator;
    assert.deepEqual([gpu.type, gpu.adapter, load.phase], ['gpu', null, 'load']);
    assert.deepEqual(rest.map((m) => m.segment ?? m.type), [0, 1, 2, 3, 4, 5, 'done']);
    whole = await page.audio(FRAMES);
    // The stems of the stand-in are 1/21 to 6/21 of the song, and a little of their own.
    const song = planes();
    for (const [c, side] of whole[5].entries()) {
      let worst = 0;
      for (let i = 0; i < FRAMES; i++) worst = Math.max(worst, Math.abs(side[i] - (song[c * FRAMES + i] * unit * 6) / 21));
      assert.ok(worst < 0.02, `channel ${c} is off by ${worst}`);
    }
  });

  it('goes on at the next segment in a new page, with the same audio', async () => {
    const disk = await endedAfter(3);
    assert.deepEqual(disk.kinds(), ['a', 'b', 'pcm', 'song']);
    world.runs = 0;
    const { page, cleaned, reopened } = await goOn(disk);
    assert.deepEqual(cleaned, { type: 'cleaned', kept: true, half: true });
    assert.deepEqual([reopened.half, reopened.rate, reopened.tracks.map((t) => [t.name, t.stem, t.kind, t.channels, t.frames])],
      [true, RATE, STEMS.map((s) => [s.name, s.stem, 'pcm', 2, FRAMES])]);
    const song = await page.until('song');
    assert.equal(song.segment, 3);
    assert.deepEqual(page.sent.mixer.find((m) => m.type === 'progress').frontier, 3 * 5 * RATE, 'what is there plays at once');
    await page.done();
    assert.deepEqual([world.runs, page.sent.separator.filter((m) => m.phase === 'separate').map((m) => m.segment)], [2, [3, 4, 5]]);
    assert.deepEqual(await page.audio(FRAMES), whole);
    await until('the index', () => disk.kinds().join() === 'json,pcm');
  });

  it('says which pause has begun, so that a page that was shown for a moment does not take an old one for it', async () => {
    const page = await startPage(new Disk());
    const rested = () => page.sent.separator.filter((m) => m.type === 'resting').map((m) => m.pause);
    page.on['progress/separate'] = (msg) => { if (msg.segment === 1) page.toSeparator({ type: 'pause', paused: 1 }); };
    await splitOn(page);
    await until('the pause', () => rested().length);
    const before = page.sent.separator.at(-2).segment;
    page.toSeparator({ type: 'pause', paused: false });
    await tick();
    page.toSeparator({ type: 'pause', paused: 2 });
    await until('the next pause', () => rested().length === 2);
    assert.deepEqual([rested(), page.sent.separator.at(-2).segment], [[1, 2], before + 1]);
    page.toSeparator({ type: 'pause', paused: false });
    await page.done();
    assert.deepEqual(await page.audio(FRAMES), whole);
  });

  it('takes the checkpoint before, when the page ended while it wrote one', async () => {
    const disk = await endedAfter(3);
    const last = [...disk.files.keys()].find((name) => name.endsWith('.b'));
    disk.files.set(last, disk.files.get(last).slice(0, -1000));
    const { page } = await goOn(disk);
    assert.equal((await page.until('song')).segment, 2);
    await page.done();
    assert.deepEqual(await page.audio(FRAMES), whole);
  });

  it('can begin again after a page that ended before the first segment', async () => {
    const { page } = await goOn(await endedAfter(0));
    assert.equal((await page.until('song')).segment, 0);
    await page.done();
    assert.deepEqual(await page.audio(FRAMES), whole);
  });

  it('is gone without its song or both checkpoints', async () => {
    for (const missing of [['.song'], ['.a', '.b']]) {
      const disk = await endedAfter(1);
      const name = [...disk.files.keys()].find((key) => key.endsWith('.pcm'));
      for (const key of [...disk.files.keys()]) if (missing.some((end) => key.endsWith(end))) disk.files.delete(key);
      const page = await startPage(disk);
      page.toMixer({ type: 'reopen', name });
      assert.equal((await page.until('error')).reopen, 'gone');
      page.toMixer({ type: 'clean', keep: name });
      assert.deepEqual(await page.until('cleaned'), { type: 'cleaned', kept: false, half: false });
      assert.deepEqual(disk.kinds(), []);
    }
  });

  it('ends with one sentence on a full disk, and what is there can go on later', async () => {
    const disk = new Disk();
    disk.full = 100;
    const early = await startPage(disk);
    await splitOn(early);
    const { message, storage } = await early.until('error');
    assert.deepEqual([storage, message], [true, 'The browser ran out of storage space for the split stems, so splitting stopped. (QuotaExceededError)']);
    assert.ok(!early.sent.mixer.some((m) => m.type === 'song' || m.type === 'saved'));

    const later = new Disk();
    later.full = 45e6;
    const page = await startPage(later);
    await splitOn(page);
    assert.match((await page.until('error')).message, /so splitting stopped\. What is already split still plays\. \(QuotaExceededError\)$/);
    page.toMixer({ type: 'split-stopped' });
    page.toSeparator({ type: 'pause', paused: 1 });
    await new Promise((resolve) => { setTimeout(resolve, 300); });
    assert.equal(page.sent.mixer.filter((m) => m.type === 'error').length, 1);
    page.die();
    later.full = Infinity;
    const again = await goOn(later);
    await again.page.done();
    assert.deepEqual(await again.page.audio(FRAMES), whole);
  });

  it('runs without OPFS too, and then nothing can go on later', async () => {
    const page = await startPage(null);
    await splitOn(page);
    await page.done();
    assert.ok(!page.sent.mixer.some((m) => m.type === 'saved'));
    assert.deepEqual(await page.audio(FRAMES), whole);
  });

  it('goes on without checkpoints when WebKit says that one of their files is open elsewhere', async () => {
    const disk = new Disk();
    disk.busy = '.b';
    const page = await startPage(disk);
    await splitOn(page);
    await page.done();
    assert.ok(!page.sent.mixer.some((m) => m.type === 'error'));
    assert.deepEqual(await page.audio(FRAMES), whole);
  });

  it('says that memory ran out, and tells that from another fault', async () => {
    for (const [error, code] of [[new Error('std::bad_alloc'), 'session'], [new WebAssembly.RuntimeError('unreachable'), 'session'], [new Error('some other fault'), 'failed']]) {
      const page = await startPage(new Disk());
      world.run = () => { throw error; };
      await splitOn(page);
      const msg = await until('the error', () => page.sent.separator.find((m) => m.type === 'error'));
      world.run = null;
      assert.equal(msg.code, code);
    }
  });
});

it('a split on the graphics processor writes the same files and messages as before, and no checkpoint', async () => {
  const disk = new Disk();
  const page = await startPage(disk, { init: {} });
  const { port1, port2 } = new MessageChannel();
  open.push(port1, port2);
  world.runs = 0;
  page.toMixer({ type: 'split', rate: RATE, frames: FRAMES, peak: 0.45, stems: STEMS, port: port2 });
  page.toMixer({ type: 'extract', sampleRate: RATE });
  const song = planes();
  const channels = [0, 1].map((c) => Float32Array.from({ length: FRAMES }, (_, i) => song[c * FRAMES + i] * unit));
  page.toSeparator({ type: 'separate', channels, frames: FRAMES, port: port1 });
  await page.done();
  await page.until('saved');
  assert.deepEqual(disk.kinds(), ['json', 'pcm']);
  assert.equal(world.runs, 6, 'the first segment runs twice');
  assert.deepEqual(page.sent.separator.map((m) => m.segment ?? m.phase ?? m.type), ['gpu', 'load', 0, 1, 2, 3, 4, 5, 'done']);
  assert.deepEqual(page.sent.separator[0], { type: 'gpu', adapter: { vendor: 'test' }, sampleRate: RATE, stems: STEMS.map((s) => s.name) });
  assert.deepEqual([...new Set(page.sent.mixer.map((m) => m.type))], ['tracks', 'format', 'progress', 'saved']);
});
