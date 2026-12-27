// Instruments, the play side (ARCHITECTURE §14.3 D26, D29, D31, D32, D34): the saved mix remembers its part
// (js/play/session.js songMix), the mixer's "your part" note per instrument and model
// (js/ui/mixer-view.js partNote, songPartNote), the Settings select in index.html, the singer misfire that
// navRates prevents (with guitar rates, the improviser's rule R2 would make the band wait for a singer who is
// correctly silent in the intro), and the SongSession's instrument switch itself, driven on a stand-in engine (the last
// three blocks: the switch, a song that plays without its stems, and a reopen that fails).
// Run: node --test test/unit/instruments-play.test.mjs
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';

import { GUIDE_VOL_DB, songMix } from '../../js/play/session.js';
import { partNote, songPartNote } from '../../js/ui/mixer-view.js';
import { IMPROV, Improviser, R1_POLICY, sectionStats } from '../../js/nav/improviser.js';
import { BarGraph } from '../../js/nav/bar-graph.js';
import { Grid } from '../../js/contracts/grid.js';
import {
  INSTRUMENTS, INSTRUMENT_LABELS, followerRefEntry, mergeFollowerRefs, mergePartRates, navRates, partPresence,
} from '../../js/contracts/instruments.js';
import { STEMS_6, instrumentStem, stemsForModel } from '../../js/contracts/stems.js';
import { validateAnalysis } from '../../js/contracts/schema.js';
import { NO_ANALYSIS, mergeDeep } from '../../js/storage/song-store.js';
import { KIND, OP } from '../../js/contracts/messages.js';
import { ENGINE_EV, EV, on } from '../../js/contracts/events.js';
import { PCM_SCALE, SAMPLE_RATE } from '../../js/contracts/constants.js';
import { pcmViews } from '../../js/contracts/sab-layouts.js';
import { setWorkerFactory } from '../../js/util/worker-pool.js';
import { createStore } from '../../js/state/store.js';
import { createSettings } from '../../js/state/settings.js';
import { createFollowService } from '../../js/follow/follow-service.js';

const MUTED = { mute: true, solo: false, volDb: GUIDE_VOL_DB };
const OPEN = { mute: false, solo: false, volDb: 0 };

describe('the saved mix remembers its part (D32)', () => {
  // A mix saved while guitar was the part (guitar muted as the guide, drums turned down), then opened with bass as
  // the part.
  const saved = { guitar: { mute: true, solo: false, volDb: -12 }, bass: { mute: false, solo: false, volDb: 0 }, drums: { mute: false, solo: false, volDb: -6 } };

  test('opened with bass as the part: bass muted at −12 dB, guitar back at 0 dB, every other saved row kept', () => {
    const m = songMix(STEMS_6, 'bass', saved, 'guitar');
    assert.deepEqual([m.bass, m.guitar, m.drums], [MUTED, OPEN, { mute: false, solo: false, volDb: -6 }]);
    assert.deepEqual([m.other, m.vocals, m.piano], [OPEN, OPEN, OPEN]);
  });

  test('the same part: every saved row applies, defaults only for unsaved stems; without a saved mix, only defaults', () => {
    const same = songMix(STEMS_6, 'guitar', saved, 'guitar');
    assert.deepEqual([same.guitar, same.drums, same.piano], [MUTED, { mute: false, solo: false, volDb: -6 }, OPEN]);
    const none = songMix(STEMS_6, 'guitar', null, null);
    assert.deepEqual([none.guitar, none.bass], [MUTED, OPEN]);
    const unmuted = { ...saved, guitar: { mute: false, solo: true, volDb: -3 } };
    assert.deepEqual(songMix(STEMS_6, 'guitar', unmuted, 'guitar').guitar, { mute: false, solo: true, volDb: -3 }, 'your own guide settings stay');
    // A swap never touches stems other than the two parts, also on 4 stems.
    const sc = songMix(['drums', 'bass', 'other', 'vocals'], 'vocals', { other: { mute: true, solo: false, volDb: -12 }, drums: { mute: true, solo: false, volDb: 3 } }, 'other');
    assert.deepEqual(sc, { drums: { mute: true, solo: false, volDb: 3 }, bass: OPEN, other: OPEN, vocals: MUTED });
    // SCNet guitar ↔ keys share "Other": a mix saved by either applies to the other unchanged.
    const other = { other: { mute: false, solo: false, volDb: -4 } };
    assert.deepEqual(songMix(stemsForModel('scnet4'), instrumentStem('scnet4', 'keys'), other, 'other').other, { mute: false, solo: false, volDb: -4 });
  });

  test('a mixPart the model lacks (separated again on 4 stems) still gives your part its default', () => {
    const mix = { piano: { mute: true, solo: false, volDb: -12 }, other: { mute: false, solo: false, volDb: 0 } };
    assert.deepEqual(songMix(stemsForModel('scnet4'), 'other', mix, 'piano').other, MUTED);
  });
});

describe('the mixer note per instrument and model (§2.10, D31)', () => {
  // Exact texts.
  const HT_GUITAR = 'HTDemucs’s guitar stem can also carry some keys and other instruments in the same range, so muting it takes part of those away too.';
  const SC_GUITAR = 'SCNet makes only 4 stems, so “Other” is your guitar together with the keys and every other instrument except drums, bass and vocals: muting it mutes all of them.';
  const SC_KEYS = 'SCNet makes only 4 stems, so “Other” is your keys together with the guitars and every other instrument except drums, bass and vocals: muting it mutes all of them.';
  const PIANO = 'HTDemucs’s keys stem holds mostly acoustic piano. Electric piano and similar keyboards can land in Guitar or Other instead, so they keep playing when you mute your part.';
  const bass = (m) => `${m}’s bass stem holds everything low it hears as bass (a synth bass too), so muting it takes that away as well.`;
  const drums = (m) => `${m}’s drums stem holds all the percussion (tambourine, shakers …), so muting it mutes those too.`;
  const vocals = (m) => `${m}’s vocals stem holds every voice, lead and backing, so muting it mutes the harmonies too.`;
  const WANT = {
    htdemucs6s: { guitar: HT_GUITAR, bass: bass('HTDemucs'), keys: PIANO, vocals: vocals('HTDemucs'), drums: drums('HTDemucs') },
    htdemucs6s_full: { guitar: HT_GUITAR, bass: bass('HTDemucs'), keys: PIANO, vocals: vocals('HTDemucs'), drums: drums('HTDemucs') },
    scnet4: { guitar: SC_GUITAR, bass: bass('SCNet'), keys: SC_KEYS, vocals: vocals('SCNet'), drums: drums('SCNet') },
  };
  const empty = (label, pct) => `This song’s ${label} stem is almost silent (your part reaches it in only ${pct}% of bars): your part is probably in another stem, so muting it changes little and Follow mode cannot follow you.`;

  test('every model × instrument: the exact text for the stem the instrument maps to', () => {
    for (const [model, byInst] of Object.entries(WANT)) {
      for (const inst of INSTRUMENTS) {
        const stem = instrumentStem(model, inst);
        assert.equal(partNote(model, stem, inst), byInst[inst], `${model} ${inst} (${stem})`);
        assert.equal(partNote(model, stem, inst, { present: true, share: 0.5 }), byInst[inst], `${model} ${inst} present`);
        assert.equal(partNote(model, stem, inst, {}), byInst[inst], `${model} ${inst}: unknown presence counts as present`);
      }
    }
    // The shorter call shapes work too (controller-sim and the play spec call it with two or three arguments).
    assert.equal(partNote('htdemucs6s', 'guitar'), HT_GUITAR);
    assert.equal(partNote('scnet4', 'other'), SC_GUITAR);
    assert.equal(partNote('htdemucs6s', null, 'bass'), '');
    assert.equal(partNote(null, 'bass', 'bass'), 'The bass stem holds everything low it hears as bass (a synth bass too), so muting it takes that away as well.');
  });

  test('a part almost absent from its stem gets the empty-part text, whatever the instrument', () => {
    assert.equal(partNote('htdemucs6s', 'piano', 'keys', { present: false, share: 0.07 }), empty('Keys', 7));
    assert.equal(partNote('htdemucs6s_full', 'piano', 'keys', { present: false, share: 0.04 }), empty('Keys', 4));
    assert.equal(partNote('htdemucs6s', 'bass', 'bass', { present: false, share: 0.091 }), empty('Bass', 9));
    assert.equal(partNote('scnet4', 'vocals', 'vocals', { present: false, share: 0 }), empty('Vocals', 0));
    assert.equal(partNote('scnet4', 'drums', 'drums', { present: false, share: 0.02 }), empty('Drums', 2));
    assert.equal(partNote('htdemucs6s', 'guitar', 'guitar', { present: false, share: 0.01 }), empty('Guitar', 1));
    assert.equal(partNote('scnet4', 'other', 'keys', { present: false, share: 0.01 }), empty('Other', 1));
    // As the view computes it: the real share of the bars (partPresence), rounded to whole percent.
    const intensity = { stems: ['guitar', 'piano'], barDb: [Array(100).fill(-10), Array.from({ length: 100 }, (_, b) => (b < 7 ? -15 : -55))] };
    const p = partPresence(intensity, 'piano');
    assert.deepEqual(p, { present: false, share: 0.07 });
    assert.equal(partNote('htdemucs6s', 'piano', 'keys', { present: p.present !== false, share: p.share }), empty('Keys', 7));
  });

  test('N is the share rounded to the nearest whole percent (round(share·100), not cut off)', () => {
    // Each share below gives one less under Math.floor (or trunc): 6.8 → 7, 9.5 → 10, 1.5 → 2.
    assert.equal(partNote('htdemucs6s', 'piano', 'keys', { present: false, share: 0.068 }), empty('Keys', 7));
    assert.equal(partNote('htdemucs6s', 'bass', 'bass', { present: false, share: 0.095 }), empty('Bass', 10));
    assert.equal(partNote('scnet4', 'drums', 'drums', { present: false, share: 0.015 }), empty('Drums', 2));
    // As the view gets it: the part reaches the stem in 1 of 15 bars, share 0.067, shown as 7 %.
    const intensity = { stems: ['guitar', 'bass'], barDb: [Array(15).fill(-10), Array.from({ length: 15 }, (_, b) => (b < 1 ? -15 : -55))] };
    const p = partPresence(intensity, 'bass');
    assert.deepEqual(p, { present: false, share: 0.067 });
    assert.equal(partNote('htdemucs6s', 'bass', 'bass', { present: p.present !== false, share: p.share }), empty('Bass', 7));
  });

  test('the view words it for the song\'s own instrument, not the setting, and asks partMissing (songPartNote)', () => {
    // While a change of the setting reopens the song, store.song still holds the part the row shows: an SCNet song
    // opened for keys keeps the keys text although Settings already says guitar (and the other way round).
    const sc = { songId: 's', modelId: 'scnet4', instrumentStem: 'other', instrument: 'keys' };
    assert.equal(songPartNote(sc, 'guitar', null), SC_KEYS);
    assert.equal(songPartNote({ ...sc, instrument: 'guitar' }, 'keys', null), SC_GUITAR);
    assert.equal(songPartNote({ ...sc, instrument: undefined }, 'keys', null), SC_KEYS, 'a song without one: the setting');
    assert.equal(songPartNote({ ...sc, instrument: undefined }, undefined, null), SC_GUITAR, 'then guitar');
    // Presence from the bar levels: the piano reaches its stem in 7 % of the bars, the guitar in 3 %.
    const intensity = {
      stems: ['drums', 'guitar', 'piano'],
      barDb: [Array(100).fill(-10), Array.from({ length: 100 }, (_, b) => (b < 3 ? -15 : -55)), Array.from({ length: 100 }, (_, b) => (b < 7 ? -15 : -55))],
    };
    assert.equal(songPartNote({ modelId: 'htdemucs6s', instrumentStem: 'piano', instrument: 'keys' }, 'guitar', intensity), empty('Keys', 7));
    assert.equal(songPartNote({ modelId: 'htdemucs6s', instrumentStem: 'guitar', instrument: 'guitar' }, 'guitar', intensity), empty('Guitar', 3));
    assert.equal(songPartNote({ modelId: 'htdemucs6s', instrumentStem: 'piano', instrument: 'keys' }, 'keys', null), PIANO, 'unknown presence: present');
    assert.equal(songPartNote({ modelId: 'htdemucs6s', instrumentStem: null, instrument: 'keys' }, 'keys', intensity), '');
  });
});

describe('the Settings select (index.html)', () => {
  const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
  const select = /<wa-select id="instrument" name="instrument"([^>]*)>([\s\S]*?)<\/wa-select>/.exec(html);

  test('#instrument offers INSTRUMENTS in order with INSTRUMENT_LABELS, none disabled', () => {
    assert.ok(select, 'the #instrument select');
    assert.match(select[1], /^ label="Your instrument" value="guitar"\s/, 'its label, and a value (a wa-select selects nothing by itself)');
    const options = [...select[2].matchAll(/<wa-option([^>]*)>([^<]*)<\/wa-option>/g)].map((m) => ({ attrs: m[1].trim(), text: m[2] }));
    assert.deepEqual(options.map((o) => o.attrs), INSTRUMENTS.map((id) => `value="${id}"`), 'values in order, no other attribute');
    assert.deepEqual(options.map((o) => o.text), INSTRUMENTS.map((id) => INSTRUMENT_LABELS[id]));
    assert.doesNotMatch(select[2], /disabled|\(later\)/);
    assert.equal((select[2].match(/<wa-option/g) ?? []).length, 5);
  });

  test('the help texts say what a 4-stem model and a change of instrument do; the Follow card footer is instrument-neutral', () => {
    // The help texts are the components' hints: attribute text, so the control inside is described by them.
    assert.match(html, /<wa-radio-group name="modelPolicy" label="Stem separation" orientation="vertical"\s+hint="A 4-stem model has no separate guitar or keys stem: if you play either, muting your part mutes the whole &ldquo;Other&rdquo; stem\.">/);
    assert.match(select[1], /\shint="Changing it reopens the current song\."$/);
    assert.match(html, /<p slot="footer" class="wa-caption-s">Hear yourself through your amp, the room or your interface&rsquo;s direct monitoring\. Session Musician never plays your input back\.<\/p>/);
    assert.doesNotMatch(html, /Hear your guitar/);
  });
});

describe('the singer misfire (D29): R2 reads the player\'s part rates', () => {
  // analysis-basic: intro bars 0–2, Verse 1 2–6, … (2-s bars). Its guitar rates say that it plays the whole
  // song, the intro too (activity 0.94–1.00, as on the real song); the vocals stem's rates (an/follower-ref,
  // merged into intensity.parts) are silent in the intro. A singer is silent there as the record is.
  const basic = JSON.parse(readFileSync(new URL('../fixtures/analysis-basic.json', import.meta.url), 'utf8'));
  const n = basic.bars.length;
  /** @returns {any} */
  const withGuitar = () => {
    const a = structuredClone(basic);
    a.intensity.parts.guitar = { onsetRate: Array(n).fill(4), activeFrac: Array.from({ length: n }, (_, b) => (b < 2 ? 0.94 : 1)) };
    return a;
  };
  /** @returns {any} */
  const withVocals = () => {
    const a = withGuitar();
    a.intensity = mergePartRates(a.intensity, 'vocals', {
      onsetRate: Array.from({ length: n }, (_, b) => (b < 2 ? 0 : 3)),
      activeFrac: Array.from({ length: n }, (_, b) => (b < 2 ? (b === 0 ? 0 : 0.04) : 1)),
    });
    return a;
  };

  /**
   * The improviser's decision at the Intro → Verse 1 bar line (line 2) for a singer silent since the song start:
   * bar-ahead events for lines 0, 1, 2 (0.6 s ahead) with SILENT follower updates at 50 Hz.
   */
  const atVerse = (analysis, instrumentStem) => {
    const imp = new Improviser({
      settings: { improvise: true, intensityFollow: false },
      graph: new BarGraph(analysis, new Grid(analysis)), stems: STEMS_6, instrumentStem,
    });
    let frame = 0;
    let t = 0;
    /** @type {any} */
    let req = null;
    for (const bar of [0, 1, 2]) {
      const tBar = 2 * bar;
      const now = Math.max(0, tBar - 0.6);
      for (; t <= now + 1e-9; t = Math.round((t + 0.02) * 1000) / 1000) {
        imp.onUpdate(/** @type {any} */ ({ frame: frame++, tCap: t, refFrame: 0, refSec: t, arrSec: t, epoch: 0, remapSec: 0,
          state: 'SILENT', lostCause: null, conf: 0.8, kappaMeas: 1, levelDb: -70, gateOpen: false, runId: 1 }));
      }
      req = imp.onBar({ bar, tBar, x: tBar, now, followOn: true, cuesPending: false, loopOn: false, rtS: 0 });
    }
    return { req, r2: imp.log.filter((d) => d.rule === 'R2') };
  };

  test('R2 preconditions at Intro → Verse 1: met with the guitar rates, not with the vocals rates', () => {
    const a = withVocals();
    assert.deepEqual(validateAnalysis(a), []);
    assert.equal(partPresence(a.intensity, 'vocals').present, true);
    const g = new BarGraph(a);
    const r2Pre = (stem) => {
      const { activeFrac: act } = sectionStats(g, { rates: navRates(a.intensity, stem) });
      const E = 2;
      return act[E] >= IMPROV.r2NextActiveFrac && act[E - 2] >= IMPROV.r2RefActiveFrac && act[E - 1] >= IMPROV.r2RefActiveFrac;
    };
    assert.equal(r2Pre('guitar'), true, 'the guitar rates: the band would wait');
    assert.equal(r2Pre('vocals'), false, 'the vocals rates: the intro is a tacet for the singer');
    assert.equal(R1_POLICY.vocals, 'inst');
    assert.deepEqual(sectionStats(g, { r1: R1_POLICY.vocals, rates: navRates(a.intensity, 'vocals') }).qualifies,
      [false, false, false, false, false], 'no inst section: R1 never acts for the singer here');
  });

  test('the improviser: no R2 decision at Intro → Verse 1 for a singer; a guitarist silent there is waited for', () => {
    const singer = atVerse(withVocals(), 'vocals');
    assert.equal(singer.req, null);
    assert.deepEqual(singer.r2, []);
    const guitarist = atVerse(withVocals(), 'guitar');
    assert.equal(guitarist.req?.kind, 'improv');
    assert.deepEqual([guitarist.req.cutBar, guitarist.req.landBar], [2, 0]);
    // A singer whose rates were the guitar's would be waited for: the rates decide, not the stem.
    const misfire = withVocals();
    misfire.intensity.parts.vocals = misfire.intensity.parts.guitar;
    assert.equal(atVerse(misfire, 'vocals').req?.kind, 'improv');
  });

  test('a part absent from its stem gives nav no rates: R2 off, R1 by label only', () => {
    for (const stem of ['vocals', 'guitar']) {
      const a = withVocals();
      // The stem 40 dB under the loudest stem in every bar: present in 0 % of the bars.
      a.intensity.barDb[a.intensity.stems.indexOf(stem)] = a.intensity.barDb[0].map((v) => v - 40);
      assert.equal(partPresence(a.intensity, stem).present, false);
      assert.equal(sectionStats(new BarGraph(a), { rates: navRates(a.intensity, stem) }).activeFrac, null);
      assert.equal(atVerse(a, stem).req, null);
    }
  });
});

// ------------------------------------------------------------------------------------------------------------------
// The SongSession's instrument switch (D29, D31, D32), on the real class. PlaybackEngine.create needs Web Audio, so
// the session under test is a second instance of js/play/session.js whose `../engine/engine.js` import resolves to
// a stand-in (module.registerHooks; `node --test` runs this file in a process of its own). Every other module is
// shared with the imports above: the io worker comes from setWorkerFactory, the store, Settings and Follow mode are
// the app's own, and the song library and the importer are in-memory fakes whose repairs the test settles.

/** The audio context of a rig: resume() waits for `rig.resumeGate`. */
class StandInContext extends EventTarget {
  sampleRate = SAMPLE_RATE;
  /** @param {any} rig */
  constructor(rig) {
    super();
    this.rig = rig;
    this.state = rig.acState;
  }
  async resume() {
    await this.rig.resumeGate;
    this.state = 'running';
    this.dispatchEvent(new Event('statechange'));
  }
}

class StandInEngine extends EventTarget {
  /** @param {any} ac @param {{ instrumentStem?: string|null }} [o] */
  static async create(ac, { instrumentStem = null } = {}) { return new StandInEngine(ac, instrumentStem); }
  /** @param {any} ac @param {string|null} instrumentStem */
  constructor(ac, instrumentStem) {
    super();
    this.context = ac;
    this.state = 'stopped';
    this.starting = false;
    /** @type {any} */ this.song = null;
    this.tempoPct = 100;
    this.planner = { resumeX: 0, setDefaultXfadeMs() {} };
    this.mixer = { instrumentStem };
    /** @type {Record<string, object>} the mix each stem plays */ this.stems = {};
    /** @type {any[][]} */ this.calls = [];
  }
  /** @param {any} o */
  async load({ pcm, grid, analysis, durationS, instrumentStem }) {
    this.calls.push(['load', instrumentStem]);
    await this.context.rig.engineGate?.(instrumentStem);
    this.song = { pcm, grid, analysis, durationS };
    this.mixer.instrumentStem = instrumentStem;
  }
  async unload() { this.calls.push(['unload']); this.song = null; }
  /** @param {number} p */
  setTempo(p) { this.tempoPct = p; }
  /** @param {string} stem @param {object} mix */
  setStem(stem, mix) { this.stems[stem] = { ...mix }; }
  setClickVolume() {}
  setLoop() {}
  async seek() {}
  /** Like the engine's: the start waits for `rig.playGate`, and a pause or stop meanwhile cancels it. */
  async play() {
    this.calls.push(['play']);
    this.starting = true;
    await this.context.rig.playGate;
    if (!this.starting) return null;
    this.starting = false;
    this.state = 'playing';
    return { runId: 1, x0: 0, tStart: 0 };
  }
  pause() {
    this.starting = false;
    if (this.state === 'playing') this.state = 'paused';
  }
  stop() { this.starting = false; this.state = 'stopped'; }
  audibleState() { return { x: 0, a: 0, t: 0, bar: 0, beat: 0, section: 0, rate: 1, state: this.state }; }
}
/** @type {any} */ (globalThis).__SESSION_TEST_ENGINE__ = StandInEngine;
const HARNESS_SESSION = `${new URL('../../js/play/session.js', import.meta.url).href}?stand-in-engine`;
const STAND_IN = `data:text/javascript,${encodeURIComponent('export const PlaybackEngine = globalThis.__SESSION_TEST_ENGINE__;')}`;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '../engine/engine.js' && context.parentURL === HARNESS_SESSION) return { url: STAND_IN, shortCircuit: true };
    return next(specifier, context);
  },
});
const { SongSession } = await import(HARNESS_SESSION);

/** Each stem's samples are one constant, about a power of two on the int16 grid, so an overview tells whose stems it sums. */
const LEVEL = { drums: 1 / 64, bass: 1 / 32, other: 1 / 16, vocals: 1 / 8, guitar: 1 / 4, piano: 1 / 2 };
/** The int16 value of a stem's samples. */
const level16 = (/** @type {string} */ stem) => Math.round(LEVEL[stem] / PCM_SCALE);
/** The overview's value without `part`: the sum of the other stems of the song, as the float32 that the session stores. */
const backing = (part, stems = STEMS_6) => Math.fround(stems.filter((s) => s !== part).reduce((sum, s) => sum + level16(s), 0) * PCM_SCALE);
/** The io worker: io/load-stems fills each stem with its LEVEL; `hold` can keep a song's load waiting. */
const io = { /** @type {string[]} */ loads: [], /** @type {((songId: string) => Promise<void>|undefined)|null} */ hold: null };
class StandInIo extends EventTarget {
  /** @param {any} msg */
  postMessage(msg) {
    if (msg?.kind !== KIND.REQ) return;
    (async () => {
      if (msg.op === OP.IO_LOAD_STEMS) {
        const songId = Object.values(msg.args.paths)[0][0];
        io.loads.push(songId);
        await io.hold?.(songId);
        for (const [stem, pcm] of Object.entries(msg.args.targets)) for (const v of pcmViews(pcm)) v.fill(level16(stem));
      }
      this.dispatchEvent(new MessageEvent('message', { data: { kind: KIND.RES, id: msg.id, ok: true, result: {} } }));
    })();
  }
  terminate() {}
}
setWorkerFactory(() => new StandInIo());

const BASIC = JSON.parse(readFileSync(new URL('../fixtures/analysis-basic.json', import.meta.url), 'utf8'));
const NB = BASIC.bars.length;
/** Per-bar rates of a stem's reference, different for every stem, so a test can tell whose rates nav reads. */
const rates = (stem) => {
  const v = 1 + STEMS_6.indexOf(stem);
  return { onsetRate: Array(NB).fill(v), activeFrac: Array(NB).fill(v / 10) };
};
/** One macrotask: timers, the fake workers' replies and the store's batched writes get their turn. */
const tick = () => new Promise((resolve) => { setTimeout(resolve, 0); });
/** Polls, one tick per round, until `cond()` holds. */
const until = async (/** @type {() => any} */ cond, /** @type {string} */ what) => {
  for (let i = 0; i < 500; i++) {
    if (cond()) return;
    await tick();
  }
  assert.fail(`timed out waiting for ${what}`);
};

/**
 * A SongSession with its context. `addSong` stores a song (the fixture's analysis, stage B done) with
 * follower references for `refs` and their rates; `silent` stems are 90 dB down in every bar. Each repair job waits
 * for the test: `job.finish()` writes the stem's reference and rates as an/follower-ref does, `job.fail(err)`. A regrid
 * job (`kind: 'regrid'`, in the same list) waits the same way; its `finish()` counts `regrids` in the stored analysis,
 * so a test can tell whether the session and the engine hold the regridded analysis.
 * @param {import('node:test').TestContext} t
 * @param {{ instrument?: string, follow?: boolean }} [o]
 */
function sessionRig(t, { instrument = 'guitar', follow = false } = {}) {
  /** @type {Map<string, { m: any, a: any }>} */
  const lib = new Map();
  const songs = Object.assign(new EventTarget(), {
    async get(/** @type {string} */ id) { return lib.has(id) ? structuredClone(lib.get(id)?.m) : null; },
    async loadAnalysis(/** @type {string} */ id) { return lib.has(id) ? structuredClone(lib.get(id)?.a) : null; },
    async mixReady(/** @type {string} */ id) { return lib.get(id)?.mixReady ?? false; },
    paths(/** @type {string} */ id) {
      return { mix: [id, 'mix.s16'], stems: (/** @type {any} */ modelId) => Object.fromEntries(stemsForModel(modelId).map((s) => [s, [id, `${s}.f32`]])) };
    },
    async patch(/** @type {string} */ id, /** @type {any} */ p) {
      const s = lib.get(id);
      if (!s) throw Object.assign(new Error('no such song'), { name: 'NotFoundError' });
      s.m = mergeDeep(s.m, structuredClone(p));
      return structuredClone(s.m);
    },
  });
  /** @type {any[]} */
  const repairs = [];
  const importer = {
    jobs: () => repairs,
    busy: (/** @type {string} */ id) => repairs.some((j) => j.songId === id && j.status === 'running'),
    repair(/** @type {string} */ songId, { stem } = /** @type {any} */ ({})) {
      return new Promise((resolve, reject) => {
        const job = {
          songId, stem, kind: 'repair', status: 'running',
          finish() {
            const s = /** @type {any} */ (lib.get(songId));
            const modelId = s.m.separation.modelId;
            s.m.followerRefs = mergeFollowerRefs(s.m.followerRefs, followerRefEntry(SAMPLE_RATE, modelId, stem, `analysis/ref-${stem}.bin`));
            s.a.intensity = mergePartRates(s.a.intensity, stem, rates(stem));
            job.status = 'done';
            resolve({ ran: ['follower-ref'], stageB: 'done' });
          },
          fail(/** @type {Error} */ err) { job.status = 'failed'; reject(err); },
        };
        repairs.push(job);
      });
    },
    regrid(/** @type {string} */ songId, { stem } = /** @type {any} */ ({})) {
      return new Promise((resolve, reject) => {
        const job = {
          songId, stem, kind: 'regrid', status: 'running',
          finish() {
            const a = /** @type {any} */ (lib.get(songId)).a;
            a.regrids = (a.regrids ?? 0) + 1;
            job.status = 'done';
            resolve({ ran: ['regrid'] });
          },
          fail(/** @type {Error} */ err) { job.status = 'failed'; reject(err); },
        };
        repairs.push(job);
      });
    },
  };
  const bus = new EventTarget();
  const store = createStore();
  const settings = createSettings({ storage: null });
  if (instrument !== 'guitar') settings.set('instrument', /** @type {any} */ (instrument));
  /** @type {string[]} */ const said = [];
  /** @type {string[]} */ const errors = [];
  on(bus, EV.ERROR, (d) => errors.push(/** @type {any} */ (d).message));
  const rig = {
    lib, songs, repairs, store, settings, said, errors,
    /** @type {((stem: string) => Promise<void>|undefined)|null} */ engineGate: null,
    /** @type {any} */ session: null,
    acState: 'running',
    /** Hold the context's resume() and the engine's start until these settle. */
    resumeGate: Promise.resolve(), playGate: Promise.resolve(),
    get engine() { return rig.session.engine; },
    /** @param {string} id */ manifest: (id) => lib.get(id)?.m,
    /** @param {string} id */ analysis: (id) => lib.get(id)?.a,
    /** @param {string} id */ ioLoads: (id) => io.loads.filter((x) => x === id).length,
    /** The stems of the repairs asked for so far. */ jobStems: () => repairs.map((j) => j.stem),
    /**
     * @param {string} id
     * @param {{ modelId?: string, refs?: string[]|null, silent?: string[], frames?: number, stems?: string[]|null }} [o]
     */
    addSong(id, { modelId = 'htdemucs6s', refs = null, silent = [], frames = 2048, stems = null } = {}) {
      const a = structuredClone(BASIC);
      if (modelId === 'scnet4') {
        const keep = stemsForModel('scnet4');
        a.intensity.barDb = keep.map((s) => a.intensity.barDb[a.intensity.stems.indexOf(s)]);
        a.intensity.stems = [...keep];
        a.inputs.stemsModelId = 'scnet4';
      }
      delete a.intensity.parts;
      for (const s of silent) a.intensity.barDb[a.intensity.stems.indexOf(s)].fill(-90);
      let followerRefs = /** @type {any[]} */ ([]);
      for (const s of refs ?? [instrumentStem(/** @type {any} */ (modelId), 'guitar')]) {
        followerRefs = mergeFollowerRefs(followerRefs, followerRefEntry(SAMPLE_RATE, /** @type {any} */ (modelId), /** @type {any} */ (s), `analysis/ref-${s}.bin`));
        a.intensity = mergePartRates(a.intensity, /** @type {any} */ (s), rates(s));
      }
      const m = {
        songId: id, title: id, durationS: a.durationS, frames,
        separation: { status: 'done', modelId, stems: (stems ?? stemsForModel(/** @type {any} */ (modelId))).map((name) => ({ name })) },
        analysis: { stageB: 'done' }, followerRefs, user: { mix: null, mixPart: null },
      };
      lib.set(id, { m, a });
    },
  };
  const ctx = {
    bus, store, settings, services: /** @type {any} */ ({ songs, importer }), announce: (/** @type {string} */ text) => said.push(text),
    alert: () => {}, getAudioContext: async () => new StandInContext(rig),
  };
  rig.session = new SongSession(ctx);
  ctx.services.session = rig.session;
  rig.session.start();
  if (follow) {
    ctx.services.follow = createFollowService(/** @type {any} */ (ctx));
    ctx.services.follow.start();
  }
  t.after(async () => {
    io.hold = null;
    for (const j of repairs) if (j.status === 'running') j.fail(Object.assign(new Error('test over'), { name: 'AbortError' }));
    await rig.session.close();
    await rig.session.flush();
  });
  return rig;
}

/** Lets the session finish what it started: its queue, the repair re-check, the store's batched writes. */
async function settle(/** @type {any} */ rig) {
  await rig.session.settled;
  for (let i = 0; i < 10; i++) await tick();
}
/** A hang fails the test instead of the whole file. */
const HARNESS_TEST = { timeout: 20_000 };
/** @param {any} rig @param {string} stem */
const loadedAs = (rig, stem) => rig.session.loaded && rig.session.instrumentStem === stem;

describe('the session\'s instrument switch (SongSession on a stand-in engine)', () => {
  test('a switch while the repair runs ends with one more repair, for the new part, and its announcement (D32)', HARNESS_TEST, async (t) => {
    const rig = sessionRig(t);
    rig.addSong('s', { refs: [] });
    await rig.session.open('s');
    await until(() => rig.repairs.length === 1, 'the guitar repair');
    rig.settings.set('instrument', 'bass');
    await until(() => loadedAs(rig, 'bass'), 'the reopen as bass');
    assert.equal(rig.session.busy, true, 'the guitar repair still runs');
    rig.repairs[0].finish();
    await until(() => rig.repairs.length === 2, 'the re-check');
    rig.repairs[1].finish();
    await settle(rig);
    assert.deepEqual(rig.jobStems(), ['guitar', 'bass'], 'exactly one more, for bass');
    assert.deepEqual(rig.said, ['Your part is now Bass.', 'Follow mode is ready for your bass part.'], 'not "ready" for guitar');
    // The reload after the repair hands nav the bass rates.
    assert.deepEqual(rig.session.analysis.intensity.parts.bass, rates('bass'));
    assert.deepEqual([rig.session.busy, rig.session.status, rig.errors], [false, '', []]);
  });

  test('A → B → A while the repair runs, a switch that keeps the stem, and a failed repair queue no further job', HARNESS_TEST, async (t) => {
    const aba = sessionRig(t);
    aba.addSong('s', { refs: [] });
    await aba.session.open('s');
    await until(() => aba.repairs.length === 1, 'the guitar repair');
    aba.settings.set('instrument', 'bass');
    await until(() => loadedAs(aba, 'bass'), 'the reopen as bass');
    aba.settings.set('instrument', 'guitar');
    await until(() => loadedAs(aba, 'guitar'), 'the reopen as guitar');
    aba.repairs[0].finish();
    await settle(aba);
    assert.deepEqual(aba.jobStems(), ['guitar'], 'the finished repair covered the part');
    assert.deepEqual(aba.said, ['Your part is now Bass.', 'Your part is now Guitar.', 'Follow mode is ready for your guitar part.']);

    // SCNet guitar → keys: both are "Other", so nothing reopens or re-checks; the announcement names the keys.
    const sc = sessionRig(t);
    sc.addSong('k', { modelId: 'scnet4', refs: [] });
    await sc.session.open('k');
    await until(() => sc.repairs.length === 1, 'the other repair');
    sc.settings.set('instrument', 'keys');
    assert.deepEqual([sc.session.instrument, sc.store.get('song').instrument], ['keys', 'keys'], 'renamed at once');
    sc.repairs[0].finish();
    await settle(sc);
    assert.deepEqual(sc.jobStems(), ['other']);
    assert.deepEqual(sc.engine.calls.filter((c) => c[0] === 'load').length, 1, 'no reopen');
    assert.deepEqual(sc.said, ['Your part is now Keys.', 'Follow mode is ready for your keys part.']);

    // A failed repair is not retried, also after a switch away and back while it ran.
    t.mock.method(console, 'warn', () => {});
    const f = sessionRig(t);
    f.addSong('f', { refs: [] });
    await f.session.open('f');
    await until(() => f.repairs.length === 1, 'the guitar repair');
    f.settings.set('instrument', 'drums');
    await until(() => loadedAs(f, 'drums'), 'the reopen as drums');
    f.settings.set('instrument', 'guitar');
    await until(() => loadedAs(f, 'guitar'), 'the reopen as guitar');
    f.repairs[0].fail(new Error('no stem file for guitar'));
    await settle(f);
    assert.deepEqual(f.jobStems(), ['guitar']);
    assert.deepEqual(f.errors, ['Could not finish the analysis: no stem file for guitar']);
  });

  test('the saved mix remembers its part: setStem writes mixPart, switching back swaps the two rows (D32)', HARNESS_TEST, async (t) => {
    const rig = sessionRig(t, { instrument: 'bass' });
    rig.addSong('m', { refs: ['guitar', 'bass'] });
    await rig.session.open('m');
    await settle(rig);
    assert.deepEqual(rig.repairs, []);
    assert.deepEqual([rig.store.get('mix').bass, rig.store.get('mix').guitar], [MUTED, OPEN], 'no saved mix: your part is the guide');
    rig.session.setStem('vocals', { volDb: -6 });
    await rig.session.flush();
    assert.equal(rig.manifest('m').user.mixPart, 'bass');
    rig.settings.set('instrument', 'guitar');
    await until(() => loadedAs(rig, 'guitar'), 'the reopen as guitar');
    const mix = rig.store.get('mix');
    assert.deepEqual([mix.guitar, mix.bass, mix.vocals], [MUTED, OPEN, { mute: false, solo: false, volDb: -6 }], 'store.mix');
    assert.deepEqual([rig.engine.stems.guitar, rig.engine.stems.bass], [MUTED, OPEN], 'what the engine plays');
    rig.session.setStem('vocals', { volDb: -3 });
    await rig.session.flush();
    assert.equal(rig.manifest('m').user.mixPart, 'guitar');
    assert.deepEqual(rig.manifest('m').user.mix.vocals, { mute: false, solo: false, volDb: -3 });
  });

  test('no "Follow mode is ready" for a part missing from its stem, guitar included (D31); a present part gets it', HARNESS_TEST, async (t) => {
    const rig = sessionRig(t);
    rig.addSong('p', { refs: ['guitar'], silent: ['piano'] });
    await rig.session.open('p');
    await settle(rig);
    rig.settings.set('instrument', 'keys');
    await until(() => rig.repairs.length === 1, 'the piano repair');
    assert.equal(rig.repairs[0].stem, 'piano');
    rig.repairs[0].finish();
    await settle(rig);
    assert.deepEqual(rig.said, ['Your part is now Keys.']);
    rig.settings.set('instrument', 'bass');
    await until(() => rig.repairs.length === 2, 'the bass repair');
    rig.repairs[1].finish();
    await settle(rig);
    assert.deepEqual(rig.said.slice(1), ['Your part is now Bass.', 'Follow mode is ready for your bass part.']);
    const g = sessionRig(t);
    g.addSong('g', { refs: [], silent: ['guitar'] });
    await g.session.open('g');
    await until(() => g.repairs.length === 1, 'the guitar repair');
    g.repairs[0].finish();
    await settle(g);
    assert.deepEqual(g.said, []);
  });

  test('a switch recomputes the overview without the new part; an overview of the old part still in progress never lands', HARNESS_TEST, async (t) => {
    const rig = sessionRig(t);
    rig.addSong('o', { refs: ['guitar', 'bass'] });
    /** @type {any[]} */
    const seen = [];
    rig.session.addEventListener('peaks', () => seen.push([rig.session.instrumentStem, rig.session.peaks?.max[0]]));
    await rig.session.open('o');
    await until(() => seen.length === 1, 'the overview');
    rig.settings.set('instrument', 'bass');
    await until(() => loadedAs(rig, 'bass') && seen.length === 2, 'the overview after the switch');
    assert.deepEqual(seen, [['guitar', backing('guitar')], ['bass', backing('bass')]]);
    assert.equal(rig.ioLoads('o'), 1, 'the stems were read once');
    assert.deepEqual(Object.values(rig.engine.song.pcm).map((p) => [p.format, p.channels[0].byteLength]),
      STEMS_6.map(() => ['s16', 2 * 2048]), 'the engine plays int16 stems');

    // A longer song: the overview yields to the page after 2^18 frames. The switch comes in that pause.
    const long = sessionRig(t);
    const stems = ['drums', 'bass', 'guitar'];
    long.addSong('l', { refs: ['guitar', 'drums'], frames: 3 << 17, stems });
    /** @type {any[]} */
    const got = [];
    long.session.addEventListener('peaks', () => got.push([long.session.instrumentStem, long.session.peaks?.max[0]]));
    long.session.addEventListener('loaded', () => queueMicrotask(() => long.settings.set('instrument', 'drums')), { once: true });
    await long.session.open('l');
    await until(() => loadedAs(long, 'drums') && got.length === 1, 'the overview for drums');
    await settle(long);
    assert.deepEqual(got, [['drums', backing('drums', stems)]], 'only the new part\'s overview');
  });

  test('opened for a part that has its reference: no repair, and nav and the engine get the stored analysis (D29)', HARNESS_TEST, async (t) => {
    const rig = sessionRig(t);
    rig.addSong('v', { refs: ['guitar', 'vocals'] });
    await rig.session.open('v');
    await settle(rig);
    assert.deepEqual(rig.session.analysis, rig.analysis('v'));
    rig.settings.set('instrument', 'vocals');
    await until(() => loadedAs(rig, 'vocals'), 'the reopen as vocals');
    await settle(rig);
    assert.deepEqual(rig.repairs, []);
    const a = rig.session.analysis;
    assert.deepEqual(navRates(a.intensity, rig.session.instrumentStem), rates('vocals'));
    assert.equal(rig.engine.song.analysis, a, 'the engine has the same analysis');
    // Opened as vocals straight away.
    const fresh = sessionRig(t, { instrument: 'vocals' });
    fresh.addSong('w', { refs: ['guitar', 'vocals'] });
    await fresh.session.open('w');
    await settle(fresh);
    assert.deepEqual([fresh.repairs, navRates(fresh.session.analysis.intensity, fresh.session.instrumentStem)], [[], rates('vocals')]);
  });

  test('while the new part\'s reference is built, Follow mode says the analysis is being finished, not "reopen the song"', HARNESS_TEST, async (t) => {
    const rig = sessionRig(t, { follow: true });
    rig.addSong('r', { refs: ['guitar'] });
    /** @type {any[]} */
    const statuses = [];
    rig.session.addEventListener('status', (/** @type {any} */ e) => statuses.push([e.detail.text, rig.session.busy]));
    await rig.session.open('r');
    await settle(rig);
    rig.settings.set('instrument', 'bass');
    await until(() => rig.repairs.length === 1, 'the bass repair');
    await settle(rig);
    assert.equal(rig.session.busy, true);
    assert.equal(rig.store.get('follow')?.code, 'no-analysis');
    assert.deepEqual(statuses.filter(([text]) => text === 'Finishing analysis…'), [['Finishing analysis…', true]], 'busy when it is said');
    rig.repairs[0].finish();
    await settle(rig);
    assert.equal(rig.store.get('follow')?.code, 'no-input-service', 'the bass reference is found');
  });

  test('a change while a newer open or a close is queued: the song the player picked opens with the new part', HARNESS_TEST, async (t) => {
    const rig = sessionRig(t);
    rig.addSong('A', { refs: ['guitar', 'bass', 'drums'] });
    rig.addSong('B', { refs: ['guitar', 'bass'] });
    /** @type {() => void} */
    let release = () => {};
    io.hold = (id) => (id === 'A' ? new Promise((resolve) => { release = resolve; }) : undefined);
    const first = rig.session.open('A');
    await until(() => rig.ioLoads('A') === 1, 'A loading its stems');
    const second = rig.session.open('B');
    rig.settings.set('instrument', 'bass');
    io.hold = null;
    release();
    await first;
    await second;
    await settle(rig);
    assert.deepEqual([rig.session.songId, rig.session.loaded, rig.session.instrumentStem], ['B', true, 'bass']);
    assert.deepEqual([rig.store.get('song').songId, rig.store.get('song').instrument], ['B', 'bass']);
    assert.deepEqual(rig.said, ['Your part is now Bass.']);
    // A close that is already asked for is not undone.
    const closing = rig.session.close();
    rig.settings.set('instrument', 'guitar');
    await closing;
    await settle(rig);
    assert.deepEqual([rig.session.songId, rig.store.get('song')], [null, null]);
    // An open that fails before it leaves the open song: the change it skipped applies to that song.
    await rig.session.open('A');
    await settle(rig);
    const gone = rig.session.open('gone');
    rig.settings.set('instrument', 'drums');
    await assert.rejects(gone, /no longer in the library/);
    await until(() => loadedAs(rig, 'drums'), 'A reopened as drums');
    assert.equal(rig.session.songId, 'A');
    assert.deepEqual(rig.said, ['Your part is now Bass.', 'Your part is now Guitar.', 'Your part is now Drums.']);
  });

  test('two changes within one reopen keep the song open and its stems loaded', HARNESS_TEST, async (t) => {
    const rig = sessionRig(t);
    rig.addSong('q', { refs: ['guitar', 'drums', 'vocals'] });
    let closed = 0;
    rig.session.addEventListener('closed', () => { closed++; });
    await rig.session.open('q');
    await settle(rig);
    /** @type {(() => void)|null} */
    let release = null;
    rig.engineGate = (stem) => (stem === 'drums' ? new Promise((resolve) => { release = () => resolve(); }) : undefined);
    rig.settings.set('instrument', 'drums');
    await until(() => release, 'the reopen loading the engine');
    assert.equal(rig.session.loaded, false);
    rig.settings.set('instrument', 'vocals');
    /** @type {any} */ (release)();
    await until(() => loadedAs(rig, 'vocals'), 'the reopen as vocals');
    await settle(rig);
    assert.equal(rig.ioLoads('q'), 1, 'the stems were read once');
    assert.equal(closed, 0, 'the song was never closed');
    assert.deepEqual(rig.engine.calls.filter((c) => c[0] === 'unload'), []);
    assert.deepEqual([rig.store.get('song').instrument, rig.session.peaks?.max[0]], ['vocals', backing('vocals')]);
    assert.deepEqual(rig.said, ['Your part is now Drums.', 'Your part is now Vocals.']);
  });

  test('a song separated with a model this version does not know is refused before anything is published', HARNESS_TEST, async (t) => {
    const rig = sessionRig(t);
    rig.addSong('A', { refs: ['guitar'] });
    rig.addSong('X');
    rig.manifest('X').separation.modelId = 'demucs9';
    let loading = 0;
    rig.session.addEventListener('loading', () => { loading++; });
    await assert.rejects(rig.session.open('X'), /“X” was separated with a model this version does not know \(demucs9\)\./);
    assert.deepEqual([rig.session.songId, rig.session.loaded, rig.session.status, loading], [null, false, '', 0]);
    await rig.session.open('A');
    await settle(rig);
    await assert.rejects(rig.session.open('X'), /does not know/);
    assert.deepEqual([rig.session.songId, rig.session.loaded, rig.store.get('song').songId, loading], ['A', true, 'A', 1], 'the open song stays');
  });
});

describe('a song without its stems (SongSession on a stand-in engine)', () => {
  /** Take the stems from a song: its chords come from the mix. @param {any} rig @param {string} id @param {any} [separation] */
  const mixOnly = (rig, id, separation = { status: 'none', modelId: null, stems: [] }) => {
    const s = rig.lib.get(id);
    s.mixReady = true;
    s.m.separation = separation;
    s.m.analysis = { status: 'stage-a', stageB: 'pending' };
    Object.assign(s.a, { stageB: 'pending', intensity: null });
    s.a.inputs.stemsModelId = 'mix';
  };
  const facts = ({ session }) => [session.mixOnly, session.canMutePart, session.instrumentStem, session.engine.mixer.instrumentStem];

  test('one track at 0 dB from the mix, no own part, no repair, and its volume is not saved', HARNESS_TEST, async (t) => {
    const rig = sessionRig(t);
    rig.addSong('s');
    mixOnly(rig, 's');
    rig.manifest('s').user.mix = { guitar: MUTED, other: { mute: true, solo: false, volDb: -20 } };
    await rig.session.open('s');
    await settle(rig);
    assert.deepEqual(facts(rig), [true, false, null, null]);
    assert.deepEqual([rig.store.get('song').mixOnly, rig.store.get('song').stems, rig.store.get('song').modelId], [true, ['other'], null]);
    assert.deepEqual([rig.engine.stems, rig.repairs, rig.errors], [{ other: OPEN }, [], []], 'neither muted nor repaired');
    assert.equal(rig.session.peaks?.max[0], Math.fround(level16('other') * PCM_SCALE), 'the overview is that of the whole song');
    assert.ok(rig.session.analysis.chords, 'the chords are there');
    rig.session.setStem('other', { volDb: -6 });
    assert.equal(rig.engine.stems.other.volDb, -6);
    rig.session.toggleGuide();
    assert.equal(rig.engine.stems.other.mute, false);
    await rig.session.flush();
    assert.deepEqual([rig.manifest('s').user.mix.other.volDb, rig.manifest('s').user.mixPart], [-20, null]);
    // Another instrument only gets its name.
    rig.settings.set('instrument', 'bass');
    await settle(rig);
    assert.deepEqual([rig.session.instrument, rig.engine.calls.filter((c) => c[0] === 'load').length], ['bass', 1]);
    assert.deepEqual(rig.said, ['This needs the separated song.', 'Your part is now Bass.']);
  });

  test('neither separated nor ready: refused, with the reason', HARNESS_TEST, async (t) => {
    const rig = sessionRig(t);
    rig.addSong('s');
    mixOnly(rig, 's');
    rig.lib.get('s').mixReady = false;
    await assert.rejects(rig.session.open('s'), /“s” is not separated yet\. Resume its import first\./);
    rig.repairs.push({ songId: 's', kind: 'import', status: 'running' });
    await assert.rejects(rig.session.open('s'), /“s” is still importing\./);
    rig.repairs.pop();
    assert.equal(rig.session.songId, null);
  });

  test('opened during its own import, it takes the stems only when the user loads them; the loop stays', HARNESS_TEST, async (t) => {
    const rig = sessionRig(t);
    rig.addSong('own', { refs: ['guitar'] });
    const whole = structuredClone(rig.lib.get('own'));
    mixOnly(rig, 'own', { status: 'running', modelId: 'htdemucs6s', stems: [] });
    rig.repairs.push({ songId: 'own', kind: 'import', status: 'running' });
    await rig.session.open('own');
    await settle(rig);
    assert.deepEqual(facts(rig), [true, false, null, null]);
    rig.session.setTempo(80);
    await rig.session.setLoop({ enabled: true, fromSection: 1, toSection: 2 });
    await rig.session.flush();
    const { user } = rig.manifest('own');
    Object.assign(rig.lib.get('own'), whole, { m: { ...whole.m, user } });
    await settle(rig);
    assert.equal(rig.session.mixOnly, true, 'nothing reloads by itself');
    rig.repairs.pop();
    rig.engine.state = 'playing';
    await rig.session.loadStems();
    await settle(rig);
    assert.deepEqual(facts(rig), [false, true, 'guitar', 'guitar']);
    assert.deepEqual([rig.store.get('song').mixOnly, rig.engine.state], [false, 'paused']);
    assert.deepEqual([rig.store.get('loop'), rig.engine.tempoPct], [{ enabled: true, fromSection: 1, toSection: 2 }, 80]);
    assert.deepEqual([rig.ioLoads('own'), rig.repairs, rig.errors], [2, [], []]);
    await rig.session.loadStems();
    assert.equal(rig.ioLoads('own'), 2, 'they are loaded');
  });

  test('without bars: it opens and seeks on equal parts, and nothing shows them as an analysis', HARNESS_TEST, async (t) => {
    const rig = sessionRig(t, { follow: true });
    rig.addSong('s');
    mixOnly(rig, 's');
    rig.manifest('s').analysis = { status: 'failed', stageB: 'failed', error: NO_ANALYSIS };
    rig.lib.get('s').a = null;
    await rig.session.open('s');
    await settle(rig);
    assert.deepEqual([rig.session.noBars, rig.session.analysis, rig.session.localBpm(), rig.repairs], [true, null, null, []]);
    assert.equal(rig.session.status, 'The bars of this song are not known.');
    assert.ok(rig.session.grid.nBars > 0);
    rig.session.toggleCountIn();
    rig.session.setCountIn({ enabled: true });
    assert.equal(rig.store.get('countIn').enabled, false);
    assert.equal(rig.said.at(-1), 'The bars of this song are not known.');
    rig.said.length = 0;
    assert.equal(rig.session.tap(1000), null);
    assert.deepEqual(rig.said, ['The bars of this song are not known.']);
    // With its stems it has a part to mute, but still no bars.
    const s = rig.lib.get('s');
    s.m.separation = { status: 'done', modelId: 'htdemucs6s', stems: STEMS_6.map((name) => ({ name })) };
    await rig.session.loadStems();
    await settle(rig);
    assert.deepEqual([facts(rig), rig.session.noBars, rig.repairs], [[false, true, 'guitar', 'guitar'], true, []]);
    assert.deepEqual([rig.store.get('follow').code, rig.store.get('follow').reason], ['no-bars', 'The bars of this song are not known.']);
  });
});

describe('a reopen that fails is not retried (SongSession on a stand-in engine)', () => {
  // An instrument change reopens the open song. A reopen that failed before it left the song (the song gone from the
  // library, or its separation back to 'running' as a re-import of the open song writes it) left the song loaded on
  // its old part, so the catch-up in open() saw that part still differing from the setting and reopened the song
  // again: a read and an error on every turn without end. The bad reads below end after LIMIT, so a loop, if there
  // is one, ends on its own and is counted instead of hanging the process (its turns need no timer, so no test
  // timeout could stop it).
  const LIMIT = 50;
  /** @param {any} m */
  const running = (m) => ({ ...m, separation: { ...m.separation, status: 'running' } });
  const gone = () => null;
  /**
   * From now on `songs.get(id)` reads `bad(manifest)`, at most LIMIT times (`restore()` ends it sooner); `onRead`
   * runs at each bad read.
   * @param {any} rig @param {string} id @param {(m: any) => any} bad @param {() => void} [onRead]
   */
  const breakSong = (rig, id, bad, onRead) => {
    const get = rig.songs.get;
    const probe = { reads: 0, restore() { rig.songs.get = get; } };
    rig.songs.get = async (/** @type {string} */ sid) => {
      const m = await get.call(rig.songs, sid);
      if (sid !== id || probe.reads >= LIMIT) return m;
      probe.reads++;
      onRead?.();
      return bad(m);
    };
    return probe;
  };
  /** Counts the session's 'loading' events, one per open that got past its checks. @param {any} rig */
  const loadings = (rig) => {
    const n = { count: 0 };
    rig.session.addEventListener('loading', () => { n.count++; });
    return n;
  };
  /** Lets everything that follows a change run out, a reopen loop through its LIMIT reads too. @param {any} rig */
  const quiet = async (rig) => {
    for (let i = 0; i < 30; i++) await tick();
    await settle(rig);
  };

  test('separation back to running: one alert, one read; the song plays on with its old part and overview', HARNESS_TEST, async (t) => {
    t.mock.method(console, 'warn', () => {});
    const rig = sessionRig(t);
    rig.addSong('s');
    await rig.session.open('s');
    await settle(rig);
    assert.deepEqual([loadedAs(rig, 'guitar'), rig.session.peaks?.max[0]], [true, backing('guitar')]);
    rig.engine.state = 'playing';
    const loading = loadings(rig);
    const probe = breakSong(rig, 's', running);
    rig.settings.set('instrument', 'bass');
    await quiet(rig);
    assert.deepEqual([probe.reads, rig.errors, loading.count], [1, ['Could not reopen the song: “s” is not separated yet. Resume its import first.'], 0]);
    assert.equal(loadedAs(rig, 'guitar'), true, 'still loaded on the old part');
    assert.deepEqual([rig.session.instrument, rig.store.get('song').instrument, rig.session.status], ['guitar', 'guitar', '']);
    assert.equal(rig.engine.state, 'playing', 'playback was not stopped');
    assert.equal(rig.session.peaks?.max[0], backing('guitar'), 'the overview the change dropped is back');
    assert.deepEqual(rig.said, ['Your part is now Bass.']);
    // Once the song reads as separated again, opening it applies the setting.
    probe.restore();
    await rig.session.open('s');
    await settle(rig);
    assert.equal(loadedAs(rig, 'bass'), true);
    assert.equal(rig.errors.length, 1);
  });

  test('no longer in the library: one alert, one read', HARNESS_TEST, async (t) => {
    t.mock.method(console, 'warn', () => {});
    const rig = sessionRig(t);
    rig.addSong('d');
    await rig.session.open('d');
    await settle(rig);
    const loading = loadings(rig);
    const probe = breakSong(rig, 'd', gone);
    rig.settings.set('instrument', 'bass');
    await quiet(rig);
    assert.deepEqual([probe.reads, rig.errors, loading.count], [1, ['Could not reopen the song: this song is no longer in the library'], 0]);
    assert.equal(loadedAs(rig, 'guitar'), true);
  });

  test('an open of another song fails after a change, and the catch-up reopen of the open song fails too: two alerts, then nothing', HARNESS_TEST, async (t) => {
    t.mock.method(console, 'warn', () => {});
    const rig = sessionRig(t);
    rig.addSong('C', { refs: ['guitar', 'drums'] });
    await rig.session.open('C');
    await settle(rig);
    const loading = loadings(rig);
    const probe = breakSong(rig, 'C', running);
    // The library view puts a failed open on the bus as “title”: message; the same list here.
    const other = rig.session.open('gone').catch((e) => { rig.errors.push(`“gone”: ${e.message}`); });
    rig.settings.set('instrument', 'drums');
    await other;
    await quiet(rig);
    assert.deepEqual(rig.errors, ['“gone”: this song is no longer in the library', 'Could not reopen the song: “C” is not separated yet. Resume its import first.']);
    assert.deepEqual([probe.reads, loading.count], [1, 0]);
    assert.deepEqual([loadedAs(rig, 'guitar'), rig.session.songId], [true, 'C']);
    assert.deepEqual(rig.said, ['Your part is now Drums.']);
  });

  test('a failed reopen of a song left unloaded (a superseded reopen, or its first open still loading) closes it: one alert', HARNESS_TEST, async (t) => {
    t.mock.method(console, 'warn', () => {});
    // Two quick changes: the second reopen supersedes the first while the engine loads, then fails before it loads.
    const rig = sessionRig(t);
    rig.addSong('u', { refs: ['guitar', 'drums', 'vocals'] });
    await rig.session.open('u');
    await settle(rig);
    let closed = 0;
    rig.session.addEventListener('closed', () => { closed++; });
    /** @type {(() => void)|null} */
    let release = null;
    rig.engineGate = (stem) => (stem === 'drums' ? new Promise((resolve) => { release = () => resolve(); }) : undefined);
    rig.settings.set('instrument', 'drums');
    await until(() => release, 'the reopen loading the engine');
    const loading = loadings(rig);
    const probe = breakSong(rig, 'u', running);
    rig.settings.set('instrument', 'vocals');
    /** @type {any} */ (release)();
    await quiet(rig);
    assert.deepEqual([probe.reads, rig.errors, loading.count], [1, ['Could not reopen the song: “u” is not separated yet. Resume its import first.'], 0]);
    assert.deepEqual([rig.session.songId, rig.session.loaded, rig.session.status, rig.store.get('song'), closed], [null, false, '', null, 1]);

    // A change while the song first loads its stems: its reopen fails before it loads.
    const first = sessionRig(t);
    first.addSong('first', { refs: ['guitar', 'bass'] });
    /** @type {() => void} */
    let done = () => {};
    io.hold = (id) => (id === 'first' ? new Promise((resolve) => { done = resolve; }) : undefined);
    const opening = first.session.open('first');
    await until(() => first.ioLoads('first') === 1, 'the first open loading its stems');
    const firstProbe = breakSong(first, 'first', gone);
    first.settings.set('instrument', 'bass');
    io.hold = null;
    done();
    await opening;
    await quiet(first);
    assert.deepEqual([firstProbe.reads, first.errors], [1, ['Could not reopen the song: this song is no longer in the library']]);
    assert.deepEqual([first.session.songId, first.session.loaded, first.session.status, first.store.get('song')], [null, false, '', null]);
    assert.equal(first.engine.calls.filter((c) => c[0] === 'load').length, 0, 'never loaded');
  });

  test('a reopen that fails while it loads, or that a close overtakes, leaves the song closed: one alert, no further open', HARNESS_TEST, async (t) => {
    t.mock.method(console, 'warn', () => {});
    // The engine refuses the new part: the song had already left its old part, so it is closed.
    const rig = sessionRig(t);
    rig.addSong('e', { refs: ['guitar', 'bass'] });
    await rig.session.open('e');
    await settle(rig);
    const loading = loadings(rig);
    rig.engineGate = (stem) => (stem === 'bass' ? Promise.reject(new Error('the engine could not load bass')) : undefined);
    rig.settings.set('instrument', 'bass');
    await quiet(rig);
    assert.deepEqual([rig.errors, loading.count], [['Could not reopen the song: the engine could not load bass'], 1]);
    assert.deepEqual([rig.session.songId, rig.session.loaded, rig.store.get('song')], [null, false, null]);
    assert.equal(rig.engine.song, null, 'the engine let go of the closed song');

    // A close while the failing reopen reads the song.
    const c = sessionRig(t);
    c.addSong('c');
    await c.session.open('c');
    await settle(c);
    const cLoading = loadings(c);
    /** @type {Promise<void>|null} */
    let closing = null;
    const probe = breakSong(c, 'c', gone, () => { closing ??= c.session.close(); });
    c.settings.set('instrument', 'vocals');
    await quiet(c);
    await closing;
    assert.deepEqual([probe.reads, c.errors, cLoading.count], [1, ['Could not reopen the song: this song is no longer in the library'], 0]);
    assert.deepEqual([c.session.songId, c.store.get('song')], [null, null]);
  });

  // Nothing is left stuck either. A regrid of the open song, running while its reopen fails at its checks, still
  // ends: before, the failed request counted as leaving the song, so the job skipped its reload and its status
  // ("Updating the beat grid…" for good, with busy false). And a failed open that leaves a song half-loaded (its
  // reopen or first open superseded while it loaded) closes it: before, an open of ANOTHER song that failed left
  // "Loading “…”…" for good.
  /** `n` macrotasks, for a wait while the test itself holds the session's queue (settle() would never return). */
  const ticks = async (/** @type {number} */ n) => { for (let i = 0; i < n; i++) await tick(); };
  /** @param {any} rig */
  const engineLoads = (rig) => rig.engine.calls.filter((/** @type {any[]} */ c) => c[0] === 'load').length;
  /** @param {any} rig */
  const regridJob = (rig) => rig.repairs.find((/** @type {any} */ j) => j.kind === 'regrid' && j.status === 'running');

  test('a grid-tools regrid during a reopen that fails at its checks still applies: its status clears, the new grid loads', HARNESS_TEST, async (t) => {
    t.mock.method(console, 'warn', () => {});
    const rig = sessionRig(t);
    rig.addSong('g');
    await rig.session.open('g');
    await settle(rig);
    const before = engineLoads(rig);
    const regridding = rig.session.regrid({ meter: 3 });
    await until(() => regridJob(rig), 'the regrid job');
    assert.deepEqual([rig.session.status, rig.session.busy], ['Updating the beat grid…', true]);
    const probe = breakSong(rig, 'g', running);
    rig.settings.set('instrument', 'bass');
    await quiet(rig);
    assert.deepEqual([probe.reads, rig.errors], [1, ['Could not reopen the song: “g” is not separated yet. Resume its import first.']]);
    probe.restore();
    regridJob(rig).finish();
    await regridding;
    await settle(rig);
    assert.deepEqual([rig.session.status, rig.session.busy, rig.session.regridding], ['', false, false]);
    assert.equal(engineLoads(rig), before + 1, 'the new grid loaded');
    assert.deepEqual([loadedAs(rig, 'guitar'), rig.manifest('g').user.meter], [true, 3]);
    assert.match(rig.said.at(-1), /^Beat grid updated: /);
    assert.equal(rig.errors.length, 1);
  });

  test('the automatic regrid during a reopen that fails at its checks still waits for the pause, then applies', HARNESS_TEST, async (t) => {
    t.mock.method(console, 'warn', () => {});
    const rig = sessionRig(t);
    rig.addSong('a');
    await rig.session.open('a');
    await settle(rig);
    const before = engineLoads(rig);
    rig.engine.state = 'playing';
    const regridding = rig.session.regrid({}, { auto: true });
    await until(() => regridJob(rig), 'the regrid job');
    assert.equal(rig.session.status, 'Updating the beat grid…');
    const probe = breakSong(rig, 'a', running);
    rig.settings.set('instrument', 'drums');
    await quiet(rig);
    assert.deepEqual([probe.reads, rig.errors.length], [1, 1]);
    probe.restore();
    regridJob(rig).finish();
    await quiet(rig);
    // Still playing: the new grid waits for the pause, and the music is not stopped for it.
    assert.deepEqual([rig.session.status, rig.session.busy, engineLoads(rig), rig.engine.state],
      ['Analysis updated: the new beat grid applies when you pause.', true, before, 'playing']);
    rig.engine.state = 'paused';
    rig.engine.dispatchEvent(new CustomEvent(ENGINE_EV.TRANSPORT, { detail: { state: 'paused' } }));
    await regridding;
    await settle(rig);
    assert.deepEqual([rig.session.status, rig.session.busy, engineLoads(rig)], ['', false, before + 1]);
    assert.match(rig.said.at(-1), /^Beat grid updated: /);
  });

  test('a close, or a reopen that gets past its checks, still ends a regrid of the song it left', HARNESS_TEST, async (t) => {
    t.mock.method(console, 'warn', () => {});
    // A close while the automatic regrid waits for the pause: the wait ends, nothing loads.
    const rig = sessionRig(t);
    rig.addSong('w');
    await rig.session.open('w');
    await settle(rig);
    const before = engineLoads(rig);
    rig.engine.state = 'playing';
    const regridding = rig.session.regrid({}, { auto: true });
    await until(() => regridJob(rig), 'the regrid job');
    regridJob(rig).finish();
    await quiet(rig);
    assert.equal(rig.session.status, 'Analysis updated: the new beat grid applies when you pause.');
    await rig.session.close();
    await regridding;
    await settle(rig);
    assert.deepEqual([rig.session.songId, rig.session.status, rig.session.busy, engineLoads(rig)], [null, '', false, before]);

    // A switch that reopens the song (§14.4: the regrid then leaves the reload to the reopen).
    const r = sessionRig(t);
    r.addSong('r', { refs: ['guitar', 'bass'] });
    await r.session.open('r');
    await settle(r);
    const regriddingR = r.session.regrid({ meter: 3 });
    await until(() => regridJob(r), 'the regrid job');
    r.settings.set('instrument', 'bass');
    await quiet(r);
    assert.equal(loadedAs(r, 'bass'), true);
    const reopened = engineLoads(r);
    regridJob(r).finish();
    await regriddingR;
    await settle(r);
    assert.deepEqual([engineLoads(r), r.session.status, r.session.busy, r.errors], [reopened, '', false, []]);
    assert.equal(r.said.some((s) => s.startsWith('Beat grid updated')), false);
  });

  test('an open of another song that fails while a song is half-loaded (reloading for a change, or first loading) closes it: one alert', HARNESS_TEST, async (t) => {
    t.mock.method(console, 'warn', () => {});
    // The open song reloads for a change of part; the library opens a song that is gone meanwhile.
    const rig = sessionRig(t);
    rig.addSong('u', { refs: ['guitar', 'drums'] });
    await rig.session.open('u');
    await settle(rig);
    let closed = 0;
    rig.session.addEventListener('closed', () => { closed++; });
    /** @type {(() => void)|null} */
    let release = null;
    rig.engineGate = (stem) => (stem === 'drums' ? new Promise((resolve) => { release = () => resolve(); }) : undefined);
    rig.settings.set('instrument', 'drums');
    await until(() => release, 'the reopen loading the engine');
    const other = rig.session.open('gone').catch((e) => { rig.errors.push(`“gone”: ${e.message}`); });
    /** @type {any} */ (release)();
    await other;
    await quiet(rig);
    assert.deepEqual(rig.errors, ['“gone”: this song is no longer in the library']);
    assert.deepEqual([rig.session.songId, rig.session.loaded, rig.session.status, rig.store.get('song'), closed], [null, false, '', null, 1]);
    assert.equal(rig.engine.song, null, 'the engine let go of the closed song');

    // A song still loading its stems for its first open; the library opens a song that is gone meanwhile.
    const first = sessionRig(t);
    first.addSong('fresh');
    /** @type {() => void} */
    let done = () => {};
    io.hold = (id) => (id === 'fresh' ? new Promise((resolve) => { done = resolve; }) : undefined);
    const opening = first.session.open('fresh');
    await until(() => first.ioLoads('fresh') === 1, 'the first open loading its stems');
    const other2 = first.session.open('gone').catch((e) => { first.errors.push(`“gone”: ${e.message}`); });
    io.hold = null;
    done();
    await opening;
    await other2;
    await quiet(first);
    assert.deepEqual(first.errors, ['“gone”: this song is no longer in the library']);
    assert.deepEqual([first.session.songId, first.session.loaded, first.session.status, first.store.get('song')], [null, false, '', null]);
  });

  test('the automatic regrid waiting for the pause: a failed reopen keeps it waiting, and playing again before it loads defers it', HARNESS_TEST, async (t) => {
    t.mock.method(console, 'warn', () => {});
    const rig = sessionRig(t);
    rig.addSong('p');
    await rig.session.open('p');
    await settle(rig);
    const before = engineLoads(rig);
    const transport = (/** @type {string} */ state) => {
      rig.engine.state = state;
      rig.engine.dispatchEvent(new CustomEvent(ENGINE_EV.TRANSPORT, { detail: { state } }));
    };
    rig.engine.state = 'playing';
    const regridding = rig.session.regrid({}, { auto: true });
    await until(() => regridJob(rig), 'the regrid job');
    regridJob(rig).finish();
    await quiet(rig);
    const WAITING = ['Analysis updated: the new beat grid applies when you pause.', true, before, 'playing'];
    const state = () => [rig.session.status, rig.session.busy, engineLoads(rig), rig.engine.state];
    assert.deepEqual(state(), WAITING);
    // The reopen of a change fails at its checks while the regrid waits: it goes on waiting.
    const probe = breakSong(rig, 'p', running);
    rig.settings.set('instrument', 'bass');
    await quiet(rig);
    probe.restore();
    assert.deepEqual([probe.reads, rig.errors.length], [1, 1]);
    assert.deepEqual(state(), WAITING);
    // Back to guitar (the song's part: only renamed), so the failed open below has no change to catch up on; with
    // one pending it would reopen the song, which ends the regrid as any reopen does.
    rig.settings.set('instrument', 'guitar');
    await quiet(rig);
    assert.deepEqual(state(), WAITING);
    // The player pauses while an open of a song that is gone holds the queue, then plays again before that open fails:
    // the load waits for the next pause instead of stopping the music.
    /** @type {() => void} */
    let letGo = () => {};
    const get = rig.songs.get;
    rig.songs.get = async (/** @type {string} */ id) => {
      if (id === 'gone') await new Promise((resolve) => { letGo = () => resolve(undefined); });
      return get.call(rig.songs, id);
    };
    const other = rig.session.open('gone').catch((e) => { rig.errors.push(`“gone”: ${e.message}`); });
    await ticks(10); // not quiet(): its settle() would wait for the open this test holds
    transport('paused');
    await tick();
    transport('playing');
    letGo();
    await other;
    await quiet(rig);
    rig.songs.get = get;
    assert.deepEqual(rig.errors.at(-1), '“gone”: this song is no longer in the library');
    assert.deepEqual(state(), WAITING);
    // The player pauses, then plays again while the load reads the song: it waits again, the music is not stopped.
    /** @type {(() => void)|null} */
    let readDone = null;
    rig.songs.get = async (/** @type {string} */ id) => {
      if (id === 'p' && !readDone) await new Promise((resolve) => { readDone = () => resolve(undefined); });
      return get.call(rig.songs, id);
    };
    transport('paused');
    await until(() => readDone, 'the load reading the song');
    transport('playing');
    /** @type {any} */ (readDone)();
    await quiet(rig);
    rig.songs.get = get;
    assert.deepEqual(state(), WAITING);
    transport('paused');
    await regridding;
    await settle(rig);
    assert.deepEqual([rig.session.status, rig.session.busy, engineLoads(rig)], ['', false, before + 1]);
    assert.deepEqual([rig.session.analysis.regrids, rig.engine.song.analysis.regrids], [1, 1]);
    assert.match(rig.said.at(-1), /^Beat grid updated: /);
  });

  test('a regrid\'s reload is not undone by a request that fails meanwhile, and nothing is announced for a song it never loaded', HARNESS_TEST, async (t) => {
    t.mock.method(console, 'warn', () => {});
    // An open of a song that is gone, asked while the reload loads the engine: the session and the engine both end
    // with the regridded analysis.
    const rig = sessionRig(t);
    rig.addSong('m');
    await rig.session.open('m');
    await settle(rig);
    const regridding = rig.session.regrid({ meter: 3 });
    await until(() => regridJob(rig), 'the regrid job');
    /** @type {(() => void)|null} */
    let release = null;
    rig.engineGate = () => new Promise((resolve) => { release = () => resolve(); });
    regridJob(rig).finish();
    await until(() => release, 'the reload loading the engine');
    rig.engineGate = null;
    const other = rig.session.open('gone').catch((e) => { rig.errors.push(`“gone”: ${e.message}`); });
    /** @type {any} */ (release)();
    await other;
    await regridding;
    await settle(rig);
    assert.deepEqual(rig.errors, ['“gone”: this song is no longer in the library']);
    assert.deepEqual([rig.session.analysis.regrids, rig.engine.song.analysis.regrids], [1, 1], 'session and engine agree');
    assert.deepEqual([rig.session.status, rig.session.busy, loadedAs(rig, 'guitar')], ['', false, true]);
    assert.match(rig.said.at(-1), /^Beat grid updated: /);

    // The regrid job of song 1 ends while an open of song 2 is still before its checks: song 2 opens, and neither its
    // grid nor song 1's is announced.
    const two = sessionRig(t);
    two.addSong('one');
    two.addSong('two');
    await two.session.open('one');
    await settle(two);
    const regriddingOne = two.session.regrid({ meter: 3 });
    await until(() => regridJob(two), 'the regrid job');
    /** @type {() => void} */
    let letGo = () => {};
    const get = two.songs.get;
    two.songs.get = async (/** @type {string} */ id) => {
      if (id === 'two') await new Promise((resolve) => { letGo = () => resolve(undefined); });
      return get.call(two.songs, id);
    };
    const opening = two.session.open('two');
    await ticks(10);
    regridJob(two).finish();
    await ticks(10);
    two.songs.get = get;
    letGo();
    await opening;
    await regriddingOne;
    await settle(two);
    assert.deepEqual([two.session.songId, two.session.status, two.session.busy], ['two', '', false]);
    assert.equal(two.said.some((s) => /^Beat grid updated/.test(s)), false);
  });

  test('a reload whose song data is gone announces nothing; a repair\'s reload is not undone by a request that fails meanwhile', HARNESS_TEST, async (t) => {
    t.mock.method(console, 'warn', () => {});
    // A grid-tools regrid whose reload finds no analysis while the song stays open: no "Beat grid updated".
    const rig = sessionRig(t);
    rig.addSong('n');
    await rig.session.open('n');
    await settle(rig);
    const before = engineLoads(rig);
    const regridding = rig.session.regrid({ meter: 3 });
    await until(() => regridJob(rig), 'the regrid job');
    const loadAnalysis = rig.songs.loadAnalysis;
    rig.songs.loadAnalysis = async () => null;
    regridJob(rig).finish();
    await regridding;
    await settle(rig);
    rig.songs.loadAnalysis = loadAnalysis;
    assert.deepEqual([rig.session.status, rig.session.busy, loadedAs(rig, 'guitar'), engineLoads(rig)], ['', false, true, before]);
    assert.equal(rig.said.some((s) => /^Beat grid updated/.test(s)), false);

    // A switch to bass builds its reference; an open of a song that is gone is asked while the repair's reload reads
    // the song. The reload still lands, so "ready" is true: the session holds the bass rates.
    const rep = sessionRig(t);
    rep.addSong('r');
    await rep.session.open('r');
    await settle(rep);
    rep.settings.set('instrument', 'bass');
    await until(() => loadedAs(rep, 'bass') && rep.repairs.length === 1, 'the reopen as bass and its repair');
    /** @type {(() => void)|null} */
    let readDone = null;
    const get = rep.songs.get;
    rep.songs.get = async (/** @type {string} */ id) => {
      if (id === 'r' && !readDone) await new Promise((resolve) => { readDone = () => resolve(undefined); });
      return get.call(rep.songs, id);
    };
    rep.repairs[0].finish();
    await until(() => readDone, 'the repair\'s reload reading the song');
    const other = rep.session.open('gone').catch((e) => { rep.errors.push(`“gone”: ${e.message}`); });
    /** @type {any} */ (readDone)();
    await other;
    await settle(rep);
    rep.songs.get = get;
    assert.deepEqual(rep.errors, ['“gone”: this song is no longer in the library']);
    assert.deepEqual(rep.session.analysis.intensity.parts.bass, rates('bass'), 'the session holds the bass rates');
    assert.deepEqual(rep.said, ['Your part is now Bass.', 'Follow mode is ready for your bass part.']);
    assert.deepEqual([rep.session.status, rep.session.busy, loadedAs(rep, 'bass')], ['', false, true]);
  });
});

describe('Play, Pause and Stop while playback is still starting', () => {
  /** A session whose next play waits at `at`; `go()` lets it start. */
  async function startingRig(/** @type {any} */ t, /** @type {'resumeGate'|'playGate'} */ at) {
    const rig = sessionRig(t);
    rig.acState = 'suspended';
    rig.addSong('s');
    await rig.session.open('s');
    await settle(rig);
    /** @type {() => void} */ let go = () => {};
    rig[at] = new Promise((r) => { go = () => r(undefined); });
    return { rig, go, plays: () => rig.engine.calls.filter((/** @type {any[]} */ c) => c[0] === 'play').length };
  }

  for (const at of /** @type {const} */ (['resumeGate', 'playGate'])) {
    for (const how of /** @type {const} */ (['pause', 'stop', 'togglePlay'])) {
      test(`${how} cancels a play held at ${at}; the next press plays`, HARNESS_TEST, async (t) => {
        const { rig, go } = await startingRig(t, at);
        const pressed = rig.session.togglePlay();
        await tick();
        await rig.session[how]();
        go();
        assert.equal(await pressed, null);
        assert.notEqual(rig.engine.state, 'playing');
        assert.deepEqual(rig.errors, []);
        await rig.session.togglePlay();
        assert.equal(rig.engine.state, 'playing');
      });
    }
  }

  test('a second play() call does not start twice, and closing the song cancels the start', HARNESS_TEST, async (t) => {
    const { rig, go, plays } = await startingRig(t, 'resumeGate');
    const first = rig.session.play();
    assert.equal(await rig.session.play(), null);
    const engine = rig.engine;
    await rig.session.close();
    go();
    assert.equal(await first, null);
    assert.equal(plays(), 0);
    assert.equal(engine.state, 'stopped');
  });
});
