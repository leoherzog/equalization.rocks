// Follower worker (ARCHITECTURE.md §2.11, §3.4): drains the capture SlotRing every 10 ms, feeds the
// live front end and the Follower, posts `fol/update` per frame and `fol/level` at 10 Hz, records
// takes (mic.f32, back.f32 and a follower-state snapshot) and replays them offline with their control
// log. Created once per page (`getWorker('follower')`); the live front end is created at `fol/init`
// and fed every captured frame from then on, IDLE included.

import { serveRpc } from '../js/util/rpc.js';
import { OP, EVT, FOL_DIAG } from '../js/contracts/messages.js';
import { SlotRingReader } from '../js/contracts/sab-layouts.js';
import { Follower, LiveFrontEnd, FOLLOW, encodeSnapshot, decodeSnapshot } from '../js/follow/follower.js';
import { FPS } from '../js/follow/features.js';
import { decodeRef } from '../js/follow/reference.js';
import { estimateBleedGain, residualFloorDb } from '../js/follow/gate.js';
import { readFile, openSync, exists } from '../js/storage/opfs.js';
import { F32Appender, readF32 } from '../js/storage/pcm-file.js';

/** @typedef {import('../js/contracts/types.js').FollowerUpdate} FollowerUpdate */
/** @typedef {import('../js/contracts/types.js').RefFeatures} RefFeatures */

/** Drain interval of the capture ring. */
const DRAIN_MS = 10;
/** Gaps up to this long are fed as zeros; a longer one restarts the front end at the new position. */
const MAX_GAP_S = 600;
/** Default file names inside a take directory. */
const TAKE_FILES = Object.freeze({ mic: 'mic.f32', back: 'back.f32', state: 'follower-state.bin' });

const state = {
  sr: 44100,
  /** @type {LiveFrontEnd|null} */
  frontEnd: null,
  /** @type {SlotRingReader|null} */
  reader: null,
  /** @type {ReturnType<typeof setInterval>|null} */
  timer: null,
  /** @type {Follower|null} */
  follower: null,
  /** @type {RefFeatures|null} */
  ref: null,
  /** @type {object|null} */
  grid: null,
  lastDropped: 0,
  levelCount: 0,
  /** @type {Float32Array} */
  live: new Float32Array(128),
  /** @type {Float32Array} */
  back: new Float32Array(128),
  /** @type {Float32Array} */
  zeros: new Float32Array(0),
  /** Recording in progress. @type {null | {takeId: string, mic: F32Appender, back: F32Appender, handles: any[],
   *  firstFrame: number|null, frames: number, gaps: [number, number][], logStart: number, statePath: string[]|null,
   *  error: Error|null}}
   *  gaps are [context frame, frames] */
  rec: null,
  /** A recording that failed, kept until the stopping `fol/record` call reports it. @type {any} */
  failedRec: null,
  /** Pending fol/estimate-bleed collection. @type {null | {need: number, El: Float32Array[], Eb: Float32Array[], done: (v: any) => void}} */
  bleed: null,
};

const server = serveRpc(self, {
  [OP.FOL_INIT]: init,
  [OP.FOL_LOAD]: load,
  [OP.FOL_CONFIGURE]: (/** @type {any} */ a) => { needFollower('fol/configure').configure(a); return {}; },
  [OP.FOL_START]: (/** @type {any} */ a) => { needFollower('fol/start').start(a); return {}; },
  [OP.FOL_TIMEMAP]: (/** @type {any} */ a) => { needFollower('fol/timemap').timemap({ runId: a.runId, segs: a.segs }); return {}; },
  [OP.FOL_TEMPO]: (/** @type {any} */ a) => { needFollower('fol/tempo').tempo(a.kappaHat); return {}; },
  [OP.FOL_EDGE]: (/** @type {any} */ a) => { needFollower('fol/edge').edge(a.edge); return {}; },
  [OP.FOL_STOP]: () => { state.follower?.stop(); return {}; },
  [OP.FOL_RECORD]: record,
  [OP.FOL_ESTIMATE_BLEED]: estimateBleed,
  [OP.FOL_REPLAY]: replay,
});

/** @param {string} op */
function needFollower(op) {
  if (!state.follower) throw new Error(`${op}: no follower reference loaded (fol/load first)`);
  return state.follower;
}

/**
 * fol/init: create the live front end and start draining the ring.
 * @param {{ring: import('../js/contracts/types.js').SlotRingSabs, sampleRate: number}} args
 */
function init({ ring, sampleRate }) {
  if (state.rec) throw new Error('fol/init: a take is recording');
  if (state.timer !== null) clearInterval(state.timer);
  state.sr = sampleRate;
  state.reader = new SlotRingReader(ring);
  state.lastDropped = state.reader.dropped;
  state.frontEnd = makeFrontEnd(sampleRate);
  // A follower built on the old front end is rebuilt on the new one (IDLE).
  if (state.ref && state.grid) state.follower = new Follower({ ref: state.ref, grid: state.grid, sr: sampleRate, frontEnd: state.frontEnd });
  state.timer = setInterval(drain, DRAIN_MS);
  return {};
}

/** @param {number} sr */
function makeFrontEnd(sr) {
  const fe = new LiveFrontEnd({ sr });
  fe.observer = observe;
  return fe;
}

/**
 * fol/load: read and decode the reference, build the follower on the live front end (which takes the
 * reference's follower profile). `refBuffer` (an ArrayBuffer of the `.bin`) may replace `refPath` (tests, the bench).
 * Returns the reference's frame count and dimension and its follower profile's id.
 * @param {{refPath?: string[], refBuffer?: ArrayBuffer, grid: object}} args
 */
async function load({ refPath, refBuffer, grid }) {
  if (!state.frontEnd) throw new Error('fol/load: fol/init first');
  // A take's control log and state snapshot belong to one follower: no new follower while recording.
  if (state.rec) throw new Error('fol/load: a take is recording (stop it with fol/record first)');
  const buf = refBuffer ?? (refPath ? await readFile(refPath) : null);
  if (!buf) throw new Error('fol/load: refPath or refBuffer required');
  const ref = decodeRef(buf);
  if (/** @type {any} */ (ref.meta).sr !== state.sr) throw new RangeError(`fol/load: reference is for ${/** @type {any} */ (ref.meta).sr} Hz, capture runs at ${state.sr} Hz`);
  if (state.rec) throw new Error('fol/load: a take is recording (stop it with fol/record first)');
  state.ref = ref;
  state.grid = grid;
  state.follower = new Follower({ ref, grid, sr: state.sr, frontEnd: state.frontEnd });
  return { nRef: ref.nRef, D: ref.D, profile: state.follower.profile.id };
}

// ---- live path ------------------------------------------------------------------------------------

/** Drain the capture ring: de-interleave, fill gaps with zeros, feed, post. */
function drain() {
  const reader = state.reader;
  const fe = state.frontEnd;
  if (!reader || !fe) return;
  try {
    reader.drain((frame0, x, n) => {
      if (state.live.length < n) {
        state.live = new Float32Array(n);
        state.back = new Float32Array(n);
      }
      const live = state.live;
      const back = state.back;
      for (let k = 0; k < n; k++) {
        live[k] = x[2 * k];
        back[k] = x[2 * k + 1];
      }
      let from = 0;
      const exp = /** @type {LiveFrontEnd} */ (state.frontEnd).expected;
      if (exp !== null && frame0 !== exp) {
        if (frame0 > exp) gap(exp, frame0 - exp);
        else from = Math.min(n, exp - frame0); // overlap: already seen
      }
      if (from < n) feed(frame0 + from, live.subarray(from, n), back.subarray(from, n));
    });
  } finally {
    const dropped = reader.dropped;
    if (dropped !== state.lastDropped) {
      server.emit(EVT.FOL_DIAG, { kind: FOL_DIAG.OVERFLOW, dropped, newly: dropped - state.lastDropped });
      state.lastDropped = dropped;
    }
    // The control log only matters while a take records.
    if (!state.rec && state.follower) state.follower.controlLog.length = 0;
  }
}

/**
 * A capture gap: fed as zeros (frame indices stay on the context-frame grid), recorded as zeros and
 * listed; reported as `fol/diag {kind: 'gap'}`.
 * @param {number} frame first missing context frame
 * @param {number} n missing frames
 */
function gap(frame, n) {
  server.emit(EVT.FOL_DIAG, { kind: FOL_DIAG.GAP, frame, n });
  if (n > MAX_GAP_S * state.sr) {
    console.warn(`follower: ${n} missing frames; restarting the live front end`);
    if (state.rec) failRecording(new Error(`capture gap of ${n} frames while recording`));
    state.frontEnd = makeFrontEnd(state.sr);
    if (state.ref && state.grid) state.follower = new Follower({ ref: state.ref, grid: state.grid, sr: state.sr, frontEnd: state.frontEnd });
    return;
  }
  if (state.zeros.length < state.sr) state.zeros = new Float32Array(state.sr);
  for (let done = 0; done < n;) {
    const m = Math.min(state.zeros.length, n - done);
    feed(frame + done, state.zeros.subarray(0, m), state.zeros.subarray(0, m), true);
    done += m;
  }
}

/**
 * Feed contiguous samples to the follower (or the bare front end) and the recorder.
 * @param {number} frame0
 * @param {Float32Array} live
 * @param {Float32Array} back
 * @param {boolean} [isGap]
 */
function feed(frame0, live, back, isGap = false) {
  const rec = state.rec;
  if (rec) {
    if (rec.firstFrame === null) rec.firstFrame = frame0;
    if (isGap) {
      const last = rec.gaps[rec.gaps.length - 1];
      if (last && last[0] + last[1] === frame0) last[1] += live.length;
      else rec.gaps.push([frame0, live.length]);
    }
    try {
      rec.mic.append(live);
      rec.back.append(back);
      rec.frames += live.length;
    } catch (err) {
      failRecording(err);
    }
  }
  const f = state.follower;
  if (f) {
    const ups = f.push(frame0, live, back);
    for (const u of ups) server.emit(EVT.FOL_UPDATE, u);
    if (f.diag.length) {
      for (const d of f.diag) server.emit(EVT.FOL_DIAG, d);
      f.diag.length = 0;
    }
  } else {
    /** @type {LiveFrontEnd} */ (state.frontEnd).push(frame0, live, back);
  }
}

/**
 * End a recording that cannot continue (a write failed, or a gap too long to fill): close its files and
 * keep it so that the stopping `fol/record` call reports the error.
 * @param {unknown} err
 */
function failRecording(err) {
  const rec = state.rec;
  if (!rec) return;
  state.rec = null;
  rec.error = err instanceof Error ? err : new Error(String(err));
  for (const h of rec.handles) {
    try { h.close(); } catch { /* already closed */ }
  }
  state.failedRec = rec;
  console.warn('follower: recording stopped:', rec.error.message);
}

/**
 * Per-frame observer on the live front end: `fol/level` at 10 Hz, gate bleed diagnostics, and the
 * `fol/estimate-bleed` collector.
 * @param {import('../js/follow/follower.js').FrontEndFrame} r
 */
function observe(r) {
  if (++state.levelCount >= FOLLOW.levelEvery) {
    state.levelCount = 0;
    const lv = /** @type {LiveFrontEnd} */ (state.frontEnd).level();
    if (lv) server.emit(EVT.FOL_LEVEL, lv);
  }
  if (r.gate.bleedDiag) server.emit(EVT.FOL_DIAG, { kind: FOL_DIAG.BLEED, frame: r.frame, ...r.gate.bleedDiag });
  const b = state.bleed;
  if (b) {
    b.El.push(r.E);
    b.Eb.push(r.Eback);
    if (b.El.length >= b.need) {
      state.bleed = null;
      b.done(null);
    }
  }
}

// ---- takes ----------------------------------------------------------------------------------------

/**
 * Resolve a take's file paths: `{mic, back, state}` given explicitly, or `{dir}` + the default names.
 * @param {any} paths
 * @returns {{mic: string[], back: string[], state: string[]|null}}
 */
function takePaths(paths) {
  if (!paths) throw new Error('take paths required');
  const dir = paths.dir ?? null;
  const at = (/** @type {string} */ k) => paths[k] ?? (dir ? [...dir, /** @type {any} */ (TAKE_FILES)[k]] : null);
  const mic = at('mic');
  const back = at('back');
  if (!mic || !back) throw new Error('take paths need mic and back (or dir)');
  return { mic, back, state: at('state') };
}

/**
 * fol/record: start (`takeId` set) or stop (`takeId` null) appending the capture to mic.f32/back.f32.
 * Start writes a snapshot of the follower's whole state (front end included) to the take's state
 * file, so a replay that restores it reproduces the live updates exactly; the take's control log is
 * the follower's log from then on.
 * @param {{takeId: string|null, paths?: any}} args
 */
async function record({ takeId, paths }) {
  if (takeId === null || takeId === undefined) {
    const rec = state.rec ?? state.failedRec;
    if (!rec) throw new Error('fol/record: not recording');
    state.rec = null;
    state.failedRec = null;
    if (rec.error) throw rec.error;
    try {
      for (const h of rec.handles) h.flush();
    } finally {
      for (const h of rec.handles) h.close();
    }
    const control = state.follower ? state.follower.controlLog.slice(rec.logStart) : [];
    return { firstFrame: rec.firstFrame ?? 0, frames: rec.frames, gaps: rec.gaps, control, stateFile: rec.statePath };
  }
  if (state.rec) throw new Error('fol/record: already recording');
  const f = needFollower('fol/record');
  const p = takePaths(paths);
  state.failedRec = null;
  /** @type {any[]} */
  const handles = [];
  /** @type {any} */
  let hs = null;
  try {
    handles.push(await openSync(p.mic, { create: true }));
    handles.push(await openSync(p.back, { create: true }));
    if (p.state) hs = await openSync(p.state, { create: true });
  } catch (err) {
    for (const h of handles) h.close();
    hs?.close();
    throw err;
  }
  // From here on synchronous: no drain runs between the snapshot and the first recorded sample.
  if (state.rec) {
    for (const h of handles) h.close();
    hs?.close();
    throw new Error('fol/record: already recording');
  }
  const firstFrame = /** @type {LiveFrontEnd} */ (state.frontEnd).expected;
  try {
    if (hs) {
      const bytes = encodeSnapshot(f.snapshot(firstFrame ?? undefined));
      hs.truncate(0);
      hs.write(new Uint8Array(bytes), { at: 0 });
      hs.flush();
    }
  } catch (err) {
    for (const h of handles) h.close();
    throw err;
  } finally {
    hs?.close();
  }
  f.controlLog.length = 0;
  state.rec = { takeId, mic: new F32Appender(handles[0]), back: new F32Appender(handles[1]), handles, firstFrame, frames: 0, gaps: [], logStart: 0, statePath: p.state, error: null };
  return {};
}

/**
 * fol/estimate-bleed: G and the noise floor from the next `seconds` of capture [GF §3.1].
 * @param {{seconds?: number, rtFrames?: number}} args
 * @param {{signal: AbortSignal}} ctx
 */
async function estimateBleed({ seconds = 5, rtFrames = 0 }, { signal }) {
  if (!state.frontEnd) throw new Error('fol/estimate-bleed: fol/init first');
  if (state.bleed) throw new Error('fol/estimate-bleed: already running');
  /** @type {{need: number, El: Float32Array[], Eb: Float32Array[], done: (v: any) => void}} */
  const job = { need: Math.max(2, Math.round(seconds * FPS)), El: [], Eb: [], done: () => {} };
  await new Promise((resolve, reject) => {
    job.done = resolve;
    state.bleed = job;
    signal.addEventListener('abort', () => {
      if (state.bleed === job) state.bleed = null;
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    }, { once: true });
  });
  const dRt = Math.round((rtFrames / state.sr) * FPS);
  const G = estimateBleedGain(job.El, job.Eb, dRt);
  const noiseFloorDb = residualFloorDb(job.El, job.Eb, G, dRt);
  return { bleedG: Array.from(G), noiseFloorDb };
}

/**
 * fol/replay: run a recorded take offline through a fresh follower (same code), restoring the state
 * snapshot written at record start and applying every logged control message at its frame.
 * `options`: `{state?: object, firstFrame?: number, refPath?: string[], refBuffer?: ArrayBuffer, grid?: object, chunk?: number}`.
 * @param {{takeId: string, paths: any, control: import('../js/contracts/types.js').ControlEntry[], options?: any}} args
 * @param {{signal: AbortSignal}} ctx
 */
async function replay({ paths, control = [], options = {} }, { signal }) {
  let ref = state.ref;
  let grid = options.grid ?? state.grid;
  if (options.refBuffer || options.refPath) ref = decodeRef(options.refBuffer ?? (await readFile(options.refPath)));
  if (!ref || !grid) throw new Error('fol/replay: no reference (fol/load or options.refPath and options.grid)');
  const sr = /** @type {any} */ (ref.meta).sr;
  const p = takePaths(paths);
  const mic = await readAll(p.mic);
  const back = await readAll(p.back);
  let snap = options.state ?? null;
  if (!snap && p.state && (await exists(p.state))) snap = decodeSnapshot(await readFile(p.state));
  const f = new Follower({ ref, grid, sr });
  if (snap) f.restoreSnapshot(snap);
  const firstFrame = options.firstFrame ?? snap?.nextFrame0 ?? (snap ? null : 0);
  if (firstFrame === null) throw new Error('fol/replay: the take started before any capture; pass options.firstFrame (the record result\'s firstFrame)');
  for (const c of control) f.applyAt(c.frame, c.op, c.args);
  /** @type {FollowerUpdate[]} */
  const updates = [];
  const chunk = options.chunk ?? 8192;
  for (let at = 0; at < mic.length; at += chunk) {
    const n = Math.min(chunk, mic.length - at);
    for (const u of f.push(firstFrame + at, mic.subarray(at, at + n), back.subarray(at, at + n))) updates.push(u);
    if ((at / chunk) % 32 === 31) {
      await new Promise((r) => setTimeout(r, 0)); // let the live drain run
      if (signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    }
  }
  return { updates, relocations: f.relocations, edgeLog: f.edgeLog };
}

/** @param {string[]} path */
async function readAll(path) {
  const h = await openSync(path, { mode: 'read-only' });
  try {
    return readF32(h);
  } finally {
    h.close();
  }
}
