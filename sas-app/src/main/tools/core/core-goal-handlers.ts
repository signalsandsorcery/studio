/**
 * S-652 (sas-engine-core ADR 0006 amendment D35(g)): the fourteen goal and memory tools on a project of the engine
 * core. Each runs its ONE legacy handler (goal-tools.ts) against the fold of the core's goal ledger
 * (services/goals/core-goal-ledger.ts): a read inside the fold's read, a write inside the fold's write, which sends
 * what the handler wrote to the core as one `goals.append`. `goal_rebuild` re-reads the fold from the ledger.
 *
 * Headless (D-499): every path is a wire call or the fold; no goal tool is approval-gated (goal-tools.ts has no
 * `requiresApproval`), so D-501's refusal never applies.
 */

import type { OperationResult, ToolDefinition } from '../../../shared/types/tool-registry.types';
import { makeDomainEvent } from '../../../shared/types/domain-events';
import { assertCoreOperationCurrent, captureCoreOperationGuard, composeCoreOperationGuards, CoreOperationCancelledError, currentCoreOperationGuard, runInCoreOperationGuard } from '../../services/core-operation-guard';
import { getCurrentCoreProject } from '../../services/core-project-state';
import { activeCoreDocument } from '../../services/core-document-runtime';
import { coreScenes } from '../../services/core-document';
import { coreWriteOptions } from '../../services/core-write-context';
import { mkRemediation } from '../../services/next-steps-engine';
import { coreFailureResult } from '../lib/core-tool-result';
import type { CoreGoalFold, FoldScope, WriteFailure } from '../../services/goals/core-goal-ledger';
import type { GoalVerdictRecord } from '../../services/mir/goal-outcome-seam';

export type CoreGoalToolHandler = (params: Record<string, unknown>) => Promise<OperationResult>;

/** The goal tools that only read (they run on a read-only document too). */
export const CORE_GOAL_READS: readonly string[] = ['goal_list', 'goal_show', 'goal_briefing', 'goal_current', 'memory_query'];

/** The fourteen tools, each routed on a core project (tool-core-classification.ts). */
export const CORE_GOAL_TOOLS: readonly string[] = [
  'goal_create',
  'goal_update',
  'goal_list',
  'goal_show',
  'goal_activate',
  'goal_park',
  'goal_abandon',
  'goal_decide',
  'goal_briefing',
  'goal_current',
  'goal_rebuild',
  'memory_write',
  'memory_query',
  'memory_retire',
];

/** Capture before the first await; nested callers retain every inherited constraint. */
export function runCoreGoalOperation<T>(work: () => T): T {
  assertCoreOperationCurrent();
  if (!getCurrentCoreProject()) return work();
  const guard = composeCoreOperationGuards(currentCoreOperationGuard(), captureCoreOperationGuard('The project changed while the goal operation was waiting; nothing more was written.'));
  guard();
  return runInCoreOperationGuard(guard, work);
}

const NOT_LOADED = 'The project document is not loaded yet.';

function notLoaded(action: string): OperationResult {
  return {
    success: false,
    action,
    message: NOT_LOADED,
    error: 'project_not_loaded',
    remediation: mkRemediation('no_project_bound', { reason: NOT_LOADED, fix: 'Wait for the project to finish opening, then retry.', retryable: true }),
  };
}

/** The core document's scenes and tracks, read when a write runs (goal claims name scenes; a park lists their tracks). */
function currentScope(): FoldScope {
  const a = activeCoreDocument();
  if (!a) return { scenes: [] };
  return { scenes: coreScenes(a.doc.project).map((p) => ({ id: p.scene.id, trackIds: p.scene.tracks.map((t) => t.id) })) };
}

/**
 * The open core project's fold, or null while none is loaded. The fold's module (and its SQLite driver) loads on the
 * first goal call, never with the tool table.
 */
export async function openCoreGoalFold(): Promise<{ fold: CoreGoalFold; projectId: string } | null> {
  const a = activeCoreDocument();
  if (!a) return null;
  const check = composeCoreOperationGuards(currentCoreOperationGuard(), captureCoreOperationGuard('The project changed while the goal ledger was loading.'));
  check();
  const { coreGoalFoldFor } = await import('../../services/goals/core-goal-ledger');
  check();
  const fold = coreGoalFoldFor(a.state, a.state.id, currentScope);
  return fold ? { fold, projectId: a.state.id } : null;
}

export function isWriteFailure(v: unknown): v is WriteFailure {
  return typeof v === 'object' && v !== null && (v as { ok?: unknown }).ok === false && typeof (v as { errorCode?: unknown }).errorCode === 'string';
}

/** A core refusal of a ledger read or write, as the tools' envelope. */
export function goalWriteFailure(action: string, f: WriteFailure): OperationResult {
  if (f.errorCode === 'GOALS_CONFLICT') {
    const remediation = mkRemediation('validation_failed', { reason: f.error, fix: 'Retry the same call: it re-reads the ledger first.', retryable: true });
    return { success: false, action, message: f.error, error: 'goal_conflict', remediation };
  }
  const retryable = f.errorCode === 'ENGINE_BUSY' || f.errorCode === 'WRITER_BUSY';
  return coreFailureResult(action, { ok: false, errorCode: f.errorCode, error: f.error, details: f.details, retryable }, 'project');
}

async function sharedTool(name: string): Promise<ToolDefinition | undefined> {
  const { goalTools } = await import('../goal-tools');
  return goalTools.find((t) => t.name === name);
}

function routed(name: string): CoreGoalToolHandler {
  return async (params: Record<string, unknown>): Promise<OperationResult> => {
    const open = await openCoreGoalFold();
    if (!open) return notLoaded(name);
    const tool = await sharedTool(name);
    if (!tool) {
      const remediation = mkRemediation('unsupported_value', { reason: `${name} has no shared handler.` });
      return { success: false, action: name, message: remediation.reason, error: 'unsupported_in_core_project', remediation };
    }
    const run = (): Promise<OperationResult> => tool.handler(params);
    const r = CORE_GOAL_READS.includes(name)
      ? await open.fold.read(run)
      : await open.fold.write(run, coreWriteOptions().actor, (x: OperationResult): boolean => x.success === false);
    return isWriteFailure(r) ? goalWriteFailure(name, r) : r;
  };
}

/** `goal_rebuild` on a core project: the fold re-read whole from the ledger, compared with the cached one (legacy's envelope). */
const goalRebuild: CoreGoalToolHandler = async (): Promise<OperationResult> => {
  const action = 'goal_rebuild';
  const open = await openCoreGoalFold();
  if (!open) return notLoaded(action);
  const report = await open.fold.rebuildFromLedger();
  if (isWriteFailure(report)) return goalWriteFailure(action, report);
  return {
    success: true,
    action,
    message:
      report.changedGoalIds.length === 0 && report.orphanHeadIds.length === 0
        ? `Rebuilt ${report.goalCount} goal${report.goalCount === 1 ? '' : 's'}: every head already matched its log`
        : `Rebuilt ${report.goalCount} goal${report.goalCount === 1 ? '' : 's'}: ${report.changedGoalIds.length} head(s) rewritten, ${report.orphanHeadIds.length} orphan head(s) removed`,
    changes: { ...report },
    events: [makeDomainEvent('goal:rebuilt', { projectId: open.projectId, goalCount: report.goalCount, changedGoalIds: report.changedGoalIds })],
  };
};

export const CORE_GOAL_TOOL_HANDLERS: Readonly<Record<string, CoreGoalToolHandler>> = Object.fromEntries(
  CORE_GOAL_TOOLS.map((name): [string, CoreGoalToolHandler] => [name, async (params) => {
    try { return await runCoreGoalOperation(() => (name === 'goal_rebuild' ? goalRebuild : routed(name))(params)); }
    catch (err: unknown) {
      if (!(err instanceof CoreOperationCancelledError)) throw err;
      return goalWriteFailure(name, { ok: false, errorCode: 'PROJECT_CHANGED_WHILE_WAITING', error: err.message });
    }
  }])
);

// ---------------------------------------------------------------------------------------------------------------
// sas_verify_outcome {goalId} (S-643's interim refusal lifted): the outcome from the fold, the verdict ONE append
// ---------------------------------------------------------------------------------------------------------------

export type CoreGoalOutcome = { ok: true; outcome: unknown } | { ok: false; reason: string };

/** A goal's stored outcome-1 spec, from the fold (legacy's resolver, word for word). */
async function coreGoalOutcomeImpl(goalId: string): Promise<CoreGoalOutcome> {
  const open = await openCoreGoalFold();
  if (!open) return { ok: false, reason: NOT_LOADED };
  const r = await open.fold.read(async (): Promise<CoreGoalOutcome> => {
    const head = open.fold.store.getHead(open.projectId, goalId);
    if (!head) return { ok: false, reason: 'no such goal in this project' };
    if (head.outcomeJson === null) return { ok: false, reason: 'the goal has no outcome yet (set one with goal_update --outcome)' };
    try {
      return { ok: true, outcome: JSON.parse(head.outcomeJson) as unknown };
    } catch {
      return { ok: false, reason: "the goal's stored outcome is not valid JSON (goal_rebuild)" };
    }
  });
  return isWriteFailure(r) ? { ok: false, reason: r.error } : r;
}

/**
 * The verdict into the goal's log: `verdict.recorded`, plus `goal.achieved` for an achieved verdict of a goal that is
 * not yet achieved, as ONE append (D35: the legacy crash window between the two calls is closed).
 */
async function recordCoreVerdictImpl(goalId: string, record: GoalVerdictRecord): Promise<{ recorded: boolean; error?: string }> {
  const open = await openCoreGoalFold();
  if (!open) return { recorded: false, error: NOT_LOADED };
  const { fold, projectId } = open;
  const { appendGoalEvent } = await import('../../services/goals/goal-ledger');
  // The legacy recorder's two appends (goal-verification-wiring.ts), inside one write: one goals.append.
  const r = await fold.write(async (): Promise<{ recorded: boolean; error?: string }> => {
    const head = fold.store.getHead(projectId, goalId);
    if (!head) return { recorded: false, error: 'no such goal in this project' };
    appendGoalEvent({ projectId, goalId, kind: 'verdict.recorded', payload: { verdict: record } });
    if (record.verdict === 'achieved' && head.status !== 'achieved') {
      appendGoalEvent({ projectId, goalId, kind: 'goal.achieved', payload: { reason: record.reason } });
    }
    return { recorded: true };
  }, coreWriteOptions().actor, (x): boolean => !x.recorded);
  return isWriteFailure(r) ? { recorded: false, error: r.error } : r;
}

// ---------------------------------------------------------------------------------------------------------------
// The claim-expiry sweep (the app's timer, index.ts): one append on a core project
// ---------------------------------------------------------------------------------------------------------------

/** Release the open core project's expired achieved holds: one `goals.append` (none when nothing expired). */
async function sweepCoreGoalClaimsImpl(): Promise<Array<{ projectId: string; goalId: string; headSeq: number }>> {
  const open = await openCoreGoalFold();
  if (!open) return [];
  const { fold, projectId } = open;
  const { releaseExpiredAchievedClaims } = await import('../../services/goals/goal-claim-expiry');
  const r = await fold.write(async () => releaseExpiredAchievedClaims(fold.store, projectId), 'app');
  if (isWriteFailure(r)) {
    console.warn(`[GoalClaimExpiry] core sweep refused: ${r.error}`);
    return [];
  }
  return r.map((x) => ({ projectId: x.projectId, goalId: x.goalId, headSeq: x.headSeq }));
}

export async function coreGoalOutcome(goalId: string): Promise<CoreGoalOutcome> {
  try { return await runCoreGoalOperation(() => coreGoalOutcomeImpl(goalId)); }
  catch (err: unknown) { if (!(err instanceof CoreOperationCancelledError)) throw err; return { ok: false, reason: err.message }; }
}
export async function recordCoreVerdict(goalId: string, record: GoalVerdictRecord): Promise<{ recorded: boolean; error?: string }> {
  try { return await runCoreGoalOperation(() => recordCoreVerdictImpl(goalId, record)); }
  catch (err: unknown) { if (!(err instanceof CoreOperationCancelledError)) throw err; return { recorded: false, error: err.message }; }
}
export async function sweepCoreGoalClaims(): Promise<Array<{ projectId: string; goalId: string; headSeq: number }>> {
  try { return await runCoreGoalOperation(sweepCoreGoalClaimsImpl); }
  catch (err: unknown) { if (!(err instanceof CoreOperationCancelledError)) throw err; return []; }
}
