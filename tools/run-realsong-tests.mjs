#!/usr/bin/env node
// Optional real-song test suite (fix round 4, T5; ARCHITECTURE.md §13.7).
//
//   node tools/run-realsong-tests.mjs --tier excerpt|full [--instrument LIST] [--work DIR] [--from DIR]
//        [--root DIR] [--keep-profile] [--json FILE]
//
// Runs only when SESSION_REALSONGS points at a directory of prepared real songs (one sub-directory per song,
// laid out like tools/make-test-song.py output, see test/realsongs/songs.mjs); without it the suite prints
// that it skipped and exits 0. Licensed audio and everything derived from it stay outside the repository:
// copies of what the app stored, results and the browser profiles go to the work directory (--work,
// SESSION_REALSONGS_WORK, default <parent of SESSION_REALSONGS>/work/realsong-tests).
//
// Per song of the tier: import mix.wav through the real UI in a fresh headless Chrome for Testing profile
// (WebGPU separation, models from SESSION_MODELS), read the Play view, copy the stems, analysis and follower
// reference out of OPFS, then judge them in Node against the truth (analysis, sections, separation, the
// follower on the live takes). Prints every measured value next to its threshold (test/realsongs/
// thresholds.mjs) and exits 1 when a check fails.
//
// Instruments round: the separation and follower checks run per instrument. By default for the guitar and
// every instrument the song has live takes for (live-<instrument>-<take>.wav next to the guitar's); the
// reference of any stem but the legacy one is built in Node with the tree's own stage B, so --root judges
// what that tree would build.
//
//   --instrument L  judge these instruments (comma-separated: guitar, bass, keys, vocals, drums)
//   --from DIR   judge a saved import (DIR = a previous run's <song>/import) without a browser; the UI checks
//                are reported as not run
//   --root DIR   serve and follow with the code tree in DIR instead of this repository (to show that the
//                checks fail on older or deliberately broken code)
// env: SESSION_REALSONGS, SESSION_PW (Playwright, §13.2), SESSION_MODELS (default $S/models),
//      SESSION_REALSONGS_WORK, S

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { launch, startServer, REPO_ROOT, isInsideRepo } from './pw.mjs';
import { runTier, formatReport } from '../test/realsongs/suite.mjs';
import { INSTRUMENTS, TIERS } from '../test/realsongs/songs.mjs';

const USAGE = `usage: node tools/run-realsong-tests.mjs --tier excerpt|full [--instrument LIST] [--work DIR] [--from DIR] [--root DIR] [--keep-profile] [--json FILE]
  --tier T        excerpt (routine, about a minute per song) or full (whole songs, several minutes each)
  --instrument L  instruments whose separation and follower checks run, comma-separated (${INSTRUMENTS.join(', ')});
                  default: guitar plus every instrument the song has live takes for
  --work DIR      scratch output (default: SESSION_REALSONGS_WORK, else <parent of SESSION_REALSONGS>/work/realsong-tests)
  --from DIR      judge a saved import directory instead of importing through the UI
  --root DIR      code tree to serve and to run the follower from (default: this repository)
  --keep-profile  keep the browser profile (it holds the separated audio; deleted by default)
  --json FILE     also write the whole result as JSON
env: SESSION_REALSONGS (the prepared songs; unset: skip), SESSION_PW, SESSION_MODELS, SESSION_REALSONGS_WORK, S`;

/**
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  /** @type {{ tier: string|null, work: string|null, from: string|null, root: string|null, keepProfile: boolean, json: string|null, help: boolean, instruments: string[]|null }} */
  const o = { tier: null, work: null, from: null, root: null, keepProfile: false, json: null, help: false, instruments: null };
  const val = (/** @type {number} */ i, /** @type {string} */ name) => {
    const v = argv[i];
    if (!v || v.startsWith('--')) throw new Error(`${name} needs a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') o.help = true;
    else if (a === '--tier') o.tier = val(++i, a);
    else if (a === '--work') o.work = val(++i, a);
    else if (a === '--from') o.from = val(++i, a);
    else if (a === '--root') o.root = val(++i, a);
    else if (a === '--json') o.json = val(++i, a);
    else if (a === '--instrument') {
      const list = val(++i, a).split(',').map((x) => x.trim()).filter(Boolean);
      for (const x of list) if (!INSTRUMENTS.includes(/** @type {any} */ (x))) throw new Error(`--instrument: ${x} is not one of ${INSTRUMENTS.join(', ')}`);
      if (!list.length) throw new Error('--instrument needs at least one instrument');
      o.instruments = [...new Set([...(o.instruments ?? []), ...list])];
    }
    else if (a === '--keep-profile') o.keepProfile = true;
    else throw new Error(`unknown argument ${a}`);
  }
  if (!o.help && !TIERS.includes(/** @type {string} */ (o.tier))) throw new Error(`--tier must be one of ${TIERS.join(', ')}`);
  return o;
}

/** @param {string[]} argv */
export async function main(argv) {
  let o;
  try {
    o = parseArgs(argv);
  } catch (e) {
    process.stderr.write(`${/** @type {Error} */ (e).message}\n${USAGE}\n`);
    return 2;
  }
  if (o.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const tier = /** @type {'excerpt'|'full'} */ (o.tier);
  if (o.json && isInsideRepo(o.json)) {
    process.stderr.write(`error: --json must be outside the repository (results describe licensed material): ${o.json}\n`);
    return 2;
  }
  const t0 = Date.now();
  const log = (/** @type {string} */ s) => process.stderr.write(`[realsong] ${s}\n`);
  if (!process.env.SESSION_REALSONGS) {
    process.stdout.write(`${formatReport({ skipped: 'SESSION_REALSONGS is not set', ok: true, tier, songs: [], failures: [] })}\n`);
    return 0;
  }
  const root = o.root ? path.resolve(o.root) : REPO_ROOT;
  /** @type {any} */
  const serverOptions = {};
  if (!o.from) {
    const scratch = process.env.S || (process.env.SESSION_PW && path.dirname(path.resolve(process.env.SESSION_PW)));
    const models = process.env.SESSION_MODELS || (scratch ? path.join(scratch, 'models') : null);
    if (!models || !fs.existsSync(models)) {
      process.stderr.write(`error: the model mirror is missing (SESSION_MODELS=${models}); see ARCHITECTURE.md §13.2\n`);
      return 2;
    }
    if (isInsideRepo(models)) {
      process.stderr.write(`error: SESSION_MODELS must be outside the repository: ${models}\n`);
      return 2;
    }
    serverOptions.models = path.resolve(models);
    if (root !== REPO_ROOT) serverOptions.root = root;
    log(`code tree ${root}`);
  }
  let r;
  try {
    r = await runTier({ tier, launch, startServer, serverOptions, from: o.from, root, work: o.work, keepProfile: o.keepProfile, log, instruments: o.instruments });
  } catch (e) {
    // configuration problems (no songs for the tier, a bad directory) read best without a stack
    process.stderr.write(`error: ${/** @type {Error} */ (e)?.message ?? e}\n`);
    return 2;
  }
  process.stdout.write(`${formatReport(r)}\n`);
  process.stdout.write(`real-song suite (${tier}): ${r.ok ? 'PASSED' : 'FAILED'} in ${((Date.now() - t0) / 1000).toFixed(0)} s\n`);
  if (o.json) fs.writeFileSync(path.resolve(o.json), `${JSON.stringify(r, null, 1)}\n`);
  return r.ok ? 0 : 1;
}

const isMain = import.meta.main
  ?? (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url);
if (isMain) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
