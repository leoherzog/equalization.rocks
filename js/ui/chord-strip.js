// The chord strip under the timeline (ARCHITECTURE.md §2.10): chord names at a readable scale that scroll past a fixed
// playhead line, with the chord that is sounding highlighted. The timeline shows the whole song, which leaves a chord
// only a few pixels. On a touch screen, which stands further away, the letters are larger (styles.css) and a beat is as
// narrow as the names allow, so that a phone too shows what comes next.
// The strip is aria-hidden: the position readout carries the same chord as text.

import { isCoarse } from '../../shared/device.js';
import { chordAt } from './chord-names.js';
import { fitCaptionLevels } from './timeline-canvas.js';

/** @typedef {import('./chord-names.js').LaneChord} LaneChord */

/** Width of one beat in CSS pixels: a short name such as "F♯m" fits half a beat. */
const BEAT_PX = 72;
/** On a touch screen: how many beats show ahead of the playhead, at best, and the narrowest beat. */
const BEATS_AHEAD = Object.freeze([8, 7, 6, 4]);
const MIN_BEAT_PX = 35;
/** The part of the strip ahead of the playhead line, which styles.css puts at 20%. */
const AHEAD = 0.8;
/** Room taken by a name's border and padding, in CSS pixels. */
const NAME_INSET_PX = 5;

/** The room for each chord's name. @param {readonly LaneChord[]} lane @param {number} pxPerS */
const roomsOf = (lane, pxPerS) => lane.map((c) => (c.end - c.start) * pxPerS - NAME_INSET_PX);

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

/**
 * Width of one beat on a touch screen: the most beats ahead at which every chord still has its name.
 * @param {readonly LaneChord[]} lane
 * @param {number} bpm
 * @param {number} width of the strip, in CSS pixels
 * @param {(text: string) => number} measure
 */
export function touchBeatPx(lane, bpm, width, measure) {
  for (const beats of BEATS_AHEAD) {
    const px = (AHEAD * width) / beats;
    if (px < MIN_BEAT_PX) continue;
    const captions = fitChordCaptions(lane, roomsOf(lane, (px * bpm) / 60), measure);
    if (lane.every((c, i) => !c.name || captions[i])) return px;
  }
  return BEAT_PX;
}

export class ChordStrip {
  /** @type {HTMLElement} */ #el;
  /** @type {HTMLElement} */ #track;
  /** @type {LaneChord[]} */ #lane = [];
  /** Each chord's element and the room beside its name. @type {Map<LaneChord, { el: HTMLElement, slack: number }>} */ #names = new Map();
  /** @type {LaneChord|null} */ #current = null;
  #bpm = 120;
  #pxPerS = 0;
  /** The scale and the font of the last layout. */ #look = '';
  /** The position last drawn. */ #x = 0;

  /** @param {HTMLElement} el the strip; its first child is the track that moves */
  constructor(el) {
    this.#el = el;
    this.#track = /** @type {HTMLElement} */ (el.firstElementChild);
    // A turned device, a view that shows again, a trackpad that joins a tablet (the letters change the height).
    new ResizeObserver(() => { if (el.clientWidth) this.#layout(); }).observe(el);
  }

  /**
   * Show a song's chords; the strip is hidden without any.
   * @param {LaneChord[]} lane
   * @param {number} bpm the song's tempo
   */
  setSong(lane, bpm) {
    this.#lane = lane;
    this.#bpm = bpm > 0 ? bpm : 120;
    this.#el.hidden = !lane.some((c) => c.name);
    this.#look = '';
    this.#layout();
  }

  /** Choose the scale and place the names, unless they already stand that way. */
  #layout() {
    const lane = this.#lane;
    const cs = getComputedStyle(this.#el);
    const font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    const g = /** @type {CanvasRenderingContext2D} */ (document.createElement('canvas').getContext('2d'));
    g.font = font;
    const measure = (/** @type {string} */ t) => g.measureText(t).width;
    const beatPx = isCoarse() ? touchBeatPx(lane, this.#bpm, this.#el.clientWidth, measure) : BEAT_PX;
    const look = `${beatPx} ${font}`;
    if (look === this.#look) return;
    this.#look = look;
    this.#pxPerS = (beatPx * this.#bpm) / 60;
    this.#current = null;
    this.#names.clear();
    const rooms = roomsOf(lane, this.#pxPerS);
    fitChordCaptions(lane, rooms, measure).forEach((text, i) => {
      const span = document.createElement('span');
      span.textContent = text;
      span.style.insetInlineStart = `${lane[i].start * this.#pxPerS}px`;
      this.#names.set(lane[i], { el: span, slack: Math.max(0, rooms[i] - measure(text)) });
    });
    this.#track.replaceChildren(...[...this.#names.values()].map((n) => n.el));
    this.draw(this.#x);
  }

  /**
   * Move song position x (seconds) to the playhead line. The sounding chord's name stays beside the line until its
   * segment has no room left, so a long chord never scrolls out of sight.
   * @param {number} x
   */
  draw(x) {
    this.#x = x;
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
