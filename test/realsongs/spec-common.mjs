// Real-song suite (fix round 4, T5): the body shared by the runner specs of the opt-in `realsong` group.
import { formatReport, runTier } from './suite.mjs';

/**
 * A run-browser-tests spec for one tier. Uses the runner's `launch` (an extra context whose console the
 * runner checks; its profile lives in the real-song work directory) and `startServer` (the run's mounts).
 * @param {'excerpt'|'full'} tier
 */
export function realsongSpec(tier) {
  /** @param {{ launch: any, startServer: any, log: (...a: any[]) => void, repoRoot: string }} ctx */
  return async ({ launch, startServer, log, repoRoot }) => {
    const r = await runTier({ tier, launch, startServer, root: repoRoot, log });
    if (r.skipped) {
      log(`real-song suite (${tier}) skipped: ${r.skipped}`);
      return { ok: true, metrics: { skipped: r.skipped } };
    }
    for (const line of formatReport(r).split('\n')) log(line);
    /** @type {Record<string, string>} */
    const metrics = {};
    for (const s of r.songs) {
      for (const c of s.checks) metrics[`${s.song}.${c.id}`] = `${c.ok === null ? 'INFO' : c.ok ? 'PASS' : 'FAIL'} ${c.measured} [${c.threshold}]`;
    }
    return { ok: r.ok, failures: r.failures, metrics };
  };
}
