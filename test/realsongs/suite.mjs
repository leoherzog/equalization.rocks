// Real-song suite (fix round 4, T5): run one tier and judge it.
//
// For every prepared song of the tier (see songs.mjs): import it through the UI in a fresh profile (or reuse a
// saved import with `from`), then evaluate in Node: the analysis against the click, the sections, the
// separated stems against the truth stems and the follower on the live takes. Each check compares one
// measured value with one threshold from thresholds.mjs and is printed with both.
//
// Instruments round: besides the guitar (checks unchanged), every requested instrument with live takes is
// judged on its own stem: separation.<instrument>.* and follow.<instrument>.* (the drift take against
// INSTRUMENT_THRESHOLDS; orig takes are reported only). The reference of a stem other than the legacy one is
// built with the tree's own stage B from the import's stems (follow-eval.mjs instrumentReference) into the
// run's work directory.
//
// Used by tools/run-realsong-tests.mjs (command line) and by the opt-in `realsong` specs of
// tools/run-browser-tests.mjs (`--realsongs`).

import fs from 'node:fs';
import path from 'node:path';
import { INSTRUMENT_REPORT_ONLY, THRESHOLDS, threshold } from './thresholds.mjs';
import { discoverSongs, INSTRUMENTS, liveTakeFiles, realsongsDir, REPO_ROOT, runId, structureReference, truthBeatPeriod, truthBpm, workDir } from './songs.mjs';
import { beatMetrics, sectionMetrics } from './analysis-eval.mjs';
import { evaluateSeparation } from './separation-eval.mjs';
import { followTake, instrumentReference, loadFollower } from './follow-eval.mjs';
import { importThroughUi } from './ui-import.mjs';
import { instrumentStem } from '../../js/contracts/stems.js';
import { partPresence } from '../../js/contracts/instruments.js';

/**
 * @typedef {{ id: string, title: string, ok: boolean|null, measured: string, threshold: string, note?: string }} Check
 *   `ok` null = reported only (no threshold for this tier, or the input for it is missing)
 */

/** @param {number} v @param {number} [d] */
const fx = (v, d = 4) => (Number.isFinite(v) ? String(+v.toFixed(d)) : String(v));
/** @param {number} v */
const pct = (v) => (Number.isFinite(v) ? `${(100 * v).toFixed(1)} %` : String(v));
/** @param {number} v */
const dB = (v) => `${fx(v, 2)} dB`;

/**
 * Collects checks (exported for the suite's own tests).
 * @param {'excerpt'|'full'} tier
 */
export function checker(tier) {
  /** @type {Check[]} */
  const list = [];
  /**
   * @param {number|null} th
   * @param {string} id @param {string} title @param {number} value @param {'>='|'<='} op
   * @param {(v: number) => string} show @param {string|undefined} note
   */
  const push = (th, id, title, value, op, show, note) => {
    const ok = th === null ? null : Number.isFinite(value) && (op === '>=' ? value >= th : value <= th);
    list.push({ id, title, ok, measured: show(value), threshold: th === null ? 'reported' : `${op === '>=' ? '≥' : '≤'} ${show(th)}`, note });
  };
  return {
    list,
    /**
     * A numeric check against THRESHOLDS[key] for this tier.
     * @param {string} id
     * @param {string} title
     * @param {keyof typeof THRESHOLDS} key
     * @param {number} value
     * @param {'>='|'<='} op
     * @param {(v: number) => string} [show]
     * @param {string} [note]
     */
    num(id, title, key, value, op, show = (v) => fx(v), note) {
      push(threshold(key, tier), id, title, value, op, show, note);
    },
    /**
     * A numeric check against INSTRUMENT_THRESHOLDS[instrument][key] for this tier; a null threshold reports
     * the value with the instrument's report-only reason.
     * @param {import('../../js/contracts/types.js').Instrument} instrument
     * @param {string} id
     * @param {string} title
     * @param {string} key
     * @param {number} value
     * @param {'>='|'<='} op
     * @param {(v: number) => string} [show]
     */
    numFor(instrument, id, title, key, value, op, show = (v) => fx(v)) {
      const th = threshold(key, tier, instrument);
      push(th, id, title, value, op, show, th === null ? /** @type {Record<string, string>} */ (INSTRUMENT_REPORT_ONLY)[instrument] : undefined);
    },
    /** A value that is reported only. @param {string} id @param {string} title @param {string} measured @param {string} [note] */
    report(id, title, measured, note) {
      list.push({ id, title, ok: null, measured, threshold: 'reported', note });
    },
    /**
     * A yes/no or exact-text check.
     * @param {string} id
     * @param {string} title
     * @param {boolean} ok
     * @param {string} measured
     * @param {string} expected
     * @param {string} [note]
     */
    is(id, title, ok, measured, expected, note) {
      list.push({ id, title, ok: Boolean(ok), measured, threshold: expected, note });
    },
    /** A check that could not run. @param {string} id @param {string} title @param {string} why */
    missing(id, title, why) {
      list.push({ id, title, ok: null, measured: '—', threshold: 'not run', note: why });
    },
    /** A check whose input is broken: it fails. @param {string} id @param {string} title @param {string} why */
    fail(id, title, why) {
      list.push({ id, title, ok: false, measured: '—', threshold: 'required', note: why });
    },
  };
}

/** Normalise readout text for comparison (any whitespace, including narrow no-break spaces, as one space). @param {string|null} s */
const norm = (s) => String(s ?? '').replace(/[\s  ]+/g, ' ').trim();

/** @param {string} dir */
function readDump(dir) {
  const rd = (/** @type {string} */ n, /** @type {any} */ T) => {
    const b = fs.readFileSync(path.join(dir, n));
    return new T(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
  };
  const { N } = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
  return { bt: rd('bt.f64', Float64Array), bound: rd('bound.f32', Float32Array), label: rd('label.f32', Float32Array), apred: rd('apred.f32', Float32Array), N };
}

/**
 * Refuses a requested instruments list that is empty (it would judge no separation or follower check and
 * pass) or names something other than an instrument, as the command line's --instrument does.
 * @param {string[]} requested
 */
function checkInstruments(requested) {
  if (!requested.length) throw new RangeError('instruments: at least one instrument');
  for (const i of requested) if (!INSTRUMENTS.includes(/** @type {any} */ (i))) throw new RangeError(`not an instrument: ${i} (one of ${INSTRUMENTS.join(', ')})`);
}

/**
 * The instruments a run judges for a song: the requested ones in INSTRUMENTS order, or by default the guitar
 * plus every instrument the song has live takes for. An empty or unknown request throws RangeError.
 * @param {import('./songs.mjs').RealSong} song
 * @param {string[]|null} [requested]
 * @returns {import('../../js/contracts/types.js').Instrument[]}
 */
export function instrumentsFor(song, requested = null) {
  if (requested) {
    checkInstruments(requested);
    return INSTRUMENTS.filter((i) => requested.includes(i));
  }
  return INSTRUMENTS.filter((i) => i === 'guitar' || (song.instrumentTakes?.[/** @type {'bass'} */ (i)]?.length ?? 0) > 0);
}

/**
 * The separation checks of an instrument other than the guitar from evaluateSeparation({…, instrument}): its
 * stem's SDR, its truth in the separated other stem (not run when its stem is the other stem) and what is
 * left of it with "your part" muted, against INSTRUMENT_THRESHOLDS. The sum of the stems against the mix is
 * the same for every instrument, so only the first instrument judged adds it (`withSumVsMix`).
 * @param {ReturnType<typeof checker>} c
 * @param {import('../../js/contracts/types.js').Instrument} inst
 * @param {any} sep
 * @param {boolean} withSumVsMix
 */
export function instrumentSeparationChecks(c, inst, sep, withSumVsMix) {
  c.numFor(inst, `separation.${inst}.sdr`, `${sep.instrumentStem} stem SDR against the ${inst} truth`, 'sdrDb', sep.stems[inst].sdrDb, '>=', dB);
  if (sep.instrumentInOtherDb !== null) {
    c.numFor(inst, `separation.${inst}.inOther`, `${inst} truth in the separated other stem`, 'inOtherDb', sep.instrumentInOtherDb, '<=', dB);
  } else c.missing(`separation.${inst}.inOther`, `${inst} in the other stem`, `the ${sep.instrumentStem} stem is the other stem (4-stem model)`);
  c.numFor(inst, `separation.${inst}.leftover`, `${inst} left with "your part" (${sep.instrumentStem}) muted`, 'leftoverDb', sep.leftoverInstrumentDb, '<=', dB);
  if (withSumVsMix) c.num('separation.sumVsMix', 'sum of the separated stems against the mix (SDR)', 'sumVsMixDb', sep.sumVsMixDb, '>=', dB);
}

/**
 * The follower checks of an instrument other than the guitar from followTake's result per take: the take with
 * drift against INSTRUMENT_THRESHOLDS, every other take reported only.
 * @param {ReturnType<typeof checker>} c
 * @param {import('../../js/contracts/types.js').Instrument} inst
 * @param {Record<string, any>} takes followTake's result per take name, `drift` among them
 * @param {{ stem: string|null, profile: string }} reference the stem and profile of the reference (printed)
 */
export function instrumentFollowChecks(c, inst, takes, reference) {
  const d = takes.drift;
  const ref = `reference: ${reference.stem} stem, ${reference.profile} profile`;
  c.numFor(inst, `follow.${inst}.drift100`, `${inst} take with drift: gate-open frames within 100 ms (${ref})`, 'driftWithin100ms', d.within100ms, '>=', pct);
  c.numFor(inst, `follow.${inst}.driftClick`, `${inst} take with drift: within one click`, 'driftWithinClick', d.withinClick, '>=', pct);
  c.numFor(inst, `follow.${inst}.driftMedian`, `${inst} take with drift: median error`, 'driftMedianMs', d.medianMs, '<=', (v) => `${fx(v, 1)} ms`);
  c.numFor(inst, `follow.${inst}.driftEpisode`, `${inst} take with drift: longest TRACK stretch a click off`, 'driftLongestOffClickS', d.longestOffClickS, '<=', (v) => `${fx(v, 2)} s`);
  for (const take of Object.keys(takes).filter((t) => t !== 'drift')) {
    const o = takes[take];
    c.report(`follow.${inst}.${take}`, `${inst} ${take} take (reported only: on a take at the song's own timing a LOST follower looks right)`,
      `${pct(o.within100ms)} within 100 ms, ${pct(o.withinClick)} within a click, median ${fx(o.medianMs, 1)} ms, longest off ${fx(o.longestOffClickS, 2)} s`);
  }
}

/**
 * Judge one song's import directory (manifest.json, analysis.json, stems/*.s16, follower-*.bin, linkseg/,
 * ui.json when the UI ran).
 * @param {{ song: import('./songs.mjs').RealSong, tier: 'excerpt'|'full', importDir: string, ui: any|null,
 *   uiWhy?: string, codeRoot: string, log: (s: string) => void,
 *   instruments?: import('../../js/contracts/types.js').Instrument[], refDir?: string|null }} p
 *   `instruments`: whose separation and follower checks run (default the guitar's alone); `refDir`: where the
 *   references of stems other than the legacy one are built (needed when such an instrument is judged)
 */
export async function judgeSong({ song, tier, importDir, ui, uiWhy = 'the UI did not run', codeRoot, log, instruments = ['guitar'], refDir = null }) {
  const c = checker(tier);
  /** @type {Record<string, any>} */
  const metrics = {};
  const bpm = truthBpm(song.truth);
  const clickS = truthBeatPeriod(song.truth);
  metrics.truth = { clickBpm: bpm, durationS: song.truth.durationS ?? null, takes: song.takes };

  // ---- UI
  if (ui) {
    metrics.ui = ui;
    c.is('ui.ready', 'import through #song-file announces "Ready to play"', ui.ready, ui.ready ? `after ${fx(ui.importS, 1)} s` : `not ready (${JSON.stringify(ui.failure ?? ui.error ?? null).slice(0, 160)})`, `within ${threshold('importTimeoutS', tier)} s`);
    if (ui.ready && ui.error) c.fail('ui.run', 'the UI steps after the import', ui.error);
    if (ui.ready) {
      const y = ui.yourPart ?? {};
      c.is('ui.yourPart', `${y.stem ?? 'instrument'} row first, muted, marked "your part" (store and engine agree)`,
        y.exists && y.muted === true && /your part/.test(y.mark ?? '') && y.firstRow && y.store?.mute === true && y.engine?.mute === true,
        `first ${y.firstRow}, muted ${y.muted}, mark ${JSON.stringify(y.mark)}, store ${y.store?.mute}, engine ${y.engine?.mute}`, 'first, muted, "your part"');
      const want = `${Math.round(bpm)} BPM`;
      c.is('ui.headerBpm', 'Play header shows the click tempo', new RegExp(`(^|\\D)${Math.round(bpm)} BPM\\b`).test(norm(ui.header)), JSON.stringify(norm(ui.header)), `contains "${want}"`);
      const p = Number(ui.tempoPct);
      const wantReduced = `${p}% · ${Math.round((bpm * p) / 100)} BPM`;
      c.is('ui.readoutReduced', `tempo readout at ${p} %`, norm(ui.readoutReduced).replace(/(\d)\s+%/, '$1%') === wantReduced, JSON.stringify(norm(ui.readoutReduced)), `"${wantReduced}"`);
      const want100 = `100% · ${Math.round(bpm)} BPM`;
      c.is('ui.readout100', 'tempo readout at 100 %', norm(ui.readout100).replace(/(\d)\s+%/, '$1%') === want100, JSON.stringify(norm(ui.readout100)), `"${want100}"`);
    }
    c.num('ui.console', 'console messages of error level', 'consoleErrors', (ui.console ?? []).length, '<=', (v) => String(v),
      (ui.console ?? []).length ? ui.console.slice(0, 3).join(' | ') : undefined);
  } else {
    for (const [id, t] of [['ui.ready', 'import through #song-file'], ['ui.yourPart', 'your part muted'], ['ui.headerBpm', 'Play header tempo'], ['ui.readoutReduced', 'tempo readout at the reduced tempo'], ['ui.readout100', 'tempo readout at 100 %'], ['ui.console', 'console errors']]) c.missing(id, t, uiWhy);
  }
  if (ui && !ui.ready) {
    c.missing('analysis+', 'analysis, sections, separation and follower checks', 'the import did not finish');
    return { checks: c.list, metrics };
  }

  const manifestFile = path.join(importDir, 'manifest.json');
  const analysisFile = path.join(importDir, 'analysis.json');
  if (!fs.existsSync(manifestFile) || !fs.existsSync(analysisFile)) {
    c.fail('import.files', 'manifest.json and analysis.json of the import', `missing in ${importDir}`);
    return { checks: c.list, metrics };
  }
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  const analysis = JSON.parse(fs.readFileSync(analysisFile, 'utf8'));
  metrics.import = { songId: manifest.songId, modelId: manifest.separation?.modelId, backend: manifest.separation?.backend, rtf: manifest.separation?.rtf, frames: manifest.frames };
  if (manifest.songId !== song.truth.songId) c.fail('import.song', 'the import is this song', `songId ${manifest.songId} ≠ the truth's ${song.truth.songId}`);

  // ---- analysis
  const bm = beatMetrics(analysis, song.truth);
  metrics.beats = bm;
  c.num('analysis.beatF', 'beat F-measure against the click (±70 ms, click span)', 'beatF', bm.beatF, '>=');
  c.num('analysis.songBpm', `song tempo ${fx(bm.songBpm, 3)} BPM against the click's ${fx(bpm, 3)} (error %)`, 'songBpmErrPct', bm.songBpmErrPct, '<=', (v) => `${fx(v, 4)} %`);
  c.num('analysis.downbeats', `downbeats on one click phase (phases mod ${bm.meter}: ${bm.downbeatPhases.join('/')})`, 'downbeatPhaseShare', bm.downbeatPhaseShare, '>=', pct);

  // ---- sections
  const dumpDir = path.join(importDir, 'linkseg');
  const dump = fs.existsSync(path.join(dumpDir, 'meta.json')) ? readDump(dumpDir) : null;
  const reference = structureReference(song);
  const sm = sectionMetrics(analysis, dump, reference);
  metrics.sections = sm;
  c.num('sections.count', `sections (${sm.list.map((/** @type {any} */ s) => s.name).join(', ')})`, 'maxSections', sm.count, '<=', (v) => String(v));
  if (dump) {
    c.is('sections.evidence', 'LinkSeg outputs on the import\'s beats give the stored sections', sm.reproducible,
      `${sm.dumpMatchesBeats ? 'same beats' : 'other beats'}, rebuilt ${sm.rebuiltCount} vs stored ${sm.count}`, 'identical');
    c.num('sections.weakSameLabel', `same-label neighbours across a weak boundary (${sm.sameLabel.map((/** @type {any} */ b) => `${fx(b.t, 2)} s act ${fx(b.act, 3)} P ${fx(b.sameSegment, 3)}${b.weak ? ' weak' : ''}`).join('; ') || 'none'})`,
      'weakSameLabel', sm.weakSameLabel, '<=', (v) => String(v));
  } else {
    c.fail('sections.evidence', 'LinkSeg outputs of the import', `no ${dumpDir}`);
  }
  // A reference check this tier asserts fails when its input is missing (integration round 4: it used to be
  // reported as "not run" while the tier still passed); a tier that only reports it says "not run".
  const noInput = (/** @type {string} */ id, /** @type {string} */ title, /** @type {keyof typeof THRESHOLDS} */ key, /** @type {string} */ why) => {
    if (threshold(key, tier) === null) c.missing(id, title, why);
    else c.fail(id, title, why);
  };
  if (reference && Number.isFinite(sm.nearChangeShare)) {
    c.num('sections.nearChange', `boundaries within one bar of an arrangement change (${sm.boundariesNearChange}/${sm.boundaries})`, 'nearChangeShare', sm.nearChangeShare, '>=', (v) => fx(v, 3));
  } else noInput('sections.nearChange', 'boundaries near arrangement changes', 'nearChangeShare', 'no structure-reference.json with arrangementChanges next to the song');
  if (reference && Number.isFinite(sm.optimumShortfall)) {
    c.num('sections.optimum', `good boundaries kept ${sm.keptGood}/${sm.goodBefore}, the label-preserving optimum for ${sm.count} sections ${sm.optimumGood} (shortfall)`, 'optimumShortfall', sm.optimumShortfall, '<=', (v) => String(v));
  } else noInput('sections.optimum', 'kept boundaries are the label-preserving optimum', 'optimumShortfall', dump ? 'no structure-reference.json with arrangementChanges next to the song, or the LinkSeg evidence does not reproduce the sections' : 'no LinkSeg outputs of the import');
  if (reference && Number.isFinite(sm.firstChorusRefS)) {
    c.num('sections.firstChorus', `first chorus at ${sm.firstChorusS === null ? 'none' : `${fx(sm.firstChorusS, 2)} s`} against ${fx(sm.firstChorusRefS, 2)} s (bars off)`, 'firstChorusBars', sm.firstChorusErrBars, '<=', (v) => fx(v, 3));
  } else noInput('sections.firstChorus', 'first chorus', 'firstChorusBars', 'no structure-reference.json with firstChorusS next to the song');

  const modelId = manifest.separation?.modelId;
  const errText = (/** @type {any} */ e) => String(/** @type {Error} */ (e)?.message ?? e);
  const others = instruments.filter((i) => i !== 'guitar');
  if (others.length && !refDir) throw new Error('judgeSong: refDir is needed to judge instruments other than the guitar');
  /** @type {Awaited<ReturnType<typeof loadFollower>>|null} */
  let followerMod = null;
  const follower = async () => (followerMod ??= await loadFollower(codeRoot));

  // ---- separation
  const stemsDir = path.join(importDir, 'stems');
  // The sum of the separated stems is the same for every instrument: judged once, with the guitar when it is
  // judged, else with the first instrument whose separation was evaluated.
  let sumVsMixJudged = false;
  if (instruments.includes('guitar')) {
    /** @type {any} */
    let sep = null;
    if (fs.existsSync(stemsDir) && manifest.separation?.modelId) {
      try {
        const t0 = Date.now();
        sep = evaluateSeparation({ songDir: song.dir, truth: song.truth, stemsDir, modelId: manifest.separation.modelId, log });
        log(`separation evaluated in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
      } catch (e) {
        c.fail('separation', 'separated stems against the truth stems', String(/** @type {Error} */ (e)?.message ?? e));
      }
    } else c.fail('separation', 'separated stems', `no ${stemsDir}`);
    if (sep) {
      metrics.separation = sep;
      const inst = sep.instrumentStem;
      c.num('separation.instrumentSdr', `${inst} stem SDR against the ${sep.instrumentTruth} truth`, 'instrumentSdrDb', sep.stems[sep.instrumentTruth].sdrDb, '>=', (v) => `${fx(v, 2)} dB`);
      if (sep.instrumentInOtherDb !== null) {
        c.num('separation.instrumentInOther', `${sep.instrumentTruth} truth in the separated other stem`, 'instrumentInOtherDb', sep.instrumentInOtherDb, '<=', (v) => `${fx(v, 2)} dB`);
      } else c.missing('separation.instrumentInOther', 'instrument in the other stem', `the ${inst} stem is the other stem (4-stem model)`);
      c.num('separation.leftover', `${sep.instrumentTruth} left with "your part" (${inst}) muted`, 'leftoverInstrumentDb', sep.leftoverInstrumentDb, '<=', (v) => `${fx(v, 2)} dB`);
      c.num('separation.sumVsMix', 'sum of the separated stems against the mix (SDR)', 'sumVsMixDb', sep.sumVsMixDb, '>=', (v) => `${fx(v, 2)} dB`);
    }
    sumVsMixJudged = true;

    // ---- follower: the guitar's reference is the legacy stem's, the one the import wrote
    /** @type {string|null} */
    let refFile = null;
    let refWhy = '';
    try {
      const mod = await follower();
      refFile = await instrumentReference(mod, { importDir, analysis, manifest, stem: mod.legacyRefStem(/** @type {string} */ (modelId)), outDir: /** @type {string} */ (refDir) });
    } catch (e) {
      refWhy = errText(e);
    }
    if (!refFile) c.fail('follow', 'follower reference', refWhy);
    else if (!song.takes.includes('drift') || !song.takes.includes('part-drift')) {
      c.missing('follow', 'follower on the live takes', 'the song has no live-guitar-{drift,part-drift}.wav');
    } else {
      const refName = path.basename(refFile);
      /** @type {Record<string, any>} */
      const takes = {};
      let followed = true;
      try {
        const mod = await follower();
        for (const take of song.takes) {
          const t0 = Date.now();
          const f = liveTakeFiles('guitar', take);
          takes[take] = followTake(mod, {
            refFile, analysis,
            liveFile: path.join(song.dir, f.wav), truthFile: path.join(song.dir, f.truth), clickS,
          });
          log(`follower ${take}: ${pct(takes[take].withinClick)} within a click, median ${fx(takes[take].medianMs, 1)} ms (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
        }
      } catch (e) {
        c.fail('follow', 'the follower on the live takes', errText(e));
        followed = false;
      }
      if (followed) {
        metrics.follow = { reference: refName, codeRoot, takes };
        const w = takes.drift;
        const p = takes['part-drift'];
        c.num('follow.wholeDrift100', 'whole stem with drift: gate-open frames within 100 ms', 'wholeDriftWithin100ms', w.within100ms, '>=', pct);
        c.num('follow.wholeDriftMedian', 'whole stem with drift: median error', 'wholeDriftMedianMs', w.medianMs, '<=', (v) => `${fx(v, 1)} ms`);
        c.num('follow.partDriftClick', 'one part with drift: within one click', 'partDriftWithinClick', p.withinClick, '>=', pct);
        c.num('follow.partDriftEpisode', 'one part with drift: longest TRACK stretch a click off', 'partDriftLongestOffClickS', p.longestOffClickS, '<=', (v) => `${fx(v, 2)} s`);
      }
    }
  }

  // ---- every other instrument: its stem's separation, then the follower on its own takes
  if (others.length) metrics.instruments = {};
  for (const inst of others) {
    // A broken input fails where the instrument has thresholds, and is reported where it is report-only.
    const broken = (/** @type {string} */ id, /** @type {string} */ title, /** @type {string} */ key, /** @type {string} */ why) => {
      if (threshold(key, tier, inst) === null) c.missing(id, title, why);
      else c.fail(id, title, why);
    };
    const takeNames = song.instrumentTakes?.[/** @type {'bass'} */ (inst)] ?? [];
    // The instrument's stem in the import's model. No model, or one stems.js does not know (instrumentStem
    // throws), breaks both of the instrument's checks, as it breaks the guitar's, and the run goes on: the
    // other instruments are still judged and results.json is still written.
    /** @type {import('../../js/contracts/types.js').StemName} */
    let stem;
    try {
      if (!modelId) throw new Error('manifest.json names no separation model');
      stem = instrumentStem(/** @type {any} */ (modelId), inst);
    } catch (e) {
      metrics.instruments[inst] = { stem: null, takes: takeNames };
      broken(`separation.${inst}`, `${inst}: separated stems against the truth stems`, 'sdrDb', errText(e));
      broken(`follow.${inst}`, `${inst}: the follower on the live takes`, 'driftWithin100ms', errText(e));
      continue;
    }
    /** @type {Record<string, any>} */
    const m = { stem, takes: takeNames };
    metrics.instruments[inst] = m;
    if (analysis.intensity) m.presence = partPresence(analysis.intensity, stem);

    /** @type {any} */
    let sep = null;
    if (fs.existsSync(stemsDir)) {
      try {
        const t0 = Date.now();
        sep = evaluateSeparation({ songDir: song.dir, truth: song.truth, stemsDir, modelId, instrument: inst, log });
        log(`${inst}: separation evaluated in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
      } catch (e) {
        broken(`separation.${inst}`, `${inst}: separated stems against the truth stems`, 'sdrDb', errText(e));
      }
    } else broken(`separation.${inst}`, `${inst}: separated stems`, 'sdrDb', `no ${stemsDir}`);
    if (sep) {
      m.separation = sep;
      instrumentSeparationChecks(c, inst, sep, !sumVsMixJudged);
      sumVsMixJudged = true;
    }

    // Report-only parts say how much of the part its stem holds (part-missing below 10 % of bars).
    if (threshold('driftWithin100ms', tier, inst) === null && m.presence) {
      const pr = m.presence;
      c.report(`follow.${inst}.presence`, `${inst} part in the ${stem} stem: non-silent bars where the stem is within 30 dB of the loudest`,
        pr.share === null ? 'unknown' : `${pct(pr.share)} of bars (${pr.present ? 'present' : 'absent: part-missing'})`, /** @type {Record<string, string>} */ (INSTRUMENT_REPORT_ONLY)[inst]);
    }
    if (!takeNames.includes('drift')) {
      c.missing(`follow.${inst}`, `${inst}: follower on the live takes`, `the song has no ${liveTakeFiles(inst, 'drift').wav}`);
      continue;
    }
    /** @type {Record<string, any>} */
    const takes = {};
    try {
      const mod = await follower();
      let t0 = Date.now();
      const refFile = await instrumentReference(mod, { importDir, analysis, manifest, stem, outDir: path.join(/** @type {string} */ (refDir), inst) });
      const meta = mod.decodeRef(fs.readFileSync(refFile)).meta;
      m.reference = { file: path.basename(refFile), stem: meta?.stem ?? null, profile: meta?.profile?.id ?? 'default' };
      log(`${inst}: follower reference ${m.reference.file} (stem ${m.reference.stem}, profile ${m.reference.profile}) in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
      for (const take of takeNames) {
        t0 = Date.now();
        const f = liveTakeFiles(inst, take);
        takes[take] = followTake(mod, { refFile, analysis, liveFile: path.join(song.dir, f.wav), truthFile: path.join(song.dir, f.truth), clickS });
        log(`follower ${inst} ${take}: ${pct(takes[take].within100ms)} within 100 ms, ${pct(takes[take].withinClick)} within a click, median ${fx(takes[take].medianMs, 1)} ms (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
      }
    } catch (e) {
      broken(`follow.${inst}`, `${inst}: the follower on the live takes`, 'driftWithin100ms', errText(e));
      continue;
    }
    m.follow = takes;
    instrumentFollowChecks(c, inst, takes, m.reference);
  }
  return { checks: c.list, metrics };
}

/**
 * Run one tier.
 * @param {{ tier: 'excerpt'|'full', launch?: (o: any) => Promise<any>, startServer?: (o?: any) => Promise<any>,
 *   serverOptions?: any, from?: string|null, root?: string, work?: string|null, keepProfile?: boolean,
 *   log?: (s: string) => void, env?: NodeJS.ProcessEnv, instruments?: string[]|null }} p
 *   `instruments`: whose separation and follower checks run (default: the guitar plus every instrument the
 *   song has live takes for); an empty list or an unknown name throws RangeError before anything runs
 * @returns {Promise<{ skipped?: string, ok: boolean, tier: string, run?: string, songs: any[], failures: string[] }>}
 */
export async function runTier({ tier, launch, startServer, serverOptions = {}, from = null, root = REPO_ROOT, work = null, keepProfile = false, log = () => {}, env = process.env, instruments = null }) {
  if (instruments) checkInstruments(instruments);
  const { dir, skip } = realsongsDir(env);
  if (!dir) return { skipped: /** @type {string} */ (skip), ok: true, tier, songs: [], failures: [] };
  const songs = discoverSongs(dir).filter((s) => s.tier === tier);
  if (!songs.length) throw new Error(`SESSION_REALSONGS (${dir}) holds no prepared song of the ${tier} tier`);
  const base = workDir(dir, env, work);
  const run = runId(tier);
  const out = [];
  /** @type {string[]} */
  const failures = [];
  let selected = songs;
  if (from) {
    const fromDir = path.resolve(from);
    const m = JSON.parse(fs.readFileSync(path.join(fromDir, 'manifest.json'), 'utf8'));
    selected = songs.filter((s) => s.truth.songId === m.songId);
    if (!selected.length) throw new Error(`${fromDir} is the import of no ${tier} song under SESSION_REALSONGS (songId ${m.songId})`);
  }
  for (const song of selected) {
    const t0 = Date.now();
    const runDir = path.join(base, run, song.name);
    fs.mkdirSync(runDir, { recursive: true });
    let importDir = path.join(runDir, 'import');
    /** @type {any} */
    let ui = null;
    let uiWhy = 'the UI did not run';
    if (from) {
      importDir = path.resolve(from);
      uiWhy = `re-evaluated from ${importDir} (no browser)`;
    } else {
      if (!launch || !startServer) throw new Error('runTier needs launch and startServer to import through the UI');
      const profileDir = path.join(base, 'pw-profiles', `${run}-${song.name}`);
      try {
        ui = await importThroughUi({
          launch, startServer, serverOptions, song, profileDir, outDir: importDir, log,
          tempoPct: THRESHOLDS.tempoPct, timeoutS: threshold('importTimeoutS', tier), featuresRoot: root,
        });
      } finally {
        // the profile's OPFS holds the separated licensed audio
        if (!keepProfile) fs.rmSync(profileDir, { recursive: true, force: true });
      }
    }
    const list = instrumentsFor(song, instruments);
    const res = await judgeSong({ song, tier, importDir, ui, uiWhy, codeRoot: root, log, instruments: list, refDir: path.join(runDir, 'refs') });
    const ok = res.checks.every((ch) => ch.ok !== false);
    for (const ch of res.checks) if (ch.ok === false) failures.push(`${song.name}: ${ch.id}: ${ch.measured} (${ch.threshold})${ch.note ? ` ${ch.note}` : ''}`);
    const record = { song: song.name, tier, run, ok, seconds: (Date.now() - t0) / 1000, importDir, codeRoot: root, instruments: list, checks: res.checks, metrics: res.metrics, finishedAt: new Date().toISOString() };
    fs.writeFileSync(path.join(runDir, 'results.json'), `${JSON.stringify(record, null, 1)}\n`);
    out.push({ ...record, resultsFile: path.join(runDir, 'results.json') });
  }
  return { ok: out.every((s) => s.ok), tier, run, songs: out, failures };
}

/**
 * Human-readable report: one line per check with the measured value and its threshold.
 * @param {Awaited<ReturnType<typeof runTier>>} r
 * @returns {string}
 */
export function formatReport(r) {
  if (r.skipped) return `real-song suite (${r.tier}): SKIPPED: ${r.skipped}. Set SESSION_REALSONGS to the directory of the prepared songs to run it.`;
  const lines = [];
  for (const s of r.songs) {
    lines.push(`real-song suite, tier ${s.tier}: ${s.song} (${s.seconds.toFixed(0)} s, run ${s.run})`);
    const w = Math.max(...s.checks.map((/** @type {Check} */ ch) => ch.id.length));
    for (const ch of /** @type {Check[]} */ (s.checks)) {
      const tag = ch.ok === null ? 'INFO' : ch.ok ? 'PASS' : 'FAIL';
      lines.push(`  ${tag}  ${ch.id.padEnd(w)}  ${ch.measured}  [${ch.threshold}]  ${ch.title}${ch.note ? ` — ${ch.note}` : ''}`);
    }
    const n = s.checks.filter((/** @type {Check} */ ch) => ch.ok !== null).length;
    const f = s.checks.filter((/** @type {Check} */ ch) => ch.ok === false).length;
    lines.push(`  ${f ? 'FAILED' : 'passed'}: ${n - f}/${n} checks; results ${s.resultsFile}`);
  }
  return lines.join('\n');
}
