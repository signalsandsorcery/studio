/**
 * Achieved goals keep their scope claims for a fixed hold, then release them (S-392 addendum, mgmt 10-25, S-388 D11).
 *
 * While a goal is `achieved` and within {@link ACHIEVED_CLAIM_HOLD_MS} of its last `goal.achieved` event, its open
 * claims still HOLD, but as SHARED (mgmt ruling, 10-25): another goal may take the scope, even exclusively, and that
 * goal's briefing shows "recently achieved by <goal>" for it — nothing is lost silently and nobody waits a day. Once
 * the hold has passed,
 * the sweep releases each open claim by APPENDING a `scope.released` goal event (system actor, reason
 * `achieved-hold-expired`): the release lives in the log, so `goal_rebuild` reproduces the heads and claim rows byte
 * for byte, exactly like any other release.
 *
 * The sweep runs at boot and on an interval (`index.ts`), over every project that has an achieved goal holding a
 * claim; each project is swept in one store transaction. Every query is scoped to its project.
 */
import type Database from 'better-sqlite3';
import type { GoalHead } from '../../../shared/types/goal-ledger.types';
import { SYSTEM_ACTOR } from '../../../shared/types/actor';
import { GoalLedgerStore, goalLedgerTablesExist, type AppendGoalEventInput } from './goal-store';

/**
 * How long an achieved goal keeps its claims: 24 h. A structural lifetime (one day — long enough to come back to a
 * result the next session, short enough that finished work never fences a scene indefinitely), not a creative default.
 */
export const ACHIEVED_CLAIM_HOLD_MS = 24 * 60 * 60 * 1000;

/** How often the app sweeps for expired holds. A housekeeping cadence; a release is at most this late. */
export const ACHIEVED_CLAIM_SWEEP_INTERVAL_MS = 15 * 60 * 1000;

/** The `reason` recorded on a release made by the sweep. */
export const ACHIEVED_HOLD_EXPIRED_REASON = 'achieved-hold-expired';

export interface ReleasedClaim {
  projectId: string;
  goalId: string;
  scopeKind: string;
  scopeId: string;
  /** The goal's head seq after this release. */
  headSeq: number;
}

/** When the goal was last marked achieved (its latest `goal.achieved` event), or null. */
export function achievedAt(store: GoalLedgerStore, projectId: string, goalId: string): string | null {
  const [latest] = store.events(projectId, goalId, { kinds: ['goal.achieved'], newestFirst: true, limit: 1 });
  return latest ? latest.createdAt : null;
}

/** True while an achieved goal's claims still hold at `nowIso`. False for any goal that is not achieved. */
export function achievedHoldActive(store: GoalLedgerStore, head: GoalHead, nowIso: string): boolean {
  if (head.status !== 'achieved') return false;
  const at = achievedAt(store, head.projectId, head.id);
  if (at === null) return false;
  return Date.parse(nowIso) - Date.parse(at) < ACHIEVED_CLAIM_HOLD_MS;
}

/** The `scope.released` events the sweep would append in a project at `nowIso` (pure planning; no writes). */
export function planExpiredAchievedReleases(store: GoalLedgerStore, projectId: string, nowIso: string): AppendGoalEventInput[] {
  const out: AppendGoalEventInput[] = [];
  for (const head of store.listHeads(projectId, { statuses: ['achieved'] })) {
    const at = achievedAt(store, projectId, head.id);
    if (at === null || Date.parse(nowIso) - Date.parse(at) < ACHIEVED_CLAIM_HOLD_MS) continue;
    for (const claim of store.claims(projectId, head.id, { openOnly: true })) {
      out.push({
        projectId,
        goalId: head.id,
        kind: 'scope.released',
        payload: { scopeKind: claim.scopeKind, scopeId: claim.scopeId, reason: ACHIEVED_HOLD_EXPIRED_REASON },
        participantId: null,
        provenance: 'system',
        actor: SYSTEM_ACTOR,
        runId: null,
      });
    }
  }
  return out;
}

/** Release every expired achieved hold in one project (one transaction). Returns what was released. */
export function releaseExpiredAchievedClaims(
  store: GoalLedgerStore,
  projectId: string,
  nowIso: string = store.timestamp()
): ReleasedClaim[] {
  const plan = planExpiredAchievedReleases(store, projectId, nowIso);
  if (plan.length === 0) return [];
  const results = store.appendEvents(plan);
  return plan.map((e: AppendGoalEventInput, i: number): ReleasedClaim => {
    const p = e.payload as { scopeKind: string; scopeId: string };
    return { projectId, goalId: e.goalId, scopeKind: p.scopeKind, scopeId: p.scopeId, headSeq: results[i].state.head.headSeq };
  });
}

/**
 * Sweep every project that has an achieved goal still holding a claim. A DB without the ledger (migration 096 not
 * run) is a no-op. One project's failure is logged and does not stop the others.
 */
export function sweepExpiredAchievedClaims(
  db: Database.Database,
  opts: { now?: () => string } = {}
): ReleasedClaim[] {
  if (!goalLedgerTablesExist(db)) return [];
  const store = new GoalLedgerStore({ db, ...(opts.now ? { now: opts.now } : {}) });
  const projects = (
    db
      .prepare(
        `SELECT DISTINCT g.project_id AS projectId
           FROM goals g
           JOIN goal_scope_claims c ON c.goal_id = g.id AND c.project_id = g.project_id
          WHERE g.status = 'achieved' AND c.released_at IS NULL
          ORDER BY g.project_id`
      )
      .all() as Array<{ projectId: string }>
  ).map((r: { projectId: string }): string => r.projectId);
  const released: ReleasedClaim[] = [];
  for (const projectId of projects) {
    try {
      released.push(...releaseExpiredAchievedClaims(store, projectId));
    } catch (err: unknown) {
      console.warn(`[GoalClaimExpiry] sweep failed for ${projectId}:`, err instanceof Error ? err.message : String(err));
    }
  }
  return released;
}
