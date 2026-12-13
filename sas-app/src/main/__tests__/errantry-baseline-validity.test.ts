/**
 * Guards for the Errantry baseline run-validity module.
 *
 * Two jobs:
 *  1. BYTE PARITY — the module is duplicated (deliberately, same pattern as
 *     the truncate-parity fixture) in both suite dirs:
 *       errantry-tests-pi/reporters/baseline-validity.ts
 *       errantry-tests/reporters/baseline-validity.ts
 *     Neither suite dir compiles under the app tsconfig, so a shared import
 *     would cross project boundaries; instead the twins must stay
 *     byte-identical. Edit one → copy to the other, or this test fails.
 *
 *  2. BEHAVIOR — the validity decision replays the shapes of real historical
 *     runs. The 2026-07-02/03 incident (dead LLM leg → 112-115/120 instant
 *     failures with zero iterations) must classify INVALID; healthy full
 *     runs and deliberate partial runs (smoke, single-spec) must not.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  assessRunValidity,
  FULL_RUN_FLOOR,
  MIN_MEASURED_FRACTION,
} from '../../../errantry-tests-pi/reporters/baseline-validity';

const ROOT = join(__dirname, '..', '..', '..');
const PI_COPY = join(ROOT, 'errantry-tests-pi', 'reporters', 'baseline-validity.ts');
const CLI_COPY = join(ROOT, 'errantry-tests', 'reporters', 'baseline-validity.ts');

describe('errantry baseline-validity — twin parity', () => {
  it('PI and CLI copies are byte-identical', () => {
    const pi = readFileSync(PI_COPY, 'utf8');
    const cli = readFileSync(CLI_COPY, 'utf8');
    expect(cli).toBe(pi);
  });
});

describe('assessRunValidity — behavior', () => {
  it('flags the 2026-07-03 shape (120 tests, 0 reached the agent) as invalid', () => {
    const verdict = assessRunValidity({ totalTests: 120, measuredCount: 0 });
    expect(verdict.valid).toBe(false);
    if (!verdict.valid) {
      expect(verdict.reason).toMatch(/0\/120/);
      expect(verdict.reason).toMatch(/infrastructure failure/i);
    }
  });

  it('flags the 2026-07-02 shape (120 tests, ~8 reached the agent) as invalid', () => {
    const verdict = assessRunValidity({ totalTests: 120, measuredCount: 8 });
    expect(verdict.valid).toBe(false);
  });

  it('accepts a healthy full run (113 tests, all reached the agent)', () => {
    expect(assessRunValidity({ totalTests: 113, measuredCount: 113 })).toEqual({ valid: true });
  });

  it('accepts a rough-but-real full run (agent reached everywhere, goals failing)', () => {
    // Bad friction is a MEASUREMENT, not an infra failure — must stay valid
    // or the gate would hide exactly the signal Errantry exists to capture.
    expect(assessRunValidity({ totalTests: 113, measuredCount: 90 })).toEqual({ valid: true });
  });

  it('never flags partial runs (below FULL_RUN_FLOOR) — smoke and spot-runs are debugging artifacts', () => {
    expect(assessRunValidity({ totalTests: 5, measuredCount: 0 })).toEqual({ valid: true });
    expect(assessRunValidity({ totalTests: 2, measuredCount: 2 })).toEqual({ valid: true });
    expect(assessRunValidity({ totalTests: FULL_RUN_FLOOR - 1, measuredCount: 0 })).toEqual({
      valid: true,
    });
  });

  it('boundary: exactly the measured fraction is valid; just under is not', () => {
    const total = FULL_RUN_FLOOR * 2; // 40
    const exact = Math.ceil(total * MIN_MEASURED_FRACTION); // 20
    expect(assessRunValidity({ totalTests: total, measuredCount: exact })).toEqual({
      valid: true,
    });
    expect(assessRunValidity({ totalTests: total, measuredCount: exact - 1 }).valid).toBe(false);
  });

  it('degenerate zero-test run is valid here (reporters no-op on empty results anyway)', () => {
    expect(assessRunValidity({ totalTests: 0, measuredCount: 0 })).toEqual({ valid: true });
  });
});
