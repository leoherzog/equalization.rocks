// Deterministic Karplus-Strong guitar fixtures for the follower self-test [GF §10.1].
//
// Port of docs/research/guitar-follower-proto/proto_synth.py (the project's own prototype, not
// third-party code): the same score (verse 8 bars of strums, chorus 8 bars of 8th-note strums, a
// 4-bar guitar tacet, an 8-bar single-note riff, the chorus again, a held ending chord), the same
// Karplus-Strong recursion `y[n] = x[n] + g/2·(y[n−N] + y[n−N−1])` with a Butterworth-filtered noise
// excitation, the same timbres, jitter, bleed and noise levels, and the same scenarios (steady,
// drift, step, jump). numpy's PCG64 stream cannot be reproduced in JS, so the seeded PRNG here is
// xoshiro128** (normals by Box–Muller): the fixtures are the same recipe and fully deterministic,
// not sample-identical to the Python files.
//
// Pure ES module with no imports: it runs in Node 24 (test/unit/follower-selftest.test.mjs) and in
// the browser (test/browser/follower-worker.html).

/** Sample rate of every fixture. */
export const SR = 44100;
/** Reference tempo. */
export const BPM = 120;
/** One bar in seconds at the reference tempo (4/4). */
export const BAR_S = (4 * 60) / BPM;

/** MIDI voicings (null = muted string), as in the prototype. */
export const CHORDS = Object.freeze({
  G: [43, 47, 50, 55, 59, 67],
  D: [null, null, 50, 57, 62, 66],
  Em: [40, 47, 52, 55, 59, 64],
  C: [null, 48, 52, 55, 60, 64],
  Am: [null, 45, 52, 57, 60, 64],
  F: [41, 48, 53, 57, 60, 65],
  E: [40, 47, 52, 56, 59, 64],
});

/** Sections of the reference score as [startBar, endBar) (the prototype's SECTIONS). */
export const SECTIONS = Object.freeze([[0, 8], [8, 16], [16, 20], [20, 28], [28, 36], [36, 38]]);
/** Grid labels for the sections (tacet and riff are `bridge`, so neither counts as `inst`). */
export const SECTION_LABELS = Object.freeze(['verse', 'chorus', 'bridge', 'bridge', 'chorus', 'outro']);
const SECTION_GROUPS = ['A', 'B', 'C', 'D', 'B', 'E'];
const SECTION_NAMES = ['Verse 1', 'Chorus 1', 'Tacet', 'Riff', 'Chorus 2', 'Outro'];

/** Reference timbre: bright 0.5, decay 0.996, 12 ms stagger. */
export const REF_TIMBRE = Object.freeze({ bright: 0.5, decay: 0.996, stagger: 0.012, gain: 0.5 });
/** Live timbre: bright 0.8, decay 0.993, 18 ms stagger, tanh drive 4, tilt low-pass 2.5 kHz. */
export const LIVE_TIMBRE = Object.freeze({ bright: 0.8, decay: 0.993, stagger: 0.018, gain: 0.3, drive: 4.0, tilt: 2500 });

// ------------------------------------------------------------------------------------------------
// PRNG

/**
 * Seeded PRNG: splitmix32 seeding into xoshiro128**; `normal()` by Box–Muller (one value per call,
 * the second of each pair is cached).
 * @param {number} seed
 * @returns {{uniform(): number, normal(): number}}
 */
export function makeRng(seed) {
  let s = seed >>> 0;
  const split = () => {
    s = (s + 0x9e3779b9) >>> 0;
    let z = s;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
    return (z ^ (z >>> 16)) >>> 0;
  };
  let a = split();
  let b = split();
  let c = split();
  let d = split();
  const next = () => {
    const r = Math.imul(rotl(Math.imul(b, 5) >>> 0, 7), 9) >>> 0;
    const t = (b << 9) >>> 0;
    c ^= a;
    d ^= b;
    b ^= c;
    a ^= d;
    c ^= t;
    d = rotl(d, 11);
    return r;
  };
  const uniform = () => (next() + 0.5) / 4294967296; // (0, 1)
  /** @type {number|null} */
  let spare = null;
  const normal = () => {
    if (spare !== null) {
      const v = spare;
      spare = null;
      return v;
    }
    const u1 = uniform();
    const u2 = uniform();
    const r = Math.sqrt(-2 * Math.log(u1));
    spare = r * Math.sin(2 * Math.PI * u2);
    return r * Math.cos(2 * Math.PI * u2);
  };
  return { uniform, normal };
}

/** @param {number} x @param {number} k */
function rotl(x, k) {
  return ((x << k) | (x >>> (32 - k))) >>> 0;
}

// ------------------------------------------------------------------------------------------------
// Filters (scipy.signal.butter by the bilinear transform with pre-warping, and lfilter)

/**
 * Butterworth low/high-pass coefficients of order 1 or 2, `wn` as a fraction of Nyquist
 * (= scipy.signal.butter(order, wn, btype)).
 * @param {1|2} order
 * @param {number} wn
 * @param {'low'|'high'} type
 * @returns {{b: number[], a: number[]}}
 */
export function butter(order, wn, type) {
  const K = Math.tan((Math.PI * wn) / 2);
  if (order === 1) {
    const n = 1 / (1 + K);
    const a1 = (K - 1) * n;
    return type === 'low' ? { b: [K * n, K * n], a: [1, a1] } : { b: [n, -n], a: [1, a1] };
  }
  const n = 1 / (1 + Math.SQRT2 * K + K * K);
  const a1 = 2 * (K * K - 1) * n;
  const a2 = (1 - Math.SQRT2 * K + K * K) * n;
  if (type === 'low') {
    const b0 = K * K * n;
    return { b: [b0, 2 * b0, b0], a: [1, a1, a2] };
  }
  return { b: [n, -2 * n, n], a: [1, a1, a2] };
}

/**
 * Direct-form IIR filter with zero initial state (= scipy.signal.lfilter(b, a, x), a[0] = 1).
 * @param {{b: number[], a: number[]}} f
 * @param {ArrayLike<number>} x
 * @returns {Float64Array}
 */
export function lfilter(f, x) {
  const { b, a } = f;
  const y = new Float64Array(x.length);
  for (let n = 0; n < x.length; n++) {
    let acc = 0;
    for (let k = 0; k < b.length && k <= n; k++) acc += b[k] * x[n - k];
    for (let k = 1; k < a.length && k <= n; k++) acc -= a[k] * y[n - k];
    y[n] = acc;
  }
  return y;
}

// ------------------------------------------------------------------------------------------------
// Synthesis

/** @param {number} m */
export function midiHz(m) {
  return 440 * 2 ** ((m - 69) / 12);
}

/**
 * One Karplus-Strong pluck.
 * @param {ReturnType<typeof makeRng>} rng
 * @param {number} freq
 * @param {number} dur seconds
 * @param {number} bright excitation low-pass cutoff (fraction of Nyquist)
 * @param {number} decay loop gain
 * @returns {Float64Array}
 */
export function ks(rng, freq, dur, bright, decay) {
  const n = Math.trunc(dur * SR);
  const N = Math.max(2, Math.round(SR / freq));
  const exc = new Float64Array(N);
  for (let k = 0; k < N; k++) exc[k] = rng.normal();
  const x = lfilter(butter(1, Math.min(0.99, bright), 'low'), exc);
  const y = new Float64Array(n);
  const g = decay * 0.5;
  for (let k = 0; k < n; k++) {
    let v = k < N ? x[k] : 0;
    if (k >= N) v += g * y[k - N];
    if (k >= N + 1) v += g * y[k - N - 1];
    y[k] = v;
  }
  return y;
}

/**
 * @typedef {{beat: number, notes: number[], vel: number, kind: 'strum'|'note'}} ScoreEvent
 */

/**
 * The 38-bar reference score (the prototype's build_score).
 * @returns {{events: ScoreEvent[], totalBeats: number}}
 */
export function buildScore() {
  /** @type {ScoreEvent[]} */
  const ev = [];
  const progA = ['G', 'D', 'Em', 'C'];
  const progB = ['Am', 'F', 'C', 'G'];
  let bar = 0;
  /** @param {number} b0 @param {string} chord @param {[number, number, boolean][]} pattern */
  const strumBar = (b0, chord, pattern) => {
    for (const [off, vel, down] of pattern) {
      let notes = CHORDS[chord].filter((n) => n !== null);
      if (!down) notes = notes.slice().reverse();
      ev.push({ beat: b0 + off, notes, vel, kind: 'strum' });
    }
  };
  /** @type {[number, number, boolean][]} */
  const pat = [[0, 1.0, true], [1, 0.7, true], [1.5, 0.5, false], [2.5, 0.6, false], [3, 0.8, true], [3.5, 0.5, false]];
  for (let i = 0; i < 8; i++) strumBar(4 * bar++, progA[i % 4], pat); // verse
  /** @type {[number, number, boolean][]} */
  const pat8 = Array.from({ length: 8 }, (_, k) => [k * 0.5, k % 2 === 0 ? 0.9 : 0.6, k % 2 === 0]);
  for (let i = 0; i < 8; i++) strumBar(4 * bar++, progB[i % 4], pat8); // chorus
  bar += 4; // tacet
  const riff = [55, 57, 59, 62, 64, 62, 59, 57];
  for (let i = 0; i < 8; i++) {
    for (let k = 0; k < 8; k++) ev.push({ beat: 4 * bar + 0.5 * k, notes: [riff[(k + i) % 8] - (i % 2 ? 12 : 0)], vel: 0.8, kind: 'note' });
    bar++;
  }
  for (let i = 0; i < 8; i++) strumBar(4 * bar++, progB[i % 4], pat8); // chorus again
  ev.push({ beat: 4 * bar, notes: CHORDS.G.filter((n) => n !== null), vel: 1.0, kind: 'strum' }); // ending chord
  return { events: ev, totalBeats: 4 * bar + 8 };
}

/**
 * Beat ↔ time map for a relative-tempo function r(beat) (1 = reference tempo), sampled every 1/64 beat
 * (the prototype's make_tempo_map).
 * @param {(b: number) => number} rel
 * @param {number} totalBeats
 * @returns {{beats: Float64Array, times: Float64Array, beatToTime(b: number): number, timeToBeat(t: number): number}}
 */
export function makeTempoMap(rel, totalBeats) {
  const step = 1 / 64;
  const n = Math.round(totalBeats / step) + 1;
  const beats = new Float64Array(n);
  const times = new Float64Array(n);
  for (let k = 0; k < n; k++) beats[k] = k * step;
  for (let k = 1; k < n; k++) times[k] = times[k - 1] + ((60 / BPM) / rel(beats[k - 1])) * step;
  return { beats, times, beatToTime: (b) => interp(b, beats, times), timeToBeat: (t) => interp(t, times, beats) };
}

/**
 * numpy.interp for one value (clamped at the ends).
 * @param {number} x
 * @param {ArrayLike<number>} xp ascending
 * @param {ArrayLike<number>} fp
 */
export function interp(x, xp, fp) {
  const n = xp.length;
  if (!(x > xp[0])) return fp[0];
  if (x >= xp[n - 1]) return fp[n - 1];
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (xp[mid] <= x) lo = mid;
    else hi = mid;
  }
  const f = (x - xp[lo]) / (xp[hi] - xp[lo]);
  return fp[lo] + f * (fp[hi] - fp[lo]);
}

/**
 * Render events to audio (the prototype's render).
 * @param {ReturnType<typeof makeRng>} rng
 * @param {ScoreEvent[]} events
 * @param {(b: number) => number} beatToTime
 * @param {{bright: number, decay: number, stagger: number, gain: number, drive?: number, tilt?: number}} timbre
 * @param {number} totalTime
 * @param {number} [jitterMs]
 * @returns {{audio: Float64Array, onsets: [number, number][]}}
 */
export function render(rng, events, beatToTime, timbre, totalTime, jitterMs = 0) {
  const out = new Float64Array(Math.trunc((totalTime + 3) * SR));
  /** @type {[number, number][]} */
  const onsets = [];
  const fl = Math.trunc(0.03 * SR);
  for (const { beat, notes, vel, kind } of events) {
    const t0 = beatToTime(beat) + (jitterMs ? rng.normal() * (jitterMs / 1000) : 0);
    onsets.push([beat, t0]);
    const stagger = kind === 'strum' ? timbre.stagger : 0;
    const dur = kind === 'strum' ? 1.2 : 0.45;
    for (let i = 0; i < notes.length; i++) {
      const s = ks(rng, midiHz(notes[i]), dur, timbre.bright, timbre.decay);
      const n = s.length;
      for (let k = 0; k < fl; k++) s[n - fl + k] *= 1 - k / (fl - 1);
      const st = Math.trunc((t0 + i * stagger) * SR);
      if (st < 0) continue;
      const e = Math.min(out.length, st + n);
      for (let k = st; k < e; k++) out[k] += vel * s[k - st];
    }
  }
  if (timbre.drive && timbre.drive > 0) {
    const d = timbre.drive;
    const norm = Math.tanh(d);
    for (let k = 0; k < out.length; k++) out[k] = Math.tanh(d * out[k]) / norm;
  }
  if (timbre.tilt) {
    const lp = lfilter(butter(2, timbre.tilt / (SR / 2), 'low'), out);
    for (let k = 0; k < out.length; k++) out[k] = 0.6 * out[k] + 0.4 * lp[k];
  }
  let peak = 0;
  for (let k = 0; k < out.length; k++) peak = Math.max(peak, Math.abs(out[k]));
  const g = timbre.gain / (peak + 1e-9);
  for (let k = 0; k < out.length; k++) out[k] *= g;
  return { audio: out, onsets };
}

/**
 * Synthetic drums in 8ths: sine kick on even beats, noise snare on odd beats, high-passed hats on
 * the off-beats (the prototype's drums).
 * @param {ReturnType<typeof makeRng>} rng
 * @param {(b: number) => number} beatToTime
 * @param {number} totalBeats
 * @param {number} totalTime
 * @param {number} level
 * @returns {Float64Array}
 */
export function drums(rng, beatToTime, totalBeats, totalTime, level) {
  const out = new Float64Array(Math.trunc((totalTime + 3) * SR));
  const n = Math.trunc(0.06 * SR);
  const hp = butter(2, 6000 / (SR / 2), 'high');
  for (let b = 0; b < totalBeats; b += 0.5) {
    const st = Math.trunc(beatToTime(b) * SR);
    if (st + n >= out.length) break;
    const sig = new Float64Array(n);
    if (b % 1 === 0) {
      if (b % 2 === 0) for (let k = 0; k < n; k++) sig[k] = Math.sin((2 * Math.PI * 60 * k) / SR) * Math.exp(-k / (0.012 * SR));
      else for (let k = 0; k < n; k++) sig[k] = rng.normal() * Math.exp(-k / (0.012 * SR));
      for (let k = 0; k < n; k++) out[st + k] += sig[k];
    } else {
      for (let k = 0; k < n; k++) sig[k] = rng.normal() * Math.exp(-k / (0.012 * SR)) * 0.4;
      const f = lfilter(hp, sig);
      for (let k = 0; k < n; k++) out[st + k] += f[k];
    }
  }
  for (let k = 0; k < out.length; k++) out[k] *= level;
  return out;
}

/**
 * Re-order the score's sections (the prototype's resequence).
 * @param {ScoreEvent[]} events
 * @param {number[]} order section indices
 * @returns {{events: ScoreEvent[], amap: [number, number, number][], totalBeats: number}}
 *   amap rows are (live bar start, reference bar start, bars)
 */
export function resequence(events, order) {
  /** @type {ScoreEvent[]} */
  const out = [];
  /** @type {[number, number, number][]} */
  const amap = [];
  let lb = 0;
  for (const si of order) {
    const [b0, b1] = SECTIONS[si];
    for (const e of events) if (e.beat >= 4 * b0 && e.beat < 4 * b1) out.push({ ...e, beat: e.beat - 4 * b0 + 4 * lb });
    amap.push([lb, b0, b1 - b0]);
    lb += b1 - b0;
  }
  return { events: out, amap, totalBeats: 4 * lb };
}

/**
 * @typedef {object} Fixture
 * @property {string} name
 * @property {number} sr
 * @property {Float32Array} ref reference "stem": reference-timbre guitar + separation bleed (drums × 0.03)
 * @property {Float32Array} live instrument input: live-timbre guitar + speaker bleed (unless headphones) + −50 dBFS noise
 * @property {Float32Array} back backing tap: the speaker bleed itself (true-bleed variant, G = 1.5), or the
 *   full-level drums (`backLevel` set, for the estimated-bleed variant)
 * @property {Float32Array} liveBleed the bleed component of `live` (zeros with headphones)
 * @property {number} totalBeats reference beats
 * @property {number} liveTotalBeats
 * @property {[number, number, number][]} amap (live bar, reference bar, bars)
 * @property {[number, number][]} refOnsets (beat, time) of every reference event
 * @property {[number, number][]} liveOnsets (beat, time) of every live event (with jitter, offset by `prefixS`)
 * @property {number} prefixS seconds of noise before the performance starts
 * @property {(tLive: number) => number} gtRefSec ground truth: live time → reference seconds (NaN when unmapped)
 * @property {{live: Float32Array, back: Float32Array}|null} calib 5 s "guitar muted" segment (bleed + noise vs. backing)
 */

/**
 * Build one fixture.
 * @param {'steady'|'drift'|'step'|'jump'} scenario
 * @param {{seed?: number, headphones?: boolean, backLevel?: number|null, startBar?: number, prefixS?: number,
 *          muteFromS?: number|null, mutes?: [number, number][], backLeadS?: number}} [opts]
 *   - `headphones`: no speaker bleed in `live` (the gate gets no bleed term)
 *   - `backLevel`: when set, `back` carries the drums at this level (the engine's master tap) while the
 *     speaker bleed into the mic stays at 0.05; also renders `calib`
 *   - `startBar`: the live performance starts at this reference bar (steady tempo), for `x0` starts
 *   - `prefixS`: seconds of noise only (no guitar, no bleed) before the performance
 *   - `muteFromS`: the player stops playing from this live time on (bleed and noise continue)
 *   - `mutes`: live time ranges [t1, t2) in which the player is silent (bleed and noise continue); the
 *     guitar fades out and back in over 5 ms at each edge
 *   - `backLeadS`: the backing tap leads the bleed the mic hears by this round trip (the engine output
 *     is captured when it is sent; the mic hears it RT later)
 * @returns {Fixture}
 */
export function makeFixture(scenario, opts = {}) {
  const { seed = 7, headphones = false, backLevel = null, startBar = 0, prefixS = 0, muteFromS = null, mutes = [], backLeadS = 0 } = opts;
  const rng = makeRng(seed);
  const { events, totalBeats } = buildScore();
  /** @type {[number, number, number][]} */
  let amap = [[0, 0, totalBeats / 4]];
  let liveEvents = events;
  let liveTotalBeats = totalBeats;
  /** @type {(b: number) => number} */
  let r;
  if (scenario === 'drift') {
    r = (b) => {
      if (b < 32) return 1.0;
      if (b < 64) return 1.0 + (0.12 * (b - 32)) / 32;
      if (b < 96) return 1.12 - (0.22 * (b - 64)) / 32;
      if (b < 128) return 0.9;
      return 0.9 + 0.1 * Math.min(1, (b - 128) / 16);
    };
  } else if (scenario === 'steady') {
    r = () => 1.0;
  } else if (scenario === 'step') {
    r = (b) => (b < 48 ? 1.0 : 1.15);
  } else if (scenario === 'jump') {
    const rs = resequence(events, [0, 1, 1, 2, 3, 4, 5]);
    liveEvents = rs.events;
    amap = rs.amap;
    liveTotalBeats = rs.totalBeats;
    r = (b) => (b < 40 ? 1.0 : 1.05);
  } else {
    throw new RangeError(`unknown scenario ${scenario}`);
  }
  if (startBar > 0) {
    if (scenario !== 'steady') throw new RangeError('startBar is only supported for the steady scenario');
    const b0 = 4 * startBar;
    liveEvents = events.filter((e) => e.beat >= b0).map((e) => ({ ...e, beat: e.beat - b0 }));
    liveTotalBeats = totalBeats - b0;
    amap = [[0, startBar, liveTotalBeats / 4]];
  }
  const refMap = makeTempoMap(() => 1.0, totalBeats);
  const liveMap = makeTempoMap(r, liveTotalBeats);
  const tRef = refMap.beatToTime(totalBeats);
  const tLive = liveMap.beatToTime(liveTotalBeats);
  // The reference is drawn from the PRNG first, so every scenario shares one reference (one song,
  // many takes).
  const refR = render(rng, events, refMap.beatToTime, REF_TIMBRE, tRef);
  const refDrums = drums(rng, refMap.beatToTime, totalBeats, tRef, 0.03);
  const liveR = render(rng, liveEvents, liveMap.beatToTime, LIVE_TIMBRE, tLive, 12.0);
  const ref = new Float32Array(refR.audio.length);
  for (let k = 0; k < ref.length; k++) ref[k] = refR.audio[k] + refDrums[k];
  const liveDrums = drums(rng, liveMap.beatToTime, liveTotalBeats, tLive, 1.0);
  const nLive = liveR.audio.length;
  const pre = Math.round(prefixS * SR);
  const n = pre + nLive;
  const live = new Float32Array(n);
  const liveBleed = new Float32Array(n);
  const back = new Float32Array(n);
  const muteAt = muteFromS === null ? Infinity : Math.round(muteFromS * SR);
  const lead = Math.round(backLeadS * SR);
  const dr = (/** @type {number} */ k) => (k >= 0 && k < liveDrums.length ? liveDrums[k] : 0);
  const fade = Math.round(0.005 * SR);
  const muteRanges = mutes.map(([a, b]) => [Math.round(a * SR), Math.round(b * SR)]);
  /** Guitar gain at live sample `at` (0 inside a mute, 5 ms linear ramps at its edges). */
  const guitarGain = (/** @type {number} */ at) => {
    let g = 1;
    for (const [a, b] of muteRanges) {
      if (at >= a - fade && at < b + fade) g = Math.min(g, Math.max(0, (a - at) / fade, (at - b) / fade));
    }
    return Math.min(1, g);
  };
  for (let k = 0; k < nLive; k++) {
    const at = pre + k;
    if (!headphones) liveBleed[at] = 0.05 * liveDrums[k];
    back[at] = (backLevel === null ? 0.05 : backLevel) * dr(k + lead);
    live[at] = (at < muteAt ? liveR.audio[k] * (muteRanges.length ? guitarGain(at) : 1) : 0) + liveBleed[at];
  }
  const noiseAmp = 10 ** (-50 / 20);
  for (let k = 0; k < n; k++) live[k] += rng.normal() * noiseAmp;

  /** @type {{live: Float32Array, back: Float32Array}|null} */
  let calib = null;
  if (backLevel !== null) {
    const m = 5 * SR;
    calib = { live: new Float32Array(m), back: new Float32Array(m) };
    for (let k = 0; k < m; k++) {
      calib.live[k] = 0.05 * liveDrums[k] + rng.normal() * noiseAmp;
      calib.back[k] = backLevel * dr(k + lead);
    }
  }

  const { beats: lb, times: lt } = liveMap;
  const { beats: rb, times: rt } = refMap;
  const gtRefSec = (/** @type {number} */ t) => {
    const tl = t - prefixS;
    if (tl < 0) return NaN;
    const lbeat = interp(tl, lt, lb);
    for (const [lb0, rb0, nb] of amap) {
      if (lbeat >= 4 * lb0 && lbeat < 4 * (lb0 + nb)) return interp(lbeat - 4 * lb0 + 4 * rb0, rb, rt);
    }
    return NaN;
  };
  const nameParts = [scenario];
  if (headphones) nameParts.push('headphones');
  if (backLevel !== null) nameParts.push('estimated-bleed');
  if (startBar) nameParts.push(`bar${startBar}`);
  if (prefixS) nameParts.push(`prefix${prefixS}s`);
  if (muteFromS !== null) nameParts.push(`mute${muteFromS}s`);
  for (const [a, b] of mutes) nameParts.push(`mute${a}-${b}s`);
  if (backLeadS) nameParts.push(`lead${backLeadS}s`);
  return {
    name: nameParts.join('-'),
    sr: SR,
    ref,
    live,
    back,
    liveBleed,
    totalBeats,
    liveTotalBeats,
    amap,
    refOnsets: refR.onsets,
    liveOnsets: liveR.onsets.map(([b, t]) => [b, t + prefixS]),
    prefixS,
    gtRefSec,
    calib,
  };
}

/**
 * Content-identical reference positions of a reference time (the prototype's `equivalents`): verse
 * bars 0–3 ≡ 4–7; chorus bars 8–11 ≡ 12–15 ≡ 28–31 ≡ 32–35 (1 bar = 2 s).
 * @param {number} t reference seconds
 * @returns {number[]}
 */
export function equivalents(t) {
  const b = t / BAR_S;
  const out = [t];
  if (b >= 0 && b < 8) out.push(((b + 4) % 8) * BAR_S);
  if ((b >= 8 && b < 16) || (b >= 28 && b < 36)) {
    const off = b < 16 ? (b - 8) % 4 : (b - 28) % 4;
    out.push((8 + off) * BAR_S, (12 + off) * BAR_S, (28 + off) * BAR_S, (32 + off) * BAR_S);
  }
  return out;
}

/**
 * The reference score's grid in the `fol/load` shape (`Grid.toFollowerGrid()`): 4/4 at 120 BPM, one
 * bar per 2 s, the sections of SECTIONS; the last bar runs to `duration` (the audio length).
 * @param {number} [duration] seconds (default: 76 s of score + the 3 s render tail)
 * @returns {{beats: number[], beatInBar: number[], meter: 4, bars: object[], sections: object[], duration: number}}
 */
export function fixtureGrid(duration = (buildScore().totalBeats * 60) / BPM + 3) {
  const nBars = SECTIONS[SECTIONS.length - 1][1];
  const beatS = 60 / BPM;
  const beats = [];
  const beatInBar = [];
  for (let j = 0; j < nBars * 4; j++) {
    beats.push(j * beatS);
    beatInBar.push((j % 4) + 1);
  }
  const bars = [];
  for (let i = 0; i < nBars; i++) {
    bars.push({ i, start: i * BAR_S, end: i === nBars - 1 ? duration : (i + 1) * BAR_S, firstBeat: 4 * i, beatCount: 4 });
  }
  const sections = SECTIONS.map(([b0, b1], i) => ({
    i,
    startBar: b0,
    endBar: b1,
    start: b0 * BAR_S,
    end: b1 === nBars ? duration : b1 * BAR_S,
    label: SECTION_LABELS[i],
    group: SECTION_GROUPS[i],
    name: SECTION_NAMES[i],
  }));
  return { beats, beatInBar, meter: 4, bars, sections, duration };
}

/**
 * Render part of the reference score alone (guitar only, no drums or noise) at the reference tempo,
 * shifted by `offsetS`.
 * @param {{fromBar?: number, toBar?: number, offsetS?: number, timbre?: typeof REF_TIMBRE, seed?: number}} [opts]
 * @returns {{audio: Float32Array, events: (ScoreEvent & {time: number})[]}} event times include the offset
 */
export function renderPart({ fromBar = 0, toBar = 16, offsetS = 0.25, timbre = REF_TIMBRE, seed = 3 } = {}) {
  const rng = makeRng(seed);
  const { events, totalBeats } = buildScore();
  const part = events.filter((e) => e.beat >= 4 * fromBar && e.beat < 4 * toBar).map((e) => ({ ...e, beat: e.beat - 4 * fromBar }));
  const map = makeTempoMap(() => 1.0, totalBeats);
  const b2t = (/** @type {number} */ b) => map.beatToTime(b) + offsetS;
  const { audio, onsets } = render(rng, part, b2t, timbre, b2t(4 * (toBar - fromBar)));
  return { audio: Float32Array.from(audio), events: part.map((e, k) => ({ ...e, time: onsets[k][1] })) };
}

/**
 * A strummed chord (default E major) repeated every `periodS` seconds for `seconds`, rendered with the
 * reference timbre: the fixture for the gain-invariance test.
 * @param {{chord?: string, seconds?: number, periodS?: number, seed?: number}} [opts]
 * @returns {{audio: Float32Array, onsets: number[]}} onset times of the first string of each strum
 */
export function strummedChord({ chord = 'E', seconds = 20, periodS = 0.5, seed = 11 } = {}) {
  const rng = makeRng(seed);
  /** @type {ScoreEvent[]} */
  const events = [];
  const notes = CHORDS[chord].filter((n) => n !== null);
  for (let t = 0.25, k = 0; t < seconds - 1.2; t += periodS, k++) {
    events.push({ beat: t, notes: k % 2 === 0 ? notes : notes.slice().reverse(), vel: k % 2 === 0 ? 1.0 : 0.7, kind: 'strum' });
  }
  const { audio, onsets } = render(rng, events, (b) => b, REF_TIMBRE, seconds - 3);
  return { audio: Float32Array.from(audio), onsets: onsets.map(([, t]) => t) };
}
