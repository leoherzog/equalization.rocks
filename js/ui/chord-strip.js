// The chord strip under the timeline (ARCHITECTURE.md §2.10): chord names at a readable scale that scroll past a fixed
// playhead line, with the chord that is sounding highlighted. The timeline shows the whole song, which leaves a chord
// only a few pixels. The strip is aria-hidden: the position readout carries the same chord as text.

import { chordAt } from './chord-names.js';
import { fitCaptionLevels } from './timeline-canvas.js';

/** @typedef {import('./chord-names.js').LaneChord} LaneChord */

/** Width of one beat in CSS pixels: a short name such as "F♯m" fits half a beat. */
const BEAT_PX = 72;
/** Room taken by a name's border and padding, in CSS pixels. */
const NAME_INSET_PX = 5;

/**
 * Chord names for the strip: per chord the longest deliberate form that fits (`chordName().captions`), one level
 * per chord across the song (so "CΔ7 … Cmaj7" never appear together), '' for blank segments and where nothing fits.
 * @param {readonly LaneChord[]} lane
 * @param {readonly number[]} rooms
 * @param {(text: string) => number} measure
 * @returns {string[]}
 */
export function fitChordCaptions(lane, rooms, measure) {
  return fitCaptionLevels(lane.map((c) => c.name?.captions ?? []), lane.map((c) => c.label), rooms, measure);
}

export class ChordStrip {
  /** @type {HTMLElement} */ #el;
  /** @type {HTMLElement} */ #track;
  /** @type {LaneChord[]} */ #lane = [];
  /** Each chord's element and the room beside its name. @type {Map<LaneChord, { el: HTMLElement, slack: number }>} */ #names = new Map();
  /** @type {LaneChord|null} */ #current = null;
  #pxPerS = 0;

  /** @param {HTMLElement} el the strip; its first child is the track that moves */
  constructor(el) {
    this.#el = el;
    this.#track = /** @type {HTMLElement} */ (el.firstElementChild);
  }

  /**
   * Show a song's chords; the strip is hidden without any.
   * @param {LaneChord[]} lane
   * @param {number} bpm the song's tempo
   */
  setSong(lane, bpm) {
    this.#lane = lane;
    this.#current = null;
    this.#names.clear();
    this.#el.hidden = !lane.some((c) => c.name);
    this.#pxPerS = (BEAT_PX * (bpm > 0 ? bpm : 120)) / 60;
    const g = /** @type {CanvasRenderingContext2D} */ (document.createElement('canvas').getContext('2d'));
    const cs = getComputedStyle(this.#el);
    g.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    const rooms = lane.map((c) => (c.end - c.start) * this.#pxPerS - NAME_INSET_PX);
    const measure = (/** @type {string} */ t) => g.measureText(t).width;
    fitChordCaptions(lane, rooms, measure).forEach((text, i) => {
      const span = document.createElement('span');
      span.textContent = text;
      span.style.insetInlineStart = `${lane[i].start * this.#pxPerS}px`;
      this.#names.set(lane[i], { el: span, slack: Math.max(0, rooms[i] - measure(text)) });
    });
    this.#track.replaceChildren(...[...this.#names.values()].map((n) => n.el));
  }

  /**
   * Move song position x (seconds) to the playhead line. The sounding chord's name stays beside the line until its
   * segment has no room left, so a long chord never scrolls out of sight.
   * @param {number} x
   */
  draw(x) {
    if (this.#el.hidden) return;
    this.#track.style.transform = `translateX(${-x * this.#pxPerS}px)`;
    const now = chordAt(this.#lane, x);
    if (now !== this.#current) {
      const old = this.#current && this.#names.get(this.#current)?.el;
      if (old) {
        delete old.dataset.current;
        old.style.textIndent = '';
      }
      this.#current = now;
    }
    const name = now && this.#names.get(now);
    if (!name) return;
    name.el.dataset.current = '';
    name.el.style.textIndent = `${Math.min((x - now.start) * this.#pxPerS, name.slack)}px`;
  }
}
