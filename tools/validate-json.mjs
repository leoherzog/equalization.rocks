#!/usr/bin/env node
// Validate a JSON file against the contracts in js/contracts/schema.js.
//
//   node tools/validate-json.mjs <manifest|analysis|calibration> <file>
//
// `<file>` may be `-` to read standard input. Extra kinds: follower-update, jump-edge.
// Exit status: 0 valid, 1 invalid or unreadable (problems on stderr), 2 usage error.

import { readFileSync } from 'node:fs';
import { VALIDATORS } from '../js/contracts/schema.js';

const USAGE = `usage: node tools/validate-json.mjs <${Object.keys(VALIDATORS).join('|')}> <file|->\n`;

function main(argv) {
  const [kind, file] = argv;
  if (!kind || !file || argv.length > 2 || !Object.hasOwn(VALIDATORS, kind)) {
    process.stderr.write(USAGE);
    return 2;
  }
  let text;
  try {
    text = readFileSync(file === '-' ? 0 : file, 'utf8');
  } catch (err) {
    process.stderr.write(`${file}: cannot read: ${err.message}\n`);
    return 1;
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    process.stderr.write(`${file}: invalid JSON: ${err.message}\n`);
    return 1;
  }
  const problems = VALIDATORS[kind](data);
  if (problems.length) {
    process.stderr.write(`${file}: ${problems.length} problem(s) as ${kind}\n`);
    for (const p of problems) process.stderr.write(`  ${p}\n`);
    return 1;
  }
  process.stdout.write(`${file}: valid ${kind}\n`);
  return 0;
}

process.exitCode = main(process.argv.slice(2));
