// T3 (fix round 4) Tier B acceptance spec: runs the report-only page test/browser/follower-tierB.html (ARCHITECTURE.md
// §10.4: `basic`'s truth guitar re-rendered through the patched Signalsmith Stretch in an OfflineAudioContext, drift,
// step and a cued and an uncued jump, corrupted and mixed with speaker bleed) and asserts what fix round 4 promises:
//   - drift, step and the cued jump stay within 10 % (relative) of the integration-round-3 numbers and make no false
//     relocation;
//   - the uncued jump (the player repeats chorus 1 without a pedal) is relocated and recovered within 15 s
//     (round 3: 0 relocations, 45.4 s).
// The step variant's tempo metric is reported, not asserted: κ_meas is confidence-gated and undefined for ≈ 40 s
// after the +15 % step, and B2's metric interpolates across that gap (see the T3 handback, problem 6).
//
//   node tools/run-browser-tests.mjs follower-tierB --profile t3-tierb
//
// (The filter also runs the page itself as its own test; this spec loads it again in its own tab.)

export const timeout = 900;

/**
 * Integration round 3 (INTEGRATION-3.md, the round-3 code measured by T3 on the same renders): equivalence-aware,
 * gate-open frames, the last 4 s excluded. median / p95 in ms, pct in %.
 */
const R3 = {
  drift: { median: 4.1, p95: 42.7, pct100: 99.2, pctBeat: 100 },
  step: { median: 6.9, p95: 50.1, pct100: 99.7, pctBeat: 100 },
  'jump-cued': { median: 6.0, p95: 42.0, pct100: 99.6, pctBeat: 99.9 },
};
const UNCUED_RECOVER_S = 15;
/**
 * Slack (percentage points) on the "% within" checks: the values are rounded to 0.1 and the page's two runs (truth
 * vs separated reference) differ by up to 0.1.
 */
const PCT_SLACK = 0.2;

export default async ({ page, log }) => {
  const failures = [];
  const metrics = {};
  const check = (cond, msg) => {
    if (!cond) failures.push(msg);
    return Boolean(cond);
  };
  await page.goto('/test/browser/follower-tierB.html');
  const t0 = Date.now();
  await page.waitForFunction(() => Boolean(window.__testResult), null, { timeout: 600000, polling: 500 });
  const res = await page.evaluate(() => window.__testResult);
  log(`follower-tierB page: ${Date.now() - t0} ms, ok ${res.ok}`);
  const m = res.metrics;
  const v = (k) => m[k]?.value;
  check(res.ok, `the Tier B page failed: ${JSON.stringify(res.failures)}`);
  for (const [name, base] of Object.entries(R3)) {
    const got = { median: v(`${name}.median`), p95: v(`${name}.p95`), pct100: v(`${name}.pct100`), pctBeat: v(`${name}.pctBeat`), relocations: v(`${name}.relocations`) };
    metrics[name] = got;
    // No worse than round 3 by more than 10 % relative: errors at most 10 % larger (1 ms of slack on the medians,
    // which are a few ms), and for the "% within" shares the share outside at most 10 % larger than round 3's
    // (100 − got ≤ 1.1 · (100 − base) + PCT_SLACK points: drift's ≤ 100 ms passes at 99.0 % and fails at 98.9 %, a
    // ≤ 1 beat of 100 % passes at 99.8 % and fails at 99.7 %).
    const pctOk = (g, b) => 100 - g <= 1.1 * (100 - b) + PCT_SLACK + 1e-9;
    check(got.median <= Math.max(base.median * 1.1, base.median + 1), `${name}: median ${got.median} ms (round 3 ${base.median})`);
    check(got.p95 <= base.p95 * 1.1, `${name}: p95 ${got.p95} ms (round 3 ${base.p95})`);
    check(pctOk(got.pct100, base.pct100), `${name}: ≤ 100 ms ${got.pct100} % (round 3 ${base.pct100})`);
    check(pctOk(got.pctBeat, base.pctBeat), `${name}: ≤ 1 beat ${got.pctBeat} % (round 3 ${base.pctBeat})`);
    check(got.relocations === 0, `${name}: ${got.relocations} false relocations`);
  }
  const unc = {
    relocations: v('jump-uncued.relocations'), recoverS: v('jump-uncued.recoverS'), recover100S: v('jump-uncued.recover100S'),
    firstRelocationAfterJumpS: v('jump-uncued.firstRelocationAfterJumpS'), pctBeat: v('jump-uncued.pctBeat'), pct100: v('jump-uncued.pct100'),
  };
  metrics['jump-uncued'] = unc;
  check(unc.relocations >= 1, `uncued jump: ${unc.relocations} relocations`);
  check(typeof unc.recoverS === 'number' && unc.recoverS <= UNCUED_RECOVER_S, `uncued jump: recovered after ${unc.recoverS} s (target ≤ ${UNCUED_RECOVER_S} s)`);
  metrics.stepTempo = { medianPct: v('step.tempo.medianPct'), settling: v('step.tempo.settling'), note: 'reported only (κ_meas gap after the step, see the T3 handback)' };
  metrics.referenceSource = v('referenceSource');
  return { ok: failures.length === 0, failures, metrics };
};
