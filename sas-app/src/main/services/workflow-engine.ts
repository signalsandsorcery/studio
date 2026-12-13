/**
 * WorkflowEngine — saga/orchestrator for composite tools.
 *
 * Section 9 of docs-ai-planning/ai-orchestration-design.md. Powers
 * compose_scene, play_scene, add_instrument,
 * create_transition. Each composite tool registers a WorkflowDefinition here;
 * the engine handles sequencing, gates, compensation, progress, and timeouts.
 *
 * Execution model (v1): sequential. Steps run in declaration order. A
 * future version may support `dependsOn` arrays for a real DAG.
 */

import type { DomainEvent } from '../../shared/types/domain-events';
import type { OperationResult } from '../../shared/types/tool-registry.types';
import type { Remediation } from '../../shared/types/tool-result';
import { mkRemediation } from './next-steps-engine';

// -----------------------------------------------------------------------------
// Types
// -----------------------------------------------------------------------------

export interface StepResult {
  success: boolean;
  data?: Record<string, unknown>;
  error?: string;
  events?: DomainEvent[];
  /**
   * Optional structured remediation lifted onto the final OperationResult
   * by `finalize()` when this step is the failing step. Steps that gate on
   * a prerequisite the agent can recover from should populate this so the
   * caller (CLI / MCP / chat-plugin) doesn't have to parse free-text.
   */
  remediation?: Remediation;
}

export interface GateResult {
  /** Is the prerequisite met? */
  ready: boolean;
  /** Human-readable reason; used in the failure message if not ready. */
  reason?: string;
  /**
   * If provided, the engine calls this to attempt auto-resolution, then
   * re-checks the gate. If the second check also reports not ready, the
   * step fails with the latest reason.
   */
  autoResolve?: () => Promise<void>;
  /**
   * Hint that this gate is inherently transient (the system is busy, not
   * broken). When the autoResolve+recheck cycle still fails, the workflow
   * engine attaches `remediation.retryable = true` to the step result so
   * the calling agent knows to retry the SAME call once before reporting
   * to the user. Used by `tracksLoaded`, `engineReady`, `graphReady` —
   * never by clarification gates (those need user input, not retry).
   */
  retryable?: boolean;
}

export interface WorkflowContext {
  /** Inputs passed into execute() — immutable for the workflow's lifetime. */
  inputs: Record<string, unknown>;
  /** Results of completed steps, keyed by step id. */
  stepOutputs: Map<string, StepResult>;
  /** Optional job id (when a JobManager job is attached). */
  jobId?: string;
  /** Emit progress during a long-running step. */
  emitProgress?: (message: string, percentage: number) => void;
}

export interface WorkflowStep {
  /** Unique within the workflow. */
  id: string;
  /**
   * Optional prerequisite check. If `ready: false`, the engine may call
   * `autoResolve()` once and re-check. Fails the step if still not ready.
   */
  gate?: (ctx: WorkflowContext) => Promise<GateResult>;
  /** Do the work. Must return StepResult. */
  execute: (ctx: WorkflowContext) => Promise<StepResult>;
  /**
   * Called in reverse order on failure for COMPLETED steps when the
   * workflow's onError is 'rollback'. Not called if this step itself failed.
   */
  compensate?: (ctx: WorkflowContext) => Promise<void>;
  /** Step timeout in ms; exceeded → fail with a timeout error. */
  timeoutMs?: number;
}

export type OnErrorStrategy = 'rollback' | 'partial' | 'abort';

export interface WorkflowDefinition {
  id: string;
  name: string;
  steps: WorkflowStep[];
  onError: OnErrorStrategy;
}

export interface ExecuteOptions {
  /** Called after each step transition with {stepId, percentage, message}. */
  onProgress?: (info: { stepId: string; percentage: number; message?: string }) => void;
  jobId?: string;
}

// -----------------------------------------------------------------------------
// Engine
// -----------------------------------------------------------------------------

export class WorkflowEngine {
  /**
   * Execute a workflow. Returns a fully-populated OperationResult with:
   *   - action: workflow.id
   *   - changes.steps: per-step StepResult map
   *   - events: aggregated from every successful step's events
   *   - onError=rollback: changes.failedStep set, changes.compensationErrors (if any)
   *   - onError=partial: changes.succeeded[], changes.failed[]
   */
  async execute(
    workflow: WorkflowDefinition,
    inputs: Record<string, unknown>,
    opts: ExecuteOptions = {}
  ): Promise<OperationResult> {
    const stepOutputs = new Map<string, StepResult>();
    const ctx: WorkflowContext = {
      inputs,
      stepOutputs,
      jobId: opts.jobId,
      emitProgress: (message, percentage) => {
        opts.onProgress?.({ stepId: 'in-progress', percentage, message });
      },
    };

    const totalSteps = workflow.steps.length;
    const completedStepIds: string[] = [];
    const succeeded: string[] = [];
    const failed: Array<{ id: string; error: string }> = [];
    const events: DomainEvent[] = [];

    for (let i = 0; i < workflow.steps.length; i++) {
      const step = workflow.steps[i];
      const percentage = Math.round(((i + 1) / totalSteps) * 100);

      // ---- Gate check ----
      if (step.gate) {
        let gateResult = await step.gate(ctx);
        if (!gateResult.ready && gateResult.autoResolve) {
          try {
            await gateResult.autoResolve();
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const stepResult: StepResult = {
              success: false,
              error: `gate auto-resolve threw: ${msg}`,
            };
            stepOutputs.set(step.id, stepResult);
            failed.push({ id: step.id, error: stepResult.error! });
            if (workflow.onError === 'abort' || workflow.onError === 'rollback') {
              return this.finalize(workflow, stepOutputs, completedStepIds, succeeded, failed, events, step.id);
            }
            continue;
          }
          gateResult = await step.gate(ctx);
        }
        if (!gateResult.ready) {
          const reason = gateResult.reason ?? `gate not ready for step ${step.id}`;
          // Surface the structural `retryable` signal up to the caller so
          // the agent (chat-plugin / sas CLI) doesn't have to pattern-match
          // on free-text error strings to know whether retrying is sensible.
          // Only attach a remediation when the gate flagged itself as
          // retryable — otherwise leave it unset so the existing free-text
          // error remains the only signal (no behavior change).
          const remediation: Remediation | undefined = gateResult.retryable
            ? mkRemediation('engine_unreachable', {
                reason,
                fix: 'The system is busy, not broken. Retry the same call once before reporting to the user.',
                retryable: true,
              })
            : undefined;
          const stepResult: StepResult = {
            success: false,
            error: reason,
            ...(remediation ? { remediation } : {}),
          };
          stepOutputs.set(step.id, stepResult);
          failed.push({ id: step.id, error: stepResult.error! });
          if (workflow.onError === 'abort' || workflow.onError === 'rollback') {
            return this.finalize(workflow, stepOutputs, completedStepIds, succeeded, failed, events, step.id);
          }
          opts.onProgress?.({ stepId: step.id, percentage, message: `skipped: ${reason}` });
          continue;
        }
      }

      // ---- Execute ----
      let stepResult: StepResult;
      try {
        stepResult = await this.runWithTimeout(step, ctx);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        stepResult = { success: false, error: msg };
      }
      stepOutputs.set(step.id, stepResult);

      if (stepResult.success) {
        completedStepIds.push(step.id);
        succeeded.push(step.id);
        if (stepResult.events) events.push(...stepResult.events);
      } else {
        failed.push({ id: step.id, error: stepResult.error ?? 'unknown error' });
        if (workflow.onError === 'abort' || workflow.onError === 'rollback') {
          return this.finalize(workflow, stepOutputs, completedStepIds, succeeded, failed, events, step.id);
        }
        // partial: record and continue
      }

      opts.onProgress?.({ stepId: step.id, percentage });
    }

    // All steps processed (abort/rollback would have returned early)
    return this.finalize(workflow, stepOutputs, completedStepIds, succeeded, failed, events, null);
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private async runWithTimeout(step: WorkflowStep, ctx: WorkflowContext): Promise<StepResult> {
    if (!step.timeoutMs) return step.execute(ctx);

    return new Promise<StepResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`step '${step.id}' timed out after ${step.timeoutMs}ms`));
      }, step.timeoutMs);

      step
        .execute(ctx)
        .then((r) => {
          clearTimeout(timer);
          resolve(r);
        })
        .catch((err) => {
          clearTimeout(timer);
          reject(err);
        });
    });
  }

  private async finalize(
    workflow: WorkflowDefinition,
    stepOutputs: Map<string, StepResult>,
    completedStepIds: string[],
    succeeded: string[],
    failed: Array<{ id: string; error: string }>,
    events: DomainEvent[],
    failedStepId: string | null
  ): Promise<OperationResult> {
    // All-success path
    if (failed.length === 0) {
      return {
        success: true,
        action: workflow.id,
        message: `${workflow.name} completed (${succeeded.length} step${succeeded.length === 1 ? '' : 's'})`,
        changes: { steps: Object.fromEntries(stepOutputs) },
        events,
      };
    }

    // Partial-success path
    if (workflow.onError === 'partial') {
      const totalProcessed = succeeded.length + failed.length;
      return {
        success: false,
        action: workflow.id,
        message: `${workflow.name}: ${succeeded.length}/${totalProcessed} succeeded (partial)`,
        error: failed.map((f) => `${f.id}: ${f.error}`).join('; '),
        changes: {
          succeeded,
          failed,
          steps: Object.fromEntries(stepOutputs),
        },
        events,
      };
    }

    // Failure path — run compensation if requested.
    //
    // Compensation order (reverse):
    //   1. The failing step itself (if it has a compensate hook). Its
    //      step result may carry partial state — e.g. create_tracks that
    //      created N-1 tracks then errored on the Nth — and the step's
    //      compensate is responsible for cleaning that partial state.
    //   2. Every previously-completed step, newest first.
    //
    // Any single compensate throwing does NOT block the rest; errors are
    // collected into compensationErrors.
    const compensationErrors: Array<{ id: string; error: string }> = [];
    if (workflow.onError === 'rollback') {
      const toCompensate = [...completedStepIds];
      if (failedStepId && !toCompensate.includes(failedStepId)) {
        toCompensate.push(failedStepId);
      }
      const reversed = [...toCompensate].reverse();
      const ctx: WorkflowContext = {
        inputs: {},
        stepOutputs,
      };
      for (const id of reversed) {
        const step = workflow.steps.find((s) => s.id === id);
        if (!step?.compensate) continue;
        try {
          await step.compensate(ctx);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          compensationErrors.push({ id, error: msg });
        }
      }
    }

    const failureError = failed.map((f) => `${f.id}: ${f.error}`).join('; ');
    // Lift the failing step's remediation envelope (if any) onto the final
    // OperationResult — agents read remediation, not free-text.
    const failingStepRemediation =
      failedStepId != null ? stepOutputs.get(failedStepId)?.remediation : undefined;
    return {
      success: false,
      action: workflow.id,
      message: `${workflow.name} failed at step '${failedStepId}'`,
      error: failureError,
      changes: {
        failedStep: failedStepId,
        succeeded,
        failed,
        steps: Object.fromEntries(stepOutputs),
        ...(compensationErrors.length > 0 ? { compensationErrors } : {}),
      },
      ...(failingStepRemediation ? { remediation: failingStepRemediation } : {}),
      // Events from successful-then-rolled-back steps would be misleading;
      // don't emit them. (Caller can still see them via changes.steps if
      // needed for debug.)
      events: workflow.onError === 'rollback' ? [] : events,
    };
  }
}
