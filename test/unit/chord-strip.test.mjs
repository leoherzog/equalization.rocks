// What the Play view tells a player who stands away from a touch screen: how many beats the chord strip shows ahead
// (js/ui/chord-strip.js), where a step by a bar goes (js/ui/play-view.js) and the place in words (js/ui/cues-view.js).
// Run: node --test test/unit/chord-strip.test.mjs

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { Grid } from '../../js/contracts/grid.js';
import { chordLane } from '../../js/ui/chord-names.js';
import { touchBeatPx } from '../../js/ui/chord-strip.js';
import { placeText } from '../../js/ui/cues-view.js';
import { barStep } from '../../js/ui/play-view.js';

/** Letters of 20 px, a little wider than the page's. */
const measure = (t) => [...t].length * 14;
/** Chords one after the other, each `beats` long at 120 BPM. */
const lane = (labels, beats) => chordLane({ segments: labels.map((label, i) => ({ start: (i * beats) / 2, end: ((i + 1) * beats) / 2, label })) }, { tonic: 9, mode: 'major' });
/** Beats ahead of the playhead line, which stands at 20% of the strip. */
const ahead = (l, width, bpm = 120) => Math.round((0.8 * width) / touchBeatPx(l, bpm, width, measure) * 10) / 10;

describe('beats ahead on a touch screen (touchBeatPx)', () => {
  const twoBeats = lane(['F#:min7', 'C#:min7', 'D', 'E'], 2);

  test('as many as the width allows: 8, 7, 6, then 4, none narrower than 35 px', () => {
    const long = lane(['A', 'D', 'E'], 8);
    assert.deepEqual([700, 350, 349, 307, 306, 263, 262, 175].map((w) => ahead(long, w)), [8, 8, 7, 7, 6, 6, 4, 4]);
  });

  test('F♯m7 and C♯m7 of two beats keep their names on the strip of a 390 px screen', () => {
    assert.equal(ahead(twoBeats, 322), 7);
  });

  test('fewer beats where a name would not fit, blank segments aside', () => {
    // "F♯m7" needs 61 px: four letters and 5 px of border and padding.
    const oneBeat = lane(['F#:min7', 'N', 'C#:min7'], 1);
    assert.equal(ahead(lane(['F', 'N', 'C'], 1), 322), 7);
    assert.equal(ahead(oneBeat, 322), 4);
    assert.equal(ahead(oneBeat, 700), 8);
  });

  test('the tempo does not change the beats of the same music', () => {
    const slow = twoBeats.map((c) => ({ ...c, start: 2 * c.start, end: 2 * c.end }));
    assert.equal(ahead(slow, 322, 60), 7);
  });

  test('72 px where even 4 beats ahead are too many, and for a strip without a width', () => {
    const half = lane(['F#:min7', 'C#:min7'], 0.5);
    assert.equal(touchBeatPx(half, 120, 322, measure), 72);
    assert.equal(touchBeatPx(twoBeats, 120, 174, measure), 72);
    assert.equal(touchBeatPx(twoBeats, 120, 0, measure), 72);
  });
});

/** `bars` bars of 2 s from `first` on, in sections of [name, startBar, endBar]. */
const gridOf = (first, bars, sections = []) => new Grid(/** @type {any} */ ({
  durationS: first + 2 * bars,
  meter: 4,
  pickupBeats: 2 * first,
  beats: Array.from({ length: 2 * first + 4 * bars }, (_, i) => i / 2),
  beatInBar: Array.from({ length: 2 * first + 4 * bars }, (_, i) => ((i - 2 * first + 4) % 4) + 1),
  bars: Array.from({ length: bars }, (_, i) => ({ i, start: first + 2 * i, end: first + 2 * i + 2, firstBeat: 2 * first + 4 * i, beatCount: 4 })),
  sections: sections.map(([name, startBar, endBar], i) => ({
    i, name, label: 'verse', startBar, endBar, start: first + 2 * startBar, end: first + 2 * endBar,
  })),
}));

describe('a step by a bar (barStep)', () => {
  const grid = gridOf(0, 4);

  test('the start of the bar after and before the one that is heard', () => {
    assert.deepEqual([0, 0.3, 1.99, 2].map((x) => barStep(grid, x, 1)), [2, 2, 2, 4]);
    assert.deepEqual([2, 3.9, 4, 7.9].map((x) => barStep(grid, x, -1)), [0, 0, 2, 4]);
  });

  test('nothing before the first bar and after the last', () => {
    assert.equal(barStep(grid, 1.9, -1), null);
    assert.equal(barStep(grid, 6, 1), null);
  });

  test('a pickup counts as a bar', () => {
    const pickup = gridOf(1, 4);
    assert.equal(barStep(pickup, 0.4, 1), 1);
    assert.equal(barStep(pickup, 1.5, -1), 0);
    assert.equal(barStep(pickup, 0.4, -1), null);
  });
});

test('placeText counts the bars of the section, or of the song without sections', () => {
  const grid = gridOf(1, 12, [['Intro', 0, 4], ['Verse 2', 4, 12]]);
  assert.equal(placeText(grid, { bar: 8, section: 1 }), 'Verse 2, bar 5 of 8');
  assert.equal(placeText(grid, { bar: -1, section: 0 }), 'Intro, pickup');
  assert.equal(placeText(gridOf(0, 12), { bar: 4, section: -1 }), 'Bar 5 of 12');
  assert.equal(placeText(null, { bar: 0, section: 0 }), '');
  assert.equal(placeText(grid, { bar: 8, section: 1 }, true), 'Verse 2', 'the bars are made up');
});
