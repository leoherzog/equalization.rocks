// Unit tests for model-cache: node --test test/unit/model-cache.test.mjs (ARCHITECTURE.md
// §2.5, §5.4). ensureModel runs against an in-memory OPFS fake (with the platform's exclusive-lock
// rule) and a scripted fake fetch that can fail mid-stream, honour or ignore Range, and corrupt data.
// Also covers the pure helpers of pcm-file.js, hash.js and song-store.js that need no browser.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  ensureModel, deleteModel, modelStatus, missingModels, ModelIntegrityError, ModelFetchError, MAX_RETRIES,
} from '../../js/storage/model-cache.js';
import { sha256Hex } from '../../js/storage/hash.js';
import {
  S16Writer, readS16Into, encodeS16, decodeS16, quantizeS16, s16Bytes, F32Appender, readF32,
} from '../../js/storage/pcm-file.js';
import { openSync, removeLeftovers, segments, writeFile, writeSync } from '../../js/storage/opfs.js';
import { SongStore, mergeDeep, defaultManifest, songPaths, analysisProblems } from '../../js/storage/song-store.js';
import { PCM_SCALE, FEATURE_VERSION } from '../../js/contracts/constants.js';
import { followerRefFile } from '../../js/contracts/instruments.js';
import { MODELS, modelOpfsPath } from '../../js/contracts/models.js';
import { stemsForModel } from '../../js/contracts/stems.js';
import { validateManifest } from '../../js/contracts/schema.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

// ensureModel reports retries with console.warn; collect them instead of printing.
const warnings = [];
console.warn = (...args) => warnings.push(args.map(String).join(' '));

// ------------------------------------------------------------------------------------------------
// Fakes
// ------------------------------------------------------------------------------------------------

/** @param {string} msg @param {string} name */
function domError(msg, name) {
  const e = new Error(msg);
  e.name = name;
  return e;
}

/**
 * In-memory OPFS with the adapter interface of js/storage/opfs.js (readJson, writeJson, remove,
 * fileSize, openSync). Sync handles follow the platform rule: a read-write handle is exclusive;
 * several read-only handles coexist; writeJson/remove of a file with an open handle throw
 * NoModificationAllowedError.
 */
class MemOpfs {
  constructor() {
    /** @type {Map<string, {data: Uint8Array, size: number, rw: number, ro: number}>} */
    this.files = new Map();
    this.open = 0;
  }

  key(p) { return segments(p).join('/'); }

  entry(p) { return this.files.get(this.key(p)); }

  setFile(p, bytes) {
    this.files.set(this.key(p), { data: new Uint8Array(bytes), size: bytes.length, rw: 0, ro: 0 });
  }

  bytesOf(p) {
    const f = this.entry(p);
    return f ? f.data.slice(0, f.size) : null;
  }

  async readJson(p) {
    const f = this.entry(p);
    if (!f) return null;
    return JSON.parse(new TextDecoder().decode(f.data.subarray(0, f.size)));
  }

  async writeJson(p, obj) {
    const f = this.entry(p);
    if (f && (f.rw || f.ro)) throw domError('locked', 'NoModificationAllowedError');
    this.setFile(p, new TextEncoder().encode(JSON.stringify(obj)));
  }

  async remove(p) {
    const k = this.key(p);
    const f = this.files.get(k);
    if (f && (f.rw || f.ro)) throw domError('locked', 'NoModificationAllowedError');
    let any = this.files.delete(k);
    for (const other of [...this.files.keys()]) {
      if (other.startsWith(`${k}/`)) {
        this.files.delete(other);
        any = true;
      }
    }
    return any;
  }

  async fileSize(p) {
    const f = this.entry(p);
    return f ? f.size : null;
  }

  async openSync(p, { create = false, mode = 'readwrite' } = {}) {
    const k = this.key(p);
    let f = this.files.get(k);
    if (!f) {
      if (!create) throw domError(`${k} not found`, 'NotFoundError');
      f = { data: new Uint8Array(0), size: 0, rw: 0, ro: 0 };
      this.files.set(k, f);
    }
    if (mode === 'read-only') {
      if (f.rw) throw domError('locked', 'NoModificationAllowedError');
      f.ro++;
    } else {
      if (f.rw || f.ro) throw domError('locked', 'NoModificationAllowedError');
      f.rw++;
    }
    this.open++;
    let closed = false;
    const self = this;
    const live = () => { if (closed) throw domError('closed', 'InvalidStateError'); };
    const grow = (n) => {
      if (n <= f.data.length) return;
      const d = new Uint8Array(Math.max(n, f.data.length * 2));
      d.set(f.data.subarray(0, f.size));
      f.data = d;
    };
    return {
      mode,
      getSize() { live(); return f.size; },
      truncate(n) {
        live();
        if (mode === 'read-only') throw domError('read-only', 'NoModificationAllowedError');
        grow(n);
        if (n > f.size) f.data.fill(0, f.size, n);
        f.size = n;
      },
      write(buf, { at = 0 } = {}) {
        live();
        if (mode === 'read-only') throw domError('read-only', 'NoModificationAllowedError');
        const src = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        grow(at + src.length);
        if (at > f.size) f.data.fill(0, f.size, at);
        f.data.set(src, at);
        f.size = Math.max(f.size, at + src.length);
        return src.length;
      },
      read(buf, { at = 0 } = {}) {
        live();
        const dst = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        const n = Math.max(0, Math.min(dst.length, f.size - at));
        dst.set(f.data.subarray(at, at + n));
        return n;
      },
      flush() { live(); },
      close() {
        if (closed) return;
        closed = true;
        if (mode === 'read-only') f.ro--;
        else f.rw--;
        self.open--;
      },
    };
  }
}

/** Deterministic bytes (mulberry32). */
function randomBytes(n, seed) {
  let a = seed >>> 0;
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    out[i] = ((t ^ (t >>> 14)) >>> 0) & 0xff;
  }
  return out;
}

const BYTES = randomBytes(300_007, 7);
const SPEC = Object.freeze({
  id: 'fake',
  kind: 'beats',
  repo: 'test-org/fake-model',
  rev: 'f'.repeat(40),
  file: 'fake.onnx',
  bytes: BYTES.length,
  sha256: createHash('sha256').update(BYTES).digest('hex'),
  license: 'MIT',
});
const FILE = modelOpfsPath(SPEC);
const RECORD = [...FILE.slice(0, -1), `${FILE[FILE.length - 1]}.json`];
const URL_HF = `https://huggingface.co/${SPEC.repo}/resolve/${SPEC.rev}/${SPEC.file}`;

/** A corrupted copy (one flipped byte near the end). */
function corrupt(bytes) {
  const c = bytes.slice();
  c[c.length - 3] ^= 0x5a;
  return c;
}

/**
 * A Response streaming `content.subarray(start)` in chunks; `failAfter` errors the stream after
 * that many body bytes; `endAfter` closes it early without an error.
 */
function respond(content, { status = 200, start = 0, failAfter = null, endAfter = null, chunk = 8192, contentRange, extraHeaders = {} } = {}) {
  const body = content.subarray(start);
  let pos = 0;
  const served = { bytes: 0 };
  const stream = new ReadableStream({
    pull(c) {
      if (failAfter !== null && pos >= failAfter) {
        c.error(new TypeError('fake network error'));
        return;
      }
      if (pos >= body.length || (endAfter !== null && pos >= endAfter)) {
        c.close();
        return;
      }
      let end = Math.min(body.length, pos + chunk);
      if (failAfter !== null) end = Math.min(end, failAfter);
      if (endAfter !== null) end = Math.min(end, endAfter);
      c.enqueue(body.slice(pos, end));
      served.bytes += end - pos;
      pos = end;
    },
  });
  const headers = { 'content-length': String(body.length), ...extraHeaders };
  if (status === 206) headers['content-range'] = contentRange ?? `bytes ${start}-${content.length - 1}/${content.length}`;
  const res = new Response(stream, { status, headers });
  res.served = served;
  return res;
}

/**
 * Scripted fetch: `script[i]` answers request i (the last entry repeats). Each entry is
 * `(req) => Response` where req = {range, start, n}.
 */
function fakeFetch(script) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const range = init.headers?.Range ?? init.headers?.range ?? null;
    const start = range ? Number(/^bytes=(\d+)-$/.exec(range)[1]) : 0;
    const req = { url, init, range, start, n: calls.length };
    calls.push(req);
    const res = await script[Math.min(calls.length - 1, script.length - 1)](req);
    req.res = res;
    return res;
  };
  fn.calls = calls;
  return fn;
}

const ok = (content = BYTES, o = {}) => () => respond(content, o);
const honourRange = (content = BYTES, o = {}) => (req) => (req.range ? respond(content, { status: 206, start: req.start, ...o }) : respond(content, o));
const ignoreRange = (content = BYTES, o = {}) => () => respond(content, { status: 200, ...o });
const never = () => { throw new Error('fetch must not be called'); };

function progressRecorder() {
  const events = [];
  const onProgress = (loaded, total) => events.push({ loaded, total });
  return { events, onProgress };
}

function assertMonotonic(events, total) {
  assert.ok(events.length >= 2, `expected progress events, got ${events.length}`);
  for (let i = 0; i < events.length; i++) {
    assert.equal(events[i].total, total, `event ${i} total`);
    assert.ok(events[i].loaded >= 0 && events[i].loaded <= total, `event ${i} loaded ${events[i].loaded} in range`);
    if (i > 0) assert.ok(events[i].loaded > events[i - 1].loaded, `event ${i}: ${events[i].loaded} after ${events[i - 1].loaded}`);
  }
  assert.equal(events[events.length - 1].loaded, total, 'last event is the total');
}

function base(opfs, fetchImpl, extra = {}) {
  return { fetchImpl, opfs, retryDelayMs: 0, ...extra };
}

// ------------------------------------------------------------------------------------------------
// ensureModel
// ------------------------------------------------------------------------------------------------

describe('ensureModel', () => {
  test('fresh download: cors/omit request, monotonic progress, verified bytes, record', async () => {
    const opfs = new MemOpfs();
    const f = fakeFetch([ok()]);
    const p = progressRecorder();
    const out = await ensureModel(SPEC, base(opfs, f, { onProgress: p.onProgress }));
    assert.deepEqual(out, BYTES);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].url, URL_HF);
    assert.equal(f.calls[0].init.mode, 'cors');
    assert.equal(f.calls[0].init.credentials, 'omit');
    assert.equal(f.calls[0].range, null);
    assertMonotonic(p.events, SPEC.bytes);
    assert.equal(p.events[0].loaded, 0, 'first event at 0');
    const rec = await opfs.readJson(RECORD);
    assert.equal(rec.sha256, SPEC.sha256);
    assert.equal(rec.bytes, SPEC.bytes);
    assert.equal(rec.url, URL_HF, 'the pinned resolve URL, not a CDN URL');
    assert.ok(!Number.isNaN(Date.parse(rec.fetchedAt)), 'fetchedAt is an ISO date');
    assert.deepEqual(opfs.bytesOf(FILE), BYTES);
    assert.equal(await modelStatus(SPEC, { opfs }), 'ready');
    assert.equal(opfs.open, 0, 'every handle closed');
  });

  test('a mid-stream failure resumes with Range: bytes=<have>- and a 206 appends', async () => {
    const opfs = new MemOpfs();
    const f = fakeFetch([ok(BYTES, { failAfter: 100_000 }), honourRange()]);
    const p = progressRecorder();
    const out = await ensureModel(SPEC, base(opfs, f, { onProgress: p.onProgress }));
    assert.deepEqual(out, BYTES);
    assert.equal(f.calls.length, 2);
    assert.equal(f.calls[1].range, 'bytes=100000-');
    assert.equal(f.calls[1].res.status, 206);
    assert.equal(f.calls[1].res.served.bytes, SPEC.bytes - 100_000, 'the 206 carried only the missing bytes');
    assertMonotonic(p.events, SPEC.bytes);
    assert.ok(p.events.some((e) => e.loaded === 100_000), 'progress reported the resume point');
    assert.equal((await opfs.readJson(RECORD)).sha256, SPEC.sha256);
    assert.equal(opfs.open, 0);
  });

  test('a body that ends early without an error is resumed too', async () => {
    const opfs = new MemOpfs();
    const f = fakeFetch([ok(BYTES, { endAfter: 65_536 }), honourRange()]);
    const out = await ensureModel(SPEC, base(opfs, f));
    assert.deepEqual(out, BYTES);
    assert.equal(f.calls[1].range, 'bytes=65536-');
  });

  test('a server that answers the resume with 200 restarts the file from offset 0 and verifies', async () => {
    const opfs = new MemOpfs();
    const f = fakeFetch([ok(BYTES, { failAfter: 120_000 }), ignoreRange()]);
    const p = progressRecorder();
    const out = await ensureModel(SPEC, base(opfs, f, { onProgress: p.onProgress }));
    assert.deepEqual(out, BYTES);
    assert.equal(f.calls.length, 2);
    assert.equal(f.calls[1].range, 'bytes=120000-', 'the resume asked for a range');
    assert.equal(f.calls[1].res.status, 200);
    assert.deepEqual(opfs.bytesOf(FILE), BYTES, 'file is exactly the model, written from offset 0');
    assertMonotonic(p.events, SPEC.bytes);
    assert.equal(opfs.open, 0);
  });

  test('a SHA mismatch after a resumed download retries once from scratch, then deletes and throws ModelIntegrityError', async () => {
    const opfs = new MemOpfs();
    const bad = corrupt(BYTES);
    const f = fakeFetch([ok(BYTES, { failAfter: 50_000 }), honourRange(bad), ok(bad)]);
    const p = progressRecorder();
    await assert.rejects(ensureModel(SPEC, base(opfs, f, { onProgress: p.onProgress })), (e) => {
      assert.ok(e instanceof ModelIntegrityError);
      assert.equal(e.name, 'ModelIntegrityError');
      assert.equal(e.expected, SPEC.sha256);
      assert.equal(e.actual, createHash('sha256').update(bad).digest('hex'));
      return true;
    });
    assert.equal(f.calls.length, 3);
    assert.equal(f.calls[1].range, 'bytes=50000-');
    assert.equal(f.calls[2].range, null, 'the retry starts from scratch');
    assert.equal(await opfs.fileSize(FILE), null, 'file deleted');
    assert.equal(await opfs.readJson(RECORD), null, 'no record');
    assert.equal(await modelStatus(SPEC, { opfs }), 'missing');
    for (let i = 1; i < p.events.length; i++) assert.ok(p.events[i].loaded > p.events[i - 1].loaded, 'progress stays monotonic');
    assert.equal(opfs.open, 0);
  });

  test('the single from-scratch retry succeeds when the fresh bytes verify', async () => {
    const opfs = new MemOpfs();
    const f = fakeFetch([ok(BYTES, { failAfter: 50_000 }), honourRange(corrupt(BYTES)), ok()]);
    const out = await ensureModel(SPEC, base(opfs, f));
    assert.deepEqual(out, BYTES);
    assert.equal(f.calls.length, 3);
    assert.equal(f.calls[2].range, null);
    assert.equal(await modelStatus(SPEC, { opfs }), 'ready');
  });

  test('a SHA mismatch on a download that did not resume throws at once and deletes the file', async () => {
    const opfs = new MemOpfs();
    const f = fakeFetch([ok(corrupt(BYTES))]);
    await assert.rejects(ensureModel(SPEC, base(opfs, f)), ModelIntegrityError);
    assert.equal(f.calls.length, 1);
    assert.equal(await opfs.fileSize(FILE), null);
  });

  test('a 200 restart is not a resume: a mismatch after it does not retry', async () => {
    const opfs = new MemOpfs();
    const f = fakeFetch([ok(BYTES, { failAfter: 50_000 }), ignoreRange(corrupt(BYTES))]);
    await assert.rejects(ensureModel(SPEC, base(opfs, f)), ModelIntegrityError);
    assert.equal(f.calls.length, 2);
  });

  test('cache hit makes no fetch and does not re-hash', async () => {
    const opfs = new MemOpfs();
    await ensureModel(SPEC, base(opfs, fakeFetch([ok()])));
    const f = fakeFetch([never]);
    const p = progressRecorder();
    const out = await ensureModel(SPEC, base(opfs, f, { onProgress: p.onProgress }));
    assert.deepEqual(out, BYTES);
    assert.equal(f.calls.length, 0, 'no request');
    assert.equal(p.events.length, 0, 'no download progress');
    // The record is trusted: flipping a byte on disk behind its back is not noticed (no re-hash).
    const data = opfs.entry(FILE).data;
    data[10] ^= 1;
    const again = await ensureModel(SPEC, base(opfs, fakeFetch([never])));
    assert.equal(again[10], BYTES[10] ^ 1, 'served from OPFS without hashing');
    assert.equal(opfs.open, 0);
  });

  test('a cache hit reads with a read-only handle, so other readers may hold the file', async () => {
    const opfs = new MemOpfs();
    await ensureModel(SPEC, base(opfs, fakeFetch([ok()])));
    const other = await opfs.openSync(FILE, { mode: 'read-only' });
    try {
      assert.deepEqual(await ensureModel(SPEC, base(opfs, fakeFetch([never]))), BYTES);
    } finally {
      other.close();
    }
    assert.equal(opfs.open, 0);
  });

  test('a complete file without its record is hashed once, gets a record, and needs no request', async () => {
    const opfs = new MemOpfs();
    opfs.setFile(FILE, BYTES);
    const f = fakeFetch([never]);
    const out = await ensureModel(SPEC, base(opfs, f));
    assert.deepEqual(out, BYTES);
    assert.equal(f.calls.length, 0);
    assert.equal((await opfs.readJson(RECORD)).sha256, SPEC.sha256);
  });

  test('a complete but corrupt file without a record is downloaded again', async () => {
    const opfs = new MemOpfs();
    opfs.setFile(FILE, corrupt(BYTES));
    const f = fakeFetch([ok()]);
    assert.deepEqual(await ensureModel(SPEC, base(opfs, f)), BYTES);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].range, null);
  });

  test('a partial file left by an earlier session is resumed with Range', async () => {
    const opfs = new MemOpfs();
    opfs.setFile(FILE, BYTES.subarray(0, 77_777));
    assert.equal(await modelStatus(SPEC, { opfs }), 'partial');
    const f = fakeFetch([honourRange()]);
    const p = progressRecorder();
    assert.deepEqual(await ensureModel(SPEC, base(opfs, f, { onProgress: p.onProgress })), BYTES);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].range, 'bytes=77777-');
    assert.equal(p.events[0].loaded, 77_777, 'progress starts at the bytes already there');
    assertMonotonic(p.events, SPEC.bytes);
  });

  test('a stale record (different SHA) is dropped and the model downloaded', async () => {
    const opfs = new MemOpfs();
    opfs.setFile(FILE, corrupt(BYTES));
    await opfs.writeJson(RECORD, { sha256: '0'.repeat(64), bytes: SPEC.bytes, fetchedAt: new Date().toISOString(), url: URL_HF });
    const f = fakeFetch([ok()]);
    assert.deepEqual(await ensureModel(SPEC, base(opfs, f)), BYTES);
    assert.equal(f.calls.length, 1);
    assert.equal((await opfs.readJson(RECORD)).sha256, SPEC.sha256);
  });

  test(`network errors are retried at most ${MAX_RETRIES} times, keeping the partial file`, async () => {
    const opfs = new MemOpfs();
    const f = fakeFetch([ok(BYTES, { failAfter: 10_000 }), honourRange(BYTES, { failAfter: 10_000 })]);
    const p = progressRecorder();
    await assert.rejects(ensureModel(SPEC, base(opfs, f, { onProgress: p.onProgress })), (e) => {
      assert.equal(e.name, 'ModelFetchError');
      assert.ok(e instanceof ModelFetchError);
      return true;
    });
    assert.equal(f.calls.length, 1 + MAX_RETRIES);
    assert.deepEqual(f.calls.map((c) => c.range), [null, 'bytes=10000-', 'bytes=20000-', 'bytes=30000-']);
    assert.ok(warnings.some((w) => w.includes(`retry ${MAX_RETRIES}/${MAX_RETRIES}`)), 'retries are reported with console.warn');
    assert.equal(await opfs.fileSize(FILE), 40_000);
    assert.equal(await modelStatus(SPEC, { opfs }), 'partial');
    for (let i = 1; i < p.events.length; i++) assert.ok(p.events[i].loaded > p.events[i - 1].loaded);
    assert.equal(opfs.open, 0);
    // A later call resumes where the last one stopped.
    const f2 = fakeFetch([honourRange()]);
    assert.deepEqual(await ensureModel(SPEC, base(opfs, f2)), BYTES);
    assert.equal(f2.calls[0].range, 'bytes=40000-');
  });

  test('the retries count from zero again only when the file grew 1 MB beyond its highest size', async () => {
    const big = randomBytes(6_500_000, 11);
    const spec = { ...SPEC, bytes: big.length, sha256: createHash('sha256').update(big).digest('hex') };
    const step = { failAfter: 1_200_000, chunk: 1 << 16 };
    const opfs = new MemOpfs();
    const f = fakeFetch([ok(big, step), honourRange(big, step)]);
    assert.deepEqual(await ensureModel(spec, base(opfs, f)), big);
    assert.equal(f.calls.length, 6, 'five breaks, more than the retries in a row');
    // A server without Range starts at 0 each time and never gets beyond the first break.
    const again = fakeFetch([ignoreRange(big, step)]);
    await assert.rejects(ensureModel(spec, base(new MemOpfs(), again)), { name: 'ModelFetchError' });
    assert.equal(again.calls.length, 1 + MAX_RETRIES);
  });

  test('a device that is offline gets a minute to come back', async (t) => {
    const listeners = new Set();
    const saved = globalThis.addEventListener;
    globalThis.addEventListener = (type, fn) => { if (type === 'online') listeners.add(fn); };
    Object.defineProperty(globalThis.navigator, 'onLine', { value: false, configurable: true });
    t.after(() => {
      globalThis.addEventListener = saved;
      delete globalThis.navigator.onLine;
    });
    const f = fakeFetch([() => { throw new TypeError('Failed to fetch'); }, ok()]);
    const p = ensureModel(SPEC, base(new MemOpfs(), f));
    while (!listeners.size) await new Promise((r) => setTimeout(r, 1));
    assert.equal(f.calls.length, 1, 'no request while offline');
    for (const fn of listeners) fn();
    assert.deepEqual(await p, BYTES);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    listeners.clear();
    const g = fakeFetch([() => { throw new TypeError('Failed to fetch'); }]);
    const q = assert.rejects(ensureModel(SPEC, base(new MemOpfs(), g)), { name: 'ModelFetchError' });
    while (!listeners.size) await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(60000);
    await q;
    assert.equal(g.calls.length, 1);
  });

  for (const [how, write] of /** @type {const} */ ([
    ['an exception', () => { throw domError('disk full', 'QuotaExceededError'); }],
    ['an InvalidStateError', () => { throw domError('cannot write', 'InvalidStateError'); }],
    ['a short count', () => 1],
  ])) {
    test(`a full disk (${how}) ends the download at once and leaves the part`, async () => {
      const opfs = new MemOpfs();
      opfs.setFile(FILE, BYTES.subarray(0, 1000));
      const open = opfs.openSync.bind(opfs);
      let writes = 0;
      opfs.openSync = async (...a) => ({ ...await open(...a), write: () => { writes++; return write(); } });
      const f = fakeFetch([honourRange()]);
      await assert.rejects(ensureModel(SPEC, base(opfs, f)), { name: 'QuotaExceededError' });
      assert.deepEqual([f.calls.length, writes, opfs.open], [1, 1, 0]);
      assert.equal(await opfs.fileSize(FILE), 1000);
    });
  }

  test('the Mixer’s copy of the model is read after a hash check and never written', async () => {
    const opfs = new MemOpfs();
    const asked = [];
    let copy = BYTES;
    opfs.mixerCopy = async (name) => { asked.push(name); return copy && new Blob([copy]); };
    assert.deepEqual(await ensureModel(SPEC, base(opfs, never)), BYTES);
    assert.deepEqual(asked, [`fake-${SPEC.rev.slice(0, 12)}.onnx`]);
    assert.equal(opfs.files.size, 0, 'no second copy');
    copy = corrupt(BYTES);
    const f = fakeFetch([ok()]);
    assert.deepEqual(await ensureModel(SPEC, base(opfs, f)), BYTES);
    assert.equal(f.calls.length, 1);
  });

  test('missingModels names what a download has to bring', async () => {
    const opfs = new MemOpfs();
    assert.deepEqual(await missingModels(['htdemucs6s', 'beatthis'], { opfs }), ['htdemucs6s', 'beatthis']);
    opfs.mixerCopy = async () => ({ size: MODELS.htdemucs6s.bytes });
    assert.deepEqual(await missingModels(['htdemucs6s', 'beatthis'], { opfs }), ['beatthis']);
  });

  test('a rejected request (no response) counts as a network error', async () => {
    const opfs = new MemOpfs();
    const f = fakeFetch([() => { throw new TypeError('Failed to fetch'); }, ok()]);
    assert.deepEqual(await ensureModel(SPEC, base(opfs, f)), BYTES);
    assert.equal(f.calls.length, 2);
  });

  test('HTTP 404 fails at once with ModelFetchError', async () => {
    const opfs = new MemOpfs();
    const f = fakeFetch([() => new Response('not found', { status: 404 })]);
    await assert.rejects(ensureModel(SPEC, base(opfs, f)), (e) => e.name === 'ModelFetchError' && e.status === 404);
    assert.equal(f.calls.length, 1);
    assert.equal(opfs.open, 0);
  });

  test('HTTP 503 is retried', async () => {
    const opfs = new MemOpfs();
    const f = fakeFetch([() => new Response('busy', { status: 503 }), ok()]);
    assert.deepEqual(await ensureModel(SPEC, base(opfs, f)), BYTES);
    assert.equal(f.calls.length, 2);
  });

  test('a 206 that does not start at <have> is rejected unread and the file restarts from 0', async () => {
    const opfs = new MemOpfs();
    opfs.setFile(FILE, BYTES.subarray(0, 50_000));
    // Buggy server: answers `bytes=50000-` with the right length but the bytes from offset 0.
    const n = SPEC.bytes - 50_000;
    const f = fakeFetch([() => respond(BYTES.subarray(0, n), { status: 206, contentRange: `bytes 0-${n - 1}/${SPEC.bytes}` }), ok()]);
    assert.deepEqual(await ensureModel(SPEC, base(opfs, f)), BYTES);
    assert.equal(f.calls.length, 2);
    assert.equal(f.calls[0].range, 'bytes=50000-');
    assert.ok(f.calls[0].res.served.bytes <= 8192, `the bad 206 body was not consumed (${f.calls[0].res.served.bytes} bytes pulled)`);
    assert.equal(f.calls[1].range, null, 'restarted without Range');
  });

  test('a 206 whose length is not bytes − have is rejected unread (Content-Range unreadable, as under CORS)', async () => {
    const opfs = new MemOpfs();
    opfs.setFile(FILE, BYTES.subarray(0, 50_000));
    // No readable Content-Range; Content-Length says the whole file.
    let inner = null;
    const f = fakeFetch([() => {
      inner = respond(BYTES, { status: 200 });
      return new Response(inner.body, { status: 206, headers: { 'content-length': String(BYTES.length) } });
    }, ok()]);
    assert.deepEqual(await ensureModel(SPEC, base(opfs, f)), BYTES);
    assert.equal(f.calls.length, 2);
    assert.ok(inner.served.bytes <= 8192, `the bad 206 body was not consumed (${inner.served.bytes} bytes pulled)`);
    assert.equal(f.calls[1].range, null);
  });

  test('a 206 that runs past the end is cut off and the file restarts from 0', async () => {
    const opfs = new MemOpfs();
    opfs.setFile(FILE, BYTES.subarray(0, 50_000));
    // No Content-Range and no Content-Length: only the byte count can tell.
    let inner = null;
    const f = fakeFetch([() => {
      inner = respond(BYTES, { status: 200 });
      return new Response(inner.body, { status: 206 });
    }, ok()]);
    assert.deepEqual(await ensureModel(SPEC, base(opfs, f)), BYTES);
    assert.equal(f.calls.length, 2);
    assert.equal(f.calls[1].range, null);
    assert.ok(inner.served.bytes < SPEC.bytes, 'stopped reading the overlong body');
  });

  test('a 200 whose Content-Length differs from the registry fails without writing', async () => {
    const opfs = new MemOpfs();
    const f = fakeFetch([ok(BYTES.subarray(0, 1000))]);
    await assert.rejects(ensureModel(SPEC, base(opfs, f)), ModelFetchError);
  });

  test('abort keeps the partial file, and the next call resumes it', async () => {
    const opfs = new MemOpfs();
    const ac = new AbortController();
    const f = fakeFetch([ok()]);
    await assert.rejects(ensureModel(SPEC, base(opfs, f, {
      signal: ac.signal,
      onProgress: (loaded) => { if (loaded > 60_000) ac.abort(); },
    })), (e) => e.name === 'AbortError');
    const have = await opfs.fileSize(FILE);
    assert.ok(have > 60_000 && have < SPEC.bytes, `partial file of ${have} bytes kept`);
    assert.equal(opfs.open, 0);
    const f2 = fakeFetch([honourRange()]);
    assert.deepEqual(await ensureModel(SPEC, base(opfs, f2)), BYTES);
    assert.equal(f2.calls[0].range, `bytes=${have}-`);
  });

  test('an already aborted signal makes no request', async () => {
    const opfs = new MemOpfs();
    const f = fakeFetch([never]);
    await assert.rejects(ensureModel(SPEC, base(opfs, f, { signal: AbortSignal.abort() })), (e) => e.name === 'AbortError');
    assert.equal(f.calls.length, 0);
  });

  test('two concurrent calls for one model share one download', async () => {
    const opfs = new MemOpfs();
    const f = fakeFetch([ok()]);
    const [a, b] = await Promise.all([ensureModel(SPEC, base(opfs, f)), ensureModel(SPEC, base(opfs, f))]);
    assert.deepEqual(a, BYTES);
    assert.deepEqual(b, BYTES);
    assert.equal(f.calls.length, 1);
  });

  test('registry ids resolve; source local needs an origin', async () => {
    const opfs = new MemOpfs();
    const f = fakeFetch([() => new Response('x', { status: 404 })]);
    await assert.rejects(ensureModel('linkseg', base(opfs, f, { source: 'local', origin: 'http://localhost:9' })), ModelFetchError);
    assert.equal(f.calls[0].url, `http://localhost:9/_models/${MODELS.linkseg.repo}@${MODELS.linkseg.rev}/${MODELS.linkseg.file}`);
    await assert.rejects(ensureModel('nope', base(opfs, f)), TypeError);
  });

  test('deleteModel and modelStatus', async () => {
    const opfs = new MemOpfs();
    assert.equal(await modelStatus(SPEC, { opfs }), 'missing');
    await ensureModel(SPEC, base(opfs, fakeFetch([ok()])));
    assert.equal(await modelStatus(SPEC, { opfs }), 'ready');
    assert.equal(await deleteModel(SPEC, { opfs }), true);
    assert.equal(await modelStatus(SPEC, { opfs }), 'missing');
    assert.equal(await deleteModel(SPEC, { opfs }), false);
  });
});

// ------------------------------------------------------------------------------------------------
// pcm-file, hash and pure SongStore helpers (no browser needed)
// ------------------------------------------------------------------------------------------------

describe('pcm-file', () => {
  test('S16Writer out-of-order ranges and readS16Into restore within PCM_SCALE', async () => {
    const opfs = new MemOpfs();
    const frames = 44_100;
    const chans = [0, 1].map((c) => Float32Array.from({ length: frames }, (_, i) => 0.9 * Math.sin(2 * Math.PI * (220 + 110 * c) * i / 44_100)));
    const h = await opfs.openSync(['t.s16'], { create: true });
    const w = new S16Writer(h, frames, 2);
    assert.equal(h.getSize(), s16Bytes(frames, 2));
    for (const [a, b] of [[30_000, frames], [0, 12_345], [12_345, 30_000]]) {
      w.writeRange(a, chans.map((ch) => ch.subarray(a, b)), b - a);
    }
    h.close();
    const r = await opfs.openSync(['t.s16'], { mode: 'read-only' });
    const out = [new Float32Array(frames), new Float32Array(frames)];
    assert.equal(readS16Into(r, frames, out), frames);
    r.close();
    let maxErr = 0;
    for (let c = 0; c < 2; c++) for (let i = 0; i < frames; i++) maxErr = Math.max(maxErr, Math.abs(out[c][i] - chans[c][i]));
    assert.ok(maxErr <= PCM_SCALE / 2 + 1e-9, `max error ${maxErr} ≤ PCM_SCALE/2`);
    // planar layout: channel 1 starts at frames × 2 bytes
    const raw = new Int16Array(opfs.bytesOf(['t.s16']).buffer);
    assert.equal(raw[frames + 100], quantizeS16(chans[1][100]));
  });

  test('quantizeS16 clamps, rounds and maps NaN to 0', () => {
    assert.equal(quantizeS16(0), 0);
    assert.equal(quantizeS16(PCM_SCALE * 3.4), 3);
    assert.equal(quantizeS16(5), 32767);
    assert.equal(quantizeS16(-5), -32768);
    assert.equal(quantizeS16(NaN), 0);
    assert.equal(quantizeS16(2), 32767);
  });

  test('encodeS16/decodeS16 round trip, Int16 planes copied verbatim', () => {
    const f = [Float32Array.of(0, 0.5, -0.5, 1.99), Float32Array.of(0.1, -0.1, 0.25, -1.99)];
    const dec = decodeS16(encodeS16(f), 4, 2);
    for (let c = 0; c < 2; c++) for (let i = 0; i < 4; i++) assert.ok(Math.abs(dec[c][i] - f[c][i]) <= PCM_SCALE / 2 + 1e-9);
    const planes = [Int16Array.of(1, -2, 3), Int16Array.of(-32768, 32767, 0)];
    assert.deepEqual(new Int16Array(encodeS16(planes)), Int16Array.of(1, -2, 3, -32768, 32767, 0));
  });

  test('readS16Into refuses a short file and a partial range reads only that range', async () => {
    const opfs = new MemOpfs();
    opfs.setFile(['a.s16'], new Uint8Array(encodeS16([Int16Array.of(10, 20, 30, 40), Int16Array.of(-10, -20, -30, -40)])));
    const h = await opfs.openSync(['a.s16'], { mode: 'read-only' });
    const t = [new Float32Array(4), new Float32Array(4)];
    readS16Into(h, 4, t, { from: 1, to: 3 });
    assert.deepEqual([...t[0]].map((v) => Math.round(v / PCM_SCALE)), [0, 20, 30, 0]);
    assert.deepEqual([...t[1]].map((v) => Math.round(v / PCM_SCALE)), [0, -20, -30, 0]);
    assert.throws(() => readS16Into(h, 8, [new Float32Array(8), new Float32Array(8)]), RangeError);
    h.close();
  });

  test('F32Appender appends samples and zero gaps; readF32 reads them back', async () => {
    const opfs = new MemOpfs();
    const h = await opfs.openSync(['m.f32'], { create: true });
    const a = new F32Appender(h);
    a.append(Float32Array.of(1, 2, 3));
    a.appendZeros(2);
    a.append(Float32Array.of(4, 5, 6, 7), 2);
    assert.equal(a.frames, 7);
    assert.deepEqual([...readF32(h)], [1, 2, 3, 0, 0, 4, 5]);
    assert.deepEqual([...readF32(h, { from: 5, to: 7 })], [4, 5]);
    h.close();
    const h2 = await opfs.openSync(['m.f32']);
    const b = new F32Appender(h2, { truncate: false });
    assert.equal(b.frames, 7, 'continues after existing samples');
    h2.close();
  });
});

describe('hash and song-store helpers', () => {
  test('sha256Hex matches node:crypto, also for a SharedArrayBuffer view', async () => {
    const data = randomBytes(4097, 3);
    const want = createHash('sha256').update(data).digest('hex');
    assert.equal(await sha256Hex(data), want);
    assert.equal(await sha256Hex(data.buffer), want);
    const shared = new Uint8Array(new SharedArrayBuffer(data.length));
    shared.set(data);
    assert.equal(await sha256Hex(shared), want);
    assert.equal(await sha256Hex(new Uint8Array(0)), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });

  test('mergeDeep merges objects, replaces arrays, deletes undefined keys', () => {
    const a = { x: 1, o: { p: 1, q: 2 }, arr: [1, 2], n: null };
    const m = mergeDeep(a, { o: { q: 3, r: 4 }, arr: [9], n: { k: 1 }, x: undefined });
    assert.deepEqual(m, { o: { p: 1, q: 3, r: 4 }, arr: [9], n: { k: 1 } });
    assert.deepEqual(a, { x: 1, o: { p: 1, q: 2 }, arr: [1, 2], n: null }, 'input untouched');
    assert.deepEqual(mergeDeep({ a: 1 }, { a: undefined, b: 2 }, { undefinedDeletes: false }), { a: 1, b: 2 });
  });

  test('defaultManifest is valid and paths follow §4.2', () => {
    const songId = 'ab'.repeat(32);
    const m = defaultManifest({ songId, fileName: 'My Song.flac', fileSize: 10, fileType: 'audio/flac', frames: 441_000 }, new Date(0).toISOString());
    assert.deepEqual(validateManifest(m), []);
    assert.equal(m.title, 'My Song');
    assert.equal(m.durationS, 10);
    const p = songPaths(songId);
    assert.deepEqual(p.mix, ['songs', songId, 'mix.s16']);
    assert.deepEqual(p.stem('htdemucs6s', 'guitar'), ['songs', songId, 'stems', 'htdemucs6s', 'guitar.s16']);
    assert.deepEqual(Object.keys(p.stems('scnet4')), ['drums', 'bass', 'other', 'vocals']);
    assert.deepEqual(p.analysis, ['songs', songId, 'analysis', 'a1', 'analysis.json']);
    assert.deepEqual(p.followerRef(44100, 'htdemucs6s', 'guitar'), ['songs', songId, 'analysis', 'a1', `follower-44100-f${FEATURE_VERSION}-htdemucs6s-guitar.bin`]);
    assert.deepEqual(p.file('stems/htdemucs6s/bass.s16'), ['songs', songId, 'stems', 'htdemucs6s', 'bass.s16']);
    assert.throws(() => p.file('../x'), TypeError);
    assert.throws(() => p.stem('scnet4', 'guitar'), TypeError);
    assert.throws(() => songPaths('../etc'), TypeError);
  });

  test('followerRef paths name the stem; an absent one, or one the model lacks, throws', () => {
    const songId = 'cd'.repeat(32);
    const p = songPaths(songId);
    const dir = ['songs', songId, 'analysis', 'a1'];
    assert.deepEqual(p.followerRef(44100, 'scnet4', 'other'), [...dir, 'follower-44100-f2-scnet4-other.bin']);
    assert.deepEqual(p.followerRef(44100, 'htdemucs6s', 'bass'), [...dir, 'follower-44100-f2-htdemucs6s-bass.bin']);
    // a manifest entry's file resolves to the same path
    assert.deepEqual(p.file(`analysis/a1/${followerRefFile(44100, 'htdemucs6s', 'bass')}`), p.followerRef(44100, 'htdemucs6s', 'bass'));
    assert.throws(() => p.followerRef(44100, 'htdemucs6s'), RangeError);
    assert.throws(() => p.followerRef(44100, 'scnet4', 'guitar'), RangeError);
    assert.throws(() => p.followerRef(44100, 'htdemucs6s', 'keys'), RangeError);
    assert.throws(() => p.followerRef(44100, 'beatthis', 'guitar'), TypeError);
  });

  test('a song with another manifest schema does not open, is listed with its size, and can be deleted or imported again', async () => {
    /** @type {Map<string, string>} */
    const files = new Map();
    const key = (/** @type {string[]} */ p) => p.join('/');
    const under = (/** @type {string[]} */ p) => [...files.keys()].filter((f) => f.startsWith(`${key(p)}/`));
    const opfs = {
      async readJson(/** @type {string[]} */ p) { const v = files.get(key(p)); return v === undefined ? null : JSON.parse(v); },
      async writeJson(/** @type {string[]} */ p, /** @type {any} */ obj) { files.set(key(p), JSON.stringify(obj)); },
      async exists(/** @type {string[]} */ p) { return files.has(key(p)); },
      async list(/** @type {string[]} */ p) { return [...new Set(under(p).map((f) => f.split('/')[p.length]))].map((name) => ({ name, kind: 'directory' })); },
      async dirSize(/** @type {string[]} */ p) { return under(p).length * 1000; },
      async remove(/** @type {string[]} */ p) { const own = under(p); for (const f of own) files.delete(f); return own.length > 0; },
    };
    const songId = '12'.repeat(32);
    const init = { songId, fileName: 'song.wav', fileSize: 10, fileType: 'audio/wav', frames: 441_000 };
    const other = { ...defaultManifest(init, new Date(0).toISOString()), schema: 1 };
    const store = async () => {
      files.set(`songs/${songId}/manifest.json`, JSON.stringify(other));
      files.set(`songs/${songId}/mix.s16`, 'x');
      return new SongStore({ opfs: /** @type {any} */ (opfs) });
    };
    const warn = console.warn;
    console.warn = () => {};
    try {
      const songs = await store();
      assert.equal(await songs.get(songId), null);
      assert.equal(await songs.loadAnalysis(songId), null);
      await assert.rejects(songs.patch(songId, { title: 'x' }), { name: 'NotFoundError' });
      assert.deepEqual((await songs.list()).map((r) => [r.songId, r.bytes, r.status]), [[songId, 2000, 'failed']]);
      assert.deepEqual(await songs.delete(songId), { ok: true, existed: true });
      assert.deepEqual([await songs.list(), files.size], [[], 0]);
      const again = await store();
      await again.create(init, { replace: true });
      assert.equal((await again.get(songId))?.title, 'song');
    } finally {
      console.warn = warn;
    }
  });

  test('a saved mix’s part survives separating the song again with another model', async () => {
    // a re-import keeps `user` and patches the new model in (pipeline.js model stage); SongStore.patch validates
    // the merged manifest, so a mixPart the new model lacks must not make that patch, or any retry, fail
    /** @type {Map<string, string>} */
    const files = new Map();
    const key = (/** @type {string[]} */ p) => p.join('/');
    const opfs = {
      async readJson(/** @type {string[]} */ p) { const v = files.get(key(p)); return v === undefined ? null : JSON.parse(v); },
      async writeJson(/** @type {string[]} */ p, /** @type {any} */ obj) { files.set(key(p), JSON.stringify(obj)); },
      async exists(/** @type {string[]} */ p) { return files.has(key(p)); },
    };
    const songs = new SongStore({ opfs: /** @type {any} */ (opfs) });
    const songId = 'ef'.repeat(32);
    const done = (/** @type {'htdemucs6s'|'scnet4'} */ modelId) => ({
      status: 'done', modelId, modelSha256: MODELS[modelId].sha256, backend: 'wasm',
      stems: stemsForModel(modelId).map((name) => ({ name, file: `stems/${modelId}/${name}.s16` })),
      segmentsDone: 1, segments: 1, seconds: 1, rtf: 0.1,
    });
    await songs.create({ songId, fileName: 'song.wav', fileSize: 10, fileType: 'audio/wav', frames: 441_000, separation: done('htdemucs6s') });
    // a keys player's mix saved on HTDemucs: the piano stem is the part
    await songs.patch(songId, { user: { mix: { piano: { mute: true, solo: false, volDb: -12 }, other: { mute: false, solo: false, volDb: 0 } }, mixPart: 'piano' } });
    await songs.patch(songId, { separation: { status: 'running', modelId: 'scnet4', modelSha256: MODELS.scnet4.sha256, backend: 'wasm',
      error: undefined, stems: [], segmentsDone: 0, segments: 0, seconds: null, rtf: null } });
    const m = await songs.patch(songId, { separation: done('scnet4') });
    assert.equal(m.separation.modelId, 'scnet4');
    assert.equal(m.user.mixPart, 'piano', 'the part the mix was saved for is kept');
    assert.deepEqual(validateManifest(m), []);
    await assert.rejects(songs.patch(songId, { user: { mixPart: 'keys' } }), (e) => e.name === 'TypeError' && /user\.mixPart/.test(e.message),
      'an instrument id is still no stem');
  });

  test('analysisProblems accepts the fixture and rejects a foreign model SHA or stems model', async () => {
    const { readFileSync } = await import('node:fs');
    const a = JSON.parse(readFileSync(path.join(ROOT, 'test/fixtures/analysis-basic.json'), 'utf8'));
    const m = { songId: a.songId, separation: { modelId: 'htdemucs6s' } };
    assert.deepEqual(analysisProblems(a, m), []);
    assert.ok(analysisProblems({ ...a, inputs: { ...a.inputs, models: { ...a.inputs.models, beatthis: '0'.repeat(64) } } }, m).length >= 1);
    assert.ok(analysisProblems(a, { songId: a.songId, separation: { modelId: 'scnet4' } }).length >= 1);
    assert.ok(analysisProblems({ ...a, version: 99 }, m).length >= 1);
  });

  test('opfs.segments rejects escapes', () => {
    assert.deepEqual(segments('a/b//c'), ['a', 'b', 'c']);
    for (const bad of [['..'], ['a', '.'], ['a/b'], ['a\\b'], [''], 'a/../b']) assert.throws(() => segments(bad), TypeError);
  });

  test('storage modules import in Node with browser globals trapped', () => {
    const traps = ['window', 'document', 'navigator', 'localStorage', 'AudioContext', 'Worker', 'indexedDB']
      .map((g) => `Object.defineProperty(globalThis, ${JSON.stringify(g)}, { get() { throw new Error('touched ${g} at import'); }, configurable: true });`)
      .join('\n');
    const mods = ['opfs.js', 'pcm-file.js', 'hash.js', 'model-cache.js', 'song-store.js']
      .map((m) => `await import(${JSON.stringify(new URL(`../../js/storage/${m}`, import.meta.url).href)});`).join('\n');
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', `${traps}\n${mods}\nprocess.stdout.write('ok');`], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, 'ok');
  });
});

// ------------------------------------------------------------------------------------------------
// opfs.js against a small file system
// ------------------------------------------------------------------------------------------------

/** One directory of an origin private file system, with exclusive sync access handles as WebKit has them. */
class MemDir {
  constructor() {
    this.kind = 'directory';
    /** @type {Map<string, any>} */ this.map = new Map();
  }

  async getDirectoryHandle(name, { create = false } = {}) {
    if (!this.map.has(name)) {
      if (!create) throw domError(name, 'NotFoundError');
      this.map.set(name, new MemDir());
    }
    return this.map.get(name);
  }

  async getFileHandle(name, { create = false } = {}) {
    if (!this.map.has(name)) {
      if (!create) throw domError(name, 'NotFoundError');
      this.map.set(name, new MemFile(name, this));
    }
    return this.map.get(name);
  }

  async removeEntry(name) { if (!this.map.delete(name)) throw domError(name, 'NotFoundError'); }

  async* entries() { yield* [...this.map]; }
}

class MemFile {
  constructor(name, parent) {
    Object.assign(this, { kind: 'file', name, parent, bytes: new Uint8Array(0), lastModified: Date.now(), open: false, writes: 0 });
    /** @type {((block: Uint8Array) => number)|null} */ this.fault = MemFile.fault;
  }

  async getFile() { return Object.assign(new Blob([this.bytes]), { lastModified: this.lastModified }); }

  async createSyncAccessHandle() {
    if (this.open) throw domError('busy', 'InvalidStateError');
    this.open = true;
    return {
      getSize: () => this.bytes.length,
      truncate: (n) => { this.bytes = this.bytes.slice(0, n); },
      write: (block, { at }) => {
        MemFile.written.push(block.length);
        if (this.fault) return this.fault(block);
        const next = new Uint8Array(Math.max(this.bytes.length, at + block.length));
        next.set(this.bytes);
        next.set(block, at);
        this.bytes = next;
        return block.length;
      },
      flush: () => {},
      close: () => { this.open = false; },
    };
  }

  async move(parent, name) {
    this.parent.map.delete(this.name);
    parent.map.set(name, this);
    Object.assign(this, { parent, name });
  }
}
MemFile.fault = null;
MemFile.written = [];

describe('opfs.js', () => {
  const disk = new MemDir();
  Object.defineProperty(globalThis.navigator, 'storage', { value: { getDirectory: async () => disk }, configurable: true });
  const at = async (...names) => {
    let d = await (await disk.getDirectoryHandle('session')).getDirectoryHandle('v1');
    for (const n of names.slice(0, -1)) d = await d.getDirectoryHandle(n);
    return d.map.get(names.at(-1));
  };

  test('writeSync writes a buffer or a Blob in blocks and leaves no .tmp file', async () => {
    const data = randomBytes(9 << 20, 3);
    for (const [name, source] of [['buffer', data.slice().buffer], ['blob', new Blob([data])]]) {
      MemFile.written = [];
      assert.equal(await writeSync(['songs', 'a', name], source), data.length);
      assert.deepEqual(MemFile.written, [4 << 20, 4 << 20, 1 << 20]);
      assert.deepEqual((await at('songs', 'a', name)).bytes, data);
    }
    assert.deepEqual([...(await at('songs', 'a')).map.keys()], ['buffer', 'blob']);
  });

  test('writeFile of a worker takes the same way above 1 MB', async (t) => {
    globalThis.FileSystemFileHandle = MemFile; // MemFile has no createWritable()
    t.after(() => { delete globalThis.FileSystemFileHandle; });
    const data = randomBytes((1 << 20) + 1, 4);
    await writeFile(['songs', 'a', 'large'], data.slice().buffer);
    assert.deepEqual((await at('songs', 'a', 'large')).bytes, data);
    await assert.rejects(writeFile(['songs', 'a', 'small'], new ArrayBuffer(1 << 20)), /createWritable/);
  });

  test('two writes of one path run one after the other', async () => {
    const ends = await Promise.all([1, 2, 3].map((n) => writeSync(['songs', 'b', 'mix.s16'], new Uint8Array(n * 1000).fill(n).buffer)));
    assert.deepEqual(ends, [1000, 2000, 3000]);
    assert.deepEqual((await at('songs', 'b', 'mix.s16')).bytes, new Uint8Array(3000).fill(3));
  });

  for (const [how, fault] of /** @type {const} */ ([
    ['QuotaExceededError', () => { throw domError('full', 'QuotaExceededError'); }],
    ['InvalidStateError', () => { throw domError('failed', 'InvalidStateError'); }],
    ['short count', () => 5],
  ])) {
    test(`a full disk (${how}) is reported by one name, written once, and the old file stays`, async (t) => {
      await writeSync(['songs', 'c', how], new Uint8Array(10).fill(7).buffer);
      MemFile.fault = fault;
      MemFile.written = [];
      t.after(() => { MemFile.fault = null; });
      await assert.rejects(writeSync(['songs', 'c', how], new Uint8Array(50).buffer), { name: 'QuotaExceededError' });
      assert.deepEqual(MemFile.written, [50]);
      assert.deepEqual((await at('songs', 'c', how)).bytes, new Uint8Array(10).fill(7));
      assert.equal(await at('songs', 'c', `${how}.tmp`), undefined);
    });
  }

  test('a file that is open elsewhere is tried again, for a while', async () => {
    await writeSync(['songs', 'd', 'x'], new Uint8Array(4).buffer);
    const first = await openSync(['songs', 'd', 'x']);
    await assert.rejects(openSync(['songs', 'd', 'x'], { waitMs: 0 }), { name: 'InvalidStateError' });
    const second = openSync(['songs', 'd', 'x'], { mode: 'read-only' });
    setTimeout(() => first.close(), 150);
    (await second).close();
  });

  test('without sync access handles the old way writes the file', async (t) => {
    const make = MemFile.prototype.createSyncAccessHandle;
    delete MemFile.prototype.createSyncAccessHandle;
    MemFile.prototype.createWritable = async function createWritable() {
      return { write: async (data) => { this.bytes = new Uint8Array(await new Blob([data]).arrayBuffer()); }, close: async () => {}, abort: async () => {} };
    };
    t.after(() => {
      MemFile.prototype.createSyncAccessHandle = make;
      delete MemFile.prototype.createWritable;
    });
    assert.equal(await writeSync(['songs', 'e', 'y'], new Uint8Array(6).fill(2).buffer), 6);
    assert.deepEqual((await at('songs', 'e', 'y')).bytes, new Uint8Array(6).fill(2));
    await writeFile(['songs', 'e', 'z'], 'text');
    assert.equal((await at('songs', 'e', 'z')).bytes.length, 4);
  });

  test('removeLeftovers takes old .tmp files and exports, and nothing that this page wrote', async () => {
    const old = performance.timeOrigin - 1000;
    for (const p of [['songs', 'f', 'mix.s16.tmp'], ['songs', 'f', 'mix.s16'], ['export', 'x.zip'], ['export', 'y.zip'], ['songs', 'f', 'new.tmp']]) {
      await writeSync(p, new Uint8Array(3).buffer);
      if (p.at(-1) !== 'new.tmp' && p.at(-1) !== 'y.zip') (await at(...p)).lastModified = old;
    }
    await removeLeftovers();
    assert.deepEqual([...(await at('songs', 'f')).map.keys()], ['mix.s16', 'new.tmp']);
    assert.deepEqual([...(await at('export')).map.keys()], ['y.zip']);
  });
});
