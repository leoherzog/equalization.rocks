// Bench metrics [GF §9.3] (ARCHITECTURE.md §10.3): alignment error, beat-unit error, time to recover after cues
// and jumps, false relocations, tempo error, closed-loop asynchrony, controller health, and the score of a take.
//
// Units: seconds for times and errors (names ending in `Ms` are milliseconds), `pct…` values are percentages
// (0–100), `…Rate` values are fractions (0–1). Every function is pure and deterministic.
//
// Error conventions (GF §9.3): e = (follower position) − g(tCap) over the frames a ground truth g covers, by
// default only gate-open frames of a running follower. With `equivalent`, the error is measured to the nearest
// musically equivalent song position (GF §10.1), so a follower one repeated section off scores 0.
//
// Pure module: no window, document, navigator or Web Audio at import time.

import { engineTimeline } from './ground-truth.js';

/** @typedef {import('../contracts/types.js').FollowerUpdate} FollowerUpdate */
/** @typedef {import('./ground-truth.js').GroundTruth} GroundTruth */

/** Matchmaker's ladder [GF §9.3], milliseconds. */
export const LADDER_MS = Object.freeze([50, 100, 500, 1000, 2000]);
/** Matchmaker's `TOLERANCES_IN_BEATS` [GF §9.3]. */
export const BEAT_TOLERANCES = Object.freeze([0.05, 0.1, 0.3, 0.5, 1, 2]);
/** Errors above this are excluded from AAE/MAE and counted as lost (Matchmaker's protocol). */
export const LOST_S = 2;
/** Time to recover: |e| must stay within tolerance this long [GF §9.3]. */
export const HOLD_S = 2;
/** Tempo settling tolerance after a step (2 %). */
export const SETTLE_TOL = 0.02;

/**
 * @typedef {{ errs: Float64Array, times: Float64Array, pos: Float64Array, beats: Float64Array, frames: Int32Array,
 *             field: string, n: number }} AlignmentSeries
 *   errs: signed error (s); times: tCap (s); pos: the truth position each error was measured against;
 *   beats: local beat length (s) per frame
 */

/**
 * The alignment error series of a follower run against a ground truth.
 * @param {FollowerUpdate[]} updates
 * @param {GroundTruth|((t: number) => number)} gt tCap → expected position (NaN = no truth)
 * @param {{ activeOnly?: boolean, excludeLastS?: number, end?: number, from?: number, to?: number,
 *           equivalent?: ((x: number) => number[])|null, field?: 'arrSec'|'refSec',
 *           beatLen?: number|((x: number) => number) }} [opts]
 *   activeOnly (default true): gate-open frames only; IDLE updates are always skipped. excludeLastS: drop frames
 *   after `end − excludeLastS` (`end` defaults to the last update's tCap). field defaults to `gt.field`, else
 *   'arrSec'. equivalent defaults to `gt.equivalent`. beatLen (default 0.5 s) may be a function of the truth
 *   position (`gt.x(t)` when the truth carries it, else the truth value).
 * @returns {AlignmentSeries}
 */
export function alignmentSeries(updates, gt, opts = {}) {
  const g = /** @type {any} */ (gt);
  const {
    activeOnly = true, excludeLastS = 0, from = -Infinity, to = Infinity,
    equivalent = g.equivalent ?? null, field = g.field ?? 'arrSec', beatLen = 0.5,
  } = opts;
  let end = opts.end;
  if (end === undefined) {
    end = -Infinity;
    for (const u of updates) if (u.tCap > end) end = u.tCap;
  }
  const last = /** @type {number} */ (end) - excludeLastS;
  const errs = [];
  const times = [];
  const pos = [];
  const beats = [];
  const frames = [];
  for (const u of updates) {
    if (u.state === 'IDLE') continue;
    if (activeOnly && !u.gateOpen) continue;
    const t = u.tCap;
    if (!(t >= from) || t > to || t > last) continue;
    const truth = gt(t);
    if (!Number.isFinite(truth)) continue;
    const v = /** @type {any} */ (u)[field];
    if (!Number.isFinite(v)) continue;
    let target = truth;
    if (equivalent) {
      let best = Math.abs(v - truth);
      for (const c of equivalent(truth)) {
        const d = Math.abs(v - c);
        if (d < best) { best = d; target = c; }
      }
    }
    const xTruth = typeof g.x === 'function' ? g.x(t) : truth;
    errs.push(v - target);
    times.push(t);
    pos.push(target);
    beats.push(typeof beatLen === 'function' ? beatLen(Number.isFinite(xTruth) ? xTruth : truth) : beatLen);
    frames.push(u.frame);
  }
  return {
    errs: Float64Array.from(errs), times: Float64Array.from(times), pos: Float64Array.from(pos),
    beats: Float64Array.from(beats), frames: Int32Array.from(frames), field, n: errs.length,
  };
}

/**
 * Signed alignment errors (s) of the evaluable frames [GF §9.3]; see `alignmentSeries` for the options.
 * @param {FollowerUpdate[]} updates
 * @param {GroundTruth|((t: number) => number)} gt
 * @param {Parameters<typeof alignmentSeries>[2]} [opts]
 * @returns {Float64Array}
 */
export function alignmentErrors(updates, gt, opts) {
  return alignmentSeries(updates, gt, opts).errs;
}

/** @param {ArrayLike<number>} sorted ascending @returns {number} */
function medianSorted(sorted) {
  const n = sorted.length;
  if (!n) return NaN;
  const m = n >> 1;
  return n % 2 ? sorted[m] : (sorted[m - 1] + sorted[m]) / 2;
}

/**
 * Nearest-rank percentile of an ascending array (p ∈ [0, 1]).
 * @param {ArrayLike<number>} sorted @param {number} p
 */
function rankPct(sorted, p) {
  if (!sorted.length) return NaN;
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}

/** @param {number} k @param {number} n */
const pct = (k, n) => (n ? (100 * k) / n : NaN);

/**
 * @typedef {{ n: number, median: number, mean: number, p95: number, max: number, bias: number,
 *             pct50: number, pct100: number, pctBeat: number, ladder: Record<string, number>,
 *             beatTol: Record<string, number>, aae: number, mae: number, lostRate: number }} ErrorSummary
 *   median/mean/p95/max of |e| and bias (signed mean) in seconds; pct… and ladder/beatTol in percent of frames;
 *   aae/mae = mean/median |e| over |e| ≤ 2 s; lostRate = share of frames with |e| > 2 s (0–1)
 */

/**
 * Summary statistics of an error series [GF §9.3].
 * @param {ArrayLike<number>} errs signed errors (s)
 * @param {number|ArrayLike<number>} [beatLen] the local beat length (s), one value or one per error
 * @returns {ErrorSummary}
 */
export function summarize(errs, beatLen = 0.5) {
  const n = errs.length;
  const abs = Float64Array.from(errs, Math.abs);
  const sorted = Float64Array.from(abs).sort();
  const beatOf = (/** @type {number} */ i) => (typeof beatLen === 'number' ? beatLen : beatLen[i]);
  let sum = 0;
  let signed = 0;
  let le50 = 0;
  let le100 = 0;
  let leBeat = 0;
  const ladder = LADDER_MS.map(() => 0);
  const tol = BEAT_TOLERANCES.map(() => 0);
  /** @type {number[]} */
  const kept = [];
  for (let i = 0; i < n; i++) {
    const a = abs[i];
    sum += a;
    signed += errs[i];
    if (a <= 0.05 + 1e-12) le50++;
    if (a <= 0.1 + 1e-12) le100++;
    const bl = beatOf(i);
    if (a <= bl + 1e-12) leBeat++;
    LADDER_MS.forEach((ms, k) => { if (a <= ms / 1000 + 1e-12) ladder[k]++; });
    BEAT_TOLERANCES.forEach((b, k) => { if (a <= b * bl + 1e-12) tol[k]++; });
    if (a <= LOST_S) kept.push(a);
  }
  kept.sort((p, q) => p - q);
  return {
    n,
    median: medianSorted(sorted),
    mean: n ? sum / n : NaN,
    p95: rankPct(sorted, 0.95),
    max: n ? sorted[n - 1] : NaN,
    bias: n ? signed / n : NaN,
    pct50: pct(le50, n),
    pct100: pct(le100, n),
    pctBeat: pct(leBeat, n),
    ladder: Object.fromEntries(LADDER_MS.map((ms, k) => [String(ms), pct(ladder[k], n)])),
    beatTol: Object.fromEntries(BEAT_TOLERANCES.map((b, k) => [String(b), pct(tol[k], n)])),
    aae: kept.length ? kept.reduce((s, v) => s + v, 0) / kept.length : NaN,
    mae: medianSorted(kept),
    lostRate: n ? (n - kept.length) / n : NaN,
  };
}

/**
 * Runs of consecutive evaluable frames more than one local beat off (a gap of `maxGapS` or more ends a run),
 * longest first: where a follower locked wrongly or lost the player.
 * @param {AlignmentSeries} series
 * @param {{ maxGapS?: number, top?: number }} [opts]
 * @returns {{ from: number, to: number, frames: number, worst: number, truthAt: number }[]}
 */
export function offBeatSpans(series, { maxGapS = 1, top = 6 } = {}) {
  const { errs, times, beats, pos, n } = series;
  const out = [];
  for (let i = 0; i < n;) {
    if (Math.abs(errs[i]) <= beats[i]) { i++; continue; }
    let j = i;
    let worst = 0;
    while (j < n && Math.abs(errs[j]) > beats[j] && (j === i || times[j] - times[j - 1] < maxGapS)) {
      worst = Math.max(worst, Math.abs(errs[j]));
      j++;
    }
    out.push({ from: times[i], to: times[j - 1], frames: j - i, worst, truthAt: pos[i] });
    i = j;
  }
  out.sort((p, q) => q.frames - p.frames);
  return out.slice(0, top);
}

/**
 * The first time after `tj` from which every evaluable frame stays within `tolAt(i)` for `holdS`; the series must
 * reach `t + holdS` (less one frame) for the hold to count. Infinity when it never holds.
 * @param {ArrayLike<number>} errs @param {ArrayLike<number>} times @param {number} tj
 * @param {(i: number) => number} tolAt @param {number} holdS
 */
function recoverFrom(errs, times, tj, tolAt, holdS) {
  const n = times.length;
  const tLast = n ? times[n - 1] : -Infinity;
  let k = 0;
  while (k < n && times[k] <= tj) k++;
  for (; k < n; k++) {
    if (Math.abs(errs[k]) > tolAt(k)) continue;
    if (times[k] + holdS > tLast + 0.021) return Infinity;
    let ok = true;
    for (let m = k + 1; m < n && times[m] <= times[k] + holdS; m++) {
      if (Math.abs(errs[m]) > tolAt(m)) { ok = false; break; }
    }
    if (ok) return times[k] - tj;
  }
  return Infinity;
}

/**
 * Time to recover after each cue or jump [GF §9.3]: the first time from which |e| ≤ 1 beat holds for 2 s (and the
 * same with ≤ 100 ms), and the landing error at the first downbeat after the event.
 * @param {ArrayLike<number>} errs signed errors (s)
 * @param {ArrayLike<number>} times tCap (s), ascending
 * @param {(number|{t: number, tDownbeat?: number|null})[]} events event times t_j (capture time), with the capture
 *   time of the first downbeat after each when known
 * @param {number|ArrayLike<number>} [beatLen] seconds, one value or one per error
 * @param {{ holdS?: number }} [opts]
 * @returns {{ events: {t: number, recoverS: number, recover100S: number, landingErr: number|null}[],
 *             medianRecoverS: number, maxRecoverS: number, medianRecover100S: number, maxRecover100S: number }}
 */
export function timeToRecover(errs, times, events, beatLen = 0.5, { holdS = HOLD_S } = {}) {
  const beatAt = (/** @type {number} */ i) => (typeof beatLen === 'number' ? beatLen : beatLen[i]);
  const out = events.map((ev) => {
    const t = typeof ev === 'number' ? ev : ev.t;
    const tDown = typeof ev === 'number' ? null : ev.tDownbeat ?? null;
    let landingErr = null;
    if (tDown !== null && Number.isFinite(tDown)) {
      for (let i = 0; i < times.length; i++) {
        if (times[i] >= tDown - 1e-9) {
          if (times[i] - tDown <= 0.5) landingErr = errs[i];
          break;
        }
      }
    }
    return {
      t,
      recoverS: recoverFrom(errs, times, t, beatAt, holdS),
      recover100S: recoverFrom(errs, times, t, () => 0.1, holdS),
      landingErr,
    };
  });
  const rs = out.map((e) => e.recoverS).sort((a, b) => a - b);
  const r1 = out.map((e) => e.recover100S).sort((a, b) => a - b);
  return {
    events: out,
    medianRecoverS: medianSorted(rs),
    maxRecoverS: rs.length ? rs[rs.length - 1] : NaN,
    medianRecover100S: medianSorted(r1),
    maxRecover100S: r1.length ? r1[r1.length - 1] : NaN,
  };
}

/**
 * False relocations per hour [GF §9.3]: coarse relocations or seeks on a take without jumps.
 * @param {number} count @param {number} durationS
 */
export function falseRelocationsPerHour(count, durationS) {
  return durationS > 0 ? (count * 3600) / durationS : NaN;
}

/**
 * A series `{t, k}` or a function, read at t (linear between samples; NaN outside).
 * @param {{t: ArrayLike<number>, k: ArrayLike<number|null>}|((t: number) => number)} s
 * @returns {{ at: (t: number) => number, t0: number, t1: number }}
 */
function seriesReader(s) {
  if (typeof s === 'function') return { at: s, t0: -Infinity, t1: Infinity };
  const ts = [];
  const ks = [];
  for (let i = 0; i < s.t.length; i++) {
    const v = s.k[i];
    if (v === null || v === undefined || !Number.isFinite(v) || !Number.isFinite(s.t[i])) continue;
    if (ts.length && s.t[i] <= ts[ts.length - 1]) continue;
    ts.push(s.t[i]);
    ks.push(/** @type {number} */ (v));
  }
  return {
    at(t) {
      const n = ts.length;
      if (!n || t < ts[0] || t > ts[n - 1]) return NaN;
      let lo = 0;
      let hi = n - 1;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (ts[mid] <= t) lo = mid;
        else hi = mid;
      }
      if (hi === lo) return ks[lo];
      const f = (t - ts[lo]) / (ts[hi] - ts[lo]);
      return ks[lo] + f * (ks[hi] - ks[lo]);
    },
    t0: ts.length ? ts[0] : NaN,
    t1: ts.length ? ts[ts.length - 1] : NaN,
  };
}

/**
 * The truth's tempo ratio κ_gt(t) = slope of g over a centred window [GF §9.3] (song seconds per capture second).
 * @param {(t: number) => number} gt
 * @param {ArrayLike<number>} times
 * @param {{ windowS?: number }} [opts]
 * @returns {{ t: number[], k: (number|null)[] }}
 */
export function kappaFromGt(gt, times, { windowS = 2 } = {}) {
  const t = [];
  const k = [];
  for (let i = 0; i < times.length; i++) {
    const a = gt(times[i] - windowS / 2);
    const b = gt(times[i] + windowS / 2);
    t.push(times[i]);
    k.push(Number.isFinite(a) && Number.isFinite(b) ? (b - a) / windowS : null);
  }
  return { t, k };
}

/**
 * Tempo error [GF §9.3]: median and RMS of |κ̂/κ_gt − 1| in percent, the lag that maximises the cross-
 * correlation of κ̂ with κ_gt (positive = κ̂ lags), and the settling time to within 2 % after each tempo step.
 * @param {{t: ArrayLike<number>, k: ArrayLike<number|null>}|((t: number) => number)} kappaHat estimated tempo
 * @param {{t: ArrayLike<number>, k: ArrayLike<number|null>}|((t: number) => number)} kappaGt true tempo
 * @param {{ dt?: number, maxLagS?: number, steps?: number[]|null, stepPct?: number, from?: number, to?: number }} [opts]
 *   steps: tempo step times (default: detected where κ_gt moves by more than `stepPct` % (default 1) within 0.5 s)
 * @returns {{ n: number, medianPct: number, rmsPct: number, maxPct: number, lagS: number|null,
 *             settling: {t: number, settleS: number}[] }}
 */
export function tempoError(kappaHat, kappaGt, { dt = 0.1, maxLagS = 10, steps = null, stepPct = 1, from = -Infinity, to = Infinity } = {}) {
  const h = seriesReader(kappaHat);
  const g = seriesReader(kappaGt);
  const t0 = Math.max(from, h.t0, g.t0);
  const t1 = Math.min(to, h.t1, g.t1);
  const T = [];
  const H = [];
  const G = [];
  if (Number.isFinite(t0) && Number.isFinite(t1)) {
    for (let t = t0; t <= t1 + 1e-9; t += dt) {
      const a = h.at(t);
      const b = g.at(t);
      if (Number.isFinite(a) && Number.isFinite(b) && b > 0) {
        T.push(t);
        H.push(a);
        G.push(b);
      }
    }
  }
  const n = T.length;
  const rel = H.map((a, i) => Math.abs(a / G[i] - 1));
  const sortedRel = [...rel].sort((a, b) => a - b);
  // Lag: the shift that maximises the correlation coefficient of κ̂(t) with κ_gt(t − L) over their overlap.
  let lagS = null;
  if (n > 4) {
    const varOf = (/** @type {number[]} */ a) => {
      const m = a.reduce((s, v) => s + v, 0) / a.length;
      return a.reduce((s, v) => s + (v - m) ** 2, 0) / a.length;
    };
    if (varOf(G) > 1e-12 && varOf(H) > 1e-12) {
      const maxL = Math.min(n - 4, Math.round(maxLagS / dt));
      let best = -Infinity;
      let bestL = 0;
      for (let L = -maxL; L <= maxL; L++) {
        const i0 = Math.max(0, L);
        const i1 = Math.min(n, n + L);
        const c = i1 - i0;
        if (c < 4) continue;
        let sh = 0;
        let sg = 0;
        for (let i = i0; i < i1; i++) { sh += H[i]; sg += G[i - L]; }
        sh /= c;
        sg /= c;
        let num = 0;
        let dh = 0;
        let dg = 0;
        for (let i = i0; i < i1; i++) {
          const a = H[i] - sh;
          const b = G[i - L] - sg;
          num += a * b;
          dh += a * a;
          dg += b * b;
        }
        const r = dh > 0 && dg > 0 ? num / Math.sqrt(dh * dg) : -Infinity;
        if (r > best + 1e-12) { best = r; bestL = L; }
      }
      lagS = bestL * dt;
    }
  }
  // Steps and settling.
  let stepTimes = steps;
  if (!stepTimes) {
    stepTimes = [];
    const w = Math.max(1, Math.round(0.5 / dt));
    let lastStep = -Infinity;
    for (let i = w; i < n; i++) {
      if (Math.abs(G[i] / G[i - w] - 1) * 100 > stepPct && T[i] - lastStep > 2) {
        stepTimes.push(T[i - w]);
        lastStep = T[i];
      }
    }
  }
  const settling = stepTimes.map((ts, k) => {
    const next = k + 1 < stepTimes.length ? stepTimes[k + 1] : Infinity;
    const idx = [];
    for (let i = 0; i < n; i++) if (T[i] >= ts && T[i] < next) idx.push(i);
    let settleS = Infinity;
    for (let a = 0; a < idx.length; a++) {
      let ok = true;
      for (let b = a; b < idx.length; b++) if (rel[idx[b]] > SETTLE_TOL) { ok = false; break; }
      if (ok) { settleS = T[idx[a]] - ts; break; }
    }
    return { t: ts, settleS };
  });
  return {
    n,
    medianPct: n ? 100 * medianSorted(sortedRel) : NaN,
    rmsPct: n ? 100 * Math.sqrt(rel.reduce((s, v) => s + v * v, 0) / n) : NaN,
    maxPct: n ? 100 * sortedRel[n - 1] : NaN,
    lagS,
    settling,
  };
}

/**
 * Closed-loop asynchrony [GF §9.3]: A_n = tCap_n − t_emit(g(tCap_n)) − RT for every live onset, where t_emit(s) is
 * when the engine emitted arrangement position s (from the engine log).
 * @param {number[]} onsets live onset capture times (context seconds)
 * @param {{ xsegs?: any[], segments?: any[] }} engineLog
 * @param {number} rtS
 * @param {{ gt: (t: number) => number }} opts the player's true position at capture time (arrangement seconds;
 *   a song-position truth is valid where a = x, i.e. a run without jumps)
 * @returns {{ n: number, medianAbs: number, mean: number, pct30: number, pct50: number, values: number[] }}
 */
export function asynchrony(onsets, engineLog, rtS, { gt }) {
  const tl = engineTimeline(engineLog);
  const values = [];
  for (const t of onsets) {
    const s = gt(t);
    if (!Number.isFinite(s)) continue;
    const te = tl.tForA(s);
    if (!Number.isFinite(te)) continue;
    values.push(t - te - rtS);
  }
  const abs = values.map(Math.abs).sort((a, b) => a - b);
  const n = values.length;
  return {
    n,
    medianAbs: medianSorted(abs),
    mean: n ? values.reduce((s, v) => s + v, 0) / n : NaN,
    pct30: pct(abs.filter((v) => v <= 0.03 + 1e-12).length, n),
    pct50: pct(abs.filter((v) => v <= 0.05 + 1e-12).length, n),
    values,
  };
}

/**
 * Controller health [GF §9.3] from the controller's ticks (`ControlDiag`: t, rate, kappaHat, seek, c).
 * @param {{t: number, rate?: number, kappaHat?: number, seek?: any, c?: number}[]} log
 * @param {{ binS?: number, driftWindowS?: number }} [opts]
 * @returns {{ ticks: number, durationS: number, rateJitter: number, seeks: number, seeksPerMin: number,
 *             kappaDriftPct: number, kappaDriftWindowS: number, timeC0S: number }}
 *   rateJitter = std of the rate change between consecutive `binS` (100 ms) bins; kappaDriftPct = relative change
 *   of κ̂ over the last `driftWindowS` (120 s, or the whole log when shorter)
 */
export function controllerHealth(log, { binS = 0.1, driftWindowS = 120 } = {}) {
  const ticks = log.filter((d) => Number.isFinite(d?.t));
  const n = ticks.length;
  if (!n) return { ticks: 0, durationS: 0, rateJitter: NaN, seeks: 0, seeksPerMin: NaN, kappaDriftPct: NaN, kappaDriftWindowS: 0, timeC0S: 0 };
  const t0 = ticks[0].t;
  const t1 = ticks[n - 1].t;
  const durationS = t1 - t0;
  // The last rate in every bin.
  const bins = new Map();
  for (const d of ticks) if (Number.isFinite(d.rate)) bins.set(Math.floor((d.t - t0) / binS), /** @type {number} */ (d.rate));
  const keys = [...bins.keys()].sort((a, b) => a - b);
  const deltas = [];
  for (let i = 1; i < keys.length; i++) if (keys[i] === keys[i - 1] + 1) deltas.push(bins.get(keys[i]) - bins.get(keys[i - 1]));
  const md = deltas.reduce((s, v) => s + v, 0) / (deltas.length || 1);
  const rateJitter = deltas.length ? Math.sqrt(deltas.reduce((s, v) => s + (v - md) ** 2, 0) / deltas.length) : NaN;
  const seeks = ticks.filter((d) => d.seek).length;
  const win = Math.min(driftWindowS, durationS);
  const kAt = (/** @type {number} */ t) => {
    let v = NaN;
    for (const d of ticks) {
      if (d.t > t) break;
      if (Number.isFinite(d.kappaHat)) v = /** @type {number} */ (d.kappaHat);
    }
    return v;
  };
  const kEnd = kAt(t1);
  const kStart = kAt(t1 - win);
  let timeC0S = 0;
  for (let i = 0; i + 1 < n; i++) if (ticks[i].c === 0) timeC0S += ticks[i + 1].t - ticks[i].t;
  return {
    ticks: n,
    durationS,
    rateJitter,
    seeks,
    seeksPerMin: durationS > 0 ? (seeks * 60) / durationS : NaN,
    kappaDriftPct: Number.isFinite(kStart) && kStart > 0 ? (100 * (kEnd - kStart)) / kStart : NaN,
    kappaDriftWindowS: win,
    timeC0S,
  };
}

/**
 * Score a take [GF §9.3, ARCHITECTURE.md §10.3]. `gt` is the take's ground truth (fixedRateGt for fixed-rate
 * takes, silverGt for follow takes); the take's parts are its JSON files.
 * @param {{ meta: any, engine: any, updates: FollowerUpdate[], controller?: any[], cues?: any[],
 *           relocations?: number, audio?: any }} take
 * @param {{ gt: GroundTruth, gtSource: string, beatLen?: number|((x: number) => number), kappaGt?: any,
 *           onsets?: number[]|null, rtS?: number, excludeLastS?: number, equivalent?: ((x: number) => number[])|null,
 *           grid?: { barLenAt(x: number): number }|null }} o
 *   grid: bar lengths for the landing error (the first downbeat after a jump's landing bar line); without it a bar
 *   is four local beats
 * @returns {object} score.json content
 */
export function scoreTake(take, { gt, gtSource, beatLen = 0.5, kappaGt = null, onsets = null, rtS = 0, excludeLastS = 0, equivalent, grid = null }) {
  const { meta, engine, updates } = take;
  const series = alignmentSeries(updates, gt, { beatLen, excludeLastS, ...(equivalent !== undefined ? { equivalent } : {}) });
  const alignment = summarize(series.errs, series.beats);
  // Cue and jump events: committed navigation edges heard during the take (the player's sound crosses them RT
  // after the engine emitted the bar line); the landing error is read one bar after the landing bar line.
  const tl = engineTimeline(engine ?? {});
  const barOf = (/** @type {number} */ x) => (grid ? grid.barLenAt(x) : 4 * (typeof beatLen === 'function' ? beatLen(x) : beatLen));
  const edges = (engine?.edges ?? []).filter((e) => e.event === 'edge-committed' && e.kind !== 'end' && Number.isFinite(e.tBar));
  const events = edges.map((e) => {
    const rate = tl.at(e.tBar + 1e-3)?.rate || 1;
    return { t: e.tBar + rtS, tDownbeat: e.tBar + rtS + barOf(e.landX) / rate };
  });
  const recover = events.length ? timeToRecover(series.errs, series.times, events, series.beats) : null;
  const durationS = (meta?.frames ?? 0) / (meta?.sampleRate || 44100);
  const relocations = take.relocations ?? 0;
  const jumps = edges.length;
  // Tempo: the controller's κ̂ in follow mode, else the follower's own κ_meas.
  const ctl = take.controller ?? [];
  const hat = ctl.length
    ? { t: ctl.map((d) => d.t), k: ctl.map((d) => d.kappaHat ?? null) }
    : { t: updates.map((u) => u.tCap), k: updates.map((u) => u.kappaMeas) };
  const kg = kappaGt ?? kappaFromGt(typeof gt.x === 'function' ? gt.x : gt, series.times);
  const tempo = tempoError(hat, kg);
  const async = onsets && onsets.length ? asynchrony(onsets, engine, rtS, { gt }) : null;
  const health = ctl.length ? controllerHealth(ctl) : null;
  const cal = meta?.calibration ?? null;
  const reported = cal ? ((cal.baseLatency ?? 0) + (cal.outputLatency ?? 0)) * 1000 : NaN;
  return {
    version: 1,
    takeId: meta?.takeId ?? null,
    mode: meta?.mode ?? null,
    gtSource,
    field: series.field,
    equivalent: Boolean(equivalent ?? /** @type {any} */ (gt).equivalent),
    frames: series.n,
    durationS,
    alignment,
    recover,
    offBeatSpans: offBeatSpans(series),
    jumps,
    relocations,
    falseRelocationsPerHour: jumps === 0 ? falseRelocationsPerHour(relocations, durationS) : null,
    tempo,
    asynchrony: async ? { ...async, values: undefined } : null,
    controller: health,
    latency: cal ? {
      method: cal.method, rttMs: cal.rttMs, jitterMs: cal.jitterMs, engineOffsetMs: cal.engineOffsetMs,
      reportedMs: reported, diffMs: cal.rttMs - reported,
    } : null,
    audio: take.audio ?? null,
  };
}
