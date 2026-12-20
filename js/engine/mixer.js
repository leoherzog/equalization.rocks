// The engine's Web Audio graph after the stretchers (ARCHITECTURE.md §7.2, §7.5, §2.10):
//
//   stretcher[stem] → stemGain (mute/solo/volume) → intensityGain → duckGain → analyser ─┐
//   click buffers → clickIn ─────────────────────────────────────────────────────────────┴→ master → destination
//                                                                                    master → tap (mono)
//
// Mute, solo, volume, intensity and the duck policy all act after the stretchers, so stems never need
// re-rendering. duckGain is a separate node so a jump's duck and a bar-line intensity ramp never edit
// the same automation timeline.

/** @typedef {import('../contracts/types.js').StemName} StemName */

/** Ramp for mute/solo/volume changes (§2.10). */
export const MIX_RAMP_S = 0.015;
/** The instrument stem's default volume: unmuting it gives a quiet guide track (§7.5). */
export const GUIDE_VOL_DB = -12;
/** Analyser frame for the meters. */
const METER_FFT = 512;

/** @param {number} db */
export function dbToGain(db) {
  return db === -Infinity ? 0 : Math.pow(10, db / 20);
}

/**
 * Mirrors the automation this module schedules on one AudioParam (setValueAtTime + linear ramps only),
 * so the value at any future time is known and a new ramp can start exactly from it.
 */
class Automation {
  /** @type {AudioParam} */ #param;
  /** @type {BaseAudioContext} */ #ctx;
  /** @type {{ t: number, v: number, ramp: boolean }[]} */ #ev;

  /** @param {BaseAudioContext} ctx @param {AudioParam} param @param {number} value */
  constructor(ctx, param, value) {
    this.#ctx = ctx;
    this.#param = param;
    param.value = value;
    this.#ev = [{ t: 0, v: value, ramp: false }];
  }

  /** Value at context time t according to the scheduled events. @param {number} t */
  valueAt(t) {
    const ev = this.#ev;
    let i = ev.length - 1;
    while (i > 0 && ev[i].t > t) i--;
    const cur = ev[i];
    const next = ev[i + 1];
    if (next && next.ramp && next.t > cur.t) return cur.v + (next.v - cur.v) * ((t - cur.t) / (next.t - cur.t));
    return cur.v;
  }

  /**
   * Hold the current trajectory at t0 and ramp linearly to `value` over `s` seconds.
   * @param {number} value
   * @param {number} t0
   * @param {number} s
   */
  rampTo(value, t0, s) {
    const t = Math.max(t0, this.#ctx.currentTime);
    const held = this.valueAt(t);
    const p = this.#param;
    if (typeof p.cancelAndHoldAtTime === 'function') p.cancelAndHoldAtTime(t);
    else p.cancelScheduledValues(t);
    p.setValueAtTime(held, t);
    this.#ev = this.#ev.filter((e) => e.t < t);
    this.#ev.push({ t, v: held, ramp: false });
    if (s > 0) {
      p.linearRampToValueAtTime(value, t + s);
      this.#ev.push({ t: t + s, v: value, ramp: true });
    } else {
      p.setValueAtTime(value, t);
      this.#ev.push({ t, v: value, ramp: false });
    }
    // Keep the model short: events well in the past collapse into one.
    const now = this.#ctx.currentTime;
    while (this.#ev.length > 2 && this.#ev[1].t < now - 1 && this.#ev[2].t < now - 1) this.#ev.shift();
  }

  /** The value the param will settle at after every scheduled event. */
  get target() { return this.#ev[this.#ev.length - 1].v; }
}

/**
 * @typedef {{ stemGain: GainNode, intensityGain: GainNode, duckGain: GainNode, analyser: AnalyserNode,
 *             stemAuto: Automation, intensityAuto: Automation, duckAuto: Automation, buf: Float32Array }} Chain
 * @typedef {{ mute: boolean, solo: boolean, volDb: number }} StemMix
 */

export class Mixer {
  /** @type {BaseAudioContext} */ #ctx;
  /** @type {Map<StemName, Chain>} */ #chains = new Map();
  /** @type {Map<StemName, StemMix>} */ #mix = new Map();
  /** @type {StemName|null} */ #instrument;
  #masterAuto;
  #clickAuto;

  /**
   * @param {BaseAudioContext} ctx
   * @param {{ instrumentStem?: StemName|null, destination?: AudioNode }} [o]
   */
  constructor(ctx, { instrumentStem = 'guitar', destination = ctx.destination } = {}) {
    this.#ctx = ctx;
    this.#instrument = instrumentStem;
    /** Master bus; pause/stop/end fades act here. */
    this.master = ctx.createGain();
    this.master.connect(destination);
    /** Mono backing tap for the follower's bleed subtraction (§7.2, [GF §3.1]). */
    this.tap = new GainNode(ctx, { channelCount: 1, channelCountMode: 'explicit', channelInterpretation: 'speakers' });
    this.master.connect(this.tap);
    /** Click input (pre-master, so the follower's bleed path hears the clicks). */
    this.clickIn = ctx.createGain();
    this.clickIn.connect(this.master);
    this.#masterAuto = new Automation(ctx, this.master.gain, 1);
    this.#clickAuto = new Automation(ctx, this.clickIn.gain, 1);
  }

  /** @returns {AudioNode} */
  get backingTap() { return this.tap; }
  /** Stems with a chain. @returns {StemName[]} */
  get stems() { return [...this.#chains.keys()]; }
  get instrumentStem() { return this.#instrument; }

  /** Default mix of a stem: the instrument stem is muted at −12 dB (§7.5). @param {StemName} stem */
  #defaultMix(stem) {
    return stem === this.#instrument ? { mute: true, solo: false, volDb: GUIDE_VOL_DB } : { mute: false, solo: false, volDb: 0 };
  }

  /**
   * The stem's chain, created on first use.
   * @param {StemName} stem
   * @returns {Chain}
   */
  ensureStem(stem) {
    let ch = this.#chains.get(stem);
    if (ch) return ch;
    const ctx = this.#ctx;
    const stemGain = ctx.createGain();
    const intensityGain = ctx.createGain();
    const duckGain = ctx.createGain();
    const analyser = new AnalyserNode(ctx, { fftSize: METER_FFT, smoothingTimeConstant: 0 });
    stemGain.connect(intensityGain).connect(duckGain).connect(analyser).connect(this.master);
    if (!this.#mix.has(stem)) this.#mix.set(stem, this.#defaultMix(stem));
    ch = {
      stemGain, intensityGain, duckGain, analyser,
      stemAuto: new Automation(ctx, stemGain.gain, 0),
      intensityAuto: new Automation(ctx, intensityGain.gain, 1),
      duckAuto: new Automation(ctx, duckGain.gain, 1),
      buf: new Float32Array(METER_FFT),
    };
    this.#chains.set(stem, ch);
    this.#applyGains(0);
    return ch;
  }

  /**
   * Connect a stretcher's output to the stem's chain.
   * @param {StemName} stem
   * @param {AudioNode} node
   */
  connectSource(stem, node) {
    node.connect(this.ensureStem(stem).stemGain);
  }

  /**
   * The analyser at the end of a stem's chain (its post-mix signal; tests tap it).
   * @param {StemName} stem
   * @returns {AudioNode|null}
   */
  stemOutput(stem) { return this.#chains.get(stem)?.analyser ?? null; }

  /**
   * Mute, solo and volume (15 ms ramps). Solo: if any stem is soloed every other stem is silent; mute
   * wins over solo (§7.5).
   * @param {StemName} stem
   * @param {Partial<StemMix>} patch
   */
  setStem(stem, patch = {}) {
    const cur = this.#mix.get(stem) ?? this.#defaultMix(stem);
    const next = { ...cur };
    if (patch.mute !== undefined) next.mute = Boolean(patch.mute);
    if (patch.solo !== undefined) next.solo = Boolean(patch.solo);
    if (patch.volDb !== undefined) {
      if (typeof patch.volDb !== 'number' || Number.isNaN(patch.volDb)) throw new TypeError(`Mixer.setStem: bad volDb ${patch.volDb}`);
      next.volDb = patch.volDb;
    }
    this.#mix.set(stem, next);
    this.#applyGains(MIX_RAMP_S);
  }

  /** @param {StemName} stem @returns {StemMix} */
  getStem(stem) { return { ...(this.#mix.get(stem) ?? this.#defaultMix(stem)) }; }

  /** The whole mix. @returns {Partial<Record<StemName, StemMix>>} */
  get mix() { return Object.fromEntries([...this.#mix].map(([k, v]) => [k, { ...v }])); }

  /**
   * Make `stem` the instrument stem and give it the default guide settings (muted, −12 dB).
   * @param {StemName|null} stem
   */
  setInstrumentStem(stem) {
    if (stem === this.#instrument) return;
    this.#instrument = stem;
    if (stem) this.#mix.set(stem, this.#defaultMix(stem));
    this.#applyGains(MIX_RAMP_S);
  }

  /** @param {number} rampS */
  #applyGains(rampS) {
    const anySolo = [...this.#chains.keys()].some((s) => this.#mix.get(s)?.solo && !this.#mix.get(s)?.mute);
    const now = this.#ctx.currentTime;
    for (const [stem, ch] of this.#chains) {
      const m = this.#mix.get(stem) ?? this.#defaultMix(stem);
      const g = m.mute || (anySolo && !m.solo) ? 0 : dbToGain(m.volDb);
      if (Math.abs(ch.stemAuto.target - g) > 1e-9) ch.stemAuto.rampTo(g, now, rampS);
    }
  }

  /**
   * Intensity targets (Phase 3): per-stem gain changes in dB relative to the user's mix, ramped over
   * `rampS` from `atT` (a bar line).
   * @param {Partial<Record<StemName, number>>} targetsDb
   * @param {number} atT
   * @param {number} rampS
   */
  setIntensity(targetsDb, atT, rampS) {
    for (const [stem, db] of Object.entries(targetsDb)) {
      const ch = this.ensureStem(/** @type {StemName} */ (stem));
      ch.intensityAuto.rampTo(dbToGain(/** @type {number} */ (db)), atT, Math.max(0, rampS));
    }
  }

  /**
   * Duck policy (§7.3): silent at `tCut` after a `downS` ramp, back up over `upS` from `tRestore`.
   * @param {StemName} stem
   * @param {{ tCut: number, downS: number, tRestore: number, upS?: number }} o
   */
  duck(stem, { tCut, downS, tRestore, upS = 0.005 }) {
    const ch = this.#chains.get(stem);
    if (!ch) return;
    ch.duckAuto.rampTo(0, tCut - downS, downS);
    ch.duckAuto.rampTo(1, Math.max(tRestore, tCut), upS);
  }

  /** Cancel every duck from t on (a new run). @param {number} t */
  resetDucks(t) {
    for (const ch of this.#chains.values()) if (ch.duckAuto.valueAt(t) !== 1 || ch.duckAuto.target !== 1) ch.duckAuto.rampTo(1, t, 0.005);
  }

  /**
   * Master fade: ramp from the value at t to `toGain` over `s` seconds.
   * @param {number} t
   * @param {number} toGain
   * @param {number} s
   */
  fadeMaster(t, toGain, s) {
    this.#masterAuto.rampTo(toGain, t, s);
  }

  /** Master gain at context time t (scheduled). @param {number} t */
  masterAt(t) { return this.#masterAuto.valueAt(t); }

  /** @param {number} g click level (linear) */
  setClickGain(g) {
    if (!(g >= 0)) throw new RangeError(`Mixer.setClickGain: bad gain ${g}`);
    this.#clickAuto.rampTo(g, this.#ctx.currentTime, MIX_RAMP_S);
  }

  /**
   * Peak level of each stem's last analyser frame (dBFS; −Infinity for silence).
   * @returns {Partial<Record<StemName, number>>}
   */
  levels() {
    /** @type {Partial<Record<StemName, number>>} */
    const out = {};
    for (const [stem, ch] of this.#chains) {
      ch.analyser.getFloatTimeDomainData(ch.buf);
      let peak = 0;
      for (let i = 0; i < ch.buf.length; i++) {
        const v = Math.abs(ch.buf[i]);
        if (v > peak) peak = v;
      }
      out[stem] = peak > 0 ? 20 * Math.log10(peak) : -Infinity;
    }
    return out;
  }
}
