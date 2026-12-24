// Player-activity gate [GF §3] with the ARCHITECTURE.md §2.11/§8.2/§8.3 amendments: a relative
// open/close hysteresis on the bleed-subtracted live level, SILENT after 300 ms closed, re-entry after
// 3 of 4 open frames, an absolute floor at noise + 6 dB, slow bleed-gain adaptation from
// reference-inactive loud-backing frames; plus the offline reference gate (`refActivity`) and the
// calibration-time bleed-gain estimate.
// Per instrument: the open/close levels, the live level floor and a close hold come from the follower
// profile (profile.js; `setProfile`, refActivity's options). The hold keeps the gate open between drum hits:
// it closes only after more than holdS below its closing level. holdS 0 is the gate without a hold.
//
// Pure module: no window, document, navigator or Web Audio at import time.

import { median, percentile } from '../dsp/stats.js';

/** Reference/live gate constants (also written into the `.bin` header, §4.4). */
export const GATE = Object.freeze({
  lp0Db: -20,
  lpFloorDb: -40,
  openDb: -20,
  closeDb: -26,
  relFloorDb: -35,
  releaseDbPerS: 1,
});

/** Bleed adaptation: time constant, rate limit (factor per window) and its window, backing threshold. */
export const BLEED_ADAPT = Object.freeze({ tauS: 30, maxFactor: 1.5, windowS: 10, backDb: -35, reportDb: 1, gainFactor: 1.5 });

/**
 * @typedef {object} GateResult
 * @property {boolean} open  this frame passes the gate (hysteresis and absolute floor)
 * @property {boolean} silent  closed for ≥ silHold frames and not yet re-confirmed (3 of 4 open)
 * @property {number} gateDb  10·log10(bleed-subtracted energy + 1e−12)
 * @property {number} lp  running playing level (dB)
 * @property {{meanDb: number, deltaDb: number}|null} bleedDiag  set when the adapted G moved by > 1 dB
 */

/**
 * Live activity gate. `update` takes the current backing-tap band energies and delays them by the
 * round trip internally (`setBleed(G, dRtFrames)`).
 */
export class ActivityGate {
  /**
   * @param {{openDb?: number, closeDb?: number, silHoldS?: number, confirm?: [number, number], fps?: number,
   *          lp0Db?: number, lpFloorDb?: number, holdS?: number}} [opts]
   */
  constructor({ openDb = GATE.openDb, closeDb = GATE.closeDb, silHoldS = 0.3, confirm = [3, 4], fps = 50, lp0Db = GATE.lp0Db, lpFloorDb = GATE.lpFloorDb, holdS = 0 } = {}) {
    this.openDb = openDb;
    this.closeDb = closeDb;
    this.fps = fps;
    /** Close hold: the hysteresis closes after more than holdFrames consecutive frames below the close level. */
    this.holdS = holdS;
    this.holdFrames = Math.round(holdS * fps);
    /** Consecutive open frames below the close level. */
    this.belowRun = 0;
    /** Closed frames before SILENT (15 at 50 fps). */
    this.silHold = Math.round(silHoldS * fps);
    /** Open frames needed among the last confirm[1] to leave SILENT. */
    this.confirmNeed = confirm[0];
    this.confirmOf = confirm[1];
    this.lpFloorDb = lpFloorDb;
    /** Release of the playing-level tracker per frame (1 dB/s). */
    this.release = GATE.releaseDbPerS / fps;
    this.lp = lp0Db;
    /**
     * The playing level without its floor (lp = max(lpRaw, lpFloorDb)); null = lp (a fresh gate, or one restored
     * from a snapshot written before the gate kept it). @type {number|null}
     */
    this.lpRaw = null;
    this.hyst = false;
    this.silent = false;
    this.closedRun = 0;
    /** Recent open flags (newest last), length ≤ confirm[1]. @type {number[]} */
    this.recent = [];
    /** Bleed gain per band (energy ratio) or null (no bleed term). @type {Float32Array|null} */
    this.G = null;
    /** Round-trip delay in feature frames. */
    this.dRt = 0;
    /** Delay line of backing band energies (oldest first). @type {Float32Array[]} */
    this.backLine = [];
    /** Absolute floor (dB) or null. @type {number|null} */
    this.noiseFloorDb = null;
    /** Adapt G slowly from reference-inactive, loud-backing frames. */
    this.adaptBleed = false;
    this.adaptFrames = 0;
    /** G at the start of the current rate-limit window. @type {Float32Array|null} */
    this.windowG = null;
    /** Mean of 10·log10(G) when it was last reported. */
    this.reportedDb = NaN;
  }

  /**
   * Set the bleed gain and the round trip in feature frames (null G = headphones: a plain level gate).
   * @param {ArrayLike<number>|null} G
   * @param {number} [dRtFrames]
   */
  setBleed(G, dRtFrames = 0) {
    this.G = G ? Float32Array.from(G) : null;
    this.dRt = Math.max(0, Math.round(dRtFrames));
    this.backLine = [];
    this.windowG = this.G ? this.G.slice() : null;
    this.adaptFrames = 0;
    this.reportedDb = this.G ? meanDb(this.G) : NaN;
  }

  /**
   * Change the round trip only: the adapted G is kept; the delay line restarts (its alignment changed).
   * @param {number} dRtFrames
   */
  setDelay(dRtFrames) {
    const d = Math.max(0, Math.round(dRtFrames));
    if (d === this.dRt) return;
    this.dRt = d;
    this.backLine = [];
  }

  /**
   * Apply a follower profile's gate settings (profile.js: gateOpenDb, gateCloseDb, liveLpFloorDb, gateHoldS).
   * Only the parameters change: the playing level, the hysteresis and the bleed state carry on. The level is
   * kept without its floor, so a new floor applies to it at once: after the vocals floor (−30 dB) a default
   * gate's level is again a default gate's, not −30 dB releasing at 1 dB/s.
   * @param {{openDb?: number, closeDb?: number, lpFloorDb?: number, holdS?: number}} [p]
   */
  setProfile({ openDb = GATE.openDb, closeDb = GATE.closeDb, lpFloorDb = GATE.lpFloorDb, holdS = 0 } = {}) {
    this.openDb = openDb;
    this.closeDb = closeDb;
    this.lpFloorDb = lpFloorDb;
    this.holdS = holdS;
    this.holdFrames = Math.round(holdS * this.fps);
  }

  /**
   * Absolute floor: the gate also needs gateDb > noiseFloorDb + 6 dB (null = no floor).
   * @param {number|null} db
   */
  setNoiseFloor(db) {
    this.noiseFloorDb = typeof db === 'number' && Number.isFinite(db) ? db : null;
  }

  /**
   * Gate one frame.
   * @param {Float32Array} Elive live band energies
   * @param {Float32Array|null} Eback backing-tap band energies of the same frame (delayed internally), or null
   * @param {{refActive?: boolean|null}} [opts] whether the reference expects the instrument at the
   *   follower's position (null = unknown, e.g. IDLE); only `false` frames adapt G
   * @returns {GateResult}
   */
  update(Elive, Eback, { refActive = null } = {}) {
    // Delay line: the backing heard D_RT frames ago.
    /** @type {Float32Array|null} */
    let Ed = null;
    if (Eback) {
      this.backLine.push(Eback);
      if (this.backLine.length > this.dRt + 1) this.backLine.shift();
      if (this.backLine.length === this.dRt + 1) Ed = this.backLine[0];
    }
    const G = this.G;
    let excess = 0;
    if (G && Ed) {
      for (let b = 0; b < Elive.length; b++) {
        const v = Elive[b] - G[b] * Ed[b];
        if (v > 0) excess += v;
      }
    } else {
      for (let b = 0; b < Elive.length; b++) excess += Elive[b];
    }
    const gateDb = 10 * Math.log10(excess + 1e-12);
    // The level is tracked without its floor and floored on output. With a constant floor this is the floored
    // recursion exactly, also in floating point (subtracting the release is monotone, so max(a, floor) − r =
    // max(a − r, floor − r)); a floor lowered by setProfile takes effect at once.
    const raw = Math.max(gateDb, (this.lpRaw ?? this.lp) - this.release);
    this.lpRaw = raw;
    this.lp = Math.max(raw, this.lpFloorDb);
    if (!this.hyst && gateDb > this.lp + this.openDb) {
      this.hyst = true;
      this.belowRun = 0;
    } else if (this.hyst && gateDb < this.lp + this.closeDb) {
      if (++this.belowRun > this.holdFrames) this.hyst = false;
    } else if (this.hyst) this.belowRun = 0;
    const floorOk = this.noiseFloorDb === null || gateDb > this.noiseFloorDb + 6;
    const open = this.hyst && floorOk;

    this.closedRun = open ? 0 : this.closedRun + 1;
    this.recent.push(open ? 1 : 0);
    if (this.recent.length > this.confirmOf) this.recent.shift();
    if (!this.silent && this.closedRun >= this.silHold) this.silent = true;
    else if (this.silent) {
      let n = 0;
      for (const v of this.recent) n += v;
      if (n >= this.confirmNeed) this.silent = false;
    }

    /** @type {{meanDb: number, deltaDb: number}|null} */
    let bleedDiag = null;
    if (this.adaptBleed && G && Ed) bleedDiag = this.#adapt(Elive, Ed, refActive);
    return { open, silent: this.silent, gateDb, lp: this.lp, bleedDiag };
  }

  /**
   * Slow G refresh (§2.11): log-domain EMA towards 1.5 × Elive/Eback with time constant 30 s on frames
   * where the reference is inactive and the delayed backing is ≥ −35 dBFS; G stays within ×/÷ 1.5 of
   * its value at the start of each 10 s window.
   * @param {Float32Array} Elive
   * @param {Float32Array} Ed
   * @param {boolean|null} refActive
   */
  #adapt(Elive, Ed, refActive) {
    const G = /** @type {Float32Array} */ (this.G);
    const winFrames = Math.round(BLEED_ADAPT.windowS * this.fps);
    if (this.adaptFrames % winFrames === 0) this.windowG = G.slice();
    this.adaptFrames++;
    if (refActive !== false) return null;
    let backTot = 0;
    for (let b = 0; b < Ed.length; b++) backTot += Ed[b];
    if (10 * Math.log10(backTot + 1e-12) < BLEED_ADAPT.backDb) return null;
    const alpha = 1 - Math.exp(-1 / (BLEED_ADAPT.tauS * this.fps));
    const maxStep = Math.log(4);
    const wg = /** @type {Float32Array} */ (this.windowG);
    const lim = BLEED_ADAPT.maxFactor;
    for (let b = 0; b < G.length; b++) {
      if (!(Ed[b] > 1e-12) || !(G[b] > 0)) continue;
      const target = Math.log((BLEED_ADAPT.gainFactor * Math.max(Elive[b], 1e-12)) / Ed[b]);
      const cur = Math.log(G[b]);
      const d = Math.max(-maxStep, Math.min(maxStep, target - cur));
      let g = Math.exp(cur + alpha * d);
      g = Math.min(wg[b] * lim, Math.max(wg[b] / lim, g));
      G[b] = g;
    }
    const m = meanDb(G);
    if (Number.isFinite(this.reportedDb) && Math.abs(m - this.reportedDb) > BLEED_ADAPT.reportDb) {
      const diag = { meanDb: m, deltaDb: m - this.reportedDb };
      this.reportedDb = m;
      return diag;
    }
    return null;
  }
}

/**
 * Mean over bands of 10·log10(G[b]) (bands with G ≤ 0 ignored).
 * @param {ArrayLike<number>} G
 */
function meanDb(G) {
  let s = 0;
  let n = 0;
  for (let b = 0; b < G.length; b++) {
    if (G[b] > 0) {
      s += 10 * Math.log10(G[b]);
      n++;
    }
  }
  return n ? s / n : NaN;
}

/**
 * Offline reference gate (§8.2): the relative hysteresis on levelDb with the running peak lp starting
 * at −20 dB, releasing 1 dB/s, never below −40 dB; open at lp − 20, close at lp − 26 (the follower
 * profile's openDb/closeDb); no SIL_HOLD, no CONFIRM; and a song-relative floor: a frame is active only if the
 * hysteresis is open and levelDb > p95(levelDb over the whole stem) − 35 dB. With `holdS` (the drums profile)
 * both the hysteresis and the floor act only after more than holdS below their level, as the live gate's hold:
 * a separated kit's 36–50 dB gaps between hits then do not zero the reference. holdS 0 is the gate without a hold.
 * @param {ArrayLike<number>} levelDb per frame
 * @param {{fps?: number, openDb?: number, closeDb?: number, holdS?: number}} [opts]
 * @returns {{active: Uint8Array, p95Db: number}}
 */
export function refActivity(levelDb, { fps = 50, openDb = GATE.openDb, closeDb = GATE.closeDb, holdS = 0 } = {}) {
  const n = levelDb.length;
  const active = new Uint8Array(n);
  const p95Db = n ? percentile(levelDb, 0.95) : -120;
  const floor = p95Db + GATE.relFloorDb;
  const rel = GATE.releaseDbPerS / fps;
  const hold = Math.round(holdS * fps);
  let lp = GATE.lp0Db;
  let open = false;
  // Consecutive frames below the close level while open, and below the song-relative floor.
  let below = 0;
  let floorBelow = 0;
  for (let t = 0; t < n; t++) {
    const lv = levelDb[t];
    lp = Math.max(lv, lp - rel);
    lp = Math.max(lp, GATE.lpFloorDb);
    if (!open && lv > lp + openDb) {
      open = true;
      below = 0;
    } else if (open && lv < lp + closeDb) {
      if (++below > hold) open = false;
    } else if (open) below = 0;
    floorBelow = lv > floor ? 0 : floorBelow + 1;
    active[t] = open && floorBelow <= hold ? 1 : 0;
  }
  return { active, p95Db };
}

/**
 * Bleed gain from a segment where the player is silent ("part muted") [GF §3.1]:
 * G[b] = 1.5 × median_t(E_live[b,t] / E_back[b,t−dRt]), the median taken over the frames where the delayed
 * backing is loud in band b (within 10 dB of that band's p95 level, so the bleed dominates the mic's own noise).
 * GF's plain median over all frames breaks on a sparse backing (drum hits with silence between them), where most
 * frames have no backing energy at all.
 * @param {ArrayLike<ArrayLike<number>>} Elive per-frame live band energies
 * @param {ArrayLike<ArrayLike<number>>} Eback per-frame backing band energies (same frames, not delayed)
 * @param {number} dRt round trip in feature frames
 * @returns {Float32Array} 0 in bands where the backing never carries energy
 */
export function estimateBleedGain(Elive, Eback, dRt) {
  const d = Math.max(0, Math.round(dRt));
  const nFrames = Math.min(Elive.length, Eback.length);
  if (nFrames <= d) throw new RangeError(`estimateBleedGain: need more than ${d} frames, got ${nFrames}`);
  const NB = Elive[0].length;
  const G = new Float32Array(NB);
  const eb = new Float64Array(nFrames - d);
  for (let b = 0; b < NB; b++) {
    for (let t = d; t < nFrames; t++) eb[t - d] = Eback[t - d][b];
    const thr = Math.max(percentile(eb, 0.95) * 0.1, 1e-12);
    const ratios = [];
    for (let t = d; t < nFrames; t++) if (eb[t - d] >= thr) ratios.push(Elive[t][b] / eb[t - d]);
    G[b] = ratios.length ? BLEED_ADAPT.gainFactor * median(ratios) : 0;
  }
  return G;
}

/**
 * Noise floor (dB) of a segment after bleed subtraction with gain G: the median over frames of
 * 10·log10(Σ_b max(E_live − G·E_back(delayed), 0) + 1e−12), never below −120 dB.
 * @param {ArrayLike<ArrayLike<number>>} Elive
 * @param {ArrayLike<ArrayLike<number>>} Eback
 * @param {ArrayLike<number>|null} G
 * @param {number} dRt
 * @returns {number}
 */
export function residualFloorDb(Elive, Eback, G, dRt) {
  const d = Math.max(0, Math.round(dRt));
  const nFrames = Math.min(Elive.length, Eback.length);
  const out = [];
  for (let t = d; t < nFrames; t++) {
    let ex = 0;
    const L = Elive[t];
    const B = Eback[t - d];
    for (let b = 0; b < L.length; b++) {
      const v = L[b] - (G ? G[b] * B[b] : 0);
      if (v > 0) ex += v;
    }
    out.push(10 * Math.log10(ex + 1e-12));
  }
  return out.length ? Math.max(-120, median(out)) : -120;
}
