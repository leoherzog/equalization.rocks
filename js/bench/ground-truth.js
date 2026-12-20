// Ground truth for scoring takes and synthetic warps (ARCHITECTURE.md §10.3, [GF §9.2]).
//
// - `engineTimeline(engineLog)`: the engine's x(t), a(t) and t(a) from a take's `engine.json` (the XSegments
//   the engine published while the take ran, else its TimeSegments replayed through a TimeMap).
// - `fixedRateGt(engineLog, rtS)`: fixed-rate takes, g(tCap) = a_engine(tCap − RT) (what the player heard when
//   they played; GF notes ±35 ms human asynchrony).
// - `silverGt(micF, refF, {…})`: free-tempo takes, an offline banded DTW with backtracking on the follower's own
//   features (a coarse subsequence DTW on 5-frame averages, then a full-rate DTW in a band around that path).
// - `syntheticGt(schedule, {equivalence, delayS})`: exact truth of a synthetic warp (Tier B), song position x of
//   live time t, with the song's equivalence classes attached.
// - `formEquivalence(sections, {bars, periods})`: musically equivalent song positions from the truth form (bars
//   of repeated sections map to each other; optionally every `period` bars inside a section group).
// - `liveFeatures(mono, {sr, frame0, profile})` and `liveOnsets(mono, sr, {frame0, profile})`: the follower's
//   features and onsets of a recorded signal (features.js + onsets.js, the same code the follower and the reference
//   use), with the follower profile of the take's reference (profile.js: its onset compression and gate), so a
//   bass or drums take is compared like with like. The default profile is the guitar recipe of before.
//
// A ground-truth function returns NaN where there is no truth (before the run, silent engine segments, outside
// the warp); scorers skip those frames. It carries `field`, the FollowerUpdate field it is compared with:
// 'arrSec' for engine-time truth (a), 'refSec' for song-position truth (x).
//
// Pure module: no window, document, navigator or Web Audio at import time.

import { TimeMap } from '../engine/timemap.js';
import { FeatureExtractor, Framer, FPS } from '../follow/features.js';
import { refActivity } from '../follow/gate.js';
import { pickOnsets } from '../follow/onsets.js';
import { FOLLOW_DEFAULTS } from '../follow/profile.js';

/** @typedef {import('../contracts/types.js').XSegment} XSegment */
/** @typedef {import('../contracts/types.js').TimeSegment} TimeSegment */
/** @typedef {import('../follow/profile.js').FollowProfile} FollowProfile */

/**
 * @typedef {((t: number) => number) & { field: 'arrSec'|'refSec', equivalent?: ((x: number) => number[])|null,
 *            x?: (t: number) => number, kind: string }} GroundTruth
 *   `x(t)` (when present) is the song position the truth refers to (for local beat lengths and equivalence)
 */

/**
 * Merge a newer XSegment list into an accumulated one, as the follower does with `fol/timemap`: everything
 * from the newer list's first t0 on is replaced (a piece that straddles it is cut there).
 * @param {XSegment[]} acc accumulated pieces (modified and returned)
 * @param {XSegment[]} segs newer pieces, in time order
 * @returns {XSegment[]}
 */
export function mergeXSegments(acc, segs) {
  if (!segs?.length) return acc;
  const t0 = segs[0].t0;
  let k = acc.length;
  while (k > 0 && acc[k - 1].t0 >= t0) k--;
  acc.length = k;
  if (k > 0 && acc[k - 1].t1 > t0) acc[k - 1] = { ...acc[k - 1], t1: t0 };
  for (const s of segs) acc.push({ t0: s.t0, t1: s.t1, x0: s.x0, a0: s.a0, rate: s.rate, active: s.active });
  return acc;
}

/**
 * Index of the piece in effect at t (last piece with t0 ≤ t), −1 before the first.
 * @param {{t0: number}[]} pieces sorted by t0
 * @param {number} t
 */
function pieceIndex(pieces, t) {
  let lo = 0;
  let hi = pieces.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (pieces[mid].t0 <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

/**
 * The engine's position functions from a take's engine log.
 * @param {{ xsegs?: XSegment[], segments?: TimeSegment[] }} engineLog
 * @returns {{ at(t: number): {x: number, a: number, active: boolean, rate: number} | null,
 *             aAt(t: number): number, xAt(t: number): number, tForA(a: number): number,
 *             t0: number, t1: number, source: 'xsegs'|'segments' }}
 *   `aAt`/`xAt` are NaN outside the log; `tForA` returns NaN when no active piece reaches a
 */
export function engineTimeline(engineLog) {
  /** @type {XSegment[]} */
  let pieces;
  let source;
  if (engineLog?.xsegs?.length) {
    pieces = engineLog.xsegs.map((s) => ({ ...s }));
    source = /** @type {const} */ ('xsegs');
  } else {
    // Replay the TimeSegments in the order they were sent (each replaces the later ones, §7.9 hunk 1).
    const tm = new TimeMap();
    for (const s of engineLog?.segments ?? []) tm.put(/** @type {any} */ ({ ...s, runId: s.runId ?? 0 }));
    pieces = tm.toXSegments();
    source = /** @type {const} */ ('segments');
  }
  pieces.sort((p, q) => p.t0 - q.t0);
  const first = pieces.length ? pieces[0].t0 : NaN;
  const last = pieces.length ? pieces[pieces.length - 1].t1 : NaN;
  /** @param {number} t */
  const at = (t) => {
    if (!Number.isFinite(t)) return null;
    const i = pieceIndex(pieces, t);
    if (i < 0) return null;
    const p = pieces[i];
    if (t >= p.t1 && i === pieces.length - 1 && Number.isFinite(p.t1)) return null;
    const dt = t - p.t0;
    return p.active
      ? { x: p.x0 + p.rate * dt, a: p.a0 + p.rate * dt, active: true, rate: p.rate }
      : { x: p.x0, a: p.a0, active: false, rate: 0 };
  };
  return {
    at,
    aAt: (t) => at(t)?.a ?? NaN,
    xAt: (t) => at(t)?.x ?? NaN,
    tForA(a) {
      for (const p of pieces) {
        if (!p.active || !(p.rate > 0)) continue;
        const aEnd = p.a0 + p.rate * (p.t1 - p.t0);
        if (a >= p.a0 && (a < aEnd || !Number.isFinite(p.t1))) return p.t0 + (a - p.a0) / p.rate;
      }
      return NaN;
    },
    t0: first,
    t1: last,
    source,
  };
}

/**
 * Fixed-rate ground truth [GF §9.2 item 1]: g(tCap) = a_engine(tCap − RT), NaN where the engine was silent.
 * @param {{ xsegs?: XSegment[], segments?: TimeSegment[] }} engineLog
 * @param {number} rtS round trip (plus the engine offset) in seconds
 * @returns {GroundTruth}
 */
export function fixedRateGt(engineLog, rtS) {
  const tl = engineTimeline(engineLog);
  const g = /** @type {GroundTruth} */ ((t) => {
    const p = tl.at(t - rtS);
    return p && p.active ? p.a : NaN;
  });
  g.field = 'arrSec';
  g.kind = 'fixed';
  g.x = (t) => {
    const p = tl.at(t - rtS);
    return p && p.active ? p.x : NaN;
  };
  g.equivalent = null;
  return g;
}

/**
 * Exact truth of a synthetic warp: song position x at live time t, from the warp's pieces (live time → x,
 * piecewise linear; a jump is a new piece). `delayS` shifts the truth later (the live signal reaches the
 * capture `delayS` after the backing that defines the warp).
 * @param {{t0: number, t1: number, x0: number, rate: number}[]} schedule
 * @param {{ equivalence?: ((x: number) => number[])|null, delayS?: number }} [opts]
 * @returns {GroundTruth}
 */
export function syntheticGt(schedule, { equivalence = null, delayS = 0 } = {}) {
  const pieces = [...schedule].sort((p, q) => p.t0 - q.t0);
  /** @param {number} t */
  const xOf = (t) => {
    const u = t - delayS;
    const i = pieceIndex(pieces, u);
    if (i < 0) return NaN;
    const p = pieces[i];
    if (u >= p.t1) return NaN;
    return p.x0 + p.rate * (u - p.t0);
  };
  const g = /** @type {GroundTruth} */ ((t) => xOf(t));
  g.field = 'refSec';
  g.kind = 'synthetic';
  g.x = xOf;
  g.equivalent = equivalence;
  return g;
}

/**
 * Musically equivalent song positions from a truth form [GF §10.1]: a position in bar `r` (counted from its
 * section's start) of a section of group G is equivalent to the same offset in every section of group G whose
 * length has that bar; with `periods[G] = p` also to bars r ± k·p inside those sections (sections whose
 * material repeats every p bars).
 * @param {{startBar: number, endBar: number, group?: string}[]} sections
 * @param {{ bars: {start: number, end: number}[], periods?: Record<string, number> }} opts
 * @returns {(x: number) => number[]} equivalent positions, x itself first
 */
export function formEquivalence(sections, { bars, periods = {} }) {
  const starts = bars.map((b) => b.start);
  /** @param {number} x */
  const barOf = (x) => {
    let lo = 0;
    let hi = starts.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (starts[mid] <= x) lo = mid + 1;
      else hi = mid;
    }
    return lo - 1;
  };
  return (x) => {
    const out = [x];
    if (!Number.isFinite(x)) return out;
    const b = barOf(x);
    if (b < 0 || b >= bars.length || x >= bars[b].end) return out;
    const s = sections.find((q) => b >= q.startBar && b < q.endBar);
    if (!s || !s.group) return out;
    const frac = (x - bars[b].start) / (bars[b].end - bars[b].start);
    const rel = b - s.startBar;
    const p = periods[s.group] > 0 ? Math.round(periods[s.group]) : 0;
    for (const q of sections) {
      if (q.group !== s.group) continue;
      const len = q.endBar - q.startBar;
      const rels = p ? Array.from({ length: Math.ceil(len / p) }, (_, k) => (rel % p) + k * p) : [rel];
      for (const r of rels) {
        if (r < 0 || r >= len) continue;
        const bb = q.startBar + r;
        if (bb === b) continue;
        const bar = bars[bb];
        if (!bar) continue;
        out.push(bar.start + frac * (bar.end - bar.start));
      }
    }
    return out;
  };
}

/**
 * The follower's features of a recorded mono signal (the reference recipe: F zeroed on frames that
 * `refActivity` calls inactive). Frames sit on the context-frame grid: frame `firstIdx + k` covers context
 * frames [(firstIdx + k)·hop, … + nfft).
 * @param {Float32Array} mono
 * @param {{ sr?: number, frame0?: number, profile?: Readonly<FollowProfile> }} [opts] `frame0` = context frame of
 *   mono[0]; `profile` = the reference's follower profile (`profileOfRef(ref.meta)`): F's onset compression and the
 *   gate's levels and hold, as computeReference applies them (default: today's recipe exactly)
 * @returns {{ F: Float32Array, n: number, D: number, NB: number, firstIdx: number, hop: number, nfft: number, sr: number,
 *             levelDb: Float32Array, flux: Float32Array, active: Uint8Array }}
 */
export function liveFeatures(mono, { sr = 44100, frame0 = 0, profile = FOLLOW_DEFAULTS } = {}) {
  const fe = new FeatureExtractor({ sr, onsetPow: profile.onsetPow });
  const { hop, nfft, D, NB } = fe;
  const framer = new Framer({ hop, nfft });
  /** @type {Float32Array[]} */
  const rows = [];
  const lv = [];
  const fx = [];
  let firstIdx = -1;
  const onFrame = (/** @type {number} */ idx, /** @type {number} */ _ws, /** @type {Float32Array} */ frame) => {
    if (firstIdx < 0) firstIdx = idx;
    const r = fe.process(frame);
    rows.push(r.F);
    lv.push(r.levelDb);
    fx.push(r.flux);
  };
  const chunk = 1 << 16;
  for (let at = 0; at < mono.length; at += chunk) framer.push(mono.subarray(at, Math.min(mono.length, at + chunk)), frame0 + at, onFrame);
  const n = rows.length;
  const F = new Float32Array(n * D);
  const levelDb = Float32Array.from(lv);
  const { active } = refActivity(levelDb, { fps: FPS, openDb: profile.gateOpenDb, closeDb: profile.gateCloseDb, holdS: profile.gateHoldS });
  for (let i = 0; i < n; i++) if (active[i]) F.set(rows[i], i * D);
  return { F, n, D, NB, firstIdx: Math.max(0, firstIdx), hop, nfft, sr, levelDb, flux: Float32Array.from(fx), active };
}

/**
 * Onset times of a recorded mono signal (closed-loop asynchrony, [GF §9.3]): the follower's onset picker on
 * the follower's features, gate = `refActivity`. A pick at frame i is reported at the centre of its window,
 * `(i·hop + nfft/2)/sr` (the frame whose window centre holds the onset, R2).
 * @param {Float32Array} mono
 * @param {number} [sr]
 * @param {{ frame0?: number, profile?: Readonly<FollowProfile> }} [opts] context frame of mono[0] (times are context
 *   seconds when given); the reference's follower profile, as for liveFeatures (the picker reads the uncompressed
 *   flux, so only the profile's gate changes the onsets)
 * @returns {number[]}
 */
export function liveOnsets(mono, sr = 44100, { frame0 = 0, profile = FOLLOW_DEFAULTS } = {}) {
  const f = liveFeatures(mono, { sr, frame0, profile });
  const picks = pickOnsets(f.flux, f.active, { fps: FPS });
  const out = [];
  for (let k = 0; k < picks.length; k++) if (picks[k]) out.push(((f.firstIdx + k) * f.hop + f.nfft / 2) / sr);
  return out;
}

/**
 * L1 distance between row i of A and row j of B (D values per row).
 * @param {Float32Array} A @param {number} i @param {Float32Array} B @param {number} j @param {number} D
 */
function dist(A, i, B, j, D) {
  let s = 0;
  const a = i * D;
  const b = j * D;
  for (let k = 0; k < D; k++) s += Math.abs(A[a + k] - B[b + k]);
  return s;
}

/**
 * Average every `m` rows (the last partial group averages what it has).
 * @param {Float32Array} F @param {number} n @param {number} D @param {number} m
 */
function decimate(F, n, D, m) {
  const nn = Math.ceil(n / m);
  const out = new Float32Array(nn * D);
  for (let g = 0; g < nn; g++) {
    const a = g * m;
    const b = Math.min(n, a + m);
    for (let i = a; i < b; i++) for (let k = 0; k < D; k++) out[g * D + k] += F[i * D + k];
    const inv = 1 / (b - a);
    for (let k = 0; k < D; k++) out[g * D + k] *= inv;
  }
  return { F: out, n: nn };
}

/**
 * Subsequence DTW (free start and end in B, all of A matched) inside a band: row i may use columns
 * [lo[i], hi[i]] of B. Steps (i−1, j−1), (i−1, j) and (i, j−1), each adding d(i, j). Returns, for every row
 * of A, the mean column of the optimal path in that row, and the path's total cost.
 * @param {Float32Array} A @param {number} nA @param {Float32Array} B @param {number} nB @param {number} D
 * @param {Int32Array} lo @param {Int32Array} hi inclusive column bounds per row
 * @returns {{ cols: Float64Array, cost: number }}
 */
function bandedSubseqDtw(A, nA, B, nB, D, lo, hi) {
  const width = new Int32Array(nA);
  const off = new Float64Array(nA + 1);
  for (let i = 0; i < nA; i++) {
    lo[i] = Math.max(0, Math.min(nB - 1, lo[i]));
    hi[i] = Math.max(lo[i], Math.min(nB - 1, hi[i]));
    width[i] = hi[i] - lo[i] + 1;
    off[i + 1] = off[i] + width[i];
  }
  // 0 = diagonal, 1 = from the row above (A advances), 2 = from the left (B advances), 3 = start.
  const dir = new Uint8Array(off[nA]);
  // Invariant: `cur` is +∞ everywhere before a row is computed; `prev` holds row i − 1 inside its band and +∞
  // elsewhere.
  let prev = new Float64Array(nB).fill(Infinity);
  let cur = new Float64Array(nB).fill(Infinity);
  for (let i = 0; i < nA; i++) {
    const a = lo[i];
    const b = hi[i];
    const base = off[i];
    for (let j = a; j <= b; j++) {
      const d = dist(A, i, B, j, D);
      if (i === 0) {
        // Free start anywhere in B; moving right along row 0 would only add cost.
        cur[j] = d;
        dir[base + j - a] = 3;
        continue;
      }
      let best = Infinity;
      let bd = 3;
      if (j > 0 && prev[j - 1] < best) { best = prev[j - 1]; bd = 0; }
      if (prev[j] < best) { best = prev[j]; bd = 1; }
      if (j > a && cur[j - 1] < best) { best = cur[j - 1]; bd = 2; }
      cur[j] = best + d;
      dir[base + j - a] = bd;
    }
    if (i > 0) prev.fill(Infinity, lo[i - 1], hi[i - 1] + 1);
    const t = prev;
    prev = cur;
    cur = t;
  }
  cur = prev;
  // `cur` holds the last row.
  let jEnd = lo[nA - 1];
  let cost = Infinity;
  for (let j = lo[nA - 1]; j <= hi[nA - 1]; j++) if (cur[j] < cost) { cost = cur[j]; jEnd = j; }
  const sum = new Float64Array(nA);
  const cnt = new Float64Array(nA);
  let i = nA - 1;
  let j = jEnd;
  for (;;) {
    sum[i] += j;
    cnt[i]++;
    const dcode = dir[off[i] + j - lo[i]];
    if (dcode === 3) break;
    if (dcode === 0) { i--; j--; } else if (dcode === 1) i--;
    else j--;
    if (i < 0) break;
  }
  const cols = new Float64Array(nA);
  for (let r = 0; r < nA; r++) cols[r] = cnt[r] ? sum[r] / cnt[r] : NaN;
  return { cols, cost };
}

/**
 * Offline "silver" ground truth for a free-tempo take [GF §9.2 item 2]: a banded DTW with backtracking between
 * the take's features and the reference's, on the same features. Stage 1 aligns `decim`-frame averages with a
 * full subsequence DTW; stage 2 aligns every frame inside ±`band` frames of the stage-1 path.
 * Valid for takes without navigation jumps in the player's part (the DTW path is monotonic).
 * @param {Float32Array} micF live features, nLive × D (liveFeatures().F)
 * @param {Float32Array} refF reference features, nRef × D (RefFeatures.F)
 * @param {{ D: number, band?: number, decim?: number, firstIdx?: number, hop?: number, sr?: number }} opts
 *   `firstIdx` = context-frame-grid index of micF's first row (liveFeatures().firstIdx)
 * @returns {GroundTruth & { cols: Float64Array, cost: number }} tCap (context seconds) → song x (s)
 */
export function silverGt(micF, refF, { D, band = 50, decim = 5, firstIdx = 0, hop = 882, sr = 44100 }) {
  const nA = Math.floor(micF.length / D);
  const nB = Math.floor(refF.length / D);
  if (!(nA > 1 && nB > 1)) throw new RangeError(`silverGt: need at least 2 frames on each side (${nA}, ${nB})`);
  let m = Math.max(1, Math.round(decim));
  while (Math.ceil(nA / m) * Math.ceil(nB / m) > 6e7) m++;
  const a = decimate(micF, nA, D, m);
  const b = decimate(refF, nB, D, m);
  const lo1 = new Int32Array(a.n).fill(0);
  const hi1 = new Int32Array(a.n).fill(b.n - 1);
  const coarse = bandedSubseqDtw(a.F, a.n, b.F, b.n, D, lo1, hi1);
  const lo2 = new Int32Array(nA);
  const hi2 = new Int32Array(nA);
  for (let i = 0; i < nA; i++) {
    const gi = Math.min(a.n - 1, (i + 0.5) / m - 0.5);
    const g0 = Math.max(0, Math.floor(gi));
    const g1 = Math.min(a.n - 1, g0 + 1);
    const f = Math.max(0, gi - g0);
    const c = (coarse.cols[g0] * (1 - f) + coarse.cols[g1] * f) * m + (m - 1) / 2;
    lo2[i] = Math.floor(c - band);
    hi2[i] = Math.ceil(c + band);
  }
  const fine = bandedSubseqDtw(micF, nA, refF, nB, D, lo2, hi2);
  const cols = fine.cols;
  const fps = sr / hop;
  const g = /** @type {GroundTruth & { cols: Float64Array, cost: number }} */ ((t) => {
    const u = t * fps - firstIdx;
    if (!(u >= 0) || u > nA - 1) return NaN;
    const i0 = Math.floor(u);
    const i1 = Math.min(nA - 1, i0 + 1);
    const f = u - i0;
    return ((cols[i0] * (1 - f) + cols[i1] * f) * hop) / sr;
  });
  g.field = 'refSec';
  g.kind = 'silver';
  g.x = g;
  g.equivalent = null;
  g.cols = cols;
  g.cost = fine.cost;
  return g;
}
