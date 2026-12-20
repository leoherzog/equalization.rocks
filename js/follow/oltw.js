// Fine tier: frame-level online time warping [GF §4], the Arzt-style single-column OLTW as
// matchmaker's OnlineTimeWarpingArztFrame describes it (all step weights 1, L1 distance, argmin of the
// path-length-normalised cost, output clamped to [cur, cur + 3]) with the prototype's two changes:
// the path length is carried per cell, and at most `maxRunV` consecutive reference-only steps.
// One amendment (R2): each cell keeps the predecessor with the lowest normalised cost D/Lp when the
// candidates' path lengths differ (GF: the lowest D). The lengths differ only between routes from
// different cells of a seed column; for routes from one origin they are equal and the choice is GF's.
// Without it, routes from the cells above the true position (which skip reference frames and so carry
// a shorter Lp) erode the normalised cost of the true diagonal, and the top of the seed column wins
// in repetitive strummed material (one bar ahead after a ±2 s seed).
// A clean implementation from the GF spec and the project's own prototype (proto_follow.py /
// proto_jump.py); no matchmaker code is copied.
// Instruments round (the drums follower profile, profile.js): with `deadReckonOnsetMax`, a "flat" frame — gated,
// or open with a live onset sum below it outside SETTLE — moves at the follower's expected tempo instead of
// holding (GF) or following a column with nothing to align: a kit's frames between hits carry no timing.
//
// Pure module: no window, document, navigator or Web Audio at import time.

const INF = Infinity;

/**
 * @typedef {object} StepResult
 * @property {number} cur  reference frame chosen for this live frame
 * @property {number} lcost  local L1 distance d(i, cur)
 * @property {number} cn  normalised path cost D/Lp at cur (Infinity when cur lies outside the column)
 * @property {boolean} settling  inside the SETTLE window of the last seed
 */

/**
 * One DP column per live frame over a ±window reference range. The two column buffers are infinite
 * everywhere except their valid range, and only that range is reset each frame [GF §4.4].
 */
export class FineTracker {
  /** The reference features and the profile's setting are configuration (not run state) for follower snapshots. */
  static SNAP_SKIP = ['ref', 'deadReckonOnsetMax'];

  /**
   * @param {{ref: Float32Array, nRef: number, D: number, fps?: number, windowS?: number, stepMax?: number, maxRunV?: number,
   *          deadReckonOnsetMax?: number|null}} opts
   *   `ref` = nRef × D features, row-major (zero on reference-inactive frames); `deadReckonOnsetMax` turns on dead
   *   reckoning (see `step`)
   */
  constructor({ ref, nRef, D, fps = 50, windowS = 4, stepMax = 3, maxRunV = 2, deadReckonOnsetMax = null }) {
    if (ref.length < nRef * D) throw new RangeError(`FineTracker: ref has ${ref.length} values, need ${nRef * D}`);
    this.ref = ref;
    this.N = nRef;
    this.D = D;
    this.fps = fps;
    /** Half window in frames (200 at 4 s). */
    this.W = Math.round(windowS * fps);
    this.stepMax = stepMax;
    this.maxRunV = maxRunV;
    // Column buffers, index j + 1 for reference frame j (index 0 = j = −1, always infinite).
    this.prevD = new Float32Array(nRef + 1).fill(INF);
    this.prevL = new Float32Array(nRef + 1).fill(1);
    this.colD = new Float32Array(nRef + 1).fill(INF);
    this.colL = new Float32Array(nRef + 1).fill(1);
    this.colRun = new Uint8Array(nRef + 1);
    // Valid (finite) index range [lo, hi] of each buffer; lo > hi = empty.
    this.prevLo = 1;
    this.prevHi = 0;
    this.colLo = 1;
    this.colHi = 0;
    this.dist = new Float32Array(2 * this.W + 2);
    /** Current reference frame. */
    this.cur = 0;
    /** Lower bound of the DP range (the last seed column's start, shifted by transplants). */
    this.j0 = 0;
    /** Steps taken (the tracker's own live-frame counter). */
    this.i = 0;
    this.anchor = 0;
    this.reseedAt = -1e9;
    this.settleFrames = 0;
    this.lambda = 0.05;
    this.sigma = 1;
    /** Prior slope (reference frames per live frame) during SETTLE. */
    this.kappa = 1;
    /** Seed search half-width in frames. */
    this.R = 2 * fps;
    /** Pending seed (built from the next step's live frame). @type {{jp: number, seedCost: number, width: number}|null} */
    this.pendingSeed = null;
    /** True once a seed has been applied. */
    this.seeded = false;
    /** Dead reckoning: the live onset sum below which an open frame is flat (null = off). */
    this.deadReckonOnsetMax = deadReckonOnsetMax;
    /** Inside a run of flat frames, and the dead-reckoned (fractional) position of that run. */
    this.inFlat = false;
    this.gPos = 0;
  }

  /** Inside the SETTLE window of the last seed or relocation. */
  get settling() {
    return this.i - this.reseedAt < this.settleFrames;
  }

  /** Live frames since the last seed or relocation (as of the last step). */
  get framesSinceSeed() {
    return this.i - this.reseedAt;
  }

  /** Live frames since the last seed or relocation, counting the step about to run. */
  get framesSinceSeedNext() {
    return this.i + 1 - this.reseedAt;
  }

  /**
   * SEED(jp) [GF §4.3]: the next `step` builds a fresh column `D(j) = d(i, j) + seedCost·|j − jp|`,
   * `Lp = 1`, over j ∈ [jp − R, jp + R], then SETTLE for `settleS` with the prior
   * λ·((j − jPred)/σ)², jPred = jp + κ·Δi, and the clamp [jp − R + Δi, jp + R + 3Δi].
   * `seedCost` defaults to the follower's amended 0.1 per frame (GF: 0.01; see FOLLOW.seedCost).
   * `widthS` (default R) is the half-width of the seed column; 0 = a single-cell origin.
   * @param {number} jp reference frame
   * @param {{lambda?: number, sigmaFrames: number, kappa?: number, seedCost?: number, settleS?: number, R?: number,
   *          widthS?: number}} opts
   */
  seed(jp, { lambda = 0.05, sigmaFrames, kappa = 1, seedCost = 0.1, settleS = 1, R = 2, widthS }) {
    const width = Math.round((widthS ?? R) * this.fps);
    this.pendingSeed = { jp: clampInt(Math.round(jp), 0, this.N - 1), seedCost, width };
    this.inFlat = false;
    this.cur = this.pendingSeed.jp;
    this.lambda = lambda;
    this.sigma = Math.max(1e-6, sigmaFrames);
    this.kappa = kappa;
    this.settleFrames = Math.round(settleS * this.fps);
    this.R = Math.round(R * this.fps);
  }

  /**
   * TRANSPLANT(Δ) [GF §4.3]: shift the stored column by Δ (D'(j + Δ) = D(j), Lp likewise), cur += Δ.
   * With `settle`, a SETTLE window restarts around the new position (coarse relocations).
   * @param {number} delta reference frames
   * @param {{settle?: boolean, sigmaFrames?: number, kappa?: number, settleS?: number}} [opts]
   */
  transplant(delta, { settle = false, sigmaFrames, kappa, settleS = 1 } = {}) {
    const d = Math.round(delta);
    this.inFlat = false;
    if (this.pendingSeed) {
      this.pendingSeed.jp = clampInt(this.pendingSeed.jp + d, 0, this.N - 1);
    } else if (d !== 0) {
      const n1 = this.N + 1;
      const lo = this.prevLo;
      const hi = this.prevHi;
      if (lo <= hi) {
        const nlo = Math.max(1, lo + d);
        const nhi = Math.min(n1 - 1, hi + d);
        const tmpD = this.prevD.slice(lo, hi + 1);
        const tmpL = this.prevL.slice(lo, hi + 1);
        this.prevD.fill(INF, lo, hi + 1);
        this.prevL.fill(1, lo, hi + 1);
        if (nlo <= nhi) {
          this.prevD.set(tmpD.subarray(nlo - d - lo, nhi - d - lo + 1), nlo);
          this.prevL.set(tmpL.subarray(nlo - d - lo, nhi - d - lo + 1), nlo);
          this.prevLo = nlo;
          this.prevHi = nhi;
        } else {
          this.prevLo = 1;
          this.prevHi = 0;
        }
      }
    }
    this.cur = clampInt(this.cur + d, 0, this.N - 1);
    this.j0 = Math.max(0, this.j0 + d);
    this.anchor += d;
    if (settle) {
      // The next step is Δi = 0 of the new SETTLE window (as the prototype's relocation in frame i).
      this.anchor = this.cur;
      this.reseedAt = this.i + 1;
      this.settleFrames = Math.round(settleS * this.fps);
      if (sigmaFrames !== undefined) this.sigma = Math.max(1e-6, sigmaFrames);
      if (kappa !== undefined) this.kappa = kappa;
    }
  }

  /**
   * Update the SETTLE prior's slope (κ̂ from fol/tempo).
   * @param {number} kappa
   */
  setKappa(kappa) {
    this.kappa = kappa;
  }

  /**
   * L1 distance between live features and reference frame j.
   * @param {ArrayLike<number>|null} L
   * @param {number} j
   */
  distance(L, j) {
    const D = this.D;
    const R = this.ref;
    const base = j * D;
    let s = 0;
    if (L) for (let k = 0; k < D; k++) s += Math.abs(R[base + k] - L[k]);
    else for (let k = 0; k < D; k++) s += Math.abs(R[base + k]);
    return s;
  }

  /**
   * Process one live frame. `L` null (or `gateOpen` false) = a gated frame: the column is computed
   * with the zero vector and the position does not move [GF §4.2].
   * Dead reckoning (`deadReckonOnsetMax` set and `adv` > 0, the follower's expected tempo in reference frames per
   * live frame): a gated frame, and an open frame outside SETTLE whose live onset sum Σ_{k<D−12} L[k] is below
   * `deadReckonOnsetMax`, is flat: a run of flat frames starts at cur and advances by `adv` per frame, and cur is
   * max(cur, round(that position)) (floor biased the position by −10 ms). An informative open frame, `seed` and
   * `transplant` end the run. The DP column is computed as always.
   * @param {Float32Array|null} L live features (D values)
   * @param {boolean} [gateOpen]
   * @param {number} [adv]
   * @returns {StepResult}
   */
  step(L, gateOpen = true, adv = 0) {
    const open = gateOpen && L !== null;
    const Lv = open ? L : null;
    if (this.pendingSeed) return this.#seedColumn(Lv);
    if (!this.seeded) throw new Error('FineTracker.step before seed');
    const N = this.N;
    const i = ++this.i;
    const W = this.W;
    const cur = this.cur;
    const lo = Math.max(this.j0, cur - W);
    const hi = Math.min(N, cur + W + 1);
    // Reset the column buffer's old range, then fill [lo, hi).
    if (this.colLo <= this.colHi) {
      this.colD.fill(INF, this.colLo, this.colHi + 1);
      this.colL.fill(1, this.colLo, this.colHi + 1);
    }
    const colD = this.colD;
    const colL = this.colL;
    const colRun = this.colRun;
    const prevD = this.prevD;
    const prevL = this.prevL;
    const dist = this.dist;
    colD[lo] = INF;
    colRun[lo] = 0;
    const settling = i - this.reseedAt < this.settleFrames;
    const di = i - this.reseedAt;
    const jPred = this.anchor + this.kappa * di;
    const lam = this.lambda;
    const sig = this.sigma;
    let best = INF;
    let bestJ = cur;
    const maxRunV = this.maxRunV;
    for (let j = lo; j < hi; j++) {
      const d = this.distance(Lv, j);
      dist[j - lo] = d;
      // a: reference step (i, j−1) → (i, j); b: input step (i−1, j); c: diagonal (i−1, j−1).
      const a = colRun[j] >= maxRunV ? INF : colD[j] + d;
      const b = prevD[j + 1] + d;
      const c = prevD[j] + d;
      const la = colL[j] + 1;
      const lb = prevL[j + 1] + 1;
      const lc = prevL[j] + 2;
      let v;
      let ln;
      let run = 0;
      if (notWorse(a, la, b, lb) && notWorse(a, la, c, lc)) {
        v = a;
        ln = la;
        if (a < INF) run = colRun[j] + 1;
      } else if (notWorse(b, lb, c, lc)) {
        v = b;
        ln = lb;
      } else {
        v = c;
        ln = lc;
      }
      colD[j + 1] = v;
      colL[j + 1] = ln;
      colRun[j + 1] = run > 255 ? 255 : run;
      let nc = v / ln;
      if (settling) {
        const z = (j - jPred) / sig;
        nc += lam * z * z;
      }
      if (nc < best - 1e-9 || (Math.abs(nc - best) <= 1e-9 && Math.abs(j - cur) < Math.abs(bestJ - cur))) {
        best = nc;
        bestJ = j;
      }
    }
    this.colLo = lo; // colD[lo] is the infinite boundary, harmless to reset
    this.colHi = hi;
    let flat = false;
    if (this.deadReckonOnsetMax !== null && adv > 0) {
      if (!open) flat = true;
      else if (!settling) {
        const Lo = /** @type {Float32Array} */ (Lv);
        let os = 0;
        for (let k = 0; k < this.D - 12; k++) os += Lo[k];
        flat = os < this.deadReckonOnsetMax;
      }
    }
    let nxt;
    if (flat) {
      if (!this.inFlat) this.gPos = cur;
      this.inFlat = true;
      this.gPos += adv;
      nxt = Math.max(cur, Math.round(this.gPos));
    } else if (!open) nxt = cur;
    else if (settling) nxt = clampInt(bestJ, this.anchor - this.R + di, this.anchor + this.R + 3 * di);
    else nxt = clampInt(bestJ, cur, cur + this.stepMax);
    if (open && !flat) this.inFlat = false;
    nxt = clampInt(nxt, 0, N - 1);
    this.cur = nxt;
    // Swap buffers.
    [this.prevD, this.colD] = [this.colD, this.prevD];
    [this.prevL, this.colL] = [this.colL, this.prevL];
    [this.prevLo, this.colLo] = [this.colLo, this.prevLo];
    [this.prevHi, this.colHi] = [this.colHi, this.prevHi];
    const inCol = nxt >= lo && nxt < hi;
    const lcost = inCol ? dist[nxt - lo] : this.distance(Lv, nxt);
    const cn = inCol ? this.prevD[nxt + 1] / this.prevL[nxt + 1] : INF;
    return { cur: nxt, lcost, cn, settling };
  }

  /**
   * Build the seed column from this frame.
   * @param {Float32Array|null} L
   * @returns {StepResult}
   */
  #seedColumn(L) {
    const { jp, seedCost, width } = /** @type {{jp: number, seedCost: number, width: number}} */ (this.pendingSeed);
    this.pendingSeed = null;
    const i = ++this.i;
    const N = this.N;
    const lo = Math.max(0, jp - width);
    const hi = Math.min(N, jp + width + 1);
    if (this.prevLo <= this.prevHi) {
      this.prevD.fill(INF, this.prevLo, this.prevHi + 1);
      this.prevL.fill(1, this.prevLo, this.prevHi + 1);
    }
    let lcost = 0;
    for (let j = lo; j < hi; j++) {
      const d = this.distance(L, j);
      if (j === jp) lcost = d;
      this.prevD[j + 1] = d + seedCost * Math.abs(j - jp);
      this.prevL[j + 1] = 1;
    }
    this.prevLo = lo + 1;
    this.prevHi = hi;
    this.j0 = lo;
    this.cur = jp;
    this.anchor = jp;
    this.reseedAt = i;
    this.seeded = true;
    return { cur: jp, lcost, cn: this.prevD[jp + 1], settling: true };
  }
}

/**
 * Route choice: candidate (x, lx) is not worse than (y, ly). Equal path lengths compare the costs
 * themselves (GF's min-D, exactly); different lengths compare the normalised costs.
 * @param {number} x
 * @param {number} lx
 * @param {number} y
 * @param {number} ly
 */
function notWorse(x, lx, y, ly) {
  return lx === ly ? x <= y : x / lx <= y / ly;
}

/**
 * @param {number} v
 * @param {number} lo
 * @param {number} hi
 */
function clampInt(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}
