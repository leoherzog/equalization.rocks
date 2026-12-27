// The grid of a song whose bars are not known, because the page died twice in its analysis, and what the views say when a
// song lacks its bars or its stems (ARCHITECTURE.md §2.10).
// Pure module: no browser globals.

import { ANALYSIS_VERSION } from '../contracts/constants.js';

/** Why the cues, the chords and the count-in of such a song are off. */
export const NO_BARS = 'The bars of this song are not known.';
/** Why your part, Follow mode and the intensity are off while a song plays as one full mix. */
export const NEEDS_STEMS = 'This needs the separated song.';

/** Seconds between two "beats"; four of them are a "bar", eight "bars" a part of 16 s. */
const BEAT_S = 0.5;
const BEATS = 4;
const BARS = 8;

/**
 * An analysis with equal parts, so that a song plays, seeks and loops without a real one. It only ever lives in memory,
 * and nothing may show its beats and bars: they are made up.
 * @param {string} songId
 * @param {number} durationS
 * @returns {import('../contracts/types.js').Analysis}
 */
export function bareAnalysis(songId, durationS) {
  const barS = BEAT_S * BEATS;
  const nBars = Math.max(1, Math.floor(durationS / barS));
  const end = (/** @type {number} */ bar) => (bar >= nBars ? durationS : bar * barS);
  const beats = Array.from({ length: nBars * BEATS }, (_, i) => i * BEAT_S);
  return /** @type {any} */ ({
    schema: 1, version: ANALYSIS_VERSION, songId, durationS,
    beats, beatInBar: beats.map((_, i) => (i % BEATS) + 1), beatConf: beats.map(() => 0), meter: BEATS, pickupBeats: 0,
    bars: Array.from({ length: nBars }, (_, i) => ({ i, start: i * barS, end: end(i + 1), firstBeat: i * BEATS, beatCount: BEATS })),
    sections: Array.from({ length: Math.ceil(nBars / BARS) }, (_, i) => {
      const [startBar, endBar] = [i * BARS, Math.min((i + 1) * BARS, nBars)];
      return { i, startBar, endBar, start: startBar * barS, end: end(endBar), label: 'unknown', group: 'A', name: `Part ${i + 1}` };
    }),
    stageB: 'failed', chords: null, key: null, jump: null, intensity: null,
  });
}
