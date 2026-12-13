/**
 * revise_scene — agent-friendly composite that emits a multi-step Plan
 * to revise every track in a scene (filtered by scope) and (by default)
 * auto-applies it. Phase 5C plan-emitter.
 *
 * Distinct from `buildSceneRevisePlan` (plan-builder.ts) which emits a
 * synthetic single-step plan: this composite *eagerly expands* the scene
 * into N concrete `dsl_generate_midi` steps before validation, so the
 * executor never has to handle the synthetic `scene_revise` step type.
 *
 * Scope filter:
 *   - `all`     — every track in the scene gets revised.
 *   - `harmony` — only HARMONIC_INSTRUMENT_TYPES (bass / keys / pads /
 *                 strings / lead / arp / chords / ...).
 *   - `rhythm`  — only NEUTRAL_INSTRUMENT_TYPES (drums / kicks / perc /
 *                 fx / ...).
 *
 * Tracks without an `engine_track_id` (orphaned in the DB but not yet
 * realized in the legacy engine) are skipped — `dsl_generate_midi` needs the
 * engine GUID. Tracks without a `role` are skipped under the harmony /
 * rhythm scopes (no membership signal); they're included under `all`.
 */

import { LegacyDatabaseRetiredError } from '../../../music-engine/legacy-db-retirement';
import { randomUUID } from 'crypto';
import type {
  ToolDefinition,
  OperationResult,
} from '../../../shared/types/tool-registry.types';
import type {
  Plan,
  PlanStep,
  PlanCreatedBy,
} from '../../../shared/types/agent-plan';
import {
  HARMONIC_INSTRUMENT_TYPES,
  NEUTRAL_INSTRUMENT_TYPES,
  type InstrumentType,
} from '../../../music-engine/constants/instrument-classification';
import { validatePlan } from '../../services/plan-validator';
import { executePlan } from '../../services/plan-executor';
import { projectBindingService } from '../../../music-engine/services/project-binding-service';
import { requireProjectAsync } from '../../tools/lib/prerequisites';
import {
  startTrace,
  recordPlanBuilt,
  recordValidation,
  recordApplyOutcome,
  endTrace,
} from '../../services/agent-trace-recorder';
import { startAsyncJob } from '../../services/async-job-helper';

export type ReviseSceneScope = 'all' | 'harmony' | 'rhythm';

export interface ReviseSceneInput {
  /** Scene to revise. Defaults to the active scene when omitted. */
  sceneId?: string;
  /** Free-text direction, e.g. "darker", "more energetic". */
  direction: string;
  /** Which subset of tracks to revise. Default 'all'. */
  scope?: ReviseSceneScope;
  /** Bar count override for each generation step. */
  bars?: number;
  /** Free-text intent — passed to plan.intent. */
  intent?: string;
  /** Source label — sets plan.metadata.created_by. */
  source?: PlanCreatedBy;
  /** Skip apply; return the plan for the caller to inspect. */
  planOnly?: boolean;
  /** Override the auto-checkpoint name. */
  checkpointName?: string;
  /** Skip auto-checkpoint when the caller has its own undo path. */
  skipCheckpoint?: boolean;
}

/** Slim DB-row shape exposed for testability — see `loadSceneTracks`. */
export interface SceneTrackForRevise {
  id: string;
  engine_track_id: string | null;
  display_name: string;
  role: string | null;
}

export interface ReviseScenePlanOnlyResult {
  ok: true;
  mode: 'plan_only';
  plan: Plan;
  /** Roles that matched the scope, in track order. */
  revisedRoles: string[];
}

export interface ReviseSceneAppliedResult {
  ok: true;
  mode: 'applied';
  plan: Plan;
  checkpoint?: string;
  appliedSteps: number;
  totalSteps: number;
  revisedRoles: string[];
  changes: Record<string, unknown>;
}

export interface ReviseSceneFailureResult {
  ok: false;
  reason:
    | 'missing_input'
    | 'no_active_scene'
    | 'no_tracks_in_scope'
    | 'plan_invalid'
    | 'apply_failed';
  message: string;
  validationErrors?: ReadonlyArray<{ path: string; code: string; message: string }>;
  failedStepId?: string;
  rolledBackTo?: string;
}

export type ReviseSceneResult =
  | ReviseScenePlanOnlyResult
  | ReviseSceneAppliedResult
  | ReviseSceneFailureResult;

// ---------------------------------------------------------------------------
// Workflow
// ---------------------------------------------------------------------------

/**
 * Inject hook for tests — production callers leave this `undefined` so
 * the workflow uses its real DB query. Tests set it to mock the
 * read-from-DB step without spinning up SQLite.
 */
export interface ReviseSceneDeps {
  /**
   * Returns the tracks belonging to the given (project, scene) pair.
   * Production impl reads `tracks` table; test impl supplies a stub.
   */
  loadSceneTracks?: (
    projectId: string,
    sceneId: string,
  ) => Promise<SceneTrackForRevise[]>;
}

export async function reviseSceneWorkflow(
  input: ReviseSceneInput,
  deps: ReviseSceneDeps = {},
): Promise<ReviseSceneResult> {
  if (!input.direction || typeof input.direction !== 'string' || input.direction.trim() === '') {
    return {
      ok: false,
      reason: 'missing_input',
      message: 'revise_scene requires a non-empty direction.',
    };
  }

  const project = projectBindingService.getCurrentProject();
  if (!project) {
    return {
      ok: false,
      reason: 'missing_input',
      message: 'No project is bound — open or create one first.',
    };
  }

  const sceneId = input.sceneId ?? project.activeSceneId ?? null;
  if (!sceneId) {
    return {
      ok: false,
      reason: 'no_active_scene',
      message:
        'No scene specified and no scene is active. Pass sceneId or activate a scene first.',
    };
  }

  const scope: ReviseSceneScope = input.scope ?? 'all';
  const intent = input.intent ?? `revise scene (${scope}): ${input.direction}`;

  // Phase 5D — opt-in trace recording. Started after sceneId is resolved
  // so the run context is rich; missing-input failures stay unrecorded
  // (they're misuse, not signal worth harvesting).
  const trace = startTrace({
    intent,
    tool: 'revise_scene',
    source: input.source ?? 'workflow',
    context: {
      sceneId,
      direction: input.direction,
      scope,
      ...(input.bars !== undefined ? { bars: input.bars } : {}),
      planOnly: input.planOnly === true,
    },
  });

  const loader = deps.loadSceneTracks ?? defaultLoadSceneTracks;
  const allTracks = await loader(project.id, sceneId);

  const filtered = filterTracksByScope(allTracks, scope);
  if (filtered.length === 0) {
    const result: ReviseSceneFailureResult = {
      ok: false,
      reason: 'no_tracks_in_scope',
      message:
        scope === 'all'
          ? `Scene '${sceneId}' has no tracks to revise.`
          : `Scene '${sceneId}' has no '${scope}' tracks to revise.`,
    };
    endTrace(trace, { ok: false, reason: result.reason });
    return result;
  }
  const plan = buildScenePlanForTracks(sceneId, filtered, input, intent);

  const revisedRoles = filtered.map((t) => t.role ?? 'unclassified');
  recordPlanBuilt(trace, plan);

  if (input.planOnly) {
    endTrace(trace, { ok: true, reason: 'plan_only' });
    return { ok: true, mode: 'plan_only', plan, revisedRoles };
  }

  const validation = await validatePlan(plan);
  recordValidation(trace, validation);
  if (!validation.valid) {
    const result: ReviseSceneFailureResult = {
      ok: false,
      reason: 'plan_invalid',
      validationErrors: validation.errors.map((e) => ({
        path: e.path,
        code: e.code,
        message: e.message,
      })),
      message: `revise_scene plan is invalid (${validation.errors.length} error${validation.errors.length === 1 ? '' : 's'}). First: ${validation.errors[0]?.message ?? 'unknown'}`,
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
    endTrace(trace, { ok: false, reason: 'apply_failed' });
    return {
      ok: false,
      reason: 'apply_failed',
      message: outcome.error,
      ...(outcome.failed_step_id ? { failedStepId: outcome.failed_step_id } : {}),
      ...(outcome.rolled_back_to ? { rolledBackTo: outcome.rolled_back_to } : {}),
    };
  }

  endTrace(trace, { ok: true });
  return {
    ok: true,
    mode: 'applied',
    plan: outcome.plan,
    ...(outcome.apply.checkpoint ? { checkpoint: outcome.apply.checkpoint } : {}),
    appliedSteps: outcome.apply.applied_steps,
    totalSteps: outcome.apply.total_steps,
    revisedRoles,
    changes: outcome.changes,
  };
}

// ---------------------------------------------------------------------------
// ToolDefinition
// ---------------------------------------------------------------------------

export const revise_scene: ToolDefinition = {
  name: 'revise_scene',
  cli: {
    command: 'revise scene',
    examples: [
      'sas revise scene --direction "darker"',
      'sas revise scene --scene-id Verse --direction "more sparse" --scope rhythm',
      'sas revise scene --scope harmony --direction "jazzier" --plan-only --json',
    ],
  },
  description: `Revise every track in a scene (or a scope-filtered subset) with
one composed direction. Eagerly expands into N typed dsl_generate_midi steps
before validation; auto-applies with a checkpoint by default.

WHEN TO USE: Whole-scene direction changes ("darker", "more energy", "jazzier")
where the user wants harmony OR rhythm OR everything to move in lock-step.
WHEN NOT TO USE: For one part (use revise_track). For structural changes that
add or remove tracks (use make_beat to start over). For pure mix tweaks (use
batch FX tools).
INPUTS: sceneId (string, optional — defaults to active scene),
        direction (string, required),
        scope ('all'|'harmony'|'rhythm', default 'all'),
        bars (number, optional), planOnly (bool, default false),
        checkpointName (string, optional), skipCheckpoint (bool, default false).
OUTPUTS: success → { changes: { plan, mode, revisedRoles, checkpoint?, appliedSteps?, totalSteps? } }.
         planOnly mode → { changes: { plan, mode: 'plan_only', revisedRoles } }.`,
  scope: 'scene',
  inputSchema: {
    type: 'object',
    properties: {
      sceneId: { type: 'string' },
      direction: { type: 'string' },
      scope: { type: 'string', description: "'all' | 'harmony' | 'rhythm'" },
      bars: { type: 'number' },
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
    required: ['direction'],
  },
  async handler(params): Promise<OperationResult> {
    // (1) Sync project gate.
    const projectCheck = await requireProjectAsync('revise_scene');
    if (!projectCheck.ok) return projectCheck.errorResult;

    const input = coerceInput(params);

    // planOnly path stays SYNC — pure plan emission, no LLM regeneration.
    if (input.planOnly) {
      const result = await reviseSceneWorkflow(input);
      if (!result.ok) {
        const changes: Record<string, unknown> = {};
        if (result.validationErrors) changes.validationErrors = result.validationErrors;
        if (result.failedStepId) changes.failedStepId = result.failedStepId;
        if (result.rolledBackTo) changes.rolledBackTo = result.rolledBackTo;
        return {
          success: false,
          action: 'revise_scene',
          message: result.message,
          error: result.reason,
          ...(Object.keys(changes).length ? { changes } : {}),
        };
      }
      if (result.mode !== 'plan_only') {
        return {
          success: false,
          action: 'revise_scene',
          message: `Unexpected result mode in planOnly path: ${result.mode}`,
          error: 'unexpected_mode',
        };
      }
      return {
        success: true,
        action: 'revise_scene',
        message: `Plan emitted: ${result.plan.id} (${result.plan.steps.length} steps; planOnly=true — not applied)`,
        changes: {
          mode: 'plan_only',
          plan: result.plan,
          revisedRoles: result.revisedRoles,
        },
      };
    }

    // (2) Apply mode — wraps the N-step LLM regeneration in an async job.
    const project = projectBindingService.getCurrentProject();
    const depsRaw = params.dependsOn;
    const dependsOn = Array.isArray(depsRaw) && depsRaw.every((d) => typeof d === 'string')
      ? (depsRaw as string[])
      : undefined;

    return startAsyncJob(
      {
        toolName: 'revise_scene',
        metadata: {
          projectId: project?.id,
          sceneId: input.sceneId,
          direction: input.direction,
          scope: input.scope,
        },
        etaSeconds: { min: 15, max: 60 },
        blockingDownstream: ['play_scene'],
        resultLabel: 'scene revision',
        dependsOn,
      },
      async (reportProgress) => {
        reportProgress(5, 'Building scene-revise plan…');
        const result = await reviseSceneWorkflow(input);
        if (!result.ok) {
          return {
            ok: false,
            error: `${result.reason ?? 'unknown'}${result.failedStepId ? ` (failedStep=${result.failedStepId})` : ''}`,
          };
        }
        if (result.mode !== 'applied') {
          return { ok: false, error: `unexpected result mode '${result.mode}' from reviseSceneWorkflow` };
        }
        return {
          ok: true,
          data: {
            success: true,
            action: 'revise_scene',
            message: `Applied ${result.appliedSteps}/${result.totalSteps} steps · plan=${result.plan.id}${result.checkpoint ? ` · checkpoint=${result.checkpoint}` : ''}`,
            changes: {
              mode: 'applied' as const,
              plan: result.plan,
              revisedRoles: result.revisedRoles,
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
// Internals — exported for tests
// ---------------------------------------------------------------------------

export function filterTracksByScope(
  tracks: ReadonlyArray<SceneTrackForRevise>,
  scope: ReviseSceneScope,
): SceneTrackForRevise[] {
  if (scope === 'all') {
    // Even under 'all' we still need an engine GUID to call dsl_generate_midi.
    return tracks.filter((t) => Boolean(t.engine_track_id));
  }
  const membershipSet =
    scope === 'harmony' ? HARMONIC_INSTRUMENT_TYPES : NEUTRAL_INSTRUMENT_TYPES;
  return tracks.filter((t) => {
    if (!t.engine_track_id) return false;
    if (!t.role) return false;
    return membershipSet.has(t.role as InstrumentType);
  });
}

/**
 * The scene_revise plan over already-filtered tracks: one `dsl_generate_midi` step per track. Pure (no I/O). S-639 B6:
 * the core route (tools/core/core-revise-handlers.ts) builds its plan here too, from the document's tracks.
 */
export function buildScenePlanForTracks(
  sceneId: string,
  filtered: ReadonlyArray<SceneTrackForRevise>,
  input: ReviseSceneInput,
  intent: string,
): Plan {
  const planId = newPlanId();
  const steps: PlanStep[] = filtered.map((track, idx) => buildReviseStep(planId, idx, track, input));
  return {
    id: planId,
    intent,
    type: 'scene_revise',
    preconditions: {
      project_bound: true,
      scene_active: true,
      scene_id: sceneId,
      track_ids: filtered.map((t) => t.engine_track_id ?? t.id),
    },
    steps,
    rollback: { strategy: 'checkpoint_undo' },
    metadata: {
      created_at: new Date().toISOString(),
      created_by: input.source ?? 'workflow',
      tool_origin: 'revise_scene',
      plan_schema_version: 1,
    },
  };
}

function buildReviseStep(
  planId: string,
  idx: number,
  track: SceneTrackForRevise,
  input: ReviseSceneInput,
): PlanStep {
  const role = track.role ?? 'unclassified';
  const description = composeRevisePromptForTrack(track.display_name, role, input.direction);
  const trackGuid = track.engine_track_id ?? track.id;
  return {
    id: `${planId}.${idx}.dsl_generate_midi`,
    type: 'dsl_generate_midi',
    inputs: {
      trackGuid,
      track: track.display_name,
      description,
      ...(input.bars ? { bars: input.bars } : {}),
      ...(track.role ? { role: track.role } : {}),
    },
    label: `Revise '${track.display_name}' (${role}): ${truncate(input.direction, 40)}`,
    status: 'pending',
  };
}

function composeRevisePromptForTrack(
  trackName: string,
  role: string,
  direction: string,
): string {
  return `Revise the ${role} track '${trackName}'. Direction: ${direction}.`;
}

async function defaultLoadSceneTracks(
  projectId: string,
  sceneId: string,
): Promise<SceneTrackForRevise[]> {
  // The scene's tracks were the retired music DB's (D-672).
  throw new LegacyDatabaseRetiredError(`scene_revise: tracks of ${sceneId} in ${projectId}`);
}

function newPlanId(): string {
  const ts = Date.now().toString(36);
  const short = randomUUID().slice(0, 6);
  return `plan-scene_revise-${ts}-${short}`;
}

export function coerceInput(params: Record<string, unknown>): ReviseSceneInput {
  const out: ReviseSceneInput = {
    direction: typeof params.direction === 'string' ? params.direction : '',
  };
  if (typeof params.sceneId === 'string') out.sceneId = params.sceneId;
  if (params.scope === 'all' || params.scope === 'harmony' || params.scope === 'rhythm') {
    out.scope = params.scope;
  }
  if (typeof params.bars === 'number') out.bars = params.bars;
  if (typeof params.intent === 'string') out.intent = params.intent;
  if (params.planOnly === true) out.planOnly = true;
  if (typeof params.checkpointName === 'string') out.checkpointName = params.checkpointName;
  if (params.skipCheckpoint === true) out.skipCheckpoint = true;
  return out;
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}
