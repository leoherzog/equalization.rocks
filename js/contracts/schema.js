// Hand-written validators (ARCHITECTURE.md §2.2, §4.5). Each returns a `string[]` of problems,
// `"<path>: <what is wrong>"`; an empty array means valid. Unknown extra fields are ignored so that
// later versions can add fields. Used by tests, tools/validate-json.mjs and (in debug mode) at
// module boundaries. Pure module.

import { ANALYSIS_VERSION, MANIFEST_SCHEMA, MAX_SONG_SECONDS, SAMPLE_RATE } from './constants.js';
import { SEPARATION_MODEL_IDS } from './models.js';
import { STEMS_6, isStemName, stemsForModel } from './stems.js';
import { EDGE_KINDS, EDGE_STATUS, STEM_POLICIES } from './events.js';
import { BACKENDS, FOLLOWER_STATES, LOST_CAUSES } from './messages.js';
import { INSTRUMENTS } from './instruments.js';

/** `Section.label` values; `'unknown'` marks Foote-fallback sections. */
export const SECTION_LABELS = Object.freeze(['silence', 'verse', 'chorus', 'intro', 'outro', 'inst', 'bridge', 'unknown']);
/** `Analysis.sectionsSource` values; `'truth'` only in synthetic fixtures. */
export const SECTIONS_SOURCES = Object.freeze(['linkseg', 'foote', 'truth']);
/** `Analysis.stageB` values. */
export const ANALYSIS_STAGE_B = Object.freeze(['pending', 'done', 'failed', 'skipped']);
/** `Triad.q` values. */
export const TRIAD_QUALITIES = Object.freeze(['maj', 'min', 'dim', 'aug', 'sus']);
/** Number of ChordMini classes: 12 roots × 14 qualities, then 168 'X' and 169 'N' [ANA §4.1]. */
export const CHORD_CLASSES = 170;

const SEPARATION_STATUS = Object.freeze(['none', 'running', 'done', 'failed', 'cancelled']);
const ANALYSIS_STATUS = Object.freeze(['none', 'running', 'stage-a', 'done', 'failed']);
const MANIFEST_STAGE_B = Object.freeze(['pending', 'running', 'done', 'failed', 'skipped']);
const CALIBRATION_METHODS = Object.freeze(['cable', 'acoustic', 'estimate']);
// Calibration slots per instrument (instruments round D33): guitar keeps the top-level fields.
const CALIBRATION_PARTS = Object.freeze(INSTRUMENTS.filter((i) => i !== 'guitar'));
const INPUT_CHANNELS = Object.freeze([0, 1, 'sum', null]);

// ChordMini quality order [ANA §4.1] → triad quality [ANA §4.3 triadOf].
const QUALITY_TO_TRIAD = Object.freeze(['min', 'maj', 'dim', 'aug', 'min', 'maj', 'min', 'min', 'maj', 'maj', 'dim', 'dim', 'sus', 'sus']);

/** Absolute tolerance for time equalities (seconds). */
const TOL = 1e-6;
/** At most this many entries of one array are reported individually. */
const MAX_REPORTED = 5;
const HEX64 = /^[0-9a-f]{64}$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;

/** @param {unknown} v */
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** @param {unknown} v */
function show(v) {
  if (v === undefined) return 'undefined';
  if (Array.isArray(v)) return `an array(${v.length})`;
  if (typeof v === 'number') return String(v);
  if (isObj(v)) return 'an object';
  const s = JSON.stringify(v);
  return s.length > 40 ? `${s.slice(0, 37)}...` : s;
}

/** Expected triad for a ChordMini class index, or null for X/N. @param {number} idx */
function triadOf(idx) {
  if (idx >= 168) return null;
  return { root: Math.floor(idx / 14), q: QUALITY_TO_TRIAD[idx % 14] };
}

/**
 * @typedef {{ int?: boolean, min?: number, max?: number, gt?: number, infinite?: boolean }} NumOpts
 */

class Checker {
  constructor() {
    /** @type {string[]} */
    this.problems = [];
  }

  /** @param {string} path @param {string} msg @returns {false} */
  add(path, msg) {
    this.problems.push(`${path}: ${msg}`);
    return false;
  }

  /** @param {string} path @param {unknown} v */
  obj(path, v) {
    return isObj(v) || this.add(path, `expected an object, got ${show(v)}`);
  }

  /** @param {string} path @param {unknown} v @param {NumOpts} [o] */
  num(path, v, o = {}) {
    if (typeof v !== 'number' || Number.isNaN(v)) return this.add(path, `expected a number, got ${show(v)}`);
    if (!Number.isFinite(v) && !o.infinite) return this.add(path, `expected a finite number, got ${v}`);
    if (o.int && !Number.isInteger(v)) return this.add(path, `expected an integer, got ${v}`);
    if (o.min !== undefined && v < o.min) return this.add(path, `${v} is below ${o.min}`);
    if (o.max !== undefined && v > o.max) return this.add(path, `${v} is above ${o.max}`);
    if (o.gt !== undefined && !(v > o.gt)) return this.add(path, `${v} must be greater than ${o.gt}`);
    return true;
  }

  /** @param {string} path @param {unknown} v @param {NumOpts} [o] */
  numOrNull(path, v, o) {
    return v === null || this.num(path, v, o);
  }

  /** @param {string} path @param {unknown} v @param {{ nonEmpty?: boolean, re?: RegExp, what?: string }} [o] */
  str(path, v, o = {}) {
    if (typeof v !== 'string') return this.add(path, `expected a string, got ${show(v)}`);
    if (o.nonEmpty && !v) return this.add(path, 'must not be empty');
    if (o.re && !o.re.test(v)) return this.add(path, `${show(v)} is not ${o.what ?? `matching ${o.re}`}`);
    return true;
  }

  /** @param {string} path @param {unknown} v */
  bool(path, v) {
    return typeof v === 'boolean' || this.add(path, `expected a boolean, got ${show(v)}`);
  }

  /** @param {string} path @param {unknown} v @param {readonly unknown[]} values */
  oneOf(path, v, values) {
    return values.includes(v) || this.add(path, `${show(v)} is not one of ${values.map(show).join(', ')}`);
  }

  /** @param {string} path @param {unknown} v @param {{ len?: number, minLen?: number }} [o] */
  arr(path, v, o = {}) {
    if (!Array.isArray(v)) return this.add(path, `expected an array, got ${show(v)}`);
    if (o.len !== undefined && o.len >= 0 && v.length !== o.len) return this.add(path, `expected ${o.len} entries, got ${v.length}`);
    if (o.minLen !== undefined && v.length < o.minLen) return this.add(path, `expected at least ${o.minLen} entries, got ${v.length}`);
    return true;
  }

  /**
   * Run `fn` on every entry; only the first MAX_REPORTED bad entries are reported individually.
   * @param {string} path
   * @param {unknown[]} arr
   * @param {(p: string, v: any, i: number) => void} fn
   * @returns {boolean} true when no entry had a problem
   */
  each(path, arr, fn) {
    let bad = 0;
    for (let i = 0; i < arr.length; i++) {
      const before = this.problems.length;
      fn(`${path}[${i}]`, arr[i], i);
      if (this.problems.length > before) {
        bad++;
        if (bad > MAX_REPORTED) this.problems.length = before;
      }
    }
    if (bad > MAX_REPORTED) this.add(path, `${bad - MAX_REPORTED} more invalid entries not listed`);
    return bad === 0;
  }

  /** @param {string} path @param {unknown} v @param {boolean} nullable */
  modelSha(path, v, nullable) {
    if (v === null && nullable) return true;
    if (v === 'truth') return true;
    return this.str(path, v, { re: HEX64, what: 'a lowercase hex SHA-256, or "truth"' });
  }

  /** @param {string} path @param {unknown} v */
  isoDate(path, v) {
    return this.str(path, v, { re: ISO_DATE, what: 'an ISO 8601 date-time' }) &&
      (!Number.isNaN(Date.parse(/** @type {string} */ (v))) || this.add(path, 'is not a valid date'));
  }

  /** A q value: a number ≥ 0 (Infinity allowed in memory) or null (∞ in JSON). @param {string} path @param {unknown} v */
  q(path, v) {
    return this.numOrNull(path, v, { min: 0, infinite: true });
  }
}

// =============================================================================================
// Analysis (§4.5)
// =============================================================================================

/**
 * Validate an `analysis.json` object (§4.5). Structural rules beyond types:
 * beats strictly increasing within [0, durationS] (at least 2); bars contiguous, each starting at
 * its first beat (a downbeat, beatInBar 1), the last ending at durationS and with the last beat;
 * pickupBeats = bars[0].firstBeat; sections contiguous, covering bars 0 … nBars, times equal to
 * their bars' times; per-beat and per-bar arrays have matching lengths; beatTriad = triadOf(beatChord).
 * Accepts `label: 'unknown'`, `sectionsSource: 'truth'` and `'truth'` in `inputs.models` (and in
 * `inputs.stemsModelId`). Stage-B fields may be null or absent.
 * @param {unknown} o
 * @returns {string[]}
 */
export function validateAnalysis(o) {
  const c = new Checker();
  if (!c.obj('analysis', o)) return c.problems;
  const a = /** @type {any} */ (o);

  c.oneOf('schema', a.schema, [1]);
  c.oneOf('version', a.version, [ANALYSIS_VERSION]);
  if (a.revision !== undefined) c.num('revision', a.revision, { int: true, min: 1 }); // optional (integration round 4)
  c.str('songId', a.songId, { nonEmpty: true });
  const durOk = c.num('durationS', a.durationS, { gt: 0 });
  const dur = durOk ? a.durationS : NaN;

  if (c.obj('inputs', a.inputs)) {
    c.oneOf('inputs.stemsModelId', a.inputs.stemsModelId, [...SEPARATION_MODEL_IDS, 'truth', null]);
    if (c.obj('inputs.models', a.inputs.models)) {
      const m = a.inputs.models;
      c.modelSha('inputs.models.beatthis', m.beatthis, false);
      c.modelSha('inputs.models.linkseg', m.linkseg, true);
      c.modelSha('inputs.models.chordmini', m.chordmini, true);
    }
  }

  const meter = c.oneOf('meter', a.meter, [3, 4]) ? a.meter : 4;

  // ---- beats ----
  let nBeats = -1;
  if (c.arr('beats', a.beats, { minLen: 2 })) {
    nBeats = a.beats.length;
    c.each('beats', a.beats, (p, v, i) => {
      if (!c.num(p, v, { min: 0 })) return;
      if (durOk && v > dur + TOL) c.add(p, `${v} is after durationS (${dur})`);
      const prev = a.beats[i - 1];
      if (i > 0 && typeof prev === 'number' && !(v > prev)) c.add(p, `beats must increase strictly (${prev} then ${v})`);
    });
  }
  const perBeat = { len: nBeats };
  const beatInBarOk = c.arr('beatInBar', a.beatInBar, perBeat) &&
    c.each('beatInBar', a.beatInBar, (p, v) => c.num(p, v, { int: true, min: 1, max: meter }));
  if (c.arr('beatConf', a.beatConf, perBeat)) c.each('beatConf', a.beatConf, (p, v) => c.num(p, v, { min: 0, max: 1 }));
  c.num('pickupBeats', a.pickupBeats, { int: true, min: 0 });

  // ---- bars ----
  let nBars = -1;
  const barsOk = c.arr('bars', a.bars, { minLen: 1 });
  if (barsOk) {
    nBars = a.bars.length;
    c.each('bars', a.bars, (p, b, i) => {
      if (!c.obj(p, b)) return;
      c.oneOf(`${p}.i`, b.i, [i]);
      const sOk = c.num(`${p}.start`, b.start, { min: 0 });
      const eOk = c.num(`${p}.end`, b.end);
      if (sOk && eOk && !(b.end > b.start)) c.add(p, `end (${b.end}) must be after start (${b.start})`);
      const fbOk = c.num(`${p}.firstBeat`, b.firstBeat, { int: true, min: 0, ...(nBeats > 0 ? { max: nBeats - 1 } : {}) });
      const bcOk = c.num(`${p}.beatCount`, b.beatCount, { int: true, min: 1 });
      if (fbOk && nBeats > 0) {
        const bt = a.beats[b.firstBeat];
        if (sOk && typeof bt === 'number' && Math.abs(bt - b.start) > TOL) c.add(`${p}.start`, `${b.start} must equal beats[${b.firstBeat}] (${bt})`);
        if (beatInBarOk && a.beatInBar[b.firstBeat] !== 1) c.add(`${p}.firstBeat`, `beatInBar[${b.firstBeat}] must be 1 (a downbeat), got ${a.beatInBar[b.firstBeat]}`);
        else if (beatInBarOk && bcOk) {
          // The beats of a bar are numbered 1, 2, … in order (so beatCount ≤ meter).
          for (let k = 1; k < b.beatCount && b.firstBeat + k < nBeats; k++) {
            if (a.beatInBar[b.firstBeat + k] !== k + 1) {
              c.add(`${p}.beatCount`, `beatInBar[${b.firstBeat + k}] must be ${k + 1} (beat ${k + 1} of bar ${i}), got ${a.beatInBar[b.firstBeat + k]}`);
              break;
            }
          }
        }
      }
      const next = a.bars[i + 1];
      if (i < nBars - 1) {
        if (!isObj(next)) return;
        if (eOk && typeof next.start === 'number' && Math.abs(next.start - b.end) > TOL) c.add(`${p}.end`, `${b.end} must equal bars[${i + 1}].start (${next.start})`);
        if (fbOk && bcOk && next.firstBeat !== b.firstBeat + b.beatCount) c.add(`${p}.beatCount`, `bars[${i + 1}].firstBeat (${next.firstBeat}) must equal firstBeat + beatCount (${b.firstBeat + b.beatCount})`);
      } else {
        if (eOk && durOk && Math.abs(b.end - dur) > TOL) c.add(`${p}.end`, `the last bar must end at durationS (${dur}), got ${b.end}`);
        if (fbOk && bcOk && nBeats > 0 && b.firstBeat + b.beatCount !== nBeats) c.add(`${p}.beatCount`, `the last bar must end with the last beat (firstBeat + beatCount = ${nBeats})`);
      }
    });
    if (isObj(a.bars[0]) && Number.isInteger(a.pickupBeats) && a.bars[0].firstBeat !== a.pickupBeats) {
      c.add('pickupBeats', `${a.pickupBeats} must equal bars[0].firstBeat (${a.bars[0].firstBeat})`);
    }
    // Pickup beats are the last `pickupBeats` beats of a virtual bar: meter − pickupBeats + 1, …, meter.
    if (Number.isInteger(a.pickupBeats) && a.pickupBeats > 0) {
      if (a.pickupBeats >= meter) c.add('pickupBeats', `${a.pickupBeats} must be less than the meter (${meter})`);
      else if (beatInBarOk) {
        for (let j = 0; j < a.pickupBeats && j < nBeats; j++) {
          const want = meter - a.pickupBeats + j + 1;
          if (a.beatInBar[j] !== want) {
            c.add(`beatInBar[${j}]`, `pickup beat must be ${want} (the last ${a.pickupBeats} beat(s) of a ${meter}-beat bar), got ${a.beatInBar[j]}`);
            break;
          }
        }
      }
    }
  }
  const perBar = { len: nBars };

  // ---- tempo and grid flags ----
  if (c.obj('tempo', a.tempo)) {
    c.num('tempo.songBpm', a.tempo.songBpm, { gt: 0 });
    if (c.arr('tempo.localBpm', a.tempo.localBpm, perBeat)) c.each('tempo.localBpm', a.tempo.localBpm, (p, v) => c.num(p, v, { gt: 0 }));
  }
  if (c.obj('gridFlags', a.gridFlags)) {
    const g = a.gridFlags;
    c.bool('gridFlags.uncertain', g.uncertain);
    c.num('gridFlags.fMeasure', g.fMeasure, { min: 0, max: 1 });
    c.bool('gridFlags.nearBound', g.nearBound);
    if (c.obj('gridFlags.user', g.user)) checkGridUser(c, 'gridFlags.user', g.user);
  }

  // ---- sections ----
  let nSections = -1;
  if (c.arr('sections', a.sections, { minLen: 1 })) {
    nSections = a.sections.length;
    c.each('sections', a.sections, (p, s, i) => {
      if (!c.obj(p, s)) return;
      c.oneOf(`${p}.i`, s.i, [i]);
      const sbOk = c.num(`${p}.startBar`, s.startBar, { int: true, min: 0, ...(nBars > 0 ? { max: nBars - 1 } : {}) });
      const ebOk = c.num(`${p}.endBar`, s.endBar, { int: true, min: 1, ...(nBars > 0 ? { max: nBars } : {}) });
      if (sbOk && ebOk && !(s.endBar > s.startBar)) c.add(p, `endBar (${s.endBar}) must be greater than startBar (${s.startBar})`);
      if (i === 0 && sbOk && s.startBar !== 0) c.add(`${p}.startBar`, 'the first section must start at bar 0');
      if (i === nSections - 1 && ebOk && nBars > 0 && s.endBar !== nBars) c.add(`${p}.endBar`, `the last section must end at bar ${nBars} (nBars)`);
      const prev = a.sections[i - 1];
      if (i > 0 && isObj(prev) && sbOk && prev.endBar !== s.startBar) c.add(`${p}.startBar`, `${s.startBar} must equal sections[${i - 1}].endBar (${prev.endBar})`);
      const stOk = c.num(`${p}.start`, s.start, { min: 0 });
      const enOk = c.num(`${p}.end`, s.end);
      if (stOk && enOk && !(s.end > s.start)) c.add(p, `end (${s.end}) must be after start (${s.start})`);
      if (barsOk && sbOk && stOk && isObj(a.bars[s.startBar]) && Math.abs(a.bars[s.startBar].start - s.start) > TOL) {
        c.add(`${p}.start`, `${s.start} must equal bars[${s.startBar}].start (${a.bars[s.startBar].start})`);
      }
      if (barsOk && ebOk && enOk && isObj(a.bars[s.endBar - 1]) && Math.abs(a.bars[s.endBar - 1].end - s.end) > TOL) {
        c.add(`${p}.end`, `${s.end} must equal bars[${s.endBar - 1}].end (${a.bars[s.endBar - 1].end})`);
      }
      c.oneOf(`${p}.label`, s.label, SECTION_LABELS);
      c.str(`${p}.group`, s.group, { nonEmpty: true });
      c.str(`${p}.name`, s.name, { nonEmpty: true });
    });
  }
  c.oneOf('sectionsSource', a.sectionsSource, SECTIONS_SOURCES);
  c.oneOf('stageB', a.stageB, ANALYSIS_STAGE_B);

  // ---- stage B ----
  if (a.chords != null) checkChords(c, a.chords, nBeats);
  if (a.key != null) checkKey(c, a.key);
  if (a.jump != null) checkJump(c, a.jump, nBars, nSections);
  if (a.intensity != null) checkIntensity(c, a.intensity, nBars, nBeats, perBar);
  return c.problems;
}

/** @param {Checker} c @param {string} path @param {any} u */
function checkGridUser(c, path, u) {
  c.oneOf(`${path}.meter`, u.meter, [3, 4, null]);
  c.oneOf(`${path}.tempoScale`, u.tempoScale, [1, 2, 0.5]);
  c.num(`${path}.downbeatShift`, u.downbeatShift, { int: true });
}

/** @param {Checker} c @param {any} ch @param {number} nBeats */
function checkChords(c, ch, nBeats) {
  if (!c.obj('chords', ch)) return;
  const len = { len: nBeats };
  const chordOk = c.arr('chords.beatChord', ch.beatChord, len) &&
    c.each('chords.beatChord', ch.beatChord, (p, v) => c.num(p, v, { int: true, min: 0, max: CHORD_CLASSES - 1 }));
  if (c.arr('chords.beatChordConf', ch.beatChordConf, len)) c.each('chords.beatChordConf', ch.beatChordConf, (p, v) => c.num(p, v, { min: 0, max: 1 }));
  if (c.arr('chords.beatTriad', ch.beatTriad, len)) {
    c.each('chords.beatTriad', ch.beatTriad, (p, t, j) => {
      if (t !== null) {
        if (!c.obj(p, t)) return;
        const rootOk = c.num(`${p}.root`, t.root, { int: true, min: 0, max: 11 });
        const qOk = c.oneOf(`${p}.q`, t.q, TRIAD_QUALITIES);
        if (!rootOk || !qOk) return;
      }
      if (!chordOk) return;
      const want = triadOf(ch.beatChord[j]);
      if (want === null && t !== null) c.add(p, `must be null for chord class ${ch.beatChord[j]} (X or N)`);
      else if (want !== null && (t === null || t.root !== want.root || t.q !== want.q)) {
        c.add(p, `must be {root: ${want.root}, q: '${want.q}'} for chord class ${ch.beatChord[j]}`);
      }
    });
  }
  if (c.arr('chords.segments', ch.segments)) {
    c.each('chords.segments', ch.segments, (p, s, i) => {
      if (!c.obj(p, s)) return;
      const sOk = c.num(`${p}.start`, s.start, { min: 0 });
      const eOk = c.num(`${p}.end`, s.end);
      if (sOk && eOk && !(s.end > s.start)) c.add(p, `end (${s.end}) must be after start (${s.start})`);
      c.str(`${p}.label`, s.label, { nonEmpty: true });
      const prev = ch.segments[i - 1];
      if (i > 0 && isObj(prev) && sOk && typeof prev.end === 'number' && s.start < prev.end - TOL) c.add(`${p}.start`, `overlaps the previous segment (ends ${prev.end})`);
    });
  }
}

/** @param {Checker} c @param {any} k */
function checkKey(c, k) {
  if (!c.obj('key', k)) return;
  c.num('key.tonic', k.tonic, { int: true, min: 0, max: 11 });
  c.oneOf('key.mode', k.mode, ['major', 'minor']);
  c.num('key.conf', k.conf, { min: 0 });
  if (c.obj('key.alt', k.alt)) {
    c.num('key.alt.tonic', k.alt.tonic, { int: true, min: 0, max: 11 });
    c.oneOf('key.alt.mode', k.alt.mode, ['major', 'minor']);
  }
}

/** @param {Checker} c @param {any} j @param {number} nBars @param {number} nSections */
function checkJump(c, j, nBars, nSections) {
  if (!c.obj('jump', j)) return;
  c.oneOf('jump.version', j.version, [1]);
  c.numOrNull('jump.tau', j.tau, { min: 0 });
  const barIdx = { int: true, min: 0, ...(nBars > 0 ? { max: nBars } : {}) };
  if (c.arr('jump.edges', j.edges)) {
    /** @type {Map<number, { count: number, lastQ: number }>} */
    const perCut = new Map();
    c.each('jump.edges', j.edges, (p, e) => {
      if (!c.obj(p, e)) return;
      const fOk = c.num(`${p}.from`, e.from, barIdx);
      const tOk = c.num(`${p}.to`, e.to, barIdx);
      if (fOk && tOk && Math.abs(e.from - e.to) < 2) c.add(p, `|from − to| must be at least 2 bars (${e.from} → ${e.to})`);
      c.num(`${p}.d`, e.d, { min: 0 });
      const qOk = c.num(`${p}.q`, e.q, { min: 0, max: 1 });
      if (fOk && qOk) {
        const s = perCut.get(e.from) ?? { count: 0, lastQ: -Infinity };
        s.count++;
        if (s.count === 5) c.add(p, `more than 4 edges cut at bar ${e.from}`);
        if (e.q < s.lastQ) c.add(`${p}.q`, `edges cut at bar ${e.from} must be listed best first (q ascending)`);
        s.lastQ = e.q;
        perCut.set(e.from, s);
      }
    });
  }
  const perBar = { len: nBars };
  if (c.obj('jump.vampQ', j.vampQ)) {
    for (const n of ['1', '2', '4']) {
      const path = `jump.vampQ.${n}`;
      if (c.arr(path, j.vampQ[n], perBar)) c.each(path, j.vampQ[n], (p, v) => c.q(p, v));
    }
  }
  if (c.arr('jump.againQ', j.againQ, { len: nSections })) c.each('jump.againQ', j.againQ, (p, v) => c.q(p, v));
  if (c.arr('jump.nextQ', j.nextQ, perBar)) c.each('jump.nextQ', j.nextQ, (p, v) => c.q(p, v));
  if (c.arr('jump.outQ', j.outQ, perBar)) c.each('jump.outQ', j.outQ, (p, v) => c.q(p, v));
}

/** @param {Checker} c @param {any} t @param {number} nBars @param {number} nBeats @param {{ len: number }} perBar */
function checkIntensity(c, t, nBars, nBeats, perBar) {
  if (!c.obj('intensity', t)) return;
  let nStems = -1;
  if (c.arr('intensity.stems', t.stems, { minLen: 1 })) {
    nStems = t.stems.length;
    const seen = new Set();
    c.each('intensity.stems', t.stems, (p, s) => {
      if (!isStemName(s)) c.add(p, `${show(s)} is not a stem name`);
      else if (seen.has(s)) c.add(p, `duplicate stem ${s}`);
      seen.add(s);
    });
  }
  if (c.arr('intensity.barDb', t.barDb, { len: nStems })) {
    c.each('intensity.barDb', t.barDb, (p, row) => {
      if (c.arr(p, row, perBar)) c.each(p, row, (pp, v) => c.num(pp, v));
    });
  }
  if (c.arr('intensity.drumOnsetsPerBeat', t.drumOnsetsPerBeat, { len: nBeats })) {
    c.each('intensity.drumOnsetsPerBeat', t.drumOnsetsPerBeat, (p, v) => c.num(p, v, { min: 0 }));
  }
  if (t.instrumentOnsetRate != null && c.arr('intensity.instrumentOnsetRate', t.instrumentOnsetRate, perBar)) {
    c.each('intensity.instrumentOnsetRate', t.instrumentOnsetRate, (p, v) => c.num(p, v, { min: 0 }));
  }
  if (t.instrumentActiveFrac != null && c.arr('intensity.instrumentActiveFrac', t.instrumentActiveFrac, perBar)) {
    c.each('intensity.instrumentActiveFrac', t.instrumentActiveFrac, (p, v) => c.num(p, v, { min: 0, max: 1 }));
  }
  // optional (instruments round D29): the same per-bar rates for stems other than the legacy one
  if (t.parts !== undefined && c.obj('intensity.parts', t.parts)) {
    for (const [stem, part] of Object.entries(t.parts)) {
      const p = `intensity.parts.${stem}`;
      if (!isStemName(stem)) { c.add(p, 'not a stem name'); continue; }
      if (!c.obj(p, part)) continue;
      if (c.arr(`${p}.onsetRate`, part.onsetRate, perBar)) c.each(`${p}.onsetRate`, part.onsetRate, (pp, v) => c.num(pp, v, { min: 0 }));
      if (c.arr(`${p}.activeFrac`, part.activeFrac, perBar)) c.each(`${p}.activeFrac`, part.activeFrac, (pp, v) => c.num(pp, v, { min: 0, max: 1 }));
    }
  }
}

// =============================================================================================
// Manifest (§4.5)
// =============================================================================================

/**
 * Validate a `manifest.json` object (§4.5). Beyond types: songId is a lowercase hex SHA-256;
 * durationS ≈ frames / 44100 (±1 ms) and ≤ MAX_SONG_SECONDS; a `done` separation names its model,
 * SHA-256, backend and stems (each a stem of that model); analysis.dir = `analysis/a<version>`.
 * @param {unknown} o
 * @returns {string[]}
 */
export function validateManifest(o) {
  const c = new Checker();
  if (!c.obj('manifest', o)) return c.problems;
  const m = /** @type {any} */ (o);

  c.oneOf('schema', m.schema, [MANIFEST_SCHEMA]);
  c.str('songId', m.songId, { re: HEX64, what: 'a lowercase hex SHA-256' });
  c.str('title', m.title);
  c.str('fileName', m.fileName);
  c.num('fileSize', m.fileSize, { int: true, min: 0 });
  c.str('fileType', m.fileType);
  c.isoDate('createdAt', m.createdAt);
  c.isoDate('updatedAt', m.updatedAt);
  const durOk = c.num('durationS', m.durationS, { gt: 0, max: MAX_SONG_SECONDS });
  const framesOk = c.num('frames', m.frames, { int: true, min: 1 });
  c.oneOf('sampleRate', m.sampleRate, [SAMPLE_RATE]);
  if (durOk && framesOk && Math.abs(m.durationS - m.frames / SAMPLE_RATE) > 1e-3) {
    c.add('durationS', `${m.durationS} does not match frames / ${SAMPLE_RATE} (${m.frames / SAMPLE_RATE})`);
  }
  if (c.obj('source', m.source)) {
    c.num('source.sampleRate', m.source.sampleRate, { gt: 0 });
    c.num('source.channels', m.source.channels, { int: true, min: 1 });
  }
  if (c.obj('mix', m.mix)) c.str('mix.file', m.mix.file, { nonEmpty: true });

  // ---- separation ----
  if (c.obj('separation', m.separation)) {
    const s = m.separation;
    const statusOk = c.oneOf('separation.status', s.status, SEPARATION_STATUS);
    const modelOk = c.oneOf('separation.modelId', s.modelId, [...SEPARATION_MODEL_IDS, null]);
    if (s.modelSha256 !== null) c.str('separation.modelSha256', s.modelSha256, { re: HEX64, what: 'a lowercase hex SHA-256' });
    c.oneOf('separation.backend', s.backend, [...BACKENDS, null]);
    if (c.arr('separation.stems', s.stems)) {
      const allowed = modelOk && s.modelId ? stemsForModel(s.modelId) : STEMS_6;
      const seen = new Set();
      c.each('separation.stems', s.stems, (p, st) => {
        if (!c.obj(p, st)) return;
        if (c.oneOf(`${p}.name`, st.name, allowed)) {
          if (seen.has(st.name)) c.add(`${p}.name`, `duplicate stem ${st.name}`);
          seen.add(st.name);
        }
        c.str(`${p}.file`, st.file, { nonEmpty: true });
      });
    }
    const sdOk = c.num('separation.segmentsDone', s.segmentsDone, { int: true, min: 0 });
    const sgOk = c.num('separation.segments', s.segments, { int: true, min: 0 });
    if (sdOk && sgOk && s.segmentsDone > s.segments) c.add('separation.segmentsDone', `${s.segmentsDone} exceeds segments (${s.segments})`);
    c.numOrNull('separation.seconds', s.seconds, { min: 0 });
    c.numOrNull('separation.rtf', s.rtf, { min: 0 });
    if (s.error !== undefined) c.str('separation.error', s.error);
    if (statusOk && s.status === 'done') {
      if (s.modelId === null) c.add('separation.modelId', 'required when status is done');
      if (s.modelSha256 === null) c.add('separation.modelSha256', 'required when status is done');
      if (s.backend === null) c.add('separation.backend', 'required when status is done');
      if (Array.isArray(s.stems) && !s.stems.length) c.add('separation.stems', 'required when status is done');
    }
  }

  // ---- analysis ----
  if (c.obj('analysis', m.analysis)) {
    const an = m.analysis;
    c.oneOf('analysis.status', an.status, ANALYSIS_STATUS);
    const vOk = c.oneOf('analysis.version', an.version, [ANALYSIS_VERSION]);
    if (c.str('analysis.dir', an.dir, { nonEmpty: true }) && vOk && an.dir !== `analysis/a${an.version}`) {
      c.add('analysis.dir', `${show(an.dir)} must be "analysis/a${an.version}"`);
    }
    c.oneOf('analysis.stageB', an.stageB, MANIFEST_STAGE_B);
    if (an.error !== undefined) c.str('analysis.error', an.error);
  }

  // ---- follower references ----
  if (c.arr('followerRefs', m.followerRefs)) {
    c.each('followerRefs', m.followerRefs, (p, r) => {
      if (!c.obj(p, r)) return;
      c.oneOf(`${p}.sr`, r.sr, [SAMPLE_RATE]);
      c.num(`${p}.featureVersion`, r.featureVersion, { int: true, min: 1 });
      const modelOk = c.oneOf(`${p}.modelId`, r.modelId, SEPARATION_MODEL_IDS);
      c.str(`${p}.file`, r.file, { nonEmpty: true });
      // optional (instruments round D27): absent = the legacy stem
      if (r.stem !== undefined) c.oneOf(`${p}.stem`, r.stem, modelOk ? stemsForModel(r.modelId) : STEMS_6);
    });
  }

  // ---- user ----
  if (c.obj('user', m.user)) {
    const u = m.user;
    checkGridUser(c, 'user', u);
    c.num('user.tempoPct', u.tempoPct, { min: 50, max: 150 });
    if (u.mix !== null && c.obj('user.mix', u.mix)) {
      for (const [stem, v] of Object.entries(u.mix)) {
        const p = `user.mix.${stem}`;
        if (!isStemName(stem)) { c.add(p, 'not a stem name'); continue; }
        if (!c.obj(p, v)) continue;
        c.bool(`${p}.mute`, v.mute);
        c.bool(`${p}.solo`, v.solo);
        c.num(`${p}.volDb`, v.volDb);
      }
    }
    c.num('user.lastX', u.lastX, { min: 0 });
    if (u.countIn !== null && c.obj('user.countIn', u.countIn)) {
      c.bool('user.countIn.enabled', u.countIn.enabled);
      c.oneOf('user.countIn.bars', u.countIn.bars, [1, 2]);
    }
    // optional (instruments round D32): the player's stem when the mix was saved; absent = the legacy stem.
    // Any stem name, like the user.mix keys, not only the current model's: a re-import may separate the song
    // again with another model and keeps `user`, and that separation patch must still validate.
    if (u.mixPart !== undefined) c.oneOf('user.mixPart', u.mixPart, STEMS_6);
  }
  return c.problems;
}

// =============================================================================================
// Follower update, jump edge, calibration (§2.3)
// =============================================================================================

/**
 * Validate a `FollowerUpdate` (§2.3, [GF §4.5]). `levelDb` may be -Infinity (digital silence).
 * @param {unknown} o
 * @returns {string[]}
 */
export function validateFollowerUpdate(o) {
  const c = new Checker();
  if (!c.obj('update', o)) return c.problems;
  const u = /** @type {any} */ (o);
  c.num('frame', u.frame, { int: true, min: 0 });
  c.num('tCap', u.tCap);
  c.num('refFrame', u.refFrame, { int: true, min: 0 });
  c.num('refSec', u.refSec, { min: 0 });
  c.num('arrSec', u.arrSec);
  c.num('epoch', u.epoch, { int: true, min: 0 });
  c.num('remapSec', u.remapSec);
  c.oneOf('state', u.state, FOLLOWER_STATES);
  c.oneOf('lostCause', u.lostCause, [...LOST_CAUSES, null]);
  c.num('conf', u.conf, { min: 0, max: 1 });
  c.numOrNull('kappaMeas', u.kappaMeas);
  if (u.levelDb !== -Infinity) c.num('levelDb', u.levelDb);
  c.bool('gateOpen', u.gateOpen);
  c.num('runId', u.runId, { int: true, min: 0 });
  return c.problems;
}

/**
 * Validate a `JumpEdge` (§2.3). `quality` may be Infinity. Committed and passed edges must carry
 * tIn ≤ tBar ≤ tOut and aCut; cancelled edges must carry a reason.
 * @param {unknown} o
 * @returns {string[]}
 */
export function validateJumpEdge(o) {
  const c = new Checker();
  if (!c.obj('edge', o)) return c.problems;
  const e = /** @type {any} */ (o);
  c.str('id', e.id, { nonEmpty: true });
  c.oneOf('kind', e.kind, EDGE_KINDS);
  c.num('cutX', e.cutX, { min: 0 });
  c.num('landX', e.landX, { min: 0 });
  c.num('xfadeS', e.xfadeS, { min: 0 });
  c.num('quality', e.quality, { min: 0, infinite: true });
  if (c.obj('stemPolicy', e.stemPolicy)) {
    for (const [stem, v] of Object.entries(e.stemPolicy)) {
      if (!isStemName(stem)) c.add(`stemPolicy.${stem}`, 'not a stem name');
      else c.oneOf(`stemPolicy.${stem}`, v, STEM_POLICIES);
    }
  }
  const statusOk = c.oneOf('status', e.status, EDGE_STATUS);
  if (e.reason !== undefined) c.str('reason', e.reason, { nonEmpty: true });
  for (const k of ['tIn', 'tOut', 'tBar', 'aCut']) if (e[k] !== undefined) c.num(k, e[k]);
  if (e.clipId !== undefined) c.str('clipId', e.clipId, { nonEmpty: true });
  if (e.runId !== undefined) c.num('runId', e.runId, { int: true, min: 0 });
  if (statusOk && (e.status === 'committed' || e.status === 'passed')) {
    for (const k of ['tIn', 'tOut', 'tBar', 'aCut']) if (e[k] === undefined) c.add(k, `required when status is ${e.status}`);
  }
  if (statusOk && e.status === 'cancelled' && e.reason === undefined) c.add('reason', 'required when status is cancelled');
  if ([e.tIn, e.tBar, e.tOut].every((v) => typeof v === 'number' && Number.isFinite(v)) && !(e.tIn <= e.tBar && e.tBar <= e.tOut)) {
    c.add('tBar', `expected tIn ≤ tBar ≤ tOut, got ${e.tIn}, ${e.tBar}, ${e.tOut}`);
  }
  return c.problems;
}

/**
 * Validate a `Calibration` (§2.3, §10.1).
 * @param {unknown} o
 * @returns {string[]}
 */
export function validateCalibration(o) {
  const c = new Checker();
  if (!c.obj('calibration', o)) return c.problems;
  const k = /** @type {any} */ (o);
  c.num('rttFrames', k.rttFrames, { min: 0 });
  c.num('rttMs', k.rttMs, { min: 0 });
  c.num('jitterMs', k.jitterMs, { min: 0 });
  c.oneOf('polarity', k.polarity, [1, -1]);
  c.num('psr', k.psr, { min: 0 });
  c.num('runs', k.runs, { int: true, min: 0 });
  c.num('sampleRate', k.sampleRate, { gt: 0 });
  c.num('renderQuantumSize', k.renderQuantumSize, { int: true, min: 1 });
  c.num('baseLatency', k.baseLatency, { min: 0 });
  c.num('outputLatency', k.outputLatency, { min: 0 });
  c.num('engineOffsetMs', k.engineOffsetMs);
  if (k.bleedG !== null && c.arr('bleedG', k.bleedG, { minLen: 1 })) c.each('bleedG', k.bleedG, (p, v) => c.num(p, v, { min: 0 }));
  c.numOrNull('noiseFloorDb', k.noiseFloorDb);
  c.bool('headphones', k.headphones);
  c.num('biasMs', k.biasMs);
  c.oneOf('loopChannel', k.loopChannel, [0, 1, null]);
  c.str('inputLabel', k.inputLabel);
  c.str('sinkId', k.sinkId);
  c.isoDate('date', k.date);
  c.oneOf('method', k.method, CALIBRATION_METHODS);
  if (k.outputLabel !== undefined) c.str('outputLabel', k.outputLabel); // optional (fix round 4, T4)
  // optional (instruments round D33): the other instruments' bleed, noise floor, bleed channel and bias
  if (k.parts !== undefined && c.obj('parts', k.parts)) {
    for (const [inst, v] of Object.entries(k.parts)) {
      const p = `parts.${inst}`;
      if (!CALIBRATION_PARTS.includes(/** @type {any} */ (inst))) { c.add(p, `not one of ${CALIBRATION_PARTS.join(', ')}`); continue; }
      if (!c.obj(p, v)) continue;
      if (v.bleedG !== null && c.arr(`${p}.bleedG`, v.bleedG, { minLen: 1 })) c.each(`${p}.bleedG`, v.bleedG, (pp, x) => c.num(pp, x, { min: 0 }));
      c.numOrNull(`${p}.noiseFloorDb`, v.noiseFloorDb);
      c.oneOf(`${p}.channel`, v.channel, INPUT_CHANNELS);
      c.num(`${p}.biasMs`, v.biasMs);
    }
  }
  return c.problems;
}

/** Validators by name, for tools/validate-json.mjs. */
export const VALIDATORS = Object.freeze({
  manifest: validateManifest,
  analysis: validateAnalysis,
  calibration: validateCalibration,
  'follower-update': validateFollowerUpdate,
  'jump-edge': validateJumpEdge,
});
