/**
 * Plan tools — the three load-bearing primitives for the
 * inspect → plan → validate → apply loop.
 *
 * `sas_create_plan(intent | type+inputs)`  → emits a typed Plan (no mutation)
 * `sas_validate_plan(plan)`                → emits PlanValidationResult
 * `sas_apply_plan(plan, opts?)`            → executes the plan with auto-checkpoint
 *
 * Per Anthropic guidance, these are outcome-shaped composites with
 * structured inputs/outputs. Each maps 1:1 to a service in
 * src/main/services/ — these tools are thin protocol adapters.
 */

import type {
  ToolDefinition,
  OperationResult,
} from '../../shared/types/tool-registry.types';
import type { Plan } from '../../shared/types/agent-plan';
import { createPlanArtifact } from '../services/plan-create';
import { validatePlan } from '../services/plan-validator';
import { executePlan } from '../services/plan-executor';
import { startAsyncJob, type WorkflowOutcome } from '../services/async-job-helper';
import { projectBindingService } from '../../music-engine/services/project-binding-service';

// ---------------------------------------------------------------------------
// sas_create_plan
// ---------------------------------------------------------------------------

export const sas_create_plan: ToolDefinition = {
  name: 'sas_create_plan',
  cli: {
    command: 'plan create',
    examples: [
      'sas run sas_create_plan -p intent="make me a chill lo-fi beat"',
      'sas plan create --type scene_create --vibe lo-fi --bars 4',
    ],
  },
  description: `Build a typed JSON Plan from a free-text intent OR a structured
{type, inputs} pair. Plans are first-class artifacts the agent can read,
edit, validate, and apply *or* reject. Does NOT mutate state.

WHEN TO USE: Before any mutation. Always preferred over calling granular
tools directly. Plan → validate → apply is the canonical agent loop.
INPUTS: One of:
  (1) intent (string) — free-text, routes via goal-router; OR
  (2) type (PlanType) + structured inputs for that type.
OUTPUTS: { changes: { plan, routing? } } — the Plan you'd hand to sas_validate_plan / sas_apply_plan.`,
  inputSchema: {
    type: 'object',
    properties: {
      intent: { type: 'string', description: 'Free-text user goal, e.g. "make me a chill lo-fi beat"' },
      type: { type: 'string', description: 'Explicit PlanType (scene_create, track_revise, ...)' },
      // Per-type inputs (loosely typed at this level — plan-builder enforces shape)
      vibe: { type: 'string' },
      sceneName: { type: 'string' },
      bars: { type: 'number' },
      bpm: { type: 'number' },
      key: { type: 'string' },
      roles: { type: 'array' },
      sceneId: { type: 'string' },
      trackId: { type: 'string' },
      direction: { type: 'string' },
      lock: { type: 'array' },
      scope: { type: 'string' },
      fromSceneId: { type: 'string' },
      toSceneId: { type: 'string' },
      style: { type: 'string' },
      refresh: { type: 'boolean' },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    return createPlanArtifact(params);
  },
};

// ---------------------------------------------------------------------------
// sas_validate_plan
// ---------------------------------------------------------------------------

export const sas_validate_plan: ToolDefinition = {
  name: 'sas_validate_plan',
  // Verified read-only (2026-08-14 handler audit): no local state mutation.
  readOnly: true,
  cli: {
    command: 'validate',
    examples: ['sas run sas_validate_plan -p plan="$(cat plan.json)"'],
  },
  description: `Validate a Plan against current project state. Returns
PlanValidationResult: errors block apply; warnings don't.

WHEN TO USE: Always between sas_create_plan and sas_apply_plan, especially
for high-risk plans. The 'preview' field tells the agent what would
change — use it to decide whether to apply or revise.
INPUTS: plan (Plan object, required).
OUTPUTS: { changes: { validation } } — full PlanValidationResult.`,
  inputSchema: {
    type: 'object',
    properties: {
      plan: { type: 'object', description: 'The Plan to validate (output of sas_create_plan)' },
    },
    required: ['plan'],
  },
  async handler(params): Promise<OperationResult> {
    const plan = params.plan as Plan;
    if (!plan || typeof plan !== 'object') {
      return missingFields('sas_validate_plan', ['plan']);
    }
    const validation = await validatePlan(plan);
    const summary = validation.valid
      ? `Plan is valid (${validation.warnings.length} warning(s); risk=${validation.preview.riskLevel})`
      : `Plan has ${validation.errors.length} error(s) (risk=${validation.preview.riskLevel})`;
    return {
      success: true,
      action: 'sas_validate_plan',
      message: summary,
      changes: { validation },
    };
  },
};

// ---------------------------------------------------------------------------
// sas_apply_plan
// ---------------------------------------------------------------------------

export const sas_apply_plan: ToolDefinition = {
  name: 'sas_apply_plan',
  cli: {
    command: 'apply',
    examples: [
      'sas run sas_apply_plan -p plan="$(cat plan.json)"',
      'sas run sas_apply_plan -p plan="$(cat plan.json)" -p dryRun=true',
    ],
  },
  description: `Execute a Plan. Auto-creates a checkpoint pre-apply (per
plan.rollback.strategy='checkpoint_undo'); rolls back on failure. Steps run
sequentially with output references resolved at run-time.

WHEN TO USE: Final step of the inspect → plan → validate → apply loop.
Always call sas_validate_plan first when risk!=low.
On projects made with the new engine no checkpoint is made: the whole plan is
ONE undo step (user_undo reverts it), checkpoint_undo rolls a failed plan back
by undoing that step, and compensate_per_step is refused.
INPUTS: plan (Plan, required), checkpointName (string, optional, default
auto), skipCheckpoint (bool, optional), dryRun (bool — when true, returns
the validator's preview without executing).
OUTPUTS: success → { changes: { plan, apply, perStep } } with updated plan
(step.outputs / step.status populated). Failure → { error, failed_step_id,
rolled_back_to?, compensated_steps[] }.`,
  inputSchema: {
    type: 'object',
    properties: {
      plan: { type: 'object', description: 'The Plan to execute' },
      checkpointName: { type: 'string', description: 'Override the default auto-checkpoint name' },
      skipCheckpoint: { type: 'boolean', description: 'Skip checkpoint creation (caller handles undo)' },
      dryRun: { type: 'boolean', description: 'Return validator preview without executing' },
      dependsOn: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional jobIds this apply depends on. The job queues until every dependency completes; on any failure the job cascade-fails.',
      },
    },
    required: ['plan'],
  },
  async handler(params): Promise<OperationResult> {
    const plan = params.plan as Plan;

    // (1) Sync validation — fail fast on missing plan.
    if (!plan || typeof plan !== 'object') {
      return missingFields('sas_apply_plan', ['plan']);
    }

    // (1a) Sync dry-run — returns the validator preview without executing.
    // Stays synchronous so callers get the result immediately.
    if (params.dryRun) {
      const validation = await validatePlan(plan);
      return {
        success: true,
        action: 'sas_apply_plan',
        message: `[dry-run] ${validation.valid ? 'Plan would apply' : 'Plan has errors'}`,
        changes: { validation, dryRun: true },
      };
    }

    // (1b) Validate first — refuse to apply an invalid plan synchronously
    // so the agent doesn't have to wait_for_job just to learn the plan is
    // broken.
    const validation = await validatePlan(plan);
    if (!validation.valid) {
      return {
        success: false,
        action: 'sas_apply_plan',
        message: `Cannot apply: plan has ${validation.errors.length} validation error(s)`,
        error: 'plan_validation_failed',
        suggestion: validation.errors[0]?.message ?? 'See validation.errors for details',
        changes: { validation },
      };
    }

    // (2) Apply mode — wraps executePlan (which runs every step's tool calls
    // sequentially) in an async job. Each child tool is ALSO wrapped, so the
    // outer job's progress reflects the aggregate.
    const project = projectBindingService.getCurrentProject();
    const depsRaw = params.dependsOn;
    const dependsOn = Array.isArray(depsRaw) && depsRaw.every((d) => typeof d === 'string')
      ? (depsRaw as string[])
      : undefined;

    return startAsyncJob(
      {
        toolName: 'sas_apply_plan',
        metadata: {
          projectId: project?.id,
          planId: plan.id,
          planType: plan.type,
          totalSteps: plan.steps?.length ?? 0,
        },
        etaSeconds: { min: 5, max: 120 },
        blockingDownstream: ['play_scene', 'sas_render_preview'],
        resultLabel: 'plan apply',
        dependsOn,
      },
      async (reportProgress): Promise<WorkflowOutcome<OperationResult>> => {
        reportProgress(5, `Applying plan ${plan.id} (${plan.steps?.length ?? 0} steps)…`);
        const result = await executePlan(plan, {
          checkpointName: params.checkpointName as string | undefined,
          skipCheckpoint: params.skipCheckpoint as boolean | undefined,
          source: 'cli',
        });

        if (!result.ok) {
          return {
            ok: false,
            error: `Apply failed at step '${result.failed_step_id ?? 'unknown'}': ${result.error}${result.rolled_back_to ? ` — rolled back to '${result.rolled_back_to}'` : ''}`,
          };
        }

        return {
          ok: true,
          data: {
            success: true,
            action: 'sas_apply_plan',
            message: `Applied ${result.apply.applied_steps}/${result.apply.total_steps} steps; checkpoint '${result.apply.checkpoint ?? 'none'}'`,
            changes: {
              plan: result.plan,
              apply: result.apply,
              perStep: result.changes,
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

function missingFields(action: string, fields: string[]): OperationResult {
  return {
    success: false,
    action,
    message: `${action} requires ${fields.join(', ')}`,
    error: 'missing_required_fields',
    suggestion: `Pass: ${fields.map((f) => `${f}=...`).join(', ')}`,
  };
}

// Aggregate export ---------------------------------------------------------

export const planTools: ToolDefinition[] = [
  sas_create_plan,
  sas_validate_plan,
  sas_apply_plan,
];
