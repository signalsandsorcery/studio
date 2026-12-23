/**
 * J4 (S-871; Steve, D-684: port everything left to the core): `sas_apply_plan` on a project of the engine core (D-499 headless: the CLI's `sas apply`, MCP, chat).
 *
 * The legacy tool takes a music-DB checkpoint and runs services/plan-executor.ts. On core:
 *   - the plan is validated by the core validator (core-planning-read-handlers.ts `validateCorePlan`, the same one
 *     sas_validate_plan answers with), so an invalid plan is refused at once with the same issues; `dryRun` answers
 *     that validation and runs nothing;
 *   - the steps run in order through `ToolRegistry.execute`, nested in this call, so each step routes to its core
 *     handler (or refuses in its own words) and every intent the plan submits carries the call's ONE D26 group: the
 *     whole plan is ONE undo step (D-679: undo only, no checkpoints). A step that answers a job is waited for, so the
 *     next step sees what it made. `${steps.<id>.outputs.<key>}` references resolve as on legacy (plan-step-refs.ts);
 *   - the run is one core workflow job (`startCoreWorkflow`: the original session guard, monotonic cancellation,
 *     mutation evidence), as revise_track's is;
 *   - rollback: `checkpoint_undo` (the default) undoes the plan's step with `intent.undo` when a step fails. It undoes a
 *     step only when every seq of the undo stack's top step is one this plan wrote (read with `intent.history`), so a
 *     change made meanwhile by someone else is never undone; otherwise the applied steps are kept and named, and the
 *     reply says why. When someone else's change splits the plan into two undo steps and the newer one is the plan's
 *     own, that one is undone and the rollback stops at theirs: the reply says "partly rolled back", marks the undone
 *     steps pending (`rolledBackSteps`) and names only the truly kept ones in `keptSteps` (#139 M1). `no_rollback` keeps them (user_undo reverts them as one step). `compensate_per_step` stays
 *     refused in words (validation). `checkpointName` / `skipCheckpoint` have nothing to act on and are reported as
 *     ignored.
 * Files imported into the package and panel bookkeeping (data values that are not undo steps) are not part of the
 * undo, on rollback as on user_undo. Nothing here reads the music DB or calls the legacy engine (D-452, D-488).
 */

import type { OperationResult } from '../../../shared/types/tool-registry.types';
import type { Plan, PlanApplyResult, PlanStep } from '../../../shared/types/agent-plan';
import { startCoreWorkflow, type CoreWorkflowControl } from '../../services/core-workflow-job';
import { knobsLanded } from '../../services/core-step-labels';
import { currentCoreWrite, stepCore } from '../../services/core-write-context';
import { coreIntentClient } from '../../services/core-intents';
import { inCoreWriteLane } from '../../services/core-intent-inflight';
import { extractOutputs, resolveInputs } from '../../services/plan-step-refs';
import { CORE_PLAN_CHECKPOINT_UNDO_NOTE, validateCorePlan, type CorePlanningMetadata } from './core-planning-read-handlers';

type Params = Record<string, unknown>;

const ACTION = 'sas_apply_plan';
/** A step that answers a job is waited for at most this long (the plan then fails at that step). */
export const PLAN_STEP_JOB_TIMEOUT_MS = 10 * 60_000;
/** A rollback undoes at most this many undo steps of the plan's (a plan split by someone else's writes). */
const ROLLBACK_STEPS_MAX = 16;

/** What the reply says about undo on core (in place of the legacy checkpoint). */
export const CORE_PLAN_UNDO = {
  tool: 'user_undo',
  steps: 1,
  note: 'Projects made with the new engine keep no history checkpoints; the applied plan is one undo step (user_undo reverts every step at once).',
} as const;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isOperationResult(v: unknown): v is OperationResult {
  return isRecord(v) && typeof v.success === 'boolean';
}

/** A step's result; a step that answered a running job is waited for and answers the job's result. */
async function settle(result: OperationResult, control: CoreWorkflowControl): Promise<OperationResult> {
  const changes = isRecord(result.changes) ? result.changes : {};
  const jobId = typeof changes.jobId === 'string' ? changes.jobId : null;
  if (!result.success || !jobId || (changes.status !== 'running' && changes.status !== 'queued')) return result;
  const { JobManager } = await import('../../services/job-manager');
  let job;
  try {
    job = await JobManager.getInstance().waitForCompletion(jobId, PLAN_STEP_JOB_TIMEOUT_MS);
  } catch (err: unknown) {
    return { success: false, action: result.action, message: `its job ${jobId} did not finish: ${errText(err)}`, error: 'step_job_unfinished' };
  }
  control.check();
  if (job.status === 'completed') return isOperationResult(job.result) ? job.result : { ...result, changes: { ...changes, status: 'completed' } };
  const inner = isOperationResult(job.result) ? job.result : null;
  return { success: false, action: result.action, message: job.error ?? inner?.message ?? `its job ${jobId} ${job.status}`, error: inner?.error ?? job.error ?? `step_job_${job.status}` };
}

async function runStep(step: PlanStep, inputs: Params, control: CoreWorkflowControl): Promise<OperationResult> {
  const { ToolRegistry } = await import('../../services/tool-registry');
  control.check();
  // nested in this call: the step inherits the caller's provenance, actor and the plan's ONE write context (D26 group)
  const r = await ToolRegistry.getInstance().execute(step.type, inputs);
  control.check();
  return settle(r, control);
}

export interface CorePlanRollback {
  /** How many undo steps were undone (0: nothing undone). */
  undoneSteps: number;
  /** True when every change the plan wrote was undone. */
  complete: boolean;
  /** #139 M1: the seqs the undone undo steps held (so the reply names which plan steps were really undone). */
  undoneSeqs: number[];
  /** Why the rollback stopped early (absent when it completed, or when there was nothing to undo). */
  reason?: string;
}

/**
 * Undo the plan's own undo step(s): only while the stack's top step holds nothing but seqs this plan wrote. Never undoes
 * a change someone else made meanwhile.
 */
export async function rollbackCorePlan(planSeqs: readonly number[]): Promise<CorePlanRollback> {
  const ours = new Set(planSeqs);
  const undoneSeqs: number[] = [];
  if (ours.size === 0) return { undoneSteps: 0, complete: true, undoneSeqs };
  let undone = 0;
  const stop = (reason: string): CorePlanRollback => ({ undoneSteps: undone, complete: false, undoneSeqs, reason });
  for (let i = 0; i < ROLLBACK_STEPS_MAX && ours.size > 0; i++) {
    const h = await inCoreWriteLane(() => coreIntentClient().history(1));
    if (!h.ok) return stop(`the undo history could not be read: ${h.error}`);
    const top = h.data.undo[0];
    if (!top) return stop('the undo history holds none of the plan\'s changes');
    if (top.seqs === null) return stop('the newest undo step is too large to check');
    if (!top.seqs.every((s) => ours.has(s))) return stop('another change was made after the plan\'s; it was not undone');
    const { seq, openEpoch } = h.data;
    const r = await stepCore(true, openEpoch === undefined ? undefined : { seq, openEpoch, redo: false });
    if (!r.ok) return stop(`the undo was refused: ${r.error}`);
    for (const s of new Set([...r.data.steps, ...top.seqs])) {
      if (ours.delete(s)) undoneSeqs.push(s);
    }
    undone++;
  }
  return ours.size === 0 ? { undoneSteps: undone, complete: true, undoneSeqs } : stop(`more than ${ROLLBACK_STEPS_MAX} undo steps`);
}

function dependsOnOf(params: Params): string[] | undefined | null {
  const raw = params.dependsOn;
  if (raw === undefined) return undefined;
  return Array.isArray(raw) && raw.every((d) => typeof d === 'string' && d.trim() !== '') ? (raw as string[]) : null;
}

export async function corePlanApply(params: Params, metadata?: CorePlanningMetadata): Promise<OperationResult> {
  const raw = params.plan;
  if (!isRecord(raw)) return { success: false, action: ACTION, message: 'sas_apply_plan requires plan', error: 'missing_fields', changes: { missing: ['plan'] } };
  const validation = await validateCorePlan(raw, metadata);
  if (!validation) return { success: false, action: ACTION, message: 'Registry capability metadata is unavailable.', error: 'capability_unavailable' };
  if (params.dryRun === true) {
    return { success: true, action: ACTION, message: `[dry-run] ${validation.valid ? 'Plan would apply' : 'Plan has errors'}`, changes: { validation, dryRun: true } };
  }
  if (!validation.valid) {
    return {
      success: false,
      action: ACTION,
      message: `Cannot apply: plan has ${validation.errors.length} validation error(s)`,
      error: 'plan_validation_failed',
      suggestion: validation.errors[0]?.message ?? 'See validation.errors for details',
      changes: { validation },
    };
  }
  const dependsOn = dependsOnOf(params);
  if (dependsOn === null) return { success: false, action: ACTION, message: 'dependsOn must be an array of job ids', error: 'invalid_dependency' };
  // the caller's object is never changed (the reply carries the run's copy)
  const plan = JSON.parse(JSON.stringify(raw)) as Plan;
  const ignored: Params = params.checkpointName !== undefined || params.skipCheckpoint === true ? { checkpointIgnored: 'no history checkpoints on projects made with the new engine; the plan is one undo step (user_undo)' } : {};
  const strategy = plan.rollback.strategy;
  return startCoreWorkflow(ACTION, dependsOn, async (control): Promise<OperationResult> => {
    const total = plan.steps.length;
    const perStep: Params = {};
    /** #139 M1: the seqs each applied step's intents got (a slice of the plan's write context). */
    const stepSeqs = new Map<string, number[]>();
    let failed: { id: string; error: string } | null = null;
    for (let i = 0; i < total; i++) {
      const step = plan.steps[i]!;
      if (step.status === 'completed') continue;
      step.status = 'in_progress';
      delete step.error;
      control.progress(Math.round((i / Math.max(total, 1)) * 95), `Step ${i + 1}/${total}: ${step.type}`);
      let result: OperationResult;
      const seqsBefore = currentCoreWrite()?.seqs.length ?? 0;
      try {
        result = await runStep(step, resolveInputs(step.inputs ?? {}, plan), control);
      } catch (err: unknown) {
        result = { success: false, action: step.type, message: errText(err), error: errText(err) };
      }
      if (!result.success) {
        step.status = 'failed';
        step.error = result.error ?? result.message ?? 'unknown step failure';
        failed = { id: step.id, error: step.error };
        break;
      }
      step.outputs = extractOutputs(result, step.type);
      step.status = 'completed';
      stepSeqs.set(step.id, (currentCoreWrite()?.seqs ?? []).slice(seqsBefore));
      if (result.changes) perStep[step.id] = result.changes;
    }
    const apply: PlanApplyResult = { plan_id: plan.id, type: plan.type, applied_steps: plan.steps.filter((s) => s.status === 'completed').length, total_steps: total };
    if (!failed) {
      control.progress(100, 'Plan applied');
      return {
        success: true,
        action: ACTION,
        message: `Applied ${apply.applied_steps}/${total} steps as one undo step`,
        changes: { plan, apply, perStep, undo: CORE_PLAN_UNDO, ...ignored },
      };
    }
    const group = currentCoreWrite()?.group;
    if (group !== undefined) await knobsLanded(group);
    const planSeqs = [...(currentCoreWrite()?.seqs ?? [])];
    const applied = plan.steps.filter((s) => s.status === 'completed').map((s) => s.id);
    if (strategy !== 'checkpoint_undo') {
      return {
        success: false,
        action: ACTION,
        message: `Apply failed at step '${failed.id}': ${failed.error}${applied.length > 0 ? ` (no rollback: ${applied.length} applied step(s) kept; user_undo reverts them as one step)` : ''}`,
        error: 'plan_step_failed',
        changes: { plan, apply, perStep, failed_step_id: failed.id, rolledBack: false, keptSteps: applied, undo: CORE_PLAN_UNDO, ...ignored },
      };
    }
    let rollback: CorePlanRollback;
    try {
      rollback = await rollbackCorePlan(planSeqs);
    } catch (err: unknown) {
      rollback = { undoneSteps: 0, complete: false, undoneSeqs: [], reason: errText(err) };
    }
    if (rollback.complete) for (const s of plan.steps) if (s.status === 'completed') s.status = 'pending';
    // #139 M1: a rollback stopped by someone else's change may still have undone the plan's newer steps; a step is
    // rolled back when it wrote and every seq it wrote was undone, the others stay applied (and are named as kept)
    const undoneSeqs = new Set(rollback.undoneSeqs);
    const rolledBackSteps = rollback.complete
      ? []
      : applied.filter((id) => {
        const seqs = stepSeqs.get(id) ?? [];
        return seqs.length > 0 && seqs.every((q) => undoneSeqs.has(q));
      });
    const keptSteps = applied.filter((id) => !rolledBackSteps.includes(id));
    for (const s of plan.steps) if (rolledBackSteps.includes(s.id)) s.status = 'pending';
    const tail = rollback.complete
      ? rollback.undoneSteps > 0 ? ' — rolled back (the plan\'s undo step was undone)' : ''
      : rolledBackSteps.length > 0
        ? ` — partly rolled back: ${rolledBackSteps.join(', ')} undone; ${keptSteps.length} applied step(s) kept (${keptSteps.join(', ')}) because ${rollback.reason ?? 'unknown'}`
        : ` — NOT rolled back: ${rollback.reason ?? 'unknown'}; ${applied.length} applied step(s) kept (${applied.join(', ')})`;
    return {
      success: false,
      action: ACTION,
      message: `Apply failed at step '${failed.id}': ${failed.error}${tail}`,
      error: 'plan_step_failed',
      changes: { plan, apply, perStep, failed_step_id: failed.id, rolledBack: rollback.complete && rollback.undoneSteps > 0, rollback, rollbackNote: CORE_PLAN_CHECKPOINT_UNDO_NOTE, ...(rollback.complete ? {} : { keptSteps, ...(rolledBackSteps.length > 0 ? { partlyRolledBack: true, rolledBackSteps } : {}) }), ...ignored },
    };
  });
}

export const CORE_PLAN_APPLY_HANDLERS = {
  sas_apply_plan: corePlanApply,
};
