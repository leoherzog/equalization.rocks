// Engine time map (ARCHITECTURE.md §7.1, §7.3, §2.10): the TimeSegments sent to every Signalsmith
// node, kept for the current and previous runs, and the queries the planner, the follower, the bench
// and the UI need: v, x and a at a context time t, t for an arrangement position a, and x(t)/a(t) as
// linear pieces (XSegment) with clip interiors split at the crossfade midpoint.
//
// Coordinates (§7.1): t = context time, v = virtual source position of the stretchers ([0, D) is the
// song, clips live after D + guard), x = song position, a = arrangement position (continuous across
// jumps), rate = da/dt.
//
// Pure module: no window, document, navigator or Web Audio.

/** @typedef {import('../contracts/types.js').TimeSegment} TimeSegment */
/** @typedef {import('../contracts/types.js').XSegment} XSegment */

/** Seconds of history kept by the engine's periodic `prune(now − HISTORY_S)` (§7.1). */
export const HISTORY_S = 120;

/**
 * Clip geometry the time map needs to map v back to song time x (§7.3). Positions in seconds;
 * `cutX`, `landX` and `xfadeS` are the frame-rounded values the clip was built with.
 * @typedef {{ id: string, cutX: number, landX: number, xfadeS: number,
 *             vStart: number, vXfStart: number, vXfEnd: number, vEnd: number }} ClipGeometry
 */

/**
 * Song position x of virtual position v inside a clip (§7.3): before the crossfade midpoint the
 * outgoing material (`cutX − X + (v − vXfStart)`), from it on the incoming material
 * (`landX − X + (v − vXfStart)`).
 * @param {ClipGeometry} clip
 * @param {number} v
 * @param {'auto'|'out'|'in'} [half] force one half (used at the exact midpoint)
 * @returns {number}
 */
export function clipX(clip, v, half = 'auto') {
  const incoming = half === 'in' || (half === 'auto' && v >= clip.vXfStart + clip.xfadeS / 2);
  return (incoming ? clip.landX : clip.cutX) - clip.xfadeS + (v - clip.vXfStart);
}

/**
 * Context time of the crossfade midpoint of a clip segment.
 * @param {TimeSegment} seg an active segment whose input lies in the clip
 * @param {ClipGeometry} clip
 */
function clipMidT(seg, clip) {
  return seg.output + (clip.vXfStart + clip.xfadeS / 2 - seg.input) / seg.rate;
}

const SEG_KINDS = new Set(['song', 'clip', 'silent']);

/** @param {TimeSegment} s */
function checkSegment(s) {
  if (!s || typeof s !== 'object') throw new TypeError('TimeMap.put: segment object required');
  for (const k of ['output', 'input', 'rate', 'a0']) {
    if (typeof s[k] !== 'number' || !Number.isFinite(s[k])) throw new TypeError(`TimeMap.put: ${k} must be a finite number, got ${s[k]}`);
  }
  if (typeof s.active !== 'boolean') throw new TypeError('TimeMap.put: active must be boolean');
  if (s.active && !(s.rate > 0)) throw new RangeError(`TimeMap.put: an active segment needs rate > 0, got ${s.rate}`);
  if (!SEG_KINDS.has(s.kind)) throw new TypeError(`TimeMap.put: kind must be song|clip|silent, got ${s.kind}`);
  if (!Number.isInteger(s.runId) || s.runId < 0) throw new TypeError(`TimeMap.put: runId must be a non-negative integer, got ${s.runId}`);
  if (s.kind === 'clip' && !s.clipId) throw new TypeError('TimeMap.put: a clip segment needs clipId');
}

export class TimeMap {
  /** @type {TimeSegment[]} sorted by output, frozen copies */
  #segs = [];
  /** @type {Map<string, ClipGeometry>} */
  #clips = new Map();

  /**
   * Append a segment, replacing every segment at or after `seg.output` (the patched Signalsmith
   * `schedule()` semantics, §7.9 hunk 1).
   * @param {TimeSegment} seg
   * @returns {TimeSegment[]} the segments that were replaced
   */
  put(seg) {
    checkSegment(seg);
    let i = this.#segs.length;
    while (i > 0 && this.#segs[i - 1].output >= seg.output) i--;
    const removed = this.#segs.splice(i);
    /** @type {TimeSegment} */
    const copy = {
      output: seg.output, input: seg.input, rate: seg.rate, active: seg.active, a0: seg.a0,
      kind: seg.kind, runId: seg.runId,
    };
    if (seg.clipId) copy.clipId = seg.clipId;
    this.#segs.push(Object.freeze(copy));
    return removed;
  }

  /** Number of stored segments. */
  get length() { return this.#segs.length; }

  /** The newest segment (or null). @returns {TimeSegment|null} */
  get last() { return this.#segs.length ? this.#segs[this.#segs.length - 1] : null; }

  /** runId of the newest segment (0 when empty). */
  get latestRunId() { return this.#segs.length ? this.#segs[this.#segs.length - 1].runId : 0; }

  /** All stored segments, oldest first (frozen objects; the array is a copy). @returns {TimeSegment[]} */
  get segments() { return this.#segs.slice(); }

  /**
   * Register a clip so clip positions map back to song time x (§7.3). Only the geometry is kept.
   * @param {ClipGeometry} clip
   */
  registerClip(clip) {
    for (const k of ['cutX', 'landX', 'xfadeS', 'vStart', 'vXfStart', 'vXfEnd', 'vEnd']) {
      if (typeof clip[k] !== 'number' || !Number.isFinite(clip[k])) throw new TypeError(`TimeMap.registerClip: ${k} must be finite`);
    }
    if (!clip.id) throw new TypeError('TimeMap.registerClip: clip.id required');
    const { id, cutX, landX, xfadeS, vStart, vXfStart, vXfEnd, vEnd } = clip;
    this.#clips.set(id, Object.freeze({ id, cutX, landX, xfadeS, vStart, vXfStart, vXfEnd, vEnd }));
  }

  /** @param {string} id @returns {ClipGeometry|undefined} */
  clip(id) { return this.#clips.get(id); }

  /**
   * Index of the segment in effect at t (the last one with output ≤ t), −1 if none.
   * @param {number} t
   */
  indexAt(t) {
    const s = this.#segs;
    let lo = 0;
    let hi = s.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (s[mid].output <= t) lo = mid + 1;
      else hi = mid;
    }
    return lo - 1;
  }

  /**
   * Song position of virtual position v, through the clip `clipId` when given and registered.
   * @param {number} v
   * @param {string} [clipId]
   */
  xOfV(v, clipId) {
    const clip = clipId ? this.#clips.get(clipId) : undefined;
    return clip ? clipX(clip, v) : v;
  }

  /**
   * Position at context time t. Before the first segment everything is 0 and inactive.
   * @param {number} t
   * @returns {{ v: number, x: number, a: number, rate: number, active: boolean, seg: TimeSegment|null, runId: number }}
   */
  at(t) {
    const i = this.indexAt(t);
    if (i < 0) return { v: 0, x: 0, a: 0, rate: 0, active: false, seg: null, runId: 0 };
    const s = this.#segs[i];
    const dt = t - s.output;
    const v = s.active ? s.input + dt * s.rate : s.input;
    const a = s.active ? s.a0 + dt * s.rate : s.a0;
    return { v, x: this.xOfV(v, s.clipId), a, rate: s.rate, active: s.active, seg: s, runId: s.runId };
  }

  /**
   * Segments with output ≥ t, oldest first.
   * @param {number} t
   * @returns {TimeSegment[]}
   */
  segmentsFrom(t) {
    let i = this.#segs.length;
    while (i > 0 && this.#segs[i - 1].output >= t) i--;
    return this.#segs.slice(i);
  }

  /**
   * The segment in effect at t (when there is one) and every later segment, oldest first.
   * @param {number} t
   * @returns {TimeSegment[]}
   */
  segmentsSince(t) {
    return this.#segs.slice(Math.max(0, this.indexAt(t)));
  }

  /**
   * Segments that overlap [t0, t1) (a segment lasts until the next one's output).
   * @param {number} t0
   * @param {number} t1
   * @returns {TimeSegment[]}
   */
  history(t0, t1) {
    const s = this.#segs;
    const out = [];
    for (let i = 0; i < s.length; i++) {
      const end = i + 1 < s.length ? s[i + 1].output : Infinity;
      if (s[i].output < t1 && end > t0) out.push(s[i]);
    }
    return out;
  }

  /**
   * Context time at which arrangement position a is (was, or is planned to be) emitted in run
   * `runId` (default: the newest run). Searches active segments only; extrapolates the open-ended
   * last segment. Returns null when a is outside the run's active span.
   * @param {number} a
   * @param {number} [runId]
   * @returns {number|null}
   */
  tForA(a, runId = this.latestRunId) {
    const s = this.#segs;
    for (let i = 0; i < s.length; i++) {
      const seg = s[i];
      if (seg.runId !== runId || !seg.active) continue;
      const end = i + 1 < s.length ? s[i + 1].output : Infinity;
      if (a < seg.a0) continue;
      if (end === Infinity || a < seg.a0 + (end - seg.output) * seg.rate) return seg.output + (a - seg.a0) / seg.rate;
    }
    return null;
  }

  /**
   * Drop segments that ended at or before `beforeT` (the segment in effect at beforeT is kept) and
   * clips no remaining segment references, except the clips in `keep`: the clips of edges that are
   * requested or ready (no segment references a clip before its edge commits) or committed. Without
   * `keep`, a prune between an edge's request and its commit removed its clip and the planner cancelled
   * the edge (integration round 3: queued cues were cancelled while follow mode made a segment per tick).
   * @param {number} beforeT
   * @param {Set<string>|null} [keep] clip ids to keep although no segment references them
   * @returns {number} segments removed
   */
  prune(beforeT, keep = null) {
    const i = this.indexAt(beforeT);
    if (i <= 0) return 0;
    this.#segs.splice(0, i);
    const used = new Set(this.#segs.map((x) => x.clipId).filter(Boolean));
    for (const id of [...this.#clips.keys()]) if (!used.has(id) && !keep?.has(id)) this.#clips.delete(id);
    return i;
  }

  /** Remove everything (segments and clips). */
  clear() {
    this.#segs = [];
    this.#clips.clear();
  }

  /**
   * The engine's x(t) and a(t) for context times [t0, t1) as linear pieces (§2.3 XSegment). Clip
   * interiors are split at the crossfade midpoint, so x steps there while a stays continuous.
   * Inactive pieces have rate 0 and a frozen x/a. The open-ended last segment ends at t1.
   * @param {number} [t0]
   * @param {number} [t1]
   * @param {{ runId?: number }} [opts] restrict to one run
   * @returns {XSegment[]}
   */
  toXSegments(t0 = -Infinity, t1 = Infinity, { runId } = {}) {
    const s = this.#segs;
    /** @type {XSegment[]} */
    const out = [];
    for (let i = 0; i < s.length; i++) {
      const seg = s[i];
      if (runId !== undefined && seg.runId !== runId) continue;
      const end = i + 1 < s.length ? s[i + 1].output : Infinity;
      const lo = Math.max(seg.output, t0);
      const hi = Math.min(end, t1);
      if (!(hi > lo)) continue;
      if (!seg.active) {
        out.push({ t0: lo, t1: hi, x0: this.xOfV(seg.input, seg.clipId), a0: seg.a0, rate: 0, active: false });
        continue;
      }
      const vAt = (/** @type {number} */ t) => seg.input + (t - seg.output) * seg.rate;
      const aAt = (/** @type {number} */ t) => seg.a0 + (t - seg.output) * seg.rate;
      const clip = seg.clipId ? this.#clips.get(seg.clipId) : undefined;
      if (!clip) {
        out.push({ t0: lo, t1: hi, x0: vAt(lo), a0: aAt(lo), rate: seg.rate, active: true });
        continue;
      }
      const tMid = clipMidT(seg, clip);
      if (tMid > lo) {
        const pHi = Math.min(hi, tMid);
        out.push({ t0: lo, t1: pHi, x0: clipX(clip, vAt(lo), 'out'), a0: aAt(lo), rate: seg.rate, active: true });
      }
      if (hi > tMid) {
        const pLo = Math.max(lo, tMid);
        out.push({ t0: pLo, t1: hi, x0: clipX(clip, vAt(pLo), 'in'), a0: aAt(pLo), rate: seg.rate, active: true });
      }
    }
    return out;
  }
}
