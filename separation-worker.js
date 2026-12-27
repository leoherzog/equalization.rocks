// Module Worker for the Mixer tab: splits one song into six stems with HTDemucs-6s through ONNX Runtime Web, on WebGPU or,
// with `light`, on the processor. It loads the model and the runtime, runs the song in overlapping segments, and posts
// every finished range of the stems straight to mixer-worker over the port that main hands it. One worker per split; main
// terminates it after `done`, after `error`, or when the session closes.
//
//   main → worker   { type: 'init', light, threads, maxPages, modelUrl?, wasmUrl? }   once, first; a way of splitWay()
//                   { type: 'separate', channels, frames, port }         once, after `gpu`
//                   { type: 'separate', planes, unit, frames, from, port }   the same with `light`: `planes` is the song as
//                                                                        int16, left then right, in units of `unit`, and
//                                                                        `from` the checkpoint to go on from
//                   { type: 'pause', paused }                            with `light`: rest after the segment that runs; the
//                                                                        number of the pause, or false to go on
//   worker → main   { type: 'gpu', adapter, sampleRate, stems }          it can split, before any download; no adapter with
//                                                                        `light`
//                   { type: 'progress', phase: 'load' | 'download' | 'separate', … }
//                   { type: 'resting', pause }                           with `light`: this pause has begun, nothing runs
//                   { type: 'notice', code: 'model-not-saved', detail }  at most once
//                   { type: 'done', segments, seconds, rtf, repeatDb, timings }
//                   { type: 'error', code, detail }                      terminal
//   worker → port   { type: 'stems', start, frames, data }               contiguous ranges from frame 0 to `frames`
//                   { type: 'checkpoint', segment, overlap }             with `light`, after each segment but the last: the
//                                                                        next segment, and what this one adds to it
//                   { type: 'abort' }                                    no more ranges will come

import { probe, loadOrt, createSession, ortDevice, MIN_GPU_BUFFER } from './separation-runtime.js';
import { loadModel, ModelIntegrityError } from './separation-model.js';
// Session Musician's pure DSP modules. js/separation/separator.js and js/contracts/ stay out of this worker, because
// they import JSON modules, which some browsers that the Mixer supports lack.
import { HT, HT_IO, HtIstft, trackStats, segmentInput, stemSnrDb } from './js/separation/htdemucs.js';
import { htdemucsSchedule, htdemucsWeight, finalFrontier, SlidingAccumulator } from './js/separation/ola.js';

/** The model's stem order, which is also the order of the stems in every output. */
const STEMS = Object.freeze(['drums', 'bass', 'other', 'vocals', 'guitar', 'piano']);
const REPEAT_MIN_SNR_DB = 60; // two GPU runs of one segment, per stem
const STEM_FLOOR_DB = 10; // per-stem error judged against max(stem energy, segment input energy − 10 dB)
const PROGRESS_MS = 250;

// The rules of isOutOfMemory() in js/separation/separator.js: a trap spoils the heap, and ORT wraps an error's text.
const outOfMemory = (err) => err?.name === 'RuntimeError'
  || /bad_alloc|allocation failed|(?:failed to|could not) allocate|out of memory/i.test(String(err?.message ?? err));

class SplitError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SplitError';
    this.code = code;
  }
}

// `ready` settles once `separate` can go on: with { ort, session, timings }, or with `light` at once with what loads them.
let ready = null;
let light = false;
let started = false;
let paused = false;
let goOn = () => {};
let port = null;
let failed = false;
let finished = false;

self.onmessage = ({ data }) => {
  if (data.type === 'init') {
    if (ready) return;
    light = Boolean(data.light);
    ready = prepare(data);
    ready.catch(fail);
  } else if (data.type === 'separate') {
    if (started) return;
    started = true;
    port = data.port ?? null;
    // An `error` may already be on its way to main; mixer-worker still needs to hear that no ranges will come.
    if (failed) port?.postMessage({ type: 'abort' });
    else run(data).catch(fail);
  } else if (data.type === 'pause') {
    paused = data.paused;
    goOn();
  }
};
self.onunhandledrejection = (event) => fail(event.reason);

/** Reports a terminal error once, and tells mixer-worker that no more ranges will come. */
function fail(err) {
  if (failed || finished) return;
  failed = true;
  const split = err instanceof SplitError;
  port?.postMessage({ type: 'abort' });
  // A SplitError's message already names the error it wraps.
  postMessage({ type: 'error', code: split ? err.code : light && outOfMemory(err) ? 'session' : 'failed', detail: split ? err.message : describe(err) });
}

function describe(err) {
  return `${err?.name ?? 'Error'}: ${err?.message ?? err}`;
}

function since(t) {
  return Math.round(performance.now() - t);
}

// --- Preparation ---

/** Probes the GPU and loads everything. With `light` the song comes first: a phone has no room for its decode beside the model. */
async function prepare(options) {
  const timings = {};
  let adapter = null;
  if (!light) {
    const t0 = performance.now();
    const gpu = await probe();
    timings.probeMs = since(t0);
    if (!gpu.ok) throw new SplitError(gpu.code, gpu.detail);
    adapter = gpu.adapter;
  }
  postMessage({ type: 'gpu', adapter, sampleRate: HT.SR, stems: STEMS });
  return light ? { load: () => load(options, timings) } : load(options, timings);
}

/**
 * Loads the model and the runtime in parallel, and creates the session. Every failure becomes a SplitError whose code main
 * turns into an explanation.
 * @returns {Promise<{ort: any, session: any, timings: object}>}
 */
async function load({ threads, maxPages, modelUrl, wasmUrl }, timings) {
  postMessage({ type: 'progress', phase: 'load' });
  const t1 = performance.now();
  const runtime = loadOrt({ ...(light && { build: 'wasm', threads, maxPages }), wasmUrl: wasmUrl ?? undefined }).then((ort) => {
    timings.runtimeMs = since(t1);
    return ort;
  });
  runtime.catch(() => {}); // awaited below, after the model; until then a rejection must not count as unhandled
  let downloaded = false;
  let sentAt = -Infinity;
  let noticed = false;
  let bytes;
  try {
    bytes = await loadModel({
      url: modelUrl ?? undefined,
      onProgress: (loaded, total) => {
        downloaded = true;
        const now = performance.now();
        if (loaded < total && now - sentAt < PROGRESS_MS) return;
        sentAt = now;
        postMessage({ type: 'progress', phase: 'download', loaded, total });
      },
      onNotSaved: (err) => {
        if (noticed) return;
        noticed = true;
        postMessage({ type: 'notice', code: 'model-not-saved', detail: describe(err) });
      },
    });
  } catch (err) {
    // A RangeError is the browser failing to allocate the model's 216 MB, which the not-enough-memory copy explains.
    const code = err instanceof ModelIntegrityError ? 'integrity' : err instanceof RangeError ? 'session' : 'download';
    throw new SplitError(code, describe(err));
  }
  timings.modelMs = since(t1);
  if (downloaded) postMessage({ type: 'progress', phase: 'load' });

  let ort;
  try {
    ort = await runtime;
  } catch (err) {
    throw new SplitError('runtime', describe(err));
  }

  const t2 = performance.now();
  let session;
  try {
    session = await createSession(ort, bytes, { light });
  } catch (err) {
    throw new SplitError('session', describe(err));
  }
  bytes = null; // ORT holds its own copy now
  timings.sessionMs = since(t2);

  const inputs = session.inputNames ?? [];
  const outputs = session.outputNames ?? [];
  if (!inputs.includes(HT_IO.input) || !outputs.includes(HT_IO.spec) || !outputs.includes(HT_IO.time)) {
    await session.release().catch(() => {});
    throw new SplitError('session', `unexpected graph: inputs ${inputs.join(', ')}; outputs ${outputs.join(', ')}`);
  }

  // The probe checked the adapter; this checks the device ORT actually requested from its own adapter.
  const device = light ? null : await ortDevice(ort);
  if (device) {
    const { maxStorageBufferBindingSize, maxBufferSize } = device.limits;
    if (!(maxStorageBufferBindingSize >= MIN_GPU_BUFFER && maxBufferSize >= MIN_GPU_BUFFER)) {
      await session.release().catch(() => {});
      throw new SplitError('gpu-limits', `device limits maxStorageBufferBindingSize ${maxStorageBufferBindingSize}, maxBufferSize ${maxBufferSize}, need ${MIN_GPU_BUFFER}`);
    }
    device.lost.then((info) => {
      if (!finished) fail(new SplitError('failed', `GPU device lost: ${info.reason} ${info.message}`));
    });
  }
  return { ort, session, timings };
}

// --- Separation ---

/**
 * Separates the song segment by segment. On the GPU, segment 0 runs twice first, and the two runs must agree, so a GPU
 * that computes nondeterministically fails before any audio reaches the user; the second run is segment 0's real output.
 * There the next segment's run is always in flight while the JS iSTFT of the current one runs, and never two at once. On
 * the processor a run holds this thread, so nothing overlaps, and each segment ends with a checkpoint.
 */
async function run({ channels, planes, unit = 1, frames, from = { segment: 0, overlap: new Float32Array(0) } }) {
  if (light) channels = [planes.subarray(0, frames), planes.subarray(frames)];
  if (!Array.isArray(channels) || channels.length !== 2 || !channels.every((c) => c instanceof (light ? Int16Array : Float32Array))
      || !Number.isInteger(frames) || frames < 1 || channels.some((c) => c.length < frames)) {
    throw new SplitError('failed', 'separate needs two channels of at least `frames` samples');
  }
  if (!(port instanceof MessagePort)) throw new SplitError('failed', 'separate needs a MessagePort to mixer-worker');
  if (!ready) throw new SplitError('failed', 'separate arrived before init');
  const prepared = await ready;
  const { ort, session, timings } = light ? await prepared.load() : prepared;
  if (failed) return;

  const t0 = performance.now();
  const x = channels;
  const N = frames;
  const stats = trackStats(x[0], x[1], N);
  const gain = stats.sigma * unit;
  const { starts, stride } = htdemucsSchedule(N);
  const nSeg = starts.length;
  const w = htdemucsWeight();
  const istft = new HtIstft();
  const acc = new SlidingAccumulator(HT.S * HT.C, HT.L, stride, starts[from.segment]);
  const shared = from.overlap.length / acc.nStreams;
  acc.addWeight(starts[from.segment], w.subarray(stride), shared);
  acc.acc.forEach((a, stream) => a.set(from.overlap.subarray(stream * shared, (stream + 1) * shared)));
  const buf = Array.from({ length: HT.S }, () => [new Float32Array(HT.L), new Float32Array(HT.L)]);

  const feeds = (k) => ({ [HT_IO.input]: new ort.Tensor('float32', segmentInput(x, starts[k], HT.L, stats, undefined, N), [1, 2, HT.L]) });
  // A rejection surfaces where the run is awaited; the no-op handler keeps it from also counting as unhandled while the
  // iSTFT of the previous segment runs.
  const start = (k) => {
    const p = session.run(feeds(k));
    p.catch(() => {});
    return p;
  };
  // A macrotask lets ORT's WebGPU continuations, which are promise callbacks, run during the JS iSTFT. Without it the
  // two do not overlap.
  const pause = () => new Promise((resolve) => setTimeout(resolve, 0));

  /** Checks one segment's outputs and turns them into `stems[s][c]`, L samples each, in the normalised domain. */
  const decode = async (out, k, dst) => {
    try {
      const Z = out[HT_IO.spec]?.data;
      const XT = out[HT_IO.time]?.data;
      if (!Z || !XT) throw new SplitError('failed', `segment ${k}: missing model outputs`);
      checkFinite(XT, k, HT_IO.time);
      await pause();
      checkFinite(Z, k, HT_IO.spec);
      return await istft.runAsync(Z, XT, dst, pause);
    } finally {
      disposeAll(out);
    }
  };

  postMessage({ type: 'progress', phase: 'separate', segment: from.segment, segments: nSeg });
  let pending = null;
  let repeatDb = null;
  try {
    let reference = null;
    if (!light) {
      const first = await start(0);
      pending = start(0); // overlaps the decode below
      reference = await decode(first, 0, undefined); // fresh arrays, kept until the second run is decoded
      timings.checkMs = since(t0);
    }
    for (let k = from.segment; k < nSeg; k++) {
      while (paused) {
        postMessage({ type: 'resting', pause: paused });
        await new Promise((resolve) => { goOn = resolve; });
      }
      const out = await (pending ?? start(k));
      pending = !light && k + 1 < nSeg ? start(k + 1) : null; // never two runs in flight
      const stems = await decode(out, k, buf);
      if (failed) return;
      if (reference) {
        repeatDb = checkRepeat(reference, stems, x, stats, N);
        reference = null;
      }
      const len = Math.min(HT.L, N - starts[k]);
      acc.addWeight(starts[k], w, len);
      for (let s = 0; s < HT.S; s++) for (let c = 0; c < HT.C; c++) acc.add(s * 2 + c, starts[k], stems[s][c], w, len);
      postRange(acc, finalFrontier(starts, k, N), gain);
      if (light && k + 1 < nSeg) postCheckpoint(acc, k + 1, starts[k] + len - starts[k + 1]);
      timings.firstRangeMs ??= since(t0);
      postMessage({ type: 'progress', phase: 'separate', segment: k + 1, segments: nSeg });
    }
  } finally {
    // Never release a session mid-run.
    if (pending) await pending.then(disposeAll, () => {});
  }
  timings.loopMs = since(t0);

  finished = true; // before release, so tearing down ORT's device does not count as a loss
  await session.release().catch(() => {});
  const seconds = (performance.now() - t0) / 1000;
  postMessage({ type: 'done', segments: nSeg, seconds, rtf: seconds / (N / HT.SR), repeatDb, timings });
}

function checkFinite(data, k, name) {
  const i = firstNonFinite(data);
  if (i >= 0) throw new SplitError('nan', `segment ${k} output ${name} holds ${data[i]} at index ${i}`);
}

/** Index of the first NaN or ±Infinity in `data`, or −1 when every value is finite. */
function firstNonFinite(data) {
  for (let i = 0; i < data.length; i++) {
    const v = data[i];
    if (!(v - v === 0)) return i;
  }
  return -1;
}

function disposeAll(out) {
  for (const t of Object.values(out)) t?.dispose?.();
}

/**
 * Compares two runs of segment 0, stem by stem. Both are in the normalised domain, as the segment's input is, so the
 * floor is that input's energy, STEM_FLOOR_DB lower. Without the floor a near-silent stem, such as the piano of a song
 * without one, would fail on differences nobody could hear. Returns the smallest per-stem SNR.
 */
function checkRepeat(a, b, x, stats, N) {
  const seg = segmentInput(x, 0, HT.L, stats, undefined, N);
  let e0 = 0;
  for (let i = 0; i < seg.length; i++) e0 += seg[i] * seg[i];
  const floor = e0 * 10 ** (-STEM_FLOOR_DB / 10);
  let min = Infinity;
  for (let s = 0; s < HT.S; s++) min = Math.min(min, stemSnrDb(a[s], b[s], HT.L, floor));
  if (!(min >= REPEAT_MIN_SNR_DB)) {
    throw new SplitError('gpu-mismatch', `two runs of segment 0 agree to ${min.toFixed(1)} dB on the weakest stem, need ${REPEAT_MIN_SNR_DB} dB`);
  }
  return min;
}

/**
 * Finalizes the frames before `frontier` and posts them to mixer-worker: `data[s * 2 + c]` is stem s (STEMS order),
 * channel c, at true level. The mean is added to no stem, so the stems sum to the song minus its DC. The accumulator's
 * views are valid only during the callback, so every one is copied into its own buffer, which is transferred.
 */
function postRange(acc, frontier, gain) {
  const data = new Array(HT.S * HT.C);
  let start = 0;
  let n = 0;
  acc.finalizeUntil(frontier, (stream, frame0, view) => {
    const d = new Float32Array(view.length);
    for (let i = 0; i < view.length; i++) d[i] = view[i] * gain;
    data[stream] = d;
    start = frame0;
    n = view.length;
  });
  if (n > 0) port.postMessage({ type: 'stems', start, frames: n, data }, data.map((d) => d.buffer));
}

/** Posts what a later worker needs to begin with `segment`: the `n` frames that the segments so far add to it. */
function postCheckpoint(acc, segment, n) {
  const overlap = new Float32Array(acc.nStreams * n);
  acc.acc.forEach((a, stream) => overlap.set(a.subarray(0, n), stream * n));
  port.postMessage({ type: 'checkpoint', segment, overlap }, [overlap.buffer]);
}
