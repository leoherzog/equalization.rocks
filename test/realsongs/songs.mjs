// Real-song suite (fix round 4, T5): where the songs and the scratch output live.
//
// Licensed real-song material is never copied into the repository. The suite reads it from the directory
// named by SESSION_REALSONGS: one sub-directory per song, laid out like tools/make-test-song.py output
// (mix.wav, stems/*.wav, truth.json and, for the follower, live-guitar-{orig,drift,part-orig,part-drift}.wav
// with live-truth-*.json). A song whose truth.json has an `excerpt` object belongs to the `excerpt` tier,
// every other song to the `full` tier. Song names, paths and timings are never written into the repository;
// they are only read at run time.
//
// Instruments round: the other instruments' takes sit next to the guitar's, as live-<instrument>-<take>.wav
// with live-truth-<instrument>-<take>.json (bass, keys, vocals, drums). The guitar keeps its round-4 names
// (live-truth-<take>.json without the instrument), so every prepared song stays valid.
//
// Scratch output (copies of what the app wrote to OPFS, results, browser profiles) goes to
// SESSION_REALSONGS_WORK, default `<parent of SESSION_REALSONGS>/work/realsong-tests`. It must be outside the
// repository: it holds material derived from the licensed audio.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INSTRUMENTS } from '../../js/contracts/instruments.js';

export { INSTRUMENTS };

/** Repository root (two levels above this file). */
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** The two tiers: `excerpt` (routine, about a minute) and `full` (a whole song, several minutes). */
export const TIERS = Object.freeze(['excerpt', 'full']);

/** Files a song directory must hold for the suite to use it. */
export const SONG_FILES = Object.freeze(['mix.wav', 'truth.json']);

/** The four live takes the follower is scored on (ARCHITECTURE.md §13.3 naming). */
export const LIVE_TAKES = Object.freeze(['drift', 'part-drift', 'orig', 'part-orig']);

/**
 * File names of one live take of an instrument, in the song directory. The guitar keeps its round-4 names;
 * the other instruments' are the names the instruments harness writes (`live-<instrument>-<take>.wav`,
 * `live-truth-<instrument>-<take>.json`).
 * @param {import('../../js/contracts/types.js').Instrument} instrument
 * @param {string} take one of LIVE_TAKES
 * @returns {{ wav: string, truth: string }}
 */
export function liveTakeFiles(instrument, take) {
  if (!INSTRUMENTS.includes(instrument)) throw new RangeError(`not an instrument: ${String(instrument)}`);
  if (instrument === 'guitar') return { wav: `live-guitar-${take}.wav`, truth: `live-truth-${take}.json` };
  return { wav: `live-${instrument}-${take}.wav`, truth: `live-truth-${instrument}-${take}.json` };
}

/** @param {string} p */
export function isInsideRepo(p) {
  const rel = path.relative(REPO_ROOT, path.resolve(p));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * The real-song directory, or why the suite skips.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ dir: string|null, skip: string|null }}
 */
export function realsongsDir(env = process.env) {
  const v = env.SESSION_REALSONGS;
  if (!v) return { dir: null, skip: 'SESSION_REALSONGS is not set' };
  const dir = path.resolve(v);
  if (isInsideRepo(dir)) throw new Error(`SESSION_REALSONGS must be outside the repository: ${dir}`);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`SESSION_REALSONGS is not a directory: ${dir}`);
  return { dir, skip: null };
}

/**
 * @typedef {{ name: string, dir: string, truth: any, tier: 'excerpt'|'full', takes: string[],
 *   instrumentTakes: Record<'bass'|'keys'|'vocals'|'drums', string[]> }} RealSong
 *   `takes` are the guitar's; `instrumentTakes` the other instruments' (LIVE_TAKES order, both files present)
 */

/**
 * Every prepared song under `dir`, sorted by name.
 * @param {string} dir
 * @returns {RealSong[]}
 */
export function discoverSongs(dir) {
  /** @type {RealSong[]} */
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const songDir = path.join(dir, e.name);
    if (!SONG_FILES.every((f) => fs.existsSync(path.join(songDir, f)))) continue;
    const truth = JSON.parse(fs.readFileSync(path.join(songDir, 'truth.json'), 'utf8'));
    if (!Array.isArray(truth.beats) || truth.beats.length < 8) continue;
    const takesOf = (/** @type {import('../../js/contracts/types.js').Instrument} */ inst) => LIVE_TAKES.filter((t) => {
      const f = liveTakeFiles(inst, t);
      return fs.existsSync(path.join(songDir, f.wav)) && fs.existsSync(path.join(songDir, f.truth));
    });
    const instrumentTakes = /** @type {RealSong['instrumentTakes']} */ (Object.fromEntries(INSTRUMENTS.filter((i) => i !== 'guitar').map((i) => [i, takesOf(i)])));
    out.push({ name: e.name, dir: songDir, truth, tier: truth.excerpt ? 'excerpt' : 'full', takes: takesOf('guitar'), instrumentTakes });
  }
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * Scratch directory for the suite's output.
 * @param {string} songsDir SESSION_REALSONGS
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string|null} [override] `--work DIR`
 */
export function workDir(songsDir, env = process.env, override = null) {
  const dir = path.resolve(override ?? env.SESSION_REALSONGS_WORK ?? path.join(path.dirname(songsDir), 'work', 'realsong-tests'));
  if (isInsideRepo(dir)) throw new Error(`the real-song work directory must be outside the repository: ${dir}`);
  return dir;
}

/** Click period of the truth (s): `tempoCurve.clickPeriodS`, else the median inter-click interval. @param {any} truth */
export function truthBeatPeriod(truth) {
  const p = Number(truth?.tempoCurve?.clickPeriodS);
  if (p > 0) return p;
  const b = truth.beats;
  const d = b.slice(1).map((/** @type {number} */ t, /** @type {number} */ i) => t - b[i]).sort((x, y) => x - y);
  return d[d.length >> 1];
}

/** Truth tempo in BPM (the click). @param {any} truth */
export function truthBpm(truth) {
  return 60 / truthBeatPeriod(truth);
}

/** Optional structure reference next to the truth (`structure-reference.json`), or null. @param {RealSong} song */
export function structureReference(song) {
  const f = path.join(song.dir, 'structure-reference.json');
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null;
}

/** A run id: local date and time plus the tier, e.g. `20261206-183700-excerpt`. @param {string} tier */
export function runId(tier, now = new Date()) {
  const p = (/** @type {number} */ n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}-${tier}`;
}

/**
 * Imports of prepared songs for the gated unit tests (integration round 4), so that no test names a song, a
 * time or a scratch path. An explicit `SESSION_REALSONGS_IMPORT` (import directories separated by the path
 * delimiter, each one import: the app's
 * `analysis.json`, `manifest.json`, `stems/`, … as `tools/run-realsong-tests.mjs` copies them out of OPFS)
 * comes first; otherwise the imports the real-song suite wrote under its work directory (`workDir`,
 * `<run>/<song>/import`), newest run first. Each import is matched to its song by the truth's `songId`.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ song: RealSong, dir: string }[]} empty when SESSION_REALSONGS is unset or nothing matches
 */
export function songImports(env = process.env) {
  const v = env.SESSION_REALSONGS;
  if (!v || !fs.existsSync(v)) return [];
  const songs = discoverSongs(path.resolve(v));
  const byId = new Map(songs.map((s) => [s.truth.songId, s]));
  /** @type {string[]} */
  const dirs = [];
  if (env.SESSION_REALSONGS_IMPORT) dirs.push(...env.SESSION_REALSONGS_IMPORT.split(path.delimiter).filter(Boolean).map((d) => path.resolve(d)));
  else {
    const base = workDir(path.resolve(v), env);
    if (fs.existsSync(base)) {
      const runs = fs.readdirSync(base, { withFileTypes: true }).filter((e) => e.isDirectory() && /^\d{8}-\d{6}-/.test(e.name)).map((e) => e.name).sort().reverse();
      for (const run of runs) for (const s of songs) dirs.push(path.join(base, run, s.name, 'import'));
    }
  }
  /** @type {{ song: RealSong, dir: string }[]} */
  const out = [];
  for (const dir of dirs) {
    const f = path.join(dir, 'analysis.json');
    if (!fs.existsSync(f)) continue;
    const song = byId.get(JSON.parse(fs.readFileSync(f, 'utf8')).songId);
    if (song) out.push({ song, dir });
  }
  return out;
}

/**
 * The first (newest) import of a song of `tier` that holds every file in `need` (paths relative to the import).
 * @param {'excerpt'|'full'} tier
 * @param {string[]} need
 * @param {NodeJS.ProcessEnv} [env]
 */
export function songImport(tier, need, env = process.env) {
  return songImports(env).find((x) => x.song.tier === tier && need.every((f) => fs.existsSync(path.join(x.dir, f)))) ?? null;
}

/** Why a gated test that needs an import of a `tier` song skips. @param {'excerpt'|'full'} tier @param {string[]} need @param {NodeJS.ProcessEnv} [env] */
export function importSkipReason(tier, need, env = process.env) {
  if (!env.SESSION_REALSONGS) return 'SESSION_REALSONGS is not set';
  const where = env.SESSION_REALSONGS_IMPORT ? `SESSION_REALSONGS_IMPORT (${env.SESSION_REALSONGS_IMPORT})` : `the real-song suite's work directory (${workDir(path.resolve(env.SESSION_REALSONGS), env)}; run tools/run-realsong-tests.mjs --tier ${tier}, or set SESSION_REALSONGS_IMPORT)`;
  return `no import of a ${tier}-tier song with ${need.join(', ')} in ${where}`;
}
