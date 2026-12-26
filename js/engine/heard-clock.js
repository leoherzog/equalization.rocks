// The context time that is heard at a moment (ARCHITECTURE.md §7.7), from `getOutputTimestamp()`. That timestamp should
// name the frame that leaves the loudspeaker, about `outputLatency` behind `currentTime`. WebKit names the frame that is
// rendered now (bug 332977), up to a quarter of a second early with Bluetooth headphones. No property tells which of the
// two a browser does, so the clock looks at every start of the band, and subtracts `outputLatency` only where it must.

/** Samples in one look: the ticks of half a second. */
const SAMPLES = 20;
/** A shorter latency does not show, and it is too close to the length of a buffer to compare with. */
const MIN_LATENCY_S = 0.01;
/** A timestamp this far behind `currentTime` counts from zero again: WebKit's audio process has restarted. */
const RESTARTED_S = 1;

export class HeardClock {
  /** @type {AudioContext} */ #ctx;
  #early = false;
  /** `outputLatency` as last read while the context ran: it is 0 while the context is stopped. */ #latencyS = 0;
  /** Samples still to take in this look. */ #left = 0;
  /** The furthest that a timestamp was behind `currentTime` in this look. */ #behindS = 0;

  /** @param {AudioContext} ctx */
  constructor(ctx) {
    this.#ctx = ctx;
  }

  /** Whether the timestamps are early by the output latency, as the last look showed. */
  get early() { return this.#early; }

  /** Look again over the next samples. */
  look() {
    this.#left = SAMPLES;
    this.#behindS = 0;
  }

  /** Take one sample; called at every tick while the band plays. */
  sample() {
    const ctx = this.#ctx;
    if (!this.#left || ctx.state !== 'running' || !ctx.outputLatency) return;
    this.#latencyS = ctx.outputLatency;
    const t = this.#stamp();
    if (t === null || this.#latencyS < MIN_LATENCY_S) return;
    this.#behindS = Math.max(this.#behindS, ctx.currentTime - t - (this.#early ? this.#latencyS : 0));
    this.#left -= 1;
    if (!this.#left) this.#early = this.#behindS < this.#latencyS / 2;
  }

  /** What is heard now by the timestamp; null when there is none to use. */
  #stamp() {
    const ts = this.#ctx.getOutputTimestamp?.();
    if (!ts?.contextTime || !ts.performanceTime) return null;
    const t = ts.contextTime + (performance.now() - ts.performanceTime) / 1000;
    if (this.#ctx.currentTime - t > RESTARTED_S) return null;
    return this.#early ? t - this.#latencyS : t;
  }

  /** The context time that is heard now. */
  now() {
    const ctx = this.#ctx;
    const t = this.#stamp();
    if (t !== null) return Math.min(t, ctx.currentTime);
    return Math.max(0, ctx.currentTime - (ctx.baseLatency || 0) - (ctx.outputLatency || 0));
  }

  /** The context time that is heard at a `performance.now()` time. @param {number} perfMs */
  at(perfMs) {
    return (this.#stamp() ?? this.now()) + (perfMs - performance.now()) / 1000;
  }
}
