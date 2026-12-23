/**
 * async-job-helper — uniform contract for tool handlers that produce a jobId.
 *
 * Wraps a long-running workflow with a JobManager-backed job so that:
 *  - the API handler returns immediately with `{ jobId, status: 'running' | 'queued' }`
 *  - the agent sees a `suggestion` block telling it the operation is async
 *    and which downstream tools must wait
 *  - the agent sees structured `nextSteps` advertising both BLOCKING
 *    (wait_for_job) and NON-BLOCKING (get_job_status) progress checks
 *  - the workflow runs in the background and pushes progress + final
 *    result into JobManager
 *  - **post-completion** follow-up commands declared via
 *    `postCompletionNextSteps` are attached to the terminal payload (or
 *    derived from the next-steps-engine REGISTRY by default)
 *  - jobs with `dependsOn: string[]` queue behind their dependencies and
 *    receive `resolvedDependencies` (each dep's `result.changes`) merged
 *    into their `metadata` before the workflow runs
 *
 * Usage:
 *
 *   async handler(params) {
 *     // ...sync gates (project bound, validation, etc.)...
 *     return startAsyncJob({
 *       toolName: 'compose_scene',
 *       metadata: { projectId, sceneId },
 *       etaSeconds: { min: 30, max: 90 },
 *       blockingDownstream: ['play_scene'],
 *       resultLabel: 'composed scene',
 *       dependsOn: params.dependsOn as string[] | undefined,
 *       postCompletionNextSteps: (facts) => [...], // optional override
 *     }, async (reportProgress, resolvedDeps) => {
 *       reportProgress(10, 'Planning...');
 *       const effectiveSceneId = params.sceneId
 *         ?? Object.values(resolvedDeps)[0]?.sceneId;
 *       const result = await runComposeScene({ ...params, sceneId: effectiveSceneId });
 *       return result.ok ? { ok: true, data: result } : { ok: false, error: result.message };
 *     });
 *   }
 */

import { AsyncLocalStorage } from 'async_hooks';
import type { OperationResult } from '../../shared/types/tool-registry.types';
import type { NextStep, Remediation } from '../../shared/types/tool-result';
import { JobManager } from './job-manager';
import { suggestNextStepsFor } from './next-steps-engine';

/**
 * AsyncLocalStorage that carries the active jobId through a workflow's
 * promise chain. Plugins (and any helper called transitively from a
 * workflow) can call `reportProgressForCurrentJob(...)` to drive the
 * outer job's progress bar without knowing the jobId explicitly.
 */
const jobContextStorage = new AsyncLocalStorage<{ jobId: string }>();

/**
 * Plugin-facing helper: drive the outer job's progress bar. Resolves the
 * current jobId from AsyncLocalStorage; no-ops when not running inside a
 * job workflow (so tests / one-off plugin calls don't crash).
 */
export function reportProgressForCurrentJob(
  percent: number,
  message?: string,
): void {
  const ctx = jobContextStorage.getStore();
  if (!ctx) return;
  JobManager.getInstance().updateProgress(ctx.jobId, percent, message);
}

/** Return the active jobId, or undefined if not inside a job workflow. */
export function getCurrentJobId(): string | undefined {
  return jobContextStorage.getStore()?.jobId;
}

export function runInAsyncJobContext<T>(jobId: string, work: () => T): T {
  return jobContextStorage.run({ jobId }, work);
}

export interface AsyncJobOptions {
  /** Tool name (also used as the JobManager operation label). */
  toolName: string;
  /**
   * Correlation hints. Always include `projectId` when bound; include
   * `sceneId` when scene-scoped. Downstream gates filter by these.
   */
  metadata: Record<string, unknown>;
  /** Typical wall-clock range, surfaced to the agent in the suggestion text. */
  etaSeconds: { min: number; max: number };
  /**
   * Tools the agent MUST NOT call until this job reports
   * status='completed'. Surfaced in the suggestion so the agent knows
   * what to defer. Empty array = no specific downstream warnings.
   */
  blockingDownstream: string[];
  /**
   * Human-readable label for the unit of work, e.g. "composed scene" or
   * "instrument". Used in messages and suggestions. Defaults to toolName.
   */
  resultLabel?: string;
  /**
   * JobIds this work depends on. The job stays in 'queued' state until
   * every dep reaches `completed`. On any dep failure, the job auto-fails
   * with a cascade reason. The workflow's `resolvedDependencies` argument
   * carries each dep's `result.changes` when it runs.
   */
  dependsOn?: string[];
  /**
   * Builds the post-completion follow-up steps the agent should consider
   * after this job terminates successfully. `facts` is the workflow's
   * result `changes` (or the full result if no `changes` field).
   *
   * Default: when omitted, the helper falls back to
   * `suggestNextStepsFor(toolName, facts, {})` from the next-steps-engine
   * REGISTRY — so tools with a registry entry need ZERO new code here.
   */
  postCompletionNextSteps?: (facts: Record<string, unknown>) => NextStep[];
}

export type WorkflowOutcome<T> =
  | { ok: true; data: T }
  | {
      ok: false;
      error: string;
      /**
       * Typed remediation lifted from a downstream tool's failure envelope.
       * Preserved through `wait_for_job` so the agent gets the same
       * `mkRemediation(...)`-shaped recovery hint it would have seen from
       * a synchronous failure (prerequisiteChain, category, fix).
       */
      remediation?: Remediation;
      data?: T;
    };

/**
 * Standard three-entry nextSteps block. Exported so individual tool
 * handlers can compose it into custom envelopes (e.g. when reporting
 * partial sync results before kicking off the async part).
 */
export function progressNextSteps(jobId: string): NextStep[] {
  return [
    {
      description: 'Block until the operation completes (recommended before reading its output)',
      cli: `sas run wait_for_job -p jobId=${jobId}`,
      mcp: { tool: 'wait_for_job', args: { jobId } },
      priority: 'primary',
    },
    {
      description: 'Peek at progress without blocking (returns immediately)',
      cli: `sas run get_job_status -p jobId=${jobId}`,
      mcp: { tool: 'get_job_status', args: { jobId } },
      priority: 'secondary',
    },
    {
      description: 'See all running jobs (useful if a jobId got lost)',
      cli: 'sas run list_jobs -p status=running',
      mcp: { tool: 'list_jobs', args: { status: 'running' } },
      priority: 'secondary',
    },
  ];
}

/**
 * Compose the standard suggestion text. Tools can override this if they
 * have tool-specific guidance to add — but the default already covers the
 * 80% case.
 */
export function progressSuggestion(opts: {
  toolName: string;
  etaSeconds: { min: number; max: number };
  blockingDownstream: string[];
  resultLabel?: string;
  dependsOn?: string[];
}): string {
  const label = opts.resultLabel ?? opts.toolName;
  const blockClause =
    opts.blockingDownstream.length > 0
      ? ` DO NOT call ${opts.blockingDownstream.join(' / ')} until the job reaches status='completed'.`
      : '';
  const depsClause =
    opts.dependsOn && opts.dependsOn.length > 0
      ? ` Queued behind ${opts.dependsOn.join(', ')} — will start automatically when those complete.`
      : '';
  return (
    `${opts.toolName} runs async (typically ${opts.etaSeconds.min}-${opts.etaSeconds.max}s). ` +
    `The ${label} is being built in the background; partial DB state (scene + track shells) may exist almost immediately, but content like MIDI / audio populates over the job's lifetime. ` +
    `Use the nextSteps below to either block (wait_for_job) or peek at progress (get_job_status).${blockClause}${depsClause}`
  );
}

/**
 * Extract the "facts" object from a workflow's terminal data. Most tools
 * return either `{ changes: {...} }` (OperationResult-shaped) or a flat
 * object. We surface `changes` if present, otherwise the whole data.
 */
function factsFrom(data: unknown): Record<string, unknown> {
  if (data && typeof data === 'object') {
    const maybeChanges = (data as { changes?: unknown }).changes;
    if (maybeChanges && typeof maybeChanges === 'object') {
      return maybeChanges as Record<string, unknown>;
    }
    return data as Record<string, unknown>;
  }
  return {};
}

/**
 * Kick off a background workflow and return the standard
 * "operation queued" envelope immediately.
 *
 * The `workflow` callback receives:
 *   1. `reportProgress(pct, message?)` — push status to JobManager
 *   2. `resolvedDependencies` — map of depJobId → that dep's result.changes
 *
 * When the workflow returns:
 *   - `{ ok: true, data }` → JobManager.completeWithNextSteps(jobId, data, steps)
 *   - `{ ok: false, error }` → JobManager.fail(jobId, error)
 * Thrown errors are caught and converted to fail() automatically.
 *
 * When `dependsOn` is set, the immediate envelope reports
 * `status: 'queued'` instead of `'running'`, and the workflow does not
 * start until all dependencies complete (or one fails — then cascade).
 */
export function startAsyncJob<T>(
  opts: AsyncJobOptions,
  workflow: (
    reportProgress: (pct: number, message?: string) => void,
    resolvedDependencies: Record<string, Record<string, unknown>>,
  ) => Promise<WorkflowOutcome<T>>,
): OperationResult {
  const jobMgr = JobManager.getInstance();
  const hasDeps = !!(opts.dependsOn && opts.dependsOn.length > 0);

  let jobId: string;
  try {
    jobId = jobMgr.createJob({
      operation: opts.toolName,
      metadata: opts.metadata,
      dependsOn: hasDeps ? opts.dependsOn : undefined,
    });
  } catch (err) {
    return {
      success: false,
      action: opts.toolName,
      message: `${opts.toolName}: ${err instanceof Error ? err.message : String(err)}`,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  if (!hasDeps) {
    jobMgr.updateProgress(jobId, 0, `Starting ${opts.toolName}…`);
  }

  const reportProgress = (pct: number, message?: string): void => {
    jobMgr.updateProgress(jobId, pct, message);
  };

  jobMgr.enqueueWorkflow(jobId, async (resolvedDeps) => {
    // Run the workflow inside the AsyncLocalStorage context so
    // plugins / helpers down the call stack can call
    // `reportProgressForCurrentJob(...)` without knowing the jobId.
    await jobContextStorage.run({ jobId }, async () => {
      const { enginesEnded } = await import('./engine-gone');
      const engine = enginesEnded();
      /** What failed when the engine ended under it is only a consequence ("Request timeout: …"): the reason is told. */
      const reason = (error: string): string => {
        if (enginesEnded() === engine || error.startsWith('CANCELLED')) return error;
        console.warn(`[AsyncJob] ${opts.toolName} was cut off by the end of the audio engine: ${error}`);
        return 'The audio engine stopped before this was done. Please try again.';
      };
      try {
        jobMgr.updateProgress(jobId, 0, `Starting ${opts.toolName}…`);
        const outcome = await workflow(reportProgress, resolvedDeps);
        if (outcome.ok) {
          const facts = factsFrom(outcome.data);
          const steps =
            opts.postCompletionNextSteps?.(facts) ??
            suggestNextStepsFor(opts.toolName, facts, {}) ??
            [];
          jobMgr.completeWithNextSteps(jobId, outcome.data, steps);
        } else {
          jobMgr.fail(jobId, reason(outcome.error), outcome.remediation, outcome.data);
        }
      } catch (err) {
        jobMgr.fail(jobId, reason(err instanceof Error ? err.message : String(err)));
      }
    });
  });

  return {
    success: true,
    action: opts.toolName,
    message: `${opts.toolName} ${hasDeps ? 'queued' : 'started'} — running async. jobId=${jobId}`,
    changes: {
      jobId,
      status: hasDeps ? 'queued' : 'running',
      operation: opts.toolName,
      ...(hasDeps ? { dependsOn: [...opts.dependsOn!] } : {}),
    },
    suggestion: progressSuggestion({
      toolName: opts.toolName,
      etaSeconds: opts.etaSeconds,
      blockingDownstream: opts.blockingDownstream,
      resultLabel: opts.resultLabel,
      dependsOn: opts.dependsOn,
    }),
    nextSteps: progressNextSteps(jobId),
  };
}
