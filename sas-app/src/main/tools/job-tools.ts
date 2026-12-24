/**
 * Job tools — agent-facing surface for in-flight async operations.
 *
 * Slow workflows (make_beat, compose_scene, create_transition, etc.) now
 * register themselves with JobManager and return a `jobId` immediately. The
 * agent uses these tools to track progress and block until completion
 * before reading dependent state (e.g. rendering after track generation).
 *
 * These tools are NOT deferLoading — they're load-bearing for the async
 * contract and must be visible on the default surface.
 */

import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import type { NextStep } from '../../shared/types/tool-result';
import { JobManager, type JobStatus, type JobState } from '../services/job-manager';
import { generationStopped, listGenerations, stopGenerations, type Generation } from '../services/generations';
import type { JobAnswer, ToolChanges } from '../../shared/types/tool-run';

function snapshotJob(job: JobState): JobAnswer {
  const isTerminal =
    job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled';
  return {
    id: job.id,
    operation: job.operation,
    status: job.status,
    progress: job.progress,
    progressMessage: job.progressMessage,
    startedAt: job.startedAt,
    completedAt: job.completedAt,
    error: job.error,
    metadata: job.metadata,
    ...(job.dependsOn && job.dependsOn.length > 0 ? { dependsOn: job.dependsOn } : {}),
    // terminalNextSteps surfaced only for terminal jobs — agent uses them to
    // know what to run next (e.g. after generate_track, suggest add FX).
    ...(isTerminal && job.terminalNextSteps && job.terminalNextSteps.length > 0
      ? { terminalNextSteps: job.terminalNextSteps }
      : {}),
    // remediation lifted from the underlying tool's failure envelope so
    // wait_for_job preserves the same `prerequisiteChain` / category / fix
    // the agent would have seen from a synchronous failure. Only present
    // on failed jobs that surfaced one.
    ...(job.status === 'failed' && job.remediation ? { remediation: job.remediation } : {}),
    // result intentionally omitted from snapshots — can be large. wait_for_job
    // surfaces it explicitly when the job has terminated.
  };
}

export const get_job_status: ToolDefinition = {
  name: 'get_job_status',
  // S-509 F3 (r3, N4): a job read, never a project write: the S-242 transition gate never holds it, and it logs no
  // intent (the job queue is process-global, JobManager).
  readOnly: true,
  cli: {
    command: 'job status',
    examples: [
      'sas run get_job_status -p jobId=abc-123',
      'sas job status abc-123',
    ],
  },
  description: `Read the current state of a background job by ID. Non-blocking — returns immediately with whatever the job's state currently is.

WHEN TO USE: After calling an async tool (make_beat, compose_scene, etc.) that returned a jobId, to check progress without blocking. Pair with wait_for_job when you want to BLOCK until done.
WHEN NOT TO USE: If you don't have a jobId yet, call list_jobs first.
INPUTS: jobId (string, required).
OUTPUTS: success → { changes: { id, operation, status, progress?, progressMessage?, startedAt, completedAt?, error?, dependsOn?, terminalNextSteps?, metadata? } }. status is one of: queued | running | completed | failed | cancelled. When status is terminal AND the tool declared post-completion steps, \`terminalNextSteps\` is surfaced. Failure → { error } when jobId is unknown (jobs are GC'd ~1h after completion).`,
  inputSchema: {
    type: 'object',
    properties: {
      jobId: { type: 'string', description: 'Job ID returned by an async tool.' },
    },
    required: ['jobId'],
  },
  async handler(params): Promise<OperationResult> {
    const jobId = typeof params.jobId === 'string' ? params.jobId : '';
    if (!jobId) {
      return {
        success: false,
        action: 'get_job_status',
        message: 'get_job_status requires jobId',
        error: 'missing jobId',
        suggestion: 'Pass jobId="..." (the value returned by the async tool).',
      };
    }
    const job = JobManager.getInstance().getJob(jobId);
    if (!job) {
      return {
        success: false,
        action: 'get_job_status',
        message: `Job ${jobId} not found`,
        error: 'unknown job',
        suggestion:
          'Call list_jobs to see live jobs. Completed jobs are GC\'d ~1 hour after they finish.',
      };
    }
    const snap = snapshotJob(job);
    // Promote terminalNextSteps to the top-level nextSteps field so agents
    // that key off `result.nextSteps` see the follow-ups directly.
    const nextSteps =
      (snap.terminalNextSteps as NextStep[] | undefined) ?? undefined;
    return {
      success: true,
      action: 'get_job_status',
      message: `Job ${jobId.slice(0, 8)} is ${job.status}`,
      changes: snap satisfies ToolChanges['get_job_status'],
      ...(nextSteps ? { nextSteps } : {}),
    };
  },
};

export const wait_for_job: ToolDefinition = {
  name: 'wait_for_job',
  // S-509 F3 (r3, N4): a job read, never a project write: the S-242 transition gate never holds it, and it logs no
  // intent (the job queue is process-global, JobManager).
  readOnly: true,
  cli: {
    command: 'job wait',
    examples: [
      'sas run wait_for_job -p jobId=abc-123',
      'sas run wait_for_job -p jobId=abc-123 -p timeoutSeconds=60',
      'sas job wait abc-123',
    ],
  },
  description: `BLOCK until a background job reaches a terminal state (completed, failed, cancelled) or until timeoutSeconds elapses. Use this AFTER calling an async tool when you need its result before continuing.

WHEN TO USE: After make_beat / compose_scene / create_transition (or any async tool) returns a jobId — call wait_for_job before any tool that depends on the operation's output (e.g. play_scene after track generation).
WHEN NOT TO USE: To peek at progress without blocking, use get_job_status. If you don't have a jobId, use list_jobs.
INPUTS: jobId (string, required), timeoutSeconds (number, optional, default 25 — kept under the agent's bash timeout; agents should retry wait_for_job if it returns status='running').
OUTPUTS: success → { changes: { id, status: 'completed'|'failed'|'cancelled', result?, error?, terminalNextSteps?, elapsedMs } } when terminal. When status='completed' AND the tool declared post-completion steps, \`terminalNextSteps\` is also lifted to the top-level \`nextSteps\` field so it's discoverable. If timeout hit before terminal, returns success=true with { status: 'running', stillWaiting: true } so the agent knows to retry — does NOT return error in that case.`,
  inputSchema: {
    type: 'object',
    properties: {
      jobId: { type: 'string', description: 'Job ID to wait on.' },
      timeoutSeconds: {
        type: 'number',
        description:
          'Max seconds to block before returning the in-progress state. Default 25 — capped at 60 to stay under the CLI bash timeout.',
      },
    },
    required: ['jobId'],
  },
  async handler(params): Promise<OperationResult> {
    const jobId = typeof params.jobId === 'string' ? params.jobId : '';
    if (!jobId) {
      return {
        success: false,
        action: 'wait_for_job',
        message: 'wait_for_job requires jobId',
        error: 'missing jobId',
        suggestion: 'Pass jobId="..." (the value returned by the async tool).',
      };
    }
    const requested = typeof params.timeoutSeconds === 'number' ? params.timeoutSeconds : 25;
    const timeoutSeconds = Math.max(1, Math.min(60, requested));
    const deadline = Date.now() + timeoutSeconds * 1000;

    let job = JobManager.getInstance().getJob(jobId);
    if (!job) {
      return {
        success: false,
        action: 'wait_for_job',
        message: `Job ${jobId} not found`,
        error: 'unknown job',
        suggestion:
          'Call list_jobs to see live jobs. Completed jobs are GC\'d ~1 hour after they finish.',
      };
    }

    const startedAt = Date.now();
    while (Date.now() < deadline) {
      job = JobManager.getInstance().getJob(jobId);
      if (!job) break;
      if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') {
        const snap = snapshotJob(job);
        const nextSteps =
          (snap.terminalNextSteps as NextStep[] | undefined) ?? undefined;
        return {
          success: true,
          action: 'wait_for_job',
          message: `Job ${jobId.slice(0, 8)} ${job.status} after ${Date.now() - startedAt}ms`,
          changes: {
            ...snap,
            result: job.result,
            elapsedMs: Date.now() - startedAt,
          } satisfies ToolChanges['wait_for_job'],
          ...(nextSteps ? { nextSteps } : {}),
          // Lift remediation to the top level so assertion helpers + agents
          // looking at the OperationResult envelope (not its `changes`) find
          // the recovery hint without unwrapping.
          ...(job.status === 'failed' && job.remediation
            ? { remediation: job.remediation }
            : {}),
        };
      }
      await new Promise((r) => setTimeout(r, 250));
    }

    // Timed out — still running. NOT an error; agent should retry.
    return {
      success: true,
      action: 'wait_for_job',
      message: `Job ${jobId.slice(0, 8)} still running after ${timeoutSeconds}s`,
      changes: {
        ...snapshotJob(job ?? { id: jobId, operation: 'unknown', status: 'running', startedAt: '' }),
        stillWaiting: true,
        elapsedMs: Date.now() - startedAt,
      } satisfies ToolChanges['wait_for_job'],
      suggestion:
        'Call wait_for_job again with the same jobId (or use get_job_status for a non-blocking peek). Generations typically finish within 60-120s.',
    };
  },
};

export const list_jobs: ToolDefinition = {
  name: 'list_jobs',
  // S-509 F3 (r3, N4): a job read, never a project write: the S-242 transition gate never holds it, and it logs no
  // intent (the job queue is process-global, JobManager).
  readOnly: true,
  cli: {
    command: 'job list',
    examples: [
      'sas run list_jobs',
      'sas run list_jobs -p status=running',
      'sas job list',
    ],
  },
  description: `List background jobs. Filter by status to find what's currently running.

WHEN TO USE: When a tool returned without a jobId you expected, or when you suspect a prior tool is still finishing in the background (e.g. render fails with "tracks missing MIDI" — list_jobs --status=running to find the make_beat job).
WHEN NOT TO USE: For a known jobId, call get_job_status / wait_for_job directly.
INPUTS: status (optional — one of: queued, running, completed, failed, cancelled). Omit for all.
OUTPUTS: success → { changes: { jobs: [{ id, operation, status, progress?, startedAt, dependsOn?, metadata? }], count, generations: [{ id, pluginId, method, trackId?, startedAt }] } } newest-first. generations is what the panels are asking the AI service for right now; cancel_job takes those ids too.`,
  inputSchema: {
    type: 'object',
    properties: {
      status: {
        type: 'string',
        enum: ['queued', 'running', 'completed', 'failed', 'cancelled'],
        description: 'Filter by status. Omit for all jobs.',
      },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    const status = params.status as JobStatus | undefined;
    const jobs = JobManager.getInstance().listJobs(status);
    const snapshots = jobs
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .map(snapshotJob);
    return {
      success: true,
      action: 'list_jobs',
      message: `Found ${snapshots.length} job${snapshots.length === 1 ? '' : 's'}${status ? ` (status=${status})` : ''}`,
      changes: { jobs: snapshots, count: snapshots.length, generations: listGenerations() },
    };
  },
};

export const cancel_job: ToolDefinition = {
  name: 'cancel_job',
  // A process matter like the reads above: it writes nothing into the project.
  readOnly: true,
  cli: {
    command: 'job cancel',
    examples: ['sas run cancel_job -p jobId=abc-123', 'sas run cancel_job -p trackId=<track id>'],
  },
  description: `Stop a background job, or what a panel is generating. The request to the AI service is cut off, and nothing more is written.

WHEN TO USE: The user changed their mind, or a job or a panel's generation is no longer wanted.
WHEN NOT TO USE: To delete a track: what is generated for it stops by itself.
INPUTS: jobId (of a job, or of a generation from list_jobs), or trackId (everything the panels generate for that track). Exactly one.
OUTPUTS: success → { changes: { cancelled: [ids] } }. What was written before stays. Failure → { error: 'not_found' } when nothing by that name runs, { error: 'already_finished' } for a job that has ended.`,
  inputSchema: {
    type: 'object',
    properties: {
      jobId: { type: 'string', description: 'Id of a job, or of a generation from list_jobs.' },
      trackId: { type: 'string', description: 'Id of the track whose generation is stopped.' },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    const given = (value: unknown): string => (typeof value === 'string' ? value : '');
    const [jobId, trackId] = [given(params.jobId), given(params.trackId)];
    const refuse = (error: string, message: string): OperationResult => ({ success: false, action: 'cancel_job', message, error, suggestion: 'Call list_jobs to see what is running.' });
    if (!jobId === !trackId) return refuse('invalid_input', 'cancel_job needs jobId or trackId, and not both.');
    const job = jobId ? JobManager.getInstance().getJob(jobId) : undefined;
    if (job && !JobManager.getInstance().cancel(jobId)) return refuse('already_finished', `The job has ended already: ${job.status}.`);
    const cancelled = job ? [jobId] : stopGenerations(
      (one: Generation) => (jobId ? one.id === jobId : one.trackId === trackId),
      (one: Generation) => generationStopped('Generating was stopped.', 'STOPPED', one.trackId),
    ).map(({ id }) => id);
    if (cancelled.length === 0) return refuse('not_found', jobId ? `Nothing with the id ${jobId} is running.` : 'Nothing is being generated for this track.');
    return { success: true, action: 'cancel_job', message: `Stopped ${cancelled.length === 1 ? 'it' : `${cancelled.length} generations`}.`, changes: { cancelled } };
  },
};

export const jobTools: ToolDefinition[] = [get_job_status, wait_for_job, list_jobs, cancel_job];
