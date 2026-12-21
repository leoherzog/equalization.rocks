// The transport's timeline canvas (ARCHITECTURE.md §2.10, [UI §3d], [UI §6.4]).
//
// `TimelineCanvas` draws, from back to front: section blocks (one Web Awesome colour token per section group), the
// waveform overview of the backing (min/max bins), bar ticks (taller at section starts), section names, the
// chord lane, the loop range, queued-edge markers and the playhead. Everything but the playhead lives in a cached
// layer that is redrawn only when the song, size, theme, loop or markers change, so a frame is one drawImage plus
// a line. Clicking or dragging on the canvas seeks (a pointer shortcut only: the canvas is aria-hidden and the
// `#position` range carries the same information for everyone).
// Chord lane (added after integration round 4, §2.10 "As built: chord lane and key"): when `setSong` gets a lane
// with at least one named chord (`chordLane()` in chord-names.js), a 16 px strip under the waveform (which shrinks
// to make room, so the canvas never changes size) shows a tick at every chord change and the chord names that fit,
// one abbreviation level per chord across the lane (`fitChordCaptions`, the section names' rule, now shared as
// `fitCaptionLevels`); section start lines stop at the lane so they never cross a name. Without chords the strip
// is absent. The hover title adds the chord under the pointer.
// No DOM access at import time.

import { chordAt } from './chord-names.js';
import { onThemeChange, themeReady, tokenColor, whenThemeReady } from './token-color.js';

/** @typedef {import('../contracts/grid.js').Grid} Grid */
/** @typedef {import('./chord-names.js').LaneChord} LaneChord */
/** @typedef {{ min: Float32Array, max: Float32Array, peak: number, durationS: number }} Peaks */
/** @typedef {{ x: number, kind: string }} Marker */

/**
 * Section-group colours, in order of first appearance: semantic Web Awesome tokens only, so both themes work. The
 * border-normal mid-tones are used because the fill-loud tones are pastel in the light theme. The last two are the
 * quiet borders: brand-fill-loud equals brand-border-normal in the dark theme, and text-quiet is nearly the grey of
 * neutral-border-loud in the light theme, so those two would not tell their groups apart.
 */
export const GROUP_TOKENS = Object.freeze([
  '--wa-color-brand-border-normal', '--wa-color-success-border-normal', '--wa-color-warning-border-normal',
  '--wa-color-danger-border-normal', '--wa-color-neutral-border-loud', '--wa-color-brand-border-quiet',
  '--wa-color-neutral-border-quiet',
]);

/** The other colours of the canvas: text, quiet text, ticks and lines, and the playhead, loop and markers. */
const TEXT = '--wa-color-text-normal';
const QUIET = '--wa-color-text-quiet';
const LINES = '--wa-color-surface-border';
const ACCENT = '--wa-color-brand-fill-loud';

/** @param {number} v @param {number} lo @param {number} hi */
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

/**
 * Deliberate short forms of the section names (js/analysis/structure.js `SECTION_NAMES`), longest first:
 * the canvas draws the longest form that fits (one level per label across the strip, `fitSectionCaptions`)
 * and nothing at all when none does, never a cut-off stub such as "Ve…" (fix round 4). The one-letter
 * forms are the lead-sheet ones (V, C, B). `silence` has no short form: the flat waveform shows it.
 */
export const SECTION_SHORT_FORMS = Object.freeze({
  intro: Object.freeze({ base: 'Intro', short: ['Int'] }),
  verse: Object.freeze({ base: 'Verse', short: ['V'] }),
  chorus: Object.freeze({ base: 'Chorus', short: ['Ch', 'C'] }),
  bridge: Object.freeze({ base: 'Bridge', short: ['Br', 'B'] }),
  outro: Object.freeze({ base: 'Outro', short: ['Out'] }),
  silence: Object.freeze({ base: 'Silence', short: [] }),
  inst: Object.freeze({ base: 'Solo / Instrumental', short: ['Instrumental', 'Inst'] }),
});

/**
 * Captions for a section on the timeline, longest first: the full name, then deliberate abbreviations
 * that keep the occurrence number ("Chorus 2" → "Ch2" → "C2", "Solo / Instrumental 2" → "Instrumental 2"
 * → "Inst2"; Foote's "Section B 2" → "B2"). A name that does not follow the generated pattern is kept whole.
 * @param {{ name: string, label?: string, group?: string }} s
 * @returns {string[]}
 */
export function sectionCaptions(s) {
  const name = String(s.name ?? '');
  const out = [name];
  const m = / (\d+)$/.exec(name);
  const num = m ? m[1] : '';
  const stem = m ? name.slice(0, -m[0].length) : name;
  if (s.label === 'unknown') {
    const g = /^Section ([A-Z]+)$/.exec(stem);
    if (g) out.push(`${g[1]}${num}`);
  } else {
    const f = /** @type {Record<string, { base: string, short: readonly string[] }>} */ (SECTION_SHORT_FORMS)[s.label ?? ''];
    if (f && stem === f.base) {
      for (const short of f.short) out.push(short.length > 4 && num ? `${short} ${num}` : `${short}${num}`);
    }
  }
  return [...new Set(out)].filter(Boolean);
}

/**
 * The longest caption that fits `room` (same units as `measure`), or '' when none does.
 * @param {{ name: string, label?: string, group?: string }} s
 * @param {number} room
 * @param {(text: string) => number} measure
 */
export function fitSectionCaption(s, room, measure) {
  for (const c of sectionCaptions(s)) if (measure(c) <= room) return c;
  return '';
}

/**
 * Captions for every section of one strip, with one abbreviation level per label: each label uses the
 * shortest level any of its captioned sections needs, so the strip reads "C1 … C2 … C3" rather than
 * "C1 … Ch2 … Chorus 3" (fix round 4). A section with no room even for its shortest form gets '' and does
 * not shorten the others.
 * @param {{ name: string, label?: string, group?: string }[]} sections
 * @param {number[]} rooms  the room of each section (same units as `measure`)
 * @param {(text: string) => number} measure
 * @returns {string[]}
 */
export function fitSectionCaptions(sections, rooms, measure) {
  const lists = sections.map((s) => sectionCaptions(s));
  return fitCaptionLevels(lists, sections.map((s) => String(s.label ?? '')), rooms, measure);
}

/**
 * The shared rule of `fitSectionCaptions` and `fitChordCaptions`: item i may show one of `lists[i]` (longest
 * first) within `rooms[i]`; items with the same key use one level, the shortest that any of them needs; an item
 * with no room even for its shortest form gets '' and does not shorten the others.
 * @param {readonly (readonly string[])[]} lists
 * @param {readonly string[]} keys
 * @param {readonly number[]} rooms
 * @param {(text: string) => number} measure
 * @returns {string[]}
 */
export function fitCaptionLevels(lists, keys, rooms, measure) {
  const first = lists.map((l, i) => l.findIndex((c) => measure(c) <= rooms[i]));
  /** @type {Map<string, number>} */
  const level = new Map();
  keys.forEach((key, i) => {
    if (first[i] >= 0) level.set(key, Math.max(level.get(key) ?? 0, first[i]));
  });
  return lists.map((l, i) => {
    if (first[i] < 0) return '';
    for (let k = Math.min(level.get(keys[i]) ?? 0, l.length - 1); k < l.length; k++) {
      if (measure(l[k]) <= rooms[i]) return l[k];
    }
    return '';
  });
}

/**
 * Chord names for the lane: per chord the longest deliberate form that fits (`chordName().captions`), one level
 * per chord across the lane (so "CΔ7 … Cmaj7" never appear together), '' for blank segments and where nothing fits.
 * @param {readonly LaneChord[]} lane
 * @param {readonly number[]} rooms
 * @param {(text: string) => number} measure
 * @returns {string[]}
 */
export function fitChordCaptions(lane, rooms, measure) {
  return fitCaptionLevels(lane.map((c) => c.name?.captions ?? []), lane.map((c) => c.label), rooms, measure);
}

/** Height of the chord lane in CSS pixels. */
export const CHORD_LANE_PX = 16;

export class TimelineCanvas {
  /** @type {HTMLCanvasElement} */ #canvas;
  /** @type {Grid|null} */ #grid;
  /** @type {Peaks|null} */ #peaks;
  /** @type {LaneChord[]} */ #chords = [];
  /** @type {{ x0: number, x1: number } | null} */ #loop = null;
  /** @type {Marker[]} */ #markers = [];
  /** @type {HTMLCanvasElement} */ #layer;
  #dirty = true;
  #w = 0;
  #h = 0;
  #dpr = 1;
  /** @type {Record<string, string>} */ #colors = {};
  /** @type {((x: number) => void) | null} */ #onSeek;
  /** @type {number|null} */ #dragX = null;
  /** @type {{ x: number, playing: boolean } | null} */ #last = null;
  /** @type {(() => void)[]} */ #cleanup = [];

  /**
   * @param {HTMLCanvasElement} canvas
   * @param {{ grid?: Grid|null, peaks?: Peaks|null, chords?: LaneChord[]|null, onSeek?: (x: number) => void }} [o]
   */
  constructor(canvas, { grid = null, peaks = null, chords = null, onSeek } = {}) {
    this.#canvas = canvas;
    this.#grid = grid;
    this.#peaks = peaks;
    this.#chords = chords ?? [];
    this.#onSeek = onSeek ?? null;
    this.#layer = document.createElement('canvas');
    this.#readColors();

    const ro = new ResizeObserver((entries) => {
      const e = entries[entries.length - 1];
      const box = e.devicePixelContentBoxSize?.[0];
      const css = e.contentBoxSize?.[0];
      const cssW = css?.inlineSize ?? canvas.clientWidth;
      const w = box ? box.inlineSize : Math.round(cssW * (globalThis.devicePixelRatio || 1));
      const h = box ? box.blockSize : Math.round((css?.blockSize ?? canvas.clientHeight) * (globalThis.devicePixelRatio || 1));
      // Bitmap pixels per CSS pixel, from the bitmap itself: text and line sizes then match the CSS size
      // even where devicePixelContentBoxSize and devicePixelRatio disagree (an emulated device scale
      // factor reports 2 but a 1:1 box, which drew 22 px captions that hid "Ch2"; fix round 4).
      const dpr = cssW > 0 && w > 0 ? w / cssW : globalThis.devicePixelRatio || 1;
      if (w !== canvas.width || h !== canvas.height || dpr !== this.#dpr) {
        this.#dpr = dpr;
        canvas.width = Math.max(1, w);
        canvas.height = Math.max(1, h);
        this.#dirty = true;
        this.#redrawLast();
      }
    });
    try {
      ro.observe(canvas, { box: 'device-pixel-content-box' });
    } catch {
      ro.observe(canvas);
    }
    this.#cleanup.push(() => ro.disconnect());

    // Theme switches: the colours are read one frame after the switch, and again a little later in case the
    // theme animates its colour change ([UI §2.3]).
    /** @type {any} */ let timer = null;
    const offTheme = onThemeChange(() => {
      this.#readColors();
      this.#redrawLast();
      clearTimeout(timer);
      timer = setTimeout(() => { this.#readColors(); this.#redrawLast(); }, 300);
    });
    this.#cleanup.push(offTheme, () => clearTimeout(timer));

    // The kit adds its theme stylesheets from script, so the tokens may not exist yet when a song opens
    // straight after the page loads: read the colours again once they do.
    if (!themeReady()) {
      let alive = true;
      this.#cleanup.push(() => { alive = false; });
      whenThemeReady().then(() => {
        if (!alive) return;
        this.#readColors();
        this.#redrawLast();
      });
    }

    const xAt = (/** @type {PointerEvent} */ e) => {
      const r = canvas.getBoundingClientRect();
      const d = this.#duration();
      return r.width > 0 && d > 0 ? clamp(((e.clientX - r.left) / r.width) * d, 0, d) : 0;
    };
    const down = (/** @type {PointerEvent} */ e) => {
      if (!this.#grid || e.button !== 0) return;
      canvas.setPointerCapture?.(e.pointerId);
      this.#dragX = xAt(e);
      this.#redrawLast();
      e.preventDefault();
    };
    const move = (/** @type {PointerEvent} */ e) => {
      if (this.#dragX === null) {
        // Hover: the full names of the section and the chord under the pointer (the drawn ones may be abbreviated).
        const title = this.#hoverTitle(xAt(e));
        if (canvas.title !== title) canvas.title = title;
        return;
      }
      this.#dragX = xAt(e);
      this.#redrawLast();
    };
    const up = (/** @type {PointerEvent} */ e) => {
      if (this.#dragX === null) return;
      const x = xAt(e);
      this.#dragX = null;
      this.#onSeek?.(x);
    };
    const cancel = () => {
      this.#dragX = null;
      this.#redrawLast();
    };
    canvas.addEventListener('pointerdown', down);
    canvas.addEventListener('pointermove', move);
    canvas.addEventListener('pointerup', up);
    canvas.addEventListener('pointercancel', cancel);
    this.#cleanup.push(() => {
      canvas.removeEventListener('pointerdown', down);
      canvas.removeEventListener('pointermove', move);
      canvas.removeEventListener('pointerup', up);
      canvas.removeEventListener('pointercancel', cancel);
    });
  }

  /** True while the pointer drags on the canvas. */
  get dragging() { return this.#dragX !== null; }

  /** Song position under the pointer while dragging, else null. */
  get dragX() { return this.#dragX; }

  /** @param {{ grid: Grid|null, peaks?: Peaks|null, chords?: LaneChord[]|null }} o chords: the chord lane, or none */
  setSong({ grid, peaks = null, chords = null }) {
    this.#grid = grid;
    this.#peaks = peaks;
    this.#chords = chords ?? [];
    this.#loop = null;
    this.#markers = [];
    this.#dirty = true;
    this.#redrawLast();
  }

  /** @param {Peaks|null} peaks */
  setPeaks(peaks) {
    this.#peaks = peaks;
    this.#dirty = true;
    this.#redrawLast();
  }

  /** @param {{ x0: number, x1: number } | null} range song seconds */
  setLoop(range) {
    const same = range === this.#loop || (range && this.#loop && range.x0 === this.#loop.x0 && range.x1 === this.#loop.x1);
    if (same) return;
    this.#loop = range ? { ...range } : null;
    this.#dirty = true;
    this.#redrawLast();
  }

  /** @param {Marker[]} markers queued or committed edges (song seconds of the cut) */
  setMarkers(markers) {
    const key = JSON.stringify(markers);
    if (key === JSON.stringify(this.#markers)) return;
    this.#markers = markers.map((m) => ({ ...m }));
    this.#dirty = true;
    this.#redrawLast();
  }

  /** Remove listeners and observers. */
  destroy() {
    for (const fn of this.#cleanup.splice(0)) fn();
  }

  #duration() {
    return this.#grid?.duration ?? this.#peaks?.durationS ?? 0;
  }

  /** "Verse 2 · bars 17–32 · Am7": the section and chord at song position x ('' without either). @param {number} x */
  #hoverTitle(x) {
    const secs = this.#grid?.sections ?? [];
    const last = secs[secs.length - 1];
    const s = secs.find((q) => x >= q.start && x < q.end) ?? (last && x >= last.start ? last : null);
    const parts = [];
    if (s) { // none in the pickup before the first downbeat
      const bars = s.endBar - s.startBar > 1 ? `bars ${s.startBar + 1}–${s.endBar}` : `bar ${s.startBar + 1}`;
      parts.push(`${s.name} · ${bars}`);
    }
    const chord = chordAt(this.#chords, x)?.name;
    if (chord) parts.push(chord.symbol);
    return parts.join(' · ');
  }

  #readColors() {
    const scope = this.#canvas.parentElement ?? document.body;
    const c = /** @type {Record<string, string>} */ ({});
    for (const t of new Set([...GROUP_TOKENS, TEXT, QUIET, LINES, ACCENT])) {
      c[t] = tokenColor(scope, t);
    }
    this.#colors = c;
    this.#dirty = true;
  }

  /**
   * The canvas's own CSS font (its class sets the size, the page sets the family), scaled to bitmap pixels.
   * @param {number} dpr bitmap pixels per CSS pixel
   */
  #font(dpr) {
    const cs = getComputedStyle(this.#canvas);
    const size = parseFloat(cs.fontSize) || 11;
    return `${cs.fontStyle} ${cs.fontWeight} ${Math.round(size * dpr)}px ${cs.fontFamily || 'sans-serif'}`;
  }

  #redrawLast() {
    if (this.#last) this.draw(this.#last);
    else this.draw({ x: 0, playing: false });
  }

  /** Redraw the cached layer: sections, waveform, bar ticks, names, chord lane, loop range, markers. */
  #paintLayer() {
    const W = this.#canvas.width;
    const H = this.#canvas.height;
    const layer = this.#layer;
    if (layer.width !== W || layer.height !== H) {
      layer.width = W;
      layer.height = H;
    }
    const g = /** @type {CanvasRenderingContext2D} */ (layer.getContext('2d'));
    g.clearRect(0, 0, W, H);
    this.#w = W;
    this.#h = H;
    const grid = this.#grid;
    const D = this.#duration();
    if (!grid || !(D > 0)) return;
    const dpr = this.#dpr;
    const px = (/** @type {number} */ x) => (x / D) * W;
    const col = this.#colors;
    const font = this.#font(dpr);

    // Section blocks, one colour per group.
    /** @type {Map<string, string>} */
    const groupColor = new Map();
    for (const s of grid.sections) {
      if (!groupColor.has(s.group)) groupColor.set(s.group, col[GROUP_TOKENS[groupColor.size % GROUP_TOKENS.length]]);
    }
    for (const s of grid.sections) {
      const x0 = px(s.start);
      const x1 = px(sectionEnd(s.end, D));
      g.globalAlpha = 0.16;
      g.fillStyle = groupColor.get(s.group) ?? col[QUIET];
      g.fillRect(x0, 0, Math.max(1, x1 - x0), H);
      g.globalAlpha = 0.9;
      g.fillRect(x0, H - 3 * dpr, Math.max(1, x1 - x0 - dpr), 3 * dpr);
    }
    g.globalAlpha = 1;

    // Waveform (min/max bins of the backing), centred between the captions and the colour bar, or the chord
    // lane when there is one (the canvas keeps its size: the waveform gives the lane its room).
    const lane = this.#chords.some((c) => c.name) ? this.#chords : null;
    const laneH = lane ? CHORD_LANE_PX * dpr : 0;
    const peaks = this.#peaks;
    const top = 16 * dpr;
    const bottom = 4 * dpr + laneH;
    const mid = top + (H - top - bottom) / 2;
    const amp = (H - top - bottom - 2 * dpr) / 2;
    if (peaks && peaks.min.length) {
      const n = peaks.min.length;
      const norm = peaks.peak > 0 ? 1 / peaks.peak : 1;
      g.fillStyle = col[TEXT];
      g.globalAlpha = 0.55;
      for (let c = 0; c < W; c++) {
        const b0 = Math.floor((c * n) / W);
        const b1 = Math.max(b0 + 1, Math.floor(((c + 1) * n) / W));
        let lo = Infinity;
        let hi = -Infinity;
        for (let b = b0; b < b1 && b < n; b++) {
          if (peaks.min[b] < lo) lo = peaks.min[b];
          if (peaks.max[b] > hi) hi = peaks.max[b];
        }
        if (lo === Infinity) continue;
        const y0 = mid - hi * norm * amp;
        const y1 = mid - lo * norm * amp;
        g.fillRect(c, y0, 1, Math.max(dpr * 0.5, y1 - y0));
      }
      g.globalAlpha = 1;
    } else {
      g.fillStyle = col[LINES];
      g.fillRect(0, mid - dpr / 2, W, dpr);
    }

    // Chord lane above the colour bar: a hairline under the waveform, a tick at every chord change (at least
    // 3 px apart, except before a named chord) and the names that fit; blank segments ('N', 'X') stay empty.
    // Section start lines stop at the lane, so a chord name that straddles a section start is never crossed out.
    const laneTop = H - 3 * dpr - laneH;
    if (lane) {
      const y0 = laneTop;
      const x0s = lane.map((c) => px(Math.min(Math.max(c.start, 0), D)));
      const x1s = lane.map((c) => px(Math.min(c.end, D)));
      // Tighter than the section names (2 px after the tick, 1 px before the next), so one-letter chords fit
      // one-bar segments of a 2-minute song at 1280 px.
      const capXs = x0s.map((x) => x + 2 * dpr);
      const chordRooms = lane.map((c, i) => x1s[i] - capXs[i] - dpr);
      g.font = font;
      const names = fitChordCaptions(lane, chordRooms, (t) => g.measureText(t).width);
      g.fillStyle = col[LINES];
      g.fillRect(0, y0, W, Math.max(1, Math.round(dpr)));
      const tickGap = 3 * dpr;
      let lastTick = -Infinity;
      lane.forEach((c, i) => {
        const x = Math.round(x0s[i]);
        if (x <= 0 || x >= W || (x - lastTick < tickGap && !names[i])) return;
        lastTick = x;
        g.fillRect(x, y0, Math.max(1, dpr), laneH);
      });
      g.fillStyle = col[TEXT];
      g.textBaseline = 'middle';
      names.forEach((text, i) => { if (text) g.fillText(text, capXs[i], y0 + laneH / 2 + dpr / 2); });
    }

    // Bar ticks: short for bars, full height at section starts (down to the chord lane when there is one).
    const starts = new Set(grid.sections.map((s) => s.startBar));
    g.fillStyle = col[LINES];
    const minGap = 3 * dpr;
    let lastX = -Infinity;
    for (let b = 0; b < grid.nBars; b++) {
      const x = Math.round(px(grid.barStart(b)));
      const isSection = starts.has(b);
      if (!isSection && x - lastX < minGap) continue;
      lastX = x;
      if (isSection) {
        g.fillStyle = col[TEXT];
        g.globalAlpha = 0.5;
        g.fillRect(x, 0, Math.max(1, dpr), lane ? laneTop : H);
        g.globalAlpha = 1;
        g.fillStyle = col[LINES];
      } else {
        g.fillRect(x, top - 5 * dpr, Math.max(1, dpr), 5 * dpr);
      }
    }

    // Section names: the longest deliberate form that fits, one abbreviation level per label, else
    // nothing (the full name is on the section buttons below and in the canvas's hover title).
    g.fillStyle = col[TEXT];
    g.font = font;
    g.textBaseline = 'top';
    const capX = grid.sections.map((s) => px(s.start) + 3 * dpr);
    const rooms = grid.sections.map((s, i) => px(sectionEnd(s.end, D)) - capX[i] - 3 * dpr);
    const captions = fitSectionCaptions(grid.sections, rooms, (t) => g.measureText(t).width);
    captions.forEach((text, i) => { if (text) g.fillText(text, capX[i], 2 * dpr); });

    // Loop range.
    if (this.#loop) {
      const x0 = px(this.#loop.x0);
      const x1 = px(this.#loop.x1);
      g.fillStyle = col[ACCENT];
      g.globalAlpha = 0.18;
      g.fillRect(x0, 0, Math.max(1, x1 - x0), H);
      g.globalAlpha = 1;
      g.fillRect(x0, 0, 2 * dpr, H);
      g.fillRect(x1 - 2 * dpr, 0, 2 * dpr, H);
    }

    // Queued or committed edges: dashed lines at the cut.
    if (this.#markers.length) {
      g.strokeStyle = col[ACCENT];
      g.lineWidth = 2 * dpr;
      g.setLineDash([4 * dpr, 3 * dpr]);
      for (const m of this.#markers) {
        const x = px(m.x);
        g.beginPath();
        g.moveTo(x, 0);
        g.lineTo(x, H);
        g.stroke();
      }
      g.setLineDash([]);
    }
    this.#dirty = false;
  }

  /**
   * Draw a frame: the cached layer and the playhead (or the drag position).
   * @param {{ x: number, playing: boolean }} state song position and whether it moves
   */
  draw(state) {
    this.#last = { x: state.x, playing: state.playing };
    const canvas = this.#canvas;
    const W = canvas.width;
    const H = canvas.height;
    if (!(W > 0 && H > 0)) return;
    if (this.#dirty || this.#w !== W || this.#h !== H) this.#paintLayer();
    const g = /** @type {CanvasRenderingContext2D} */ (canvas.getContext('2d'));
    g.clearRect(0, 0, W, H);
    g.drawImage(this.#layer, 0, 0);
    const D = this.#duration();
    if (!this.#grid || !(D > 0)) return;
    const dpr = this.#dpr;
    const col = this.#colors;
    const x = this.#dragX ?? state.x;
    const px = Math.round(clamp(x / D, 0, 1) * (W - 2 * dpr));
    g.fillStyle = col[ACCENT];
    g.fillRect(px, 0, 2 * dpr, H);
    if (this.#dragX !== null) {
      g.globalAlpha = 0.35;
      const pp = Math.round(clamp(state.x / D, 0, 1) * (W - 2 * dpr));
      g.fillRect(pp, 0, dpr, H);
      g.globalAlpha = 1;
    }
  }
}

/** Section end clamped to the duration. @param {number} end @param {number} D */
function sectionEnd(end, D) {
  return Math.min(end, D);
}
