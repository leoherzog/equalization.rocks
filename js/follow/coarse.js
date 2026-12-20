// Coarse tier: inferred relocation on low-resolution features [GF §6.2] with the ARCHITECTURE.md
// §8.3 recipe (causal 600 ms smoothing, ×15 decimation at phase 14, onset and chroma parts normalised
// separately) and amendments (acts only when LOST, equivalence check, the shortest jump among near-best
// candidates, relocations turned into logged suggestions while `suppress` holds).
// Fix round 4 (T3): besides the section starts, every reference low-res frame can be a candidate start
// (`denseStep`), with a stricter margin and more confirmations; live low-res frames whose window was mostly
// gate-closed are left out of every cost (silence in a single part must not "match" silence elsewhere); the
// equivalence check compares the two reference passages with the candidate's own cost; `strict` (inside an
// `inst` section) asks dense-level evidence of every candidate. Costs read a cache of distance rows.
// Instruments round (the bass follower profile, profile.js): with `incMinActive`, a candidate is treated as
// equivalent (no relocation) while the incumbent's own reference passage is mostly inactive: its cost then says
// nothing about a mismatch (a separation dropout in the reference), only about a hole.
// After Arzt & Widmer 2010 as GF restates it, and the project's prototype (proto_jump.py).
//
// Pure module: no window, document, navigator or Web Audio at import time.

import { hann } from '../dsp/window.js';

/** Low-resolution hop (frames), window (frames) and decimation phase (§4.4 header fields). */
export const LOWRES = Object.freeze({ hop: 15, win: 30, phase: 14, onsetWeight: 0.5, chromaWeight: 1.0 });

/**
 * Coarse-tier decision constants (fix round 4, T3).
 * - `minActive`: a live low-res frame takes part in a cost when at least this share of its 30-frame window was
 *   gate-open; `minActiveFrames`: a cost needs this share of its k frames active (else it is not evaluated).
 * - `denseStep`: every `denseStep`-th reference low-res frame is a candidate start besides the section starts
 *   (0 = section starts only, R2's behaviour).
 * - `denseRel`, `denseNeed`: a candidate that is not a section start relocates only below this cost ratio
 *   after this many consistent evaluations. On the real-song single part with correct tracking, the best wrong
 *   dense candidate never went below rel 0.754 (activity-masked); after an uncued jump the right one is at
 *   0.2–0.35.
 * - `strictRel`, `strictNeed`: the same bar for every candidate when `strict` (inside an `inst` section).
 */
export const COARSE = Object.freeze({ minActive: 0.5, minActiveFrames: 0.7, denseStep: 1, denseRel: 0.65, denseNeed: 3, strictRel: 0.65, strictNeed: 3 });

let smoothCache = /** @type {Float64Array|null} */ (null);

/**
 * The 30-tap causal smoothing window: the symmetric hann(32) without its two zero end points,
 * normalised to sum 1.
 * @returns {Float64Array}
 */
export function lowresWindow() {
  if (!smoothCache) {
    const h = hann(LOWRES.win + 2, { periodic: false });
    const w = new Float64Array(LOWRES.win);
    let s = 0;
    for (let k = 0; k < LOWRES.win; k++) s += (w[k] = h[k + 1]);
    for (let k = 0; k < LOWRES.win; k++) w[k] /= s;
    smoothCache = w;
  }
  return smoothCache;
}

/**
 * Normalise one smoothed vector in place: the onset part (first NB values) to sum 1 × 0.5, the chroma
 * part (last 12) to unit L2 × 1.0 [GF §6.2 change 1].
 * @param {Float32Array|Float64Array} v
 * @param {number} NB
 */
export function lrNorm(v, NB) {
  let s = 0;
  for (let b = 0; b < NB; b++) s += v[b];
  const so = LOWRES.onsetWeight / Math.max(s, 1e-9);
  for (let b = 0; b < NB; b++) v[b] *= so;
  let c2 = 0;
  for (let k = NB; k < v.length; k++) c2 += v[k] * v[k];
  const sc = LOWRES.chromaWeight / Math.max(Math.sqrt(c2), 1e-9);
  for (let k = NB; k < v.length; k++) v[k] *= sc;
  return v;
}

/**
 * Reference low-resolution features (§8.3): G[i] = Σ_{k=0..29} w[k]·F[i − 29 + k] (zeros before frame
 * 0), low-res frame m = G[15m + 14] (covering frames 15m − 15 … 15m + 14), then `lrNorm`.
 * Reference frame j maps to low-res frame floor(j/15).
 * @param {Float32Array} Fgated n × D features, zero on inactive frames
 * @param {number} n frames
 * @param {number} D dimension (NB + 12)
 * @returns {Float32Array} nLR × D with nLR = floor(n/15)
 */
export function buildLowres(Fgated, n, D) {
  const NB = D - 12;
  const w = lowresWindow();
  const nLR = Math.floor(n / LOWRES.hop);
  const out = new Float32Array(nLR * D);
  const g = new Float64Array(D);
  for (let m = 0; m < nLR; m++) {
    const i = LOWRES.hop * m + LOWRES.phase;
    g.fill(0);
    for (let k = 0; k < LOWRES.win; k++) {
      const f = i - (LOWRES.win - 1) + k;
      if (f < 0) continue;
      const wk = w[k];
      const base = f * D;
      for (let d = 0; d < D; d++) g[d] += wk * Fgated[base + d];
    }
    lrNorm(g, NB);
    out.set(g, m * D);
  }
  return out;
}

/**
 * The same low-res recipe, incrementally for the live stream: `push(F, idx)` with `idx` the live frame
 * index counted from `fol/init`; a low-res frame is emitted when (idx + 1) % 15 === 0 and summarises
 * the last 30 live frames.
 */
export class LowresBuilder {
  /** @param {number} D */
  constructor(D) {
    this.D = D;
    this.NB = D - 12;
    /** Ring of the last 30 frames. */
    this.ring = new Float32Array(LOWRES.win * D);
    /** Frames pushed. */
    this.count = 0;
    /** 1 for each non-zero (gate-open) frame in the ring. */
    this.act = new Uint8Array(LOWRES.win);
    /** Share of non-zero frames behind the last emitted low-res frame. */
    this.activity = 0;
  }

  /**
   * @param {Float32Array} F gated live features
   * @param {number} idx live frame index from fol/init
   * @returns {Float32Array|null} the new low-res frame, or null
   */
  push(F, idx) {
    const D = this.D;
    this.ring.set(F.subarray(0, D), (this.count % LOWRES.win) * D);
    let nz = 0;
    for (let d = 0; d < D; d++) {
      if (F[d] !== 0) {
        nz = 1;
        break;
      }
    }
    this.act[this.count % LOWRES.win] = nz;
    this.count++;
    if ((idx + 1) % LOWRES.hop !== 0) return null;
    let a = 0;
    for (let k = 0; k < LOWRES.win; k++) a += this.act[k];
    this.activity = a / Math.min(LOWRES.win, this.count);
    const w = lowresWindow();
    const g = new Float64Array(D);
    for (let k = 0; k < LOWRES.win; k++) {
      const age = LOWRES.win - 1 - k; // frames before the newest
      if (age >= this.count) continue; // zeros before the first frame
      const slot = (this.count - 1 - age) % LOWRES.win;
      const wk = w[k];
      const base = slot * D;
      for (let d = 0; d < D; d++) g[d] += wk * this.ring[base + d];
    }
    lrNorm(g, this.NB);
    return Float32Array.from(g);
  }
}

/**
 * @typedef {object} CoarseResult
 * @property {number|null} relocateTo  reference frame to relocate to (only when acting)
 * @property {{implied: number, candidate: number, rel: number, k: number, eq: number, dense: boolean}|null} suggestion
 *   a confirmed relocation that was not acted on (monitor mode or suppressed)
 * @property {number|null} rel  the picked candidate's cost ratio (null when not evaluated)
 */

/**
 * Coarse tier over analysis-provided candidates (section starts, later cue targets). Evaluated once
 * per new live low-res frame (every 300 ms).
 */
export class CoarseTier {
  /** Reference low-res features (and their activity) are configuration for follower snapshots. */
  static SNAP_SKIP = ['refLowres', 'refActLR'];

  /**
   * Distances of a live low-res frame to every reference low-res frame, keyed by the frame's array (a cache:
   * private, so snapshots leave it out, and a restored `live` holds new arrays that miss it and are rebuilt).
   * @type {WeakMap<Float32Array, Float32Array>}
   */
  #rows = new WeakMap();

  /**
   * @param {{refLowres: Float32Array, nLR?: number, D: number, candidates: number[], fps?: number,
   *          minEvidS?: number, maxEvidS?: number, denseStep?: number, refActive?: Uint8Array|null,
   *          incMinActive?: number}} opts candidates in reference frames; `refActive` (the reference's
   *   per-frame activity) and `incMinActive` > 0 turn on the incumbent-hole guard
   */
  constructor({ refLowres, nLR, D, candidates, fps = 50, minEvidS = 4, maxEvidS = 8, denseStep = COARSE.denseStep, refActive = null, incMinActive = 0 }) {
    this.refLowres = refLowres;
    this.D = D;
    this.nLR = nLR ?? Math.floor(refLowres.length / D);
    /** Incumbent-hole guard: the least share of active reference frames behind the incumbent's passage (0 = off). */
    this.incMinActive = incMinActive;
    /** Share of active reference frames behind each reference low-res frame (frames 15m − 15 … 15m + 14). @type {Float32Array|null} */
    this.refActLR = null;
    if (refActive && incMinActive > 0) {
      const act = new Float32Array(this.nLR);
      for (let m = 0; m < this.nLR; m++) {
        let a = 0;
        let c = 0;
        for (let j = LOWRES.hop * m - LOWRES.hop; j <= LOWRES.hop * m + LOWRES.phase; j++) {
          if (j < 0 || j >= refActive.length) continue;
          a += refActive[j];
          c++;
        }
        act[m] = c ? a / c : 0;
      }
      this.refActLR = act;
    }
    this.candidates = [...candidates].sort((a, b) => a - b);
    this.fps = fps;
    /** Evidence lengths in low-res frames: 13 … 26 at 50 fps. */
    this.kmin = Math.trunc((minEvidS * fps) / LOWRES.hop);
    this.kmax = Math.trunc((maxEvidS * fps) / LOWRES.hop);
    this.builder = new LowresBuilder(D);
    /** Live low-res history (newest last), at most kmax frames. @type {Float32Array[]} */
    this.live = [];
    /** Share of gate-open frames behind each `live` frame. @type {number[]} */
    this.liveAct = [];
    /** Low-res frames pushed since the last reset. */
    this.nLive = 0;
    /** @type {number|null} */
    this.pending = null;
    this.streak = 0;
    /** Dense candidate starts every `denseStep` reference low-res frames (0 = section starts only). */
    this.denseStep = denseStep;
  }

  /**
   * Euclidean distance of one live low-res frame to every reference low-res frame.
   * @param {Float32Array} L
   * @returns {Float32Array}
   */
  #row(L) {
    const D = this.D;
    const RL = this.refLowres;
    const out = new Float32Array(this.nLR);
    for (let j = 0; j < this.nLR; j++) {
      const base = j * D;
      let s = 0;
      for (let d = 0; d < D; d++) {
        const v = L[d] - RL[base + d];
        s += v * v;
      }
      out[j] = Math.sqrt(s);
    }
    return out;
  }

  /**
   * The distance row of `live[m]` (from the cache, computed when missing).
   * @param {number} m
   * @returns {Float32Array}
   */
  #rowOf(m) {
    const L = this.live[m];
    let row = this.#rows.get(L);
    if (!row) {
      row = this.#row(L);
      this.#rows.set(L, row);
    }
    return row;
  }

  /**
   * Replace the candidate positions (reference frames).
   * @param {number[]} candidates
   */
  setCandidates(candidates) {
    this.candidates = [...candidates].sort((a, b) => a - b);
  }

  /** Forget the live low-res history and confirmations (a new run). The smoothing state is kept. */
  reset() {
    this.live = [];
    this.liveAct = [];
    this.nLive = 0;
    this.pending = null;
    this.streak = 0;
  }

  /**
   * Feed one gated live frame.
   * @param {Float32Array} Flive
   * @param {number} frameIdx live frame index from fol/init
   * @returns {boolean} whether a new low-res frame was produced
   */
  push(Flive, frameIdx) {
    const lr = this.builder.push(Flive, frameIdx);
    if (!lr) return false;
    this.live.push(lr);
    this.liveAct.push(this.builder.activity);
    // The distance row is computed now (nLR·D operations every 300 ms), so an evaluation never has to build
    // 26 of them in one frame.
    this.#rowOf(this.live.length - 1);
    if (this.live.length > this.kmax) {
      this.live.shift();
      this.liveAct.shift();
    }
    this.nLive++;
    return true;
  }

  /**
   * Mean Euclidean distance between the last k live low-res frames and the reference along a line
   * starting at reference frame `startFr` with slope κ (reference frames per live frame). Live frames
   * whose window was mostly gate-closed are left out (COARSE.minActive).
   * @param {number} startFr
   * @param {number} k
   * @param {number} kappa
   * @param {Int32Array} idx receives the k reference low-res indices
   * @returns {number} Infinity when the line leaves the reference or too few live frames are active
   */
  segCost(startFr, k, kappa, idx) {
    for (let m = 0; m < k; m++) idx[m] = Math.floor(Math.trunc(startFr + m * LOWRES.hop * kappa) / LOWRES.hop);
    if (idx[0] < 0 || idx[k - 1] >= this.nLR) return Infinity;
    const act = this.liveAct;
    const off = this.live.length - k;
    let tot = 0;
    let n = 0;
    for (let m = 0; m < k; m++) {
      if (act[off + m] < COARSE.minActive) continue;
      tot += this.#rowOf(off + m)[idx[m]];
      n++;
    }
    return n >= COARSE.minActiveFrames * k ? tot / n : Infinity;
  }

  /**
   * Costs of every dense start p (reference low-res frame p·denseStep, i.e. reference frame 15·p·denseStep)
   * for evidence length k: a line from a low-res-aligned start maps live frame m to low-res frame
   * p + floor(trunc(15·m·κ)/15), so all starts share one offset table.
   * @param {number} k
   * @param {number} kappa
   * @param {Float64Array} out receives the costs (Infinity where the line leaves the reference)
   * @returns {number} the number of starts written
   */
  #denseCosts(k, kappa, out) {
    const step = this.denseStep;
    const nP = Math.ceil(this.nLR / step);
    const offs = new Int32Array(k);
    for (let m = 0; m < k; m++) offs[m] = Math.floor(Math.trunc(m * LOWRES.hop * kappa) / LOWRES.hop);
    out.fill(0, 0, nP);
    const act = this.liveAct;
    const base = this.live.length - k;
    let n = 0;
    for (let m = 0; m < k; m++) {
      if (act[base + m] < COARSE.minActive) continue;
      n++;
      const row = this.#rowOf(base + m);
      const o = offs[m];
      for (let q = 0; q < nP; q++) {
        const j = q * step + o;
        out[q] += j < this.nLR ? row[j] : Infinity;
      }
    }
    if (n < COARSE.minActiveFrames * k) {
      out.fill(Infinity, 0, nP);
      return nP;
    }
    for (let q = 0; q < nP; q++) out[q] /= n;
    return nP;
  }

  /**
   * Mean distance between two reference low-res passages (the equivalence check).
   * @param {Int32Array} a
   * @param {Int32Array} b
   * @param {number} k
   */
  refDist(a, b, k) {
    const D = this.D;
    const RL = this.refLowres;
    let tot = 0;
    for (let m = 0; m < k; m++) {
      let s = 0;
      for (let d = 0; d < D; d++) {
        const v = RL[a[m] * D + d] - RL[b[m] * D + d];
        s += v * v;
      }
      tot += Math.sqrt(s);
    }
    return tot / k;
  }

  /**
   * Score the candidates against the incumbent [GF §6.2]. Call after `push` returned true.
   * Candidates are the section starts (R2: margin 0.05 and 2 confirmations when acting) and, with `denseStep`,
   * every dense start (COARSE.denseRel/denseNeed); `strict` (inside an `inst` section, fix round 4) asks the
   * dense bar of every candidate instead of suppressing relocations there.
   * @param {{state: string, cur: number, kappa: number, barFrames: number, beatFrames?: number,
   *          suppress: boolean, strict?: boolean, framesSinceSeed: number, mode?: 'lost-only'|'monitor'|'off'}} o
   * @returns {CoarseResult}
   */
  evaluate({ state, cur, kappa, barFrames, suppress, strict = false, framesSinceSeed, mode = 'lost-only' }) {
    /** @type {CoarseResult} */
    const res = { relocateTo: null, suggestion: null, rel: null };
    const lost = state === 'LOST';
    const tracking = state === 'TRACK' || state === 'SETTLE' || lost;
    const evaluating = mode === 'monitor' || (mode === 'lost-only' && lost);
    if (mode === 'off' || !tracking || !evaluating || this.nLive <= this.kmax || framesSinceSeed <= 2 * this.fps) {
      this.pending = null;
      this.streak = 0;
      return res;
    }
    const kap = kappa > 0 ? kappa : 1;
    const H = LOWRES.hop;
    const idxInc = new Int32Array(this.kmax);
    const idxCand = new Int32Array(this.kmax);
    const nSec = this.candidates.length;
    const step = this.denseStep > 0 ? this.denseStep : 0;
    const nP = step ? Math.ceil(this.nLR / step) : 0;
    // Best rel per candidate (section starts first, then dense starts) and the k it came from.
    const bestRel = new Float64Array(nSec + nP).fill(Infinity);
    const bestK = new Int32Array(nSec + nP);
    const bestCi = new Float64Array(nSec + nP);
    const dense = new Float64Array(nP);
    for (let k = this.kmin; k <= this.kmax; k += 2) {
      let ci = Infinity;
      for (let dl = -2; dl <= 2; dl++) ci = Math.min(ci, this.segCost(cur - k * H * kap + dl * H, k, kap, idxInc));
      if (!Number.isFinite(ci)) continue;
      const den = Math.max(ci, 1e-9);
      for (let c = 0; c < nSec; c++) {
        const rel = this.segCost(this.candidates[c], k, kap, idxCand) / den;
        if (rel < bestRel[c]) {
          bestRel[c] = rel;
          bestK[c] = k;
          bestCi[c] = ci;
        }
      }
      if (nP) {
        this.#denseCosts(k, kap, dense);
        for (let q = 0; q < nP; q++) {
          const rel = dense[q] / den;
          if (rel < bestRel[nSec + q]) {
            bestRel[nSec + q] = rel;
            bestK[nSec + q] = k;
            bestCi[nSec + q] = ci;
          }
        }
      }
    }
    const startOf = (/** @type {number} */ c) => (c < nSec ? this.candidates[c] : (c - nSec) * step * H);
    let best = Infinity;
    for (let c = 0; c < bestRel.length; c++) best = Math.min(best, bestRel[c]);
    if (!Number.isFinite(best)) {
      this.pending = null;
      this.streak = 0;
      return res;
    }
    // Among candidates within 5 % of the best, take the shortest jump from cur (Arzt's "shortest
    // jump" strategy; §8.3 asks for the next linear occurrence, which loses the uncued-jump fixture:
    // see the R2 handback).
    let pick = -1;
    let pickDist = Infinity;
    for (let c = 0; c < bestRel.length; c++) {
      if (!(bestRel[c] <= best * 1.05)) continue;
      const dist = Math.abs(Math.trunc(startOf(c) + bestK[c] * H * kap) - cur);
      if (dist < pickDist) {
        pickDist = dist;
        pick = c;
      }
    }
    const rel = bestRel[pick];
    const k = bestK[pick];
    const ci = bestCi[pick];
    const start = startOf(pick);
    const isDense = pick >= nSec;
    res.rel = rel;
    const acting = mode === 'lost-only' && lost;
    let margin = acting ? 0.05 : 0.2;
    let need = acting ? 2 : 3;
    if (isDense) {
      margin = Math.max(margin, 1 - COARSE.denseRel);
      need = Math.max(need, COARSE.denseNeed);
    }
    if (strict) {
      margin = Math.max(margin, 1 - COARSE.strictRel);
      need = Math.max(need, COARSE.strictNeed);
    }
    if (rel < 1 - margin) {
      const implied = Math.trunc(start + k * H * kap);
      // The equivalence check: the candidate's reference passage against the incumbent's. They are
      // indistinguishable when they lie closer to each other than the live frames lie to the candidate
      // (R2 compared with the incumbent's cost, which by the triangle inequality rejected every strong
      // candidate: d(cand, inc) ≥ (1 − rel)·ci).
      let iBest = Infinity;
      for (let dl = -2; dl <= 2; dl++) {
        const c = this.segCost(cur - k * H * kap + dl * H, k, kap, idxCand);
        if (c < iBest) {
          iBest = c;
          idxInc.set(idxCand.subarray(0, k));
        }
      }
      this.segCost(start, k, kap, idxCand);
      const eqd = this.refDist(idxCand, idxInc, k);
      let equivalent = eqd < rel * ci;
      // The incumbent-hole guard: a passage that is mostly a reference hole cannot be told apart from anything.
      if (this.incMinActive > 0 && this.refActLR) {
        const last = this.refActLR.length - 1;
        let a = 0;
        for (let m = 0; m < k; m++) a += this.refActLR[Math.max(0, Math.min(last, idxInc[m]))];
        if (a / k < this.incMinActive) equivalent = true;
      }
      if (Math.abs(implied - cur) > barFrames && !equivalent) {
        if (this.pending !== null && Math.abs(this.pending - implied) < barFrames / 2) this.streak++;
        else this.streak = 1;
        this.pending = implied;
        if (this.streak >= need) {
          const info = { implied, candidate: start, rel, k, eq: eqd / Math.max(ci, 1e-9), dense: isDense };
          if (acting && !suppress) res.relocateTo = implied;
          else res.suggestion = info;
          this.pending = null;
          this.streak = 0;
        }
        return res;
      }
    }
    this.pending = null;
    this.streak = 0;
    return res;
  }
}
