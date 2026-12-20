// Chord and key names for the Play view (ARCHITECTURE.md §2.10 "As built: chord lane and key").
//
// Added after integration round 4 for the timeline's chord lane, the position readout and the Play header:
// - Key names: the tonic is spelt with the fewer accidentals in its key signature (D♭ E♭ A♭ B♭ major, C♯ G♯ B♭
//   minor …); the six-accidental tie goes to sharps (F♯ major, D♯ minor). `keyName(key)` → "B♭ major".
// - Chord roots are spelt by their degree in the detected key (B♭ in G or D major, D♯ in B major, A in B major),
//   falling back to the key signature's accidental where the degree spelling would need E♯, B♯, C♭, F♭ or a double
//   accidental; without a key: C♯ E♭ F♯ A♭ B♭.
// - Chord symbols from ChordMini labels (js/analysis/chords.js), longest first: the lead-sheet symbol, then
//   deliberate short forms that name the same chord ("Cmaj7" → "CΔ7", "Cm7♭5" → "Cø7", "Csus4" → "Csus"), never the
//   bare triad, which would name another chord. A spoken form for screen readers ("C sharp minor seven").
// - The chord lane: `analysis.chords.segments` without blips shorter than `CHORD_MIN_S` (ChordMini's frame-level
//   transitions), equal neighbours merged; 'N' (no chord) and 'X' (a chord outside the vocabulary) are blank.
// Pure module: no window, document or navigator at import time.

import { CHORD_QUALITIES, CHORD_ROOTS } from '../analysis/chords.js';

/** @typedef {import('../contracts/types.js').Key} Key */
/** @typedef {import('../contracts/types.js').KeyName} KeyName */

export const SHARP = '♯';
export const FLAT = '♭';

const LETTERS = 'CDEFGAB';
const NATURAL_PC = [0, 2, 4, 5, 7, 9, 11];
const SHARPS = Object.freeze(['C', `C${SHARP}`, 'D', `D${SHARP}`, 'E', 'F', `F${SHARP}`, 'G', `G${SHARP}`, 'A', `A${SHARP}`, 'B']);
const FLATS = Object.freeze(['C', `D${FLAT}`, 'D', `E${FLAT}`, 'E', 'F', `G${FLAT}`, 'G', `A${FLAT}`, 'A', `B${FLAT}`, 'B']);
/** Spelling without a key (and for C major / A minor where the degree spelling fails): the usual chromatic roots. */
const PLAIN = Object.freeze(['C', `C${SHARP}`, 'D', `E${FLAT}`, 'E', 'F', `F${SHARP}`, 'G', `A${FLAT}`, 'A', `B${FLAT}`, 'B']);
/** Letter steps above the tonic per semitone: 1 ♭2 2 ♭3 3 4 ♯4 5 ♭6 6 ♭7 7. */
const DEGREE_STEPS = [0, 1, 1, 2, 2, 3, 3, 4, 5, 5, 6, 6];

/** @param {unknown} key @returns {key is KeyName} */
function isKey(key) {
  const k = /** @type {any} */ (key);
  return Boolean(k) && Number.isInteger(k.tonic) && k.tonic >= 0 && k.tonic < 12 && (k.mode === 'major' || k.mode === 'minor');
}

/**
 * Accidentals in the key signature: +n sharps, −n flats (F♯ major and D♯ minor count as +6).
 * @param {KeyName} key
 */
export function keySignature(key) {
  const major = key.mode === 'minor' ? (key.tonic + 3) % 12 : key.tonic;
  const fifths = (major * 7) % 12;
  return fifths <= 6 ? fifths : fifths - 12;
}

/**
 * The tonic as written, or '' without a valid key.
 * @param {KeyName|null|undefined} key
 */
export function keyTonic(key) {
  if (!isKey(key)) return '';
  return (keySignature(key) < 0 ? FLATS : SHARPS)[key.tonic];
}

/** Major-key tonics by pitch class, C = 0. */
export const MAJOR_TONICS = Object.freeze(Array.from({ length: 12 }, (_, t) => keyTonic({ tonic: t, mode: 'major' })));
/** Minor-key tonics by pitch class, C = 0. */
export const MINOR_TONICS = Object.freeze(Array.from({ length: 12 }, (_, t) => keyTonic({ tonic: t, mode: 'minor' })));

/**
 * "B major", "F♯ minor", '' without a valid key.
 * @param {KeyName|null|undefined} key
 */
export function keyName(key) {
  const t = keyTonic(key);
  return t && key ? `${t} ${key.mode}` : '';
}

/**
 * Note names spoken: "F♯ minor" → "F sharp minor", "B♭" → "B flat".
 * @param {string} text
 */
export function spokenNotes(text) {
  return String(text).replaceAll(SHARP, ' sharp').replaceAll(FLAT, ' flat');
}

/**
 * A pitch class spelt as a chord root in `key` (see the header).
 * @param {number} pc 0–11, C = 0
 * @param {KeyName|null|undefined} [key]
 */
export function spellPitch(pc, key) {
  const p = ((Math.trunc(pc) % 12) + 12) % 12;
  if (!isKey(key)) return PLAIN[p];
  const sig = keySignature(key);
  const tonic = (sig < 0 ? FLATS : SHARPS)[key.tonic];
  const li = (LETTERS.indexOf(tonic[0]) + DEGREE_STEPS[(p - key.tonic + 12) % 12]) % 7;
  const letter = LETTERS[li];
  const acc = ((p - NATURAL_PC[li] + 18) % 12) - 6;
  if (acc === 0) return letter;
  if (acc === 1 && letter !== 'E' && letter !== 'B') return letter + SHARP;
  if (acc === -1 && letter !== 'C' && letter !== 'F') return letter + FLAT;
  return (sig > 0 ? SHARPS : sig < 0 ? FLATS : PLAIN)[p];
}

/** ChordMini quality → lead-sheet suffixes, longest first; every form names the same chord. */
export const QUALITY_SYMBOLS = Object.freeze({
  maj: Object.freeze(['']),
  min: Object.freeze(['m']),
  dim: Object.freeze(['dim', '°']),
  aug: Object.freeze(['aug', '+']),
  min6: Object.freeze(['m6']),
  maj6: Object.freeze(['6']),
  min7: Object.freeze(['m7']),
  minmaj7: Object.freeze(['m(maj7)', 'mΔ7']),
  maj7: Object.freeze(['maj7', 'Δ7']),
  7: Object.freeze(['7']),
  dim7: Object.freeze(['dim7', '°7']),
  hdim7: Object.freeze([`m7${FLAT}5`, 'ø7']),
  sus2: Object.freeze(['sus2']),
  sus4: Object.freeze(['sus4', 'sus']),
});

/** ChordMini quality → words for screen readers. */
const QUALITY_WORDS = Object.freeze({
  maj: 'major', min: 'minor', dim: 'diminished', aug: 'augmented', min6: 'minor six', maj6: 'six', min7: 'minor seven',
  minmaj7: 'minor major seven', maj7: 'major seven', 7: 'seven', dim7: 'diminished seven', hdim7: 'half-diminished seven',
  sus2: 'sus two', sus4: 'sus four',
});

/**
 * Root and quality of a ChordMini label ('C', 'C#:min7', …), or null for 'N', 'X' and anything else.
 * @param {unknown} label
 * @returns {{ root: number, quality: string } | null}
 */
export function parseChordLabel(label) {
  if (typeof label !== 'string') return null;
  const [r, q = 'maj', extra] = label.split(':');
  const root = CHORD_ROOTS.indexOf(r);
  if (root < 0 || extra !== undefined || !CHORD_QUALITIES.includes(q)) return null;
  return { root, quality: q };
}

/** @typedef {{ symbol: string, captions: string[], spoken: string }} ChordName */

/**
 * Display names of a ChordMini label in `key`: `symbol` (the full lead-sheet symbol), `captions` (the symbol and its
 * short forms, longest first) and `spoken` ("C sharp minor seven"); null for 'N', 'X' and unknown labels.
 * @param {unknown} label
 * @param {KeyName|null|undefined} [key]
 * @returns {ChordName|null}
 */
export function chordName(label, key) {
  const c = parseChordLabel(label);
  if (!c) return null;
  const root = spellPitch(c.root, key);
  const sym = /** @type {Record<string, readonly string[]>} */ (QUALITY_SYMBOLS)[c.quality];
  const captions = [...new Set(sym.map((s) => root + s))];
  const words = /** @type {Record<string, string>} */ (QUALITY_WORDS)[c.quality];
  return { symbol: captions[0], captions, spoken: `${spokenNotes(root)} ${words}` };
}

/** Chord segments shorter than this (seconds) are folded into their neighbour on the lane. */
export const CHORD_MIN_S = 0.25;

/** @typedef {{ start: number, end: number, label: string, name: ChordName|null }} LaneChord  label 'N' when blank */

/**
 * The chord lane: `chords.segments` cleaned for display (see the header), in time order. Empty without chords.
 * A blip is folded into the segment before it (the first ones into the segment after them).
 * @param {{ segments?: { start: number, end: number, label: string }[] } | null | undefined} chords `analysis.chords`
 * @param {KeyName|null|undefined} [key] `analysis.key`, for the spelling
 * @param {{ minS?: number }} [opts]
 * @returns {LaneChord[]}
 */
export function chordLane(chords, key, { minS = CHORD_MIN_S } = {}) {
  const segs = Array.isArray(chords?.segments) ? chords.segments : [];
  /** @type {LaneChord[]} */
  const all = [];
  for (const s of segs) {
    const start = Number(s?.start);
    const end = Number(s?.end);
    if (!(Number.isFinite(start) && Number.isFinite(end) && end > start)) continue;
    const name = chordName(s.label, key);
    all.push({ start, end, label: name ? s.label : 'N', name });
  }
  all.sort((a, b) => a.start - b.start);
  /** @param {LaneChord[]} list @param {LaneChord} c */
  const add = (list, c) => {
    const prev = list[list.length - 1];
    if (prev && prev.label === c.label) prev.end = Math.max(prev.end, c.end);
    else list.push({ ...c });
  };
  /** @type {LaneChord[]} */
  const lane = [];
  /** @type {number|null} */ let lead = null;
  for (const c of all) {
    const prev = lane[lane.length - 1];
    if (c.end - c.start < minS) {
      if (prev) prev.end = Math.max(prev.end, c.end);
      else lead ??= c.start;
      continue;
    }
    add(lane, lead === null ? c : { ...c, start: lead });
    lead = null;
  }
  if (!lane.length && all.length) for (const c of all) add(lane, c); // nothing but blips: show them as they are
  return lane;
}

/**
 * The named chord sounding at song time `x` on the lane, or null (blank, or outside every segment).
 * @param {LaneChord[]} lane
 * @param {number} x
 * @returns {LaneChord|null}
 */
export function chordAt(lane, x) {
  let lo = 0;
  let hi = lane.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const c = lane[mid];
    if (x < c.start) hi = mid - 1;
    else if (x >= c.end) lo = mid + 1;
    else return c.name ? c : null;
  }
  return null;
}
