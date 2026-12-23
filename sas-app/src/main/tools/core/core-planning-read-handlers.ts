/** Core-only read adapters. No handler execution, DB, checkpoint, trace, plugin or renderer access. */
import type { OperationResult } from '../../../shared/types/tool-registry.types';
import type { Plan, PlanValidationIssue, PlanValidationResult } from '../../../shared/types/agent-plan';
import { createPlanArtifact } from '../../services/plan-create';
import { validatePlanPure, type PlanToolMetadata, type PlanValidationState } from '../../services/plan-validation-pure';
import { formatProjectSummary } from '../../services/project-summary-format';
import { resolveGoalToTool } from '../../services/goal-router';
import { activeCoreDocument } from '../../services/core-document-runtime';
import { getCurrentCoreProject } from '../../services/core-project-state';
import { assertCoreOperationCurrent } from '../../services/core-operation-guard';
import { coreScenes } from '../../services/core-document';
import { coreSceneFor } from '../../services/core-musical-context';
import { classifyToolForCore } from '../tool-core-classification';
export interface CorePlanningMetadata extends PlanToolMetadata { handlerNames: ReadonlySet<string> }
type Params = Record<string, unknown>;
const object = (v: unknown): v is Params => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === 'string' && !!v.trim();
const fail = (action: string, message: string, error = 'validation_failed'): OperationResult => ({ success: false, action, message, error });
/** Step names an older plan may hold that no tool has, and what does the work instead. */
const NOT_A_STEP: Readonly<Record<string, string>> = {
  audio_preview: 'Use a sas_render_preview step.',
  scene_revise: 'Call revise_scene with the scene and the direction; it plans one revision per track.',
  mix_balance: 'Use dsl_track_volume and dsl_track_pan steps.',
};
function create(params: Params): OperationResult {
  const action = 'sas_create_plan';
  for (const key of ['intent', 'type', 'vibe', 'sceneName', 'key', 'sceneId', 'trackId', 'direction', 'scope', 'fromSceneId', 'toSceneId', 'style']) {
    if (params[key] !== undefined && !text(params[key])) return fail(action, `${key} must be a nonblank string.`);
  }
  for (const key of ['bars', 'bpm']) if (params[key] !== undefined && (typeof params[key] !== 'number' || !Number.isFinite(params[key]) || Number(params[key]) <= 0)) return fail(action, `${key} must be a positive number.`);
  for (const key of ['roles', 'lock']) if (params[key] !== undefined && (!Array.isArray(params[key]) || !(params[key] as unknown[]).every(text))) return fail(action, `${key} must be an array of nonblank strings.`);
  if (params.refresh !== undefined && typeof params.refresh !== 'boolean') return fail(action, 'refresh must be a boolean.');
  let hear = params.type === 'render_preview';
  if (!params.type && typeof params.intent === 'string') {
    const route = resolveGoalToTool(params.intent);
    if (!route) return { ...fail(action, 'No plan was made: these words match no kind of plan. Say what to make, or name the type: scene_create, track_revise, transition_create or render_preview.', 'unsupported_routing'), suggestion: 'Name the type, or call the tool that does it.' };
    if (route.tool === 'create_transition_scene') return { ...fail(action, 'No plan was made: a transition needs the two scenes it joins. Give type transition_create with fromSceneId and toSceneId.', 'unsupported_routing'), suggestion: 'Give type transition_create with fromSceneId and toSceneId.' };
    hear = route.tool === 'dsl_play';
    if (route?.tool === 'summarize_project') return { ...fail(action, 'Use summarize_project for a project summary; no preview plan was created.', 'unsupported_routing'), suggestion: 'Call summarize_project.' };
    if (route?.tool === 'revise_track' || route?.tool === 'revise_scene') return { ...fail(action, 'Revision intents require explicit type, target selectors and direction; no preview substitution was made.', 'unsupported_routing'), suggestion: route.tool === 'revise_scene' ? 'Call revise_scene with the scene and the direction.' : 'Supply type=track_revise with trackId and direction, or call revise_track.' };
  }
  // A preview is of a scene or a track; without either it is of the scene that is chosen now.
  const chosen = hear && !params.sceneId && !params.trackId ? projection()?.state.boundProject?.activeSceneId : undefined;
  return createPlanArtifact(hear ? { ...params, type: 'render_preview', ...(chosen ? { sceneId: chosen } : {}) } : params);
}
function projection(): { state: PlanValidationState; observed: Params; tempo: number } | undefined {
  assertCoreOperationCurrent();
  const current = getCurrentCoreProject(); const doc = activeCoreDocument()?.doc;
  if (!current || !doc || (current.openEpoch !== undefined && doc.openEpoch !== undefined && current.openEpoch !== doc.openEpoch)) return undefined;
  const scenes = coreScenes(doc.project).map(p => p.scene);
  return {
    state: { boundProject: { id: current.id, name: doc.project.name, activeSceneId: coreSceneFor(doc, undefined)?.id ?? null }, scenes: scenes.map(s => ({ id: s.id, name: s.name })), tracks: scenes.flatMap(s => s.tracks.map(t => ({ id: t.id, name: t.name, sceneId: s.id }))) },
    observed: { projectId: current.id, seq: doc.seq, ...(doc.openEpoch === undefined ? {} : { openEpoch: doc.openEpoch }) }, tempo: doc.project.tempo,
  };
}
/** Validate JSON shapes before the shared legacy-compatible validator dereferences them. */
function structuralIssues(raw: unknown): PlanValidationIssue[] {
  const issues: PlanValidationIssue[] = [];
  const bad = (path: string, message: string): void => { issues.push({ path, code: 'invalid_shape', message }); };
  if (!object(raw)) { bad('$', 'Plan must be an object.'); return issues; }
  for (const k of ['id', 'intent', 'type']) if (!text(raw[k])) bad(`$.${k}`, `${k} must be a nonblank string.`);
  if (!['scene_create', 'scene_revise', 'track_revise', 'transition_create', 'mix_balance', 'render_preview', 'composite'].includes(String(raw.type))) bad('$.type', 'Unknown plan type.');
  if (!object(raw.metadata)) bad('$.metadata', 'metadata must be an object.');
  if (!object(raw.preconditions)) bad('$.preconditions', 'preconditions must be an object.');
  else {
    for (const key of ['scene_id', 'key']) if (raw.preconditions[key] !== undefined && !text(raw.preconditions[key])) bad(`$.preconditions.${key}`, `${key} must be a nonblank string.`);
    if (raw.preconditions.track_ids !== undefined && (!Array.isArray(raw.preconditions.track_ids) || !raw.preconditions.track_ids.every(text))) bad('$.preconditions.track_ids', 'track_ids must be an array of nonblank strings.');
    for (const key of ['project_bound', 'scene_active']) if (raw.preconditions[key] !== undefined && typeof raw.preconditions[key] !== 'boolean') bad(`$.preconditions.${key}`, `${key} must be a boolean.`);
  }
  if (!object(raw.rollback) || !['checkpoint_undo', 'compensate_per_step', 'no_rollback'].includes(String(raw.rollback.strategy))) bad('$.rollback.strategy', 'Unknown or missing rollback strategy.');
  if (!Array.isArray(raw.steps)) bad('$.steps', 'steps must be an array.');
  else raw.steps.forEach((step, i) => {
    const path = `$.steps[${i}]`;
    if (!object(step)) { bad(path, 'Step must be an object.'); return; }
    if (!text(step.id) || !text(step.type)) bad(path, 'Step id and type must be nonblank strings.');
    if (!object(step.inputs)) bad(`${path}.inputs`, 'inputs must be an object.');
    if (step.compensate !== undefined && (!object(step.compensate) || !text(step.compensate.tool) || !object(step.compensate.args))) bad(`${path}.compensate`, 'compensate requires tool and args.');
    // Preview selectors are strings; malformed scalars must not crash startsWith or pretend to resolve.
    if (object(step.inputs)) for (const key of ['sceneId', 'trackId', 'trackGuid', 'track', 'fromSceneId', 'toSceneId']) if (step.inputs[key] !== undefined && !text(step.inputs[key])) bad(`${path}.inputs.${key}`, `${key} must be a nonblank selector.`);
  });
  return issues;
}
/** J4: what checkpoint_undo means on core (no named checkpoint; the plan's one undo step is undone). */
export const CORE_PLAN_CHECKPOINT_UNDO_NOTE = 'On projects made with the new engine, checkpoint_undo makes no named checkpoint: the plan runs as ONE undo step, and a failed step rolls the plan back by undoing that step.';
/**
 * S-903 (review HIGH-2): the plan options a routed core body refuses, as `<tool>:<option>` (the preview list's
 * `routedRefusals` names each; guard: preview-limitations.s871.test.ts).
 */
export const CORE_REFUSED_PLAN_OPTIONS: readonly string[] = ['sas_apply_plan:compensate_per_step'];
/** J4: per-step compensation stays refused on core, in words. */
export const CORE_PLAN_COMPENSATION_REFUSED = 'Per-step compensation (compensate_per_step) is not available on projects made with the new engine; use checkpoint_undo (a failed plan is undone as one step) or no_rollback (user_undo reverts it as one step).';
/**
 * The core validation of a plan (J4): the shape, the pure validator against the document, then what the core executor
 * (core-plan-apply-handler.ts) can run. `undefined` when the registry's metadata is missing.
 */
export async function validateCorePlan(raw: unknown, metadata: CorePlanningMetadata | undefined, snapshot = projection()): Promise<PlanValidationResult | undefined> {
  const shape = structuralIssues(raw);
  if (shape.length) return { valid: false, errors: shape, warnings: [], preview: { riskLevel: 'low', requiresConfirmation: false } };
  const plan = raw as unknown as Plan;
  if (!metadata) return undefined;
  const state = snapshot?.state ?? { boundProject: null, scenes: null, tracks: null };
  const validation = await validatePlanPure(plan, state, metadata);
  assertCoreOperationCurrent();
  const error = (path: string, code: string, message: string): void => { validation.errors.push({ path, code, message }); };
  if (!snapshot && (plan.preconditions.project_bound || plan.preconditions.scene_active || plan.preconditions.scene_id || plan.preconditions.track_ids?.length)) error('$.preconditions', 'core_document_unavailable', 'Project state is not loaded; preconditions cannot be verified.');
  const resolve = (items: ReadonlyArray<{ id: string; name: string }>, selector: string, path: string): string | undefined => {
    if (selector.startsWith('${steps.')) return undefined;
    const exact = items.find(s => s.id === selector); if (exact) return exact.id;
    const matches = items.filter(s => s.name === selector);
    if (matches.length > 1) error(path, 'ambiguous_selector', `Selector '${selector}' matches multiple entities; use its exact ID.`);
    return matches.length === 1 ? matches[0].id : undefined;
  };
  const scene = plan.preconditions.scene_id ? resolve(state.scenes ?? [], plan.preconditions.scene_id, '$.preconditions.scene_id') : undefined;
  for (const selector of plan.preconditions.track_ids ?? []) {
    const id = resolve(state.tracks ?? [], selector, '$.preconditions.track_ids');
    if (id && scene && state.tracks?.find(t => t.id === id)?.sceneId !== scene) error('$.preconditions.track_ids', 'track_scene_mismatch', `Track '${selector}' is not in the requested scene.`);
  }
  const capability = (type: string, path: string): void => {
    if (Object.hasOwn(NOT_A_STEP, type)) { error(path, 'synthetic_executor_unavailable', `A plan cannot run a step called '${type}'. ${NOT_A_STEP[type]}`); return; }
    if (type === 'sas_apply_plan') { error(path, 'nested_plan_unavailable', 'A plan step cannot apply another plan.'); return; }
    const cls = classifyToolForCore(type);
    if (!metadata.has(type) || cls.core === 'unsupported') error(path, 'core_step_unavailable', `'${type}' is not registered and supported on core.`);
    else if (type.startsWith('ui_')) error(path, 'headless_step_unavailable', `'${type}' requires a renderer; no headless execution claim is made.`);
    else if (cls.route === 'core' && !metadata.handlerNames.has(type)) error(path, 'core_handler_missing', `'${type}' declares a core route but has no handler.`);
  };
  plan.steps.forEach((s, i) => { capability(s.type, `$.steps[${i}].type`); if (s.compensate) capability(s.compensate.tool, `$.steps[${i}].compensate.tool`); });
  // J4 (D-679 undo only): checkpoint_undo maps to the plan's one undo step; compensation stays refused in words
  if (plan.rollback.strategy === 'checkpoint_undo') validation.warnings.push({ path: '$.rollback.strategy', code: 'checkpoint_as_undo_step', message: CORE_PLAN_CHECKPOINT_UNDO_NOTE });
  if (plan.rollback.strategy === 'compensate_per_step') error('$.rollback.strategy', 'compensation_unavailable', CORE_PLAN_COMPENSATION_REFUSED);
  validation.valid = validation.errors.length === 0;
  return validation;
}
async function validate(params: Params, metadata?: CorePlanningMetadata): Promise<OperationResult> {
  const action = 'sas_validate_plan';
  const snapshot = projection();
  const validation = await validateCorePlan(params.plan, metadata, snapshot);
  if (!validation) return fail(action, 'Registry capability metadata is unavailable.', 'capability_unavailable');
  return { success: true, action, message: `Plan has ${validation.errors.length} error(s) (risk=${validation.preview.riskLevel})`, changes: { validation, ...(snapshot ? { observed: snapshot.observed } : {}) } };
}
function summarize(params: Params): OperationResult {
  const action = 'summarize_project'; const snapshot = projection();
  if (!snapshot) return fail(action, 'The core document is not loaded; no project summary is available.', 'core_document_unavailable');
  const { state, tempo, observed } = snapshot; const verbosity = params.verbosity === 'detailed' ? 'detailed' : 'concise';
  const summary = formatProjectSummary({ project: { ...state.boundProject!, tempo }, state, checkpoints: null, verbosity });
  return { success: true, action, message: summary, changes: { summary, verbosity, counts: { scenes: state.scenes!.length, tracks: state.tracks!.length }, checkpointHistory: { available: false, reason: 'unsupported' }, observed } };
}
export const CORE_PLANNING_READ_HANDLERS = {
  sas_create_plan: async (params: Params): Promise<OperationResult> => create(params),
  sas_validate_plan: async (params: Params, metadata?: CorePlanningMetadata): Promise<OperationResult> => validate(params, metadata),
  summarize_project: async (params: Params): Promise<OperationResult> => summarize(params),
};
