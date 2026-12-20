// TempoController (ARCHITECTURE.md §8.5, [GF §7.2] with the §8.5 amendments): turns follower updates
// into the playback rate (and, rarely, a seek) on every engine tick.
//
// The core law is GF §7.2 exactly: knob f ∈ [0, 1] (0 = the band leads, 1 = it follows), τ_κ = 20 − 17.5f,
// τ_lead = 15 + 105f, H = 8 − 7f beats, δ = 40 − 25f ms, Δκmax = 0.05 + 0.20f, slew ≤ 0.2/s; κ̂ is held in
// SILENT/LOST for 8 s and then relaxed to κ_ref. The §8.5 amendments:
//   1. relative rate limits: the rate stays in `tickCtx.rateLimits` (relative to κ_ref, §7.4), and so does κ̂;
//   2. κ_meas is the least-squares slope of (tCap, arrSec − remapSec), so a seek's remap step does not bend it;
//   3. the phase error, the bias estimator and the spiral guard use TRACK updates only; outside TRACK (or with
//      an update older than 100 ms) the command is clamp(κ̂) without phase correction or seek;
//   4. seeks of at most one bar, only in TRACK with c ≥ 0.5, no navigation edge pending and outside the lockout
//      (until the follower applied the previous seek's remap, plus 2 beats); |e| > 1 bar for more than 2 beats
//      means the player left the band's place: "band leads" (κ̂ held, no seeks) until |e| < ½ bar;
//   5. an online bias estimator b = LP(e) (one pole, τ 25 s, ±60 ms) subtracted from e before the dead-band;
//      the value persisted as Calibration.biasMs (follow-service) is its settled-ticks-only twin `storedBiasS`;
//   6. a spiral guard: |mean e'| over the last 20 s of TRACK above a threshold while κ̂ moves the way that
//      sign would drive it freezes κ̂ for 10 s, halves f for the rest of the run and raises a warning.
// Fix round 4 (T3): a run that resumes following mid-run (`newRun({resume: true})`) may close the band's lag with
// one catch-up seek inside its first lock's probation (CONTROL.resumeSeekAfterS, resumeSeekMinS).
// Fix round 4 (T4): a latency guard for the configuration the spiral guard leaves unarmed (a measured round trip with
// the bias estimator on): when the learned bias has had to hold an implausibly large offset (|b| ≥ 45 ms) for 30 s
// while the phase error still pushes the same way and κ̂ keeps running away, the round trip no longer matches the
// calibration (a different output device, Bluetooth after a wired calibration). The guard then takes the offset into
// b (range widened to ±300 ms for the rest of the follow session), halves f, raises `diag.latency` (follow-service
// warns) and stops the learned bias from being saved.
//
// Pure module: no browser globals, no clocks. Every time is a context time handed in by the caller (the tick's
// `now`, the update's `tCap`, the update's receive time), so the controller-sim test drives it bit for bit.

/** @typedef {import('../contracts/types.js').FollowerUpdate} FollowerUpdate */
/** @typedef {import('../contracts/types.js').TickCtx} TickCtx */

/**
 * Controller constants. Values named in GF §7.2 / §8.5 keep their names there; the spiral guard's numbers
 * were tuned on the controller simulation (test/unit/controller-sim.test.mjs, R3 handback).
 */
export const CONTROL = Object.freeze({
  /** Default knob f ("Who keeps time", UI "The band": 0 leads … 1 follows). */
  knob: 0.6,
  /** Engine tick period (TIMING.tickMs), used for the first tick after a reset. */
  tickS: 0.025,
  /** Rate slew limit, per second (2 % per 100 ms). */
  slewPerS: 0.2,
  /** κ̂ is held this long in SILENT/LOST (or without fresh updates), then relaxed to κ_ref with τ_lead/4. */
  holdS: 8,
  /** An update received longer ago than this is stale (no phase correction, no seek). */
  staleS: 0.1,
  /** Without a receive time, an update is taken as received this long after its window start (NFFT + hop). */
  arrivalS: 2048 / 44100 + 882 / 44100,
  /**
   * κ_meas window [tCap − kappaWinS, tCap − kappaLagS], with ≥ kappaMinS of points (at updateHz) from TRACK/SETTLE
   * updates with c ≥ kappaMinConf. §8.5 item 2 has c ≥ 0.5; the follower's c sits near 0 for 10–20 s in choruses
   * while its position is accurate (R3 handback), which froze κ̂ exactly where the tempo moved, so the gate is the
   * state alone. Position jumps restart the regression (kappaJumpS), and so does the end of "band leads".
   */
  kappaWinS: 4,
  kappaLagS: 0.5,
  kappaMinS: 2,
  kappaMinConf: 0,
  updateHz: 50,
  /**
   * Confidence used for the phase correction and the κ̂ update in TRACK: max(c, trackConfFloor). GF weights both
   * by c; the follower's c (R2, GF §5.3) is a relative-cost surprise measure that sits near 0 for 10–20 s at a
   * time in choruses while the position is accurate, which took the band's authority away exactly there (R3
   * handback). TRACK itself, the probation and "band leads" guard against wrong positions; c still gates seeks,
   * κ_meas and the bias.
   */
  trackConfFloor: 1,
  /** Probation after the follower (re-)enters TRACK: no seeks, no correction beyond probationMaxBeats. */
  probationS: 4,
  /** In probation an error above this many beats is not corrected (held) … */
  probationHoldBeats: 1,
  /** … and a suspected wrong lock (band leads entered in probation) ends below this many beats. */
  probationMaxBeats: 0.5,
  /**
   * A suspected wrong lock is also left once the follower's positions have been consistent (κ_meas plausible) and
   * within half a bar for this long (the κ_meas window, so that it no longer covers the wrong lock).
   */
  suspectTrustS: 4,
  /** The bias learns only from updates with at least this confidence. */
  biasMinConf: 0.5,
  /** A step of more than this in (arrSec − remapSec) between two updates restarts the κ_meas regression. */
  kappaJumpS: 0.2,
  /** Seeks: c ≥ 0.5; |e| ≥ ½ beat for ≥ 2 beats, or |e| ≥ 1 beat, or |r_cmd − κ̂| > 0.15 for ≥ 1 beat. */
  seekMinConf: 0.5,
  seekHalfBeatHoldBeats: 2,
  seekRateDev: 0.15,
  seekRateDevHoldBeats: 1,
  /**
   * Resumed run (follow switched back on mid-run, the follower seeded at the player's extrapolated position; fix
   * round 4, T3): one catch-up seek once the run's first lock has held this long in TRACK with c ≥ seekMinConf …
   */
  resumeSeekAfterS: 1,
  /** … when |e − b| is at least this (and at most a beat: the probation holds larger errors). */
  resumeSeekMinS: 0.1,
  /** After a seek: no further seek until the follower applied its remap, plus this many beats. */
  lockoutBeats: 2,
  /** A seek whose remap never arrives (refused by the engine) releases the lockout after 2 bars + this. */
  lockoutTimeoutS: 1.5,
  /** |e| > 1 bar for more than this many beats in TRACK → "band leads" until |e| < ½ bar. */
  bandLeadsBeats: 2,
  /** Bias estimator (§8.5 item 5). */
  biasTauS: 25,
  biasMaxMs: 60,
  /** The bias learns only from TRACK ticks with |e| below this many beats (seek transients stay out). */
  biasMaxErrBeats: 0.5,
  /** Shortest time constant of the bias estimator's warm start (no stored bias yet). */
  biasWarmMinS: 1,
  /** Learning time (s of TRACK) during which the bias learns with the wider tempo tolerance biasFreeKappaTol. */
  biasFreeS: 10,
  biasFreeKappaTol: 0.01,
  /** Then it learns with weight 1 − |κ_meas − κ̂| / biasKappaTol (nothing while the tempi differ more). */
  biasKappaTol: 0.005,
  /**
   * The value saved as Calibration.biasMs (`storedBiasS`) is the mean phase error over settled TRACK ticks only:
   * after the probation, c ≥ biasMinConf, |κ_meas − κ̂| ≤ biasKappaTol and e − b inside the dead-band (the
   * controller is not correcting). It is offered for saving after storedBiasMinS of such ticks; otherwise the
   * stored value is left as it was. The operational b also absorbs the phase lag of a player who keeps changing
   * tempo (an open-loop take: ≈ 55 ms in the follow spec), which must not become the next session's start value.
   */
  storedBiasMinS: 20,
  /** Spiral guard (§8.5 item 6; numbers tuned on the simulation, see the R3 handback). */
  spiralMeanMs: 25,
  spiralWindowS: 20,
  spiralSlopeWindowS: 60,
  spiralSlopeMinS: 40,
  spiralSlopePerMin: 0.025,
  spiralFreezeS: 10,
  /**
   * Latency guard (fix round 4, T4), armed with a measured round trip and the bias estimator on, where the spiral
   * guard is not: a bias of at least latencyBiasMs held for latencyBiasHoldS of TRACK ticks, a mean e' over the last
   * spiralWindowS beyond spiralMeanMs with the sign of b, and κ̂'s least-squares slope over the last
   * latencySlopeWindowS (≥ latencySlopeMinS of history) beyond spiralSlopePerMin the same way, all holding together
   * for latencyHoldS. Tuned on the simulation (T4 handback): +120 ms fires at 48.65–49.15 s on every seed; no exact-RT,
   * drift, open-loop or seek case of controller-sim shows the evidence at all; follow-spec takes before integration
   * round 3's onset-scale floor (b pinned at 60 ms on an accelerating take) showed it for 11.5 s at most.
   */
  latencyBiasMs: 45,
  latencyBiasHoldS: 30,
  latencySlopeWindowS: 30,
  latencySlopeMinS: 25,
  latencyHoldS: 15,
  /** After it fires the estimator may hold up to this offset for the rest of the follow session (Bluetooth: 150–250 ms). */
  latencyWideMs: 300,
});

/**
 * GF §7.2 knob parameters.
 * @param {number} f knob in [0, 1]
 * @returns {{ tauKappa: number, tauLead: number, hBeats: number, deltaS: number, dKappaMax: number }}
 */
export function knobParams(f) {
  const k = Math.min(1, Math.max(0, f));
  return {
    tauKappa: 20 - 17.5 * k,
    tauLead: 15 + 105 * k,
    hBeats: 8 - 7 * k,
    deltaS: (40 - 25 * k) / 1000,
    dKappaMax: 0.05 + 0.2 * k,
  };
}

/** @param {number} v @param {number} lo @param {number} hi */
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

/**
 * Least-squares slope of y over x (null with fewer than two distinct x).
 * @param {ArrayLike<number>} xs
 * @param {ArrayLike<number>} ys
 * @param {number} n
 * @returns {number|null}
 */
export function lsSlope(xs, ys, n) {
  if (n < 2) return null;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i++) { mx += xs[i]; my += ys[i]; }
  mx /= n;
  my /= n;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx;
    sxx += dx * dx;
    sxy += dx * (ys[i] - my);
  }
  return sxx > 0 ? sxy / sxx : null;
}

/**
 * κ_meas (§8.5 item 2): the least-squares slope of (tCap, arrSec − remapSec) over the updates of the current run
 * in [tCap − 4 s, tCap − 0.5 s] that are TRACK or SETTLE with c ≥ CONTROL.kappaMinConf (0 as built, deviation 2:
 * any c; §8.5 item 2 has 0.5), given ≥ 2 s of such points.
 */
export class KappaMeter {
  /** @param {{ capacity?: number }} [o] */
  constructor({ capacity = 512 } = {}) {
    this.cap = capacity;
    this.t = new Float64Array(capacity);
    this.y = new Float64Array(capacity);
    this.ok = new Uint8Array(capacity);
    this.n = 0;
    this.bx = new Float64Array(capacity);
    this.by = new Float64Array(capacity);
    /** @type {number|null} */
    this.value = null;
  }

  reset() {
    this.n = 0;
    this.value = null;
  }

  /**
   * Add one update and recompute κ_meas.
   * @param {number} tCap
   * @param {number} y arrSec − remapSec
   * @param {boolean} ok TRACK/SETTLE with c ≥ CONTROL.kappaMinConf (0 as built)
   * @returns {number|null}
   */
  push(tCap, y, ok) {
    // A jump in the reported position (a re-seed, a relocation, a player who skipped ahead) starts a new
    // regression: a slope across it would be meaningless. A seek's remap is not a jump here (y has it removed).
    if (this.n > 0) {
      const p = (this.n - 1) % this.cap;
      if (Math.abs((y - this.y[p]) - (tCap - this.t[p])) > CONTROL.kappaJumpS) this.n = 0;
    }
    const s = this.n % this.cap;
    this.t[s] = tCap;
    this.y[s] = y;
    this.ok[s] = ok ? 1 : 0;
    this.n++;
    const lo = tCap - CONTROL.kappaWinS - 1e-9;
    const hi = tCap - CONTROL.kappaLagS + 1e-9;
    let m = 0;
    const len = Math.min(this.n, this.cap);
    for (let k = this.n - len; k < this.n; k++) {
      const q = k % this.cap;
      if (!this.ok[q] || this.t[q] < lo || this.t[q] > hi) continue;
      // Centre on the latest time for numerical range.
      this.bx[m] = this.t[q] - tCap;
      this.by[m] = this.y[q];
      m++;
    }
    this.value = m >= CONTROL.kappaMinS * CONTROL.updateHz ? lsSlope(this.bx, this.by, m) : null;
    return this.value;
  }
}

/**
 * A time-stamped ring for windowed means and slopes.
 */
class TimeRing {
  /** @param {number} capacity */
  constructor(capacity) {
    this.cap = capacity;
    this.t = new Float64Array(capacity);
    this.v = new Float64Array(capacity);
    this.n = 0;
    this.bx = new Float64Array(capacity);
    this.by = new Float64Array(capacity);
  }

  clear() { this.n = 0; }

  /** @param {number} t @param {number} v */
  push(t, v) {
    const s = this.n % this.cap;
    this.t[s] = t;
    this.v[s] = v;
    this.n++;
  }

  /** Oldest time still held (Infinity when empty). */
  oldest() {
    if (!this.n) return Infinity;
    return this.t[(this.n - Math.min(this.n, this.cap)) % this.cap];
  }

  /**
   * Mean of the values with t ≥ from, and the time span they cover.
   * @param {number} from
   */
  meanSince(from) {
    let s = 0;
    let m = 0;
    let first = Infinity;
    const len = Math.min(this.n, this.cap);
    for (let k = this.n - len; k < this.n; k++) {
      const q = k % this.cap;
      if (this.t[q] < from) continue;
      if (this.t[q] < first) first = this.t[q];
      s += this.v[q];
      m++;
    }
    return { mean: m ? s / m : 0, count: m, first };
  }

  /**
   * Least-squares slope (per second) of the values with t ≥ from, and the span covered.
   * @param {number} from
   * @param {number} ref subtracted from the times (numerical range)
   */
  slopeSince(from, ref) {
    let m = 0;
    let first = Infinity;
    const len = Math.min(this.n, this.cap);
    for (let k = this.n - len; k < this.n; k++) {
      const q = k % this.cap;
      if (this.t[q] < from) continue;
      if (this.t[q] < first) first = this.t[q];
      this.bx[m] = this.t[q] - ref;
      this.by[m] = this.v[q];
      m++;
    }
    return { slope: lsSlope(this.bx, this.by, m), first };
  }
}

/**
 * @typedef {object} ControlDiag
 * @property {number} t tick time (context s)
 * @property {'track'|'settle'|'probation'|'hold'|'relax'|'stale'|'band-leads'|'frozen'|'idle'} mode  `hold`: SILENT/LOST, κ̂ held;
 *   `relax`: held for 8 s, now relaxing to κ_ref; `stale`: no update for 100 ms; `frozen`: the spiral guard fired
 * @property {string|null} state the latest update's state (null when none)
 * @property {number} c confidence used
 * @property {number|null} e phase error a* − a_plan (arrangement s), TRACK only
 * @property {number|null} eBias e − b
 * @property {number} b learned bias (s)
 * @property {number} kappaHat κ̂
 * @property {number|null} kappaMeas
 * @property {number|null} rCmd
 * @property {number} rate commanded rate
 * @property {{ deltaS: number, quantize: 'beat'|'bar' } | null} seek
 * @property {boolean} lockout
 * @property {boolean} bandLeads
 * @property {boolean} spiral the spiral guard (or the latency guard) fired on this tick
 * @property {boolean} [latency] the latency guard fired on this tick (fix round 4: the round trip looks wrong)
 * @property {number} knob the effective knob f
 */

/**
 * The follow-mode rate controller. Feed it every follower update (`onUpdate`), tell it when the follower applied
 * a seek's remap (`onSeekApplied`), and call `command(tickCtx)` on every engine tick.
 */
export class TempoController {
  /**
   * @param {{ knob?: number, biasTauS?: number, biasMaxMs?: number, bias?: boolean, spiralGuard?: boolean,
   *           meter?: number }} [o]
   *   `bias: false` turns the online bias estimator off (b stays at its start value, 0 by default);
   *   `spiralGuard: false` disables the guard (simulation baselines).
   */
  constructor({ knob = CONTROL.knob, biasTauS = CONTROL.biasTauS, biasMaxMs = CONTROL.biasMaxMs, bias = true, spiralGuard = true, meter = 4 } = {}) {
    this.biasTauS = biasTauS;
    this.biasMaxS = biasMaxMs / 1000;
    this.biasEnabled = bias;
    this.spiralGuardEnabled = spiralGuard;
    this.meter = meter;
    /** The knob as set by the user. */
    this.knob = clamp(knob, 0, 1);
    /** The knob in use (halved for the rest of the run when the spiral guard fires). */
    this.knobEff = this.knob;
    /** RT_cal + engineOffset + o_feel − b_alg (s). */
    this.rtEffS = 0;
    /** The round trip was measured by a loopback (false: the browser's estimate). */
    this.latencyMeasured = true;
    /** Learned bias b (s). */
    this.biasS = 0;
    /** TRACK time the bias has learned from (drives the warm start). */
    this.biasLearnedS = 0;
    /** Mean phase error over settled TRACK ticks (s), and the settled time it covers (CONTROL.storedBiasMinS). */
    this.settledBiasS = 0;
    this.settledS = 0;
    /** κ̂. */
    this.kappaHat = 1;
    this.kappa = new KappaMeter();
    this.eRing = new TimeRing(2048);
    this.kRing = new TimeRing(4096);
    /** Times the spiral guard fired in this run. */
    this.spiralCount = 0;
    /**
     * The latency guard fired in this follow session (fix round 4): b may then hold up to ±latencyWideMs, and the
     * learned bias is not offered for saving. Cleared by reset() and by a changed round trip (setLatency).
     */
    this.latencyAlarm = false;
    /** The bias estimator's range (s): ±biasMaxMs, or ±latencyWideMs once the latency guard fired. */
    this.biasLimS = this.biasMaxS;
    /** Seeks requested in this run. */
    this.seeks = 0;
    this.#clearRun();
  }

  #clearRun() {
    /** @type {FollowerUpdate|null} */
    this.update = null;
    this.updateRecvT = -Infinity;
    this.lastRunId = /** @type {number|null} */ (null);
    this.lastRemapSec = 0;
    /** When the follower last entered TRACK (starts the probation). */
    this.trackSince = -Infinity;
    this.kappa.reset();
    this.eRing.clear();
    this.kRing.clear();
    this.lastNow = /** @type {number|null} */ (null);
    this.lastRate = /** @type {number|null} */ (null);
    this.holdSince = /** @type {number|null} */ (null);
    this.freezeUntil = -Infinity;
    this.halfBeatSince = /** @type {number|null} */ (null);
    this.rateDevSince = /** @type {number|null} */ (null);
    this.overBarSince = /** @type {number|null} */ (null);
    this.bandLeads = false;
    /** Band leads was entered in probation (a suspected wrong lock): it ends at |e| < ½ beat, not ½ bar. */
    this.suspectLock = false;
    /** Since when κ_meas has been defined and plausible (null: not now). */
    this.plausibleSince = /** @type {number|null} */ (null);
    /** @type {{ requestedAt: number, appliedAt: number|null, beatS: number, barS: number } | null} */
    this.lockout = null;
    this.spiralWarned = false;
    this.knobEff = this.knob;
    /** A resumed run whose catch-up seek is still allowed (newRun({resume: true}), fix round 4). */
    this.resume = false;
    /** Latency guard evidence (fix round 4): since when |b| ≥ latencyBiasMs, and since when all of it holds. */
    this.bigBiasSince = /** @type {number|null} */ (null);
    this.latencySince = /** @type {number|null} */ (null);
  }

  /** @param {number} f knob in [0, 1] (0 = the band leads, 1 = it follows) */
  setKnob(f) {
    if (!Number.isFinite(f)) throw new TypeError(`TempoController.setKnob: bad value ${f}`);
    const halved = this.knobEff < this.knob - 1e-12;
    this.knob = clamp(f, 0, 1);
    this.knobEff = halved ? this.knob / 2 : this.knob;
  }

  /** @param {number} meter beats per bar (bar length = meter × local beat length) */
  setMeter(meter) {
    if (!(meter > 0)) throw new RangeError(`TempoController.setMeter: bad meter ${meter}`);
    this.meter = meter;
  }

  /**
   * Latency inputs [GF §7.2, §8]: RT_eff = rtS + engineOffsetS + feelS − bAlgS. `biasS` sets the learned bias's
   * start value (Calibration.biasMs / 1000). `measured` is false for the browser's latency estimate (it arms the
   * spiral guard behind the bias estimator).
   * @param {{ rtS?: number, engineOffsetS?: number, feelS?: number, bAlgS?: number, biasS?: number, measured?: boolean }} o
   */
  setLatency({ rtS = 0, engineOffsetS = 0, feelS = 0, bAlgS = 0, biasS, measured = true } = {}) {
    this.latencyMeasured = measured !== false;
    for (const [k, v] of Object.entries({ rtS, engineOffsetS, feelS, bAlgS })) {
      if (!Number.isFinite(v)) throw new TypeError(`TempoController.setLatency: bad ${k} ${v}`);
    }
    const rtEff = rtS + engineOffsetS + feelS - bAlgS;
    // A different round trip (a new measurement while following) answers the latency guard's warning.
    if (this.latencyAlarm && Math.abs(rtEff - this.rtEffS) > 1e-3) this.#clearLatencyAlarm();
    this.rtEffS = rtEff;
    if (biasS !== undefined) {
      if (!Number.isFinite(biasS)) throw new TypeError(`TempoController.setLatency: bad biasS ${biasS}`);
      this.biasS = clamp(biasS, -this.biasMaxS, this.biasMaxS);
      // A stored (learned) bias is trusted at the full time constant; 0 means "nothing learned yet".
      this.biasLearnedS = biasS !== 0 ? this.biasTauS : 0;
      this.settledBiasS = this.biasS;
      this.settledS = 0;
    }
  }

  /**
   * The learned bias to persist as Calibration.biasMs / 1000: the mean phase error over settled TRACK ticks
   * (CONTROL.storedBiasMinS), or null when there were too few of them (keep the stored value).
   * @returns {number|null}
   */
  get storedBiasS() {
    // After the latency guard fired the calibration itself is in doubt: nothing learned against it is kept.
    if (!this.biasEnabled || this.latencyAlarm || this.settledS < CONTROL.storedBiasMinS) return null;
    return clamp(this.settledBiasS, -this.biasMaxS, this.biasMaxS);
  }

  /**
   * Start over (follow switched on): κ̂ = kappa, every history cleared. The learned bias stays.
   * @param {{ kappa?: number }} [o]
   */
  reset({ kappa = 1 } = {}) {
    if (!Number.isFinite(kappa)) throw new TypeError(`TempoController.reset: bad kappa ${kappa}`);
    this.kappaHat = kappa;
    this.spiralCount = 0;
    this.seeks = 0;
    this.#clearLatencyAlarm();
    this.#clearRun();
  }

  /** Back to the normal bias range (fix round 4). */
  #clearLatencyAlarm() {
    this.latencyAlarm = false;
    this.biasLimS = this.biasMaxS;
    this.biasS = clamp(this.biasS, -this.biasMaxS, this.biasMaxS);
  }

  /**
   * A new engine run (play after a pause or stop): the follower's run histories end and κ̂ starts again from
   * `kappa` (κ_ref: the player's tempo at a restart is not the tempo the last run ended on; the follower measures
   * it again within seconds). The learned bias and a halved knob stay.
   * `resume: true` (fix round 4): follow was switched back on mid-run and the follower seeded at the player's
   * extrapolated position (follow-service's synthetic start after a recent lock). The band played at κ_ref while
   * follow was off, so the error the first lock shows is the band's, not the follower's: once that lock has held
   * CONTROL.resumeSeekAfterS the controller may close it with one seek inside the probation.
   * @param {{ kappa?: number, resume?: boolean }} [o]
   */
  newRun({ kappa, resume = false } = {}) {
    const k = Number.isFinite(kappa) ? /** @type {number} */ (kappa) : this.kappaHat;
    const knobEff = this.knobEff;
    this.#clearRun();
    this.kappaHat = k;
    this.knobEff = knobEff;
    this.resume = resume === true;
  }

  /**
   * One follower update.
   * @param {FollowerUpdate} u
   * @param {number} [recvT] context time at which it arrived (default: tCap + NFFT + hop)
   * @returns {boolean} true when this update carries a seek remap (remapSec changed in the same run)
   */
  onUpdate(u, recvT) {
    if (!u || !Number.isFinite(u.tCap)) return false;
    if (this.lastRunId !== u.runId) {
      this.kappa.reset();
      this.lastRunId = u.runId;
      this.lastRemapSec = u.remapSec ?? 0;
    }
    const remap = Number.isFinite(u.remapSec) && Math.abs(u.remapSec - this.lastRemapSec) > 1e-9;
    if (Number.isFinite(u.remapSec)) this.lastRemapSec = u.remapSec;
    if (u.state === 'TRACK' && this.update?.state !== 'TRACK') this.trackSince = recvT ?? u.tCap;
    // A resumed run's catch-up belongs to its first lock: once that lock leaves TRACK, later locks are ordinary ones.
    if (this.resume && u.state !== 'TRACK' && this.update?.state === 'TRACK') this.resume = false;
    this.update = u;
    this.updateRecvT = Number.isFinite(recvT) ? /** @type {number} */ (recvT) : u.tCap + CONTROL.arrivalS;
    const ok = (u.state === 'TRACK' || u.state === 'SETTLE') && u.conf >= CONTROL.kappaMinConf;
    this.kappa.push(u.tCap, u.arrSec - (u.remapSec ?? 0), ok);
    return remap;
  }

  /**
   * The follower applied the last seek's remap (the first update whose remapSec changed): the lockout now runs
   * for 2 more beats.
   * @param {number} [t] context time (default: the latest update's tCap)
   */
  onSeekApplied(t) {
    if (!this.lockout || this.lockout.appliedAt !== null) return;
    this.lockout.appliedAt = Number.isFinite(t) ? /** @type {number} */ (t) : (this.update?.tCap ?? 0);
  }

  /**
   * The engine refused or cancelled the last seek (no remap will come): the lockout ends 2 beats from now instead
   * of at its timeout, so a refusal cannot turn into a request on every tick.
   * @param {number} [t] context time (default: the last tick)
   */
  onSeekRefused(t) {
    const L = this.lockout;
    if (!L || L.appliedAt !== null) return;
    L.appliedAt = Number.isFinite(t) ? /** @type {number} */ (t) : (this.lastNow ?? L.requestedAt);
  }

  /**
   * The confidence floor in TRACK: trackConfFloor, ramped in over the probation after the follower entered TRACK
   * (a fresh lock earns its authority, as GF §5.3's own 2 s confidence ramp intends).
   * @param {number} now
   */
  #confFloor(now) {
    return CONTROL.trackConfFloor * clamp((now - this.trackSince) / CONTROL.probationS, 0, 1);
  }

  /** κ_meas of the latest update, or null. */
  get kappaMeas() { return this.kappa.value; }

  /** True while a seek's lockout runs. @param {number} now */
  #locked(now) {
    const L = this.lockout;
    if (!L) return false;
    if (L.appliedAt !== null) {
      if (now >= L.appliedAt + CONTROL.lockoutBeats * L.beatS) {
        this.lockout = null;
        return false;
      }
      return true;
    }
    if (now - L.requestedAt > 2 * L.barS + CONTROL.lockoutTimeoutS + Math.max(0, this.rtEffS)) {
      this.lockout = null; // the remap never came: the engine refused the seek
      return false;
    }
    return true;
  }

  /**
   * One engine tick (the rate source, §7.4): the rate for output times from `tc.tS` on, and possibly a seek.
   * @param {TickCtx & { meter?: number }} tc
   * @returns {{ rate: number, seek: { deltaS: number, quantize: 'beat'|'bar' } | null, diag: ControlDiag }}
   */
  command(tc) {
    const now = tc.now;
    const dt = this.lastNow === null ? CONTROL.tickS : clamp(now - this.lastNow, 0, 0.1);
    this.lastNow = now;
    const kRef = tc.kappaRef;
    const lims = tc.rateLimits;
    const meter = tc.meter ?? this.meter;
    const P = knobParams(this.knobEff);
    const u = this.update;
    const fresh = u !== null && now - this.updateRecvT <= CONTROL.staleS;
    const state = fresh && u ? u.state : null;
    const c = fresh && u ? clamp(u.conf, 0, 1) : 0;
    const kMeas = fresh ? this.kappa.value : null;
    const frozen = now < this.freezeUntil;
    const track = fresh && state === 'TRACK' && u !== null;
    if (state === 'SETTLE') { // a (re-)seeded follower starts a new lock
      this.bandLeads = false;
      this.suspectLock = false;
    }
    // Probation: the first seconds of a lock. A (re-)seed is placed at the band's own position, so an error that
    // opens up right after it is far more likely the follower's than the player's: no seeks, no correction of
    // more than half a beat, and more than half a bar means "band leads" until the two agree again.
    const probation = track && now - this.trackSince < CONTROL.probationS;
    // … and to that lock's probation, however the ticks inside it were spent (held, "band leads", a low c).
    if (this.resume && this.trackSince > -Infinity && now - this.trackSince >= CONTROL.probationS) this.resume = false;

    // ---- Phase error (GF §7.2 steps 3–4), TRACK only (§8.5 item 3) ----
    let e = null;
    let eB = null;
    let beatLen = 0.5;
    let barLen = 2;
    let beatS = 0.5;
    let aPlan = 0;
    if (track) {
      const tS = tc.tS;
      aPlan = tc.aPlan(tS);
      beatLen = Math.max(1e-3, tc.beatLenAtA(aPlan));
      barLen = beatLen * meter;
      beatS = beatLen / Math.max(1e-3, this.kappaHat); // one beat in context seconds
      const aStar = /** @type {FollowerUpdate} */ (u).arrSec + this.kappaHat * (tS - /** @type {FollowerUpdate} */ (u).tCap + this.rtEffS);
      e = aStar - aPlan;
      eB = e - this.biasS;
      // Within half a bar while κ_meas is defined and within Δκmax of κ̂: the follower's positions progress
      // consistently and are not far off (the evidence that ends a suspected wrong lock, below).
      if (Math.abs(eB) < barLen / 2 && kMeas !== null && Math.abs(kMeas - this.kappaHat) <= P.dKappaMax) this.plausibleSince ??= now;
      else this.plausibleSince = null;
      // Band leads (§8.5 item 4): more than a bar away is never chased, by rate or by seek.
      if (probation && Math.abs(eB) > barLen / 2) {
        this.bandLeads = true;
        this.suspectLock = true; // a suspected follower error: leave it only once the follower agrees again
      }
      if (Math.abs(eB) > barLen) {
        if (this.overBarSince === null) this.overBarSince = now;
        if (now - this.overBarSince > CONTROL.bandLeadsBeats * beatS) this.bandLeads = true;
      } else {
        this.overBarSince = null;
        // A suspected wrong lock ends when the follower agrees with the band again, or when its positions have
        // been consistent (κ_meas defined and plausible) and less than half a bar away for suspectTrustS: then the
        // band was the one that drifted (it held κ̂), and the normal corrections take over.
        const trusted = this.plausibleSince !== null && now - this.plausibleSince >= CONTROL.suspectTrustS;
        const exit = !this.suspectLock ? Math.abs(eB) < barLen / 2
          : Math.abs(eB) < CONTROL.probationMaxBeats * beatLen || (trusted && Math.abs(eB) < barLen / 2);
        if (this.bandLeads && exit) {
          this.bandLeads = false;
          this.suspectLock = false;
          this.kappa.reset(); // the positions reported while away say nothing about the player's tempo
        }
      }
    } else {
      this.overBarSince = null;
      this.plausibleSince = null;
    }
    const away = this.bandLeads || this.overBarSince !== null;

    const suspect = probation && eB !== null && Math.abs(eB) > CONTROL.probationHoldBeats * beatLen;

    // ---- Tempo state (GF §7.2 step 2) ----
    /** @type {ControlDiag['mode']} */
    let mode;
    const measuring = fresh && !away && !suspect && (state === 'TRACK' || state === 'SETTLE');
    if (frozen) {
      mode = 'frozen';
    } else if (measuring) {
      this.holdSince = null;
      mode = state === 'TRACK' ? 'track' : 'settle';
      if (kMeas !== null) {
        const cw = state === 'TRACK' ? Math.max(c, this.#confFloor(now)) : c;
        this.kappaHat += dt * (cw * (kMeas - this.kappaHat) / P.tauKappa - (this.kappaHat - kRef) / P.tauLead);
      }
    } else {
      // SILENT, LOST, IDLE, band leads, stale or no update: hold for 8 s, then relax towards κ_ref.
      if (this.holdSince === null) this.holdSince = now;
      if (now - this.holdSince >= CONTROL.holdS) {
        this.kappaHat += dt * (kRef - this.kappaHat) / (P.tauLead / 4);
        mode = 'relax';
      } else {
        mode = !u ? 'idle' : !fresh ? 'stale' : away ? 'band-leads' : 'hold';
      }
    }
    const kLo = Math.max(kRef - P.dKappaMax, lims[0]);
    const kHi = Math.min(kRef + P.dKappaMax, lims[1]);
    this.kappaHat = clamp(this.kappaHat, kLo, kHi);
    this.kRing.push(now, this.kappaHat);

    const rPrev = Number.isFinite(tc.rPrev) ? tc.rPrev : (this.lastRate ?? this.kappaHat);
    const slew = (/** @type {number} */ target) => {
      const step = CONTROL.slewPerS * dt;
      return clamp(rPrev + clamp(target - rPrev, -step, step), lims[0], lims[1]);
    };
    /** @type {ControlDiag} */
    const diag = {
      t: now, mode, state, c, e, eBias: eB, b: this.biasS, kappaHat: this.kappaHat, kappaMeas: kMeas,
      rCmd: null, rate: 0, seek: null, lockout: false, bandLeads: this.bandLeads, spiral: false, latency: false, knob: this.knobEff,
    };
    const hold = () => {
      this.halfBeatSince = null;
      this.rateDevSince = null;
      const rate = slew(this.kappaHat);
      this.lastRate = rate;
      diag.rate = rate;
      diag.lockout = this.#locked(now);
      return { rate, seek: null, diag };
    };

    // Outside TRACK, or more than a bar away: rate = clamp(κ̂), no phase correction, no seek (§8.5 items 3–4).
    if (!track || e === null || eB === null || away || suspect) {
      if (suspect && !away) diag.mode = 'probation';
      return hold();
    }

    // ---- Bias estimator (§8.5 item 5) ----
    // After its first `biasFreeS` of learning it learns only while the band's tempo κ̂ matches the measured tempo:
    // a phase error that a tempo difference explains (an accelerating player, or the lead pull holding κ̂ back from
    // a stubborn one) is lag that the phase correction must close, not the player's offset. The first seconds are
    // free so that an offset is learnt before it can start a spiral (a spiral is itself a tempo difference).
    const wBias = kMeas === null ? 0
      : clamp(1 - Math.abs(kMeas - this.kappaHat) / (this.biasLearnedS < CONTROL.biasFreeS ? CONTROL.biasFreeKappaTol : CONTROL.biasKappaTol), 0, 1);
    if (this.biasEnabled && wBias > 0 && c >= CONTROL.biasMinConf && Math.abs(e) < CONTROL.biasMaxErrBeats * beatLen && !this.lockout) {
      // Warm start: without a stored value the time constant grows with the TRACK time learned so far (a
      // running mean) up to τ, so the first minute is not spent spiralling towards an unlearned offset.
      this.biasLearnedS += dt * wBias;
      const tau = Math.min(this.biasTauS, Math.max(CONTROL.biasWarmMinS, this.biasLearnedS));
      this.biasS = clamp(this.biasS + ((dt * wBias) / tau) * (e - this.biasS), -this.biasLimS, this.biasLimS);
      diag.b = this.biasS;
    }
    // The value to persist (storedBiasS): settled ticks only, a running mean (warm start like b) up to τ.
    if (this.biasEnabled && !probation && c >= CONTROL.biasMinConf && kMeas !== null && !this.lockout
      && Math.abs(kMeas - this.kappaHat) <= CONTROL.biasKappaTol && Math.abs(eB) <= P.deltaS) {
      this.settledS += dt;
      const tau = Math.min(this.biasTauS, Math.max(CONTROL.biasWarmMinS, this.settledS));
      this.settledBiasS += (dt / tau) * (e - this.settledBiasS);
    }

    // ---- Command (GF §7.2 steps 4–6) ----
    const eDb = Math.sign(eB) * Math.max(Math.abs(eB) - P.deltaS, 0) * Math.max(c, this.#confFloor(now));
    const hS = P.hBeats * beatS;
    const rCmd = this.kappaHat + eDb / hS;
    const rate = slew(rCmd);
    this.lastRate = rate;
    diag.rCmd = rCmd;
    diag.rate = rate;

    // ---- Spiral guard (§8.5 item 6) ----
    // The guard is the backstop against a latency error. A player who accelerates (or slows) on their own gives
    // exactly the signals of a spiral (e of one sign, κ̂ moving that way), so it is armed only where a latency error
    // can be the cause: with the bias estimator off, or with an unmeasured round trip (the browser's estimate) once
    // the estimator has run out of range (|b| at its limit). With a loopback-measured round trip the remaining
    // offsets (the player's anticipation, the follower's own bias) are what the estimator absorbs.
    if (this.spiralGuardEnabled && !frozen && !this.lockout) {
      this.eRing.push(now, eB);
      const armed = !this.biasEnabled || (!this.latencyMeasured && Math.abs(this.biasS) >= this.biasMaxS - 1e-4);
      if (armed) this.#spiralCheck(now, diag);
      // Fix round 4: with a measured round trip and the estimator on, the latency guard is the backstop.
      else if (this.biasEnabled && this.latencyMeasured && !this.latencyAlarm) this.#latencyCheck(now, diag);
    }

    // ---- Seeks (§8.5 item 4) ----
    const ae = Math.abs(eB);
    this.halfBeatSince = ae >= 0.5 * beatLen ? (this.halfBeatSince ?? now) : null;
    this.rateDevSince = Math.abs(rCmd - this.kappaHat) > CONTROL.seekRateDev ? (this.rateDevSince ?? now) : null;
    const locked = this.#locked(now);
    diag.lockout = locked;
    const trigger = ae >= beatLen
      || (this.halfBeatSince !== null && now - this.halfBeatSince >= CONTROL.seekHalfBeatHoldBeats * beatS)
      || (this.rateDevSince !== null && now - this.rateDevSince >= CONTROL.seekRateDevHoldBeats * beatS);
    // A resumed run's catch-up (newRun({resume: true}), fix round 4): one seek in the probation of its first lock,
    // after the lock held CONTROL.resumeSeekAfterS. The probation's guards ran above (more than a beat off is held,
    // more than half a bar is "band leads"), so this only closes the band's own lag. The chance ends with that
    // probation: later locks are ordinary ones.
    if (this.resume && !probation) this.resume = false;
    const catchUp = this.resume && now - this.trackSince >= CONTROL.resumeSeekAfterS && ae >= CONTROL.resumeSeekMinS;
    /** @type {{ deltaS: number, quantize: 'beat'|'bar' } | null} */
    let seek = null;
    if ((catchUp || (trigger && !probation)) && c >= CONTROL.seekMinConf && !tc.navPending && !locked && ae > 0) {
      this.resume = false;
      seek = { deltaS: Math.sign(eB) * Math.min(ae, barLen), quantize: this.knobEff >= 0.5 ? 'beat' : 'bar' };
      this.lockout = { requestedAt: now, appliedAt: null, beatS, barS: barLen / Math.max(1e-3, this.kappaHat) };
      this.halfBeatSince = null;
      this.rateDevSince = null;
      this.seeks++;
      diag.lockout = true;
    }
    diag.seek = seek;
    return { rate, seek, diag };
  }

  /**
   * Latency guard (fix round 4, T4): with a measured round trip and the bias estimator on, a round trip that no longer
   * matches the calibration shows as an offset the estimator has to hold at an implausible size (|b| ≥ latencyBiasMs,
   * beyond any player's anticipation) while e' still pushes the same way and κ̂ keeps running away, all held together
   * for latencyHoldS. A player who accelerates on their own moves κ̂ too, but the estimator does not learn their lag
   * (it learns only while κ_meas agrees with κ̂), so b stays small; an open-loop player at a steady tempo off κ_ref can
   * pin b, but κ̂ then settles. When it fires the offset goes into b at once (the window's mean e, within
   * ±latencyWideMs, which also becomes the estimator's range for the rest of the follow session), f is halved as by
   * the spiral guard, and `diag.latency` (with `diag.spiral`) tells follow-service to warn.
   * @param {number} now
   * @param {ControlDiag} diag
   */
  #latencyCheck(now, diag) {
    const C = CONTROL;
    const stop = () => { this.latencySince = null; };
    if (Math.abs(this.biasS) >= C.latencyBiasMs / 1000) this.bigBiasSince ??= now;
    else this.bigBiasSince = null;
    if (this.bigBiasSince === null || now - this.bigBiasSince < C.latencyBiasHoldS) return stop();
    const win = this.eRing.meanSince(now - C.spiralWindowS);
    if (win.count < 0.9 * C.spiralWindowS / C.tickS || now - win.first < 0.9 * C.spiralWindowS) return stop();
    const dir = Math.sign(this.biasS);
    if (win.mean * dir <= C.spiralMeanMs / 1000) return stop();
    const sl = this.kRing.slopeSince(now - C.latencySlopeWindowS, now);
    if (sl.slope === null || now - sl.first < C.latencySlopeMinS || sl.slope * 60 * dir <= C.spiralSlopePerMin) return stop();
    this.latencySince ??= now;
    if (now - this.latencySince < C.latencyHoldS) return;
    this.latencyAlarm = true;
    this.biasLimS = C.latencyWideMs / 1000;
    this.biasS = clamp(win.mean + this.biasS, -this.biasLimS, this.biasLimS);
    this.knobEff /= 2;
    this.spiralCount++;
    this.spiralWarned = true;
    this.eRing.clear();
    this.kRing.clear();
    this.latencySince = null;
    diag.spiral = true;
    diag.latency = true;
    diag.b = this.biasS;
    diag.knob = this.knobEff;
  }

  /**
   * Spiral guard: over the last `spiralWindowS` of TRACK ticks |mean e'| > spiralMeanMs, and κ̂'s slope over the
   * last `spiralSlopeWindowS` exceeds spiralSlopePerMin in the direction sign(mean e') drives it.
   * @param {number} now
   * @param {ControlDiag} diag
   */
  #spiralCheck(now, diag) {
    const C = CONTROL;
    const win = this.eRing.meanSince(now - C.spiralWindowS);
    // The window must be covered: TRACK ticks over at least 90 % of it.
    if (win.count < 0.9 * C.spiralWindowS / C.tickS || now - win.first < 0.9 * C.spiralWindowS) return;
    if (Math.abs(win.mean) <= C.spiralMeanMs / 1000) return;
    const sl = this.kRing.slopeSince(now - C.spiralSlopeWindowS, now);
    if (sl.slope === null || now - sl.first < C.spiralSlopeMinS) return;
    const perMin = sl.slope * 60;
    if (perMin * Math.sign(win.mean) <= C.spiralSlopePerMin) return;
    this.freezeUntil = now + C.spiralFreezeS;
    this.knobEff /= 2;
    this.spiralCount++;
    this.spiralWarned = true;
    // It fires again only on fresh evidence: both windows start over.
    this.eRing.clear();
    this.kRing.clear();
    diag.spiral = true;
    diag.knob = this.knobEff;
  }
}
