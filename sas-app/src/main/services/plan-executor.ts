/**
 * Plan executor — runs a validated Plan's steps idempotently against
 * the ToolRegistry, with checkpoint-based rollback.
 *
 * The contract:
 *   1. Pre-flight: optional auto-checkpoint (`rollback.strategy ===
 *      'checkpoint_undo'`).
 *   2. Run steps in order. Each step's `inputs` are resolved by
 *      substituting `${steps.<id>.outputs.<key>}` placeholders against
 *      prior steps' captured outputs.
 *   3. On step success: record outputs, mark `status: 'completed'`,
 *      continue.
 *   4. On step failure: per the plan's strategy:
 *        - `checkpoint_undo`: restore the auto-checkpoint, mark plan
 *          failed, return.
 *        - `compensate_per_step`: replay LIFO `compensate` hooks for
 *          previously-completed steps.
 *        - `no_rollback`: stop, return.
 *   5. Idempotency: an interrupted plan can be re-run; steps already
 *      `completed` are skipped (executor reads the prior outputs from
 *      the plan object passed in).
 *
 * The executor calls `ToolRegistry.execute` for every step type EXCEPT
 * the synthetic ones (`scene_revise`, `mix_balance`, `audio_preview`),
 * which get handled inline (or by upcoming Commit C composite tools).
 *
 * Returns the mutated Plan (with `outputs` and `status` populated on
 * each step) plus a `PlanApplyResult` summary.
 */

import type {
  Plan,
  PlanApplyResult,
  PlanStep,
} from '../../shared/types/agent-plan';
import type { OperationResult } from '../../shared/types/tool-registry.types';
import { ToolRegistry } from './tool-registry';
import {
  createCheckpoint,
  restoreCheckpoint,
} from './checkpoint-service';
import { getOrRender } from './audio-preview-service';
import { extractOutputs, resolveInputs } from './plan-step-refs';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ExecutePlanOptions {
  /** Auto-checkpoint name. Defaults to `pre-apply-<plan.id>`. */
  checkpointName?: string;
  /** Skip checkpoint creation. Caller is on the hook for undo. */
  skipCheckpoint?: boolean;
  /** Source label for checkpoint metadata. */
  source?: 'cli' | 'mcp' | 'workflow';
}

export interface ExecutePlanResult {
  ok: true;
  plan: Plan;
  apply: PlanApplyResult;
  /** Aggregated outputs from all steps — handy for reporting. */
  changes: Record<string, unknown>;
}

export interface ExecutePlanError {
  ok: false;
  plan: Plan;
  /** What went wrong. */
  error: string;
  failed_step_id?: string;
  /** Was a checkpoint created and used to roll back? */
  rolled_back_to?: string;
  /** Compensate hooks that fired LIFO (when strategy = compensate_per_step). */
  compensated_steps: Array<{ step_id: string; error?: string }>;
  apply: PlanApplyResult;
}

export type ExecutePlanOutcome = ExecutePlanResult | ExecutePlanError;

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Run a validated plan. Mutates the provided plan object so the caller
 * can inspect step.status / step.outputs after the call.
 *
 * Idempotent: steps already `'completed'` are skipped (their outputs
 * are reused). This lets a partially-failed plan be re-run after the
 * agent fixes the failing step.
 */
export async function executePlan(
  plan: Plan,
  opts: ExecutePlanOptions = {}
): Promise<ExecutePlanOutcome> {
  const registry = ToolRegistry.getInstance();
  const compensated: Array<{ step_id: string; error?: string }> = [];
  let checkpointName: string | undefined;

  // ── Pre-flight checkpoint (when strategy says so) ─────────────────────
  if (
    plan.rollback.strategy === 'checkpoint_undo' &&
    !opts.skipCheckpoint &&
    !plan.rollback.checkpoint
  ) {
    const name = opts.checkpointName ?? `pre-apply-${plan.id}`;
    const ckpt = await createCheckpoint({
      name,
      createdBy:
        opts.source === 'cli'
          ? 'cli'
          : opts.source === 'mcp'
            ? 'mcp'
            : 'auto-pre-apply',
      sourcePlanId: plan.id,
      notes: `Auto-checkpoint before applying plan: ${plan.intent}`,
    });
    if (ckpt.ok) {
      checkpointName = ckpt.checkpoint.name;
      plan.rollback.checkpoint = checkpointName;
    } else {
      // Don't block apply on checkpoint failure for non-strict callers,
      // but warn loudly via the apply result.
      console.warn(
        `[plan-executor] Checkpoint creation failed (${ckpt.code}): ${ckpt.error}. Proceeding without rollback safety net.`
      );
    }
  }

  // ── Execute steps in order ────────────────────────────────────────────
  let failedStepId: string | undefined;
  let failureMessage: string | undefined;
  const aggregateChanges: Record<string, unknown> = {};

  for (let i = 0; i < plan.steps.length; i++) {
    const step = plan.steps[i];
    if (step.status === 'completed') {
      // Already-applied step (idempotent re-run); reuse outputs.
      continue;
    }

    step.status = 'in_progress';
    delete step.error;

    let resolvedInputs: Record<string, unknown>;
    try {
      resolvedInputs = resolveInputs(step.inputs ?? {}, plan);
    } catch (err) {
      step.status = 'failed';
      step.error = err instanceof Error ? err.message : String(err);
      failedStepId = step.id;
      failureMessage = step.error;
      break;
    }

    const result = await dispatchStep(step, resolvedInputs, registry);
    if (!result.success) {
      step.status = 'failed';
      step.error = result.error ?? result.message ?? 'unknown step failure';
      failedStepId = step.id;
      failureMessage = step.error;
      break;
    }

    step.outputs = extractOutputs(result, step.type);
    step.status = 'completed';
    if (result.changes) {
      // Aggregate per-step changes under the step id for reporting.
      aggregateChanges[step.id] = result.changes;
    }
  }

  const completedCount = plan.steps.filter((s) => s.status === 'completed').length;
  const apply: PlanApplyResult = {
    plan_id: plan.id,
    type: plan.type,
    ...(checkpointName ? { checkpoint: checkpointName } : {}),
    applied_steps: completedCount,
    total_steps: plan.steps.length,
  };

  // ── Failure path ──────────────────────────────────────────────────────
  if (failedStepId) {
    let rolledBackTo: string | undefined;

    if (
      plan.rollback.strategy === 'checkpoint_undo' &&
      checkpointName
    ) {
      const restoreResult = await restoreCheckpoint(checkpointName);
      if (restoreResult.ok) {
        rolledBackTo = checkpointName;
      } else {
        console.warn(
          `[plan-executor] Rollback to '${checkpointName}' failed: ${restoreResult.error}`
        );
      }
    } else if (plan.rollback.strategy === 'compensate_per_step') {
      // Reverse the completed steps and run their compensate hooks.
      const completedDesc = plan.steps
        .filter((s) => s.status === 'completed' && s.compensate)
        .reverse();
      for (const s of completedDesc) {
        if (!s.compensate) continue;
        try {
          const compArgs = resolveInputs(s.compensate.args, plan);
          const r = await registry.execute(s.compensate.tool, compArgs, {
            provenance: 'system',
          });
          compensated.push({
            step_id: s.id,
            ...(r.success ? {} : { error: r.error ?? r.message ?? 'unknown' }),
          });
          s.status = 'compensated';
        } catch (err) {
          compensated.push({
            step_id: s.id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    apply.compensated_steps = compensated;
    return {
      ok: false,
      plan,
      error: failureMessage ?? 'unknown failure',
      failed_step_id: failedStepId,
      ...(rolledBackTo ? { rolled_back_to: rolledBackTo } : {}),
      compensated_steps: compensated,
      apply,
    };
  }

  return {
    ok: true,
    plan,
    apply,
    changes: aggregateChanges,
  };
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

/**
 * Run a single plan step. Most types route to ToolRegistry; synthetic
 * types are handled inline.
 */
async function dispatchStep(
  step: PlanStep,
  inputs: Record<string, unknown>,
  registry: ToolRegistry
): Promise<OperationResult> {
  switch (step.type) {
    case 'audio_preview': {
      const r = await getOrRender(inputs as Parameters<typeof getOrRender>[0]);
      if (!r.ok) {
        return {
          success: false,
          action: 'audio_preview',
          message: r.error,
          error: r.error,
        };
      }
      return {
        success: true,
        action: 'audio_preview',
        message: r.preview.summary,
        changes: { audio: r.preview },
      };
    }

    case 'scene_revise':
    case 'mix_balance':
      // No plan is made with these (plan-create.ts); one written by hand is told what to call instead.
      return {
        success: false,
        action: step.type,
        message: step.type === 'scene_revise'
          ? 'A plan has no step that revises a whole scene: use revise_scene, or one dsl_generate_midi step for each track.'
          : 'There is no automatic mix balance: use dsl_track_volume and dsl_track_pan steps.',
        error: `${step.type}_not_available`,
      };

    default:
      return registry.execute(step.type, inputs, { provenance: 'system' });
  }
}
