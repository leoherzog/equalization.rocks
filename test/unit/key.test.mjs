// S5: key estimation from beat chords (ARCHITECTURE.md §12 S5, [ANA §4.6]).
// Run: node --test test/unit/key.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  KK_MAJOR, KK_MINOR, chordToneHistogram, pearson, rotateProfile, keyCorrelations, estimateKey,
} from '../../js/analysis/key.js';
import { CHORD_LABELS, CHORD_X, CHORD_N } from '../../js/analysis/chords.js';

/** @param {string[]} labels one chord label per beat */
const cls = (labels) => labels.map((l) => {
  const i = CHORD_LABELS.indexOf(l);
  assert.ok(i >= 0, `unknown label ${l}`);
  return i;
});

/** Repeat each chord for `n` beats. @param {string[]} chords @param {number} n */
const beatsOf = (chords, n = 4) => chords.flatMap((c) => new Array(n).fill(c));

test('profiles are exactly the Krumhansl–Kessler values of §A4.6', () => {
  assert.deepEqual([...KK_MAJOR], [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88]);
  assert.deepEqual([...KK_MINOR], [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17]);
  assert.deepEqual([...rotateProfile(KK_MAJOR, 2)].slice(0, 3), [KK_MAJOR[10], KK_MAJOR[11], KK_MAJOR[0]]);
});

test('chord-tone histogram: 1/|tones| per tone per beat, X and N skipped', () => {
  const h = chordToneHistogram(cls(['C', 'A:min7', 'X', 'N', 'G:sus4']));
  const want = new Array(12).fill(0);
  for (const p of [0, 4, 7]) want[p] += 1 / 3;
  for (const p of [9, 0, 4, 7]) want[p] += 1 / 4;
  for (const p of [7, 0, 2]) want[p] += 1 / 3;
  for (let p = 0; p < 12; p++) assert.ok(Math.abs(h[p] - want[p]) < 1e-12, `pc ${p}: ${h[p]} vs ${want[p]}`);
  assert.deepEqual([...chordToneHistogram([CHORD_X, CHORD_N, CHORD_N])], new Array(12).fill(0));
});

test('a C-major progression gives C major, an A-minor one A minor', () => {
  const cMajor = estimateKey({ beatChord: cls(beatsOf(['C', 'F', 'G', 'C', 'A:min', 'D:min', 'G:7', 'C'])) });
  assert.equal(cMajor.tonic, 0);
  assert.equal(cMajor.mode, 'major');
  const aMinor = estimateKey({ beatChord: cls(beatsOf(['A:min', 'D:min', 'E', 'A:min', 'A:min', 'F', 'E:7', 'A:min'])) });
  assert.equal(aMinor.tonic, 9);
  assert.equal(aMinor.mode, 'minor');
  // The test songs' harmony (§13.3): intro C G; verse C Am F G; chorus F G C Am; solo Am F C G; outro F G C C.
  const song = [
    ...beatsOf(['C', 'G', 'C', 'G']),
    ...beatsOf(['C', 'A:min', 'F', 'G', 'C', 'A:min', 'F', 'G']),
    ...beatsOf(['F', 'G', 'C', 'A:min', 'F', 'G', 'C', 'A:min']),
    ...beatsOf(['A:min', 'F', 'C', 'G', 'A:min', 'F', 'C', 'G']),
    ...beatsOf(['F', 'G', 'C', 'C']),
  ];
  const k = estimateKey({ beatChord: cls(song) });
  assert.deepEqual([k.tonic, k.mode], [0, 'major']);
  // Transposition: the same progression a whole tone up is D major / B minor.
  const up = (l) => {
    if (l === 'X' || l === 'N') return l;
    const [root, q] = l.split(':');
    const names = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
    const r = names[(names.indexOf(root) + 2) % 12];
    return q ? `${r}:${q}` : r;
  };
  assert.deepEqual(Object.values(estimateKey({ beatChord: cls(beatsOf(['C', 'F', 'G', 'C', 'A:min', 'D:min', 'G:7', 'C']).map(up)) })).slice(0, 2), [2, 'major']);
  assert.deepEqual(Object.values(estimateKey({ beatChord: cls(beatsOf(['A:min', 'D:min', 'E', 'A:min', 'A:min', 'F', 'E:7', 'A:min']).map(up)) })).slice(0, 2), [11, 'minor']);
});

test('X and N beats do not change the result', () => {
  const base = cls(beatsOf(['C', 'F', 'G', 'C', 'A:min', 'D:min', 'G:7', 'C']));
  const noisy = [...base];
  for (let i = 0; i < 40; i++) noisy.splice((i * 7) % noisy.length, 0, i % 2 ? CHORD_X : CHORD_N);
  assert.deepEqual(estimateKey(noisy), estimateKey(base), 'array input with X/N beats inserted');
});

test('conf is the gap between the best two correlations; alt is the second best', () => {
  const beatChord = cls(beatsOf(['C', 'F', 'G', 'C', 'A:min', 'D:min', 'G:7', 'C']));
  const k = estimateKey({ beatChord });
  const r = keyCorrelations(chordToneHistogram(beatChord)).sort((a, b) => b.r - a.r);
  assert.equal(r.length, 24);
  assert.deepEqual([k.tonic, k.mode], [r[0].tonic, r[0].mode]);
  assert.deepEqual(k.alt, { tonic: r[1].tonic, mode: r[1].mode });
  assert.ok(Math.abs(k.conf - (r[0].r - r[1].r)) < 1e-6, `conf ${k.conf} vs ${r[0].r - r[1].r}`);
  assert.ok(k.conf > 0);
  // Independent Pearson check on one rotation.
  const h = chordToneHistogram(beatChord);
  const p = rotateProfile(KK_MINOR, 9);
  const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
  const mh = mean([...h]);
  const mp = mean([...p]);
  let num = 0, dh = 0, dp = 0;
  for (let i = 0; i < 12; i++) { num += (h[i] - mh) * (p[i] - mp); dh += (h[i] - mh) ** 2; dp += (p[i] - mp) ** 2; }
  assert.ok(Math.abs(pearson(h, p) - num / Math.sqrt(dh * dp)) < 1e-12);
});

test('no chords at all gives null', () => {
  assert.equal(estimateKey({ beatChord: [CHORD_N, CHORD_N, CHORD_X] }), null);
  assert.equal(estimateKey({ beatChord: [] }), null);
});
