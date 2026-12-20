// Real-song suite (fix round 4, T5): every threshold of the suite, in one place.
//
// A value is either one number for both tiers or `{ excerpt, full }`; `null` for a tier means the value is
// measured and printed there but not asserted. The comment after each threshold gives the value measured
// with the fix-round-4 code (excerpt / full), and in brackets the round-3 value (the plan's, or measured with
// this suite on the round-3 code or outputs). Measured on 2026-12-06: Chrome for Testing 159 headless, WebGPU
// separation (HTDemucs 6-stem), Apple M2 Pro; the same numbers in every run (the pipeline is deterministic).

export const THRESHOLDS = Object.freeze({
  // ---- import through the UI
  /** Seconds the import may take before "Ready to play". Measured 23.1 / 57.1 s (machine lightly loaded). */
  importTimeoutS: { excerpt: 600, full: 1800 },
  /** The reduced tempo of the tempo-readout check (%). */
  tempoPct: 80,
  /** Console messages of error level during the run (favicon and FEATURES 404s excepted). Measured 0 / 0. */
  consoleErrors: 0,

  // ---- analysis against the click track
  /** Beat F-measure against the click (±70 ms, click span), ≥. Measured 0.9956 / 0.9988 [0.9956 / 0.9988]. */
  beatF: 0.98,
  /** |songBpm − click tempo| in % of the click tempo, ≤. Measured 0.0028 / 0.0015 % [1.96 / 1.96 %]. */
  songBpmErrPct: 0.5,
  /** Share of downbeats on the most common click phase, ≥ (all of them). Measured 1.0 / 1.0 [1.0 / 1.0]. */
  downbeatPhaseShare: 1,

  // ---- sections (T2's acceptance; the first chorus and the arrangement changes need structure-reference.json)
  /** Number of sections, ≤. Measured 4 / 12 [5 / 22]. The excerpt is reported only (T2 set no count for it). */
  maxSections: { excerpt: null, full: 12 },
  /** Neighbours with the same label across a weak boundary (§A3.4 step 3b), ≤. Measured 0 / 0 [1 / 10]. */
  weakSameLabel: 0,
  /**
   * Share of section boundaries within one bar (+ 50 ms) of an arrangement change measured on the multitrack,
   * ≥. Measured 0.667 / 0.818 [0.5 / 0.619]. T2's "keep ≥ 90 % of the good boundaries" cannot hold
   * together with ≤ 12 sections (T2 handback); this is the restated criterion T2 and its verifier proposed.
   * The excerpt is reported only.
   */
  nearChangeShare: { excerpt: null, full: 0.8 },
  /**
   * The second half of the restated T2 criterion (accepted by the architect): the kept boundaries are the
   * label-preserving optimum for the section count. Good boundaries (near an arrangement change) the optimum
   * keeps minus those kept, ≤. Measured – / 0 (9 of 13 kept, the optimum for 12 sections) [round 3: 13 of 13
   * with 22 sections]. Added in integration round 4. The excerpt is reported only.
   */
  optimumShortfall: { excerpt: null, full: 0 },
  /**
   * Distance of the first chorus from the reference, in bars of the grid at the chorus, ≤. Measured 11.09 /
   * 0.007 bars [10.94 / 0.0]. LinkSeg's label head calls the excerpt's second verse "chorus" (T2 handback), so
   * the excerpt is reported only.
   */
  firstChorusBars: { excerpt: null, full: 1 },

  // ---- separation against the truth stems (the player's instrument is the guitar)
  /** SDR of the instrument stem, ≥ dB. Measured 5.54 / 5.05 [5.54 / 5.05]. */
  instrumentSdrDb: 4,
  /** The instrument's truth in the separated `other` stem, ≤ dB re the instrument. Measured −36.88 / −33.11 [−36.88 / −33.11]. */
  instrumentInOtherDb: -25,
  /** The instrument left in the band with "your part" muted, ≤ dB re the instrument. Measured −14.15 / −13.20 [−14.15 / −13.2]. */
  leftoverInstrumentDb: -12,
  /** Sum of the separated stems against the mix (SDR), ≥ dB. Measured 21.40 / 20.83 [21.4 / 20.83]. */
  sumVsMixDb: 18,

  // ---- the follower, offline, on the live takes ("a click" = one beat of the truth's click track)
  /** Whole stem with drift: share of gate-open frames within 100 ms, ≥. Measured 1.000 / 1.000 [1.000 / 1.000]. */
  wholeDriftWithin100ms: 0.99,
  /** Whole stem with drift: median error, ≤ ms. Measured 4.3 / 5.2 ms [4.3 / 5.2 ms]. */
  wholeDriftMedianMs: 8,
  /**
   * One part with drift: share within one click, ≥. T3 achieved 93.3 / 95.6 % and met its ≥ 90 %, so that is
   * the threshold. Measured 93.3 / 95.6 % [83.6 / 69.2 %].
   */
  partDriftWithinClick: 0.9,
  /** One part with drift: longest TRACK stretch more than a click off, ≤ s. Measured 1.68 / 1.18 s [3.52 / 26.5 s]. */
  partDriftLongestOffClickS: 8,
});

/**
 * The other instruments (instruments round, D36; ARCHITECTURE.md §13.7 as built), one block per instrument with
 * the same keys. Measured with the instruments-round code on the round-4 saved imports (HTDemucs 6-stem; the same
 * separated stems as the harness measurements, md5-verified), the separated stem as the follower reference, the
 * instrument's own re-synthesised take with drift; values excerpt / full, the same in every run. In brackets the
 * same take with the default follower profile (FOLLOW_PROFILES emptied): every profile has a follower threshold
 * between the two, so a regression of the profiles fails. The guitar keeps THRESHOLDS: its one-part 90 % bar is
 * about a different take, and its whole-stem 99 % bar would fail parts that meet their own. Takes at the song's
 * own timing (orig) are reported only: a LOST follower reports the expected position, which there is the truth.
 */
export const INSTRUMENT_THRESHOLDS = Object.freeze({
  bass: Object.freeze({
    /** SDR of the bass stem, ≥ dB. Measured 6.57 / 7.29. */
    sdrDb: 5,
    /** Bass left in the band with "your part" muted, ≤ dB re the bass. Measured −11.01 / −12.47. */
    leftoverDb: -9.5,
    /** Bass truth in the separated other stem, ≤ dB. Measured −48.44 / −48.43: ≤ −30, so −25 (the guitar's). */
    inOtherDb: -25,
    /**
     * Gate-open frames within 100 ms, ≥. Measured 95.9 / 91.5 % [78.0 / 35.7 %]. The round-start code, which
     * follows every part against the guitar reference, gives 91.7 / 64.5 %: on the excerpt the bass and the
     * guitar play the same rhythm, so only the full song catches it there.
     */
    driftWithin100ms: 0.88,
    /** Within one click, ≥. Measured 99.97 / 97.6 % [95.4 / 45.3 %]. */
    driftWithinClick: 0.95,
    /** Median error, ≤ ms. Measured 12.9 / 14.2 ms [21.4 / 1650 ms]. */
    driftMedianMs: 20,
    /** Longest TRACK stretch more than a click off, ≤ s. Measured 0.08 / 1.38 s [1.22 / 27.6 s]. */
    driftLongestOffClickS: 4,
  }),
  vocals: Object.freeze({
    /** SDR of the vocals stem, ≥ dB. Measured 8.52 / 10.58. */
    sdrDb: 7,
    /** Vocals left in the band with "your part" muted, ≤ dB re the vocals. Measured −13.07 / −18.51. */
    leftoverDb: -11.5,
    /** Vocals truth in the separated other stem, ≤ dB. Measured −58.53 / −59.06: ≤ −30, so −25. */
    inOtherDb: -25,
    /** Gate-open frames within 100 ms, ≥. Measured 98.6 / 98.9 % [95.7 / 97.0 %]. */
    driftWithin100ms: 0.975,
    /** Within one click, ≥. Measured 99.65 / 99.65 % [99.4 / 99.4 %]. */
    driftWithinClick: 0.99,
    /** Median error, ≤ ms. Measured 5.7 / 6.1 ms [6.9 / 6.6 ms]. */
    driftMedianMs: 8,
    /** Longest TRACK stretch more than a click off, ≤ s. Measured 0.18 / 0.18 s [0.2 / 0.2 s]. */
    driftLongestOffClickS: 1,
  }),
  drums: Object.freeze({
    /** SDR of the drums stem, ≥ dB. Measured 7.48 / 7.18. */
    sdrDb: 6,
    /** Drums left in the band with "your part" muted, ≤ dB re the drums. Measured −12.16 / −12.18. */
    leftoverDb: -10.5,
    /** Drums truth in the separated other stem, ≤ dB. Measured −46.83 / −37.09: ≤ −30, so −25. */
    inOtherDb: -25,
    /** Gate-open frames within 100 ms, ≥. Measured 99.8 / 99.0 % [79.1 / 88.3 %]. */
    driftWithin100ms: 0.97,
    /** Within one click, ≥. Measured 100 / 99.3 % [98.0 / 98.4 %]. */
    driftWithinClick: 0.985,
    /** Median error, ≤ ms. Measured 5.2 / 6.1 ms [21.2 / 8.6 ms]. */
    driftMedianMs: 8,
    /** Longest TRACK stretch more than a click off, ≤ s. Measured 0 / 1.3 s [0.24 / 1.14 s]. */
    driftLongestOffClickS: 2,
  }),
  /**
   * Keys (the piano stem on HTDemucs) are reported only: HTDemucs put the test song's electric keys in the
   * guitar stem, so its piano stem is nearly empty (the part is present in 7.0 / 5.5 % of bars, below
   * part-missing's 10 %) and says nothing about how a keys part is separated or followed. Measured: SDR
   * 0.17 / 0.11 dB, leftover −1.10 / −1.22 dB, in other −4.19 / −6.56 dB; take with drift 66.0 / 2.2 % within
   * 100 ms, 91.0 / 2.2 % within a click.
   */
  keys: Object.freeze({
    sdrDb: null,
    leftoverDb: null,
    inOtherDb: null,
    driftWithin100ms: null,
    driftWithinClick: null,
    driftMedianMs: null,
    driftLongestOffClickS: null,
  }),
});

/** Why an instrument is reported only (printed with its checks). */
export const INSTRUMENT_REPORT_ONLY = Object.freeze({
  keys: 'report only: HTDemucs put the test song\'s electric keys in the guitar stem, so its piano stem is nearly empty',
});

/**
 * The threshold of `key` for `tier` (null: report only). The guitar's keys are THRESHOLDS', every other
 * instrument's INSTRUMENT_THRESHOLDS[instrument]'s (a key it does not have throws).
 * @param {string} key
 * @param {'excerpt'|'full'} tier
 * @param {import('../../js/contracts/types.js').Instrument} [instrument]
 * @returns {any}
 */
export function threshold(key, tier, instrument = 'guitar') {
  /** @type {any} */
  let v;
  if (instrument === 'guitar') v = /** @type {any} */ (THRESHOLDS)[key];
  else {
    const t = /** @type {any} */ (INSTRUMENT_THRESHOLDS)[instrument];
    if (!t) throw new RangeError(`no thresholds for the instrument ${String(instrument)}`);
    if (!Object.hasOwn(t, key)) throw new RangeError(`no threshold ${key} for ${instrument}`);
    v = t[key];
  }
  if (v !== null && typeof v === 'object' && ('excerpt' in v || 'full' in v)) return v[tier] ?? null;
  return v;
}
