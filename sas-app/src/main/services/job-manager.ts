/**
 * JobManager - In-memory tracking for long-running operations
 *
 * Used by the API server for async operations like MIDI generation,
 * bulk-add, and renders. Jobs can be polled or streamed via SSE.
 *
 * v2 adds:
 *  - `dependsOn: string[]` queueing — a job stays in 'queued' state until
 *    every dependency reaches `completed`. If any dependency fails or is
 *    cancelled, the dependent job auto-fails (cascade).
 *  - `terminalNextSteps?: NextStep[]` — post-completion follow-up commands
 *    populated at completion time, surfaced by `wait_for_job` /
 *    `get_job_status` so the agent knows what to run next.
 *  - Metadata enrichment — when a job's dependencies complete, the
 *    dependent job's `metadata.resolvedDependencies` is populated with each
 *    dep's `result.changes`, so the handler can read e.g.
 *    `metadata.resolvedDependencies['<depJobId>'].sceneId`.
 */

import { randomUUID } from 'crypto';
import type { NextStep, Remediation } from '../../shared/types/tool-result';
import { generationStopped, withGenerationSignal } from './generations';

export type JobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface JobState {
  id: string;
  operation: string;
  status: JobStatus;
  progress?: number;
  progressMessage?: string;
  result?: unknown;
  error?: string;
  startedAt: string;
  completedAt?: string;
  /**
   * Free-form correlation hints — e.g. `{ projectId, sceneId, tool }` so
   * downstream code (renderers, gates) can find "the make_beat job for
   * scene X" without scanning every job's `operation` string.
   *
   * When this job has unresolved `dependsOn`, the resolver fills
   * `metadata.resolvedDependencies[depJobId] = depResult.changes` before
   * the workflow runs.
   */
  metadata?: Record<string, unknown>;
  /**
   * JobIds this one waits on. Job stays in 'queued' until every dep
   * reaches `completed`. If any dep reaches `failed` or `cancelled`, this
   * job auto-fails with a cascade reason.
   */
  dependsOn?: string[];
  /**
   * Suggested follow-up commands once the job terminates. Populated by
   * `completeWithNextSteps(...)`. Surfaced by `wait_for_job` and
   * `get_job_status` for terminal jobs only.
   */
  terminalNextSteps?: NextStep[];
  /**
   * Typed remediation lifted from a downstream tool's failure envelope —
   * populated on failed jobs so `wait_for_job` can surface the same
   * `prerequisiteChain` / category / fix the agent would have seen from a
   * synchronous failure. Empty on completed jobs.
   */
  remediation?: Remediation;
}

export type JobEventListener = (job: JobState) => void;

export interface CreateJobOptions {
  operation: string;
  /** Opt-in core workflows cannot leave a terminal state. */
  terminalPolicy?: 'monotonic';
  metadata?: Record<string, unknown>;
  dependsOn?: string[];
}

/**
 * Workflow callback shape. Receives the `resolvedDependencies` map keyed by
 * dep jobId — each value is the dep's `result.changes` (or the dep's
 * full result if it lacks a `changes` field). The workflow is responsible
 * for calling `JobManager.complete()` / `completeWithNextSteps()` /
 * `fail()` to drive the job to terminal state.
 */
export type JobWorkflow = (
  resolvedDependencies: Record<string, Record<string, unknown>>,
) => Promise<void>;

/**
 * Singleton job manager for tracking long-running operations
 */
export class JobManager {
  private jobs: Map<string, JobState> = new Map();
  private monotonic = new Set<string>();
  /** Cuts off what a running job asks of the AI service. */
  private stops = new Map<string, AbortController>();
  private listeners: Set<JobEventListener> = new Set();
  /** Workflows parked until their dependencies complete. */
  private pendingWorkflows: Map<string, JobWorkflow> = new Map();
  private static instance: JobManager | null = null;

  static getInstance(): JobManager {
    if (!JobManager.instance) {
      JobManager.instance = new JobManager();
    }
    return JobManager.instance;
  }

  /**
   * Create a new job and return its ID.
   *
   * Backwards-compat: callers passing `createJob('operation', { ...metadata })`
   * continue to work. New callers should pass the options object form.
   *
   * @throws if any `dependsOn` jobId does not exist in the registry.
   */
  createJob(
    operationOrOpts: string | CreateJobOptions,
    legacyMetadata?: Record<string, unknown>,
  ): string {
    const opts: CreateJobOptions =
      typeof operationOrOpts === 'string'
        ? { operation: operationOrOpts, metadata: legacyMetadata }
        : operationOrOpts;

    if (opts.dependsOn && opts.dependsOn.length > 0) {
      if (opts.dependsOn.some((d) => !d || typeof d !== 'string')) {
        throw new Error('createJob: dependsOn contains empty jobId');
      }
      const missing = opts.dependsOn.filter((d) => !this.jobs.has(d));
      if (missing.length > 0) {
        throw new Error(`createJob: unknown dependsOn jobIds: ${missing.join(', ')}`);
      }
    }

    const id = randomUUID();
    const job: JobState = {
      id,
      operation: opts.operation,
      status: 'queued',
      startedAt: new Date().toISOString(),
      ...(opts.metadata ? { metadata: opts.metadata } : {}),
      ...(opts.dependsOn && opts.dependsOn.length > 0
        ? { dependsOn: [...opts.dependsOn] }
        : {}),
    };
    this.jobs.set(id, job);
    if (opts.terminalPolicy === 'monotonic') this.monotonic.add(id);
    this.emit(job);
    return id;
  }

  /**
   * Register a workflow to execute when this job's dependencies are
   * satisfied. If `dependsOn` is empty or absent, the workflow runs
   * immediately on the next microtask. If any dependency is already
   * `failed`/`cancelled`, the job auto-fails (cascade) without running.
   */
  enqueueWorkflow(jobId: string, workflow: JobWorkflow): void {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new Error(`enqueueWorkflow: unknown jobId ${jobId}`);
    }

    if (!job.dependsOn || job.dependsOn.length === 0) {
      void this.runWorkflow(jobId, workflow);
      return;
    }

    const failedDep = this.findFailedDependency(job.dependsOn);
    if (failedDep) {
      this.failCascade(jobId, failedDep);
      return;
    }

    if (this.allDependenciesCompleted(job.dependsOn)) {
      void this.runWorkflow(jobId, workflow);
      return;
    }

    this.pendingWorkflows.set(jobId, workflow);
  }

  private allDependenciesCompleted(depIds: string[]): boolean {
    for (const depId of depIds) {
      const dep = this.jobs.get(depId);
      if (!dep || dep.status !== 'completed') return false;
    }
    return true;
  }

  private findFailedDependency(depIds: string[]): string | null {
    for (const depId of depIds) {
      const dep = this.jobs.get(depId);
      if (dep && (dep.status === 'failed' || dep.status === 'cancelled')) {
        return depId;
      }
    }
    return null;
  }

  private failCascade(jobId: string, failedDepId: string): void {
    const dep = this.jobs.get(failedDepId);
    const reason =
      `Cascade fail — dependency ${failedDepId} ${dep?.status ?? 'unknown'}` +
      (dep?.error ? `: ${dep.error}` : '');
    this.fail(jobId, reason);
  }

  private async runWorkflow(jobId: string, workflow: JobWorkflow): Promise<void> {
    const job = this.jobs.get(jobId);
    if (!job) return;

    const resolvedDeps: Record<string, Record<string, unknown>> = {};
    if (job.dependsOn && job.dependsOn.length > 0) {
      for (const depId of job.dependsOn) {
        const dep = this.jobs.get(depId);
        if (!dep || !dep.result || typeof dep.result !== 'object') continue;
        const changes = (dep.result as { changes?: Record<string, unknown> }).changes;
        resolvedDeps[depId] = (changes ?? dep.result) as Record<string, unknown>;
      }
      if (Object.keys(resolvedDeps).length > 0) {
        job.metadata = {
          ...(job.metadata ?? {}),
          resolvedDependencies: resolvedDeps,
        };
      }
    }

    const stop = new AbortController();
    this.stops.set(jobId, stop);
    try {
      await withGenerationSignal(stop.signal, () => workflow(resolvedDeps));
    } catch (err) {
      this.fail(jobId, err instanceof Error ? err.message : String(err));
    } finally {
      this.stops.delete(jobId);
    }
  }

  private checkPendingWorkflows(): void {
    for (const [jobId, workflow] of Array.from(this.pendingWorkflows.entries())) {
      const job = this.jobs.get(jobId);
      if (!job || !job.dependsOn) {
        this.pendingWorkflows.delete(jobId);
        continue;
      }
      const failedDep = this.findFailedDependency(job.dependsOn);
      if (failedDep) {
        this.pendingWorkflows.delete(jobId);
        this.failCascade(jobId, failedDep);
        continue;
      }
      if (this.allDependenciesCompleted(job.dependsOn)) {
        this.pendingWorkflows.delete(jobId);
        void this.runWorkflow(jobId, workflow);
      }
    }
  }

  /**
   * Update job progress
   */
  updateProgress(jobId: string, progress: number, message?: string): void {
    const job = this.jobs.get(jobId);
    if (!job || this.hasEnded(job)) return;
    job.status = 'running';
    job.progress = progress;
    if (message) job.progressMessage = message;
    this.emit(job);
  }

  /**
   * Mark job as completed
   */
  complete(jobId: string, result?: unknown): void {
    const job = this.jobs.get(jobId);
    if (!job || this.hasEnded(job)) return;
    job.status = 'completed';
    job.progress = 100;
    job.result = result;
    job.completedAt = new Date().toISOString();
    this.emit(job);
    this.checkPendingWorkflows();
  }

  /**
   * Mark job as completed AND attach post-completion follow-up steps.
   * Surfaced by `wait_for_job` / `get_job_status` so the agent has a
   * concrete next-action with IDs substituted.
   */
  completeWithNextSteps(
    jobId: string,
    result: unknown,
    terminalNextSteps: NextStep[],
  ): void {
    const job = this.jobs.get(jobId);
    if (!job || this.hasEnded(job)) return;
    if (terminalNextSteps && terminalNextSteps.length > 0) {
      job.terminalNextSteps = terminalNextSteps;
    }
    this.complete(jobId, result);
  }

  /**
   * Mark job as failed
   */
  fail(jobId: string, error: string, remediation?: Remediation, result?: unknown): void {
    const job = this.jobs.get(jobId);
    if (!job || this.hasEnded(job)) return;
    job.status = 'failed';
    if (result !== undefined) job.result = result;
    job.error = error;
    if (remediation) job.remediation = remediation;
    job.completedAt = new Date().toISOString();
    this.emit(job);
    this.checkPendingWorkflows();
  }

  /**
   * Cancel a job
   */
  cancel(jobId: string): boolean {
    const job = this.jobs.get(jobId);
    if (!job || this.hasEnded(job) || job.status === 'completed' || job.status === 'failed') return false;
    job.status = 'cancelled';
    job.completedAt = new Date().toISOString();
    this.stops.get(jobId)?.abort(generationStopped('The job was cancelled.', 'STOPPED'));
    this.emit(job);
    this.pendingWorkflows.delete(jobId);
    this.checkPendingWorkflows();
    return true;
  }

  /** Ended for good. A cancelled job stays cancelled, whatever its work still answers. */
  private hasEnded(job: JobState): boolean {
    return job.status === 'cancelled' || this.monotonic.has(job.id) && ['completed', 'failed', 'cancelled'].includes(job.status);
  }

  /** A captured guard stays invalid after cancellation, completion or cleanup. */
  assertActiveMonotonic(jobId: string): void {
    const job = this.jobs.get(jobId);
    if (!job || !this.monotonic.has(jobId) || this.hasEnded(job)) {
      throw new Error('Core workflow cancelled or no longer active.');
    }
  }

  /** History only: bounded by the caller; never creates a job or changes terminal/dependency state. */
  retainEvidence(jobId: string, result: unknown): void {
    const job = this.jobs.get(jobId);
    if (!job || !this.monotonic.has(jobId)) return;
    job.result = result;
    this.emit(job);
  }

  /**
   * Get a job by ID
   */
  getJob(jobId: string): JobState | undefined {
    return this.jobs.get(jobId);
  }

  /**
   * List all jobs, optionally filtered by status
   */
  listJobs(statusFilter?: JobStatus): JobState[] {
    const all = Array.from(this.jobs.values());
    if (statusFilter) return all.filter((j: JobState) => j.status === statusFilter);
    return all;
  }

  /**
   * Wait for a job to reach a terminal state
   */
  waitForCompletion(jobId: string, timeoutMs: number = 300000): Promise<JobState> {
    return new Promise((resolve, reject) => {
      const job = this.jobs.get(jobId);
      if (!job) {
        reject(new Error(`Job ${jobId} not found`));
        return;
      }
      if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') {
        resolve(job);
        return;
      }

      const timeout = setTimeout(() => {
        this.removeListener(listener);
        reject(new Error(`Job ${jobId} timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      const listener: JobEventListener = (updated: JobState) => {
        if (updated.id !== jobId) return;
        if (updated.status === 'completed' || updated.status === 'failed' || updated.status === 'cancelled') {
          clearTimeout(timeout);
          this.removeListener(listener);
          resolve(updated);
        }
      };
      this.addListener(listener);
    });
  }

  /**
   * Subscribe to job events (for SSE streaming)
   */
  addListener(listener: JobEventListener): void {
    this.listeners.add(listener);
  }

  /**
   * Unsubscribe from job events
   */
  removeListener(listener: JobEventListener): void {
    this.listeners.delete(listener);
  }

  private emit(job: JobState): void {
    for (const listener of this.listeners) {
      try {
        listener(job);
      } catch {
        // Listener errors should not affect other listeners
      }
    }
  }

  /**
   * Cleanup old completed/failed jobs (call periodically)
   */
  cleanup(maxAgeMs: number = 3600000): void {
    const now = Date.now();
    for (const [id, job] of this.jobs) {
      if (job.completedAt && now - new Date(job.completedAt).getTime() > maxAgeMs) {
        this.jobs.delete(id);
        this.monotonic.delete(id);
        this.pendingWorkflows.delete(id);
      }
    }
  }
}
