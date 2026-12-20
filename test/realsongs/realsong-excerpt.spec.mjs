// Opt-in real-song group of the browser test runner (fix round 4, T5; ARCHITECTURE.md §13.7):
//   node tools/run-browser-tests.mjs realsong-excerpt --realsongs
// Runs the `excerpt` tier of the real-song suite (test/realsongs/suite.mjs) through the runner, so its console
// rules apply to the import as well. Skips, with the reason in its metrics, when SESSION_REALSONGS is unset.
// The same tier from the command line: node tools/run-realsong-tests.mjs --tier excerpt
import { realsongSpec } from './spec-common.mjs';

/** Seconds: an excerpt imports in about half a minute; the limit leaves room for a loaded machine. */
export const timeout = 900;

export default realsongSpec('excerpt');
