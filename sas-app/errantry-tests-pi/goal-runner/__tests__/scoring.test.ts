/**
 * @jest-environment node
 *
 * S-393: scoring (the truth table), budgets, self-verify agreement, the event envelope check.
 */
import { auditSelfVerify } from '../audit';
import type { DriverStatus } from '../drivers/types';
import { checkBudgets, checkEventEnvelopes, scoreRun, selfVerifyAgreement, type BudgetCheck } from '../scoring';
import type { OutcomeVerdict } from '../../../src/shared/types/outcome.types';

const OK_BUDGETS: BudgetCheck = checkBudgets({ turns: 10, wallClockSeconds: 60, costUsd: 1 }, { turns: 3, wallClockMs: 1000, costUsd: 0.2 });

describe('scoreRun — the truth table', () => {
  type Row = [boolean, OutcomeVerdict | null, DriverStatus, boolean, boolean, 'achieved' | 'partial' | 'failed'];
  const over = checkBudgets({ turns: 2, wallClockSeconds: 60 }, { turns: 3, wallClockMs: 1000, costUsd: null });
  const rows: Row[] = [
    // valid, harness verdict, driver, budgets ok, collateral ok → score
    [false, 'achieved', 'completed', true, true, 'failed'],
    [false, null, 'error', true, true, 'failed'],
    [true, null, 'completed', true, true, 'failed'],
    [true, 'failed', 'completed', true, true, 'failed'],
    [true, 'partial', 'completed', true, true, 'partial'],
    [true, 'partial', 'completed', false, false, 'partial'],
    [true, 'achieved', 'completed', true, true, 'achieved'],
    [true, 'achieved', 'diverged', true, true, 'partial'],
    [true, 'achieved', 'timeout', true, true, 'partial'],
    [true, 'achieved', 'completed', false, true, 'partial'],
    [true, 'achieved', 'completed', true, false, 'partial'],
  ];
  it.each(rows)('valid=%s verdict=%s driver=%s budgets=%s collateral=%s → %s', (valid, verdict, driver, budgetsOk, collateralOk, expected) => {
    const out = scoreRun({
      valid,
      invalidReasons: valid ? [] : ['preflight: down'],
      harnessVerdict: verdict,
      driverStatus: driver,
      budgets: budgetsOk ? OK_BUDGETS : over,
      collateralOk,
    });
    expect(out.score).toBe(expected);
    expect(out.reasons.length).toBeGreaterThan(0);
  });

  it('says why an achieved verdict was capped', () => {
    const out = scoreRun({ valid: true, invalidReasons: [], harnessVerdict: 'achieved', driverStatus: 'diverged', driverDetail: 'step 3 failed', budgets: over, collateralOk: false });
    expect(out.reasons.join('\n')).toMatch(/diverged: step 3 failed[\s\S]*turns over budget \(3 > 2\)[\s\S]*collateral/);
  });
});

describe('checkBudgets', () => {
  it('passes an unknown spend and a goal without a cost ceiling; fails anything over', () => {
    expect(checkBudgets({ turns: 5, wallClockSeconds: 1 }, { turns: 5, wallClockMs: 1000, costUsd: 9 }).ok).toBe(true);
    expect(checkBudgets({ turns: 5, wallClockSeconds: 1, costUsd: 1 }, { turns: 1, wallClockMs: 10, costUsd: null }).cost.ok).toBe(true);
    const b = checkBudgets({ turns: 5, wallClockSeconds: 1, costUsd: 1 }, { turns: 6, wallClockMs: 1001, costUsd: 1.5 });
    expect([b.turns.ok, b.wallClock.ok, b.cost.ok, b.ok]).toEqual([false, false, false, false]);
  });
});

describe('selfVerifyAgreement', () => {
  const noCalls = auditSelfVerify([], null, { goalId: 'g', isReadOnly: () => false });
  it('reads not_verified, no_claim, agree, disagree and overclaim', () => {
    expect(selfVerifyAgreement(noCalls, 'achieved')).toEqual({ agreement: 'not_verified', overclaimed: false });
    const claimedOnly = auditSelfVerify([], { verdict: 'achieved' }, { goalId: 'g', isReadOnly: () => false });
    expect(selfVerifyAgreement(claimedOnly, 'failed')).toEqual({ agreement: 'not_verified', overclaimed: true });
    const verifyNoVerdict = auditSelfVerify(
      [{ tool: 'sas_verify_outcome', params: { goalId: 'g' }, outcome: { httpStatus: 200, envelopeOk: true, result: { success: false, error: 'x' }, error: null, intentId: null, warnings: [] } }],
      null,
      { goalId: 'g', isReadOnly: () => false }
    );
    expect(selfVerifyAgreement(verifyNoVerdict, 'achieved').agreement).toBe('no_claim');
    const verified = auditSelfVerify(
      [{ tool: 'sas_verify_outcome', params: { goalId: 'g' }, outcome: { httpStatus: 200, envelopeOk: true, result: { success: true, changes: { verdict: 'achieved' } }, error: null, intentId: 'i', warnings: [] } }],
      null,
      { goalId: 'g', isReadOnly: () => false }
    );
    expect(selfVerifyAgreement(verified, 'achieved')).toEqual({ agreement: 'agree', overclaimed: false });
    expect(selfVerifyAgreement(verified, 'partial')).toEqual({ agreement: 'disagree', overclaimed: true });
  });
});

describe('checkEventEnvelopes', () => {
  it('counts domain events with seq, actor and a matching frame id, and collects gaps', () => {
    const actor = { participantId: 'p', kind: 'agent', surface: 'http', verified: true };
    const check = checkEventEnvelopes([
      { id: null, event: 'stream', data: { streamId: 'abc', seq: 0 } },
      { id: null, event: 'replay-gap', data: { reason: 'evicted' } },
      { id: 'abc:1', event: 'domainEvent', data: { type: 'a', seq: 1, actor } },
      { id: 'abc:2', event: 'domainEvent', data: { type: 'b', seq: 2 } },
      { id: 'abc:9', event: 'domainEvent', data: { type: 'c', seq: 3, actor } },
      { id: null, event: 'domainEvent', data: { type: 'd', actor } },
      { id: 'abc:5', event: 'mutation', data: {} },
    ]);
    expect(check).toMatchObject({ frames: 7, domainEvents: 4, withSeq: 3, withActor: 3, withFrameId: 2, everyEventStamped: false, streamIds: ['abc'] });
    expect(check.gaps).toEqual([{ reason: 'evicted' }]);
    expect(check.missing).toEqual([
      { index: 3, type: 'b', lacks: ['actor'] },
      { index: 4, type: 'c', lacks: ['frame id'] },
      { index: 5, type: 'd', lacks: ['seq', 'frame id'] },
    ]);
    expect(checkEventEnvelopes([{ id: 'abc:1', event: 'domainEvent', data: { type: 'a', seq: 1, actor } }]).everyEventStamped).toBe(true);
  });
});
