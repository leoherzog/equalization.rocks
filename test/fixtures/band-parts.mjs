// Band-part fixtures for the follower profiles (instruments round, js/follow/profile.js): a Karplus-Strong bass
// line and the ks-guitar drum part, each rendered as a reference "stem" at the reference tempo and as a live take
// of another timbre on ks-guitar's drift tempo curve, with exact truth (live time → reference seconds).
//
// - Bass: MIDI 28–43, every note gated (it stops before the next one), as a separated bass stem sounds. The
//   reference rendering also has short dropouts (20–100 ms) inside a third of the notes, as HTDemucs gates the
//   bass: their re-entry onsets are what the bass profile's onset compression is for.
// - Drums: ks-guitar's drums() (kick, snare, hats in 8ths) with a fill at the end of every 4-bar phrase (the
//   last three 8ths become Karplus-Strong toms), so the part is not one bar repeated; the live kit is darker and
//   driven.
//
// Built only from test/fixtures/ks-guitar.mjs exports (that file is unchanged). Pure ES module, deterministic.

import { SR, BPM, BAR_S, makeRng, ks, midiHz, makeTempoMap, butter, lfilter, drums } from './ks-guitar.mjs';

/** One beat (a click) in reference seconds. */
export const CLICK_S = 60 / BPM;

/**
 * ks-guitar's `drift` scenario tempo (makeFixture 'drift'): steady for 8 bars, +12 % over the next 8, down to
 * −10 % over the next 8, then back to the reference tempo.
 * @param {number} b live beat
 */
export function driftTempo(b) {
  if (b < 32) return 1.0;
  if (b < 64) return 1.0 + (0.12 * (b - 32)) / 32;
  if (b < 96) return 1.12 - (0.22 * (b - 64)) / 32;
  if (b < 128) return 0.9;
  return 0.9 + 0.1 * Math.min(1, (b - 128) / 16);
}

/** Bass reference timbre (dark, long decay) and the live one (brighter, shorter, driven and tilted). */
export const BASS_REF_TIMBRE = Object.freeze({ bright: 0.2, decay: 0.998, gain: 0.5 });
export const BASS_LIVE_TIMBRE = Object.freeze({ bright: 0.45, decay: 0.995, gain: 0.35, drive: 2.5, tilt: 1500 });

/** Roots of the 8-bar progressions (MIDI) and their one-bar patterns: [beat offset, interval, length in beats]. */
const BASS_ROOTS = [[28, 28, 33, 35, 31, 36, 33, 35], [33, 31, 28, 35, 36, 33, 31, 28], [28, 28, 33, 35, 31, 36, 33, 35]];
/** @type {[number, number, number][][]} */
const BASS_PATTERNS = [
  [[0, 0, 0.75], [1, 0, 0.5], [1.5, 7, 0.5], [2, 12, 0.75], [3, 7, 0.5], [3.5, 0, 0.5]],
  [[0, 0, 0.5], [0.5, 0, 0.5], [1, 12, 0.5], [1.5, 0, 0.5], [2, 7, 1], [3, 5, 0.5], [3.5, 7, 0.5]],
  [[0, 0, 0.75], [1, 0, 0.5], [1.5, 7, 0.5], [2, 12, 0.75], [3, 7, 0.5], [3.5, 0, 0.5]],
];
/** Section labels of the band-part grid (8 bars each; the third repeats the first). */
const PART_SECTIONS = Object.freeze([['verse', 'A', 'Verse 1'], ['chorus', 'B', 'Chorus'], ['verse', 'A', 'Verse 2']]);

/**
 * @typedef {{beat: number, midi: number, len: number, vel: number}} BassNote
 */

/**
 * The bass score: 24 bars (three 8-bar sections), every note within MIDI 28–43.
 * @returns {{notes: BassNote[], totalBeats: number}}
 */
export function bassScore() {
  /** @type {BassNote[]} */
  const notes = [];
  for (let sec = 0; sec < BASS_ROOTS.length; sec++) {
    for (let i = 0; i < 8; i++) {
      const bar = 8 * sec + i;
      const root = BASS_ROOTS[sec][i];
      for (const [off, iv, len] of BASS_PATTERNS[sec]) {
        let midi = root + iv;
        if (midi > 43) midi -= 12;
        notes.push({ beat: 4 * bar + off, midi, len, vel: off % 1 === 0 ? 1.0 : 0.75 });
      }
    }
  }
  return { notes, totalBeats: 4 * 8 * BASS_ROOTS.length };
}

/**
 * Render note-gated KS bass notes: each note lasts 90 % of its written length (5 ms fade out); `dropouts`
 * silences 20–100 ms inside a third of the notes (2 ms ramps), as a separation gates the bass.
 * @param {ReturnType<typeof makeRng>} rng
 * @param {BassNote[]} notes
 * @param {(b: number) => number} beatToTime
 * @param {{bright: number, decay: number, gain: number, drive?: number, tilt?: number}} timbre
 * @param {number} totalTime
 * @param {{jitterMs?: number, dropouts?: boolean}} [opts]
 * @returns {{audio: Float64Array, dropouts: [number, number][]}} dropouts as [start s, end s)
 */
export function renderBass(rng, notes, beatToTime, timbre, totalTime, { jitterMs = 0, dropouts = false } = {}) {
  const out = new Float64Array(Math.trunc((totalTime + 3) * SR));
  /** @type {[number, number][]} */
  const holes = [];
  const fade = Math.round(0.005 * SR);
  const ramp = Math.round(0.002 * SR);
  for (const { beat, midi, len, vel } of notes) {
    const t0 = beatToTime(beat) + (jitterMs ? rng.normal() * (jitterMs / 1000) : 0);
    const dur = 0.9 * (beatToTime(beat + len) - beatToTime(beat));
    const s = ks(rng, midiHz(midi), dur, timbre.bright, timbre.decay);
    const n = s.length;
    for (let k = 0; k < fade && k < n; k++) s[n - 1 - k] *= k / fade;
    if (dropouts && rng.uniform() < 1 / 3) {
      const hl = Math.round((0.02 + 0.08 * rng.uniform()) * SR);
      const a = Math.round((0.3 + 0.3 * rng.uniform()) * n);
      if (a + hl < n - fade) {
        for (let k = 0; k < hl; k++) {
          const g = Math.min(1, Math.max(0, (ramp - k) / ramp, (k - (hl - ramp)) / ramp));
          s[a + k] *= g;
        }
        holes.push([t0 + a / SR, t0 + (a + hl) / SR]);
      }
    }
    const st = Math.trunc(t0 * SR);
    if (st < 0) continue;
    const e = Math.min(out.length, st + n);
    for (let k = st; k < e; k++) out[k] += vel * s[k - st];
  }
  shape(out, timbre);
  return { audio: out, dropouts: holes };
}

/**
 * Drive, tilt and peak normalisation (as ks-guitar's render): tanh drive, 0.6·x + 0.4·low-pass(x), gain/peak.
 * @param {Float64Array} out modified in place
 * @param {{gain: number, drive?: number, tilt?: number}} timbre
 */
function shape(out, timbre) {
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
}

/**
 * The band-part grid in the `fol/load` shape: 4/4 at the reference tempo, three 8-bar sections, the last bar
 * running to `duration`.
 * @param {number} nBars
 * @param {number} duration seconds
 * @returns {{beats: number[], beatInBar: number[], meter: 4, bars: object[], sections: object[], duration: number}}
 */
export function partGrid(nBars, duration) {
  const beatS = 60 / BPM;
  const beats = [];
  const beatInBar = [];
  for (let j = 0; j < nBars * 4; j++) {
    beats.push(j * beatS);
    beatInBar.push((j % 4) + 1);
  }
  const bars = [];
  for (let i = 0; i < nBars; i++) bars.push({ i, start: i * BAR_S, end: i === nBars - 1 ? duration : (i + 1) * BAR_S, firstBeat: 4 * i, beatCount: 4 });
  const sections = [];
  for (let i = 0; i * 8 < nBars; i++) {
    const [label, group, name] = PART_SECTIONS[i % PART_SECTIONS.length];
    const endBar = Math.min(nBars, 8 * (i + 1));
    sections.push({ i, startBar: 8 * i, endBar, start: 8 * i * BAR_S, end: endBar === nBars ? duration : endBar * BAR_S, label, group, name });
  }
  return { beats, beatInBar, meter: 4, bars, sections, duration };
}

/**
 * @typedef {object} BandPart
 * @property {string} name  'bass' or 'drums'
 * @property {number} sr
 * @property {Float32Array} ref  the reference stem (reference tempo)
 * @property {Float32Array} live  the live take (another timbre, drift tempo, −50 dBFS noise)
 * @property {Float32Array} back  backing tap: silence (headphones; the gate gets no bleed term)
 * @property {number} totalBeats
 * @property {ReturnType<typeof partGrid>} grid  the reference's grid
 * @property {number} clickS  one beat in reference seconds
 * @property {(tLive: number) => number} gtRefSec  exact truth: live time → reference seconds (NaN after the part)
 * @property {[number, number][]} dropouts  reference dropouts [start s, end s) (bass only)
 */

/**
 * Reference and live tempo maps of a band part and the truth between them.
 * @param {number} totalBeats
 */
function maps(totalBeats) {
  const refMap = makeTempoMap(() => 1.0, totalBeats);
  const liveMap = makeTempoMap(driftTempo, totalBeats);
  const tRef = refMap.beatToTime(totalBeats);
  const tLive = liveMap.beatToTime(totalBeats);
  const gtRefSec = (/** @type {number} */ t) => {
    if (!(t >= 0) || t > tLive) return NaN;
    return refMap.beatToTime(liveMap.timeToBeat(t));
  };
  return { refMap, liveMap, tRef, tLive, gtRefSec };
}

/**
 * Add −50 dBFS Gaussian noise (as ks-guitar's live input) and convert to float32.
 * @param {Float64Array} x
 * @param {ReturnType<typeof makeRng>} rng
 */
function withNoise(x, rng) {
  const amp = 10 ** (-50 / 20);
  const out = new Float32Array(x.length);
  for (let k = 0; k < x.length; k++) out[k] = x[k] + rng.normal() * amp;
  return out;
}

/**
 * The bass part: the reference (gated notes with dropouts) at the reference tempo and a live take of another
 * timbre on the drift tempo (8 ms onset jitter, no dropouts).
 * @param {{seed?: number}} [opts]
 * @returns {BandPart}
 */
export function bassPart({ seed = 41 } = {}) {
  const rng = makeRng(seed);
  const { notes, totalBeats } = bassScore();
  const m = maps(totalBeats);
  const ref = renderBass(rng, notes, m.refMap.beatToTime, BASS_REF_TIMBRE, m.tRef, { dropouts: true });
  const live = renderBass(rng, notes, m.liveMap.beatToTime, BASS_LIVE_TIMBRE, m.tLive, { jitterMs: 8 });
  const liveF = withNoise(live.audio, rng);
  return {
    name: 'bass', sr: SR, ref: Float32Array.from(ref.audio), live: liveF, back: new Float32Array(liveF.length),
    totalBeats, grid: partGrid(totalBeats / 4, ref.audio.length / SR), clickS: CLICK_S, gtRefSec: m.gtRefSec, dropouts: ref.dropouts,
  };
}

/** Phrase fills: the 8ths of the last bar of every 4-bar phrase that become toms, and the toms' MIDI notes. */
const FILL_BEATS = Object.freeze([2.5, 3, 3.5]);
const FILL_TOMS = Object.freeze([50, 47, 43]);

/**
 * ks-guitar's drums() with a tom fill closing every 4-bar phrase: the kit's hits on FILL_BEATS of bar 4k + 3 are
 * cut (their 60 ms) and Karplus-Strong toms (0.25 s, dark, fast decay) are played there instead.
 * @param {ReturnType<typeof makeRng>} rng
 * @param {(b: number) => number} beatToTime
 * @param {number} totalBeats
 * @param {number} totalTime
 * @param {number} level
 * @returns {Float64Array}
 */
export function drumsWithFills(rng, beatToTime, totalBeats, totalTime, level) {
  const out = drums(rng, beatToTime, totalBeats, totalTime, level);
  const hit = Math.trunc(0.06 * SR);
  for (let bar = 3; 4 * bar < totalBeats; bar += 4) {
    for (let k = 0; k < FILL_BEATS.length; k++) {
      const st = Math.trunc(beatToTime(4 * bar + FILL_BEATS[k]) * SR);
      out.fill(0, st, Math.min(out.length, st + hit));
      const tom = ks(rng, midiHz(FILL_TOMS[k]), 0.25, 0.3, 0.99);
      const e = Math.min(out.length, st + tom.length);
      for (let j = st; j < e; j++) out[j] += 2 * level * tom[j - st];
    }
  }
  return out;
}

/**
 * The drum part: drumsWithFills() at the reference tempo, and a live kit on the drift tempo, darker
 * (0.6·x + 0.4·low-pass 2 kHz) and driven (tanh 3).
 * @param {{seed?: number}} [opts]
 * @returns {BandPart}
 */
export function drumPart({ seed = 43 } = {}) {
  const rng = makeRng(seed);
  const totalBeats = 4 * 8 * PART_SECTIONS.length;
  const m = maps(totalBeats);
  const ref = drumsWithFills(rng, m.refMap.beatToTime, totalBeats, m.tRef, 0.5);
  const live = drumsWithFills(rng, m.liveMap.beatToTime, totalBeats, m.tLive, 0.5);
  shape(live, { gain: 0.4, drive: 3, tilt: 2000 });
  const liveF = withNoise(live, rng);
  return {
    name: 'drums', sr: SR, ref: Float32Array.from(ref), live: liveF, back: new Float32Array(liveF.length),
    totalBeats, grid: partGrid(totalBeats / 4, ref.length / SR), clickS: CLICK_S, gtRefSec: m.gtRefSec, dropouts: [],
  };
}
