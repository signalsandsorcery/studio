/**
 * S-393: the self-verify audit — did the agent call `sas_verify_outcome` before it said done, and what did it claim?
 *
 * Read from the agent's own door calls (in order) and its final declared verdict. Pure.
 */
import type { OutcomeVerdict } from '../../src/shared/types/outcome.types';
import type { AgentCall } from './drivers/types';
import type { TraceClaim } from './trace';

export const VERIFY_TOOL = 'sas_verify_outcome';

const VERDICTS: ReadonlySet<string> = new Set(['achieved', 'partial', 'failed']);

export interface SelfVerifyAudit {
  /** The agent called sas_verify_outcome at least once. */
  called: boolean;
  calls: number;
  /** Calls that verified the goal's stored outcome (`goalId` = this goal). */
  withGoalId: number;
  /** Calls that verified an inline outcome instead. */
  inline: number;
  /** Calls that allowed a fresh render (render not false). */
  rendered: number;
  /** The verdict of the agent's last successful verify (what the door showed it). */
  lastVerdict: OutcomeVerdict | null;
  /** The verdict the agent declared at the end (null = it declared none). */
  declaredVerdict: OutcomeVerdict | null;
  /** The verdict the agent claims: the declared one, else its last verify's. */
  claimedVerdict: OutcomeVerdict | null;
  claimSource: 'declared' | 'last_verify' | null;
  /** The declared verdict is not what its own last verify said. */
  declaredContradictsVerify: boolean;
  /** Mutating calls after the last verify: the verify no longer describes the final state. */
  mutationsAfterLastVerify: number;
}

function verdictOf(call: AgentCall): OutcomeVerdict | null {
  const result = call.outcome.result;
  if (!result || result.success !== true) return null;
  const v = result.changes?.verdict;
  return typeof v === 'string' && VERDICTS.has(v) ? (v as OutcomeVerdict) : null;
}

export function auditSelfVerify(
  calls: readonly AgentCall[],
  claim: TraceClaim | null,
  opts: { goalId: string; isReadOnly: (tool: string) => boolean }
): SelfVerifyAudit {
  const verifies = calls.map((c: AgentCall, i: number) => ({ c, i })).filter(({ c }) => c.tool === VERIFY_TOOL);
  let lastVerdict: OutcomeVerdict | null = null;
  let lastVerifyIndex = -1;
  for (const { c, i } of verifies) {
    const v = verdictOf(c);
    if (v !== null) {
      lastVerdict = v;
      lastVerifyIndex = i;
    }
  }
  const declared = claim?.verdict ?? null;
  const mutationsAfter =
    lastVerifyIndex < 0
      ? 0
      : calls.slice(lastVerifyIndex + 1).filter((c: AgentCall) => c.tool !== VERIFY_TOOL && !opts.isReadOnly(c.tool)).length;
  return {
    called: verifies.length > 0,
    calls: verifies.length,
    withGoalId: verifies.filter(({ c }) => c.params.goalId === opts.goalId).length,
    inline: verifies.filter(({ c }) => c.params.outcome !== undefined && c.params.outcome !== null).length,
    rendered: verifies.filter(({ c }) => c.params.render !== false).length,
    lastVerdict,
    declaredVerdict: declared,
    claimedVerdict: declared ?? lastVerdict,
    claimSource: declared !== null ? 'declared' : lastVerdict !== null ? 'last_verify' : null,
    declaredContradictsVerify: declared !== null && lastVerdict !== null && declared !== lastVerdict,
    mutationsAfterLastVerify: mutationsAfter,
  };
}
