/**
 * Run tools (chat-to-DAW M0, S-392): open, close and read RUNS — spans of the intent log bound to one goal.
 *
 * One registry path for every door: `/api/v1/runs` (HTTP) executes these tools, `sas runs start|end|get|list`
 * (sas-cli, generated from `cli.command`) and `sas run_start …` (the in-tree CLI) reach them through `/execute`. An
 * agent binds its later calls to a run with the `X-SAS-Run-Id` header (`SAS_RUN_ID` in both CLIs); the recorder
 * marks those intents and events `attributed` in the run's timeline. All four are deferred (reachable through
 * `tool_search`), so the default agent surfaces are unchanged.
 */
import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import { SYSTEM_ACTOR, type Actor } from '../../shared/types/actor';
import { makeDomainEvent } from '../../shared/types/domain-events';
import { getCurrentExecuteContext } from '../services/tool-registry';
import { mkRemediation } from '../services/next-steps-engine';
import { RUN_END_STATUSES, RunRecorder, isValidRunId, type RunEndStatus } from '../services/run-recorder';
import { projectBindingService } from '../../music-engine/services/project-binding-service';

function callerActor(): Actor {
  return getCurrentExecuteContext()?.actor ?? SYSTEM_ACTOR;
}

function currentProjectId(): string | null {
  try {
    return projectBindingService.getCurrentProject()?.id ?? null;
  } catch {
    return null;
  }
}

function optionalString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function runNotFound(action: string, runId: string): OperationResult {
  return {
    success: false,
    action,
    message: `No run '${runId}'`,
    error: 'run_not_found',
    remediation: mkRemediation('unsupported_value', {
      reason: `'${runId}' is not a run this app recorded (or it was pruned).`,
      fix: 'List the runs and use one of their ids.',
      cli: 'sas run_list',
      retryable: false,
    }),
  };
}

/** Where runs are written, as agents read it (run-recorder defaultRunsRoot; Linux: XDG state). */
const RUNS_DIR_TEXT = process.platform === 'linux' ? '$XDG_STATE_HOME/signals-and-sorcery/runs' : '~/.signals-and-sorcery/runs';

export const run_start: ToolDefinition = {
  name: 'run_start',
  description: `Open a RUN: a recorded span of work (intents + events) bound to one goal, written to ${RUNS_DIR_TEXT}/<runId>/.

WHEN TO USE: An agent is about to work a goal and wants its calls recorded as one reviewable unit (timeline, before/after summaries). Send the returned runId as the X-SAS-Run-Id header (or SAS_RUN_ID for the sas CLI) on every later call, then run_end.
WHEN NOT TO USE: For a single read or a one-off edit. Nothing is gated on a run.
INPUTS: goalId="goal_…" (optional, the goal this run works; opaque), label="first pass" (optional).
OUTPUTS: success → { changes: { runId, goalId, label, startedAt, streamPositionAtStart, dir } } and emits run:started.`,
  inputSchema: {
    type: 'object',
    properties: {
      goalId: { type: 'string', description: 'The goal this run works (optional, opaque id).' },
      label: { type: 'string', description: 'A short human label (optional).' },
    },
    required: [],
  },
  cli: {
    command: 'runs start',
    examples: ['sas runs start --goal-id goal_123 --label "first pass"', 'sas run_start --goal-id goal_123'],
  },
  emits: ['run:started'],
  deferLoading: true,
  async handler(params: Record<string, unknown>): Promise<OperationResult> {
    const actor = callerActor();
    const recorder = RunRecorder.getInstance();
    const meta = await recorder.start({
      goalId: optionalString(params.goalId),
      label: optionalString(params.label),
      actor,
      projectId: currentProjectId(),
    });
    return {
      success: true,
      action: 'run_start',
      message: `Run ${meta.runId} started`,
      changes: {
        runId: meta.runId,
        goalId: meta.goalId,
        label: meta.label,
        startedAt: meta.startedAt,
        streamPositionAtStart: meta.streamPositionAtStart,
        dir: `${recorder.rootDir()}/${meta.runId}`,
      },
      events: [
        makeDomainEvent('run:started', {
          runId: meta.runId,
          goalId: meta.goalId,
          label: meta.label,
          projectId: meta.projectId,
        }),
      ],
      nextSteps: [
        {
          description: `Send X-SAS-Run-Id: ${meta.runId} (SAS_RUN_ID=${meta.runId} for the sas CLI) on the run's calls, then close it.`,
          cli: `sas run_end --run-id ${meta.runId}`,
          mcp: { tool: 'run_end', args: { runId: meta.runId } },
        },
      ],
    };
  },
};

export const run_end: ToolDefinition = {
  name: 'run_end',
  description: `Close an open RUN: writes its after-summary and final metadata; consent granted for the run ends with it.

WHEN TO USE: The work a run_start opened is done (or abandoned).
WHEN NOT TO USE: To pause — a run stays open across calls until ended.
INPUTS: runId="run_…" (required), status="completed" (optional: completed | failed | aborted; default completed), note="…" (optional).
OUTPUTS: success → { changes: { runId, status, startedAt, endedAt, timelineLines } } and emits run:ended. Unknown or already-closed run → { error: 'run_not_found' | 'run_not_open' }.`,
  inputSchema: {
    type: 'object',
    properties: {
      runId: { type: 'string', description: 'The run to close.' },
      status: { type: 'string', enum: [...RUN_END_STATUSES], description: 'How the run ended (default completed).' },
      note: { type: 'string', description: 'A closing note (optional).' },
    },
    required: ['runId'],
  },
  cli: { command: 'runs end', examples: ['sas runs end --run-id run_… --status completed'] },
  emits: ['run:ended'],
  deferLoading: true,
  async handler(params: Record<string, unknown>): Promise<OperationResult> {
    const runId = optionalString(params.runId) ?? '';
    const recorder = RunRecorder.getInstance();
    if (!isValidRunId(runId) || (!recorder.isOpen(runId) && !recorder.get(runId))) return runNotFound('run_end', runId);
    const statusRaw = params.status;
    if (statusRaw !== undefined && !(RUN_END_STATUSES as readonly unknown[]).includes(statusRaw)) {
      return {
        success: false,
        action: 'run_end',
        message: `status must be one of ${RUN_END_STATUSES.join(', ')}`,
        error: 'invalid_status',
        remediation: mkRemediation('unsupported_value', { retryable: true }),
      };
    }
    if (!recorder.isOpen(runId)) {
      return {
        success: false,
        action: 'run_end',
        message: `Run ${runId} is not open`,
        error: 'run_not_open',
        changes: { runId, status: recorder.get(runId)?.status ?? null },
        remediation: mkRemediation('unsupported_value', { reason: 'The run already ended.', fix: 'Nothing to do.', retryable: false }),
      };
    }
    const meta = await recorder.end({
      runId,
      status: statusRaw as RunEndStatus | undefined,
      note: optionalString(params.note),
      actor: callerActor(),
    });
    if (!meta) return runNotFound('run_end', runId);
    return {
      success: true,
      action: 'run_end',
      message: `Run ${runId} ${meta.status}`,
      changes: { runId, status: meta.status, startedAt: meta.startedAt, endedAt: meta.endedAt, timelineLines: meta.timelineLines },
      events: [makeDomainEvent('run:ended', { runId, goalId: meta.goalId, status: meta.status, projectId: meta.projectId })],
    };
  },
};

export const run_get: ToolDefinition = {
  name: 'run_get',
  description: `Read one RUN: its metadata, and optionally a page of its timeline (intents + events, oldest first).

WHEN TO USE: Review what a run did, or follow it while it is open (page with since = the previous next).
WHEN NOT TO USE: To list runs — use run_list.
INPUTS: runId="run_…" (required), timeline=true (optional), since=0 (optional, lines already seen), limit=200 (optional, max 1000).
OUTPUTS: success → { changes: { run: {runId, goalId, status, startedAt, endedAt, …}, timeline?: { lines, next, total } } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      runId: { type: 'string', description: 'The run to read.' },
      timeline: { type: 'boolean', description: 'Include a page of timeline lines.' },
      since: { type: 'integer', description: 'Timeline lines already seen (default 0).' },
      limit: { type: 'integer', description: 'Max timeline lines (default 200, max 1000).' },
    },
    required: ['runId'],
  },
  cli: { command: 'runs get', examples: ['sas runs get --run-id run_…', 'sas runs get --run-id run_… --timeline --since 0'] },
  readOnly: true,
  deferLoading: true,
  async handler(params: Record<string, unknown>): Promise<OperationResult> {
    const runId = optionalString(params.runId) ?? '';
    const recorder = RunRecorder.getInstance();
    const run = recorder.get(runId);
    if (!run) return runNotFound('run_get', runId);
    const changes: Record<string, unknown> = { run };
    if (params.timeline === true) {
      changes.timeline = recorder.timeline(runId, {
        since: typeof params.since === 'number' ? params.since : undefined,
        limit: typeof params.limit === 'number' ? params.limit : undefined,
      });
    }
    return { success: true, action: 'run_get', message: `Run ${runId} (${run.status})`, changes };
  },
};

export const run_list: ToolDefinition = {
  name: 'run_list',
  description: `List recorded RUNS, newest first (open, completed, failed, aborted; a run left open by a restart reads "interrupted").

WHEN TO USE: Find a run id to review or close.
WHEN NOT TO USE: For one run's details — use run_get.
INPUTS: limit=50 (optional).
OUTPUTS: success → { changes: { runs: [{runId, goalId, label, status, startedAt, endedAt}], open: [runId…] } }.`,
  inputSchema: {
    type: 'object',
    properties: { limit: { type: 'integer', description: 'Max runs (default 200, max 1000).' } },
    required: [],
  },
  cli: { command: 'runs list', examples: ['sas runs list'] },
  readOnly: true,
  deferLoading: true,
  async handler(params: Record<string, unknown>): Promise<OperationResult> {
    const recorder = RunRecorder.getInstance();
    const runs = recorder.list(typeof params.limit === 'number' ? params.limit : undefined).map((m) => ({
      runId: m.runId,
      goalId: m.goalId,
      label: m.label,
      status: m.status,
      startedAt: m.startedAt,
      endedAt: m.endedAt,
    }));
    return {
      success: true,
      action: 'run_list',
      message: `${runs.length} run(s)`,
      changes: { runs, open: recorder.openRunIds() },
    };
  },
};

export const runTools: ToolDefinition[] = [run_start, run_end, run_get, run_list];
