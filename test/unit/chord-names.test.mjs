// Chord lane and key names for the Play view (ARCHITECTURE.md §2.10 "Chord lane and key"):
// js/ui/chord-names.js (key and chord spelling, chord symbols, the cleaned lane) and the lane's label fitting in
// js/ui/chord-strip.js (`fitChordCaptions`, the section names' rule shared as `fitCaptionLevels`).
// Run: node --test test/unit/chord-names.test.mjs

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CHORD_MIN_S, FLAT, QUALITY_SYMBOLS, SHARP, chordAt, chordLane, chordName, keyName,
  keySignature, keyTonic, parseChordLabel, spellPitch, spokenNotes,
} from '../../js/ui/chord-names.js';
import { fitChordCaptions } from '../../js/ui/chord-strip.js';
import { fitCaptionLevels, fitSectionCaptions } from '../../js/ui/timeline-canvas.js';
import { CHORD_LABELS, CHORD_QUALITIES } from '../../js/analysis/chords.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const LETTER_PC = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
/** Pitch class of a spelt note ("B♭" → 10). @param {string} n */
const pcOf = (n) => (LETTER_PC[n[0]] + (n.slice(1) === SHARP ? 1 : n.slice(1) === FLAT ? -1 : 0) + 12) % 12;
const major = (tonic) => ({ tonic, mode: /** @type {const} */ ('major') });
const minor = (tonic) => ({ tonic, mode: /** @type {const} */ ('minor') });
const ALL_KEYS = [...Array.from({ length: 12 }, (_, t) => major(t)), ...Array.from({ length: 12 }, (_, t) => minor(t))];

describe('key names', () => {
  test('tonics: fewer accidentals in the signature, the six-accidental tie to sharps', () => {
    const s = SHARP;
    const f = FLAT;
    const tonics = (of) => Array.from({ length: 12 }, (_, t) => keyTonic(of(t)));
    assert.deepEqual(tonics(major), ['C', `D${f}`, 'D', `E${f}`, 'E', 'F', `F${s}`, 'G', `A${f}`, 'A', `B${f}`, 'B']);
    assert.deepEqual(tonics(minor), ['C', `C${s}`, 'D', `D${s}`, 'E', 'F', `F${s}`, 'G', `G${s}`, 'A', `B${f}`, 'B']);
  });

  test('keyName: "B major", "B♭ major", "F♯ minor"; not gated on conf; empty without a valid key', () => {
    assert.equal(keyName({ tonic: 2, mode: 'major', conf: 0.001, alt: { tonic: 11, mode: 'minor' } }), 'D major');
    assert.equal(keyName(major(11)), 'B major');
    assert.equal(keyName(major(10)), `B${FLAT} major`);
    assert.equal(keyName(minor(6)), `F${SHARP} minor`);
    assert.equal(keyName({ tonic: 0, mode: 'major', conf: 0 }), 'C major');
    for (const bad of [null, undefined, {}, { tonic: 12, mode: 'major' }, { tonic: -1, mode: 'minor' }, { tonic: 1.5, mode: 'major' }, { tonic: 3, mode: 'dorian' }]) {
      assert.equal(keyName(/** @type {any} */ (bad)), '', JSON.stringify(bad));
      assert.equal(keyTonic(/** @type {any} */ (bad)), '');
    }
  });

  test('spoken forms', () => {
    assert.equal(spokenNotes(`B${FLAT} major`), 'B flat major');
    assert.equal(spokenNotes(`F${SHARP} minor`), 'F sharp minor');
    assert.equal(spokenNotes('C major'), 'C major');
  });

  test('key signatures', () => {
    const sig = (k) => keySignature(k);
    assert.deepEqual([0, 7, 2, 9, 4, 11, 6, 1, 8, 3, 10, 5].map((t) => sig(major(t))), [0, 1, 2, 3, 4, 5, 6, -5, -4, -3, -2, -1]);
    assert.deepEqual([9, 4, 11, 6, 1, 8, 3, 2, 7, 0, 5, 10].map((t) => sig(minor(t))), [0, 1, 2, 3, 4, 5, 6, -1, -2, -3, -4, -5]);
  });
});

describe('chord roots spelt in the key', () => {
  const n = (pc, key) => spellPitch(pc, key);
  const s = SHARP;
  const f = FLAT;

  test('without a key: C♯ E♭ F♯ A♭ B♭', () => {
    assert.deepEqual(Array.from({ length: 12 }, (_, p) => n(p, null)), ['C', `C${s}`, 'D', `E${f}`, 'E', 'F', `F${s}`, 'G', `A${f}`, 'A', `B${f}`, 'B']);
  });

  test('by degree: borrowed chords keep their flats in sharp keys, and the reverse', () => {
    assert.equal(n(10, major(7)), `B${f}`); // ♭III in G major
    assert.equal(n(3, major(7)), `E${f}`); // ♭VI in G major
    assert.equal(n(10, major(2)), `B${f}`); // ♭VI in D major
    assert.equal(n(6, major(0)), `F${s}`); // ♯iv° in C major
    assert.equal(n(1, major(0)), `D${f}`); // ♭II in C major
    assert.equal(n(6, major(5)), `G${f}`); // ♭II in F major
    assert.equal(n(11, major(5)), 'B'); // ♯iv in F major
    assert.equal(n(8, minor(9)), `G${s}`); // vii° in A minor
    assert.equal(n(1, minor(2)), `C${s}`); // vii° in D minor
    assert.equal(n(3, minor(4)), `D${s}`); // vii° in E minor
  });

  test('B major: B E F♯ G♯m D♯m C♯m A♯°, and A D G C as naturals', () => {
    assert.deepEqual([11, 4, 6, 8, 3, 1, 10].map((p) => n(p, major(11))), ['B', 'E', `F${s}`, `G${s}`, `D${s}`, `C${s}`, `A${s}`]);
    assert.deepEqual([9, 2, 7, 0].map((p) => n(p, major(11))), ['A', 'D', 'G', 'C']);
  });

  test('no E♯, B♯, C♭, F♭ or double accidentals: the key signature decides instead', () => {
    assert.equal(n(5, major(11)), 'F'); // ♯4 of B would be E♯
    assert.equal(n(5, major(6)), 'F'); // 7 of F♯ major would be E♯
    assert.equal(n(11, major(3)), 'B'); // ♭6 of E♭ would be C♭
    assert.equal(n(2, major(1)), 'D'); // ♭2 of D♭ would be E♭♭
    assert.equal(n(4, major(1)), 'E'); // ♭3 of D♭ would be F♭
    assert.equal(n(2, minor(3)), 'D'); // 7 of D♯ minor would be C𝄪
    assert.equal(n(7, minor(8)), 'G'); // 7 of G♯ minor would be F𝄪
  });

  test('every key and pitch class: the right pitch, one accidental at most, never E♯ B♯ C♭ F♭', () => {
    for (const key of ALL_KEYS) {
      for (let p = 0; p < 12; p++) {
        const name = n(p, key);
        assert.match(name, new RegExp(`^[A-G][${SHARP}${FLAT}]?$`), `${keyName(key)} pc ${p}: ${name}`);
        assert.equal(pcOf(name), p, `${keyName(key)} pc ${p}: ${name}`);
        assert.ok(![`E${s}`, `B${s}`, `C${f}`, `F${f}`].includes(name), `${keyName(key)} pc ${p}: ${name}`);
      }
      // The tonic is spelt as in the key's name.
      assert.equal(n(key.tonic, key), keyTonic(key));
    }
  });

  test('the seven scale degrees of every key with at most five accidentals use seven different letters', () => {
    const MAJOR_SCALE = [0, 2, 4, 5, 7, 9, 11];
    const MINOR_SCALE = [0, 2, 3, 5, 7, 8, 10];
    for (const key of ALL_KEYS) {
      if (Math.abs(keySignature(key)) > 5) continue;
      const scale = key.mode === 'major' ? MAJOR_SCALE : MINOR_SCALE;
      const letters = scale.map((d) => n((key.tonic + d) % 12, key)[0]);
      assert.equal(new Set(letters).size, 7, `${keyName(key)}: ${letters.join(' ')}`);
    }
  });
});

describe('chord symbols', () => {
  test('ChordMini labels to lead-sheet symbols, short forms and words', () => {
    assert.deepEqual(chordName('C'), { symbol: 'C', captions: ['C'], spoken: 'C major' });
    assert.deepEqual(chordName('A:min'), { symbol: 'Am', captions: ['Am'], spoken: 'A minor' });
    assert.deepEqual(chordName('C#:min7', major(4)), { symbol: `C${SHARP}m7`, captions: [`C${SHARP}m7`], spoken: 'C sharp minor seven' });
    assert.deepEqual(chordName('A#:maj7', major(5)), { symbol: `B${FLAT}maj7`, captions: [`B${FLAT}maj7`, `B${FLAT}Δ7`], spoken: 'B flat major seven' });
    assert.deepEqual(chordName('B:hdim7'), { symbol: `Bm7${FLAT}5`, captions: [`Bm7${FLAT}5`, 'Bø7'], spoken: 'B half-diminished seven' });
    assert.deepEqual(chordName('G:sus4').captions, ['Gsus4', 'Gsus']);
    assert.deepEqual(chordName('D:dim').captions, ['Ddim', 'D°']);
    assert.deepEqual(chordName('D:dim7').captions, ['Ddim7', 'D°7']);
    assert.deepEqual(chordName('E:aug').captions, ['Eaug', 'E+']);
    assert.deepEqual(chordName('E:minmaj7').captions, ['Em(maj7)', 'EmΔ7']);
    assert.equal(chordName('E:7').spoken, 'E seven');
    assert.equal(chordName('F:maj6').symbol, 'F6');
    assert.equal(chordName('D#:min', major(11)).symbol, `D${SHARP}m`);
    assert.equal(chordName('D#', major(3)).symbol, `E${FLAT}`);
  });

  test("'N', 'X' and anything outside the vocabulary have no name", () => {
    for (const bad of ['N', 'X', 'H', '', 'C:foo', 'C:min:7', 'c', null, undefined, 3]) {
      assert.equal(chordName(bad), null, String(bad));
      assert.equal(parseChordLabel(bad), null, String(bad));
    }
  });

  test('every named class: unique captions, longest first is the symbol, never another chord’s bare triad', () => {
    assert.deepEqual(Object.keys(QUALITY_SYMBOLS).sort(), [...CHORD_QUALITIES].sort());
    for (const label of CHORD_LABELS) {
      const c = chordName(label);
      if (label === 'X' || label === 'N') {
        assert.equal(c, null);
        continue;
      }
      assert.ok(c, label);
      assert.equal(c.symbol, c.captions[0]);
      assert.equal(new Set(c.captions).size, c.captions.length);
      const { quality } = /** @type {{ quality: string }} */ (parseChordLabel(label));
      const root = spellPitch(CHORD_LABELS.indexOf(label) / 14 | 0);
      for (const cap of c.captions) {
        assert.ok(cap.startsWith(root), `${label}: ${cap}`);
        if (quality !== 'maj') assert.notEqual(cap, root, `${label} abbreviated to the major triad`);
        if (quality !== 'min') assert.notEqual(cap, `${root}m`, `${label} abbreviated to the minor triad`);
      }
      assert.doesNotMatch(c.spoken, /[♯♭]/);
    }
  });
});

describe('chord lane', () => {
  const seg = (start, end, label) => ({ start, end, label });

  test('no chords: an empty lane', () => {
    for (const c of [null, undefined, {}, { segments: null }, { segments: [] }]) assert.deepEqual(chordLane(/** @type {any} */ (c), null), []);
  });

  test('blips fold into the chord before them, equal neighbours merge, X and N are blank', () => {
    const lane = chordLane({ segments: [
      seg(0, 2, 'C'), seg(2, 2.1, 'G:7'), seg(2.1, 4, 'G'), seg(4, 4.05, 'N'), seg(4.05, 6, 'G'), seg(6, 7, 'X'), seg(7, 8, 'N'),
      seg(8, 8.2, 'A:min'), seg(8.2, 10, 'F'),
    ] }, major(0));
    assert.deepEqual(lane.map((c) => [c.start, c.end, c.label, c.name?.symbol ?? '']), [
      [0, 2.1, 'C', 'C'], [2.1, 6, 'G', 'G'], [6, 8.2, 'N', ''], [8.2, 10, 'F', 'F'],
    ]);
    assert.ok(CHORD_MIN_S > 0.2 && CHORD_MIN_S <= 0.5);
  });

  test('leading blips fold into the first real chord; a lane of nothing but blips is shown as it is', () => {
    assert.deepEqual(chordLane({ segments: [seg(0, 0.1, 'A:min'), seg(0.1, 0.2, 'N'), seg(0.2, 3, 'C')] }).map((c) => [c.start, c.end, c.label]), [[0, 3, 'C']]);
    assert.deepEqual(chordLane({ segments: [seg(0, 0.1, 'C'), seg(0.1, 0.2, 'G'), seg(0.2, 0.3, 'G')] }).map((c) => [c.start, c.end, c.label]), [[0, 0.1, 'C'], [0.1, 0.3, 'G']]);
  });

  test('invalid segments are skipped; the spelling follows the key', () => {
    const lane = chordLane({ segments: [seg(0, 2, 'A#'), seg(NaN, 3, 'C'), seg(3, 3, 'C'), seg(2, 4, 'D#:min7'), /** @type {any} */ (null)] }, major(10));
    assert.deepEqual(lane.map((c) => c.name?.symbol), [`B${FLAT}`, `E${FLAT}m7`]);
    assert.deepEqual(chordLane({ segments: [seg(0, 2, 'A#')] }, major(11)).map((c) => c.name?.symbol), [`A${SHARP}`]);
  });

  test('chordAt: start inclusive, end exclusive, blank and outside → null', () => {
    const lane = chordLane({ segments: [seg(0, 2, 'C'), seg(2, 4, 'N'), seg(4, 6, 'A:min')] });
    assert.equal(chordAt(lane, 0)?.name?.symbol, 'C');
    assert.equal(chordAt(lane, 1.999)?.name?.symbol, 'C');
    assert.equal(chordAt(lane, 2), null);
    assert.equal(chordAt(lane, 4)?.name?.symbol, 'Am');
    assert.equal(chordAt(lane, 6), null);
    assert.equal(chordAt(lane, -1), null);
    assert.equal(chordAt([], 1), null);
  });
});

describe('chord lane labels (fitChordCaptions)', () => {
  const measure = (t) => [...t].length * 6;
  const lane = (labels) => chordLane({ segments: labels.map((l, i) => ({ start: i * 2, end: i * 2 + 2, label: l })) }, major(0));

  test('the longest form that fits; nothing where none does; blank segments empty', () => {
    const l = lane(['C:maj7', 'A:min', 'N', 'G:sus4', 'F']);
    assert.deepEqual(fitChordCaptions(l, [40, 20, 80, 40, 3], measure), ['Cmaj7', 'Am', '', 'Gsus4', '']);
    assert.deepEqual(fitChordCaptions(l, [20, 6, 80, 29, 6], measure), ['CΔ7', '', '', 'Gsus', 'F']);
  });

  test('one form per chord across the lane: "CΔ7 … CΔ7", never "Cmaj7 … CΔ7"', () => {
    const l = lane(['C:maj7', 'G', 'C:maj7', 'G']);
    assert.deepEqual(fitChordCaptions(l, [40, 40, 20, 40], measure), ['CΔ7', 'G', 'CΔ7', 'G']);
    // A segment with no room at all does not shorten the others.
    assert.deepEqual(fitChordCaptions(l, [40, 40, 5, 40], measure), ['Cmaj7', 'G', '', 'G']);
  });

  test('never wider than its room', () => {
    const labels = CHORD_LABELS.filter((x, i) => i % 5 === 0);
    const l = lane(labels);
    for (let room = 0; room <= 60; room += 3) {
      const caps = fitChordCaptions(l, l.map(() => room), measure);
      caps.forEach((c, i) => assert.ok(c === '' || (measure(c) <= room && (l[i].name?.captions ?? []).includes(c)), `${l[i].label} in ${room}: "${c}"`));
    }
  });

  test('fitSectionCaptions is fitCaptionLevels keyed by label', () => {
    const strip = [{ name: 'Chorus 1', label: 'chorus' }, { name: 'Chorus 2', label: 'chorus' }];
    assert.deepEqual(fitSectionCaptions(strip, [60, 15], measure), ['C1', 'C2']);
    assert.deepEqual(fitCaptionLevels([['Chorus 1', 'Ch1', 'C1'], ['Chorus 2', 'Ch2', 'C2']], ['chorus', 'chorus'], [60, 15], measure), ['C1', 'C2']);
    assert.deepEqual(fitSectionCaptions(strip, [60, 20], measure), ['Ch1', 'Ch2']);
  });
});

test('chord-names.js and timeline-canvas.js import in Node with DOM globals trapped', () => {
  const trapped = ['window', 'document', 'navigator', 'location', 'localStorage', 'matchMedia', 'addEventListener'];
  const urls = ['js/ui/chord-names.js', 'js/ui/timeline-canvas.js'].map((m) => new URL(m, `file://${ROOT}/`).href);
  const code = `
    for (const name of ${JSON.stringify(trapped)}) {
      Object.defineProperty(globalThis, name, { configurable: true, get() { throw new Error('touched ' + name + ' at import time'); } });
    }
    for (const u of ${JSON.stringify(urls)}) await import(u);
  `;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
  assert.equal(r.status, 0, r.stderr);
});
