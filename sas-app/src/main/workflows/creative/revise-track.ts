/**
 * revise_track — agent-friendly composite that emits a `track_revise` Plan
 * and (by default) auto-applies it. Phase 5C plan-emitter.
 *
 * The plan is one step: `dsl_generate_midi` against the existing track,
 * with a composed prompt that combines an optional prior-MIDI summary,
 * the user's direction ("darker", "more sparse"), and any locks
 * (preserve key/rhythm/register).
 *
 * Mirrors `make_beat`'s structure — same `planOnly` toggle, same
 * envelope shape, same fail modes (no_project / plan_invalid /
 * apply_failed). The two are designed to compose: an agent can
 * `make_beat` to seed a scene, listen via `sas_render_preview`, then
 * `revise_track` repeatedly to dial individual parts in.
 */

import type {
  ToolDefinition,
  OperationResult,
} from '../../../shared/types/tool-registry.types';
import type { Plan } from '../../../shared/types/agent-plan';
import {
  buildTrackRevisePlan,
  type TrackReviseInput,
} from '../../services/plan-builder';
import { validatePlan } from '../../services/plan-validator';
import { executePlan } from '../../services/plan-executor';
import { requireProjectAsync } from '../../tools/lib/prerequisites';
import {
  startTrace,
  recordPlanBuilt,
  recordValidation,
  recordApplyOutcome,
  endTrace,
} from '../../services/agent-trace-recorder';
import { startAsyncJob } from '../../services/async-job-helper';
import { projectBindingService } from '../../../music-engine/services/project-binding-service';

export type ReviseLock = 'key' | 'rhythm' | 'register';

export interface ReviseTrackInput {
  /** The track to revise. Required. */
  trackId: string;
  /** Free-text direction, e.g. "darker", "more sparse", "swung 16ths". */
  direction: string;
  /** Locks the LLM should respect — preserve those properties from the prior MIDI. */
  lock?: ReadonlyArray<ReviseLock>;
  /** Override the recorded role to bias the prompt. */
  role?: string;
  /** Bar count override. */
  bars?: number;
  /**
   * Optional summary of the track's existing MIDI to include in the
   * prompt. Agents that have already inspected the track save a round-trip
   * by passing this; otherwise the LLM works from the direction alone.
   */
  priorMidiSummary?: string;
  /** Free-text intent — passed through to plan.intent. */
  intent?: string;
  /** Source label — sets plan.metadata.created_by + checkpoint creator. */
  source?: 'cli' | 'mcp' | 'workflow';
  /** Skip apply; return the plan for the caller to inspect. */
  planOnly?: boolean;
  /** Override the auto-checkpoint name. */
  checkpointName?: string;
  /** Skip auto-checkpoint when the caller has its own undo path. */
  skipCheckpoint?: boolean;
}

export interface ReviseTrackPlanOnlyResult {
  ok: true;
  mode: 'plan_only';
  plan: Plan;
}

export interface ReviseTrackAppliedResult {
  ok: true;
  mode: 'applied';
  plan: Plan;
  checkpoint?: string;
  appliedSteps: number;
  totalSteps: number;
  changes: Record<string, unknown>;
}

export interface ReviseTrackFailureResult {
  ok: false;
  reason: 'missing_input' | 'plan_invalid' | 'apply_failed';
  validationErrors?: ReadonlyArray<{ path: string; code: string; message: string }>;
  failedStepId?: string;
  rolledBackTo?: string;
  message: string;
}

export type ReviseTrackResult =
  | ReviseTrackPlanOnlyResult
  | ReviseTrackAppliedResult
  | ReviseTrackFailureResult;

// ---------------------------------------------------------------------------
// Workflow
// ---------------------------------------------------------------------------

export async function reviseTrackWorkflow(
  input: ReviseTrackInput,
): Promise<ReviseTrackResult> {
  if (!input.trackId || typeof input.trackId !== 'string') {
    return {
      ok: false,
      reason: 'missing_input',
      message: 'revise_track requires a trackId.',
    };
  }
  if (!input.direction || typeof input.direction !== 'string' || input.direction.trim() === '') {
    return {
      ok: false,
      reason: 'missing_input',
      message: 'revise_track requires a non-empty direction.',
    };
  }

  const intent = input.intent ?? `revise track: ${input.direction}`;

  // Phase 5D — opt-in trace recording. No-op unless SAS_AGENT_TRACE=1.
  const trace = startTrace({
    intent,
    tool: 'revise_track',
    source: input.source ?? 'workflow',
    context: {
      trackId: input.trackId,
      direction: input.direction,
      ...(input.lock ? { lock: input.lock } : {}),
      ...(input.role ? { role: input.role } : {}),
      ...(input.bars !== undefined ? { bars: input.bars } : {}),
      planOnly: input.planOnly === true,
    },
  });

  const builderInput: TrackReviseInput = {
    intent,
    trackId: input.trackId,
    direction: input.direction,
    ...(input.lock ? { lock: input.lock } : {}),
    ...(input.role ? { role: input.role } : {}),
    ...(input.bars ? { bars: input.bars } : {}),
    ...(input.priorMidiSummary ? { priorMidiSummary: input.priorMidiSummary } : {}),
  };

  const plan = buildTrackRevisePlan(builderInput, {
    createdBy: input.source ?? 'workflow',
    toolOrigin: 'revise_track',
  });
  recordPlanBuilt(trace, plan);

  if (input.planOnly) {
    endTrace(trace, { ok: true, reason: 'plan_only' });
    return { ok: true, mode: 'plan_only', plan };
  }

  const validation = await validatePlan(plan);
  recordValidation(trace, validation);
  if (!validation.valid) {
    const result: ReviseTrackFailureResult = {
      ok: false,
      reason: 'plan_invalid',
      validationErrors: validation.errors.map((e) => ({
        path: e.path,
        code: e.code,
        message: e.message,
      })),
      message: `revise_track plan is invalid (${validation.errors.length} error${validation.errors.length === 1 ? '' : 's'}). First: ${validation.errors[0]?.message ?? 'unknown'}`,
    };
    endTrace(trace, { ok: false, reason: result.reason });
    return result;
  }

  const applyOpts: Parameters<typeof executePlan>[1] = {
    source: input.source ?? 'workflow',
    ...(input.checkpointName ? { checkpointName: input.checkpointName } : {}),
    ...(input.skipCheckpoint ? { skipCheckpoint: true } : {}),
  };
  const outcome = await executePlan(plan, applyOpts);
  recordApplyOutcome(trace, {
    ok: outcome.ok,
    appliedSteps: outcome.apply.applied_steps,
    totalSteps: outcome.apply.total_steps,
    ...(outcome.apply.checkpoint ? { checkpoint: outcome.apply.checkpoint } : {}),
    ...('error' in outcome && outcome.error ? { error: outcome.error } : {}),
  });

  if (!outcome.ok) {
    const result: ReviseTrackFailureResult = {
      ok: false,
      reason: 'apply_failed',
      ...(outcome.failed_step_id ? { failedStepId: outcome.failed_step_id } : {}),
      ...(outcome.rolled_back_to ? { rolledBackTo: outcome.rolled_back_to } : {}),
      message: outcome.error,
    };
    endTrace(trace, { ok: false, reason: result.reason });
    return result;
  }

  endTrace(trace, { ok: true });
  return {
    ok: true,
    mode: 'applied',
    plan: outcome.plan,
    ...(outcome.apply.checkpoint ? { checkpoint: outcome.apply.checkpoint } : {}),
    appliedSteps: outcome.apply.applied_steps,
    totalSteps: outcome.apply.total_steps,
    changes: outcome.changes,
  };
}

// ---------------------------------------------------------------------------
// ToolDefinition
// ---------------------------------------------------------------------------

export const revise_track: ToolDefinition = {
  name: 'revise_track',
  cli: {
    command: 'revise track',
    examples: [
      'sas revise track --track-id t-123 --direction "darker"',
      'sas revise track --track-id t-bass --direction "more sparse" --lock rhythm',
      'sas revise track --track-id t-keys --direction "jazzier" --plan-only --json',
    ],
  },
  description: `Revise an existing track in place. Emits a typed track_revise Plan
that re-runs MIDI generation with a composed prompt (prior summary + direction
+ optional locks). Auto-applies with a checkpoint by default — sas history
undo restores the prior MIDI byte-for-byte.

WHEN TO USE: Iterating on one part — "make the bass darker", "swung 16ths on
hats", "more arpeggiated keys". Cheaper than rebuilding the scene.
WHEN NOT TO USE: For replacing the whole scene (use revise_scene). For adding
a new part (use add_instrument or make_beat). For one-shot LLM calls without
the plan loop (use dsl_generate_midi directly).
INPUTS: trackId (string, required), direction (string, required),
        lock (string[], optional, subset of ['key','rhythm','register']),
        role (string, optional override), bars (number, optional),
        priorMidiSummary (string, optional — saves a read round-trip),
        planOnly (bool, default false), checkpointName (string, optional),
        skipCheckpoint (bool, default false), intent (string, optional).
OUTPUTS: success → { changes: { plan, mode, checkpoint?, appliedSteps?, totalSteps?, perStepChanges } }.
         planOnly mode → { changes: { plan, mode: 'plan_only' } } — no mutation.`,
  scope: 'scene',
  inputSchema: {
    type: 'object',
    properties: {
      trackId: { type: 'string' },
      direction: { type: 'string' },
      lock: { type: 'array' },
      role: { type: 'string', canonical: 'instrument_type' },
      bars: { type: 'number' },
      priorMidiSummary: { type: 'string' },
      intent: { type: 'string' },
      planOnly: { type: 'boolean' },
      checkpointName: { type: 'string' },
      skipCheckpoint: { type: 'boolean' },
      dependsOn: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional jobIds this revise depends on. The job queues until every dependency completes; on any failure the job cascade-fails.',
      },
    },
    required: ['trackId', 'direction'],
  },
  async handler(params): Promise<OperationResult> {
    // (1) Sync project gate — fail fast.
    const projectCheck = await requireProjectAsync('revise_track');
    if (!projectCheck.ok) return projectCheck.errorResult;

    const input = coerceInput(params);

    // (1b) Sync input validation — fundamental input errors should not queue
    // a job. Mirrors reviseTrackWorkflow's first two checks.
    if (!input.trackId) {
      return {
        success: false,
        action: 'revise_track',
        message: 'revise_track requires a trackId.',
        error: 'missing_input',
      };
    }
    if (!input.direction || input.direction.trim() === '') {
      return {
        success: false,
        action: 'revise_track',
        message: 'revise_track requires a non-empty direction.',
        error: 'missing_input',
      };
    }

    // planOnly is fast (just emits a plan, no LLM regeneration). Keep it
    // sync so the agent gets the plan back in the same response.
    if (input.planOnly) {
      const result = await reviseTrackWorkflow(input);
      if (!result.ok) {
        const changes: Record<string, unknown> = {};
        if (result.validationErrors) changes.validationErrors = result.validationErrors;
        if (result.failedStepId) changes.failedStepId = result.failedStepId;
        if (result.rolledBackTo) changes.rolledBackTo = result.rolledBackTo;
        return {
          success: false,
          action: 'revise_track',
          message: result.message,
          error: result.reason,
          ...(Object.keys(changes).length ? { changes } : {}),
        };
      }
      if (result.mode !== 'plan_only') {
        return {
          success: false,
          action: 'revise_track',
          message: `Unexpected result mode in planOnly path: ${result.mode}`,
          error: 'unexpected_mode',
        };
      }
      return {
        success: true,
        action: 'revise_track',
        message: `Plan emitted: ${result.plan.id} (planOnly=true — not applied)`,
        changes: { mode: 'plan_only', plan: result.plan },
      };
    }

    // (2) Apply mode — wraps the LLM-driven regeneration in an async job.
    const project = projectBindingService.getCurrentProject();
    const depsRaw = params.dependsOn;
    const dependsOn = Array.isArray(depsRaw) && depsRaw.every((d) => typeof d === 'string')
      ? (depsRaw as string[])
      : undefined;

    return startAsyncJob(
      {
        toolName: 'revise_track',
        metadata: {
          projectId: project?.id,
          trackId: input.trackId,
          direction: input.direction,
        },
        etaSeconds: { min: 5, max: 30 },
        blockingDownstream: ['play_scene'],
        resultLabel: 'track revision',
        dependsOn,
      },
      async (reportProgress) => {
        reportProgress(10, 'Building track-revise plan…');
        const result = await reviseTrackWorkflow(input);
        if (!result.ok) {
          return {
            ok: false,
            error: `${result.reason ?? 'unknown'}${result.failedStepId ? ` (failedStep=${result.failedStepId})` : ''}`,
          };
        }
        if (result.mode !== 'applied') {
          return { ok: false, error: `unexpected result mode '${result.mode}' from reviseTrackWorkflow` };
        }
        return {
          ok: true,
          data: {
            success: true,
            action: 'revise_track',
            message: `Applied ${result.appliedSteps}/${result.totalSteps} steps · plan=${result.plan.id}${result.checkpoint ? ` · checkpoint=${result.checkpoint}` : ''}`,
            changes: {
              mode: 'applied' as const,
              plan: result.plan,
              ...(result.checkpoint ? { checkpoint: result.checkpoint } : {}),
              appliedSteps: result.appliedSteps,
              totalSteps: result.totalSteps,
              perStepChanges: result.changes,
            },
          },
        };
      },
    );
  },
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function coerceInput(params: Record<string, unknown>): ReviseTrackInput {
  const out: ReviseTrackInput = {
    trackId: typeof params.trackId === 'string' ? params.trackId : '',
    direction: typeof params.direction === 'string' ? params.direction : '',
  };
  if (Array.isArray(params.lock)) {
    out.lock = params.lock.filter(isReviseLock);
  }
  if (typeof params.role === 'string') out.role = params.role;
  if (typeof params.bars === 'number') out.bars = params.bars;
  if (typeof params.priorMidiSummary === 'string') out.priorMidiSummary = params.priorMidiSummary;
  if (typeof params.intent === 'string') out.intent = params.intent;
  if (params.planOnly === true) out.planOnly = true;
  if (typeof params.checkpointName === 'string') out.checkpointName = params.checkpointName;
  if (params.skipCheckpoint === true) out.skipCheckpoint = true;
  return out;
}

function isReviseLock(v: unknown): v is ReviseLock {
  return v === 'key' || v === 'rhythm' || v === 'register';
}
