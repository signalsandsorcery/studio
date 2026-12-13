/**
 * Baseline run-validity assessment — shared by BOTH Errantry metric reporters.
 *
 * ⚠️ KEEP IN SYNC: byte-identical twins live at
 *   errantry-tests/reporters/baseline-validity.ts
 *   errantry-tests-pi/reporters/baseline-validity.ts
 * Guarded by src/main/__tests__/errantry-baseline-validity.test.ts (byte
 * parity + behavior). Edit one, copy to the other, or the guard fails.
 *
 * WHY THIS EXISTS: the 2026-07-03 PI run failed 115/120 tests in ~1.1s each
 * with ZERO agent iterations — the LLM leg was dead for the whole run
 * (gateway auth / boot state), so no friction was ever measured. The
 * reporter still overwrote `latest.json`, poisoning every subsequent
 * `test:errantry*:diff` against a baseline that contains no signal. A run
 * where most tests never even reached the agent is an INFRASTRUCTURE
 * failure, not a friction measurement, and must never become `latest.json`.
 *
 * The signal is structural, not string-matched: a test that reached the
 * agent always records >= 1 iteration (PI) / turn (CLI), even when the
 * agent then fails the goal. A test that died in `beforeEach` (bridge,
 * fixture mount, auth) records 0. `measuredCount` is therefore exactly
 * "how many tests actually exercised the agent".
 */

/** Runs with fewer tests than this are partial (smoke / single-spec) runs.
 *  They never update latest.json regardless of validity — that gate lives
 *  in the reporters. Validity is only assessed at or above this floor. */
export const FULL_RUN_FLOOR = 20;

/** Minimum fraction of tests that must have reached the agent for a full
 *  run to count as a measurement. Conservative on purpose: a healthy run
 *  measures ~100%; the known-bad July runs measured 0-7%. */
export const MIN_MEASURED_FRACTION = 0.5;

export interface RunShape {
  /** Total tests the reporter saw (passed + failed + skipped). */
  totalTests: number;
  /** Tests that recorded at least one agent iteration/turn. */
  measuredCount: number;
}

export type RunValidity = { valid: true } | { valid: false; reason: string };

/**
 * Decide whether a run is a usable friction measurement.
 *
 * Partial runs (below FULL_RUN_FLOOR) are always "valid" here — the
 * reporters separately refuse to promote them to latest.json, and a
 * 2-test spot-run with 0 measured tests is a normal debugging artifact,
 * not a poisoned baseline.
 */
export function assessRunValidity(run: RunShape): RunValidity {
  if (run.totalTests < FULL_RUN_FLOOR) return { valid: true };
  const fraction = run.totalTests === 0 ? 0 : run.measuredCount / run.totalTests;
  if (fraction < MIN_MEASURED_FRACTION) {
    return {
      valid: false,
      reason:
        `only ${run.measuredCount}/${run.totalTests} tests reached the agent ` +
        `(>=${Math.round(MIN_MEASURED_FRACTION * 100)}% required). This is an infrastructure ` +
        `failure, not a friction measurement. LEADING CAUSE (confirmed 2026-07-02/03 and twice ` +
        `on 2026-07-26/27): the gateway's per-user DAILY token budget ran out mid-run — a single ` +
        `composite spec can consume an entire day's allowance, after which every remaining spec ` +
        `429s in ~1s. Check the budget first; then gateway auth (Clerk login), app boot state, ` +
        `or the LLM provider.`,
    };
  }
  return { valid: true };
}
