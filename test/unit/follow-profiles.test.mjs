// Follower profiles per stem (instruments round, js/follow/profile.js, ARCHITECTURE.md D30): the profile table,
// the reference header that carries a profile (and stays byte-identical for the default one), the live front end
// that applies it, and the band-part fixtures (test/fixtures/band-parts.mjs) followed with each stem's profile.
// Prints a JSON summary of the measured band-part results.
//
//   node --test test/unit/follow-profiles.test.mjs

import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { FOLLOW_DEFAULTS, FOLLOW_PROFILES, followProfile, profileOfRef } from '../../js/follow/profile.js';
import { computeReference, encodeRef, decodeRef, scaleFloorOf } from '../../js/follow/reference.js';
import { FeatureExtractor, Framer } from '../../js/follow/features.js';
import { Follower } from '../../js/follow/follower.js';
import { GATE } from '../../js/follow/gate.js';
import { makeFixture, fixtureGrid, renderPart, SR } from '../fixtures/ks-guitar.mjs';
import { bassPart, drumPart, bassScore, partGrid } from '../fixtures/band-parts.mjs';

/** @type {Record<string, any>} */
const summary = {};

after(() => {
  process.stdout.write(`follow-profiles summary ${JSON.stringify(summary, null, 1)}\n`);
});

/** The header keys of a default-profile reference with per-bar values, in order (encodeRef's JSON). */
const DEFAULT_HEADER_KEYS = Object.freeze(['version', 'sr', 'hop', 'nfft', 'NB', 'D', 'fps', 'nRef', 'nLR', 'lowresHop', 'lowresWin', 'lowresPhase',
  'causal', 'gate', 'fZeroedWhenInactive', 'onsetScaleFloor', 'modelId', 'stem', 'songId', 'createdAt', 'instrumentOnsetRate', 'instrumentActiveFrac']);

/**
 * The JSON header of an encoded reference.
 * @param {ArrayBuffer} buf
 * @returns {Record<string, any>}
 */
function headerOf(buf) {
  const hb = new DataView(buf).getUint32(4, true);
  return JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 8, hb)).replace(/\0+$/, ''));
}

/** @param {ArrayBuffer|ArrayBufferView} b */
function sha1(b) {
  const u8 = b instanceof ArrayBuffer ? new Uint8Array(b) : new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
  return createHash('sha1').update(u8).digest('hex');
}

/** 20 s of the steady fixture's reference stem and a 10-bar grid (the golden default-profile reference). */
function goldenInput() {
  const x = makeFixture('steady', { seed: 2 }).ref.subarray(0, 20 * SR);
  const grid = fixtureGrid(20);
  grid.bars = grid.bars.slice(0, 10);
  grid.bars[9].end = 20;
  return { x, grid };
}

// =============================================================================================
describe('the profile table (profile.js)', () => {
  test('defaults are today\'s follower; named profiles per stem; followProfile resolves and freezes; other stems get the default', () => {
    assert.deepEqual({ ...FOLLOW_DEFAULTS }, { id: 'default', onsetPow: 1, coarseIncMinActive: 0, gateOpenDb: GATE.openDb, gateCloseDb: GATE.closeDb, gateHoldS: 0, liveLpFloorDb: GATE.lpFloorDb, deadReckonOnsetMax: null });
    assert.deepEqual([GATE.openDb, GATE.closeDb, GATE.lpFloorDb], [-20, -26, -40]);
    assert.ok(Object.isFrozen(FOLLOW_DEFAULTS) && Object.isFrozen(FOLLOW_PROFILES));
    assert.deepEqual(Object.keys(FOLLOW_PROFILES), ['bass', 'drums', 'vocals']);
    for (const p of Object.values(FOLLOW_PROFILES)) assert.ok(Object.isFrozen(p));
    assert.deepEqual({ ...followProfile('bass') }, { ...FOLLOW_DEFAULTS, id: 'bass', onsetPow: 0.15, coarseIncMinActive: 0.7 });
    assert.deepEqual({ ...followProfile('drums') }, { ...FOLLOW_DEFAULTS, id: 'drums', gateHoldS: 0.5, deadReckonOnsetMax: 0.2 });
    assert.deepEqual({ ...followProfile('vocals') }, { ...FOLLOW_DEFAULTS, id: 'vocals', gateOpenDb: -30, gateCloseDb: -36, liveLpFloorDb: -30 });
    for (const stem of ['guitar', 'piano', 'other', '', null, undefined, 'Bass', 'toString', '__proto__', 'constructor']) {
      const p = followProfile(/** @type {any} */ (stem));
      assert.deepEqual({ ...p }, { ...FOLLOW_DEFAULTS }, `followProfile(${String(stem)})`);
      assert.ok(Object.isFrozen(p));
    }
    assert.ok(Object.isFrozen(followProfile('bass')));
  });

  test('profileOfRef: a header without a profile (every reference before the instruments round) is the default; a profile round-trips', () => {
    for (const meta of [undefined, null, {}, { version: 2, gate: { openDb: -20 }, onsetScaleFloor: 3 }]) assert.deepEqual({ ...profileOfRef(meta) }, { ...FOLLOW_DEFAULTS });
    for (const stem of ['bass', 'drums', 'vocals']) {
      const meta = JSON.parse(JSON.stringify({ profile: followProfile(stem) }));
      assert.deepEqual({ ...profileOfRef(meta) }, { ...followProfile(stem) }, stem);
    }
    // A missing field takes the default.
    assert.deepEqual({ ...profileOfRef({ profile: { id: 'drums', gateHoldS: 0.5 } }) }, { ...FOLLOW_DEFAULTS, id: 'drums', gateHoldS: 0.5 });
    assert.ok(Object.isFrozen(profileOfRef({})));
  });
});

// =============================================================================================
describe('the reference header per profile', () => {
  test('default profile: golden header keys; guitar, piano and other identical except `stem`; golden bytes of the round-start code', () => {
    const { x, grid } = goldenInput();
    /** @type {Record<string, {buf: ArrayBuffer, hdr: Record<string, any>, ref: any}>} */
    const by = {};
    for (const stem of ['guitar', 'piano', 'other']) {
      const ref = computeReference(x, { sr: SR, grid, modelId: 'htdemucs6s', stem, songId: 'golden', createdAt: '2026-12-06T00:00:00.000Z' });
      const buf = encodeRef(ref);
      by[stem] = { buf, hdr: headerOf(buf), ref };
      assert.deepEqual(Object.keys(by[stem].hdr), DEFAULT_HEADER_KEYS, `${stem} header keys`);
      assert.deepEqual(Object.keys(by[stem].hdr.gate), ['lp0Db', 'lpFloorDb', 'openDb', 'closeDb', 'relFloorDb', 'p95Db']);
      assert.ok(!('onsetRawF' in ref), `${stem}: no compressed onset array`);
      assert.equal(by[stem].hdr.stem, stem);
    }
    for (const stem of ['piano', 'other']) {
      assert.deepEqual({ ...by[stem].hdr, stem: 'guitar' }, by.guitar.hdr, `${stem} header = guitar's but for stem`);
      assert.equal(by[stem].buf.byteLength, by.guitar.buf.byteLength);
      for (const k of ['F', 'active', 'lowres', 'onsetRaw']) assert.equal(sha1(by[stem].ref[k]), sha1(by.guitar.ref[k]), `${stem} ${k}`);
    }
    // SHA-1 of the encoded references as the round-start code (git c4a06f3) writes them: any change to the default
    // path changes these, and needs a FEATURE_VERSION bump (profile.js).
    assert.equal(sha1(by.guitar.buf), 'b6d2d577ec60594d32346c6e73ba46d46b59eb9e', 'guitar .bin');
    assert.equal(sha1(by.piano.buf), '744f2d8e8172c4017ded3e6b93da3c263b36abc1', 'piano .bin');
    assert.equal(sha1(by.other.buf), '7bcd12884c883ed94922241f8ee29984ff84487d', 'other .bin');
    // An explicit default profile is the same as none.
    const explicit = encodeRef(computeReference(x, { sr: SR, grid, modelId: 'htdemucs6s', stem: 'guitar', songId: 'golden', createdAt: '2026-12-06T00:00:00.000Z', profile: FOLLOW_DEFAULTS }));
    assert.equal(sha1(explicit), sha1(by.guitar.buf));
  });

  test('named profiles: `profile` (and for bass onsetScaleFloorF, onsetRawF) appended after createdAt; the gate carries the profile\'s levels', () => {
    const { x, grid } = goldenInput();
    const base = DEFAULT_HEADER_KEYS.slice(0, DEFAULT_HEADER_KEYS.indexOf('createdAt') + 1);
    const tail = ['instrumentOnsetRate', 'instrumentActiveFrac'];
    const want = { bass: ['profile', 'onsetScaleFloorF', 'onsetRawF'], drums: ['profile'], vocals: ['profile'] };
    for (const stem of /** @type {const} */ (['bass', 'drums', 'vocals'])) {
      const ref = computeReference(x, { sr: SR, grid, modelId: 'htdemucs6s', stem, songId: 'golden', createdAt: '2026-12-06T00:00:00.000Z' });
      const hdr = headerOf(encodeRef(ref));
      assert.deepEqual(Object.keys(hdr), [...base, ...want[stem], ...tail], `${stem} header keys`);
      assert.deepEqual(hdr.profile, JSON.parse(JSON.stringify(followProfile(stem))), `${stem} header profile`);
      const p = followProfile(stem);
      assert.deepEqual(Object.keys(hdr.gate), ['lp0Db', 'lpFloorDb', 'openDb', 'closeDb', 'relFloorDb', 'p95Db']);
      assert.deepEqual([hdr.gate.lp0Db, hdr.gate.lpFloorDb, hdr.gate.openDb, hdr.gate.closeDb, hdr.gate.relFloorDb], [GATE.lp0Db, GATE.lpFloorDb, p.gateOpenDb, p.gateCloseDb, GATE.relFloorDb]);
      assert.deepEqual({ ...profileOfRef(decodeRef(encodeRef(ref)).meta) }, { ...p }, `${stem}: the live side reads the same profile`);
      if (stem === 'bass') {
        assert.equal(hdr.onsetRawF, true);
        assert.ok(Number.isFinite(hdr.onsetScaleFloorF) && hdr.onsetScaleFloorF > 1e-3, `onsetScaleFloorF ${hdr.onsetScaleFloorF}`);
      }
    }
  });

  test('a compressed reference round-trips its onsetRawF; lengths are checked; a default one decodes without it', () => {
    const part = bassPart();
    const ref = computeReference(part.ref.subarray(0, 20 * SR), { sr: SR, grid: null, modelId: 'htdemucs6s', stem: 'bass', createdAt: 'x' });
    const raw = /** @type {Float32Array} */ (ref.onsetRawF);
    assert.ok(raw instanceof Float32Array && raw.length === ref.nRef);
    // Σ o_b^0.15 over 77 bands is much larger than Σ o_b on onset frames: a separate array, not a copy.
    let gt = 0;
    for (let i = 0; i < ref.nRef; i++) gt += raw[i] > ref.onsetRaw[i] ? 1 : 0;
    assert.ok(gt > 0.5 * ref.nRef, `${gt} of ${ref.nRef} frames`);
    const buf = encodeRef(ref);
    const hb = new DataView(buf).getUint32(4, true);
    const plain = 8 + hb + ref.nRef * ref.D * 4 + Math.ceil(ref.nRef / 4) * 4 + ref.nLR * ref.D * 4 + ref.nRef * 4;
    assert.equal(buf.byteLength, plain + ref.nRef * 4, 'onsetRawF follows onsetRaw');
    const back = decodeRef(buf);
    assert.deepEqual(back.onsetRawF, raw);
    assert.deepEqual(back.onsetRaw, ref.onsetRaw);
    assert.deepEqual(back.F, ref.F);
    assert.deepEqual(back.lowres, ref.lowres);
    assert.deepEqual(back.active, ref.active);
    assert.deepEqual(back.meta, ref.meta);
    assert.throws(() => decodeRef(buf.slice(0, buf.byteLength - 4)), /bytes/);
    // The flag without its array (or the wrong length) is refused when encoding.
    assert.throws(() => encodeRef({ ...ref, onsetRawF: undefined }), RangeError);
    assert.throws(() => encodeRef({ ...ref, onsetRawF: raw.subarray(1) }), RangeError);
    // A default reference: no flag, no array, the old length.
    const def = computeReference(part.ref.subarray(0, 20 * SR), { sr: SR, stem: 'guitar', createdAt: 'x' });
    const dback = decodeRef(encodeRef(def));
    assert.ok(!('onsetRawF' in dback) && !('onsetRawF' in dback.meta) && !('profile' in dback.meta));
  });
});

// =============================================================================================
describe('the live front end applies the header\'s profile', () => {
  /**
   * The reference of `x` for `stem`, a Follower built on it (which applies the header's profile to its front end),
   * and the front end's frames for `x` itself.
   * @param {Float32Array} x
   * @param {string} stem
   */
  function selfFollow(x, stem) {
    const ref = decodeRef(encodeRef(computeReference(x, { sr: SR, stem, createdAt: 'x' })));
    const grid = fixtureGrid(x.length / SR);
    const f = new Follower({ ref, grid, sr: SR });
    /** @type {{F: Float32Array, open: boolean}[]} */
    const fr = [];
    f.frontEnd.push(0, x, null, { frame: (r) => { fr[r.frame] = { F: r.F, open: r.gate.open }; } });
    return { ref, f, fr };
  }

  /** A guitar part whose bars 6–9 are 24 dB quieter (soft syllables, for the vocals gate). */
  function softPassage() {
    const x = renderPart({ fromBar: 0, toBar: 16 }).audio;
    const g = 10 ** (-24 / 20);
    for (let k = Math.round(12.25 * SR); k < Math.round(20.25 * SR); k++) x[k] *= g;
    return x;
  }

  for (const stem of /** @type {const} */ (['bass', 'drums', 'vocals'])) {
    test(`${stem}: a live front end with the header's profile reproduces the reference F on active frames exactly`, () => {
      const x = stem === 'bass' ? bassPart().ref.subarray(0, 30 * SR) : stem === 'drums' ? drumPart().ref.subarray(0, 30 * SR) : softPassage();
      const { ref, f, fr } = selfFollow(x, stem);
      const fe = f.frontEnd;
      const p = followProfile(stem);
      assert.equal(fe.profileId, stem);
      assert.equal(fe.live.onsetPow, p.onsetPow);
      assert.deepEqual([fe.gate.openDb, fe.gate.closeDb, fe.gate.lpFloorDb, fe.gate.holdFrames], [p.gateOpenDb, p.gateCloseDb, p.liveLpFloorDb, Math.round(50 * p.gateHoldS)]);
      assert.equal(fe.live.scaleFloorF, stem === 'bass' ? /** @type {any} */ (ref.meta).onsetScaleFloorF : 1e-3);
      assert.equal(f.tracker.deadReckonOnsetMax, p.deadReckonOnsetMax, 'the fine tier\'s dead reckoning');
      assert.equal(f.coarse.incMinActive, p.coarseIncMinActive, 'the coarse guard');
      assert.equal(f.coarse.refActLR !== null, p.coarseIncMinActive > 0);
      const D = ref.D;
      let maxDiff = 0;
      let compared = 0;
      let refActive = 0;
      for (let i = 0; i < ref.nRef && i < fr.length; i++) {
        if (!ref.active[i]) continue;
        refActive++;
        if (!fr[i].open) continue;
        for (let k = 0; k < D; k++) maxDiff = Math.max(maxDiff, Math.abs(fr[i].F[k] - ref.F[i * D + k]));
        compared++;
      }
      summary[`selfFollow_${stem}`] = { refActive, compared };
      assert.ok(compared > 500 && compared >= 0.9 * refActive, `${compared} of ${refActive} active frames gate-open live`);
      assert.equal(maxDiff, 0, `${stem}: live F differs from the reference's`);
    });
  }

  test('the profile reaches the reference: compressed F for bass, the hold for drums, the wider gate for vocals', () => {
    const bass = bassPart().ref.subarray(0, 20 * SR);
    const fb = computeReference(bass, { sr: SR, stem: 'bass', createdAt: 'x' });
    const fd = computeReference(bass, { sr: SR, stem: 'guitar', createdAt: 'x' });
    assert.deepEqual(fb.active, fd.active, 'bass: the gate is the default one');
    let differ = 0;
    for (let k = 0; k < fb.F.length; k++) differ += fb.F[k] !== fd.F[k] ? 1 : 0;
    assert.ok(differ > 0.1 * fb.F.length, `bass F differs from the default F in ${differ} values`);
    // The compression is F's alone: the picker's flux and picks, onsetRaw, the onset floor and the per-bar
    // instrumentOnsetRate / instrumentActiveFrac a bass reference stores are the default reference's, also after
    // a tacet, where the floor rescales the flux (a 6 s tacet, 3 bars, before the part's first 10 bars).
    const tacet = new Float32Array(6 * SR + bass.length);
    tacet.set(bass, 6 * SR);
    const tGrid = partGrid(13, tacet.length / SR);
    const tb = computeReference(tacet, { sr: SR, grid: tGrid, stem: 'bass', createdAt: 'x' });
    const td = computeReference(tacet, { sr: SR, grid: tGrid, stem: 'guitar', createdAt: 'x' });
    for (const k of /** @type {const} */ (['flux', 'picks', 'onsetRaw', 'levelDb', 'active', 'instrumentOnsetRate', 'instrumentActiveFrac'])) {
      assert.deepStrictEqual(tb[k], td[k], `bass reference ${k}`);
    }
    assert.equal(tb.meta.onsetScaleFloor, td.meta.onsetScaleFloor);
    const floor = /** @type {number} */ (tb.meta.onsetScaleFloor);
    let rescaled = 0;
    for (let i = 0; i < tb.nRef; i++) rescaled += tb.onsetRaw[i] > 0 && tb.flux[i] === Math.fround(tb.onsetRaw[i] / floor) ? 1 : 0;
    const rates = /** @type {number[]} */ (tb.instrumentOnsetRate);
    summary.bassTacet = { rescaled, onsetScaleFloor: floor, onsetScaleFloorF: tb.meta.onsetScaleFloorF, rates };
    assert.ok(rescaled > 50, `the floor rescaled the flux on ${rescaled} frames`);
    // (bar 2's last frame already hears the part's first note: its window reaches past the bar line)
    assert.ok(rates.slice(0, 2).every((r) => r === 0) && rates.slice(3).every((r) => r > 0), `per-bar rates ${rates}`);
    // F has its own floor, taken from the compressed onset sums (onsetRawF), not from onsetRaw, and that floor is
    // what rescales F after the tacet. A separate compressed extractor over the same frames rebuilds the stored
    // onsetRawF and every F value: as it is above the floor, rescaled below it, zero where the reference is inactive.
    const fe = new FeatureExtractor({ sr: SR, onsetPow: followProfile('bass').onsetPow });
    fe.keepRaw = true;
    /** @type {import('../../js/follow/features.js').FrameFeatures[]} */
    const frames = [];
    const fr = new Framer({ hop: fe.hop, nfft: fe.nfft });
    const keep = (/** @type {number} */ i, /** @type {number} */ _ws, /** @type {Float32Array} */ f) => {
      if (i < tb.nRef) frames.push(fe.process(f));
    };
    fr.push(tacet, 0, keep);
    fr.push(new Float32Array(fe.nfft), tacet.length, keep);
    assert.equal(frames.length, tb.nRef);
    const rawF = Float32Array.from(frames, (r) => /** @type {number} */ (r.onsetRawF));
    assert.deepStrictEqual(tb.onsetRawF, rawF, 'bass reference onsetRawF');
    const floorF = scaleFloorOf(rawF, tb.active);
    assert.equal(tb.meta.onsetScaleFloorF, floorF, 'onsetScaleFloorF is the floor of the compressed sums');
    assert.notEqual(floorF, floor, 'F\'s floor is not the flux\'s');
    const { NB } = fe;
    const D = tb.D;
    const clip = 16 / NB;
    const wantF = new Float32Array(tb.nRef * D);
    let rescaledF = 0;
    frames.forEach((r, i) => {
      if (!tb.active[i]) return;
      wantF.set(r.F, i * D);
      if (!(/** @type {number} */ (r.scaleF) < floorF)) return;
      rescaledF++;
      const o = /** @type {Float32Array} */ (r.O);
      for (let b = 0; b < NB; b++) wantF[i * D + b] = Math.min(o[b] / floorF, clip);
    });
    summary.bassTacet.rescaledF = rescaledF;
    assert.deepStrictEqual(tb.F, wantF, 'bass reference F');
    assert.ok(rescaledF > 20, `the compressed floor rescaled F on ${rescaledF} active frames`);
    const share = (/** @type {Uint8Array} */ a, /** @type {number} */ lo = 0, /** @type {number} */ hi = a.length) => {
      let n = 0;
      for (let i = lo; i < hi; i++) n += a[i];
      return n / (hi - lo);
    };
    const kit = drumPart().ref.subarray(0, 20 * SR);
    const ad = computeReference(kit, { sr: SR, stem: 'drums', createdAt: 'x' }).active;
    const a0 = computeReference(kit, { sr: SR, stem: 'guitar', createdAt: 'x' }).active;
    const soft = softPassage();
    const av = computeReference(soft, { sr: SR, stem: 'vocals', createdAt: 'x' }).active;
    const ag = computeReference(soft, { sr: SR, stem: 'guitar', createdAt: 'x' }).active;
    const q = [Math.round(13 * 50), Math.round(20 * 50)];
    summary.refActive = { drums: share(ad), drumsDefault: share(a0), vocalsSoft: share(av, q[0], q[1]), defaultSoft: share(ag, q[0], q[1]) };
    assert.ok(share(ad) > 0.9 && share(a0) < 0.5, `kit active ${share(ad)} with the hold, ${share(a0)} without`);
    assert.ok(share(av, q[0], q[1]) > share(ag, q[0], q[1]) + 0.2, `soft passage active ${share(av, q[0], q[1])} (vocals) vs ${share(ag, q[0], q[1])} (default)`);
  });
});

// =============================================================================================
describe('band parts followed with their profile (measured; floors: ≥ 97 % within a click, longest off ≤ 2 s)', () => {
  /**
   * Follow a band part's live take against its reference built for `stem` (headphones, x0 = 0, 128-sample chunks)
   * and score it on gate-open frames, the last 4 s excluded.
   * @param {import('../fixtures/band-parts.mjs').BandPart} part
   * @param {string} stem
   * @param {import('../../js/follow/profile.js').FollowProfile} [profile]
   * @param {(tS: number, state: string, adv: number) => void} [onStep] sees every fine-tier step: the live time of
   *   the chunk being pushed, the follower state and the dead-reckoning advance
   */
  function followPart(part, stem, profile, onStep) {
    const ref = decodeRef(encodeRef(computeReference(part.ref, { sr: SR, grid: part.grid, stem, createdAt: 'x', ...(profile ? { profile } : {}) })));
    const f = new Follower({ ref, grid: part.grid, sr: SR });
    f.configure({ rtFrames: 0, bleedG: null, noiseFloorDb: null, coarse: 'lost-only', tempoAdapt: false, adaptBleed: false });
    f.start({ runId: 1, x0: 0, a0: 0, tStart: 0 });
    let tNow = 0;
    if (onStep) {
      const step = f.tracker.step.bind(f.tracker);
      f.tracker.step = (/** @type {Float32Array|null} */ L, /** @type {boolean} */ gateOpen, adv = 0) => {
        onStep(tNow, f.state, adv);
        return step(L, gateOpen, adv);
      };
    }
    /** @type {import('../../js/contracts/types.js').FollowerUpdate[]} */
    const ups = [];
    for (let at = 0; at < part.live.length; at += 128) {
      tNow = at / SR;
      const n = Math.min(128, part.live.length - at);
      for (const u of f.push(at, part.live.subarray(at, at + n), part.back.subarray(at, at + n))) ups.push(u);
    }
    const tEnd = (part.live.length - 1) / SR;
    /** @type {{t: number, e: number}[]} */
    const rows = [];
    for (const u of ups) {
      if (!u.gateOpen || u.tCap >= tEnd - 4) continue;
      const gt = part.gtRefSec(u.tCap);
      if (Number.isFinite(gt)) rows.push({ t: u.tCap, e: Math.abs(u.refSec - gt) });
    }
    const errs = rows.map((r) => r.e).sort((a, b) => a - b);
    let longest = 0;
    /** @type {number|null} */
    let from = null;
    for (const r of rows) {
      if (r.e <= part.clickS) from = null;
      else {
        from ??= r.t;
        longest = Math.max(longest, r.t - from);
      }
    }
    const r3 = (/** @type {number} */ v) => Math.round(v * 1000) / 1000;
    return {
      profile: f.profile.id,
      n: rows.length,
      withinClick: r3(errs.filter((e) => e <= part.clickS).length / errs.length),
      within100ms: r3(errs.filter((e) => e <= 0.1).length / errs.length),
      medianMs: r3(1000 * errs[errs.length >> 1]),
      longestOffS: r3(longest),
      gateOpen: r3(ups.filter((u) => u.gateOpen).length / ups.length),
      relocations: f.relocations,
    };
  }

  test('bass line (gated notes, separation dropouts in the reference, another timbre, drift tempo): bass profile', () => {
    const part = bassPart();
    const notes = bassScore().notes.map((n) => n.midi);
    assert.ok(Math.min(...notes) >= 28 && Math.max(...notes) <= 43, 'MIDI 28–43');
    assert.ok(part.dropouts.length > 20, `${part.dropouts.length} reference dropouts`);
    const m = followPart(part, 'bass');
    const d = followPart(part, 'guitar');
    summary.bass = { profile: m, default: d };
    assert.equal(m.profile, 'bass');
    assert.ok(m.n > 1500, `${m.n} scored frames`);
    assert.ok(m.withinClick >= 0.97, `bass profile: ${m.withinClick} within a click`);
    assert.ok(m.longestOffS <= 2, `bass profile: longest ${m.longestOffS} s off`);
  });

  test('drum part (tom fills every 4 bars, another kit, drift tempo): drums profile (hold and dead reckoning)', () => {
    const part = drumPart();
    /** The dead-reckoning advance of each fine-tier step in TRACK or SETTLE, with the live time. @type {[number, number][]} */
    const advs = [];
    const m = followPart(part, 'drums', undefined, (tS, state, adv) => {
      if (state === 'TRACK' || state === 'SETTLE') advs.push([tS, adv]);
    });
    const hold = followPart(part, 'drums', { ...followProfile('drums'), deadReckonOnsetMax: null });
    const d = followPart(part, 'guitar');
    summary.drums = { profile: m, holdOnly: hold, default: d };
    assert.equal(m.profile, 'drums');
    assert.ok(m.n > 1500, `${m.n} scored frames`);
    assert.ok(m.withinClick >= 0.97, `drums profile: ${m.withinClick} within a click`);
    assert.ok(m.longestOffS <= 2, `drums profile: longest ${m.longestOffS} s off`);
    // Dead reckoning is what keeps the kit on time between hits (measured 0.784 against 0.575 with the hold alone;
    // an advance of 1 frame per frame, the tempo of the steady start, gives 0.688).
    assert.ok(m.within100ms >= hold.within100ms + 0.15, `within 100 ms: ${m.within100ms} with dead reckoning, ${hold.within100ms} without`);
    // It advances at the tempo of the line through the recent healthy positions, so it follows the drift: above
    // the reference tempo late in the +12 % section (live 26–36 s; measured 1.052–1.121), below it in the −10 %
    // one (45–48 s; measured 0.946–0.977). Every TRACK and SETTLE step gets one.
    const advIn = (/** @type {number} */ a, /** @type {number} */ b) => advs.filter(([t]) => t >= a && t < b).map(([, v]) => v);
    const fast = advIn(26, 36);
    const slow = advIn(45, 48);
    summary.drumsAdv = { fast: [Math.min(...fast), Math.max(...fast)], slow: [Math.min(...slow), Math.max(...slow)] };
    assert.ok(advs.length > 2000 && advs.every(([, v]) => v > 0), `${advs.filter(([, v]) => v > 0).length} of ${advs.length} TRACK/SETTLE steps advanced`);
    assert.ok(fast.length >= 450 && Math.min(...fast) > 1.03, `+12 % section: advance ${Math.min(...fast)} to ${Math.max(...fast)} over ${fast.length} steps`);
    assert.ok(slow.length >= 100 && Math.max(...slow) < 0.99, `−10 % section: advance ${Math.min(...slow)} to ${Math.max(...slow)} over ${slow.length} steps`);
  });

  test('drums: dead reckoning runs in TRACK and SETTLE only, never in LOST (a 10 s hole in the reference the live kit plays through)', () => {
    const part = drumPart();
    const hole = 10 * SR;
    const x = new Float32Array(part.ref.length + hole);
    x.set(part.ref.subarray(0, hole), 0);
    x.set(part.ref.subarray(hole), 2 * hole);
    const grid = partGrid(Math.floor(x.length / SR / 2), x.length / SR);
    const ref = decodeRef(encodeRef(computeReference(x, { sr: SR, grid, stem: 'drums', createdAt: 'x' })));
    let holeActive = 0;
    for (let i = 11 * 50; i < 19 * 50; i++) holeActive += ref.active[i];
    assert.equal(holeActive, 0, 'the hole is inactive in the reference (past the hold)');
    const f = new Follower({ ref, grid, sr: SR });
    f.configure({ rtFrames: 0, bleedG: null, noiseFloorDb: null, coarse: 'lost-only', tempoAdapt: false, adaptBleed: false });
    f.start({ runId: 1, x0: 0, a0: 0, tStart: 0 });
    // The fine tier's steps per follower state, and how many of them got a dead-reckoning advance.
    /** @type {Record<string, {steps: number, adv: number}>} */
    const by = {};
    const step = f.tracker.step.bind(f.tracker);
    f.tracker.step = (/** @type {Float32Array|null} */ L, /** @type {boolean} */ gateOpen, adv = 0) => {
      const s = (by[f.state] ??= { steps: 0, adv: 0 });
      s.steps++;
      if (adv > 0) s.adv++;
      return step(L, gateOpen, adv);
    };
    for (let at = 0; at < 30 * SR; at += 128) f.push(at, part.live.subarray(at, at + 128), part.back.subarray(at, at + 128));
    summary.drumsLost = by;
    assert.ok((by.LOST?.steps ?? 0) > 100, `${by.LOST?.steps ?? 0} fine-tier steps in LOST`);
    assert.equal(by.LOST.adv, 0, 'no dead reckoning in LOST');
    assert.ok(by.TRACK.steps > 500 && by.TRACK.adv === by.TRACK.steps, `TRACK: ${by.TRACK.adv} of ${by.TRACK.steps} steps advanced`);
    assert.ok(by.SETTLE.steps > 0 && by.SETTLE.adv === by.SETTLE.steps, `SETTLE: ${by.SETTLE.adv} of ${by.SETTLE.steps} steps advanced`);
  });
});
