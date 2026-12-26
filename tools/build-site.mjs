#!/usr/bin/env node
// Assemble the published site for Cloudflare Pages (AGENTS.md "Publishing", ARCHITECTURE.md §1 Deployment).
//
//   node tools/build-site.mjs [--out DIR]          default: dist/ in the repository
//
// Pages runs this as its build command and serves the output folder. The folder holds only what the page
// loads (SITE) and the Pages config it reads (PAGES_CONFIG: _headers). Nothing is transformed: every file is
// a byte copy, so the site runs exactly the code that tools/serve.py serves in development. The docs, tests,
// tools, READMEs and package files stay off the site (NOT_SITE), and so does assets/generate.py, the
// script that renders the icons. The build fails on a file over Cloudflare's 25 MiB limit per static
// asset, the limit that keeps ORT's WebAssembly binary out of vendor/ (js/util/ort.js).
//
// Safe to rerun: it replaces only the entries it writes, and refuses an output folder that holds anything
// else (so a mistyped --out never deletes unrelated files). Runs on Node 22, the Pages build image's default.

import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { basename, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url))); // resolve() drops the trailing '/'

/** Top-level files and folders the site serves: the host page and its tabs, Session Musician's tree, the modules of all tools (shared/), vendor/. */
export const SITE = Object.freeze([
  'index.html', '404.html', 'styles.css', 'app.js', 'tabs.js', 'signalchain.js', 'mixer.js', 'effects.js',
  'mixer-worker.js', 'mixer-worklet.js', 'separation-model.js',
  'separation-runtime.js', 'separation-worker.js',
  'js', 'shared', 'workers', 'worklets', 'vendor', 'assets', 'robots.txt', 'sitemap.xml',
]);
/** Files Pages reads from the output folder and does not serve. */
export const PAGES_CONFIG = Object.freeze(['_headers']);
/** Root entries that are deliberately not published. Every root entry must be in SITE, PAGES_CONFIG or here. */
export const NOT_SITE = Object.freeze([
  'README.md', 'AGENTS.md', 'package.json', 'package-lock.json', 'node_modules', 'test', 'tools', 'docs',
  'dist', '.git', '.gitignore', '.npmrc', '.claude',
]);
/** Cloudflare's limit for one static asset (Pages and Workers). */
export const MAX_FILE_BYTES = 25 * 2 ** 20;
/** Finder metadata that macOS may drop into any folder; never published. */
const SKIP_NAMES = new Set(['.DS_Store']);
/** Repository-relative files inside a SITE folder that stay off the site: the icon renderer is a dev tool. */
const SKIP_PATHS = new Set(['assets/generate.py']);

/** True for a source path that is never published. */
function skipped(src) {
  return SKIP_NAMES.has(basename(src)) || SKIP_PATHS.has(relative(ROOT, src).split(sep).join('/'));
}

/** Every file below `dir`, relative to `base`, '/'-separated. */
function walk(dir, base = dir, out = []) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, ent.name);
    if (ent.isDirectory()) walk(abs, base, out);
    else out.push(relative(base, abs).split(sep).join('/'));
  }
  return out;
}

/**
 * Copy the site into `out`.
 * @param {string} [out] output folder; created if missing
 * @returns {{ out: string, files: string[], bytes: number }} the published files, relative to `out`
 */
export function buildSite(out = join(ROOT, 'dist')) {
  const dest = resolve(out);
  if (dest === ROOT || ROOT.startsWith(dest + sep)) throw new Error(`the output folder must not be the repository or contain it: ${dest}`);
  const entries = [...SITE, ...PAGES_CONFIG];
  for (const name of entries) if (!existsSync(join(ROOT, name))) throw new Error(`missing ${name} in ${ROOT}`);
  if (existsSync(dest)) {
    const foreign = readdirSync(dest).filter((n) => !entries.includes(n) && !SKIP_NAMES.has(n));
    if (foreign.length) throw new Error(`${dest} holds ${foreign.join(', ')}, which a site build never writes; choose an empty folder`);
  }
  mkdirSync(dest, { recursive: true });
  for (const name of entries) {
    rmSync(join(dest, name), { recursive: true, force: true });
    cpSync(join(ROOT, name), join(dest, name), { recursive: true, filter: (src) => !skipped(src) });
  }
  const files = walk(dest).filter((f) => !SKIP_NAMES.has(basename(f))).sort();
  let bytes = 0;
  const big = [];
  for (const f of files) {
    const size = statSync(join(dest, f)).size;
    bytes += size;
    if (size > MAX_FILE_BYTES) big.push(`${f} (${size} bytes)`);
  }
  if (big.length) throw new Error(`over the 25 MiB limit per static asset: ${big.join(', ')}`);
  return { out: dest, files, bytes };
}

function main(args) {
  const i = args.indexOf('--out');
  if (args.some((a) => a !== '--out' && a.startsWith('-')) || (i >= 0 && !args[i + 1])) {
    process.stderr.write('usage: node tools/build-site.mjs [--out DIR]\n');
    return 2;
  }
  try {
    const { out, files, bytes } = buildSite(i >= 0 ? args[i + 1] : undefined);
    process.stdout.write(`build-site: ${files.length} files, ${bytes.toLocaleString('en-US')} bytes -> ${out}\n`);
    return 0;
  } catch (e) {
    process.stderr.write(`build-site: ${/** @type {Error} */ (e).message}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exitCode = main(process.argv.slice(2));
