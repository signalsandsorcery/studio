/**
 * The goal ledger's entry point in the main process (S-388).
 *
 * `appendGoalEvent` is the seam other services use to write into a goal's log — S-389's verifier
 * records `verdict.recorded` (its verdict JSON is opaque here) and `goal.achieved` through it. It
 * stamps the enclosing `ToolRegistry.execute()` call's legacy provenance AND its structured Actor (S-387):
 * `participantId` and `runId` come from the Actor.
 */

import { v4 as uuidv4 } from 'uuid';
import type { GoalEventRecord } from '../../../shared/types/goal-ledger.types';
import { getCurrentExecuteContext } from '../tool-registry';
import { type Actor, isActor } from '../../../shared/types/actor';
import type { GoalContext } from './goal-operations';
import type { GoalState } from './goal-reducer';
import { GoalLedgerError, GoalLedgerStore, type AppendGoalEventInput } from './goal-store';
import type { MemoryStore } from './memory-store';
import { assertCoreOperationCurrent } from '../core-operation-guard';
import { activeCoreGoalFold } from './core-goal-ledger';
import { isCoreProjectOpen } from '../core-project-state';

/** S-591C: openGoalLedger with no core project open (the music database is retired, D-672). */
export const NO_CORE_PROJECT = 'No project is open: goals live in an open project. Open a project, then retry.';

export interface GoalLedger {
  store: GoalLedgerStore;
  memories: MemoryStore;
}

/**
 * The ledger of the open core project: the fold of the core's goal ledger (core-goal-ledger.ts, S-652), which the
 * routed goal tools hold while they run. S-591C: with no core project open there is no ledger (the music database is
 * retired, D-672), so this throws GoalLedgerError.
 */
export function openGoalLedger(): GoalLedger {
  assertCoreOperationCurrent();
  if (!isCoreProjectOpen()) throw new GoalLedgerError('invalid', NO_CORE_PROJECT);
  const fold = activeCoreGoalFold();
  if (!fold) throw new GoalLedgerError('invalid', 'The core goal ledger is not ready. Use a routed goal tool to load it; the music database is never used for a core project.');
  return { store: fold.store, memories: fold.memories };
}

/** The registry's provenance for the call in flight, or null outside one. */
export function currentProvenance(): string | null {
  return getCurrentExecuteContext()?.provenance ?? null;
}

/** S-387: the structured Actor of the call in flight, or null outside one. */
export function currentActor(): Actor | null {
  return getCurrentExecuteContext()?.actor ?? null;
}

/** A context for `goal-operations` acting on `projectId` as the caller in flight. */
export function goalContext(store: GoalLedgerStore, projectId: string): GoalContext {
  const actor = currentActor();
  return {
    store,
    projectId,
    participantId: actor?.participantId ?? null,
    actor,
    provenance: currentProvenance(),
    newId: (): string => uuidv4(),
  };
}

/**
 * Append one event to a goal's log (the goal must exist in `projectId`). `provenance` defaults to the
 * enclosing tool call's. Returns the stored event and the goal's re-folded state.
 */
export function appendGoalEvent(input: AppendGoalEventInput): { event: GoalEventRecord; state: GoalState } {
  const { store } = openGoalLedger();
  const actor = input.actor === undefined ? currentActor() : input.actor;
  const known = isActor(actor) ? actor : null;
  return store.appendEvent({
    ...input,
    provenance: input.provenance ?? currentProvenance(),
    actor,
    participantId: input.participantId ?? known?.participantId ?? null,
    runId: input.runId ?? known?.runId ?? null,
  });
}
