/**
 * The goal ledger (S-388) ↔ the verifier (S-389), wired at boot.
 *
 * - `sas_verify_outcome { goalId }` reads the goal's stored outcome-1 spec through S-389's resolver seam.
 * - The verdict is recorded in the goal's log as `verdict.recorded` (the briefing's "Last verdict" reads it); an
 *   `achieved` verdict also appends `goal.achieved`, unless the goal already is. A later failing verdict does not
 *   re-open the goal (that is `goal_activate`'s job); the briefing shows the newer verdict.
 * Both seams stay unset in tests that don't call this, so each slice's own tests keep their behaviour.
 */
import { setGoalOutcomeResolver, setGoalVerdictRecorder, type GoalVerdictRecord } from '../mir/goal-outcome-seam';
import { appendGoalEvent, openGoalLedger, type GoalLedger } from './goal-ledger';

export function wireGoalVerification(open: () => GoalLedger = openGoalLedger): void {
  setGoalOutcomeResolver(async (goalId: string, projectId: string) => {
    const head = open().store.getHead(projectId, goalId);
    if (!head) return { ok: false, reason: 'no such goal in this project' };
    if (head.outcomeJson === null) return { ok: false, reason: 'the goal has no outcome yet (set one with goal_update --outcome)' };
    try {
      return { ok: true, outcome: JSON.parse(head.outcomeJson) as unknown };
    } catch {
      return { ok: false, reason: "the goal's stored outcome is not valid JSON (goal_rebuild)" };
    }
  });
  setGoalVerdictRecorder((goalId: string, projectId: string, record: GoalVerdictRecord): void => {
    const head = open().store.getHead(projectId, goalId);
    if (!head) throw new Error('no such goal in this project');
    appendGoalEvent({ projectId, goalId, kind: 'verdict.recorded', payload: { verdict: record } });
    if (record.verdict === 'achieved' && head.status !== 'achieved') {
      appendGoalEvent({ projectId, goalId, kind: 'goal.achieved', payload: { reason: record.reason } });
    }
  });
}
