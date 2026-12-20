// Opt-in real-song group of the browser test runner (fix round 4, T5; ARCHITECTURE.md §13.7):
//   node tools/run-browser-tests.mjs realsong-full --realsongs
// Runs the `full` tier of the real-song suite (whole songs; a five-minute song takes about a minute and a half
// to import and judge). Skips, with the reason in its metrics, when SESSION_REALSONGS is unset.
// The same tier from the command line: node tools/run-realsong-tests.mjs --tier full
import { realsongSpec } from './spec-common.mjs';

/** Seconds: room for several whole songs on a loaded machine. */
export const timeout = 3600;

export default realsongSpec('full');
