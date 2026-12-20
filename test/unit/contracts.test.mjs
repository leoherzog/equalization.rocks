// Unit tests for F1 contracts: node --test test/unit/contracts.test.mjs
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import * as C from '../../js/contracts/constants.js';
import { MODELS, MODEL_IDS, SEPARATION_MODEL_IDS, localModelPath, modelOpfsPath, modelUrl, modelSource, getModel } from '../../js/contracts/models.js';
import { STEMS_6, STEMS_4, STEM_LABELS, stemsForModel, instrumentStem, harmonicStems, backingStems } from '../../js/contracts/stems.js';
import {
  INSTRUMENTS, INSTRUMENT_LABELS, PART_NOUNS, MIC_INSTRUMENTS, PART_PRESENCE, normalizeInstrument, legacyRefStem, refStem,
  followerRefFile, followerRefEntry, findFollowerRef, mergeFollowerRefs, partRates, mergePartRates, partPresence,
  followerRefMissing, analysisForPart, partMissing, resolveRefStem,
} from '../../js/contracts/instruments.js';
import { KIND, OP, EVT, PORT, PROCESSOR, WORKER, ALL_OPS, ALL_EVTS } from '../../js/contracts/messages.js';
import { EV, ENGINE_EV, CUES, COMMANDS, EDGE_KINDS, emit, on } from '../../js/contracts/events.js';
import {
  PCM_SAMPLE_RATE, RING, createPcm, pcmViews, pcmFromChannels, pcmFromAudioBuffer, fillAudioBuffer,
  createSlotRing, SlotRingWriter, SlotRingReader,
} from '../../js/contracts/sab-layouts.js';
import {
  validateAnalysis, validateManifest, validateFollowerUpdate, validateJumpEdge, validateCalibration,
} from '../../js/contracts/schema.js';
import { Grid } from '../../js/contracts/grid.js';
import { createRpcClient, serveRpc, withTransfer, serialized } from '../../js/util/rpc.js';
import { getWorker, terminateWorker, freshWorker, isAlive, setWorkerFactory, workerUrl } from '../../js/util/worker-pool.js';
import { ORT_WASM, ORT_WASM_INTEGRITY, ORT_WASM_LOCAL_PATH, ortWasmUrls, fetchOrtWasm } from '../../js/util/ort.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FIXTURE = path.join(ROOT, 'test/fixtures/analysis-basic.json');
const loadFixture = () => JSON.parse(readFileSync(FIXTURE, 'utf8'));
const clone = (o) => structuredClone(o);

const MODULES = [
  'js/contracts/constants.js', 'js/contracts/stems.js', 'js/contracts/models.js', 'js/contracts/types.js',
  'js/contracts/messages.js', 'js/contracts/events.js', 'js/contracts/sab-layouts.js', 'js/contracts/schema.js',
  'js/contracts/grid.js', 'js/contracts/instruments.js', 'js/util/rpc.js', 'js/util/worker-pool.js', 'js/util/ort.js',
];

/** Run an ES module snippet in a fresh Node process. */
function runNode(code, input) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: ROOT, encoding: 'utf8', input, timeout: 30000 });
}

// =============================================================================================
describe('module purity', () => {
  test('every contracts/util module imports in Node with DOM and Web Audio globals trapped', () => {
    const trapped = ['window', 'document', 'navigator', 'location', 'localStorage', 'sessionStorage', 'self',
      'AudioContext', 'OfflineAudioContext', 'AudioWorkletNode', 'AudioBuffer', 'Worker', 'indexedDB'];
    const urls = MODULES.map((m) => new URL(m, `file://${ROOT}/`).href);
    const code = `
      for (const name of ${JSON.stringify(trapped)}) {
        Object.defineProperty(globalThis, name, { configurable: true, get() { throw new Error('touched ' + name + ' at import time'); } });
      }
      const out = [];
      for (const u of ${JSON.stringify(urls)}) { const m = await import(u); out.push(Object.keys(m).length); }
      process.stdout.write(JSON.stringify(out));
    `;
    const r = runNode(code);
    assert.equal(r.status, 0, r.stderr);
    const counts = JSON.parse(r.stdout);
    assert.equal(counts.length, MODULES.length);
  });

  test('sab-layouts.js contains no import statement', () => {
    const src = readFileSync(path.join(ROOT, 'js/contracts/sab-layouts.js'), 'utf8');
    assert.doesNotMatch(src, /^\s*import[\s{*'"]/m, 'static import');
    assert.doesNotMatch(src, /\bimport\s*\(/, 'dynamic import');
    assert.doesNotMatch(src, /\bimport\.meta\b/, 'import.meta');
    assert.doesNotMatch(src, /^\s*export\s[^;]*\bfrom\s*['"]/m, 're-export');
  });

  test('sab-layouts.js works in a worklet-like scope (no URL, TextDecoder, timers, performance)', () => {
    const url = new URL('js/contracts/sab-layouts.js', `file://${ROOT}/`).href;
    const code = `
      for (const n of ['URL', 'URLSearchParams', 'TextDecoder', 'TextEncoder', 'setTimeout', 'setInterval', 'clearTimeout',
                       'clearInterval', 'setImmediate', 'performance', 'queueMicrotask', 'structuredClone', 'fetch', 'Blob']) {
        delete globalThis[n];
        if (n in globalThis) throw new Error('could not remove ' + n);
      }
      const m = await import(${JSON.stringify(url)});
      const ring = m.createSlotRing({ nSlots: 8, maxQuantum: 128, nCh: 2 });
      const w = new m.SlotRingWriter(ring), r = new m.SlotRingReader(ring);
      w.setRunning(true);
      w.write(1000, [new Float32Array(128).fill(0.5), undefined], 128);
      let got = null;
      r.drain((f0, x, n) => { got = [f0, n, x[0], x[1]]; });
      const pcm = m.createPcm(10);
      process.stdout.write(JSON.stringify({ got, running: r.running, frames: pcm.frames }));
    `;
    const r = runNode(code);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), { got: [1000, 128, 0.5, 0], running: true, frames: 10 });
  });
});

// =============================================================================================
describe('constants', () => {
  test('values match §2.2 and §4.6', () => {
    assert.equal(C.SAMPLE_RATE, 44100);
    assert.equal(C.ANALYSIS_SR, 22050);
    assert.equal(C.FOLLOW_FPS, 50);
    assert.equal(C.STORAGE_ROOT, 'session/v1');
    assert.equal(C.MANIFEST_SCHEMA, 1);
    assert.equal(C.ANALYSIS_VERSION, 1);
    assert.equal(C.FEATURE_VERSION, 2);
    assert.equal(C.PCM_SCALE, 2 / 32767);
    assert.equal(C.MAX_SONG_SECONDS, 600);
    assert.equal(C.DEV_PORT, 8642);
    assert.equal(C.TEST_PORT, 8643);
    assert.deepEqual({ ...C.TIMING }, { tickMs: 25, horizonS: 0.6, commitMarginS: 0.05, clipGuardS: 0.35, defaultXfadeMs: 30, holdMs: 450, debounceMs: 25, followUpdateHz: 50 });
    assert.deepEqual({ ...C.LS }, {
      settings: 'session.settings.v1', colorScheme: 'session.colorScheme', footswitch: 'session.footswitch.v1',
      footswitchLastBle: 'session.footswitch.lastBle', latency: 'session.latency.v1', modelSource: 'session.dev.modelSource',
      input: 'session.input.v1',
    });
    assert.deepEqual({ ...C.DEFAULT_SETTINGS }, {
      modelPolicy: 'auto', instrument: 'guitar', sinkId: '', clickVolume: 0.6, colorScheme: '', renderSize: 'default',
      countIn: true, countInBars: 1, followKnob: 0.6, feelOffsetMs: 0, headphones: false, vampBars: 2, nextQuantize: 'bar',
      defaultXfadeMs: 30, improvise: false, intensityFollow: false, pauseSeparationWhilePlaying: true, debugOverlay: false,
    });
    assert.ok(Object.isFrozen(C.DEFAULT_SETTINGS) && Object.isFrozen(C.TIMING) && Object.isFrozen(C.LS));
    assert.equal(C.ORT_DIR, 'vendor/onnxruntime-web/1.31.1/');
    assert.equal(C.STRETCH_URL, 'vendor/signalsmith-stretch/1.3.2/SignalsmithStretch.mjs');
    assert.equal(C.FFT_URL, 'vendor/fft.js/4.0.4/fft.mjs');
    assert.equal(PCM_SAMPLE_RATE, C.SAMPLE_RATE);
  });

  test('appUrl resolves against the repo root', () => {
    assert.equal(C.appUrl('js/contracts/constants.js'), new URL('../../js/contracts/constants.js', import.meta.url).href);
    assert.equal(C.appUrl(C.ORT_DIR), new URL(`file://${ROOT}/vendor/onnxruntime-web/1.31.1/`).href);
  });
});

// =============================================================================================
describe('models', () => {
  // The §2.2 registry table, value for value.
  const EXPECTED = {
    htdemucs6s: { kind: 'separation', repo: 'yanivbl/stem-splitter-htdemucs-6s', rev: 'c418299614350c266011295e85c46dd3b3858529', file: 'htdemucs_6s_core.onnx', bytes: 216370774, sha256: '3f1faadee943cabdd749506f5e120278553889e0b4154df372a23b3f3f4fe592', io: 'core', stems: 6, segment: 343980, mirror: 'htdemucs6s_full' },
    htdemucs6s_full: { kind: 'separation', repo: 'kramp/htdemucs-6s-webgpu-onnx', rev: '0c850a01007f48d94900b21b49a0d0ae1a17239f', file: 'htdemucs_6s.onnx', bytes: 284797240, sha256: 'a3f5050696cda4b2344d465123acb21ee699dad7d0634dba1d282497a04ac86a', io: 'full', stems: 6, segment: 343980 },
    scnet4: { kind: 'separation', repo: 'audiojs/scnet', rev: 'e71bcdb42bce1d62b7fae25ba90fcbcf90f73f46', file: 'scnet.int8.onnx', bytes: 12900277, sha256: '98228931494151762a1c4ab1ec7899a894b1f81fd4a509921a9d2f9bacc50845', io: 'scnet', stems: 4, segment: 485100 },
    beatthis: { kind: 'beats', repo: 'openmirlab/beat-this-onnx', rev: '1677583e5382330c61ea206c5b84a1460f5cbe0a', file: 'beat_this_small0.onnx', bytes: 10557237, sha256: '74b5d843cf6ace5fd67045b3fa3825a1ed1d4c04ccc6063631484efa2455846d' },
    linkseg: { kind: 'sections', repo: 'elicwhite/linkseg-7c-onnx', rev: 'b15f9d9f5f68409cbd2cc0e78beb208df497c6f5', file: 'linkseg_7c.onnx', bytes: 1574039, sha256: 'c1dac2e094d260678d0097b85da6f5189abfe87af4b9c6f7adebaf99f4896125' },
    chordmini: { kind: 'chords', repo: 'musetric/chordmini-onnx', rev: '8ab85fc0f61439900cd07ac21257a43eac57075c', file: 'chordnet.onnx', bytes: 17080550, sha256: '1faee8e1cf168300afe0f47517e76836ac200c3841b0fb430fad7dfea5ad6394' },
    cqtplan: { kind: 'cqt-plan', repo: 'musetric/chordmini-onnx', rev: '8ab85fc0f61439900cd07ac21257a43eac57075c', file: 'cqt-plan.bin', bytes: 23896, sha256: 'c31f0a6fd2d582d753be6628b5daecdee58acba53cba93b2bc2b5c75dee2ba48' },
  };
  const LICENSES = {
    htdemucs6s: 'MIT (repo); weights unstated', htdemucs6s_full: 'MIT (repo); weights unstated', scnet4: 'MIT', beatthis: 'MIT',
    linkseg: 'CC-BY-4.0 (attribution: Buisson, McFee, Essid, ISMIR 2024)', chordmini: 'MIT', cqtplan: 'MIT',
  };

  test('models.json equals the §2.2 registry for all seven ids', () => {
    const raw = JSON.parse(readFileSync(path.join(ROOT, 'js/contracts/models.json'), 'utf8'));
    assert.deepEqual(Object.keys(raw), Object.keys(EXPECTED));
    assert.deepEqual([...MODEL_IDS], Object.keys(EXPECTED));
    for (const [id, exp] of Object.entries(EXPECTED)) {
      for (const [k, v] of Object.entries(exp)) assert.equal(raw[id][k], v, `${id}.${k}`);
      for (const k of ['io', 'stems', 'segment', 'mirror']) if (!(k in exp)) assert.equal(raw[id][k], undefined, `${id} has no ${k}`);
      assert.equal(raw[id].license, LICENSES[id], `${id}.license`);
      assert.match(raw[id].sha256, /^[0-9a-f]{64}$/, `${id}.sha256 is 64 hex`);
      assert.match(raw[id].rev, /^[0-9a-f]{40}$/, `${id}.rev is 40 hex`);
      assert.deepEqual({ ...MODELS[id] }, { id, ...raw[id] });
    }
    assert.deepEqual([...SEPARATION_MODEL_IDS], ['htdemucs6s', 'htdemucs6s_full', 'scnet4']);
    assert.ok(Object.isFrozen(MODELS) && Object.isFrozen(MODELS.htdemucs6s));
  });

  test('paths and URLs', () => {
    assert.equal(localModelPath(MODELS.cqtplan), 'musetric/chordmini-onnx@8ab85fc0f61439900cd07ac21257a43eac57075c/cqt-plan.bin');
    assert.equal(localModelPath('linkseg'), 'elicwhite/linkseg-7c-onnx@b15f9d9f5f68409cbd2cc0e78beb208df497c6f5/linkseg_7c.onnx');
    assert.deepEqual(modelOpfsPath(MODELS.htdemucs6s), ['models', 'yanivbl~stem-splitter-htdemucs-6s@c418299614350c266011295e85c46dd3b3858529', 'htdemucs_6s_core.onnx']);
    assert.equal(modelUrl(MODELS.beatthis), 'https://huggingface.co/openmirlab/beat-this-onnx/resolve/1677583e5382330c61ea206c5b84a1460f5cbe0a/beat_this_small0.onnx');
    assert.equal(modelUrl(MODELS.cqtplan, 'local', 'http://localhost:8642'), 'http://localhost:8642/_models/musetric/chordmini-onnx@8ab85fc0f61439900cd07ac21257a43eac57075c/cqt-plan.bin');
    assert.throws(() => modelUrl(MODELS.cqtplan, 'local'), /origin/);
    assert.throws(() => modelUrl(MODELS.cqtplan, 'ftp'), TypeError);
    assert.throws(() => getModel('nope'), TypeError);
    assert.equal(modelSource(), 'hf');
  });

  test('modelSource reads ?models=local and localStorage', () => {
    const code = `
      const { modelSource } = await import(${JSON.stringify(new URL('js/contracts/models.js', `file://${ROOT}/`).href)});
      const out = [modelSource()];
      globalThis.location = { search: '?models=local', origin: 'http://localhost:1' };
      out.push(modelSource());
      globalThis.location = { search: '', origin: 'http://localhost:1' };
      const store = new Map([['session.dev.modelSource', 'local']]);
      globalThis.localStorage = { getItem: (k) => store.get(k) ?? null };
      out.push(modelSource());
      store.clear();
      out.push(modelSource());
      process.stdout.write(JSON.stringify(out));
    `;
    const r = runNode(code);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), ['hf', 'local', 'local', 'hf']);
  });
});

// =============================================================================================
describe('stems', () => {
  test('stem sets per model', () => {
    assert.deepEqual([...STEMS_6], ['drums', 'bass', 'other', 'vocals', 'guitar', 'piano']);
    assert.equal(STEMS_6.indexOf('guitar'), 4);
    assert.deepEqual([...STEMS_4], ['drums', 'bass', 'other', 'vocals']);
    assert.equal(STEM_LABELS.other, 'Other');
    assert.equal(STEM_LABELS.piano, 'Keys');
    assert.equal(stemsForModel('htdemucs6s'), STEMS_6);
    assert.equal(stemsForModel('htdemucs6s_full'), STEMS_6);
    assert.equal(stemsForModel('scnet4'), STEMS_4);
    assert.throws(() => stemsForModel('beatthis'), TypeError);
    assert.equal(instrumentStem('htdemucs6s'), 'guitar');
    assert.equal(instrumentStem('scnet4'), 'other');
    assert.equal(instrumentStem('scnet4', 'guitar'), 'other');
    assert.equal(instrumentStem('htdemucs6s', 'keys'), 'piano');
    assert.deepEqual(harmonicStems('htdemucs6s'), ['bass', 'guitar', 'piano', 'other']);
    assert.deepEqual(harmonicStems('scnet4'), ['bass', 'other']);
    assert.deepEqual(backingStems('htdemucs6s', 'guitar'), ['drums', 'bass', 'other', 'vocals', 'piano']);
    assert.deepEqual(backingStems('scnet4', 'guitar'), ['drums', 'bass', 'vocals']);
  });
});

// =============================================================================================
describe('instruments', () => {
  const L6 = { sr: 44100, featureVersion: 2, modelId: 'htdemucs6s', file: 'analysis/a1/follower-44100-f2-htdemucs6s.bin' };
  const L4 = { sr: 44100, featureVersion: 2, modelId: 'scnet4', file: 'analysis/a1/follower-44100-f2-scnet4.bin' };
  const BASS6 = { sr: 44100, featureVersion: 2, modelId: 'htdemucs6s', file: 'analysis/a1/follower-44100-f2-htdemucs6s-bass.bin', stem: 'bass' };
  const UNKNOWN = { present: null, share: null };

  /**
   * Stem levels shaped like a separated rock song: `silent` bars where even the loudest stem is below
   * −60 dB (piano sits within 30 dB of it there, so it would count if those bars were not skipped), then
   * `n` bars led by drums and guitar (−9 … −11 dB) where the first `pianoBars` bars carry piano and the
   * first `otherBars` carry other within 30 dB of the loudest stem.
   */
  function rockRows(n, pianoBars, otherBars, silent = 3) {
    const stems = ['drums', 'bass', 'other', 'vocals', 'guitar', 'piano'];
    const barDb = stems.map(() => []);
    const set = (stem, b, v) => { barDb[stems.indexOf(stem)][b] = v; };
    for (let b = 0; b < silent + n; b++) {
      if (b < silent) {
        for (const s of stems) set(s, b, -100);
        set('drums', b, -61);
        set('piano', b, -75);
        continue;
      }
      const k = b - silent;
      set('drums', b, -9 - (k % 3));
      set('bass', b, -12);
      set('other', b, k < otherBars ? -33 : -48);
      set('vocals', b, k % 4 ? -14 : -100);
      set('guitar', b, -11 + (k % 2));
      set('piano', b, k < pianoBars ? -38 : -72);
    }
    return { stems, barDb, drumOnsetsPerBeat: [], instrumentOnsetRate: null, instrumentActiveFrac: null };
  }

  test('the five instruments, labels, part nouns, microphone parts and the presence rule', () => {
    assert.deepEqual([...INSTRUMENTS], ['guitar', 'bass', 'keys', 'vocals', 'drums']);
    assert.deepEqual({ ...INSTRUMENT_LABELS }, { guitar: 'Guitar', bass: 'Bass', keys: 'Keys', vocals: 'Vocals', drums: 'Drums' });
    assert.deepEqual({ ...PART_NOUNS }, { guitar: 'guitar', bass: 'bass', keys: 'keys', vocals: 'vocal', drums: 'drum' });
    assert.deepEqual([...MIC_INSTRUMENTS], ['vocals', 'drums']);
    assert.deepEqual({ ...PART_PRESENCE }, { withinDb: 30, minShare: 0.1, silentDb: -60 });
    for (const o of [INSTRUMENTS, INSTRUMENT_LABELS, PART_NOUNS, MIC_INSTRUMENTS, PART_PRESENCE]) assert.ok(Object.isFrozen(o));
    assert.ok(INSTRUMENTS.includes(C.DEFAULT_SETTINGS.instrument));
  });

  test('instruments.js imports only ./constants.js and ./stems.js', () => {
    const src = readFileSync(path.join(ROOT, 'js/contracts/instruments.js'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const from = [...src.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s*['"]([^'"]+)['"]/gm)].map((m) => m[1]);
    assert.deepEqual(from.sort(), ['./constants.js', './stems.js']);
    assert.doesNotMatch(src, /\bimport\s*\(/, 'dynamic import');
  });

  test('the instrument × model stem table (htdemucs6s, htdemucs6s_full, scnet4)', () => {
    const want = { guitar: ['guitar', 'other'], bass: ['bass', 'bass'], keys: ['piano', 'other'], vocals: ['vocals', 'vocals'], drums: ['drums', 'drums'] };
    for (const inst of INSTRUMENTS) {
      assert.equal(instrumentStem('htdemucs6s', inst), want[inst][0], `htdemucs6s ${inst}`);
      assert.equal(instrumentStem('htdemucs6s_full', inst), want[inst][0], `htdemucs6s_full ${inst}`);
      assert.equal(instrumentStem('scnet4', inst), want[inst][1], `scnet4 ${inst}`);
    }
    assert.equal(instrumentStem('htdemucs6s_full'), 'guitar', "'guitar' is the default instrument");
  });

  test('backingStems for bass, vocals and drums (and keys)', () => {
    assert.deepEqual(backingStems('htdemucs6s', 'bass'), ['drums', 'other', 'vocals', 'guitar', 'piano']);
    assert.deepEqual(backingStems('htdemucs6s', 'vocals'), ['drums', 'bass', 'other', 'guitar', 'piano']);
    assert.deepEqual(backingStems('htdemucs6s_full', 'drums'), ['bass', 'other', 'vocals', 'guitar', 'piano']);
    assert.deepEqual(backingStems('htdemucs6s', 'keys'), ['drums', 'bass', 'other', 'vocals', 'guitar']);
    assert.deepEqual(backingStems('scnet4', 'bass'), ['drums', 'other', 'vocals']);
    assert.deepEqual(backingStems('scnet4', 'vocals'), ['drums', 'bass', 'other']);
    assert.deepEqual(backingStems('scnet4', 'drums'), ['bass', 'other', 'vocals']);
    assert.deepEqual(backingStems('scnet4', 'keys'), ['drums', 'bass', 'vocals']);
  });

  test('normalizeInstrument, legacyRefStem and refStem', () => {
    for (const i of INSTRUMENTS) assert.equal(normalizeInstrument(i), i);
    assert.equal(normalizeInstrument('piano'), 'keys');
    for (const v of ['', 'Bass', 'GUITAR', ' guitar', 'other', 'banjo', 'constructor', '__proto__', 'toString', null, undefined, 0, true, {}, ['bass']]) {
      assert.equal(normalizeInstrument(v), undefined, JSON.stringify(v));
    }
    assert.equal(legacyRefStem('htdemucs6s'), 'guitar');
    assert.equal(legacyRefStem('htdemucs6s_full'), 'guitar');
    assert.equal(legacyRefStem('scnet4'), 'other');
    assert.throws(() => legacyRefStem('beatthis'), TypeError);
    assert.equal(refStem(L6), 'guitar');
    assert.equal(refStem(L4), 'other');
    assert.equal(refStem(BASS6), 'bass');
    assert.equal(refStem({ ...L4, stem: 'vocals' }), 'vocals');
    assert.equal(refStem({ ...L6, modelId: 'bogus', stem: 'bass' }), 'bass', 'an explicit stem is returned as is');
    assert.throws(() => refStem({ ...L6, modelId: 'bogus' }), TypeError, 'a stem-less entry needs a separation model');
  });

  test("followerRefFile: the legacy stem keeps today's name, other stems get a suffix", () => {
    assert.equal(followerRefFile(44100, 'htdemucs6s'), 'follower-44100-f2-htdemucs6s.bin');
    assert.equal(followerRefFile(44100, 'htdemucs6s', 'guitar'), 'follower-44100-f2-htdemucs6s.bin');
    assert.equal(followerRefFile(44100, 'htdemucs6s', null), 'follower-44100-f2-htdemucs6s.bin');
    assert.equal(followerRefFile(44100, 'htdemucs6s_full', 'guitar'), 'follower-44100-f2-htdemucs6s_full.bin');
    assert.equal(followerRefFile(44100, 'scnet4'), 'follower-44100-f2-scnet4.bin');
    assert.equal(followerRefFile(44100, 'scnet4', 'other'), 'follower-44100-f2-scnet4.bin');
    assert.equal(followerRefFile(44100, 'htdemucs6s', 'bass'), 'follower-44100-f2-htdemucs6s-bass.bin');
    assert.equal(followerRefFile(44100, 'htdemucs6s', 'piano'), 'follower-44100-f2-htdemucs6s-piano.bin');
    assert.equal(followerRefFile(44100, 'htdemucs6s', 'other'), 'follower-44100-f2-htdemucs6s-other.bin');
    assert.equal(followerRefFile(44100, 'scnet4', 'drums'), 'follower-44100-f2-scnet4-drums.bin');
    assert.throws(() => followerRefFile(44100, 'scnet4', 'guitar'), RangeError);
    assert.throws(() => followerRefFile(44100, 'htdemucs6s', 'keys'), RangeError, 'an instrument id is not a stem');
    assert.throws(() => followerRefFile(44100, 'beatthis'), TypeError);
  });

  test('followerRefEntry: no stem key for the legacy stem, stem last otherwise', () => {
    const g = followerRefEntry(44100, 'htdemucs6s', 'guitar', 'analysis/a1/f.bin');
    // test/browser/analysis-b.html pins this exact JSON for stage B's entry
    assert.equal(JSON.stringify(g), JSON.stringify({ sr: 44100, featureVersion: C.FEATURE_VERSION, modelId: 'htdemucs6s', file: 'analysis/a1/f.bin' }));
    assert.equal(Object.hasOwn(g, 'stem'), false);
    assert.equal(JSON.stringify(followerRefEntry(44100, 'htdemucs6s', undefined, 'x')), '{"sr":44100,"featureVersion":2,"modelId":"htdemucs6s","file":"x"}');
    assert.deepEqual(Object.keys(followerRefEntry(44100, 'scnet4', 'other', 'x')), ['sr', 'featureVersion', 'modelId', 'file']);
    const b = followerRefEntry(44100, 'htdemucs6s', 'bass', 'g');
    assert.equal(JSON.stringify(b), '{"sr":44100,"featureVersion":2,"modelId":"htdemucs6s","file":"g","stem":"bass"}');
    assert.equal(followerRefEntry(44100, 'scnet4', 'vocals', 'v').stem, 'vocals');
    assert.throws(() => followerRefEntry(44100, 'scnet4', 'piano', 'p'), RangeError);
    for (const e of [g, b]) assert.deepEqual(validateManifest({ ...exampleManifest(), followerRefs: [e] }), []);
  });

  test('findFollowerRef matches (sr, featureVersion, modelId, stem); a stem-less entry is the legacy stem', () => {
    const refs = [L6, L4];
    assert.equal(findFollowerRef(refs, 'htdemucs6s'), L6);
    assert.equal(findFollowerRef(refs, 'htdemucs6s', instrumentStem('htdemucs6s', 'guitar')), L6);
    assert.equal(findFollowerRef(refs, 'htdemucs6s_full'), null);
    assert.equal(findFollowerRef(refs, 'scnet4', instrumentStem('scnet4', 'guitar')), L4);
    assert.equal(findFollowerRef(refs, 'scnet4', instrumentStem('scnet4', 'keys')), L4, 'SCNet guitar and keys share the other reference');
    for (const m of ['htdemucs6s', 'scnet4']) assert.equal(findFollowerRef(refs, m, instrumentStem(m, 'bass')), null, `${m} bass`);
    assert.equal(findFollowerRef(refs, 'htdemucs6s', instrumentStem('htdemucs6s', 'keys')), null, 'piano');
    assert.equal(findFollowerRef([...refs, BASS6], 'htdemucs6s', 'bass'), BASS6);
    assert.equal(findFollowerRef([BASS6], 'htdemucs6s'), null, 'a bass reference is not the guitar one');
    const explicit = { ...L6, stem: 'guitar' };
    assert.equal(findFollowerRef([explicit], 'htdemucs6s', 'guitar'), explicit, 'an explicit legacy stem matches too');
    // version-1 references do not match today's FEATURE_VERSION (they are rebuilt on open, §4.7)
    const v1 = { ...L6, featureVersion: 1, file: 'analysis/a1/follower-44100-f1-htdemucs6s.bin' };
    assert.equal(findFollowerRef([v1], 'htdemucs6s'), null);
    assert.equal(findFollowerRef([v1, L6], 'htdemucs6s'), L6);
    assert.equal(findFollowerRef([v1], 'htdemucs6s', 'guitar', { featureVersion: 1 }), v1);
    assert.equal(findFollowerRef([{ ...L6, sr: 48000 }], 'htdemucs6s'), null);
    assert.equal(findFollowerRef([{ ...L6, sr: 48000 }], 'htdemucs6s', undefined, { sr: 48000 })?.sr, 48000);
    assert.equal(findFollowerRef([L6, { ...L6, file: 'second' }], 'htdemucs6s'), L6, 'the first match wins');
    // malformed entries never match and never throw
    const junk = [null, undefined, 'x', 3, [], {}, { sr: 44100, featureVersion: 2 }, { sr: 44100, featureVersion: 2, modelId: 'beatthis', file: 'b' },
      { sr: 44100, featureVersion: 2, modelId: 'nope', file: 'n' }];
    assert.equal(findFollowerRef(junk, 'htdemucs6s'), null);
    assert.equal(findFollowerRef([...junk, L6], 'htdemucs6s'), L6);
    assert.equal(findFollowerRef([...junk, L6], 'beatthis', 'guitar'), null);
    assert.equal(findFollowerRef(refs, null), null, 'no separation model yet');
    assert.equal(findFollowerRef(undefined, 'htdemucs6s'), null);
    // an unknown model matches nothing, with or without an explicit stem
    for (const m of ['bogus', 'beatthis', null, undefined]) {
      assert.equal(findFollowerRef([{ ...BASS6, modelId: m }], m, 'bass'), null, `${m} bass`);
      assert.equal(findFollowerRef([{ ...L6, modelId: m, stem: 'guitar' }], m, 'guitar'), null, `${m} guitar`);
    }
  });

  test('mergeFollowerRefs keeps one entry per stem and replaces the same stem', () => {
    const list = [L6];
    const withBass = mergeFollowerRefs(list, BASS6);
    assert.deepEqual(withBass, [L6, BASS6], 'guitar and bass side by side');
    assert.deepEqual(list, [L6], 'input untouched');
    const g2 = { ...L6, file: 'analysis/a1/new.bin' };
    assert.deepEqual(mergeFollowerRefs(withBass, g2), [BASS6, g2]);
    const b2 = { ...BASS6, file: 'analysis/a1/new-bass.bin' };
    assert.deepEqual(mergeFollowerRefs(withBass, b2), [L6, b2]);
    assert.deepEqual(mergeFollowerRefs([{ ...L6, stem: 'guitar' }, BASS6], L6), [BASS6, L6], 'an explicit legacy stem is the same key');
    const v1 = { ...L6, featureVersion: 1 };
    assert.deepEqual(mergeFollowerRefs([v1, L4, null, BASS6], g2), [v1, L4, null, BASS6, g2], 'other models, versions and junk stay');
    const copy = mergeFollowerRefs(withBass, null);
    assert.deepEqual(copy, withBass);
    assert.notEqual(copy, withBass, 'a null ref returns a copy');
    assert.deepEqual(mergeFollowerRefs(undefined, L6), [L6]);
    assert.deepEqual(mergeFollowerRefs(null, null), []);
  });

  test('mergeFollowerRefs equals the old model-only merge on stem-less entries', () => {
    // pipeline.js mergeRefs before this round
    const oldMerge = (list, ref) => {
      const keep = (list ?? []).filter((r) => !(ref && r.sr === ref.sr && r.featureVersion === ref.featureVersion && r.modelId === ref.modelId));
      return ref ? [...keep, ref] : keep;
    };
    const v1 = { ...L6, featureVersion: 1, file: 'v1' };
    // stem-less entries without a separation model: their stem cannot be resolved, so the model-only key applies
    const bogus = { ...L6, modelId: 'bogus', file: 'b' };
    const noModel = { sr: 44100, featureVersion: 2, file: 'nm' };
    const lists = [undefined, [], [L6], [v1], [v1, L6], [L4, L6], [L6, L4, v1], [bogus, L6], [L6, noModel, bogus]];
    const refs = [null, L6, { ...L6, file: 'n' }, L4, { ...L4, file: 'm' }, { ...L6, modelId: 'htdemucs6s_full' }, v1,
      { ...bogus, file: 'b2' }, { ...noModel, file: 'nm2' }];
    for (const l of lists) for (const r of refs) assert.deepEqual(mergeFollowerRefs(l, r), oldMerge(l, r), `${JSON.stringify(l)} + ${JSON.stringify(r)}`);
    assert.deepEqual(mergeFollowerRefs([{ ...bogus, stem: 'bass' }, L6], { ...bogus, file: 'b2' }), [L6, { ...bogus, file: 'b2' }],
      'a ref without a resolvable stem replaces every entry of its model, whatever their stem');
  });

  test('partRates and mergePartRates: the legacy pair exactly as before, parts for other stems', () => {
    const t = loadFixture().intensity;
    const json = JSON.stringify(t);
    const pair = { onsetRate: t.instrumentOnsetRate, activeFrac: t.instrumentActiveFrac };
    assert.deepEqual(partRates(t, 'guitar', 'htdemucs6s'), pair);
    assert.deepEqual(partRates(t, undefined, 'htdemucs6s'), pair);
    assert.deepEqual(partRates(t, 'other', 'scnet4'), pair, 'other is the legacy stem on SCNet');
    assert.equal(partRates(t, 'bass', 'htdemucs6s'), null);
    assert.equal(partRates({ ...t, instrumentActiveFrac: null }, 'guitar', 'htdemucs6s'), null);
    assert.equal(partRates(null, 'guitar', 'htdemucs6s'), null);

    // the legacy stem: exactly analysis-worker.js's old {...intensity, instrumentOnsetRate, instrumentActiveFrac}
    const old = (res) => ({ ...t, instrumentOnsetRate: res.instrumentOnsetRate ?? null, instrumentActiveFrac: res.instrumentActiveFrac ?? null });
    const r = { onsetRate: t.instrumentOnsetRate.map((v) => v + 1), activeFrac: t.instrumentActiveFrac.map(() => 0.5) };
    const legacy = mergePartRates(t, 'guitar', 'htdemucs6s', r);
    assert.equal(JSON.stringify(legacy), JSON.stringify(old({ instrumentOnsetRate: r.onsetRate, instrumentActiveFrac: r.activeFrac })));
    assert.equal(JSON.stringify(mergePartRates(t, 'guitar', 'htdemucs6s', {})), JSON.stringify(old({})));
    assert.equal(JSON.stringify(mergePartRates(t, undefined, 'htdemucs6s', null)), JSON.stringify(old({})));
    assert.equal(Object.hasOwn(legacy, 'parts'), false, 'never parts for the legacy stem');
    assert.equal(mergePartRates(t, 'other', 'scnet4', r).instrumentOnsetRate, r.onsetRate);
    assert.equal(JSON.stringify(t), json, 'input untouched');

    // other stems go into parts and keep each other
    const withBass = mergePartRates(t, 'bass', 'htdemucs6s', r);
    assert.deepEqual(withBass.parts, { bass: r });
    assert.equal(withBass.instrumentOnsetRate, t.instrumentOnsetRate, 'the legacy pair stays');
    assert.deepEqual(partRates(withBass, 'bass', 'htdemucs6s'), r);
    const v = { onsetRate: r.onsetRate.map(() => 0), activeFrac: r.activeFrac.map(() => 0) };
    const both = mergePartRates(withBass, 'vocals', 'htdemucs6s', v);
    assert.deepEqual(both.parts, { bass: r, vocals: v });
    assert.ok(both.instrumentOnsetRate === t.instrumentOnsetRate && both.instrumentActiveFrac === t.instrumentActiveFrac, 'the legacy pair stays');
    // every player part other than the legacy one, on either model, leaves the legacy pair as it was
    for (const m of /** @type {const} */ (['htdemucs6s', 'scnet4'])) {
      for (const s of new Set(INSTRUMENTS.map((i) => instrumentStem(m, i)).filter((s) => s !== legacyRefStem(m)))) {
        const one = mergePartRates(both, s, m, v);
        assert.ok(one.instrumentOnsetRate === t.instrumentOnsetRate && one.instrumentActiveFrac === t.instrumentActiveFrac, `${m} ${s}: the legacy pair stays`);
      }
    }
    assert.deepEqual(Object.keys(both), [...Object.keys(t), 'parts']);
    assert.deepEqual(mergePartRates(both, 'bass', 'htdemucs6s', v).parts, { bass: v, vocals: v });
    assert.equal(mergePartRates(both, 'guitar', 'htdemucs6s', v).parts, both.parts, 'the legacy stem leaves parts alone');
    assert.deepEqual(validateAnalysis({ ...loadFixture(), intensity: both }), []);
    // incomplete rates for another stem leave the table as it is
    assert.equal(mergePartRates(withBass, 'drums', 'htdemucs6s', { onsetRate: r.onsetRate, activeFrac: null }), withBass);
    assert.equal(mergePartRates(withBass, 'drums', 'htdemucs6s'), withBass);
    assert.equal(mergePartRates(null, 'bass', 'htdemucs6s', r), null);
    assert.equal(partRates({ ...withBass, parts: { bass: { onsetRate: r.onsetRate } } }, 'bass', 'htdemucs6s'), null);
  });

  test('partPresence on real-shaped rows: 7.0 % and 5.5 % absent, 26.3 % and 31.8 % present, silent bars skipped', () => {
    const ex = rockRows(57, 4, 15);
    assert.deepEqual(partPresence(ex, 'piano'), { present: false, share: 0.07 });
    assert.deepEqual(partPresence(ex, 'other'), { present: true, share: 0.263 });
    assert.deepEqual(partPresence(ex, 'guitar'), { present: true, share: 1 });
    const full = rockRows(220, 12, 70);
    assert.deepEqual(partPresence(full, 'piano'), { present: false, share: 0.055 });
    assert.deepEqual(partPresence(full, 'other'), { present: true, share: 0.318 });
    // the 3 silent bars, where piano is within 30 dB of the loudest stem, change nothing (counted: 7/60 = 0.117, present)
    assert.deepEqual(partPresence(rockRows(57, 4, 15, 0), 'piano'), partPresence(ex, 'piano'));
    assert.deepEqual(partPresence(ex, 'piano', { minShare: 0.05 }), { present: true, share: 0.07 });
    // boundaries: a loudest stem at exactly −60 dB counts, and so does a stem exactly 30 dB below it
    assert.deepEqual(partPresence({ stems: ['drums', 'piano'], barDb: [[-60, -60.01], [-90, -60.01]] }, 'piano'), { present: true, share: 1 });
    assert.deepEqual(partPresence({ stems: ['drums', 'piano'], barDb: [[-20, -20], [-50.01, -50]] }, 'piano'), { present: true, share: 0.5 });
    // unknown: no intensity, no barDb, no row for the stem, or no bar loud enough to count
    assert.deepEqual(partPresence(null, 'piano'), UNKNOWN);
    assert.deepEqual(partPresence({ stems: ex.stems }, 'piano'), UNKNOWN);
    assert.deepEqual(partPresence({ ...ex, stems: ex.stems.slice(0, 4), barDb: ex.barDb.slice(0, 4) }, 'piano'), UNKNOWN);
    assert.deepEqual(partPresence({ ...ex, barDb: ex.barDb.slice(0, 5) }, 'piano'), UNKNOWN);
    assert.deepEqual(partPresence(rockRows(0, 0, 0), 'piano'), UNKNOWN);
    assert.deepEqual(partPresence(loadFixture().intensity, 'piano'), { present: true, share: 1 });
  });

  test('partPresence at the 10 % boundary: exactly 1 bar in 10 is present, 99 in 1000 is absent', () => {
    // D31: absent means FEWER than 10 % of the non-silent bars, and shares are rounded first, so 0.100 occurs.
    assert.deepEqual(partPresence(rockRows(10, 1, 0), 'piano'), { present: true, share: 0.1 });
    assert.deepEqual(partPresence(rockRows(1000, 100, 0), 'piano'), { present: true, share: 0.1 });
    assert.deepEqual(partPresence(rockRows(1000, 99, 0), 'piano'), { present: false, share: 0.099 });
    assert.deepEqual(partPresence(rockRows(10, 0, 0), 'piano'), { present: false, share: 0 });
  });

  test('partMissing: a non-legacy stem whose part is absent; never the legacy stem, unknown presence or an unknown model', () => {
    const absent = rockRows(57, 4, 3);
    assert.equal(partPresence(absent, 'piano').present, false);
    assert.equal(partPresence(absent, 'other').present, false);
    assert.equal(partMissing(absent, 'piano', 'htdemucs6s'), true);
    assert.equal(partMissing(absent, 'piano', 'htdemucs6s_full'), true);
    assert.equal(partMissing(absent, 'other', 'htdemucs6s'), true, 'other is not the legacy stem on a 6-stem model');
    assert.equal(partMissing(absent, 'guitar', 'htdemucs6s'), false, 'present');
    assert.equal(partMissing(absent, 'bass', 'htdemucs6s'), false, 'present');
    assert.equal(partMissing(rockRows(10, 1, 0), 'piano', 'htdemucs6s'), false, 'exactly 10 % is present');
    // the legacy stem is exempt even when its part is absent: other on SCNet (guitar and keys), guitar on HTDemucs
    assert.equal(partMissing(absent, 'other', 'scnet4'), false);
    assert.equal(partMissing(absent, instrumentStem('scnet4', 'keys'), 'scnet4'), false);
    const noGuitar = structuredClone(absent);
    noGuitar.barDb[noGuitar.stems.indexOf('guitar')] = noGuitar.barDb[0].map(() => -100);
    assert.equal(partPresence(noGuitar, 'guitar').present, false);
    assert.equal(partMissing(noGuitar, 'guitar', 'htdemucs6s'), false);
    assert.equal(partMissing(noGuitar, undefined, 'htdemucs6s'), false, 'undefined = the legacy stem');
    assert.equal(partMissing(noGuitar, null, 'htdemucs6s'), false, 'null = the legacy stem');
    // unknown presence does not count as missing
    assert.equal(partMissing(null, 'piano', 'htdemucs6s'), false);
    assert.equal(partMissing({ stems: absent.stems }, 'piano', 'htdemucs6s'), false, 'no barDb');
    assert.equal(partMissing(rockRows(0, 0, 0), 'piano', 'htdemucs6s'), false, 'every bar silent');
    // an unknown or missing model never blocks, and never throws
    for (const m of ['bogus', 'beatthis', null, undefined]) assert.equal(partMissing(absent, 'piano', m), false, String(m));
    // it is the rule analysisForPart applies
    for (const [stem, m] of [['piano', 'htdemucs6s'], ['bass', 'htdemucs6s'], ['vocals', 'scnet4']]) {
      const r = { onsetRate: absent.barDb[0].map(() => 1), activeFrac: absent.barDb[0].map(() => 0.5) };
      const view = analysisForPart({ stageB: 'done', intensity: mergePartRates(absent, stem, m, r) }, stem, m);
      assert.equal(view.intensity.instrumentOnsetRate === null, partMissing(absent, stem, m), `${m} ${stem}`);
    }
  });

  test('resolveRefStem: the legacy stem by default, a stem of the model, otherwise a throw', () => {
    assert.equal(resolveRefStem('htdemucs6s'), 'guitar');
    assert.equal(resolveRefStem('htdemucs6s', null), 'guitar');
    assert.equal(resolveRefStem('htdemucs6s_full', undefined), 'guitar');
    assert.equal(resolveRefStem('scnet4'), 'other');
    assert.equal(resolveRefStem('htdemucs6s', 'piano'), 'piano');
    assert.equal(resolveRefStem('scnet4', 'vocals'), 'vocals');
    for (const m of /** @type {const} */ (['htdemucs6s', 'htdemucs6s_full', 'scnet4'])) {
      for (const s of stemsForModel(m)) assert.equal(resolveRefStem(m, s), s, `${m} ${s}`);
    }
    assert.throws(() => resolveRefStem('scnet4', 'piano'), RangeError);
    assert.throws(() => resolveRefStem('scnet4', 'guitar'), RangeError);
    assert.throws(() => resolveRefStem('htdemucs6s', 'keys'), RangeError, 'an instrument id is not a stem');
    assert.throws(() => resolveRefStem('beatthis'), TypeError, 'not a separation model');
    assert.throws(() => resolveRefStem('bogus', 'bass'), TypeError);
  });

  test('followerRefMissing: no entry for the stem, or stage B done without its rates', () => {
    const a = loadFixture();
    const man = (refs, modelId = 'htdemucs6s') => ({ separation: { modelId }, followerRefs: refs });
    assert.equal(followerRefMissing(man([L6]), a, 'guitar'), false);
    assert.equal(followerRefMissing(man([L6]), a, undefined), false);
    assert.equal(followerRefMissing(man([]), a, 'guitar'), true);
    assert.equal(followerRefMissing({ separation: { modelId: 'htdemucs6s' } }, a, 'guitar'), true, 'no followerRefs at all');
    assert.equal(followerRefMissing(man([{ ...L6, featureVersion: 1 }]), a, 'guitar'), true, 'a version-1 reference is rebuilt');
    assert.equal(followerRefMissing(man([L6], null), a, 'guitar'), true, 'no separation model');
    // an invalid manifest (SongStore only warns) with an unknown model: missing, never a throw from partRates
    assert.equal(followerRefMissing(man([{ ...BASS6, modelId: 'bogus' }], 'bogus'), a, 'bass'), true, 'unknown model, explicit stem');
    assert.equal(followerRefMissing(man([{ ...L6, modelId: 'bogus' }], 'bogus'), a, undefined), true, 'unknown model, legacy stem');
    // the legacy pair missing after stage B: the reference must be rebuilt for its rates
    const noPair = { ...a, intensity: { ...a.intensity, instrumentOnsetRate: null, instrumentActiveFrac: null } };
    assert.equal(followerRefMissing(man([L6]), noPair, 'guitar'), true);
    assert.equal(followerRefMissing(man([L6]), { ...noPair, stageB: 'pending' }, 'guitar'), false, 'stage B has not run yet');
    assert.equal(followerRefMissing(man([L6]), { ...a, intensity: null }, 'guitar'), false);
    assert.equal(followerRefMissing(man([L6]), null, 'guitar'), false);
    // another stem needs its own entry and its own rates
    assert.equal(followerRefMissing(man([L6]), a, 'bass'), true);
    assert.equal(followerRefMissing(man([L6, BASS6]), a, 'bass'), true, 'an entry but no rates');
    const withBass = { ...a, intensity: mergePartRates(a.intensity, 'bass', 'htdemucs6s', { onsetRate: a.intensity.instrumentOnsetRate, activeFrac: a.intensity.instrumentActiveFrac }) };
    assert.equal(followerRefMissing(man([L6, BASS6]), withBass, 'bass'), false);
    assert.equal(followerRefMissing(man([L6]), withBass, 'bass'), true, 'rates but no entry');
    assert.equal(followerRefMissing(man([L6, BASS6]), { ...a, stageB: 'pending', intensity: null }, 'bass'), false);
    assert.equal(followerRefMissing(man([L4], 'scnet4'), a, instrumentStem('scnet4', 'keys')), false, 'SCNet keys uses the legacy other reference');
    // for every song imported before this round it is today's model-only check
    const hadRef = (m) => (m.followerRefs ?? []).some((x) => x.sr === 44100 && x.featureVersion === C.FEATURE_VERSION && x.modelId === m.separation?.modelId);
    for (const m of [man([L6]), man([]), man([L4]), man([L4], 'scnet4'), man([{ ...L6, featureVersion: 1 }]), man([L6], null), man([L6], 'htdemucs6s_full')]) {
      assert.equal(followerRefMissing(m, a, undefined), !hadRef(m), JSON.stringify(m));
      assert.equal(followerRefMissing(m, a, m.separation.modelId ? legacyRefStem(m.separation.modelId) : undefined), !hadRef(m), JSON.stringify(m));
    }
  });

  test("analysisForPart: the same object for the legacy stem, the part's rates (or null) otherwise", () => {
    const a = loadFixture();
    assert.equal(analysisForPart(a, 'guitar', 'htdemucs6s'), a);
    assert.equal(analysisForPart(a, undefined, 'htdemucs6s'), a);
    assert.equal(analysisForPart(a, 'other', 'scnet4'), a);
    assert.equal(analysisForPart(a, instrumentStem('scnet4', 'keys'), 'scnet4'), a);
    assert.equal(analysisForPart(null, 'bass', 'htdemucs6s'), null);
    const noIntensity = { ...a, intensity: null };
    assert.equal(analysisForPart(noIntensity, 'bass', 'htdemucs6s'), noIntensity);

    const r = { onsetRate: a.intensity.instrumentOnsetRate.map((v) => v / 2), activeFrac: a.intensity.instrumentActiveFrac.map((v) => v / 2) };
    const withBass = { ...a, intensity: mergePartRates(a.intensity, 'bass', 'htdemucs6s', r) };
    const bass = analysisForPart(withBass, 'bass', 'htdemucs6s');
    assert.notEqual(bass, withBass);
    assert.equal(bass.intensity.instrumentOnsetRate, r.onsetRate);
    assert.equal(bass.intensity.instrumentActiveFrac, r.activeFrac);
    assert.equal(bass.bars, withBass.bars, 'a shallow copy');
    assert.equal(bass.intensity.barDb, withBass.intensity.barDb);
    assert.equal(withBass.intensity.instrumentOnsetRate, a.intensity.instrumentOnsetRate, 'input untouched');
    assert.deepEqual(validateAnalysis(bass), []);
    // no rates for the part: null rates, so nav degrades as for a song without a reference
    const vocals = analysisForPart(withBass, 'vocals', 'htdemucs6s');
    assert.deepEqual([vocals.intensity.instrumentOnsetRate, vocals.intensity.instrumentActiveFrac], [null, null]);
    // rates for a part that is absent from its stem: null as well
    const quiet = structuredClone(withBass);
    const k = quiet.intensity.stems.indexOf('piano');
    quiet.intensity.barDb[k] = quiet.intensity.barDb[k].map(() => -100);
    quiet.intensity = mergePartRates(quiet.intensity, 'piano', 'htdemucs6s', r);
    assert.equal(partPresence(quiet.intensity, 'piano').present, false);
    const piano = analysisForPart(quiet, 'piano', 'htdemucs6s');
    assert.deepEqual([piano.intensity.instrumentOnsetRate, piano.intensity.instrumentActiveFrac], [null, null]);
    assert.equal(analysisForPart(quiet, 'bass', 'htdemucs6s').intensity.instrumentOnsetRate, quiet.intensity.parts.bass.onsetRate);
    // unknown presence (every bar silent) does not withhold the rates
    const silent = structuredClone(withBass);
    silent.intensity.barDb = silent.intensity.barDb.map((row) => row.map(() => -100));
    assert.equal(analysisForPart(silent, 'bass', 'htdemucs6s').intensity.instrumentOnsetRate, silent.intensity.parts.bass.onsetRate);
  });
});

// =============================================================================================
describe('messages and events', () => {
  test('every op and event name of §3.2–3.7 exists as a constant', () => {
    assert.deepEqual({ ...KIND }, { REQ: 'req', CANCEL: 'cancel', RES: 'res', EVT: 'evt' });
    const ops = ['sep/init', 'sep/separate', 'sep/throttle', 'sep/selftest', 'sep/benchmark', 'io/load-stems',
      'an/init', 'an/stage-a', 'an/stage-b', 'an/regrid', 'an/follower-ref',
      'fol/init', 'fol/load', 'fol/configure', 'fol/start', 'fol/timemap', 'fol/tempo', 'fol/edge', 'fol/stop',
      'fol/record', 'fol/estimate-bleed', 'fol/replay'];
    assert.deepEqual([...ALL_OPS].sort(), [...ops].sort());
    assert.deepEqual([...ALL_EVTS].sort(), ['an/progress', 'fol/diag', 'fol/level', 'fol/update', 'sep/progress']);
    assert.equal(OP.SEP_INIT, 'sep/init');
    assert.equal(OP.SEP_THROTTLE, 'sep/throttle');
    assert.equal(OP.IO_LOAD_STEMS, 'io/load-stems');
    assert.equal(OP.FOL_TIMEMAP, 'fol/timemap');
    assert.equal(OP.FOL_TEMPO, 'fol/tempo');
    assert.equal(EVT.SEP_PROGRESS, 'sep/progress');
    assert.deepEqual({ ...PORT }, { CAPTURE_START: 'capture-start', CAPTURE_STOP: 'capture-stop' });
    assert.deepEqual({ ...PROCESSOR }, { CAPTURE: 'session-capture', RECORDER: 'session-recorder', STRETCH: 'signalsmith-stretch' });
    assert.deepEqual(Object.values(WORKER).sort(), ['analysis', 'follower', 'io', 'separation']);
    const bus = ['song-opened', 'song-closed', 'import-progress', 'import-done', 'import-failed', 'transport', 'section',
      'edge-committed', 'edge-passed', 'edge-cancelled', 'sink-changed', 'command', 'cue', 'cue-queued', 'cue-rejected',
      'follow-state', 'calibration', 'settings-changed', 'error'];
    assert.deepEqual(Object.values(EV).sort(), [...bus].sort());
    assert.equal(EV.SINK_CHANGED, 'sink-changed');
    assert.equal(EV.EDGE_CANCELLED, 'edge-cancelled');
    assert.deepEqual(Object.values(ENGINE_EV).sort(), ['bar-ahead', 'edge-cancelled', 'edge-committed', 'edge-passed', 'run-start', 'section', 'timemap', 'transport']);
    assert.equal(new Set(Object.values(EV)).size, Object.values(EV).length);
    assert.equal(new Set(ALL_OPS).size, ALL_OPS.length);
    assert.equal(CUES.length, 8);
    assert.equal(COMMANDS.length, 10);
    assert.equal(EDGE_KINDS.length, 9);
  });

  test('emit/on round trip; unknown names throw', () => {
    const bus = new EventTarget();
    const seen = [];
    const off = on(bus, EV.SONG_OPENED, (detail, e) => seen.push([detail, e.type]));
    emit(bus, EV.SONG_OPENED, { songId: 'abc' });
    off();
    emit(bus, EV.SONG_OPENED, { songId: 'def' });
    assert.deepEqual(seen, [[{ songId: 'abc' }, 'song-opened']]);
    assert.throws(() => emit(bus, 'song-openned', {}), TypeError);
    assert.throws(() => on(bus, 'nope', () => {}), TypeError);
  });
});

// =============================================================================================
describe('schema: validateAnalysis', () => {
  test('the fixture is valid', () => {
    assert.deepEqual(validateAnalysis(loadFixture()), []);
  });

  /** @type {[string, (a: any) => void, RegExp][]} */
  const BROKEN = [
    ['beats not increasing', (a) => { a.beats[10] = a.beats[9]; }, /^beats\[10\]/],
    ['beatInBar length mismatch', (a) => { a.beatInBar.pop(); }, /^beatInBar: expected 64 entries/],
    ['invalid section label', (a) => { a.sections[2].label = 'drop'; }, /^sections\[2\]\.label/],
    ['last bar does not end at durationS', (a) => { a.bars[15].end = 31; }, /^bars\[15\]\.end/],
    ['gap between sections', (a) => { a.sections[2].startBar = 7; a.sections[2].start = 14; }, /^sections\[2\]\.startBar/],
    ['meter 5', (a) => { a.meter = 5; }, /^meter/],
    ['vampQ[2] has the wrong length', (a) => { a.jump.vampQ[2].pop(); }, /^jump\.vampQ\.2/],
    ['instrumentActiveFrac above 1', (a) => { a.intensity.instrumentActiveFrac[3] = 1.5; }, /^intensity\.instrumentActiveFrac\[3\]/],
    ['beatTriad disagrees with beatChord', (a) => { a.chords.beatTriad[30] = { root: 0, q: 'maj' }; }, /^chords\.beatTriad\[30\]/],
    ['jump edge q above 1', (a) => { a.jump.edges[0].q = 1.4; }, /^jump\.edges\[0\]\.q/],
    ['bar start differs from its first beat', (a) => { a.bars[3].start = 6.1; a.bars[2].end = 6.1; }, /^bars\[3\]\.start/],
    ['inputs.models.beatthis not a SHA-256', (a) => { a.inputs.models.beatthis = 'abc'; }, /^inputs\.models\.beatthis/],
    ['unknown sectionsSource', (a) => { a.sectionsSource = 'manual'; }, /^sectionsSource/],
    ['key tonic 12', (a) => { a.key.tonic = 12; }, /^key\.tonic/],
    ['missing tempo', (a) => { delete a.tempo; }, /^tempo/],
    ['beats numbered out of order within a bar', (a) => { a.beatInBar[5] = 3; }, /^bars\[1\]\.beatCount/],
    ['bar count does not match the beats', (a) => { a.bars[3].beatCount = 3; }, /^bars\[3\]\.beatCount/],
  ];
  for (const [name, mutate, pathRe] of BROKEN) {
    test(`broken variant: ${name}`, () => {
      const a = loadFixture();
      mutate(a);
      const problems = validateAnalysis(a);
      assert.ok(problems.length >= 1, `expected problems for ${name}`);
      assert.ok(problems.some((p) => pathRe.test(p)), `no problem matching ${pathRe}: ${JSON.stringify(problems)}`);
    });
  }

  test('non-objects are rejected', () => {
    for (const v of [null, 42, 'x', []]) assert.ok(validateAnalysis(v).length >= 1);
  });

  test('a section labelled unknown is valid (Foote fallback)', () => {
    const a = loadFixture();
    a.sections[1].label = 'unknown';
    a.sections[1].name = 'Section B';
    assert.deepEqual(validateAnalysis(a), []);
    for (const s of a.sections) s.label = 'unknown';
    a.sectionsSource = 'foote';
    a.inputs.models.linkseg = null;
    assert.deepEqual(validateAnalysis(a), []);
  });

  test("'truth' fixtures and stage-A-only analyses are valid", () => {
    const a = loadFixture();
    a.sectionsSource = 'truth';
    a.inputs = { stemsModelId: null, models: { beatthis: 'truth', linkseg: 'truth', chordmini: 'truth' } };
    a.jump = null;
    a.intensity = null;
    a.stageB = 'skipped';
    assert.deepEqual(validateAnalysis(a), []);
    const b = loadFixture();
    Object.assign(b, { stageB: 'pending', chords: null, key: null, jump: null, intensity: null });
    assert.deepEqual(validateAnalysis(b), []);
    const c = loadFixture();
    c.intensity.instrumentOnsetRate = null;
    c.intensity.instrumentActiveFrac = null;
    assert.deepEqual(validateAnalysis(c), []);
  });

  test('optional intensity.parts (instruments round): per-stem rates, one per bar', () => {
    const n = loadFixture().bars.length;
    const withParts = (parts) => { const a = loadFixture(); a.intensity.parts = parts; return a; };
    const ok = () => ({ onsetRate: Array(n).fill(2.5), activeFrac: Array(n).fill(0.25) });
    assert.deepEqual(validateAnalysis(withParts({ bass: ok(), vocals: { onsetRate: Array(n).fill(0), activeFrac: Array(n).fill(1), note: 'ignored' } })), []);
    assert.deepEqual(validateAnalysis(withParts({})), []);
    /** @type {[string, any, RegExp][]} */
    const bad = [
      ['a key that is not a stem', { banjo: ok() }, /^intensity\.parts\.banjo/],
      ['an instrument id as key', { keys: ok() }, /^intensity\.parts\.keys/],
      ['onsetRate of the wrong length', { bass: { ...ok(), onsetRate: [1, 2] } }, /^intensity\.parts\.bass\.onsetRate: expected 16 entries/],
      ['a negative onsetRate', { bass: { ...ok(), onsetRate: [-1, ...Array(n - 1).fill(0)] } }, /^intensity\.parts\.bass\.onsetRate\[0\]/],
      ['activeFrac above 1', { bass: { ...ok(), activeFrac: Array(n).fill(1.5) } }, /^intensity\.parts\.bass\.activeFrac\[0\]/],
      ['activeFrac missing', { bass: { onsetRate: ok().onsetRate } }, /^intensity\.parts\.bass\.activeFrac/],
      ['activeFrac null', { bass: { ...ok(), activeFrac: null } }, /^intensity\.parts\.bass\.activeFrac/],
      ['a part that is not an object', { bass: [1] }, /^intensity\.parts\.bass/],
      ['parts as an array', [ok()], /^intensity\.parts/],
      ['parts null', null, /^intensity\.parts/],
    ];
    for (const [name, parts, re] of bad) {
      const problems = validateAnalysis(withParts(parts));
      assert.ok(problems.some((p) => re.test(p)), `${name}: ${JSON.stringify(problems)}`);
    }
  });

  test('long runs of bad entries are summarised', () => {
    const a = loadFixture();
    a.beatConf = a.beatConf.map(() => 2);
    const problems = validateAnalysis(a).filter((p) => p.startsWith('beatConf'));
    assert.equal(problems.length, 6);
    assert.match(problems[5], /59 more invalid entries/);
  });
});

// =============================================================================================
function exampleManifest() {
  return {
    schema: 1,
    songId: 'a'.repeat(64),
    title: 'Song',
    fileName: 'Song.mp3',
    fileSize: 4_000_000,
    fileType: 'audio/mpeg',
    createdAt: '2026-12-05T10:00:00.000Z',
    updatedAt: '2026-12-05T10:05:00.000Z',
    durationS: 240,
    frames: 240 * 44100,
    sampleRate: 44100,
    source: { sampleRate: 48000, channels: 2 },
    mix: { file: 'mix.s16' },
    separation: {
      status: 'done', modelId: 'htdemucs6s', modelSha256: MODELS.htdemucs6s.sha256, backend: 'webgpu',
      stems: STEMS_6.map((name) => ({ name, file: `stems/htdemucs6s/${name}.s16` })),
      segmentsDone: 41, segments: 41, seconds: 60.5, rtf: 0.25,
    },
    analysis: { status: 'done', version: 1, dir: 'analysis/a1', stageB: 'done' },
    followerRefs: [{ sr: 44100, featureVersion: 1, modelId: 'htdemucs6s', file: 'analysis/a1/follower-44100-f1-htdemucs6s.bin' }],
    user: {
      meter: null, tempoScale: 1, downbeatShift: 0, tempoPct: 100,
      mix: { guitar: { mute: true, solo: false, volDb: -12 } }, lastX: 0, countIn: null,
    },
  };
}

describe('schema: validateManifest', () => {
  test('an inline example is valid, and a fresh one too', () => {
    assert.deepEqual(validateManifest(exampleManifest()), []);
    const m = exampleManifest();
    m.separation = { status: 'none', modelId: null, modelSha256: null, backend: null, stems: [], segmentsDone: 0, segments: 0, seconds: null, rtf: null };
    m.analysis = { status: 'none', version: 1, dir: 'analysis/a1', stageB: 'pending' };
    m.followerRefs = [];
    m.user.mix = null;
    m.user.countIn = { enabled: true, bars: 2 };
    assert.deepEqual(validateManifest(m), []);
  });

  test('optional instruments-round fields: followerRefs[].stem and user.mixPart', () => {
    const m = exampleManifest();
    m.followerRefs.push({ sr: 44100, featureVersion: 2, modelId: 'htdemucs6s', file: 'analysis/a1/follower-44100-f2-htdemucs6s-bass.bin', stem: 'bass' });
    m.followerRefs.push({ sr: 44100, featureVersion: 2, modelId: 'htdemucs6s', file: 'analysis/a1/follower-44100-f2-htdemucs6s.bin', stem: 'guitar' });
    m.user.mixPart = 'piano';
    m.user.note = 'unknown fields stay ignored';
    m.followerRefs[0].note = 'ignored';
    assert.deepEqual(validateManifest(m), []);
    const s4 = exampleManifest();
    Object.assign(s4.separation, { modelId: 'scnet4', modelSha256: MODELS.scnet4.sha256, stems: STEMS_4.map((name) => ({ name, file: `stems/scnet4/${name}.s16` })) });
    s4.followerRefs = [{ sr: 44100, featureVersion: 2, modelId: 'scnet4', file: 'a' }, { sr: 44100, featureVersion: 2, modelId: 'scnet4', file: 'b', stem: 'vocals' }];
    s4.user.mixPart = 'vocals';
    assert.deepEqual(validateManifest(s4), []);
    /** @type {[string, (m: any) => void, RegExp][]} */
    const bad = [
      ['a stem that is no stem', (x) => { x.followerRefs[0].stem = 'banjo'; }, /^followerRefs\[0\]\.stem/],
      ['an instrument id as stem', (x) => { x.followerRefs[0].stem = 'keys'; }, /^followerRefs\[0\]\.stem/],
      ['a null stem', (x) => { x.followerRefs[0].stem = null; }, /^followerRefs\[0\]\.stem/],
      ['a guitar reference of the 4-stem model', (x) => { x.followerRefs[0] = { sr: 44100, featureVersion: 2, modelId: 'scnet4', file: 'f', stem: 'guitar' }; }, /^followerRefs\[0\]\.stem/],
      ['mixPart not a stem', (x) => { x.user.mixPart = 'banjo'; }, /^user\.mixPart/],
      ['mixPart as an instrument id', (x) => { x.user.mixPart = 'keys'; }, /^user\.mixPart/],
      ['mixPart null', (x) => { x.user.mixPart = null; }, /^user\.mixPart/],
      ['mixPart empty', (x) => { x.user.mixPart = ''; }, /^user\.mixPart/],
    ];
    for (const [name, mutate, re] of bad) {
      const x = exampleManifest();
      mutate(x);
      const problems = validateManifest(x);
      assert.ok(problems.some((p) => re.test(p)), `${name}: ${JSON.stringify(problems)}`);
    }
    // a mix saved for the piano part on HTDemucs stays valid once the song is separated again with SCNet
    // (a re-import keeps `user`); like the user.mix keys, mixPart may name a stem the current model lacks
    for (const stem of ['guitar', 'piano']) {
      const x = structuredClone(s4);
      x.user.mixPart = stem;
      assert.deepEqual(validateManifest(x), [], `${stem} saved under a 6-stem model`);
    }
    const running = exampleManifest();
    running.user.mixPart = 'piano';
    running.user.mix.piano = { mute: true, solo: false, volDb: -12 };
    Object.assign(running.separation, { status: 'running', modelId: 'scnet4', modelSha256: MODELS.scnet4.sha256, stems: [], segmentsDone: 0, segments: 0, seconds: null, rtf: null });
    assert.deepEqual(validateManifest(running), [], 'the re-import separation patch');
  });

  /** @type {[string, (m: any) => void, RegExp][]} */
  const BROKEN = [
    ['songId not a SHA-256', (m) => { m.songId = 'song-1'; }, /^songId/],
    ['durationS disagrees with frames', (m) => { m.durationS = 250; }, /^durationS/],
    ['done without modelSha256', (m) => { m.separation.modelSha256 = null; }, /^separation\.modelSha256/],
    ['guitar stem for the 4-stem model', (m) => { m.separation.modelId = 'scnet4'; m.separation.modelSha256 = MODELS.scnet4.sha256; }, /^separation\.stems\[4\]\.name/],
    ['tempoPct 200', (m) => { m.user.tempoPct = 200; }, /^user\.tempoPct/],
    ['analysis.dir mismatch', (m) => { m.analysis.dir = 'analysis/a2'; }, /^analysis\.dir/],
    ['createdAt not ISO', (m) => { m.createdAt = 'yesterday'; }, /^createdAt/],
    ['sampleRate 48000', (m) => { m.sampleRate = 48000; }, /^sampleRate/],
    ['followerRef with a bad sr', (m) => { m.followerRefs[0].sr = 22050; }, /^followerRefs\[0\]\.sr/],
    ['countIn of 3 bars', (m) => { m.user.countIn = { enabled: true, bars: 3 }; }, /^user\.countIn\.bars/],
  ];
  for (const [name, mutate, pathRe] of BROKEN) {
    test(`broken variant: ${name}`, () => {
      const m = exampleManifest();
      mutate(m);
      const problems = validateManifest(m);
      assert.ok(problems.some((p) => pathRe.test(p)), `no problem matching ${pathRe}: ${JSON.stringify(problems)}`);
    });
  }
});

describe('schema: follower update, jump edge, calibration', () => {
  const update = () => ({ frame: 100, tCap: 12.5, refFrame: 640, refSec: 12.8, arrSec: 12.8, epoch: 0, remapSec: 0,
    state: 'TRACK', lostCause: null, conf: 0.8, kappaMeas: 1.01, levelDb: -20, gateOpen: true, runId: 1 });
  const edge = () => ({ id: 'e1', kind: 'again', cutX: 20, landX: 12, xfadeS: 0.03, quality: 0.4, stemPolicy: { drums: 'duck' },
    status: 'committed', tIn: 10.2, tBar: 10.4, tOut: 10.57, aCut: 20, clipId: 'c1', runId: 1 });
  const calib = () => ({ rttFrames: 1323, rttMs: 30, jitterMs: 0.2, polarity: 1, psr: 8, runs: 5, sampleRate: 44100,
    renderQuantumSize: 128, baseLatency: 0.005, outputLatency: 0.01, engineOffsetMs: 0, bleedG: null, noiseFloorDb: null,
    headphones: true, biasMs: 0, loopChannel: 1, inputLabel: 'Interface', sinkId: '', date: '2026-12-05T12:00:00Z', method: 'cable' });

  test('valid examples', () => {
    assert.deepEqual(validateFollowerUpdate(update()), []);
    assert.deepEqual(validateFollowerUpdate({ ...update(), state: 'LOST', lostCause: 'a', kappaMeas: null, levelDb: -Infinity }), []);
    assert.deepEqual(validateJumpEdge(edge()), []);
    assert.deepEqual(validateJumpEdge({ id: 'e2', kind: 'next', cutX: 8, landX: 12, xfadeS: 0.12, quality: Infinity, stemPolicy: {}, status: 'ready' }), []);
    assert.deepEqual(validateCalibration(calib()), []);
    assert.deepEqual(validateCalibration({ ...calib(), method: 'estimate', runs: 0, loopChannel: null, bleedG: [1.2, 0.5], noiseFloorDb: -70 }), []);
    // optional outputLabel (fix round 4): a name, or '' when unknown
    assert.deepEqual(validateCalibration({ ...calib(), outputLabel: 'Default - Wired headphones' }), []);
    assert.deepEqual(validateCalibration({ ...calib(), outputLabel: '' }), []);
  });

  test('optional calibration parts per instrument (instruments round)', () => {
    const parts = {
      vocals: { bleedG: [0.5, 0, 1.2], noiseFloorDb: -72, channel: 1, biasMs: 0 },
      drums: { bleedG: null, noiseFloorDb: null, channel: 'sum', biasMs: -12.5 },
      bass: { bleedG: null, noiseFloorDb: -80, channel: null, biasMs: 3, note: 'unknown fields stay ignored' },
      keys: { bleedG: [0], noiseFloorDb: null, channel: 0, biasMs: 0 },
    };
    assert.deepEqual(validateCalibration({ ...calib(), parts }), []);
    assert.deepEqual(validateCalibration({ ...calib(), parts: {} }), []);
    /** @type {[any, RegExp][]} */
    const bad = [
      [{ guitar: parts.vocals }, /^parts\.guitar/],
      [{ banjo: parts.vocals }, /^parts\.banjo/],
      [{ vocals: { ...parts.vocals, channel: 2 } }, /^parts\.vocals\.channel/],
      [{ vocals: { ...parts.vocals, channel: undefined } }, /^parts\.vocals\.channel/],
      [{ vocals: { ...parts.vocals, bleedG: [0.1, -0.2] } }, /^parts\.vocals\.bleedG\[1\]/],
      [{ vocals: { ...parts.vocals, bleedG: [] } }, /^parts\.vocals\.bleedG/],
      [{ vocals: { ...parts.vocals, bleedG: undefined } }, /^parts\.vocals\.bleedG/],
      [{ vocals: { ...parts.vocals, noiseFloorDb: '-70' } }, /^parts\.vocals\.noiseFloorDb/],
      [{ drums: { ...parts.drums, biasMs: undefined } }, /^parts\.drums\.biasMs/],
      [{ drums: { ...parts.drums, biasMs: null } }, /^parts\.drums\.biasMs/],
      [{ drums: null }, /^parts\.drums/],
      [[parts.vocals], /^parts/],
      [null, /^parts/],
    ];
    for (const [p, re] of bad) {
      const problems = validateCalibration({ ...calib(), parts: p });
      assert.ok(problems.some((x) => re.test(x)), `${JSON.stringify(p)}: ${JSON.stringify(problems)}`);
    }
  });

  test('broken examples', () => {
    assert.ok(validateFollowerUpdate({ ...update(), state: 'SEED' }).some((p) => p.startsWith('state')));
    assert.ok(validateFollowerUpdate({ ...update(), conf: 2 }).some((p) => p.startsWith('conf')));
    assert.ok(validateFollowerUpdate({ ...update(), remapSec: undefined }).some((p) => p.startsWith('remapSec')));
    assert.ok(validateJumpEdge({ ...edge(), tBar: undefined }).some((p) => p.startsWith('tBar')));
    assert.ok(validateJumpEdge({ ...edge(), tBar: 11 }).some((p) => p.startsWith('tBar')));
    assert.ok(validateJumpEdge({ ...edge(), kind: 'jump' }).some((p) => p.startsWith('kind')));
    assert.ok(validateJumpEdge({ ...edge(), status: 'cancelled', reason: undefined }).some((p) => p.startsWith('reason')));
    assert.ok(validateJumpEdge({ ...edge(), stemPolicy: { drums: 'mute' } }).some((p) => p.startsWith('stemPolicy.drums')));
    assert.ok(validateCalibration({ ...calib(), loopChannel: 2 }).some((p) => p.startsWith('loopChannel')));
    assert.ok(validateCalibration({ ...calib(), biasMs: undefined }).some((p) => p.startsWith('biasMs')));
    assert.ok(validateCalibration({ ...calib(), method: 'tap' }).some((p) => p.startsWith('method')));
    assert.ok(validateCalibration({ ...calib(), outputLabel: 3 }).some((p) => p.startsWith('outputLabel')));
  });
});

// =============================================================================================
describe('Grid', () => {
  test('acceptance values on analysis-basic.json', () => {
    const g = new Grid(loadFixture());
    assert.equal(g.nBars, 16);
    assert.equal(g.nBeats, 64);
    assert.equal(g.meter, 4);
    assert.equal(g.duration, 32);
    assert.equal(g.barStart(4), 8);
    const ba = g.barAt(9.1);
    assert.equal(ba.bar, 4);
    assert.ok(Math.abs(ba.frac - 0.55) < 1e-9, `frac ${ba.frac}`);
    assert.equal(g.nextBarLine(7.95), 4);
    assert.equal(g.sectionAt(13), 2);
    assert.equal(g.phraseBoundaryAfter(3, 4), 6);
    assert.equal(g.beatLenAt(5), 0.5);
    assert.deepEqual(g.musicalPos(9.25), { bar: 4, beat: 2, phase: 0.5 });
  });

  test('other queries on the fixture', () => {
    const g = new Grid(loadFixture());
    assert.equal(g.barStart(16), 32);
    assert.equal(g.barEnd(15), 32);
    assert.equal(g.barEnd(16), 32);
    assert.equal(g.barStart(-1), 0);
    assert.throws(() => g.barStart(17), RangeError);
    assert.throws(() => g.barStart(1.5), RangeError);
    assert.equal(g.beatTime(3), 1.5);
    assert.equal(g.beatTime(64), 32);
    assert.deepEqual(g.beatAt(9.25), { beat: 18, frac: 0.5 });
    assert.equal(g.barLenAt(5), 2);
    assert.equal(g.nextBarLine(8), 5);
    assert.equal(g.nextBarLine(7.95, 0.1), 5);
    assert.equal(g.nextBarLine(30.5), 16);
    assert.equal(g.nextBeat(9.25), 19);
    assert.equal(g.nextBeatTime(9.25), 9.5);
    assert.equal(g.nextBeatTime(9.25, 0.3), 10);
    assert.equal(g.nextBeatTime(31.6), Infinity);
    assert.equal(g.sectionAt(0), 0);
    assert.equal(g.sectionAt(12), 2);
    assert.equal(g.sectionAt(31.99), 4);
    assert.equal(g.sectionAt(40), 4);
    assert.equal(g.sectionAtBar(5), 1);
    assert.equal(g.sectionAtBar(6), 2);
    assert.equal(g.section(2).label, 'chorus');
    assert.equal(g.phraseBoundaryAfter(2, 4), 6);
    assert.equal(g.phraseBoundaryAfter(6, 4), 10);
    assert.equal(g.phraseBoundaryAfter(0, 4), 2, 'capped at the section end');
    assert.equal(g.phraseBoundaryAfter(6, 2), 8);
    assert.equal(g.phraseBoundaryAfter(-1, 4), 0);
    assert.equal(g.phraseBoundaryAfter(15, 4), 16);
    assert.equal(g.phraseBoundaryAfter(16, 4), 16);
    assert.deepEqual(g.barAt(40), { bar: 15, frac: 1 });
    assert.deepEqual(g.musicalPos(0), { bar: 0, beat: 0, phase: 0 });
    assert.deepEqual(g.musicalPos(31.75), { bar: 15, beat: 3, phase: 0.5 });
    assert.equal(g.barOfBeat(17), 4);
    assert.deepEqual(g.bar(4), { i: 4, start: 8, end: 10, firstBeat: 16, beatCount: 4 });
    assert.throws(() => g.bar(16), RangeError);
    const fg = g.toFollowerGrid();
    assert.equal(fg.duration, 32);
    assert.equal(fg.beats.length, 64);
    assert.equal(new Grid(fg).barStart(4), 8);
  });

  /** A 3/4 song with a one-beat pickup and a long last bar, built like stage A would. */
  function waltzWithPickup() {
    const beatLen = 60 / 96; // 0.625 s
    const first = 0.5;
    const nBars = 8;
    const beats = Array.from({ length: 1 + nBars * 3 }, (_, j) => first + j * beatLen);
    const beatInBar = beats.map((_, j) => (j === 0 ? 3 : ((j - 1) % 3) + 1));
    const durationS = 16.5;
    const bars = Array.from({ length: nBars }, (_, i) => {
      const fb = 1 + i * 3;
      return { i, start: beats[fb], end: i === nBars - 1 ? durationS : beats[fb + 3], firstBeat: fb, beatCount: 3 };
    });
    const sections = [
      { i: 0, startBar: 0, endBar: 4, start: bars[0].start, end: bars[3].end, label: 'verse', group: 'A', name: 'Verse' },
      { i: 1, startBar: 4, endBar: 8, start: bars[4].start, end: durationS, label: 'chorus', group: 'B', name: 'Chorus' },
    ];
    return {
      schema: 1, version: 1, songId: 'waltz-pickup', durationS,
      inputs: { stemsModelId: null, models: { beatthis: 'truth', linkseg: 'truth', chordmini: 'truth' } },
      beats, beatInBar, beatConf: beats.map(() => 1), meter: 3, pickupBeats: 1, bars,
      tempo: { songBpm: 96, localBpm: beats.map(() => 96) },
      gridFlags: { uncertain: false, fMeasure: 1, nearBound: false, user: { meter: null, tempoScale: 1, downbeatShift: 0 } },
      sections, sectionsSource: 'truth', stageB: 'skipped', chords: null, key: null, jump: null, intensity: null,
    };
  }

  test('pickup, 3/4 and a last bar ending at duration', () => {
    const a = waltzWithPickup();
    assert.deepEqual(validateAnalysis(a), [], 'the waltz analysis is valid');
    const badPickup = waltzWithPickup();
    badPickup.beatInBar[0] = 2;
    assert.ok(validateAnalysis(badPickup).some((p) => p.startsWith('beatInBar[0]')), 'pickup numbering is checked');
    const g = new Grid(a);
    const approx = (x, y, msg) => assert.ok(Math.abs(x - y) < 1e-9, `${msg}: ${x} vs ${y}`);
    assert.equal(g.meter, 3);
    assert.equal(g.pickupBeats, 1);
    assert.equal(g.nBars, 8);
    // pickup
    approx(g.barStart(0), 1.125, 'bar 0 start');
    const p = g.barAt(0.6);
    assert.equal(p.bar, -1);
    approx(p.frac, 0.6 / 1.125, 'pickup frac');
    assert.equal(g.barEnd(-1), 1.125);
    const mp = g.musicalPos(0.6);
    assert.equal(mp.bar, -1);
    assert.equal(mp.beat, 2, 'the pickup beat is beat 2 of the virtual bar −1');
    approx(mp.phase, 0.1 / 0.625, 'pickup phase');
    assert.equal(g.musicalPos(0.2).beat, 1, 'before the first beat: the beat before it');
    assert.equal(g.barOfBeat(0), -1);
    assert.equal(g.nextBarLine(0), 0);
    assert.equal(g.sectionAt(0.3), 0);
    assert.equal(g.phraseBoundaryAfter(-1, 4), 0);
    // 3/4 body
    approx(g.beatLenAt(5), 0.625, 'beat length');
    approx(g.barLenAt(5), 1.875, 'bar length');
    assert.deepEqual(g.musicalPos(1.125 + 1.875 * 2 + 0.625 * 2 + 0.3125), { bar: 2, beat: 2, phase: 0.5 });
    assert.equal(g.phraseBoundaryAfter(1, 4), 4);
    assert.equal(g.phraseBoundaryAfter(5, 4), 8);
    assert.equal(g.phraseBoundaryAfter(4, 2), 6);
    // last bar: starts at 14.25 and ends at duration 16.5 (longer than 1.875)
    approx(g.barStart(7), 14.25, 'last bar start');
    assert.equal(g.barEnd(7), 16.5);
    assert.equal(g.barStart(8), 16.5);
    const last = g.barAt(16);
    assert.equal(last.bar, 7);
    approx(last.frac, (16 - 14.25) / (16.5 - 14.25), 'last bar frac');
    assert.equal(g.nextBarLine(15), 8);
    approx(g.barLenAt(16.4), 1.875, 'nominal bar length in the last bar');
    const end = g.musicalPos(16.4);
    assert.deepEqual([end.bar, end.beat, end.phase], [7, 2, 1]);
    assert.equal(g.sectionAt(16.4), 1);
    assert.equal(g.nextBeatTime(16), Infinity);
  });
});

// =============================================================================================
describe('Pcm helpers', () => {
  class FakeAudioBuffer {
    constructor({ length, numberOfChannels, sampleRate }) {
      this.length = length;
      this.numberOfChannels = numberOfChannels;
      this.sampleRate = sampleRate;
      this.data = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
    }
    getChannelData(c) { return this.data[c]; }
    copyFromChannel() { throw new TypeError('copyFromChannel must not be used (SAB views are rejected)'); }
    copyToChannel() { throw new TypeError('copyToChannel must not be used (SAB views are rejected)'); }
  }

  test('createPcm and pcmViews', () => {
    const pcm = createPcm(1000);
    assert.equal(pcm.frames, 1000);
    assert.equal(pcm.sampleRate, 44100);
    assert.equal(pcm.channels.length, 2);
    for (const b of pcm.channels) assert.ok(b instanceof SharedArrayBuffer && b.byteLength === 4000);
    const v = pcmViews(pcm);
    assert.ok(v[0] instanceof Float32Array && v[0].length === 1000 && v[0].buffer === pcm.channels[0]);
    assert.throws(() => createPcm(-1), RangeError);
    assert.throws(() => createPcm(10, 0), RangeError);
  });

  test('pcmFromAudioBuffer / fillAudioBuffer round trip with a fake AudioBuffer', () => {
    const n = 4410;
    const src = new FakeAudioBuffer({ length: n, numberOfChannels: 2, sampleRate: 44100 });
    for (let i = 0; i < n; i++) {
      src.data[0][i] = Math.sin(i * 0.01);
      src.data[1][i] = Math.cos(i * 0.013) * 0.5;
    }
    const pcm = pcmFromAudioBuffer(src);
    assert.equal(pcm.frames, n);
    assert.equal(pcm.sampleRate, 44100);
    assert.ok(pcm.channels.every((b) => b instanceof SharedArrayBuffer));
    const views = pcmViews(pcm);
    assert.deepEqual(views[0], src.data[0]);
    assert.deepEqual(views[1], src.data[1]);

    const whole = new FakeAudioBuffer({ length: n, numberOfChannels: 2, sampleRate: 44100 });
    assert.equal(fillAudioBuffer(whole, pcm), n);
    assert.deepEqual(whole.data[0], src.data[0]);
    assert.deepEqual(whole.data[1], src.data[1]);

    const part = new FakeAudioBuffer({ length: 1000, numberOfChannels: 2, sampleRate: 44100 });
    part.data[0].fill(9);
    assert.equal(fillAudioBuffer(part, pcm, { from: 4000 }), 410);
    assert.deepEqual(part.data[0].subarray(0, 410), src.data[0].subarray(4000));
    assert.ok(part.data[0].subarray(410).every((x) => x === 0), 'past the end is zero-filled');

    const mono = pcmFromChannels([Float32Array.of(1, 2, 3)]);
    const stereo = new FakeAudioBuffer({ length: 3, numberOfChannels: 2, sampleRate: 44100 });
    fillAudioBuffer(stereo, mono);
    assert.deepEqual([...stereo.data[1]], [1, 2, 3], 'mono Pcm fills both channels');
  });
});

// =============================================================================================
describe('SlotRing', () => {
  const sampleOf = (frame, c) => ((frame * 7 + c * 13) % 1000) / 1000 - 0.5;
  const block = (frame0, n, c) => Float32Array.from({ length: n }, (_, k) => sampleOf(frame0 + k, c));

  test('round trip over 10,000 quanta with wrap-around and mixed 64/128 quanta', () => {
    const ring = createSlotRing({ nSlots: 64, maxQuantum: 128, nCh: 2 });
    const w = new SlotRingWriter(ring);
    const r = new SlotRingReader(ring);
    let frame = 5000;
    let expected = 5000;
    let slots = 0;
    let checked = 0;
    let seed = 1;
    const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    const check = (frame0, x, n) => {
      assert.equal(frame0, expected, 'stamp is exact');
      for (let k = 0; k < n; k++) {
        if (x[2 * k] !== Math.fround(sampleOf(frame0 + k, 0)) || x[2 * k + 1] !== Math.fround(sampleOf(frame0 + k, 1))) {
          assert.fail(`sample mismatch at frame ${frame0 + k}`);
        }
      }
      expected += n;
      checked++;
    };
    for (let q = 0; q < 10000; q++) {
      const n = rand() < 0.5 ? 64 : 128;
      assert.ok(w.write(frame, [block(frame, n, 0), block(frame, n, 1)], n));
      frame += n;
      slots++;
      if (rand() < 0.3 || r.pending > 50) r.drain(check);
    }
    r.drain(check);
    assert.equal(checked, slots);
    assert.equal(expected, frame);
    assert.equal(r.dropped, 0);
    assert.ok(slots > ring.nSlots * 100, 'the ring wrapped many times');
  });

  test('a full ring counts DROPPED and written stamps stay exact', () => {
    const ring = createSlotRing({ nSlots: 8, maxQuantum: 128, nCh: 2 });
    const w = new SlotRingWriter(ring);
    const r = new SlotRingReader(ring);
    const results = [];
    for (let i = 0; i < 13; i++) results.push(w.write(i * 128, [block(i * 128, 128, 0), block(i * 128, 128, 1)], 128));
    assert.deepEqual(results, [...Array(8).fill(true), ...Array(5).fill(false)]);
    assert.equal(w.dropped, 5);
    assert.equal(r.dropped, 5);
    assert.equal(new Int32Array(ring.ctrl)[RING.DROPPED], 5);
    const stamps = [];
    r.drain((f0, x, n) => { stamps.push(f0); assert.equal(n, 128); assert.equal(x[0], Math.fround(sampleOf(f0, 0))); });
    assert.deepEqual(stamps, [0, 128, 256, 384, 512, 640, 768, 896]);
    // after draining, writing resumes; the gap is visible from the stamps
    assert.ok(w.write(13 * 128, [block(13 * 128, 64, 0), block(13 * 128, 64, 1)], 64));
    r.drain((f0, x, n) => { stamps.push(f0); assert.equal(n, 64); });
    assert.equal(stamps.at(-1), 1664);
    assert.equal(r.dropped, 5);
  });

  test('undefined or empty channels are stored as zeros; long blocks are split', () => {
    const ring = createSlotRing({ nSlots: 16, maxQuantum: 128, nCh: 2 });
    const w = new SlotRingWriter(ring);
    const r = new SlotRingReader(ring);
    // dirty the slot memory first
    new Float32Array(ring.data).fill(7);
    w.write(0, [block(0, 128, 0), undefined], 128);
    w.write(128, [new Float32Array(0), block(128, 64, 1)], 64);
    w.write(192, [block(192, 300, 0), block(192, 300, 1)], 300);
    const got = [];
    r.drain((f0, x, n) => got.push({ f0, n, x: Float32Array.from(x) }));
    assert.deepEqual(got.map((s) => [s.f0, s.n]), [[0, 128], [128, 64], [192, 128], [320, 128], [448, 44]]);
    assert.ok(got[0].x.filter((_, i) => i % 2 === 1).every((v) => v === 0), 'undefined channel → zeros');
    assert.ok(got[0].x.filter((_, i) => i % 2 === 0).every((v, k) => v === Math.fround(sampleOf(k, 0))));
    assert.ok(got[1].x.filter((_, i) => i % 2 === 0).every((v) => v === 0), 'empty channel → zeros');
    assert.equal(got[4].x[2 * 43 + 1], Math.fround(sampleOf(491, 1)));
  });

  test('sequence numbers survive Int32 wrap-around', () => {
    const ring = createSlotRing({ nSlots: 16, maxQuantum: 64, nCh: 1 });
    const ctrl = new Int32Array(ring.ctrl);
    ctrl[RING.WRITE_SEQ] = 0x7ffffff0;
    ctrl[RING.READ_SEQ] = 0x7ffffff0;
    const w = new SlotRingWriter(ring);
    const r = new SlotRingReader(ring);
    let expected = 0;
    for (let i = 0; i < 100; i++) {
      w.write(i * 64, [block(i * 64, 64, 0)], 64);
      if (i % 3 === 2) r.drain((f0) => { assert.equal(f0, expected); expected += 64; });
    }
    r.drain((f0) => { assert.equal(f0, expected); expected += 64; });
    assert.equal(expected, 6400);
    assert.ok(ctrl[RING.WRITE_SEQ] < 0, 'WRITE_SEQ wrapped');
    assert.equal(r.dropped, 0);
  });

  test('geometry validation and RUNNING flag', () => {
    assert.throws(() => createSlotRing({ nSlots: 100 }), RangeError);
    const ring = createSlotRing();
    assert.equal(ring.nSlots, 2048);
    assert.equal(ring.data.byteLength, 2048 * 128 * 2 * 4);
    const w = new SlotRingWriter(ring);
    const r = new SlotRingReader(ring);
    assert.equal(r.running, false);
    w.setRunning(true);
    assert.equal(r.running, true);
  });
});

// =============================================================================================
describe('rpc over a MessageChannel', () => {
  function pair(handlers) {
    const { port1, port2 } = new MessageChannel();
    const server = serveRpc(port2, handlers);
    const client = createRpcClient(port1);
    return { client, server, close: () => { client.terminate(); port2.close(); } };
  }

  // Each test has a timeout and closes its ports in an after hook, so a cancel regression fails the
  // suite instead of hanging it (open MessagePorts keep Node's event loop alive).
  test('result, thrown error, progress events with reqId, cancel', { timeout: 10_000 }, async (t) => {
    let sawAborted = null;
    const { client, server, close } = pair({
      'sep/init': async (args) => ({ echo: args.x * 2 }),
      'sep/benchmark': async () => {
        const err = new Error('the file hash does not match');
        err.name = 'ModelIntegrityError';
        err.reason = 'sha256';
        throw err;
      },
      'sep/separate': async (args, { emit }) => {
        for (let i = 1; i <= 3; i++) emit('sep/progress', { phase: 'separate', segment: i, segments: 3 });
        return { segments: 3 };
      },
      'sep/selftest': (args, { signal }) => new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => { sawAborted = signal.aborted; reject(signal.reason); });
      }),
    });
    t.after(close);
    try {
      assert.deepEqual(await client.call('sep/init', { x: 21 }), { echo: 42 });

      await assert.rejects(client.call('sep/benchmark', {}), (err) => {
        assert.ok(err instanceof Error);
        assert.equal(err.name, 'ModelIntegrityError');
        assert.equal(err.message, 'the file hash does not match');
        assert.match(err.stack, /ModelIntegrityError|the file hash/);
        assert.equal(err.reason, 'sha256');
        return true;
      });

      const own = [];
      const global = [];
      const off = client.on('sep/progress', (data, evt) => global.push([data.segment, evt.reqId]));
      const p1 = client.call('sep/separate', {}, { onEvent: (data, evt) => own.push([data.segment, evt.reqId, evt.op]) });
      const p2 = client.call('sep/separate', {});
      assert.deepEqual(await p1, { segments: 3 });
      await p2;
      off();
      assert.equal(own.length, 3);
      const reqId = own[0][1];
      assert.ok(Number.isInteger(reqId));
      assert.deepEqual(own, [[1, reqId, 'sep/progress'], [2, reqId, 'sep/progress'], [3, reqId, 'sep/progress']]);
      assert.equal(global.length, 6);
      assert.equal(global.filter(([, id]) => id === reqId).length, 3);
      assert.equal(new Set(global.map(([, id]) => id)).size, 2, 'the two calls have distinct reqIds');

      const unsolicited = new Promise((resolve) => { const off2 = client.on('fol/update', (d, evt) => { off2(); resolve([d, evt.reqId]); }); });
      server.emit('fol/update', { frame: 1 });
      assert.deepEqual(await unsolicited, [{ frame: 1 }, null]);

      const ac = new AbortController();
      const pending = client.call('sep/selftest', {}, { signal: ac.signal });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(server.running, 1);
      ac.abort();
      await assert.rejects(pending, (err) => err.name === 'AbortError');
      assert.equal(sawAborted, true, 'the handler saw signal.aborted');
      assert.equal(server.running, 0);

      const pre = new AbortController();
      pre.abort();
      await assert.rejects(client.call('sep/init', { x: 1 }, { signal: pre.signal }), (err) => err.name === 'AbortError');

      await assert.rejects(client.call('nope/op', {}), (err) => err.name === 'RpcError' && /unknown op/.test(err.message));
      assert.equal(client.pending, 0);
    } finally {
      close();
    }
  });

  test('transfer lists, withTransfer results, shared buffers, serialized handlers, terminate', { timeout: 10_000 }, async (t) => {
    const order = [];
    const { client, close } = pair({
      'io/load-stems': async ({ buf, sab }) => {
        new Float32Array(sab)[0] = 0.25; // shared, not copied
        const out = new Float32Array(4).fill(buf.byteLength);
        return withTransfer({ out }, [out.buffer]);
      },
      'fol/replay': serialized(async ({ i, ms }) => {
        order.push(`start ${i}`);
        await new Promise((r) => setTimeout(r, ms));
        order.push(`end ${i}`);
        return i;
      }),
      'fol/stop': () => new Promise(() => {}),
    });
    t.after(close);
    try {
      const buf = new ArrayBuffer(16);
      const sab = new SharedArrayBuffer(8);
      const res = await client.call('io/load-stems', { buf, sab }, { transfer: [buf, sab] }); // a SAB in the list is ignored
      assert.equal(buf.byteLength, 0, 'transferred buffer is detached');
      assert.deepEqual([...res.out], [16, 16, 16, 16]);
      assert.equal(new Float32Array(sab)[0], 0.25);
      const results = await Promise.all([client.call('fol/replay', { i: 1, ms: 30 }), client.call('fol/replay', { i: 2, ms: 1 })]);
      assert.deepEqual(results, [1, 2]);
      assert.deepEqual(order, ['start 1', 'end 1', 'start 2', 'end 2']);
      const hanging = client.call('fol/stop', {});
      client.terminate();
      await assert.rejects(hanging, (err) => err.name === 'AbortError');
      assert.equal(client.closed, true);
      await assert.rejects(client.call('fol/stop', {}), (err) => err.name === 'AbortError');
    } finally {
      close();
    }
  });
});

// =============================================================================================
describe('worker-pool', () => {
  class FakeWorker extends EventTarget {
    static created = [];
    constructor(name, url) {
      super();
      this.name = name;
      this.url = url;
      this.terminated = false;
      const { port1, port2 } = new MessageChannel();
      this.port = port1;
      port1.addEventListener('message', (e) => this.dispatchEvent(new MessageEvent('message', { data: e.data })));
      port1.start();
      serveRpc(port2, { 'an/init': async () => ({ name }) });
      this.port2 = port2;
      FakeWorker.created.push(this);
    }
    postMessage(msg, transfer) { this.port.postMessage(msg, transfer); }
    terminate() { this.terminated = true; this.port.close(); this.port2.close(); }
  }

  test('lazy creation, one instance per name, per-job termination', { timeout: 10_000 }, async (t) => {
    t.after(() => { for (const w of FakeWorker.created) if (!w.terminated) w.terminate(); });
    setWorkerFactory((name, url) => new FakeWorker(name, url));
    try {
      assert.equal(isAlive('analysis'), false);
      const a = getWorker('analysis');
      assert.equal(getWorker('analysis'), a, 'same client while alive');
      assert.equal(isAlive('analysis'), true);
      assert.deepEqual(await a.call('an/init', { numThreads: 4 }), { name: 'analysis' });
      assert.match(FakeWorker.created[0].url.href, /\/workers\/analysis-worker\.js$/);
      assert.equal(workerUrl('io').href, new URL(`file://${ROOT}/workers/io-worker.js`).href);
      const b = freshWorker('analysis');
      assert.notEqual(b, a);
      assert.equal(FakeWorker.created[0].terminated, true, 'the old instance was terminated');
      assert.equal(a.closed, true);
      terminateWorker('analysis');
      assert.equal(isAlive('analysis'), false);
      assert.equal(FakeWorker.created[1].terminated, true);
      terminateWorker('analysis'); // no-op
      assert.throws(() => getWorker('render'), TypeError);
      for (const w of FakeWorker.created) if (!w.terminated) w.terminate();
    } finally {
      setWorkerFactory(null);
    }
  });
});

// =============================================================================================
describe('tools/validate-json.mjs', () => {
  const cli = path.join(ROOT, 'tools/validate-json.mjs');
  test('exits 0 on the fixture', () => {
    const r = spawnSync(process.execPath, [cli, 'analysis', 'test/fixtures/analysis-basic.json'], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /valid analysis/);
  });
  test('exits 1 with problems for an invalid file, 2 for bad usage', () => {
    const bad = loadFixture();
    bad.meter = 7;
    const r = spawnSync(process.execPath, [cli, 'analysis', '-'], { cwd: ROOT, encoding: 'utf8', input: JSON.stringify(bad) });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /meter/);
    const m = spawnSync(process.execPath, [cli, 'manifest', '-'], { cwd: ROOT, encoding: 'utf8', input: JSON.stringify(exampleManifest()) });
    assert.equal(m.status, 0, m.stderr);
    const j = spawnSync(process.execPath, [cli, 'analysis', '-'], { cwd: ROOT, encoding: 'utf8', input: '{oops' });
    assert.equal(j.status, 1);
    const u = spawnSync(process.execPath, [cli, 'song', 'x.json'], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(u.status, 2);
  });
});

// =============================================================================================
describe('ORT binary (js/util/ort.js)', () => {
  const HEX = 'ca319e9539cd0f1e291cf56074760121eaf39650f5dbf84b6e52c07f4b2944ec';

  /** Replace globalThis.fetch for one test; `answer(url, init)` returns a Response or throws. */
  async function withFetch(answer, fn) {
    const saved = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), init });
      return answer(String(url), init);
    };
    try {
      return await fn(calls);
    } finally {
      globalThis.fetch = saved;
    }
  }

  test('the pin matches the vendored ORT, and the integrity is its SHA-256 in base64', () => {
    assert.equal(ORT_WASM.package, 'onnxruntime-web');
    assert.equal(C.ORT_DIR, `vendor/${ORT_WASM.package}/${ORT_WASM.version}/`);
    assert.equal(ORT_WASM.file, 'ort-wasm-simd-threaded.asyncify.wasm');
    assert.equal(ORT_WASM.sha256, HEX);
    assert.equal(ORT_WASM.bytes, 28747738);
    assert.equal(ORT_WASM_INTEGRITY, `sha256-${Buffer.from(HEX, 'hex').toString('base64')}`);
    assert.equal(ORT_WASM_INTEGRITY, 'sha256-yjGelTnNDx4pHPVgdHYBIerzllD12/hLblLAf0spROw=');
    assert.ok(ORT_WASM.bytes > 25 * 2 ** 20, 'over the 25 MiB static-asset limit, hence fetched at run time');
  });

  test('ortWasmUrls: the CDNs for hf, the /_models mirror for local', () => {
    assert.deepEqual(ortWasmUrls('hf'), [
      'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort-wasm-simd-threaded.asyncify.wasm',
      'https://unpkg.com/onnxruntime-web@1.31.1/dist/ort-wasm-simd-threaded.asyncify.wasm',
    ]);
    assert.equal(ORT_WASM_LOCAL_PATH, 'onnxruntime-web@1.31.1/ort-wasm-simd-threaded.asyncify.wasm');
    assert.deepEqual(ortWasmUrls('local', 'http://localhost:8642'),
      ['http://localhost:8642/_models/onnxruntime-web@1.31.1/ort-wasm-simd-threaded.asyncify.wasm']);
    assert.throws(() => ortWasmUrls('local', 'null'), /no origin/);
    assert.throws(() => ortWasmUrls('cdn'), TypeError);
    const urls = ortWasmUrls('hf');
    urls.pop();
    assert.equal(ortWasmUrls('hf').length, 2, 'callers get a copy');
  });

  test('fetchOrtWasm asks with integrity, no credentials and no referrer, and falls back to the next URL', async () => {
    const bytes = new Uint8Array([0x00, 0x61, 0x73, 0x6d]);
    await withFetch((url) => (url.includes('jsdelivr') ? new Response(null, { status: 503 }) : new Response(bytes)), async (calls) => {
      const buf = await fetchOrtWasm({ source: 'hf' });
      assert.deepEqual([...new Uint8Array(buf)], [...bytes]);
      assert.deepEqual(calls.map((c) => new URL(c.url).hostname), ['cdn.jsdelivr.net', 'unpkg.com']);
      for (const { init } of calls) {
        assert.deepEqual(init, { mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer', integrity: ORT_WASM_INTEGRITY });
      }
    });
  });

  test('fetchOrtWasm names every URL that failed, and points a missing mirror at fetch-models.py', async () => {
    await withFetch(() => { throw new TypeError('Failed to fetch'); }, async () => {
      await assert.rejects(fetchOrtWasm({ source: 'hf' }), (e) => {
        assert.match(e.message, /cdn\.jsdelivr\.net.*Failed to fetch.*unpkg\.com.*Failed to fetch/);
        assert.doesNotMatch(e.message, /fetch-models/);
        return true;
      });
    });
    await withFetch(() => new Response(null, { status: 404 }), async (calls) => {
      await assert.rejects(fetchOrtWasm({ source: 'local', origin: 'http://localhost:8642' }), /fetch-models\.py.*HTTP 404/);
      assert.equal(calls.length, 1, 'the mirror has no CDN fallback');
    });
  });
});
