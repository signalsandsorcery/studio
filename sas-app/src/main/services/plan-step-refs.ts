/**
 * The pure parts of a plan run, shared by the legacy executor (plan-executor.ts) and the core one (J4,
 * tools/core/core-plan-apply-handler.ts): `${steps.<id>.outputs.<key>}` references and a step's captured outputs.
 * No I/O, no registry, no engine.
 */

import type { Plan, PlanStep } from '../../shared/types/agent-plan';
import type { OperationResult } from '../../shared/types/tool-registry.types';

const PLACEHOLDER_RE = /^\$\{steps\.([^}]+?)\.outputs\.([^}]+)\}$/;

/**
 * Replace `${steps.<id>.outputs.<key>}` placeholders with values from
 * earlier steps' captured outputs. Strings that ARE a single placeholder
 * are replaced with the raw value (preserving type); string interpolation
 * within longer strings replaces with the value's string form.
 */
export function resolveInputs(
  inputs: Record<string, unknown>,
  plan: Plan
): Record<string, unknown> {
  const stepsById = new Map(plan.steps.map((s) => [s.id, s]));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(inputs)) {
    out[k] = resolveValue(v, stepsById);
  }
  return out;
}

function resolveValue(
  value: unknown,
  stepsById: Map<string, PlanStep>
): unknown {
  if (typeof value !== 'string') {
    if (Array.isArray(value)) return value.map((v) => resolveValue(v, stepsById));
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = resolveValue(v, stepsById);
      }
      return out;
    }
    return value;
  }

  // Whole-string placeholder → preserve raw type
  const whole = value.match(PLACEHOLDER_RE);
  if (whole) {
    const stepId = whole[1];
    const key = whole[2];
    const step = stepsById.get(stepId);
    if (!step) {
      throw new Error(`Unresolved reference: step '${stepId}' not found`);
    }
    if (!step.outputs) {
      throw new Error(
        `Step '${stepId}' has no outputs yet (status=${step.status ?? 'pending'})`
      );
    }
    if (!(key in step.outputs)) {
      throw new Error(
        `Step '${stepId}' outputs has no key '${key}'. Available: ${Object.keys(step.outputs).join(', ')}`
      );
    }
    return step.outputs[key];
  }

  // Interpolation within a longer string
  return value.replace(/\$\{steps\.([^}]+?)\.outputs\.([^}]+?)\}/g, (_, stepId, key) => {
    const step = stepsById.get(stepId);
    if (!step?.outputs) return ''; // best-effort; the validator catches this earlier
    const v = step.outputs[key];
    return v === undefined ? '' : String(v);
  });
}

/**
 * Pull the standard outputs out of a step's OperationResult for use by
 * later step references. Common keys: sceneId, trackId, audio.
 */
export function extractOutputs(
  result: OperationResult,
  stepType: string
): Record<string, unknown> {
  const changes = (result.changes ?? {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  // Common cross-step outputs
  if (changes.sceneId) out.sceneId = changes.sceneId;
  if (changes.dbSceneId) out.dbSceneId = changes.dbSceneId;
  if (changes.trackId) out.trackId = changes.trackId;
  if (changes.id) out.id = changes.id;
  if (changes.audio) out.audio = changes.audio;
  if (changes.quality) out.quality = changes.quality;

  // Step-type-specific outputs
  switch (stepType) {
    case 'scene_create':
      // Some scene_create handlers return the id under `dbSceneId` only.
      if (!out.sceneId && changes.dbSceneId) out.sceneId = changes.dbSceneId;
      break;
    case 'dsl_track_create':
      // Track create may use `id` or `trackGuid` — surface both.
      if (!out.trackId && (changes.trackGuid || changes.id)) {
        out.trackId = (changes.trackGuid ?? changes.id) as unknown;
      }
      break;
  }

  return out;
}
