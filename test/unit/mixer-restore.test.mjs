// "Open the last mix" and the Mixer's storage: mixer-worker.js runs here as a script with a fake disk, fake Web Locks
// and a fake main thread, one context for each worker, and mixer.js is imported with a DOM that does nothing.

import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import zlib from 'node:zlib';

const SOURCE = fs.readFileSync(new URL('../../mixer-worker.js', import.meta.url), 'utf8');
const RATE = 8000;
const PIECE = 5 * RATE;

const tick = () => new Promise((resolve) => { setImmediate(resolve); });

/** An OPFS root for all workers of a test, and the Web Locks beside it. */
class Disk {
  files = new Map();
  /** Files with an open sync access handle. */
  open = new Set();
  /** What the next writes and reads of a file throw, or how many bytes a write takes. */
  fault = null;
  locks = new Map();

  names() {
    return [...this.files.keys()].sort();
  }

  root() {
    const disk = this;
    const missing = () => new DOMException('no such file', 'NotFoundError');
    const fileHandle = (name) => ({
      async getFile() {
        return new Blob([disk.files.get(name)]);
      },
      async createSyncAccessHandle() {
        if (!disk.files.has(name)) throw missing();
        if (disk.open.has(name)) throw new DOMException('in use', 'NoModificationAllowedError');
        disk.open.add(name);
        return {
          write(view, { at }) {
            const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
            const n = disk.fault?.write?.(name, bytes.length) ?? bytes.length;
            const old = disk.files.get(name);
            const next = new Uint8Array(Math.max(old.length, at + n));
            next.set(old);
            next.set(bytes.subarray(0, n), at);
            disk.files.set(name, next);
            return n;
          },
          read(view, { at }) {
            disk.fault?.read?.(name);
            const part = disk.files.get(name).subarray(at, at + view.byteLength);
            new Uint8Array(view.buffer, view.byteOffset, view.byteLength).set(part);
            return part.length;
          },
          getSize: () => disk.files.get(name).length,
          close: () => disk.open.delete(name),
        };
      },
    });
    return {
      async* keys() { yield* [...disk.files.keys()]; },
      async getFileHandle(name, { create = false } = {}) {
        if (!disk.files.has(name)) {
          if (!create) throw missing();
          disk.files.set(name, new Uint8Array(0));
        }
        return fileHandle(name);
      },
      async removeEntry(name) {
        if (disk.open.has(name)) throw new DOMException('in use', 'NoModificationAllowedError');
        if (!disk.files.delete(name)) throw missing();
      },
    };
  }

  /** The LockManager of one worker. A lock that waits is asked for again at every tick. */
  lockManager(owner) {
    return {
      request: async (name, options, fn = options) => {
        const { ifAvailable, signal } = typeof options === 'object' ? options : {};
        while (this.locks.has(name)) {
          if (ifAvailable) return fn(null);
          if (signal?.aborted) throw signal.reason;
          await tick();
        }
        this.locks.set(name, owner);
        try {
          return await fn({ name });
        } finally {
          this.locks.delete(name);
        }
      },
    };
  }

  /** What the browser does when a worker or its tab ends. */
  end(owner) {
    for (const [name, holder] of this.locks) if (holder === owner) this.locks.delete(name);
    this.open.clear();
  }
}

/** A worker of mixer-worker.js with its messages. `opfs: false` is a browser without OPFS. */
function startWorker(disk, { opfs = true, onUnpack = () => {} } = {}) {
  const sent = [];
  const self = {};
  let yielded = null;
  const context = vm.createContext({
    self, console: { warn() {} }, Blob, DOMException, AbortSignal, TextEncoder, TextDecoder, Response, TransformStream, performance,
    setTimeout, clearTimeout, crypto: globalThis.crypto,
    // Its one use is a fresh task, which setImmediate gives without holding the test open.
    MessageChannel: class {
      port1 = { set onmessage(fn) { yielded = fn; } };
      port2 = { postMessage: () => { setImmediate(yielded); } };
    },
    DecompressionStream: class {
      constructor(format) {
        const { readable, writable } = new DecompressionStream(format);
        this.writable = writable;
        this.readable = readable.pipeThrough(new TransformStream({ transform(bytes, out) { onUnpack(bytes.length); out.enqueue(bytes); } }));
      }
    },
    navigator: {
      storage: { getDirectory: async () => { if (!opfs) throw new DOMException('no OPFS', 'SecurityError'); return disk.root(); } },
      locks: disk.lockManager(self),
    },
    postMessage: (msg) => { sent.push(structuredClone(msg)); },
  });
  vm.runInContext(SOURCE, context);
  return {
    sent,
    post: (data) => self.onmessage({ data }),
    of: (type) => sent.filter((m) => m.type === type),
    async until(type) {
      for (let i = 0; i < 3000; i++) {
        const msg = sent.find((m) => m.type === type);
        if (msg) return msg;
        await tick();
        if (i > 200) await new Promise((resolve) => { setTimeout(resolve, 5); });
      }
      throw new Error(`no ${type}; got ${JSON.stringify(sent).slice(0, 500)}`);
    },
    /** What the worklet of a track gets for a request. */
    async read(id, frame, frames) {
      const got = [];
      const port = { postMessage: (msg) => { got.push(structuredClone(msg)); } };
      self.onmessage({ data: { type: 'connect', id, port } });
      port.onmessage({ data: { type: 'need', generation: 1, frame, frames } });
      await tick();
      return got;
    },
    end: () => disk.end(self),
  };
}

/** A mono 16-bit WAV whose sample i is (i * step) % 1000. */
function wav(name, frames, step = 1) {
  const v = new DataView(new ArrayBuffer(44 + frames * 2));
  [...'RIFF'].forEach((c, i) => v.setUint8(i, c.charCodeAt(0)));
  v.setUint32(4, 36 + frames * 2, true);
  [...'WAVEfmt '].forEach((c, i) => v.setUint8(8 + i, c.charCodeAt(0)));
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, RATE, true);
  v.setUint32(28, RATE * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  [...'data'].forEach((c, i) => v.setUint8(36 + i, c.charCodeAt(0)));
  v.setUint32(40, frames * 2, true);
  for (let i = 0; i < frames; i++) v.setInt16(44 + i * 2, (i * step) % 1000, true);
  return new File([v.buffer], name, { type: 'audio/wav' });
}

/** A ZIP of one compressed entry that states `bytes` as its size. */
function zipOf(name, data, bytes = data.length) {
  const packed = zlib.deflateRawSync(data);
  const both = Buffer.alloc(26);
  both.writeUInt16LE(8, 4);
  both.writeUInt32LE(packed.length, 14);
  both.writeUInt32LE(bytes, 18);
  both.writeUInt16LE(name.length, 22);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 'latin1');
  end.writeUInt32LE(46 + name.length, 12);
  end.writeUInt32LE(30 + name.length + packed.length, 16);
  return new File(['PK\x03\x04', both, name, packed, 'PK\x01\x02\x14\0', both, new Uint8Array(14), name, end], 'x.zip');
}

/** Loads files in a new worker and waits until they are unpacked. */
async function loaded(disk, files, options) {
  const worker = startWorker(disk, options);
  worker.post({ type: 'open', files });
  await worker.until('tracks');
  worker.post({ type: 'extract', sampleRate: RATE });
  return worker;
}

const files = () => [wav('a.wav', 2 * PIECE + 100), new File(['hello'], 'notes.txt'), wav('b.wav', PIECE, 7)];

describe('the index of a complete session', () => {
  it('is written once every track is finished or failed, beside the PCM file, and named to main', async () => {
    const disk = new Disk();
    const worker = await loaded(disk, files());
    const { name } = await worker.until('saved');
    assert.match(name, /^mixer-[\w-]+\.pcm$/);
    assert.deepEqual(disk.names(), [name.replace('.pcm', '.json'), name]);
    assert.equal(worker.of('progress').at(-1).done, true);
    const index = JSON.parse(new TextDecoder().decode(disk.files.get(name.replace('.pcm', '.json'))));
    assert.deepEqual([index.v, index.rate, index.blockFrames, index.pieceFrames, index.bytes], [1, RATE, RATE, PIECE, disk.files.get(name).length]);
    assert.deepEqual(index.tracks.map((t) => [t.name, t.finished, t.total, t.pieces?.length, t.error]), [
      ['a', true, 2 * PIECE + 100, 3, undefined],
      ['b', true, PIECE, 1, undefined],
      ['notes', false, undefined, undefined, 'This is not an audio file.'],
    ]);
  });

  it('is not written without a playable track, without OPFS, or while a track is missing', async () => {
    const disk = new Disk();
    const none = await loaded(disk, [new File(['hello'], 'notes.txt')]);
    assert.equal((await none.until('progress')).done, true);
    const memory = await loaded(disk, files(), { opfs: false });
    while (!memory.of('progress').at(-1)?.done) await tick();
    assert.equal(memory.of('progress').at(-1).memory, (3 * PIECE + 100) * 2);
    // The browser has not answered for this one.
    const waiting = await loaded(disk, [wav('a.wav', 10), new File(['x'], 'b.mp3')]);
    await waiting.until('decode');
    for (let i = 0; i < 50; i++) await tick();
    for (const worker of [none, memory, waiting]) assert.equal(worker.of('saved').length, 0);
    assert.ok(disk.names().every((name) => name.endsWith('.pcm')));
  });
});

describe('a small zip that states or holds far too much', () => {
  const silence = 2 ** 26;
  const load = async (file) => {
    let unpacked = 0;
    const worker = await loaded(new Disk(), [file], { onUnpack: (n) => { unpacked += n; } });
    return { worker, unpacked: () => unpacked };
  };

  it('the search for the audio ends after some MB', async () => {
    const { worker, unpacked } = await load(zipOf('a.wav', Buffer.concat([Buffer.from('RIFF\0\0\0\x7fWAVEJUNK\0\0\0\x7f', 'latin1'), Buffer.alloc(silence)])));
    assert.equal(worker.of('tracks')[0].tracks[0].kind, 'decode');
    assert.ok(unpacked() < 2 ** 25, `${unpacked()} bytes`);
  });

  it('an entry unpacks to its stated size and no further', async () => {
    const whole = await load(zipOf('a.mp3', Buffer.alloc(1000)));
    assert.equal((await whole.worker.until('decode')).id, 0);
    for (const [stated, message] of [[1000, 'damaged'], [1.5e9, 'too large']]) {
      const { worker, unpacked } = await load(zipOf('a.mp3', Buffer.alloc(silence), stated));
      assert.equal((await worker.until('error')).message, `This track could not be decoded. The zip entry is ${message}.`);
      assert.ok(unpacked() < 2 ** 25, `${unpacked()} bytes`);
    }
  });
});

describe('reopening it', () => {
  it('brings back the tracks, their formats and the same audio, and unpacks nothing', async () => {
    const disk = new Disk();
    const first = await loaded(disk, files());
    const { name } = await first.until('saved');
    const before = [await first.read(0, PIECE - 10, 20), await first.read(1, 100, 50)];
    first.end();

    const again = startWorker(disk);
    again.post({ type: 'reopen', name });
    const { tracks, rate, frames } = await again.until('reopened');
    assert.deepEqual([rate, frames], [RATE, 2 * PIECE + 100]);
    assert.deepEqual(tracks.map((t) => [t.id, t.name, t.path, t.kind, t.channels, t.frames, t.error]), [
      [0, 'a', 'a.wav', 'pcm', 1, 2 * PIECE + 100, null],
      [1, 'b', 'b.wav', 'pcm', 1, PIECE, null],
      [2, 'notes', 'notes.txt', 'error', null, null, 'This is not an audio file.'],
    ]);
    const size = disk.files.get(name).length;
    again.post({ type: 'extract', sampleRate: rate });
    assert.equal((await again.until('saved')).name, name);
    assert.deepEqual(again.of('format').map((m) => [m.id, m.channels, m.frames]), [[0, 1, 2 * PIECE + 100], [1, 1, PIECE]]);
    assert.deepEqual(again.of('progress').map((m) => [m.frontier, m.done]), [[2 * PIECE + 100, true]]);
    assert.equal(disk.files.get(name).length, size);
    const after = [await again.read(0, PIECE - 10, 20), await again.read(1, 100, 50)];
    assert.deepEqual(after, before);
    assert.equal(after[0][0].channels[0][3], Math.fround(((PIECE - 7) % 1000) / 32768));
  });

  it('says that another tab has it, and that it is gone or damaged', async () => {
    const disk = new Disk();
    const first = await loaded(disk, files());
    const { name } = await first.until('saved');
    const answer = async (target) => {
      const worker = startWorker(disk);
      worker.post({ type: 'reopen', name: target });
      return (await worker.until('error')).reopen;
    };
    assert.equal(await answer(name), 'busy');
    first.end();
    assert.equal(await answer('mixer-other.pcm'), 'gone');
    disk.files.set(name, disk.files.get(name).slice(0, 1000));
    assert.equal(await answer(name), 'gone');
  });

  it('waits for the page before it to let go of the file', async () => {
    const disk = new Disk();
    const first = await loaded(disk, files());
    const { name } = await first.until('saved');
    const again = startWorker(disk);
    again.post({ type: 'reopen', name });
    setTimeout(first.end, 150);
    assert.equal((await again.until('reopened')).tracks.length, 3);
  });
});

describe('which files go', () => {
  const put = (disk, ...names) => { for (const name of names) disk.files.set(name, new Uint8Array(1)); };

  it('a load removes every ended session and leaves the one of another tab whole', async () => {
    const disk = new Disk();
    const other = await loaded(disk, files());
    const { name } = await other.until('saved');
    put(disk, 'mixer-old.pcm', 'mixer-old.json', 'mixer-half.pcm', 'models', 'session');
    const worker = await loaded(disk, files());
    const mine = (await worker.until('saved')).name;
    assert.deepEqual(disk.names(), ['models', 'session', name, name.replace('.pcm', '.json'), mine, mine.replace('.pcm', '.json')].sort());
  });

  it('a load that finds no readable file leaves the last mix', async () => {
    const disk = new Disk();
    put(disk, 'mixer-last.pcm', 'mixer-last.json');
    const worker = await loaded(disk, [new File(['PK half of it'], 'mix.zip')]);
    assert.equal((await worker.until('progress')).done, true);
    assert.deepEqual(worker.of('tracks')[0].tracks.map((t) => t.kind), ['error']);
    assert.deepEqual(disk.names(), ['mixer-last.json', 'mixer-last.pcm']);
  });

  it('the start of a page spares the last mix, if it is complete', async () => {
    const disk = new Disk();
    const clean = async (keep) => {
      const worker = startWorker(disk);
      worker.post({ type: 'clean', keep });
      return (await worker.until('cleaned')).kept;
    };
    put(disk, 'mixer-last.pcm', 'mixer-last.json', 'mixer-old.pcm', 'mixer-old.json', 'mixer-half.pcm', 'models');
    assert.equal(await clean('mixer-last.pcm'), true);
    assert.deepEqual(disk.names(), ['mixer-last.json', 'mixer-last.pcm', 'models']);
    put(disk, 'mixer-half.pcm');
    assert.equal(await clean('mixer-half.pcm'), false);
    assert.deepEqual(disk.names(), ['models']);
    assert.equal(await clean(null), false);
  });
});

describe('a disk that is full and one that is gone', () => {
  const failing = async (fault) => {
    const disk = new Disk();
    disk.fault = fault;
    const worker = await loaded(disk, files());
    return worker.until('error');
  };

  it('a full disk has three faces, all from a write', async () => {
    let writes = 0;
    const third = (what) => () => (++writes % 3 ? undefined : what());
    for (const what of [
      () => { throw new DOMException('full', 'QuotaExceededError'); },
      () => { throw new DOMException('full', 'InvalidStateError'); },
      () => 100,
    ]) {
      writes = 0;
      const { storage, lost, message } = await failing({ write: third(what) });
      assert.deepEqual([storage, lost], [true, undefined]);
      assert.match(message, /ran out of storage space/);
    }
  });

  it('any other fault means that the audio is lost', async () => {
    const lost = 'The mixer lost its audio. Load the session again.';
    assert.equal((await failing({ write: () => { throw new DOMException('dead', 'UnknownError'); } })).message, lost);

    const disk = new Disk();
    const worker = await loaded(disk, files());
    await worker.until('saved');
    disk.fault = { read: () => { throw new DOMException('dead', 'InvalidStateError'); } };
    assert.deepEqual(await worker.read(0, 0, 10), []);
    await worker.read(1, 0, 10);
    assert.deepEqual(worker.of('error').map((m) => [m.lost, m.storage, m.message]), [[true, undefined, lost]]);
  });
});

describe('the desk in localStorage', () => {
  let readMix;
  let deskOf;

  before(async () => {
    // Everything that mixer.js asks of the page at its import, and nothing more happens.
    const nothing = new Proxy(function () {}, {
      get: (_, key) => (key === Symbol.iterator ? function* () {} : key === 'matches' ? false : nothing), apply: () => nothing, set: () => true,
    });
    const names = { document: nothing, window: nothing, matchMedia: () => nothing, IntersectionObserver: class {}, customElements: nothing };
    const had = Object.keys(names).filter((key) => key in globalThis);
    assert.deepEqual(had, []);
    Object.assign(globalThis, names);
    try {
      ({ readMix, deskOf } = await import('../../mixer.js'));
    } finally {
      for (const key of Object.keys(names)) delete globalThis[key];
    }
  });

  const values = { gate: -30, comp: 10, low: 3, mid: -4, high: 12, drive: 5, pan: -100, delay: 20, reverb: 7, fader: -12.5 };
  const master = { decay: 0.7, time: 350, feedback: 35, fader: -8 };
  const session = () => ({
    title: 'Night Drive', rate: 48000, state: 'stopped', position: 96000, ctx: { currentTime: 1 }, master,
    strips: [{ id: 0, name: 'Bass', values, mute: true, solo: false }, { id: 1, name: 'Drums', values: { ...values, fader: 0 }, mute: false, solo: true }],
  });

  it('comes back as it was', () => {
    const { name, desk } = readMix(JSON.stringify({ v: 1, name: 'mixer-0a-1b.pcm', desk: deskOf(session()) }));
    assert.equal(name, 'mixer-0a-1b.pcm');
    assert.deepEqual(desk, {
      title: 'Night Drive', place: 2, master,
      tracks: [{ values, mute: true, solo: false }, { values: { ...values, fader: 0 }, mute: false, solo: true }],
    });
  });

  it('keeps every number in its control\'s range and leaves out what is no number', () => {
    const desk = deskOf(session());
    desk.place = -3;
    desk.master = { decay: 1e9, time: 'long', feedback: 99, fader: 30 };
    desk.tracks[0] = { values: { ...values, gate: -1000, pan: 101, low: null, extra: 5 }, mute: 'yes' };
    const read = readMix(JSON.stringify({ v: 1, name: 'mixer-1.pcm', desk })).desk;
    assert.equal(read.place, 0);
    assert.deepEqual(read.master, { decay: 5, feedback: 90, fader: 6 });
    const { low, ...rest } = values;
    assert.deepEqual(read.tracks[0], { values: { ...rest, gate: -80, pan: 100 }, mute: false, solo: false });
  });

  it('is nothing when it is missing, foreign or of another version', () => {
    const desk = deskOf(session());
    for (const text of [null, '', '{', '{}', 'null', JSON.stringify({ v: 2, name: 'mixer-1.pcm', desk }),
      JSON.stringify({ v: 1, name: '../models', desk }), JSON.stringify({ v: 1, name: 'mixer-1.pcm', desk: { title: 'x' } })]) {
      assert.equal(readMix(text), null, String(text));
    }
  });
});
