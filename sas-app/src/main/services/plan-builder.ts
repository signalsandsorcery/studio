/**
 * Plan builder — translate a typed intent into a Plan artifact.
 *
 * For each PlanType, this module produces a fully-typed Plan whose
 * `steps` are deterministic ToolRegistry calls. The plan is JSON
 * the agent can read, edit, validate, and apply *or* reject.
 *
 * Builders are pure functions of their inputs (plus current project
 * context, read once at build time). They don't mutate state — they
 * just plan.
 *
 * Naming: every PlanType has a `build<PascalCaseType>Plan(input)`
 * function. The router (`buildPlanForIntent`) inspects free-text
 * intent + the existing goal-router (Phase 4) to pick a type when
 * the caller doesn't specify one.
 */

import { randomUUID } from 'crypto';
import type {
  Plan,
  PlanCreatedBy,
  PlanStep,
  PlanType,
} from '../../shared/types/agent-plan';
import { resolveGoalToTool } from './goal-router';

const PLAN_SCHEMA_VERSION = 1 as const;

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface BuildPlanContext {
  /** Source of the build call — drives plan metadata + checkpoint TTL. */
  createdBy: PlanCreatedBy;
  /** Composite tool that triggered this plan (e.g. 'make_beat'). */
  toolOrigin?: string;
}

export interface SceneCreateInput {
  intent: string;
  vibe?: string;
  sceneName?: string;
  bars?: number;
  bpm?: number;
  key?: string;
  /**
   * Roles to populate. Each gets a `dsl_track_create` + `dsl_generate_midi`
   * step pair. Default: ['kicks', 'bass', 'keys'] (covers a 3-track
   * playable scene per Phase 5 §make_beat).
   */
  roles?: string[];
  /** Per-role generation prompts. Defaults derived from vibe + role. */
  prompts?: Record<string, string>;
}

export interface TrackReviseInput {
  intent: string;
  trackId: string;
  direction: string;
  lock?: ReadonlyArray<'key' | 'rhythm' | 'register'>;
  /** Optional override of the track's recorded role for prompt composition. */
  role?: string;
  /** Optional bar count override. */
  bars?: number;
  /** Optional priorMidiSummary — agents can pass this to skip the read step. */
  priorMidiSummary?: string;
}

export interface SceneReviseInput {
  intent: string;
  sceneId?: string;
  direction: string;
  scope?: 'all' | 'harmony' | 'rhythm';
}

export interface TransitionCreateInput {
  intent: string;
  fromSceneId: string;
  toSceneId: string;
  bars?: number;
}

export interface MixBalanceInput {
  intent: string;
  sceneId?: string;
  style?: string;
}

export interface RenderPreviewInput {
  intent: string;
  sceneId?: string;
  trackId?: string;
  refresh?: boolean;
}

// ---------------------------------------------------------------------------
// PlanType-specific builders
// ---------------------------------------------------------------------------

/**
 * Build a `scene_create` plan that creates a scene + N tracks + MIDI
 * generation per role. Idempotent step ids; outputs from earlier steps
 * (sceneId, per-track ids) flow forward via `${steps.<id>.outputs.<key>}`
 * placeholders the executor resolves at run-time.
 */
export function buildSceneCreatePlan(
  input: SceneCreateInput,
  ctx: BuildPlanContext
): Plan {
  const id = newPlanId('scene_create');
  const sceneName = input.sceneName ?? defaultSceneName(input.vibe);
  const roles = input.roles ?? ['kicks', 'bass', 'keys'];
  const bars = input.bars ?? 4;
  const steps: PlanStep[] = [];

  // Step 0: scene_create
  steps.push({
    id: `${id}.0.scene_create`,
    type: 'scene_create',
    inputs: {
      name: sceneName,
      barLength: bars,
    },
    label: `Create scene '${sceneName}' (${bars} bars)`,
    compensate: {
      tool: 'scene_delete',
      args: { sceneId: `\${steps.${id}.0.scene_create.outputs.sceneId}` },
    },
    status: 'pending',
  });

  // Steps 1..N: per-role track + MIDI
  roles.forEach((role, idx) => {
    const trackName = capitalize(role);
    const trackStepId = `${id}.${idx * 2 + 1}.dsl_track_create`;
    steps.push({
      id: trackStepId,
      type: 'dsl_track_create',
      inputs: {
        name: trackName,
        role,
        sceneId: `\${steps.${id}.0.scene_create.outputs.sceneId}`,
      },
      label: `Add track '${trackName}' (role=${role})`,
      compensate: {
        tool: 'dsl_track_delete',
        args: { trackId: `\${steps.${trackStepId}.outputs.trackId}` },
      },
      status: 'pending',
    });

    steps.push({
      id: `${id}.${idx * 2 + 2}.dsl_generate_midi`,
      type: 'dsl_generate_midi',
      inputs: {
        trackGuid: `\${steps.${trackStepId}.outputs.trackId}`,
        track: trackName,
        description: input.prompts?.[role] ?? defaultPrompt(role, input.vibe),
        bars,
        ...(input.key ? { key: input.key } : {}),
      },
      label: `Generate ${role} MIDI`,
      // generate_midi has no inverse beyond rolling back the parent track.
      status: 'pending',
    });
  });

  return wrap(id, input.intent, 'scene_create', steps, ctx, {
    project_bound: true,
    bpm: input.bpm,
    key: input.key,
    bars,
    roles,
  });
}

/**
 * Build a `track_revise` plan. Uses `dsl_generate_midi` with a composed
 * prompt that includes the prior MIDI summary + the user's direction.
 * Locks are applied as post-process flags the agent can verify after
 * apply.
 */
export function buildTrackRevisePlan(
  input: TrackReviseInput,
  ctx: BuildPlanContext
): Plan {
  const id = newPlanId('track_revise');
  const composedPrompt = composeRevisePrompt({
    priorSummary: input.priorMidiSummary,
    direction: input.direction,
    locks: input.lock,
  });

  const steps: PlanStep[] = [
    {
      id: `${id}.0.dsl_generate_midi`,
      type: 'dsl_generate_midi',
      inputs: {
        trackGuid: input.trackId,
        description: composedPrompt,
        ...(input.bars ? { bars: input.bars } : {}),
        ...(input.role ? { role: input.role } : {}),
      },
      label: `Revise track '${input.trackId}': ${truncate(input.direction, 60)}`,
      status: 'pending',
    },
  ];

  return wrap(id, input.intent, 'track_revise', steps, ctx, {
    project_bound: true,
    scene_active: true,
    track_ids: [input.trackId],
  });
}

/**
 * Build a `scene_revise` plan — intended to be expanded by the
 * executor into per-track `track_revise` steps after reading the scene's
 * current track list. v1 emits a single composite step that the
 * `revise_scene` tool handler unrolls; that keeps this builder pure.
 */
export function buildSceneRevisePlan(
  input: SceneReviseInput,
  ctx: BuildPlanContext
): Plan {
  const id = newPlanId('scene_revise');
  const steps: PlanStep[] = [
    {
      id: `${id}.0.scene_revise`,
      type: 'scene_revise', // synthetic — handled by revise-scene tool
      inputs: {
        sceneId: input.sceneId ?? null,
        direction: input.direction,
        scope: input.scope ?? 'all',
      },
      label: `Revise scene (scope=${input.scope ?? 'all'}): ${truncate(input.direction, 60)}`,
      status: 'pending',
    },
  ];
  return wrap(id, input.intent, 'scene_revise', steps, ctx, {
    project_bound: true,
    scene_active: true,
    ...(input.sceneId ? { scene_id: input.sceneId } : {}),
  });
}

export function buildTransitionCreatePlan(
  input: TransitionCreateInput,
  ctx: BuildPlanContext
): Plan {
  const id = newPlanId('transition_create');
  const steps: PlanStep[] = [
    {
      id: `${id}.0.create_transition_scene`,
      type: 'create_transition_scene',
      inputs: {
        fromScene: input.fromSceneId,
        toScene: input.toSceneId,
        barLength: input.bars ?? 4,
      },
      label: `Create transition (${input.bars ?? 4} bars)`,
      status: 'pending',
    },
  ];
  return wrap(id, input.intent, 'transition_create', steps, ctx, {
    project_bound: true,
  });
}

export function buildMixBalancePlan(
  input: MixBalanceInput,
  ctx: BuildPlanContext
): Plan {
  const id = newPlanId('mix_balance');
  const steps: PlanStep[] = [
    {
      id: `${id}.0.mix_balance`,
      type: 'mix_balance', // synthetic — handled by mix tool (Commit C)
      inputs: {
        sceneId: input.sceneId ?? null,
        style: input.style ?? 'default',
      },
      label: `Mix balance (style=${input.style ?? 'default'})`,
      status: 'pending',
    },
  ];
  return wrap(id, input.intent, 'mix_balance', steps, ctx, {
    project_bound: true,
    scene_active: true,
  });
}

export function buildRenderPreviewPlan(
  input: RenderPreviewInput,
  ctx: BuildPlanContext
): Plan {
  const id = newPlanId('render_preview');
  const steps: PlanStep[] = [
    {
      id: `${id}.0.audio_preview`,
      type: 'audio_preview',
      inputs: {
        ...(input.sceneId ? { sceneId: input.sceneId } : {}),
        ...(input.trackId ? { trackId: input.trackId } : {}),
        ...(input.refresh !== undefined ? { refresh: input.refresh } : {}),
      },
      label: `Preview ${input.trackId ? `track '${input.trackId}'` : `scene '${input.sceneId ?? 'current'}'`}`,
      status: 'pending',
    },
  ];
  return wrap(id, input.intent, 'render_preview', steps, ctx, {
    project_bound: true,
  });
}

// ---------------------------------------------------------------------------
// Free-text intent → plan router
// ---------------------------------------------------------------------------

export interface BuildFromIntentResult {
  plan: Plan;
  /** What the router decided about the intent. */
  routing: {
    matched_keyword?: string;
    type: PlanType;
    role_hint?: string;
  };
}

/**
 * Reuse the Phase 4 goal-router to pick a PlanType from free text.
 * Falls back to `render_preview` when nothing matches (read-only — safe
 * default for an ambiguous first-turn intent).
 */
export function buildPlanFromIntent(
  intent: string,
  ctx: BuildPlanContext
): BuildFromIntentResult {
  const route = resolveGoalToTool(intent);

  // Map tool -> plan type
  let type: PlanType = 'render_preview';
  if (route) {
    switch (route.tool) {
      case 'compose_scene':
      case 'make_beat':
        type = 'scene_create';
        break;
      case 'create_transition_scene':
        type = 'transition_create';
        break;
      case 'revise_track':
        type = 'track_revise';
        break;
      case 'revise_scene':
        type = 'scene_revise';
        break;
      case 'summarize_project':
        // Read-only — no mutation plan; fall through to render_preview which
        // produces a no-op plan when applied. Callers route through the
        // composite tool directly.
        type = 'render_preview';
        break;
      case 'dsl_generate_midi':
      case 'dsl_generate_drums':
        type = 'scene_create';
        break;
      case 'dsl_play':
        type = 'render_preview';
        break;
    }
  }

  let plan: Plan;
  switch (type) {
    case 'scene_create':
      plan = buildSceneCreatePlan(
        {
          intent,
          vibe: intent,
          ...(route?.role ? { roles: rolesForLeadingRole(route.role) } : {}),
        },
        ctx
      );
      break;
    case 'transition_create':
      // Without explicit fromSceneId/toSceneId we emit a stub that
      // the validator will flag with a clear suggestedFix.
      plan = buildTransitionCreatePlan(
        { intent, fromSceneId: '', toSceneId: '' },
        ctx
      );
      break;
    case 'render_preview':
    default:
      plan = buildRenderPreviewPlan({ intent }, ctx);
      break;
  }

  return {
    plan,
    routing: {
      matched_keyword: route?.matched.keyword,
      type,
      ...(route?.role ? { role_hint: route.role } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

function wrap(
  id: string,
  intent: string,
  type: PlanType,
  steps: PlanStep[],
  ctx: BuildPlanContext,
  preconditions: Plan['preconditions']
): Plan {
  return {
    id,
    intent,
    type,
    preconditions,
    steps,
    rollback: { strategy: 'checkpoint_undo' },
    metadata: {
      created_at: new Date().toISOString(),
      created_by: ctx.createdBy,
      ...(ctx.toolOrigin ? { tool_origin: ctx.toolOrigin } : {}),
      plan_schema_version: PLAN_SCHEMA_VERSION,
    },
  };
}

function newPlanId(type: PlanType): string {
  const ts = Date.now().toString(36);
  const short = randomUUID().slice(0, 6);
  return `plan-${type}-${ts}-${short}`;
}

function defaultSceneName(vibe?: string): string {
  if (!vibe) return 'New Scene';
  // Two-word title-case derived from the first ~20 chars of vibe.
  const cleaned = vibe.trim().slice(0, 24);
  return cleaned.length === 0 ? 'New Scene' : capitalizeWords(cleaned);
}

function defaultPrompt(role: string, vibe?: string): string {
  const v = vibe ? `${vibe} — ` : '';
  switch (role) {
    case 'kicks':
    case 'drums':
      return `${v}drum pattern matching the vibe`;
    case 'bass':
    case '808s':
      return `${v}bass part that locks with the kick`;
    case 'keys':
    case 'pads':
    case 'chords':
      return `${v}harmonic part — chords or pads to set the mood`;
    case 'lead':
    case 'arp':
      return `${v}lead/arp melodic part`;
    default:
      return `${v}${role} part`;
  }
}

function rolesForLeadingRole(role: string): string[] {
  // When the goal-router infers a leading role (e.g. "make me a bassline"),
  // emit a single-track plan instead of a 3-track scene.
  return [role];
}

function composeRevisePrompt(args: {
  priorSummary?: string;
  direction: string;
  locks?: ReadonlyArray<'key' | 'rhythm' | 'register'>;
}): string {
  const lines: string[] = [];
  if (args.priorSummary) {
    lines.push(`Prior MIDI: ${args.priorSummary}.`);
  }
  lines.push(`Direction: ${args.direction}.`);
  if (args.locks && args.locks.length > 0) {
    lines.push(`Preserve: ${args.locks.join(', ')}.`);
  }
  return lines.join(' ');
}

function capitalize(s: string): string {
  return s.length === 0 ? s : s.charAt(0).toUpperCase() + s.slice(1);
}

function capitalizeWords(s: string): string {
  return s
    .split(/\s+/)
    .map(capitalize)
    .join(' ');
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : `${s.slice(0, n - 1)}…`;
}
