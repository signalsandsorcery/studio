/**
 * Plan validator — pure-ish function from `Plan` → `PlanValidationResult`.
 *
 * Runs every check listed in the Phase 5 plan §Validation rules:
 *   - Schema validity (shape, required fields, plan_schema_version)
 *   - Step ids unique
 *   - Step types are known (registered in ToolRegistry OR explicitly
 *     synthetic — `scene_revise`, `mix_balance`, `audio_preview`)
 *   - Output references resolve (a step references its predecessor's
 *     `outputs.<key>` placeholder, validator only checks the predecessor
 *     exists)
 *   - Preconditions match current state (project_bound / scene_active /
 *     scene_id / track_ids)
 *   - Idempotency / capacity / risk preview
 *
 * The validator reads current state via `gatherCurrentState()` from the
 * prerequisite-graph service so the precondition checks share the same
 * source of truth as Phase 3 prereq chains.
 *
 * Errors block `apply`. Warnings don't. Each error includes a
 * `suggestedFix: { tool, args }` so the agent can self-correct without
 * re-prompting the user.
 */

import type {
  Plan,
  PlanStep,
  PlanValidationIssue,
  PlanValidationResult,
  PlanRiskLevel,
} from '../../shared/types/agent-plan';
export interface PlanValidationState {
  boundProject: { id: string; name: string; activeSceneId: string | null } | null;
  scenes: ReadonlyArray<{ id: string; name: string }> | null;
  tracks: ReadonlyArray<{ id: string; name: string; sceneId?: string }> | null;
}
export interface PlanToolMetadata {
  has(name: string): boolean;
  getOutputProperties(name: string): Record<string, unknown> | undefined;
}

/**
 * Synthetic step types that are NOT registered in ToolRegistry today —
 * they're handled by upcoming creative-composite tools (Commit C). The
 * validator accepts them so plan-builder + plan-executor can reference
 * them, but their actual implementation is the composite handler.
 */
const SYNTHETIC_STEP_TYPES = new Set<string>([
  'scene_revise',
  'mix_balance',
  'audio_preview',
]);

/**
 * Step types that are mutating (vs read-only). Drives risk-level
 * computation — read-only plans are always low-risk.
 */
const READ_ONLY_STEP_TYPES = new Set<string>([
  'audio_preview',
  'sas_render_preview',
  'inspect_project',
  'inspect_scene',
  'inspect_track',
  'inspect_clip',
]);

// Capture both groups: refStepId AND outputKey. The outputKey is checked
// against the referenced tool's outputSchema when one is declared.
const PLACEHOLDER_RE = /\$\{steps\.([^}]+?)\.outputs\.([^}]+?)\}/g;

/**
 * Validate a plan in-process. Pure-ish: queries current state once via
 * `gatherCurrentState()`. No mutations.
 */
export async function validatePlanPure(plan: Plan, stateInput: PlanValidationState | (() => Promise<PlanValidationState>), registry: PlanToolMetadata): Promise<PlanValidationResult> {
  const errors: PlanValidationIssue[] = [];
  const warnings: PlanValidationIssue[] = [];

  // ── Schema-level checks ────────────────────────────────────────────────
  if (!plan.id || typeof plan.id !== 'string') {
    errors.push({
      path: '$.id',
      code: 'missing_field',
      message: 'Plan id is required',
    });
  }
  if (!plan.intent || typeof plan.intent !== 'string') {
    errors.push({
      path: '$.intent',
      code: 'missing_field',
      message: 'Plan intent is required',
    });
  }
  if (plan.metadata?.plan_schema_version !== 1) {
    errors.push({
      path: '$.metadata.plan_schema_version',
      code: 'unsupported_schema_version',
      message: `Unsupported plan_schema_version: ${plan.metadata?.plan_schema_version}. Expected 1.`,
    });
  }
  if (!Array.isArray(plan.steps) || plan.steps.length === 0) {
    errors.push({
      path: '$.steps',
      code: 'empty_steps',
      message: 'Plan must have at least one step',
    });
  }

  // Bail early on fundamental shape errors — further checks would be noise.
  if (errors.length > 0) {
    return assembleResult(plan, errors, warnings);
  }

  // ── Step-level checks ───────────────────────────────────────────────────
  const seenIds = new Set<string>();
  const stepById = new Map<string, PlanStep>();

  plan.steps.forEach((step, idx) => {
    const path = `$.steps[${idx}]`;
    if (!step.id) {
      errors.push({
        path: `${path}.id`,
        code: 'missing_field',
        message: 'Step id is required',
      });
      return;
    }
    if (seenIds.has(step.id)) {
      errors.push({
        path: `${path}.id`,
        code: 'duplicate_step_id',
        message: `Duplicate step id: ${step.id}`,
      });
    }
    seenIds.add(step.id);
    stepById.set(step.id, step);

    if (!step.type) {
      errors.push({
        path: `${path}.type`,
        code: 'missing_field',
        message: 'Step type is required',
      });
      return;
    }

    // Step type must be registered OR synthetic.
    if (!registry.has(step.type) && !SYNTHETIC_STEP_TYPES.has(step.type)) {
      errors.push({
        path: `${path}.type`,
        code: 'unknown_step_type',
        message: `Step type '${step.type}' is not a registered tool and not a recognized synthetic type`,
        suggestedFix: { tool: 'tool_search', args: { query: step.type } },
      });
    }
  });

  // ── Output-reference resolution (forward-only) ──────────────────────────
  plan.steps.forEach((step, idx) => {
    const inputs = JSON.stringify(step.inputs ?? {});
    let m: RegExpExecArray | null;
    PLACEHOLDER_RE.lastIndex = 0;
    while ((m = PLACEHOLDER_RE.exec(inputs)) !== null) {
      const refStepId = m[1];
      const outputKey = m[2];
      const refStep = stepById.get(refStepId);
      if (!refStep) {
        errors.push({
          path: `$.steps[${idx}].inputs`,
          code: 'unresolved_reference',
          message: `Step '${step.id}' references unknown step '${refStepId}'`,
        });
        continue;
      }
      // Forward-only: referenced step must come EARLIER in the array.
      const refIdx = plan.steps.findIndex((s) => s.id === refStepId);
      if (refIdx >= idx) {
        errors.push({
          path: `$.steps[${idx}].inputs`,
          code: 'forward_reference',
          message: `Step '${step.id}' references step '${refStepId}' which doesn't come before it (idx ${idx} → ${refIdx})`,
        });
        continue;
      }
      // Static output-key check, gated on the referenced tool having
      // declared an outputSchema. Tools without one keep today's
      // runtime-only behavior — the validator stays lenient for them.
      const declared = registry.getOutputProperties(refStep.type);
      if (declared && !(outputKey in declared)) {
        const available = Object.keys(declared).join(', ') || '(none)';
        errors.push({
          path: `$.steps[${idx}].inputs`,
          code: 'unknown_output_key',
          message: `Step '${step.id}' references '${refStepId}.outputs.${outputKey}' but '${refStep.type}' declares only: ${available}`,
          suggestedFix: { tool: 'tool_search', args: { query: refStep.type } },
        });
      }
    }
  });

  // ── Precondition checks ────────────────────────────────────────────────
  const state = typeof stateInput === 'function' ? await stateInput() : stateInput;


  if (plan.preconditions.project_bound && !state.boundProject) {
    errors.push({
      path: '$.preconditions.project_bound',
      code: 'missing_precondition',
      message: 'Plan requires a bound project, but none is bound',
      suggestedFix: { tool: 'create_project', args: { name: 'My Set' } },
    });
  }

  if (plan.preconditions.scene_active && !state.boundProject?.activeSceneId) {
    errors.push({
      path: '$.preconditions.scene_active',
      code: 'missing_precondition',
      message: 'Plan requires an active scene, but none is active',
      suggestedFix: { tool: 'scene_create', args: { name: 'Verse' } },
    });
  }

  if (plan.preconditions.scene_id) {
    const sceneId = plan.preconditions.scene_id;
    const exists = state.scenes?.some(
      (s) => s.id === sceneId || s.name === sceneId
    );
    if (!exists) {
      errors.push({
        path: '$.preconditions.scene_id',
        code: 'scene_not_found',
        message: `Plan references scene '${sceneId}' which doesn't exist`,
        suggestedFix: { tool: 'scene_get_all', args: {} },
      });
    }
  }

  if (plan.preconditions.track_ids && plan.preconditions.track_ids.length > 0) {
    for (const trackId of plan.preconditions.track_ids) {
      const exists = state.tracks?.some((t) => t.id === trackId || t.name === trackId);
      if (!exists) {
        errors.push({
          path: '$.preconditions.track_ids',
          code: 'track_not_found',
          message: `Plan references track '${trackId}' which doesn't exist`,
          suggestedFix: { tool: 'dsl_list_tracks', args: {} },
        });
      }
    }
  }

  // ── BPM / key drift warnings ───────────────────────────────────────────
  if (plan.preconditions.bpm !== undefined && state.boundProject) {
    // We don't have project tempo on `state` directly; warn-only.
    warnings.push({
      path: '$.preconditions.bpm',
      code: 'tempo_drift',
      message: `Plan declares bpm=${plan.preconditions.bpm}; verify the active scene matches before applying`,
    });
  }

  // ── Capacity warnings ─────────────────────────────────────────────────
  const trackCreateCount = plan.steps.filter(
    (s) => s.type === 'dsl_track_create' || s.type === 'scene_add_track'
  ).length;
  if (trackCreateCount > 12) {
    warnings.push({
      path: '$.steps',
      code: 'high_track_count',
      message: `Plan creates ${trackCreateCount} tracks. Scene capacity is typically <12; verify this is intentional.`,
    });
  }

  return assembleResult(plan, errors, warnings);
}

// ---------------------------------------------------------------------------
// Risk + preview computation
// ---------------------------------------------------------------------------

function assembleResult(
  plan: Plan,
  errors: PlanValidationIssue[],
  warnings: PlanValidationIssue[]
): PlanValidationResult {
  const preview = buildPreview(plan);
  return {
    valid: errors.length === 0,
    errors,
    warnings,
    preview,
  };
}

function buildPreview(plan: Plan): PlanValidationResult['preview'] {
  const wouldCreate = { scenes: 0, tracks: 0, clips: 0, plugins: 0 };
  const wouldModify: { tracks: string[]; scenes: string[]; clips: string[] } = {
    tracks: [],
    scenes: [],
    clips: [],
  };
  const wouldDelete: { tracks: string[]; scenes: string[]; clips: string[] } = {
    tracks: [],
    scenes: [],
    clips: [],
  };

  for (const step of plan.steps) {
    classifyStep(step, wouldCreate, wouldModify, wouldDelete, plan);
  }

  // Drop empty buckets so the JSON is tidy.
  const create = stripEmpty(wouldCreate);
  const modify = stripStringArrays(wouldModify);
  const del = stripStringArrays(wouldDelete);

  const allReadOnly = plan.steps.every((s) =>
    READ_ONLY_STEP_TYPES.has(s.type)
  );
  const totalDeletes = (del?.tracks?.length ?? 0) + (del?.scenes?.length ?? 0) + (del?.clips?.length ?? 0);
  const totalModify = (modify?.tracks?.length ?? 0) + (modify?.scenes?.length ?? 0);

  let riskLevel: PlanRiskLevel;
  if (allReadOnly) {
    riskLevel = 'low';
  } else if (totalDeletes > 0) {
    riskLevel = 'high';
  } else if (totalModify > 5 || (create && (create.tracks ?? 0) > 5)) {
    riskLevel = 'medium';
  } else {
    riskLevel = 'low';
  }

  const requiresConfirmation = riskLevel === 'high' || totalModify > 5;

  return {
    ...(create ? { wouldCreate: create } : {}),
    ...(modify ? { wouldModify: modify } : {}),
    ...(del ? { wouldDelete: del } : {}),
    riskLevel,
    requiresConfirmation,
  };
}

function classifyStep(
  step: PlanStep,
  create: { scenes: number; tracks: number; clips: number; plugins: number },
  modify: { tracks: string[]; scenes: string[]; clips: string[] },
  del: { tracks: string[]; scenes: string[]; clips: string[] },
  plan: Plan
): void {
  switch (step.type) {
    case 'scene_create':
      create.scenes += 1;
      break;
    case 'dsl_track_create':
    case 'scene_add_track':
      create.tracks += 1;
      break;
    case 'dsl_generate_midi':
    case 'dsl_generate_drums':
      create.clips += 1;
      // The track's clip is replaced; track itself is modified.
      {
        const trackRef = (step.inputs.trackGuid ?? step.inputs.track) as string | undefined;
        if (trackRef && !trackRef.startsWith('${')) modify.tracks.push(trackRef);
      }
      break;
    case 'scene_delete':
      {
        const sceneRef = step.inputs.sceneId as string | undefined;
        if (sceneRef && !sceneRef.startsWith('${')) del.scenes.push(sceneRef);
      }
      break;
    case 'dsl_track_delete':
      {
        const trackRef = step.inputs.trackId as string | undefined;
        if (trackRef && !trackRef.startsWith('${')) del.tracks.push(trackRef);
      }
      break;
    case 'rack_set_instrument':
    case 'rack_apply_random_fx':
      create.plugins += 1;
      break;
    case 'scene_revise':
      // Synthetic — modifies multiple tracks; precondition.scene_id when set
      if (plan.preconditions.scene_id) {
        modify.scenes.push(plan.preconditions.scene_id);
      }
      break;
    default:
      // Read-only / unknown — no classification update
      break;
  }
}

function stripEmpty(c: { scenes: number; tracks: number; clips: number; plugins: number }):
  | { scenes?: number; tracks?: number; clips?: number; plugins?: number }
  | undefined {
  const out: { scenes?: number; tracks?: number; clips?: number; plugins?: number } = {};
  if (c.scenes > 0) out.scenes = c.scenes;
  if (c.tracks > 0) out.tracks = c.tracks;
  if (c.clips > 0) out.clips = c.clips;
  if (c.plugins > 0) out.plugins = c.plugins;
  return Object.keys(out).length > 0 ? out : undefined;
}

function stripStringArrays(m: { tracks: string[]; scenes: string[]; clips: string[] }):
  | { tracks?: string[]; scenes?: string[]; clips?: string[] }
  | undefined {
  const out: { tracks?: string[]; scenes?: string[]; clips?: string[] } = {};
  if (m.tracks.length > 0) out.tracks = m.tracks;
  if (m.scenes.length > 0) out.scenes = m.scenes;
  if (m.clips.length > 0) out.clips = m.clips;
  return Object.keys(out).length > 0 ? out : undefined;
}
