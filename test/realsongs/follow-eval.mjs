// Real-song suite (fix round 4, T5): the follower, offline, on the prepared live takes.
//
// A Node port of the round-3 real-song follower script (`follow-run.mjs`) with fix round 4's metrics (T3):
// the follower core (js/follow/follower.js of the tree under test) is driven with 128-sample chunks, as the
// headphone configuration (no bleed term), from x0 = 0, with the reference file the import wrote and the
// import's analysis as its grid. Scores against the take's live truth (live time → song position, 100 Hz):
// - error statistics over the gate-open frames from the part's entry to 4 s before the end;
// - the longest stretch in which the follower reports TRACK or SETTLE while more than one click off (an
//   episode still open at the end of the take counts too).
//
// Instruments round: the reference of the player's stem (instrumentReference). The legacy stem's is the one
// the import wrote; any other stem's is computed here with the tree's own stage B (runFollowerRef with the
// stem, as `an/follower-ref` does in the app) from the import's separated stems, so a tree whose stage B
// ignores the stem (the round-start code) is judged on what it would really build.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { decodeWav } from '../../js/dsp/wav.js';
import { monoMean } from '../../js/dsp/resample.js';
import { legacyRefStem as contractLegacyRefStem } from '../../js/contracts/instruments.js';
import { openS16 } from './audio-io.mjs';

/** Frames excluded at the end of a take (s), as GF §10.1. */
export const TAIL_EXCLUDED_S = 4;

/**
 * The manifest's follower reference of the legacy stem, the one the import wrote for the guitar: among the
 * 44.1 kHz `followerRefs` entries of `modelId` whose stem (`entry.stem ?? legacyStem(entry.modelId)`) is
 * `legacyStem(modelId)`, the one of the highest featureVersion (the last of them in manifest order on a
 * tie); null when there is none. The one rule for both the suite (instrumentReference) and the UI import's
 * copy out of OPFS (ui-import.mjs).
 * @param {any} manifest
 * @param {string|null|undefined} modelId
 * @param {(modelId: string) => string} [legacyStem] the legacy stem of a model: by default this repository's
 *   contract; the suite passes the tree under test's (loadFollower)
 * @returns {any|null} the entry
 */
export function legacyRefEntry(manifest, modelId, legacyStem = contractLegacyRefStem) {
  const refs = (manifest?.followerRefs ?? []).filter((/** @type {any} */ r) => r?.sr === 44100 && r.modelId === modelId && (r.stem ?? legacyStem(r.modelId)) === legacyStem(/** @type {string} */ (modelId)));
  return refs.sort((/** @type {any} */ a, /** @type {any} */ b) => a.featureVersion - b.featureVersion).at(-1) ?? null;
}

/**
 * The follower modules of a code tree: the Follower and decodeRef, stage B's runFollowerRef, and the tree's
 * legacy reference stem (its js/contracts/instruments.js; a tree without it, such as the round-start one,
 * built every reference from instrumentStem(modelId, 'guitar')).
 * @param {string} root
 * @returns {Promise<{ Follower: any, decodeRef: (b: Uint8Array) => any, runFollowerRef: (env: any) => Promise<any>,
 *   legacyRefStem: (modelId: string) => string }>}
 */
export async function loadFollower(root) {
  const { Follower } = await import(pathToFileURL(path.join(root, 'js', 'follow', 'follower.js')).href);
  const { decodeRef } = await import(pathToFileURL(path.join(root, 'js', 'follow', 'reference.js')).href);
  const { runFollowerRef } = await import(pathToFileURL(path.join(root, 'js', 'analysis', 'stage-b.js')).href);
  const contracts = path.join(root, 'js', 'contracts', 'instruments.js');
  /** @type {(modelId: string) => string} */
  let legacyRefStem;
  if (fs.existsSync(contracts)) ({ legacyRefStem } = await import(pathToFileURL(contracts).href));
  else {
    const { instrumentStem } = await import(pathToFileURL(path.join(root, 'js', 'contracts', 'stems.js')).href);
    legacyRefStem = (modelId) => instrumentStem(modelId, 'guitar');
  }
  return { Follower, decodeRef, runFollowerRef, legacyRefStem };
}

/**
 * The follower reference of one stem of an import, as a file.
 * - The legacy stem: the reference the import wrote, its manifest.json entry chosen by legacyRefEntry with the
 *   tree's legacyRefStem.
 * - Any other stem: computed with the tree's runFollowerRef from the import's separated stems (stems/*.s16)
 *   and written into `outDir` (never into the import).
 * @param {Awaited<ReturnType<typeof loadFollower>>} mod
 * @param {{ importDir: string, analysis: any, manifest: any, stem: string, outDir: string }} p
 * @returns {Promise<string>} the reference file
 */
export async function instrumentReference(mod, { importDir, analysis, manifest, stem, outDir }) {
  const modelId = manifest?.separation?.modelId;
  if (!modelId) throw new Error(`${importDir}: manifest.json names no separation model`);
  if (stem === mod.legacyRefStem(modelId)) {
    const ref = legacyRefEntry(manifest, modelId, mod.legacyRefStem);
    if (!ref) throw new Error(`no follower reference of the ${stem} stem in ${path.join(importDir, 'manifest.json')}`);
    const file = path.join(importDir, path.basename(ref.file));
    if (!fs.existsSync(file)) throw new Error(`no ${path.basename(ref.file)} in ${importDir}`);
    return file;
  }
  const stemsDir = path.join(importDir, 'stems');
  const stemPaths = Object.fromEntries(fs.readdirSync(stemsDir).filter((f) => f.endsWith('.s16')).map((f) => [f.slice(0, -4), path.join(stemsDir, f)]));
  const frames = manifest.frames;
  fs.mkdirSync(outDir, { recursive: true });
  /** @type {string|null} */
  let written = null;
  const res = await mod.runFollowerRef({
    songId: manifest.songId,
    modelId,
    stem,
    stemPaths,
    frames,
    dir: outDir,
    analysisA: analysis,
    readStem: (/** @type {string} */ name) => {
      const s = openS16(/** @type {string} */ (stemPaths[name]));
      try {
        if (s.frames < frames) throw new RangeError(`${stemPaths[name]}: ${s.frames} frames, the manifest says ${frames}`);
        return s.read(0, frames);
      } finally {
        s.close();
      }
    },
    writeFile: (/** @type {string[]|string} */ p, /** @type {ArrayBuffer|ArrayBufferView} */ data) => {
      const file = Array.isArray(p) ? path.join(...p) : p;
      const u8 = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
      fs.writeFileSync(file, u8);
      written = file;
    },
  });
  if (res?.skipped || !written) throw new Error(`the tree's stage B built no follower reference of the ${stem} stem (no js/follow/reference.js?)`);
  return written;
}

/**
 * Song position of the truth at live time t (linear between the 100 Hz samples), NaN outside it.
 * @param {{ t: number[], x: number[], fps: number }} lt
 */
export function truthAt(lt) {
  const T = lt.t;
  const X = lt.x;
  return (/** @type {number} */ t) => {
    if (t < T[0] || t > T[T.length - 1]) return NaN;
    const k = Math.min(T.length - 2, Math.floor(t * lt.fps));
    const u = (t - T[k]) / (T[k + 1] - T[k]);
    return X[k] + u * (X[k + 1] - X[k]);
  };
}

/**
 * Score follower updates against a live truth.
 * @param {{ tCap: number, refSec: number, gateOpen: boolean, state: string }[]} ups
 * @param {any} lt  live truth
 * @param {number} clickS  one click (beat) in seconds
 * @param {number} durS  take length (s)
 */
export function scoreUpdates(ups, lt, clickS, durS) {
  const gt = truthAt(lt);
  /** @type {number[]} */
  const e = [];
  let afterEntry = 0;
  let open = 0;
  /** @type {number|null} */
  let ep = null;
  let last = 0;
  let longest = 0;
  let longestAt = null;
  for (const u of ups) {
    const g = gt(u.tCap);
    if (!Number.isFinite(g) || u.tCap < lt.entry) continue;
    afterEntry++;
    if (u.gateOpen) open++;
    const err = Math.abs(u.refSec - g);
    if (u.gateOpen && u.tCap < durS - TAIL_EXCLUDED_S) e.push(err);
    const bad = (u.state === 'TRACK' || u.state === 'SETTLE') && err > clickS;
    if (bad) ep = ep ?? u.tCap;
    else if (ep !== null) {
      if (u.tCap - ep > longest) {
        longest = u.tCap - ep;
        longestAt = ep;
      }
      ep = null;
    }
    last = u.tCap;
  }
  if (ep !== null && last - ep > longest) {
    longest = last - ep;
    longestAt = ep;
  }
  e.sort((a, b) => a - b);
  const q = (/** @type {number} */ p) => (e.length ? e[Math.min(e.length - 1, Math.floor(p * e.length))] : NaN);
  const share = (/** @type {number} */ lim) => (e.length ? e.filter((v) => v <= lim).length / e.length : 0);
  return {
    frames: e.length,
    gateOpenShare: afterEntry ? open / afterEntry : 0,
    medianMs: 1000 * q(0.5),
    p95Ms: 1000 * q(0.95),
    within100ms: share(0.1),
    withinClick: share(clickS),
    within500ms: share(0.5),
    longestOffClickS: longest,
    longestOffClickAtS: longestAt,
  };
}

/**
 * Run the follower on one live take.
 * @param {{ Follower: any, decodeRef: (b: Uint8Array) => any }} mod  from `loadFollower`
 * @param {{ refFile: string, analysis: any, liveFile: string, truthFile: string, clickS: number, sr?: number }} p
 */
export function followTake(mod, { refFile, analysis, liveFile, truthFile, clickS, sr = 44100 }) {
  const ref = mod.decodeRef(fs.readFileSync(refFile));
  const lt = JSON.parse(fs.readFileSync(truthFile, 'utf8'));
  const w = decodeWav(fs.readFileSync(liveFile));
  if (w.sampleRate !== sr) throw new Error(`${liveFile}: ${w.sampleRate} Hz, need ${sr}`);
  const live = monoMean(w.channels);
  const f = new mod.Follower({ ref, grid: analysis, sr });
  f.configure({ rtFrames: 0, bleedG: null, noiseFloorDb: null, coarse: 'lost-only', tempoAdapt: false, adaptBleed: false });
  f.start({ runId: 1, x0: 0, a0: 0, tStart: 0 });
  const back = new Float32Array(128);
  const ups = [];
  const t0 = performance.now();
  for (let at = 0; at < live.length; at += 128) {
    const n = Math.min(128, live.length - at);
    for (const u of f.push(at, live.subarray(at, at + n), back.subarray(0, n))) ups.push(u);
  }
  const ms = performance.now() - t0;
  const lost = [];
  /** @type {any} */
  let cur = null;
  for (const u of ups) {
    if (u.state === 'LOST') {
      if (!cur) cur = { t0: u.tCap, t1: u.tCap };
      cur.t1 = u.tCap;
    } else if (cur) {
      lost.push(cur);
      cur = null;
    }
  }
  if (cur) lost.push(cur);
  return {
    ...scoreUpdates(ups, lt, clickS, live.length / sr),
    relocations: f.relocations ?? null,
    lostEpisodes: lost.length,
    msPerUpdate: ms / Math.max(1, ups.length),
    updates: ups.length,
    part: lt.part ?? null,
    curve: lt.curve ?? null,
  };
}
