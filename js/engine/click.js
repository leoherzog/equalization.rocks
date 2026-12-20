// Count-in click (ARCHITECTURE.md §7.6, §2.10): pre-rendered 25 ms blips (1,568 Hz accent, 1,046 Hz
// normal) played through `master`, so the follower's bleed subtraction sees them.

/** Blip length and pitches (§2.10). */
export const CLICK = Object.freeze({ lengthS: 0.025, accentHz: 1568, normalHz: 1046, accentAmp: 0.8, normalAmp: 0.55 });

/**
 * One blip: a sine with a 1 ms linear attack and an exponential decay to −60 dB at the end.
 * @param {number} sampleRate
 * @param {number} hz
 * @param {number} amp
 * @returns {Float32Array}
 */
export function renderBlip(sampleRate, hz, amp) {
  const n = Math.round(CLICK.lengthS * sampleRate);
  const att = Math.max(1, Math.round(0.001 * sampleRate));
  const k = Math.log(1000) / n; // e^(−k n) = 1/1000
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const env = (i < att ? i / att : 1) * Math.exp(-k * i);
    out[i] = amp * env * Math.sin((2 * Math.PI * hz * i) / sampleRate);
  }
  return out;
}

export class Click {
  /** @type {BaseAudioContext} */ #ctx;
  /** @type {GainNode} */ #gain;
  /** @type {{ accent: AudioBuffer, normal: AudioBuffer }} */ #buffers;
  /** @type {{ t: number, src: AudioBufferSourceNode }[]} */ #sources = [];

  /**
   * @param {BaseAudioContext} ctx
   * @param {AudioNode} out where the clicks go (the mixer's clickIn)
   * @param {{ gain?: number }} [o]
   */
  constructor(ctx, out, { gain = 0.6 } = {}) {
    this.#ctx = ctx;
    this.#gain = ctx.createGain();
    this.#gain.gain.value = gain;
    this.#gain.connect(out);
    const make = (/** @type {number} */ hz, /** @type {number} */ amp) => {
      const data = renderBlip(ctx.sampleRate, hz, amp);
      const b = ctx.createBuffer(1, data.length, ctx.sampleRate);
      b.getChannelData(0).set(data);
      return b;
    };
    this.#buffers = { accent: make(CLICK.accentHz, CLICK.accentAmp), normal: make(CLICK.normalHz, CLICK.normalAmp) };
  }

  /**
   * Schedule blips at context times (accent on each bar's first beat).
   * @param {{ t: number, accent: boolean }[]} ticks
   */
  schedule(ticks) {
    for (const { t, accent } of ticks) {
      const src = new AudioBufferSourceNode(this.#ctx, { buffer: accent ? this.#buffers.accent : this.#buffers.normal });
      src.connect(this.#gain);
      src.start(Math.max(t, this.#ctx.currentTime));
      const entry = { t, src };
      this.#sources.push(entry);
      src.onended = () => {
        const i = this.#sources.indexOf(entry);
        if (i >= 0) this.#sources.splice(i, 1);
        src.disconnect();
      };
    }
  }

  /** Cancel every blip that starts at or after t. @param {number} t */
  cancelAfter(t) {
    for (const e of this.#sources.slice()) {
      if (e.t >= t) {
        try {
          e.src.stop();
        } catch { /* already stopped */ }
        e.src.disconnect();
        this.#sources.splice(this.#sources.indexOf(e), 1);
      }
    }
  }

  /** @param {number} g click level (linear, 0…1) */
  setGain(g) {
    if (!(g >= 0)) throw new RangeError(`Click.setGain: bad gain ${g}`);
    this.#gain.gain.setTargetAtTime(g, this.#ctx.currentTime, 0.005);
  }

  /** Start times of the blips not yet played. */
  get pending() { return this.#sources.map((e) => e.t); }
}
