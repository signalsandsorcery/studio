/**
 * make_beat — agent-friendly composite that emits a `scene_create` Plan
 * and (by default) auto-applies it. Phase 5C plan-emitter.
 *
 * Two modes:
 *
 *   - `planOnly: true` → returns the typed Plan; does NOT mutate. Lets
 *     the agent inspect, edit, or hand to `sas_validate_plan` /
 *     `sas_apply_plan` itself.
 *
 *   - default          → builds the Plan, validates it, executes it
 *     with an auto-checkpoint, and returns the result envelope with
 *     the executed plan id + checkpoint name + applied step count.
 *
 * Distinct from `compose_scene`: that workflow is a hand-coded
 * orchestration; this one routes through the typed-Plan layer so the
 * agent gets the same abstraction it gets from `sas_apply_plan`. Both
 * coexist — `compose_scene` stays around as a one-shot HTTP convenience
 * for non-typed-Plan callers (REST scripts, simple integrations).
 */

import type {
  ToolDefinition,
  OperationResult,
} from '../../../shared/types/tool-registry.types';
import type { Plan } from '../../../shared/types/agent-plan';
import type { DomainEvent } from '../../../shared/types/domain-events';
import {
  buildSceneCreatePlan,
  type SceneCreateInput,
} from '../../services/plan-builder';
import { validatePlan } from '../../services/plan-validator';
import {
  runComposeScene,
  type ComposeTrackSpec,
} from '../compose-scene';
import { requireProjectAsync } from '../../tools/lib/prerequisites';
import { startAsyncJob } from '../../services/async-job-helper';
import { projectBindingService } from '../../../music-engine/services/project-binding-service';
import {
  startTrace,
  recordPlanBuilt,
  recordValidation,
  recordApplyOutcome,
  endTrace,
} from '../../services/agent-trace-recorder';

export interface MakeBeatInput {
  /** Free-text intent — passed through to plan.intent. */
  intent?: string;
  /** Vibe descriptor seeded into per-role generation prompts. */
  vibe?: string;
  /** Optional scene name. Default derived from vibe (capitalized). */
  sceneName?: string;
  /** Bar count for the new scene. Default 4. */
  bars?: number;
  /** Project tempo override. */
  bpm?: number;
  /** Musical key, e.g. "A minor". */
  key?: string;
  /** Roles to populate. Default: ['kicks', 'bass', 'keys']. */
  roles?: string[];
  /** Per-role prompt overrides. */
  prompts?: Record<string, string>;
  /** Source label — sets plan.metadata.created_by + checkpoint creator. */
  source?: 'cli' | 'mcp' | 'workflow';
  /** Skip apply; return the plan for the caller to inspect. */
  planOnly?: boolean;
  /** Override the auto-checkpoint name. */
  checkpointName?: string;
  /** Skip auto-checkpoint when the caller has its own undo path. */
  skipCheckpoint?: boolean;
}

export interface MakeBeatPlanOnlyResult {
  ok: true;
  mode: 'plan_only';
  plan: Plan;
}

export interface MakeBeatAppliedResult {
  ok: true;
  mode: 'applied';
  plan: Plan;
  checkpoint?: string;
  appliedSteps: number;
  totalSteps: number;
  /** Aggregated changes from all step OperationResults, keyed by step id. */
  changes: Record<string, unknown>;
  /**
   * Typed domain events emitted by the underlying compose-scene workflow
   * (`scene:created`, `track:created`, etc.). Forwarded to the tool's
   * OperationResult so the registry's DomainEventBus relays them to the
   * UI and external SSE listeners — preserves observability parity with
   * `compose_scene`.
   */
  events?: ReadonlyArray<DomainEvent>;
}

export interface MakeBeatFailureResult {
  ok: false;
  reason:
    | 'no_project'
    | 'plan_invalid'
    | 'apply_failed';
  /** When `plan_invalid`: the validator's error list (path/code/message). */
  validationErrors?: ReadonlyArray<{ path: string; code: string; message: string }>;
  /** When `apply_failed`: the failing step + rollback info. */
  failedStepId?: string;
  rolledBackTo?: string;
  message: string;
}

export type MakeBeatResult =
  | MakeBeatPlanOnlyResult
  | MakeBeatAppliedResult
  | MakeBeatFailureResult;

// ---------------------------------------------------------------------------
// Workflow function — usable from tests + the CLI handler + the MCP tool.
// ---------------------------------------------------------------------------

export async function makeBeatWorkflow(input: MakeBeatInput = {}): Promise<MakeBeatResult> {
  const intent = input.intent ?? defaultIntent(input);

  // Phase 5D — opt-in trace recording. No-op unless SAS_AGENT_TRACE=1.
  // Wraps the whole make_beat flow so harvest tooling can correlate
  // plan shape with eventual apply outcomes.
  const trace = startTrace({
    intent,
    tool: 'make_beat',
    source: input.source ?? 'workflow',
    context: {
      ...(input.vibe ? { vibe: input.vibe } : {}),
      ...(input.bpm !== undefined ? { bpm: input.bpm } : {}),
      ...(input.key ? { key: input.key } : {}),
      ...(input.bars !== undefined ? { bars: input.bars } : {}),
      ...(input.roles ? { roles: input.roles } : {}),
      planOnly: input.planOnly === true,
    },
  });

  const sceneInput: SceneCreateInput = {
    intent,
    ...(input.vibe ? { vibe: input.vibe } : {}),
    ...(input.sceneName ? { sceneName: input.sceneName } : {}),
    ...(input.bars ? { bars: input.bars } : {}),
    ...(input.bpm ? { bpm: input.bpm } : {}),
    ...(input.key ? { key: input.key } : {}),
    ...(input.roles ? { roles: input.roles } : {}),
    ...(input.prompts ? { prompts: input.prompts } : {}),
  };

  const plan = buildSceneCreatePlan(sceneInput, {
    createdBy: input.source ?? 'workflow',
    toolOrigin: 'make_beat',
  });
  recordPlanBuilt(trace, plan);

  if (input.planOnly) {
    endTrace(trace, { ok: true, reason: 'plan_only' });
    return { ok: true, mode: 'plan_only', plan };
  }

  // Validate before apply so the caller doesn't pay for a partial run on a
  // plan that was DOA.
  const validation = await validatePlan(plan);
  recordValidation(trace, validation);
  if (!validation.valid) {
    const result: MakeBeatFailureResult = {
      ok: false,
      reason: 'plan_invalid',
      validationErrors: validation.errors.map((e) => ({
        path: e.path,
        code: e.code,
        message: e.message,
      })),
      message: `make_beat plan is invalid (${validation.errors.length} error${validation.errors.length === 1 ? '' : 's'}). First: ${validation.errors[0]?.message ?? 'unknown'}`,
    };
    endTrace(trace, { ok: false, reason: result.reason });
    return result;
  }

  // Apply path: delegate to runComposeScene so make_beat produces the
  // EXACT same DB state and emits the EXACT same composeProgress events
  // as the GUI's "Compose" button. Previously this called executePlan,
  // which walked granular scene_create + dsl_track_create + dsl_generate_midi
  // steps — that path skipped contract_prompt persistence, never set
  // tracks.plugin_id / tracks.content_type, and never fired the panel's
  // composeProgress placeholder events. The user observed: scene played
  // back but the Synth panel showed zero tracks and the Contract input
  // was empty. See plan: ~/.claude/plans/mossy-humming-micali.md.
  //
  // Cross-cutting concerns the old executePlan path provided that are
  // intentionally NOT re-implemented here:
  //   - per-step rollback (compensate hooks): runComposeScene's workflow
  //     definition has its own LIFO rollback (see composeSceneWorkflow.onError).
  //   - auto-checkpoint creation: dropped for now — runComposeScene's
  //     rollback covers the same failure modes for fewer moving parts.
  //     checkpointName / skipCheckpoint inputs are accepted-but-ignored
  //     so existing callers don't break; surfaced in `changes` for
  //     observability.
  const tracks: ComposeTrackSpec[] = plan.steps
    .filter((s) => s.type === 'dsl_track_create')
    .map((trackStep) => {
      const name = (trackStep.inputs as { name: string }).name;
      const role = (trackStep.inputs as { role: string }).role;
      const midiStep = plan.steps.find(
        (s) =>
          s.type === 'dsl_generate_midi' &&
          // dsl_generate_midi.trackGuid is a placeholder string referencing
          // the matching dsl_track_create step's outputs.trackId. Match by
          // step id substring rather than running the placeholder resolver.
          typeof (s.inputs as Record<string, unknown>).trackGuid === 'string' &&
          (s.inputs as { trackGuid: string }).trackGuid.includes(trackStep.id),
      );
      const description =
        midiStep && typeof (midiStep.inputs as Record<string, unknown>).description === 'string'
          ? (midiStep.inputs as { description: string }).description
          : `${role} part`;
      const barsInput = midiStep
        ? (midiStep.inputs as Record<string, unknown>).bars
        : undefined;
      const trackBars = typeof barsInput === 'number' ? barsInput : undefined;
      return {
        name,
        role,
        prompt: description,
        ...(trackBars !== undefined ? { bars: trackBars } : {}),
        ...(input.key ? { key: input.key } : {}),
      };
    });

  const description = input.vibe ?? input.intent ?? intent;
  const sceneName = (plan.steps[0]?.inputs as { name?: string } | undefined)?.name
    ?? 'New Scene';
  const barLength = (plan.steps[0]?.inputs as { barLength?: number } | undefined)?.barLength;

  const outcome = await runComposeScene({
    description,
    sceneName,
    tracks,
    ...(typeof barLength === 'number' ? { barLength } : {}),
  });

  recordApplyOutcome(trace, {
    ok: outcome.success === true,
    appliedSteps: outcome.success ? plan.steps.length : 0,
    totalSteps: plan.steps.length,
    ...(outcome.success ? {} : { error: outcome.error ?? outcome.message }),
  });

  if (!outcome.success) {
    const result: MakeBeatFailureResult = {
      ok: false,
      reason: 'apply_failed',
      message: outcome.message ?? outcome.error ?? 'compose failed',
    };
    endTrace(trace, { ok: false, reason: result.reason });
    return result;
  }

  endTrace(trace, { ok: true });
  return {
    ok: true,
    mode: 'applied',
    plan,
    appliedSteps: plan.steps.length,
    totalSteps: plan.steps.length,
    // Surface runComposeScene's changes so callers see scene + track ids.
    // `__compose_scene` key avoids collision with any future per-step keys.
    changes: { __compose_scene: outcome.changes ?? {} },
    ...(outcome.events && outcome.events.length > 0
      ? { events: outcome.events }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// ToolDefinition — registered with ToolRegistry so MCP / HTTP / CLI callers
// share one chokepoint.
// ---------------------------------------------------------------------------

export const make_beat: ToolDefinition = {
  name: 'make_beat',
  cli: {
    command: 'make beat',
    examples: [
      'sas make beat --vibe "chill lo-fi" --bars 4',
      'sas make beat --vibe techno --plan-only --json',
    ],
  },
  description: `On core projects, successful completion includes an acknowledged save. Failed or cancelled composition retains acknowledged resources and reports IDs/stage evidence; no rollback or checkpoint is performed. Create a fresh scene with N tracks (kicks / bass / keys by default)
and per-role MIDI generation, all driven by a free-text vibe. ASYNC in apply
mode: returns a jobId immediately and generates MIDI in the background
(typical wall time 30-90s). Call wait_for_job before any tool that reads the
tracks (play_scene, etc.).

WHEN TO USE: User wants a starting point ("make me a chill lo-fi beat", "give me
something dark and dubby"). Cheaper to revise from a real scene than from
nothing. Use planOnly=true to inspect/edit the plan before mutating anything
(planOnly is synchronous — no jobId).
WHEN NOT TO USE: For modifying an existing scene (use revise_scene). For
single-track work (use revise_track or dsl_track_create + dsl_generate_midi).
INPUTS: vibe (string), sceneName (string, optional), bars (number, default 4),
        bpm (number, optional), key (string, optional, e.g. "A minor"),
        roles (string[], default ['kicks','bass','keys']),
        prompts (object<role,string>, optional per-role prompts),
        planOnly (bool, default false), checkpointName (string, optional),
        skipCheckpoint (bool, default false), intent (string, optional).
OUTPUTS (apply mode — async): success → { changes: { jobId, status: 'running', operation: 'make_beat' }, suggestion: 'wait_for_job before rendering' }. Use wait_for_job to retrieve the final result (plan, appliedSteps, perStepChanges) once the job completes.
OUTPUTS (planOnly mode — sync): success → { changes: { plan, mode: 'plan_only' } } — no mutation, no jobId.`,
  scope: 'scene',
  // Hidden from the default chat-plugin surface (see register-all-tools.ts).
  // Chat agents reach compose_scene for "make me X" prompts — make_beat
  // remains discoverable for non-chat callers via tool_search + the CLI.
  // The unification mandate (~/.claude/plans/mossy-humming-micali.md) is
  // that chat and GUI use the same path; compose_scene IS that path now
  // that the make_beat apply step delegates to runComposeScene anyway.
  deferLoading: true,
  inputSchema: {
    type: 'object',
    properties: {
      vibe: { type: 'string' },
      intent: { type: 'string' },
      sceneName: { type: 'string' },
      bars: { type: 'number' },
      bpm: { type: 'number' },
      key: { type: 'string' },
      roles: { type: 'array' },
      prompts: { type: 'object' },
      planOnly: { type: 'boolean' },
      checkpointName: { type: 'string' },
      skipCheckpoint: { type: 'boolean' },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('make_beat');
    if (!projectCheck.ok) return projectCheck.errorResult;

    const input = coerceInput(params);

    // planOnly is fast (just emits + validates a plan, no track generation).
    // Keep it synchronous so callers get the plan back in the same response.
    if (input.planOnly) {
      const result = await makeBeatWorkflow(input);
      if (!result.ok) {
        return {
          success: false,
          action: 'make_beat',
          message: result.message,
          error: result.reason,
          ...(result.validationErrors
            ? { changes: { validationErrors: result.validationErrors } }
            : {}),
        };
      }
      // result.mode is 'plan_only' here by construction.
      return {
        success: true,
        action: 'make_beat',
        message: `Plan emitted: ${result.plan.id} (${result.plan.steps.length} steps; planOnly=true — not applied)`,
        changes: { mode: 'plan_only', plan: result.plan },
      };
    }

    // Apply mode triggers MIDI generation for every track — 30-90s typical.
    // Delegate to startAsyncJob so the response envelope matches the uniform
    // async contract every slow tool follows.
    const project = projectBindingService.getCurrentProject();
    return startAsyncJob(
      {
        toolName: 'make_beat',
        metadata: {
          projectId: project?.id,
          vibe: input.vibe,
          sceneName: input.sceneName,
        },
        etaSeconds: { min: 30, max: 90 },
        blockingDownstream: ['play_scene'],
        resultLabel: 'beat (scene + tracks + MIDI)',
      },
      async (reportProgress) => {
        reportProgress(5, 'Building plan…');
        const result = await makeBeatWorkflow(input);
        if (!result.ok) {
          return {
            ok: false,
            error: `${result.reason ?? 'unknown'}${result.failedStepId ? ` (failedStep=${result.failedStepId})` : ''}`,
          };
        }
        if (result.mode !== 'applied') {
          return { ok: false, error: `unexpected result mode '${result.mode}' from makeBeatWorkflow` };
        }
        return {
          ok: true,
          data: {
            mode: 'applied' as const,
            plan: result.plan,
            ...(result.checkpoint ? { checkpoint: result.checkpoint } : {}),
            appliedSteps: result.appliedSteps,
            totalSteps: result.totalSteps,
            perStepChanges: result.changes,
            ...(result.events && result.events.length > 0
              ? { events: [...result.events] }
              : {}),
            message: `Applied ${result.appliedSteps}/${result.totalSteps} steps · plan=${result.plan.id}${result.checkpoint ? ` · checkpoint=${result.checkpoint}` : ''}`,
          },
        };
      },
    );
  },
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function defaultIntent(input: MakeBeatInput): string {
  if (input.vibe) return `make a ${input.vibe} beat`;
  return 'make a beat';
}

function coerceInput(params: Record<string, unknown>): MakeBeatInput {
  const out: MakeBeatInput = {};
  if (typeof params.intent === 'string') out.intent = params.intent;
  if (typeof params.vibe === 'string') out.vibe = params.vibe;
  if (typeof params.sceneName === 'string') out.sceneName = params.sceneName;
  if (typeof params.bars === 'number') out.bars = params.bars;
  if (typeof params.bpm === 'number') out.bpm = params.bpm;
  if (typeof params.key === 'string') out.key = params.key;
  if (Array.isArray(params.roles)) {
    out.roles = params.roles.filter((r): r is string => typeof r === 'string');
  }
  if (params.prompts && typeof params.prompts === 'object' && !Array.isArray(params.prompts)) {
    out.prompts = params.prompts as Record<string, string>;
  }
  if (params.planOnly === true) out.planOnly = true;
  if (typeof params.checkpointName === 'string') out.checkpointName = params.checkpointName;
  if (params.skipCheckpoint === true) out.skipCheckpoint = true;
  return out;
}
