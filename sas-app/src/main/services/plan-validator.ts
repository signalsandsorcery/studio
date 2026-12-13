/** Legacy adapter: preserve gather timing and metadata while the validator leaf stays runtime-free. */
import type { Plan, PlanValidationResult } from '../../shared/types/agent-plan';
import { gatherCurrentState } from './prerequisite-graph';
import { ToolRegistry } from './tool-registry';
import { validatePlanPure } from './plan-validation-pure';
export async function validatePlan(plan: Plan): Promise<PlanValidationResult> {
  const registry = ToolRegistry.getInstance();
  return validatePlanPure(plan, () => gatherCurrentState({ selectedSceneId: plan.preconditions.scene_id, selectedTrackId: plan.preconditions.track_ids?.[0] }), { has: name => registry.has(name), getOutputProperties: name => registry.get(name)?.outputSchema?.properties });
}
