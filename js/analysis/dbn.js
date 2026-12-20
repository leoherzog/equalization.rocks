// Joint beat/downbeat DBN over Beat This! logits [ANA §2.4b].
//
// Port of musetric packages/ai/src/rhythm/downbeatTracker.ts @ 594472c277ebdb5bb5bce3f19a9c53b3eb744eec
// (MIT, Copyright (c) 2020-2026 Vladlen Popelenkov), cross-checked against openmirlab beat-this-infer
// src/beat_this_infer/bar_tracking/{tracker,state_space,hmm}.py @ d8bc726b8778a4d0d7082085495db0e015a54311
// (MIT; madmom's DBNDownBeatTrackingProcessor lineage). Where the two differ, this file follows the
// Python reference, which generated test/fixtures/analysis-a/dbn-golden.json:
//   - the Viterbi maximum is taken over `previous + log P(transition)` and the observation density is
//     added afterwards (musetric adds the density inside the comparison);
//   - transition rows are normalised with numpy's pairwise summation (np.sum along a row);
//   - a backpointer whose candidates are all −∞ points at the first candidate;
//   - madmom's threshold quirk: when only frame 0 reaches the threshold, nothing is decoded;
//   - `numTempi` below the number of integer intervals switches to madmom's log spacing.
// The state space keeps compact backpointers: one per (frame, beat-start slot); every other state's
// predecessor is the state before it.
// Pure module: no browser globals.

/** Defaults: Beat This! postp_dbn / madmom DBNDownBeatTrackingProcessor parameters [ANA §2.4b]. */
export const DBN_DEFAULTS = Object.freeze({
  meters: Object.freeze([3, 4]),
  minBpm: 55,
  maxBpm: 215,
  fps: 50,
  lambda: 100,
  numTempi: 60,
  observationLambda: 16,
  threshold: 0.05,
});

const EPS = 1e-5;
const TRANSITION_FLOOR = 2 ** -52; // np.spacing(1)

/**
 * numpy's round-half-to-even (np.round with 0 decimals).
 * @param {number} v
 */
export function roundHalfEven(v) {
  const f = Math.floor(v);
  const d = v - f;
  if (d !== 0.5) return Math.round(v);
  return f % 2 === 0 ? f : f + 1;
}

/**
 * numpy's pairwise summation of a contiguous float64 row (np.sum along the last axis), so that
 * transition rows normalise bit for bit like the Python reference.
 * @param {ArrayLike<number>} a
 * @param {number} [from]
 * @param {number} [n]
 * @returns {number}
 */
export function pairwiseSum(a, from = 0, n = a.length - from) {
  if (n < 8) {
    let res = 0;
    for (let i = 0; i < n; i++) res += a[from + i];
    return res;
  }
  if (n <= 128) {
    const r = [a[from], a[from + 1], a[from + 2], a[from + 3], a[from + 4], a[from + 5], a[from + 6], a[from + 7]];
    let i = 8;
    for (; i < n - (n % 8); i += 8) {
      for (let j = 0; j < 8; j++) r[j] += a[from + i + j];
    }
    let res = ((r[0] + r[1]) + (r[2] + r[3])) + ((r[4] + r[5]) + (r[6] + r[7]));
    for (; i < n; i++) res += a[from + i];
    return res;
  }
  let n2 = Math.floor(n / 2);
  n2 -= n2 % 8;
  return pairwiseSum(a, from, n2) + pairwiseSum(a, from + n2, n - n2);
}

/**
 * Beat intervals (frames per beat) modelled by the state space: every integer interval between
 * round(60·fps/maxBpm) and round(60·fps/minBpm), or madmom's log spacing when `numTempi` is smaller.
 * @param {{ fps: number, minBpm: number, maxBpm: number, numTempi?: number|null }} p
 * @returns {number[]}
 */
export function beatIntervals({ fps, minBpm, maxBpm, numTempi = null }) {
  const minI = (60 * fps) / maxBpm;
  const maxI = (60 * fps) / minBpm;
  const lo = roundHalfEven(minI);
  const hi = roundHalfEven(maxI);
  let intervals = [];
  for (let v = lo; v <= hi; v++) intervals.push(v);
  if (numTempi != null && numTempi < intervals.length) {
    let num = numTempi;
    intervals = [];
    while (intervals.length < numTempi) {
      const a = Math.log2(minI);
      const b = Math.log2(maxI);
      const set = new Set();
      for (let k = 0; k < num; k++) {
        const e = num === 1 ? a : a + ((b - a) * k) / (num - 1);
        set.add(roundHalfEven(2 ** e));
      }
      intervals = [...set].sort((x, y) => x - y);
      num += 1;
    }
  }
  return intervals;
}

/**
 * Exponential tempo-transition matrix (rows = from interval, columns = to interval), madmom's
 * `exponential_transition`: exp(−λ·|to/from − 1|), entries ≤ 2^−52 set to 0, rows normalised.
 * @param {number[]} intervals
 * @param {number} lambda
 * @returns {Float64Array[]}
 */
export function transitionMatrix(intervals, lambda) {
  const K = intervals.length;
  const rows = [];
  for (let f = 0; f < K; f++) {
    const row = new Float64Array(K);
    for (let t = 0; t < K; t++) {
      const p = Math.exp(-lambda * Math.abs(intervals[t] / intervals[f] - 1));
      row[t] = p <= TRANSITION_FLOOR ? 0 : p;
    }
    const sum = pairwiseSum(row);
    for (let t = 0; t < K; t++) row[t] /= sum;
    rows.push(row);
  }
  return rows;
}

/**
 * @typedef {{ meter: number, stateCount: number, slots: number, firstStates: Int32Array,
 *   firstIndex: Int32Array, pointers: Uint8Array, beatNumbers: Uint8Array,
 *   candStart: Int32Array, candState: Int32Array, candLogP: Float64Array }} BarModel
 */

/**
 * The bar state space of one meter: `meter` identical beats, each a run of `interval` states per
 * tempo; observation pointers 2 (downbeat), 1 (beat), 0 (no beat) [ANA §2.4b].
 * @param {number} meter
 * @param {number[]} intervals
 * @param {Float64Array[]} trans
 * @param {number} observationLambda
 * @returns {BarModel}
 */
export function createBarModel(meter, intervals, trans, observationLambda = DBN_DEFAULTS.observationLambda) {
  const K = intervals.length;
  let beatStates = 0;
  for (const v of intervals) beatStates += v;
  const stateCount = meter * beatStates;
  const slots = meter * K;
  const firstStates = new Int32Array(slots);
  const lastStates = new Int32Array(slots);
  const firstIndex = new Int32Array(stateCount).fill(-1);
  const pointers = new Uint8Array(stateCount);
  const beatNumbers = new Uint8Array(stateCount);
  const border = 1 / observationLambda;
  let s = 0;
  for (let b = 0; b < meter; b++) {
    for (let k = 0; k < K; k++) {
      const interval = intervals[k];
      const slot = b * K + k;
      firstStates[slot] = s;
      lastStates[slot] = s + interval - 1;
      firstIndex[s] = slot;
      const step = 1 / interval; // np.linspace(0, 1, interval, endpoint=False) = k·step
      for (let ph = 0; ph < interval; ph++) {
        const pos = ph * step + b;
        pointers[s] = pos < border ? 2 : pos % 1 < border ? 1 : 0;
        beatNumbers[s] = Math.trunc(pos) + 1;
        s++;
      }
    }
  }
  const starts = [];
  const states = [];
  const logps = [];
  for (let slot = 0; slot < slots; slot++) {
    const b = Math.floor(slot / K);
    const to = slot % K;
    const prevBeat = (b + meter - 1) % meter;
    starts.push(states.length);
    for (let from = 0; from < K; from++) {
      const p = trans[from][to];
      if (p !== 0) {
        states.push(lastStates[prevBeat * K + from]);
        logps.push(Math.log(p));
      }
    }
  }
  starts.push(states.length);
  return {
    meter, stateCount, slots, firstStates, firstIndex, pointers, beatNumbers,
    candStart: Int32Array.from(starts), candState: Int32Array.from(states), candLogP: Float64Array.from(logps),
  };
}

/** @param {number} x */
const sigmoid = (x) => 1 / (1 + Math.exp(-x));
/** @param {number} p */
const clampP = (p) => p * (1 - EPS) + EPS / 2;

/**
 * Combined activations `[max(p_b − p_d, ε/2), p_d]` per frame and the decoded range [first, last]
 * (frames where either component ≥ threshold).
 * @param {ArrayLike<number>} beatL
 * @param {ArrayLike<number>} downL
 * @param {number} threshold
 * @returns {{ values: Float64Array, first: number, frames: number } | null}
 */
export function dbnObservations(beatL, downL, threshold = DBN_DEFAULTS.threshold) {
  const T = Math.min(beatL.length, downL.length);
  const all = new Float64Array(2 * T);
  let first = -1;
  let last = -1;
  for (let t = 0; t < T; t++) {
    const pb = clampP(sigmoid(beatL[t]));
    const pd = clampP(sigmoid(downL[t]));
    const b = Math.max(pb - pd, EPS / 2);
    all[2 * t] = b;
    all[2 * t + 1] = pd;
    if (b >= threshold || pd >= threshold) {
      if (first < 0) first = t;
      last = t;
    }
  }
  // madmom threshold_activations: `if idx.any()` is false when frame 0 is the only qualifying frame.
  if (first < 0 || last === 0) return null;
  return { values: all.subarray(2 * first, 2 * (last + 1)), first, frames: last + 1 - first };
}

/**
 * Viterbi decoding of one bar model.
 * @param {BarModel} model
 * @param {Float64Array} dens  log densities, 3 per frame: [no beat, beat, downbeat]
 * @param {number} frames
 * @param {{ signal?: AbortSignal }} [opts]
 * @returns {{ path: Int32Array, logProb: number }}
 */
export function viterbi(model, dens, frames, { signal } = {}) {
  const { stateCount, slots, firstStates, firstIndex, pointers, candStart, candState, candLogP } = model;
  const back = stateCount < 65536 ? new Uint16Array(frames * slots) : new Uint32Array(frames * slots);
  let prev = new Float64Array(stateCount).fill(Math.log(1 / stateCount));
  let cur = new Float64Array(stateCount);
  for (let f = 0; f < frames; f++) {
    if (signal?.aborted && (f & 1023) === 0) throw abortError();
    const d0 = dens[3 * f];
    const d1 = dens[3 * f + 1];
    const d2 = dens[3 * f + 2];
    const base = f * slots;
    for (let slot = 0; slot < slots; slot++) {
      const s0 = firstStates[slot];
      const s1 = slot + 1 < slots ? firstStates[slot + 1] : stateCount;
      const c0 = candStart[slot];
      const c1 = candStart[slot + 1];
      let best = -Infinity;
      let from = c1 > c0 ? candState[c0] : 0;
      for (let c = c0; c < c1; c++) {
        const v = prev[candState[c]] + candLogP[c];
        if (v > best) {
          best = v;
          from = candState[c];
        }
      }
      const p0 = pointers[s0];
      let v0 = best + (p0 === 2 ? d2 : p0 === 1 ? d1 : d0);
      if (v0 !== v0) v0 = -Infinity; // NaN → −∞ as in the reference
      cur[s0] = v0;
      back[base + slot] = from;
      for (let s = s0 + 1; s < s1; s++) {
        const p = pointers[s];
        let v = prev[s - 1] + (p === 2 ? d2 : p === 1 ? d1 : d0);
        if (v !== v) v = -Infinity;
        cur[s] = v;
      }
    }
    const t = prev;
    prev = cur;
    cur = t;
  }
  let state = 0;
  for (let s = 1; s < stateCount; s++) if (prev[s] > prev[state]) state = s;
  const logProb = prev[state];
  const path = new Int32Array(frames);
  if (logProb === -Infinity) return { path: new Int32Array(0), logProb };
  for (let f = frames - 1; f >= 0; f--) {
    path[f] = state;
    const slot = firstIndex[state];
    state = slot < 0 ? state - 1 : back[f * slots + slot];
  }
  return { path, logProb };
}

function abortError() {
  const e = new Error('Aborted');
  e.name = 'AbortError';
  return e;
}

/**
 * @typedef {{ beats: Float64Array, beatInBar: Uint8Array, downbeats: Float64Array, meter: number,
 *   logProb: number, logProbs: Record<number, number>, first: number, frames: number }} DbnResult
 */

/**
 * Track beats and downbeats with the bar-pointer DBN, one HMM per meter; the meter whose Viterbi path
 * has the higher log-probability wins (the first meter on a tie). Beats sit at the strongest
 * activation frame of each beat region (madmom's `correct=True`).
 * @param {ArrayLike<number>} beatL  beat logits, one per frame
 * @param {ArrayLike<number>} downL  downbeat logits, one per frame
 * @param {{ meters?: readonly number[], minBpm?: number, maxBpm?: number, fps?: number, lambda?: number,
 *   numTempi?: number|null, observationLambda?: number, threshold?: number, signal?: AbortSignal }} [opts]
 * @returns {DbnResult}
 */
export function dbnDownbeats(beatL, downL, opts = {}) {
  const p = { ...DBN_DEFAULTS, ...opts };
  const meters = [...p.meters];
  if (!meters.length || meters.some((m) => !Number.isInteger(m) || m < 1)) throw new RangeError(`dbnDownbeats: bad meters ${JSON.stringify(p.meters)}`);
  const empty = () => ({
    beats: new Float64Array(0), beatInBar: new Uint8Array(0), downbeats: new Float64Array(0),
    meter: meters[meters.length - 1], logProb: -Infinity, logProbs: {}, first: 0, frames: 0,
  });
  const obs = dbnObservations(beatL, downL, p.threshold);
  if (!obs) return empty();
  const { values, first, frames } = obs;
  const olm1 = p.observationLambda - 1;
  const dens = new Float64Array(frames * 3);
  for (let f = 0; f < frames; f++) {
    const b = values[2 * f];
    const d = values[2 * f + 1];
    dens[3 * f] = Math.log((1 - (b + d)) / olm1);
    dens[3 * f + 1] = Math.log(b);
    dens[3 * f + 2] = Math.log(d);
  }
  const intervals = beatIntervals(p);
  const trans = transitionMatrix(intervals, p.lambda);
  /** @type {Record<number, number>} */
  const logProbs = {};
  let best = null;
  for (const meter of meters) {
    const model = createBarModel(meter, intervals, trans, p.observationLambda);
    const { path, logProb } = viterbi(model, dens, frames, { signal: p.signal });
    logProbs[meter] = logProb;
    if (best === null || logProb > best.logProb) best = { model, path, logProb };
  }
  if (!best || best.path.length === 0) return { ...empty(), logProbs };
  const { model, path } = best;
  const beats = [];
  const nums = [];
  let left = -1;
  for (let f = 0; f <= frames; f++) {
    const inRange = f < frames && model.pointers[path[f]] >= 1;
    if (inRange && left < 0) left = f;
    if (!inRange && left >= 0) {
      // np.argmax over the flattened [beat, downbeat] pairs of the region, // 2.
      let bi = 2 * left;
      for (let i = 2 * left + 1; i < 2 * f; i++) if (values[i] > values[bi]) bi = i;
      const peak = bi >> 1;
      beats.push((peak + first) / p.fps);
      nums.push(model.beatNumbers[path[peak]]);
      left = -1;
    }
  }
  const beatsArr = Float64Array.from(beats);
  const beatInBar = Uint8Array.from(nums);
  const downbeats = Float64Array.from(beats.filter((_, i) => nums[i] === 1));
  return { beats: beatsArr, beatInBar, downbeats, meter: model.meter, logProb: best.logProb, logProbs, first, frames };
}
