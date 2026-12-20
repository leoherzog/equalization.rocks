// The one onset picker shared by the reference (js/follow/reference.js: per-bar instrumentOnsetRate)
// and the live stream (fol/level onsetRate) — ARCHITECTURE.md §2.11.
//
// Pure module: no window, document, navigator or Web Audio at import time.

/**
 * Streaming peak picker on the scaled onset strength ΣO/scale (`FrameFeatures.flux`). A frame is an
 * onset when its value is above `threshold`, it is a local maximum over ±1 frame (strictly above the
 * previous frame, at least the next one), it is gate-open, and it is at least `minGapS` after the
 * previous onset. Because the decision needs the next frame, `push` for frame t reports on frame t − 1
 * (`lag` = 1).
 */
export class OnsetPicker {
  /**
   * @param {{fps?: number, minGapS?: number, threshold?: number}} [opts]
   */
  constructor({ fps = 50, minGapS = 0.05, threshold = 0.5 } = {}) {
    /** Frames per second. */
    this.fps = fps;
    /** Minimum distance between onsets in frames (ceil(minGapS·fps)). */
    this.minGap = Math.ceil(minGapS * fps - 1e-9);
    /** Onset threshold on the scaled ΣO. */
    this.threshold = threshold;
    /** Frames of delay between the pushed frame and the frame `push` reports on. */
    this.lag = 1;
    /** Frames pushed. */
    this.t = 0;
    this.v1 = NaN; // value of frame t − 1
    this.v2 = NaN; // value of frame t − 2
    this.g1 = false; // gate of frame t − 1
    this.last = -Infinity; // frame index of the previous onset
  }

  /** Forget the history (the next push starts a new stream). */
  reset() {
    this.t = 0;
    this.v1 = NaN;
    this.v2 = NaN;
    this.g1 = false;
    this.last = -Infinity;
  }

  /**
   * Push the next frame's scaled onset strength.
   * @param {number} v
   * @param {boolean} gateOpen
   * @returns {boolean} whether the previous frame (index `t − 1` before this call) is an onset
   */
  push(v, gateOpen) {
    const cand = this.t - 1;
    const v1 = this.v1;
    let onset = false;
    if (cand >= 0 && this.g1 && v1 > this.threshold && !(v1 <= this.v2) && v1 >= v && cand - this.last >= this.minGap) {
      onset = true;
      this.last = cand;
    }
    this.v2 = v1;
    this.v1 = v;
    this.g1 = gateOpen;
    this.t++;
    return onset;
  }
}

/**
 * Pick onsets over a whole sequence (offline): `picks[t] = 1` for every onset frame t.
 * @param {ArrayLike<number>} flux scaled onset strength per frame
 * @param {ArrayLike<number|boolean>|null} gate per-frame gate (null = always open)
 * @param {{fps?: number, minGapS?: number, threshold?: number}} [opts]
 * @returns {Uint8Array}
 */
export function pickOnsets(flux, gate, opts) {
  const p = new OnsetPicker(opts);
  const n = flux.length;
  const picks = new Uint8Array(n);
  for (let t = 0; t <= n; t++) {
    const v = t < n ? flux[t] : -Infinity; // a trailing sentinel decides the last frame
    const g = t < n ? (gate ? Boolean(gate[t]) : true) : false;
    if (p.push(v, g)) picks[t - 1] = 1;
  }
  return picks;
}

/**
 * Onsets per second over frames [from, to).
 * @param {ArrayLike<number>} picks 1 = onset
 * @param {number} from
 * @param {number} to
 * @param {number} [fps]
 * @returns {number} 0 for an empty range
 */
export function onsetRate(picks, from, to, fps = 50) {
  const a = Math.max(0, Math.floor(from));
  const b = Math.min(picks.length, Math.floor(to));
  if (b <= a) return 0;
  let n = 0;
  for (let t = a; t < b; t++) if (picks[t]) n++;
  return (n * fps) / (b - a);
}
