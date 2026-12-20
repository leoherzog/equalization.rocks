// Tier B follower self-test (ARCHITECTURE.md §10.4, [GF §10.2]): a live signal re-rendered from the player's
// instrument stem (the app: the open song's separated stem of the player's part; the test page: the truth guitar
// stem), warped through the patched Signalsmith Stretch in an OfflineAudioContext (drift, step, and a jump in a
// cued and an uncued variant), corrupted (tanh drive, tilt EQ, −4 dB, −50 dBFS noise) and mixed with speaker bleed
// (the other stems, warped identically, delayed by a known round trip and at −20 dB), then streamed through the
// follower modules at full speed and scored against the warp's exact, equivalence-aware ground truth.
//
// Signals (all mono, 44.1 kHz, live time t = 0 at the backing's song position 0):
//   bleed (the backing tap) = the other stems through the warp, as the engine would emit them
//   live (the mic)          = delay_RT( drive → tilt → −4 dB of the warped part  +  −20 dB · bleed )  +  noise
// The player plays in sync with what they hear, so the part reaches the capture one round trip after the
// backing defines its position, like the bleed: the truth is x = w(t − RT − stretcher offset).
//
// The follower gets a bleed gain and noise floor estimated over the first TIER_B.calibS of a mic in which the part
// is silent (`tierB({bleedFrom})`, `tierBBleed`):
//   'start' (the default; the test page) the mic itself, which is right only where the part is tacet there, as the
//           test songs' guitar is (with the part playing, the median gain was measured 26× too high);
//   'muted' (the app) the exact instrument-muted mic, `mutedMic`, rebuilt from the render's own bleed and the noise
//           it added, which needs no tacet: most parts (bass, drums, keys, vocals) play from the first bars.
//
// renderWarped() and measureStretchOffset() need Web Audio (OfflineAudioContext, AudioWorklet); warpSchedule(),
// mutedMic(), tierBBleed(), streamFollower(), estimateBleed() and scoreVariant() are pure. tierB() takes the Web
// Audio steps as replaceable arguments, so the rest of it runs in Node. Nothing touches a browser global at import
// time.

import { SAMPLE_RATE } from '../contracts/constants.js';
import { createPcm, pcmViews } from '../contracts/sab-layouts.js';
import { StretchBank } from '../engine/stretch-bank.js';
import { Follower } from '../follow/follower.js';
import { FeatureExtractor, Framer, FPS } from '../follow/features.js';
import { estimateBleedGain, residualFloorDb } from '../follow/gate.js';
import { findDelay, makeSweep } from '../audio/latency-math.js';
import { syntheticGt } from './ground-truth.js';
import { alignmentSeries, summarize, timeToRecover, tempoError, offBeatSpans } from './metrics.js';

/** @typedef {import('../contracts/types.js').FollowerUpdate} FollowerUpdate */
/** @typedef {import('../contracts/types.js').JumpEdge} JumpEdge */
/** @typedef {{t0: number, t1: number, x0: number, a0: number, rate: number}} WarpPiece live time → song x and a */

/** Tier B constants (§10.4). */
export const TIER_B = Object.freeze({
  /** Known round trip of the simulated speaker/player path: 2,646 frames = 60 ms. */
  rtFrames: 2646,
  /** Speaker bleed level of the backing in the mic (dB). */
  bleedDb: -20,
  /** White noise in the mic (dBFS RMS). */
  noiseDbfs: -50,
  /** The part's level change after the drive and tilt (dB). */
  gainDb: -4,
  /** tanh drive: y = tanh(drive·x)/tanh(drive). */
  drive: 4,
  /** Tilt EQ: a low shelf up and a high shelf down (a darker, different instrument). */
  tilt: Object.freeze({ lowHz: 400, lowDb: 3, highHz: 3000, highDb: -4 }),
  /**
   * Seconds at the start the bleed gain is estimated over: of the mic itself (bleedFrom 'start', which assumes the
   * part is tacet there, as the guitar is in the test songs) or of the instrument-muted mic (bleedFrom 'muted').
   */
  calibS: 5,
  /** Piece length of a smooth warp curve (s); steps and jumps fall on piece boundaries. */
  pieceS: 0.1,
  /** A cued jump's edge reaches the follower this long before its bar line (the engine commits ≈ 0.6 s ahead). */
  edgeAheadS: 1,
  /** Frames after the end of the warp excluded from the metrics (GF §10.1: the last 4 s). */
  excludeLastS: 4,
  /** Tail rendered after the warp ends (s). */
  tailS: 0.5,
});

/** Variants of the self-test: the curve rendered and what the follower is told. */
export const TIER_B_VARIANTS = Object.freeze({
  drift: Object.freeze({ curve: 'drift', jumpMode: null, timemap: true }),
  step: Object.freeze({ curve: 'step', jumpMode: null, timemap: true }),
  'jump-cued': Object.freeze({ curve: 'jump', jumpMode: 'cued', timemap: true }),
  'jump-uncued': Object.freeze({ curve: 'jump', jumpMode: 'uncued', timemap: false }),
});

/**
 * Report-only reference thresholds: Tier A's drift and step numbers (and the jump ones) minus 10 points
 * [GF §10.2]. `le100`/`leBeat` are percentages of evaluated frames.
 */
export const TIER_B_REFERENCE = Object.freeze({
  drift: Object.freeze({ le100: 80, leBeat: 87 }),
  step: Object.freeze({ le100: 50, leBeat: 75 }),
  'jump-cued': Object.freeze({ le100: 80, leBeat: 87 }),
  'jump-uncued': Object.freeze({ leBeat: 70 }),
});

/**
 * Live tempo ratio r at song beat b for a warp curve [GF §10.1 Tier A curves]: `drift` 1.0 → 1.12 (beats 32–64)
 * → 0.90 (64–96), held, back to 1.0 by beat 144; `step` +15 % from beat 48; `jump` 1.05 after beat 40;
 * `steady` 1.
 * @param {'drift'|'step'|'jump'|'steady'} curve
 * @param {number} b song beat
 */
export function curveRate(curve, b) {
  switch (curve) {
    case 'drift':
      if (b < 32) return 1.0;
      if (b < 64) return 1.0 + (0.12 * (b - 32)) / 32;
      if (b < 96) return 1.12 - (0.22 * (b - 64)) / 32;
      if (b < 128) return 0.9;
      return 0.9 + 0.1 * Math.min(1, (b - 128) / 16);
    case 'step': return b < 48 ? 1.0 : 1.15;
    case 'jump': return b < 40 ? 1.0 : 1.05;
    case 'steady': return 1.0;
    default: throw new RangeError(`curveRate: unknown curve ${curve}`);
  }
}

/**
 * The warp: pieces of constant rate mapping live time to song position x and arrangement position a, until x
 * reaches the song's end. A jump (`jump: {cutX, landX}`) is taken once, the first time x reaches cutX: x
 * continues at landX while a stays continuous. Rates are evaluated at each piece's song-position midpoint.
 * @param {{ curve: 'drift'|'step'|'jump'|'steady', durationS: number, beatOf?: (x: number) => number,
 *           jump?: {cutX: number, landX: number}|null, pieceS?: number }} o
 *   beatOf: song beat at song position x (default x / 0.5, 120 BPM)
 * @returns {{ pieces: WarpPiece[], liveDurationS: number, jumpAt: {t: number, cutX: number, landX: number, aCut: number}|null }}
 */
export function warpSchedule({ curve, durationS, beatOf = (x) => x / 0.5, jump = null, pieceS = TIER_B.pieceS }) {
  /** @type {WarpPiece[]} */
  const pieces = [];
  let t = 0;
  let x = 0;
  let a = 0;
  let jumped = !jump;
  /** @type {{t: number, cutX: number, landX: number, aCut: number}|null} */
  let jumpAt = null;
  let guard = 0;
  while (x < durationS - 1e-9) {
    if (++guard > 1e6) throw new Error('warpSchedule: runaway');
    // Steps of the curve fall on piece boundaries: shorten a piece that would cross a beat where r jumps.
    let r = curveRate(curve, beatOf(x));
    let dt = pieceS;
    const rMid = curveRate(curve, beatOf(x + (r * dt) / 2));
    if (Math.abs(rMid - r) < 1e-12) {
      // constant over the piece
    } else if (curve === 'drift') {
      r = rMid;
    } else {
      // A step inside the piece: end the piece at the step (found by bisection on x).
      let lo = 0;
      let hi = dt;
      for (let k = 0; k < 40; k++) {
        const m = (lo + hi) / 2;
        if (Math.abs(curveRate(curve, beatOf(x + r * m)) - r) < 1e-12) lo = m;
        else hi = m;
      }
      dt = Math.max(1e-4, hi);
    }
    let xEnd = x + r * dt;
    if (!jumped && jump && xEnd >= jump.cutX - 1e-12) {
      dt = (jump.cutX - x) / r;
      xEnd = jump.cutX;
    }
    if (xEnd > durationS) {
      dt = (durationS - x) / r;
      xEnd = durationS;
    }
    if (dt > 1e-9) pieces.push({ t0: t, t1: t + dt, x0: x, a0: a, rate: r });
    t += dt;
    a += r * dt;
    x = xEnd;
    if (!jumped && jump && Math.abs(x - jump.cutX) < 1e-9) {
      jumped = true;
      jumpAt = { t, cutX: jump.cutX, landX: jump.landX, aCut: a };
      x = jump.landX;
    }
  }
  return { pieces, liveDurationS: t, jumpAt };
}

/**
 * Down-mix one stem (mono or [L, R]) to a new mono Float32Array.
 * @param {Float32Array|Float32Array[]} s
 */
function toMono(s) {
  if (s instanceof Float32Array) return s;
  if (s.length === 1) return s[0];
  const n = s[0].length;
  const out = new Float32Array(n);
  for (const ch of s) for (let i = 0; i < n; i++) out[i] += ch[i];
  const inv = 1 / s.length;
  for (let i = 0; i < n; i++) out[i] *= inv;
  return out;
}

/** Deterministic standard-normal noise (xorshift32 + Box–Muller). @param {number} n @param {number} sigma @param {number} seed */
function gaussianNoise(n, sigma, seed) {
  const out = new Float32Array(n);
  let s = (seed >>> 0) || 1;
  const u = () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return (s + 0.5) / 4294967296;
  };
  for (let i = 0; i < n; i += 2) {
    const r = Math.sqrt(-2 * Math.log(u()));
    const th = 2 * Math.PI * u();
    out[i] = sigma * r * Math.cos(th);
    if (i + 1 < n) out[i + 1] = sigma * r * Math.sin(th);
  }
  return out;
}

/** tanh(drive·x)/tanh(drive) as a WaveShaper curve. @param {number} drive */
function driveCurve(drive) {
  const n = 4096;
  const c = new Float32Array(n);
  const norm = Math.tanh(drive);
  for (let i = 0; i < n; i++) {
    const x = (2 * i) / (n - 1) - 1;
    c[i] = Math.tanh(drive * x) / norm;
  }
  return c;
}

/** A mono Pcm (one SharedArrayBuffer channel) holding `x`. @param {Float32Array} x */
function monoPcm(x) {
  const p = createPcm(x.length, 1, SAMPLE_RATE);
  pcmViews(p)[0].set(x);
  return p;
}

/**
 * A mono GainNode that down-mixes its input with the speaker rules.
 * @param {BaseAudioContext} ctx @param {number} gain
 */
function monoGain(ctx, gain = 1) {
  return new GainNode(ctx, { gain, channelCount: 1, channelCountMode: 'explicit', channelInterpretation: 'speakers' });
}

/**
 * Render a Tier B take offline.
 * @param {{ stem: Float32Array|Float32Array[], others: (Float32Array|Float32Array[])[], curve: 'drift'|'step'|'jump'|'steady',
 *           jumpMode?: 'cued'|'uncued'|null, rtFrames?: number, sr?: number, durationS?: number,
 *           beatOf?: (x: number) => number, jump?: {cutX: number, landX: number, cutBar?: number, landBar?: number}|null,
 *           equivalence?: ((x: number) => number[])|null, offsetS?: number, seed?: number }} o
 *   stem: the part the live signal is made from (the player's instrument stem, song time, 44.1 kHz); others: the
 *   other stems (the bleed); durationS: song length (default: the stem's); jump: needed for the 'jump' curve;
 *   offsetS: the stretcher's measured emission offset (measureStretchOffset), added to the truth's delay
 * @returns {Promise<{ live: Float32Array, bleed: Float32Array, noise: Float32Array, gt: import('./ground-truth.js').GroundTruth,
 *                     edges: JumpEdge[], schedule: WarpPiece[], liveDurationS: number, rtFrames: number, sr: number,
 *                     renderMs: number, jumpAt: {t: number, cutX: number, landX: number, aCut: number}|null,
 *                     jumpMode: string|null, offsetS: number }>}
 *   live = the mic channel, bleed = the backing tap (the warped other stems, undelayed), noise = the exact noise
 *   added to the mic (seeded; for mutedMic); `edges` are the JumpEdges the engine would have committed (empty
 *   without a jump; the caller decides whether the follower gets them)
 */
export async function renderWarped({
  stem, others, curve, jumpMode = null, rtFrames = TIER_B.rtFrames, sr = SAMPLE_RATE, durationS, beatOf,
  jump = null, equivalence = null, offsetS = 0, seed = 7,
}) {
  if (sr !== SAMPLE_RATE) throw new RangeError(`renderWarped: the stretcher runs at ${SAMPLE_RATE} Hz`);
  const g = toMono(stem);
  const n = g.length;
  const back = new Float32Array(n);
  for (const o of others) {
    const m = toMono(o);
    for (let i = 0; i < Math.min(n, m.length); i++) back[i] += m[i];
  }
  const dur = durationS ?? n / sr;
  if (curve === 'jump' && !jump) throw new TypeError('renderWarped: the jump curve needs `jump: {cutX, landX}`');
  const { pieces, liveDurationS, jumpAt } = warpSchedule({ curve, durationS: dur, beatOf, jump: curve === 'jump' ? jump : null });
  const rtS = rtFrames / sr;
  const length = Math.ceil((liveDurationS + rtS + TIER_B.tailS) * sr);
  const ctx = new OfflineAudioContext({ numberOfChannels: 2, length, sampleRate: sr });
  const bank = await StretchBank.create(ctx);
  // The slot names are labels: 'guitar' carries whichever part is rendered, 'other' the backing.
  await bank.ensureNodes(['guitar', 'other']);
  await bank.loadSong({ guitar: monoPcm(g), other: monoPcm(back) });
  // Schedule the warp on both nodes (one message per piece, in time order), then stop.
  const segs = pieces.map((p) => ({ output: p.t0, input: p.x0, rate: p.rate, active: true }));
  segs.push({ output: liveDurationS, input: dur, rate: 1, active: false });
  await bank.schedule(/** @type {any} */ (segs));
  const gNode = /** @type {AudioNode} */ (bank.node('guitar'));
  const oNode = /** @type {AudioNode} */ (bank.node('other'));
  const merger = new ChannelMergerNode(ctx, { numberOfInputs: 2 });
  merger.connect(ctx.destination);
  // The backing tap (channel 1).
  const backMono = monoGain(ctx);
  oNode.connect(backMono);
  backMono.connect(merger, 0, 1);
  // The mic (channel 0): drive → tilt → gain, plus the bleed, both one round trip late, plus noise.
  const gMono = monoGain(ctx);
  gNode.connect(gMono);
  const shaper = new WaveShaperNode(ctx, { curve: driveCurve(TIER_B.drive), oversample: '2x' });
  const low = new BiquadFilterNode(ctx, { type: 'lowshelf', frequency: TIER_B.tilt.lowHz, gain: TIER_B.tilt.lowDb });
  const high = new BiquadFilterNode(ctx, { type: 'highshelf', frequency: TIER_B.tilt.highHz, gain: TIER_B.tilt.highDb });
  const level = monoGain(ctx, 10 ** (TIER_B.gainDb / 20));
  const bleedLevel = monoGain(ctx, 10 ** (TIER_B.bleedDb / 20));
  const delay = new DelayNode(ctx, { maxDelayTime: Math.max(1, rtS + 0.01), delayTime: rtS, channelCount: 1, channelCountMode: 'explicit' });
  gMono.connect(shaper).connect(low).connect(high).connect(level).connect(delay);
  backMono.connect(bleedLevel).connect(delay);
  delay.connect(merger, 0, 0);
  const noiseBuf = new AudioBuffer({ length, numberOfChannels: 1, sampleRate: sr });
  // Kept and returned: with the render's bleed it rebuilds the instrument-muted mic exactly (mutedMic).
  const noiseAdded = gaussianNoise(length, 10 ** (TIER_B.noiseDbfs / 20), seed);
  noiseBuf.getChannelData(0).set(noiseAdded);
  const noise = new AudioBufferSourceNode(ctx, { buffer: noiseBuf });
  noise.connect(merger, 0, 0);
  noise.start(0);
  await bank.flush();
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const out = await ctx.startRendering();
  const renderMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
  const live = Float32Array.from(out.getChannelData(0));
  const bleed = Float32Array.from(out.getChannelData(1));
  /** @type {JumpEdge[]} */
  const edges = [];
  if (jumpAt) {
    edges.push(/** @type {JumpEdge} */ ({
      id: 'tier-b-jump', kind: 'again', cutX: jumpAt.cutX, landX: jumpAt.landX, xfadeS: 0.03, quality: 1, stemPolicy: {},
      status: 'committed', tIn: jumpAt.t - 0.015, tOut: jumpAt.t + 0.015, tBar: jumpAt.t, aCut: jumpAt.aCut, runId: 1,
      ...(jump?.cutBar !== undefined ? { cutBar: jump.cutBar, landBar: jump.landBar } : {}),
    }));
  }
  const gt = syntheticGt(pieces, { equivalence, delayS: rtS + offsetS });
  return { live, bleed, noise: noiseAdded, gt, edges, schedule: pieces, liveDurationS, rtFrames, sr, renderMs, jumpAt, jumpMode, offsetS };
}

/**
 * The stretcher's emission offset in a rate-1 pass (GF §10.2), measured as B1 measures `engineOffsetMs`: B1's
 * sweep in silence through a Signalsmith node scheduled at rate 1 (DEFAULT_CONFIG), its output cross-correlated
 * (GCC-PHAT, findDelay) with the dry sweep. A sweep rather than the stem: the guitar's 6-string strums (12–18 ms
 * stagger) put correlation sidelobes within a few milliseconds of the peak. Positive = the stretcher emits late.
 * @param {{ sr?: number }} [o]
 * @returns {Promise<{ offsetS: number, psr: number }>}
 */
export async function measureStretchOffset({ sr = SAMPLE_RATE } = {}) {
  const sweep = makeSweep(sr);
  const pad = Math.round(0.25 * sr);
  const buf = new Float32Array(pad + sweep.length + pad);
  buf.set(sweep, pad);
  const lead = 0.5;
  const length = Math.ceil((lead + buf.length / sr + 0.5) * sr);
  const ctx = new OfflineAudioContext({ numberOfChannels: 1, length, sampleRate: sr });
  const bank = await StretchBank.create(ctx);
  await bank.ensureNodes(['other']);
  await bank.loadSong({ other: monoPcm(buf) });
  // Song position `pad/sr` (the sweep's first sample) is scheduled to be emitted at context time lead + pad/sr.
  await bank.schedule(/** @type {any} */ ([
    { output: lead, input: 0, rate: 1, active: true },
    { output: lead + buf.length / sr, input: buf.length / sr, rate: 1, active: false },
  ]));
  const mono = monoGain(ctx);
  /** @type {AudioNode} */ (bank.node('other')).connect(mono);
  mono.connect(ctx.destination);
  await bank.flush();
  const out = (await ctx.startRendering()).getChannelData(0);
  // The window starts `pre` frames before the scheduled emission: an exact emission gives lag = pre.
  const pre = Math.round(0.02 * sr);
  const start = Math.round(lead * sr) + pad - pre;
  const rec = out.subarray(start, start + sweep.length + 4 * pre);
  const d = findDelay(rec, sweep, { maxLag: 4 * pre });
  return { offsetS: (d.lag - pre) / sr, psr: d.psr };
}

/**
 * Bleed gain and noise floor from the first `seconds` of a Tier B take [GF §3.1], as `fol/estimate-bleed` computes
 * them (band energies of the mic and of the backing tap, R2's estimateBleedGain/residualFloorDb).
 * @param {Float32Array} live @param {Float32Array} bleed @param {{ seconds?: number, rtFrames?: number, sr?: number }} [o]
 * @returns {{ bleedG: number[], noiseFloorDb: number }}
 */
export function estimateBleed(live, bleed, { seconds = TIER_B.calibS, rtFrames = TIER_B.rtFrames, sr = SAMPLE_RATE } = {}) {
  const fl = new FeatureExtractor({ sr, energyOnly: true });
  const fb = new FeatureExtractor({ sr, energyOnly: true });
  const framer = new Framer({ hop: fl.hop, nfft: fl.nfft, channels: 2 });
  const El = [];
  const Eb = [];
  const n = Math.min(live.length, bleed.length, Math.round(seconds * sr));
  framer.push([live.subarray(0, n), bleed.subarray(0, n)], 0, (/** @type {number} */ _i, /** @type {number} */ _ws, /** @type {Float32Array[]} */ fr) => {
    El.push(fl.process(fr[0]).E);
    Eb.push(fb.process(fr[1]).E);
  });
  const dRt = Math.round((rtFrames / sr) * FPS);
  const G = estimateBleedGain(El, Eb, dRt);
  return { bleedG: Array.from(G), noiseFloorDb: residualFloorDb(El, Eb, G, dRt) };
}

/**
 * The mic of a Tier B render with the part muted: `10^(bleedDb/20)·bleed[i − rtFrames] + noise[i]`, only the noise
 * before rtFrames (no bleed has come back yet). This is the render's mic channel without the part: the same
 * delayed bleed and the same seeded noise, in the render graph's float32 arithmetic (a float32 gain, then a float32
 * sum), so wherever the part is silent the two are equal sample for sample.
 * @param {Float32Array} bleed the render's backing tap (`renderWarped(…).bleed`)
 * @param {Float32Array} noise the noise the render added to the mic (`renderWarped(…).noise`)
 * @param {{ rtFrames?: number, bleedDb?: number, frames?: number }} [o] rtFrames and bleedDb as rendered (default
 *   TIER_B's); frames: how many samples to build (default all of `noise`; an estimate needs only its window)
 * @returns {Float32Array}
 */
export function mutedMic(bleed, noise, { rtFrames = TIER_B.rtFrames, bleedDb = TIER_B.bleedDb, frames = noise.length } = {}) {
  const n = Math.max(0, Math.min(Math.floor(frames), noise.length));
  const d = Math.max(0, Math.round(rtFrames));
  const g = Math.fround(10 ** (bleedDb / 20));
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const j = i - d;
    // Both terms are float32 values, so their float64 sum stored as float32 is the float32 sum.
    out[i] = j >= 0 && j < bleed.length ? Math.fround(g * bleed[j]) + noise[i] : noise[i];
  }
  return out;
}

/**
 * The bleed gain and noise floor a Tier B follower is configured with, over the first TIER_B.calibS of a render:
 * 'start' estimates them on the mic itself (right only where the part is tacet there), 'muted' on the
 * instrument-muted mic (mutedMic). Where the part is silent in that window the two are equal.
 * @param {{ live: Float32Array, bleed: Float32Array, noise?: Float32Array, rtFrames: number, sr?: number }} r a
 *   renderWarped result ('muted' needs its `noise`)
 * @param {{ bleedFrom?: 'start'|'muted' }} [o]
 * @returns {{ bleedG: number[], noiseFloorDb: number }}
 */
export function tierBBleed(r, { bleedFrom = 'start' } = {}) {
  const { rtFrames } = r;
  if (bleedFrom === 'start') return estimateBleed(r.live, r.bleed, { rtFrames });
  if (bleedFrom !== 'muted') throw new RangeError(`tierBBleed: bleedFrom must be 'start' or 'muted', got ${String(bleedFrom)}`);
  if (!(r.noise instanceof Float32Array)) throw new TypeError('tierBBleed: the muted estimate needs the noise the render added');
  const frames = Math.round(TIER_B.calibS * (r.sr ?? SAMPLE_RATE));
  return estimateBleed(mutedMic(r.bleed, r.noise, { rtFrames, frames }), r.bleed, { rtFrames });
}

/**
 * Stream a take through a Follower at full speed, applying control messages when the stream reaches their time
 * (the worker's path without the worker; the same modules).
 * @param {{ ref: import('../contracts/types.js').RefFeatures, grid: object, live: Float32Array, back: Float32Array,
 *           sr?: number, controls: {t: number, op: 'configure'|'start'|'timemap'|'tempo'|'edge'|'stop', args: any}[], chunk?: number }} o
 * @returns {{ updates: FollowerUpdate[], diag: object[], relocations: number, edgeLog: object[] }}
 */
export function streamFollower({ ref, grid, live, back, sr = SAMPLE_RATE, controls, chunk = 128 }) {
  const f = new Follower({ ref, grid, sr });
  const todo = [...controls].sort((a, b) => a.t - b.t);
  /** @type {FollowerUpdate[]} */
  const updates = [];
  const diag = [];
  for (let at = 0; at < live.length; at += chunk) {
    const t = at / sr;
    while (todo.length && todo[0].t <= t) {
      const c = /** @type {any} */ (todo.shift());
      /** @type {any} */ (f)[c.op](c.args);
    }
    const n = Math.min(chunk, live.length - at);
    for (const u of f.push(at, live.subarray(at, at + n), back.subarray(at, at + n))) updates.push(u);
    if (f.diag.length) {
      diag.push(...f.diag);
      f.diag.length = 0;
    }
  }
  return { updates, diag, relocations: f.relocations, edgeLog: f.edgeLog };
}

/**
 * GF §9.3 metrics of one Tier B variant.
 * @param {FollowerUpdate[]} updates
 * @param {Awaited<ReturnType<typeof renderWarped>>} r
 * @param {{ beatLen?: number|((x: number) => number), diag?: object[], relocations?: number }} [o]
 */
export function scoreVariant(updates, r, { beatLen = 0.5, diag = [], relocations = 0 } = {}) {
  const sr = r.sr;
  const rtS = r.rtFrames / sr;
  const end = (r.live.length - 1) / sr;
  const base = { beatLen, end, excludeLastS: TIER_B.excludeLastS };
  const eq = alignmentSeries(updates, r.gt, base);
  const plain = alignmentSeries(updates, r.gt, { ...base, equivalent: null });
  const alignment = summarize(eq.errs, eq.beats);
  const alignmentPlain = summarize(plain.errs, plain.beats);
  // The jump reaches the capture one round trip (plus the stretcher offset) after the backing's bar line; the
  // landing error is read at the first downbeat after the landing bar line (one bar later).
  const jumpT = r.jumpAt ? r.jumpAt.t + rtS + r.offsetS : null;
  const barAfter = r.jumpAt ? (4 * (typeof beatLen === 'number' ? beatLen : beatLen(r.jumpAt.landX))) / rateOfPiece(r.schedule, r.jumpAt.t) : 0;
  const recover = jumpT !== null ? timeToRecover(eq.errs, eq.times, [{ t: jumpT, tDownbeat: jumpT + barAfter }], eq.beats) : null;
  const relocs = /** @type {any[]} */ (diag).filter((d) => d.kind === 'relocate');
  const firstRelocS = jumpT !== null && relocs.length ? relocs[0].frame / FPS - jumpT : null;
  /** @type {Record<string, number>} */
  const diagKinds = {};
  for (const d of /** @type {any[]} */ (diag)) diagKinds[d.kind] = (diagKinds[d.kind] ?? 0) + 1;
  // Tempo: the follower's κ_meas against the warp's rate as heard at the capture.
  const pieces = r.schedule;
  const rateAt = (/** @type {number} */ t) => {
    const u = t - rtS - r.offsetS;
    for (let k = pieces.length - 1; k >= 0; k--) if (pieces[k].t0 <= u) return u < pieces[k].t1 ? pieces[k].rate : NaN;
    return NaN;
  };
  const tempo = tempoError({ t: updates.map((u) => u.tCap), k: updates.map((u) => u.kappaMeas) }, rateAt);
  const states = {};
  for (const u of updates) /** @type {any} */ (states)[u.state] = (/** @type {any} */ (states)[u.state] ?? 0) + 1;
  return {
    frames: eq.n,
    alignment,
    alignmentPlain,
    recover,
    relocations,
    relocationsTimes: relocs.map((d) => d.frame / FPS),
    firstRelocationAfterJumpS: firstRelocS,
    tempo,
    states,
    diagKinds,
    offBeatSpans: offBeatSpans(eq).map((q) => ({ ...q, xTruth: q.truthAt })),
    updates: updates.length,
  };
}

/** Rate of the warp piece in effect at live time t. @param {WarpPiece[]} pieces @param {number} t */
function rateOfPiece(pieces, t) {
  for (let k = pieces.length - 1; k >= 0; k--) if (pieces[k].t0 <= t + 1e-9) return pieces[k].rate;
  return 1;
}

/**
 * The whole Tier B self-test on one song: the stretcher offset, then every variant rendered, streamed and scored.
 * @param {{ ref: import('../contracts/types.js').RefFeatures, grid: object, stem: Float32Array|Float32Array[],
 *           others: (Float32Array|Float32Array[])[], durationS?: number, beatOf?: (x: number) => number,
 *           beatLen?: number|((x: number) => number), equivalence?: ((x: number) => number[])|null,
 *           jump: {cutX: number, landX: number, cutBar?: number, landBar?: number}, variants?: string[],
 *           rtFrames?: number, onProgress?: (msg: string) => void, bleedFrom?: 'start'|'muted' }} o
 *   bleedFrom: where the follower's bleed estimate comes from (tierBBleed): 'start' (default) the first
 *   TIER_B.calibS of the mic, for a part that is tacet there; 'muted' the instrument-muted mic, for any part
 * @param {{ measureStretchOffset?: typeof measureStretchOffset, renderWarped?: typeof renderWarped,
 *           streamFollower?: typeof streamFollower }} [steps] the Web Audio steps and the follower run (default this
 *   module's), replaceable so that a test in Node can check what tierB does with their results
 * @returns {Promise<{ offset: {offsetS: number, psr: number}, variants: Record<string, any> }>}
 */
export async function tierB({
  ref, grid, stem, others, durationS, beatOf, beatLen = 0.5, equivalence = null, jump,
  variants = Object.keys(TIER_B_VARIANTS), rtFrames = TIER_B.rtFrames, onProgress = () => {}, bleedFrom = 'start',
}, steps = {}) {
  const measure = steps.measureStretchOffset ?? measureStretchOffset;
  const render = steps.renderWarped ?? renderWarped;
  const follow = steps.streamFollower ?? streamFollower;
  if (bleedFrom !== 'start' && bleedFrom !== 'muted') throw new RangeError(`tierB: bleedFrom must be 'start' or 'muted', got ${String(bleedFrom)}`);
  onProgress('measuring the stretcher offset');
  const offset = await measure();
  /** Each curve's render (without its noise) and its bleed estimate. @type {Map<string, {r: any, bleedEst: {bleedG: number[], noiseFloorDb: number}}>} */
  const renders = new Map();
  /** @type {Record<string, any>} */
  const out = {};
  for (const name of variants) {
    const v = /** @type {any} */ (TIER_B_VARIANTS)[name];
    if (!v) throw new RangeError(`tierB: unknown variant ${name}`);
    let rendered = renders.get(v.curve);
    if (!rendered) {
      onProgress(`rendering ${v.curve}`);
      const full = await render({ stem, others, curve: v.curve, rtFrames, durationS, beatOf, jump, equivalence, offsetS: offset.offsetS });
      // The estimate depends on the render only. The noise is as long as the take, so it is not kept.
      const bleedEst = tierBBleed(full, { bleedFrom });
      const { noise: _noise, ...r } = full;
      rendered = { r, bleedEst };
      renders.set(v.curve, rendered);
    }
    const { r, bleedEst } = rendered;
    onProgress(`following ${name}`);
    /** @type {{t: number, op: any, args: any}[]} */
    const controls = [
      { t: 0, op: 'configure', args: { rtFrames, bleedG: bleedEst.bleedG, noiseFloorDb: bleedEst.noiseFloorDb, coarse: 'lost-only', tempoAdapt: false, adaptBleed: true } },
      { t: 0, op: 'start', args: { runId: 1, x0: 0, a0: 0, tStart: 0 } },
    ];
    if (v.timemap) controls.push({ t: 0, op: 'timemap', args: { runId: 1, segs: r.schedule.map((p) => ({ ...p, active: true })) } });
    if (v.jumpMode === 'cued') for (const e of r.edges) controls.push({ t: Math.max(0, /** @type {number} */ (e.tBar) - TIER_B.edgeAheadS), op: 'edge', args: { edge: e } });
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const s = follow({ ref, grid, live: r.live, back: r.bleed, controls });
    const followMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
    const score = scoreVariant(s.updates, r, { beatLen, diag: s.diag, relocations: s.relocations });
    const refThr = /** @type {any} */ (TIER_B_REFERENCE)[name] ?? {};
    out[name] = {
      ...score,
      curve: v.curve,
      told: { timemap: v.timemap, edges: v.jumpMode === 'cued' ? r.edges.length : 0 },
      liveDurationS: r.liveDurationS,
      renderMs: r.renderMs,
      followMs,
      bleed: { medianG: median(bleedEst.bleedG.filter((x) => x > 0)), noiseFloorDb: bleedEst.noiseFloorDb, from: bleedFrom },
      jumpAt: r.jumpAt,
      reference: refThr,
      meetsReference: {
        le100: refThr.le100 === undefined ? null : score.alignment.pct100 >= refThr.le100,
        leBeat: refThr.leBeat === undefined ? null : score.alignment.pctBeat >= refThr.leBeat,
      },
      edgeLog: s.edgeLog,
    };
  }
  return { offset, variants: out, refFrames: ref.nRef };
}

/** @param {number[]} a */
function median(a) {
  if (!a.length) return NaN;
  const s = [...a].sort((p, q) => p - q);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
