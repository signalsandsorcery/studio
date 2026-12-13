/**
 * S-639 B6 (D-499 headless parity): `revise_track` and `revise_scene` on a project of the engine core.
 *
 * The legacy composites build a plan of `dsl_generate_midi` steps, validate it, take a music-DB checkpoint and run
 * the steps through the plan executor (workflows/creative/revise-track.ts, revise-scene.ts). On core:
 *   - the plan is built by the SAME pure builders (`buildTrackRevisePlan`, `buildScenePlanForTracks`), so a planOnly
 *     reply carries the same steps; the scene's tracks come from the document (no `tracks` query, D-488);
 *   - its rollback strategy is `no_rollback`: there are no music-DB checkpoints on core. The whole revision is ONE
 *     core undo step instead (the registry's write context: one tool call, one D26 group, carried into the job), so
 *     `user_undo` reverts every regenerated track at once. The reply says so (`undo`); `checkpointName` and
 *     `skipCheckpoint` have nothing to act on and are reported as ignored;
 *   - the plan is validated by the pure validator against the document (`validatePlanPure`, the planning reads'
 *     projection), so an unknown track answers `plan_invalid` with the same issues;
 *   - each step runs B5's core generation (`generateCoreMidiNow`: the LLM validator, the shared note processing, the
 *     owning panel's preset load, ONE atomic note replace) inside one core workflow job (`startCoreWorkflow`: the
 *     original session guard, monotonic cancellation, mutation evidence). A failed step stops the run; the steps
 *     already applied are kept and named (no speculative cleanup), and `user_undo` reverts them with the rest.
 * Tracks that are not panel MIDI tracks (sample and audio tracks, tracks no panel owns) are skipped and named, as the
 * legacy scene revise only ever saw generator tracks.
 */

import type { OperationResult } from '../../../shared/types/tool-registry.types';
import type { Plan, PlanStep } from '../../../shared/types/agent-plan';
import type { DomainEvent } from '../../../shared/types/domain-events';
import { makeDomainEvent } from '../../../shared/types/domain-events';
import { activeCoreDocument } from '../../services/core-document-runtime';
import { coreScenes, findCoreScene, findCoreTrack, type CoreDocument, type CoreTrack } from '../../services/core-document';
import { coreSceneFor } from '../../services/core-musical-context';
import { getCurrentCoreProject } from '../../services/core-project-state';
import { coreTrackRole } from '../../services/core-meta';
import { coreTrackOwner } from '../../services/core-host-methods';
import { isCoreAudioTrack } from '../../services/core-sample-tracks';
import { startCoreWorkflow, type CoreWorkflowControl } from '../../services/core-workflow-job';
import { buildTrackRevisePlan, type TrackReviseInput } from '../../services/plan-builder';
import { validatePlanPure, type PlanToolMetadata, type PlanValidationState } from '../../services/plan-validation-pure';
import { mkRemediation } from '../../services/next-steps-engine';
import { coerceInput as coerceTrackInput, type ReviseTrackInput } from '../../workflows/creative/revise-track';
import {
  buildScenePlanForTracks,
  coerceInput as coerceSceneInput,
  filterTracksByScope,
  type ReviseSceneInput,
  type ReviseSceneScope,
  type SceneTrackForRevise,
} from '../../workflows/creative/revise-scene';
import { findSceneBySelector, findTrackBySelector } from '../lib/prerequisites';
import { generateCoreMidiNow } from './core-generation-handlers';

type Params = Record<string, unknown>;
type Handler = (params: Params, metadata?: PlanToolMetadata) => Promise<OperationResult>;

/** What the reply says about undo on core (in place of the legacy checkpoint). */
export const CORE_REVISE_UNDO = {
  tool: 'user_undo',
  steps: 1,
  note: 'Projects made with the new engine keep no history checkpoints; this revision is one undo step (user_undo reverts every track it changed).',
} as const;

const fail = (action: string, message: string, error: string, extra: Partial<OperationResult> = {}): OperationResult => ({ success: false, action, message, error, ...extra });

function docNow(): CoreDocument | null {
  return activeCoreDocument()?.doc ?? null;
}

/** The planning reads' projection of the document (core-planning-read-handlers.ts), for the pure validator. */
function validationState(doc: CoreDocument, projectId: string): PlanValidationState {
  const scenes = coreScenes(doc.project).map((p) => p.scene);
  return {
    boundProject: { id: projectId, name: doc.project.name, activeSceneId: coreSceneFor(doc, undefined)?.id ?? null },
    scenes: scenes.map((s) => ({ id: s.id, name: s.name })),
    tracks: scenes.flatMap((s) => s.tracks.map((t) => ({ id: t.id, name: t.name, sceneId: s.id }))),
  };
}

async function registryMetadata(metadata: PlanToolMetadata | undefined): Promise<PlanToolMetadata> {
  if (metadata) return metadata;
  const { ToolRegistry } = await import('../../services/tool-registry');
  const registry = ToolRegistry.getInstance();
  return { has: (name) => registry.has(name), getOutputProperties: (name) => registry.get(name)?.outputSchema?.properties };
}

/** The plan as core runs it: no checkpoint to restore, one undo step instead. */
function forCore(plan: Plan): Plan {
  return { ...plan, rollback: { strategy: 'no_rollback' } };
}

function ignoredCheckpoint(input: { checkpointName?: string; skipCheckpoint?: boolean }): Params {
  return input.checkpointName !== undefined || input.skipCheckpoint === true ? { checkpointIgnored: 'no history checkpoints on projects made with the new engine; use user_undo' } : {};
}

function invalidPlan(action: string, errors: ReadonlyArray<{ path: string; code: string; message: string }>): OperationResult {
  return {
    success: false,
    action,
    message: `${action} plan is invalid (${errors.length} error${errors.length === 1 ? '' : 's'}). First: ${errors[0]?.message ?? 'unknown'}`,
    error: 'plan_invalid',
    changes: { validationErrors: errors.map((e) => ({ path: e.path, code: e.code, message: e.message })) },
  };
}

function dependsOnOf(params: Params): string[] | undefined | null {
  const raw = params.dependsOn;
  if (raw === undefined) return undefined;
  return Array.isArray(raw) && raw.every((d) => typeof d === 'string' && d.trim() !== '') ? (raw as string[]) : null;
}

/** The step's target, re-read from the document when the step runs (a deleted track fails the step, never another). */
function stepTrackId(step: PlanStep, resolved: ReadonlyMap<string, string>): string | undefined {
  const guid = step.inputs.trackGuid;
  return typeof guid === 'string' ? resolved.get(guid) ?? guid : undefined;
}

interface RunSpec {
  action: 'revise_track' | 'revise_scene';
  plan: Plan;
  /** plan selector → document track id */
  resolved: ReadonlyMap<string, string>;
  extra: Params;
}

/** Run every step in order inside the workflow job; stop at the first failure and keep what was applied. */
async function runSteps(spec: RunSpec, control: CoreWorkflowControl): Promise<OperationResult> {
  const { action, plan } = spec;
  const perStepChanges: Record<string, unknown> = {};
  const events: DomainEvent[] = [];
  const applied: string[] = [];
  const base = (): Params => ({ mode: 'applied' as const, plan, appliedSteps: applied.length, totalSteps: plan.steps.length, perStepChanges, undo: CORE_REVISE_UNDO, ...spec.extra });
  for (const [i, step] of plan.steps.entries()) {
    control.check();
    control.progress(5 + Math.round((i / Math.max(1, plan.steps.length)) * 90), step.label ?? step.id);
    const trackId = stepTrackId(step, spec.resolved);
    const doc = docNow();
    let result: OperationResult;
    let threw = false;
    if (!trackId || !doc || !findCoreTrack(doc.project, trackId)) {
      result = fail(action, `Track ${String(step.inputs.trackGuid)} is no longer in the project.`, 'track_not_found');
    } else {
      try {
        result = await generateCoreMidiNow(step.inputs, trackId, control.check);
      } catch (err: unknown) {
        control.check(); // a cancelled or switched-away job stops here; it never writes on
        threw = true;
        result = fail(action, err instanceof Error ? err.message : String(err), 'generation_failed');
      }
    }
    control.check();
    if (!result.success) {
      // Red team L4: generateCoreMidiNow loads the preset BEFORE the one note replace, so a step that failed after
      // the LLM answered (the note write refused, or the preset load itself threw) may have changed the sound
      // while the old notes stay. A failure before (LLM, validation, a gone track) changed nothing.
      const presetChangedOnFailedStep = step.inputs.skipPresetSelection !== true && trackId !== undefined && (threw || (result.action !== 'generate_midi' && result.action !== action));
      const message = `Step ${step.id} failed: ${result.error ?? result.message}${presetChangedOnFailedStep ? ' (its track\'s preset may already have changed: presets are applied before the notes)' : ''}`;
      return {
        success: false,
        action,
        message: applied.length > 0 ? `${message}. The ${applied.length} step(s) already applied were kept; user_undo reverts them.` : message,
        error: 'apply_failed',
        changes: { ...base(), failedStepId: step.id, appliedStepIds: [...applied], presetChangedOnFailedStep, resourcesRetained: applied.length > 0 || presetChangedOnFailedStep },
        remediation: mkRemediation('clarification_needed', {
          reason: message,
          fix: applied.length > 0 ? 'Inspect the applied steps; call user_undo to revert the whole revision, or retry the failed track alone with revise_track.' : 'Read the step error and retry.',
          retryable: false,
        }),
      };
    }
    perStepChanges[step.id] = result.changes ?? {};
    events.push(...(result.events ?? []));
    applied.push(step.id);
  }
  events.push(makeDomainEvent('workflow:completed', { workflow: action, success: true, childEventCount: events.length, summary: `${action}: ${applied.length}/${plan.steps.length} steps` }));
  return {
    success: true,
    action,
    message: `Applied ${applied.length}/${plan.steps.length} steps · plan=${plan.id} · one undo step (user_undo)`,
    changes: base(),
    events,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// revise_track
// ---------------------------------------------------------------------------------------------------------------

const reviseTrack: Handler = async (params, metadata) => {
  const action = 'revise_track';
  const input: ReviseTrackInput = coerceTrackInput(params);
  if (!input.trackId) return fail(action, 'revise_track requires a trackId.', 'missing_input');
  if (!input.direction || input.direction.trim() === '') return fail(action, 'revise_track requires a non-empty direction.', 'missing_input');
  const doc = docNow();
  const project = getCurrentCoreProject();
  if (!doc || !project) return fail(action, 'The project document is not loaded yet.', 'project_not_loaded', { remediation: mkRemediation('no_project_bound', { fix: 'Wait for the project to finish opening, then retry.', retryable: true }) });
  const builderInput: TrackReviseInput = {
    intent: input.intent ?? `revise track: ${input.direction}`,
    trackId: input.trackId,
    direction: input.direction,
    ...(input.lock ? { lock: input.lock } : {}),
    ...(input.role ? { role: input.role } : {}),
    ...(input.bars ? { bars: input.bars } : {}),
    ...(input.priorMidiSummary ? { priorMidiSummary: input.priorMidiSummary } : {}),
  };
  const plan = forCore(buildTrackRevisePlan(builderInput, { createdBy: input.source ?? 'workflow', toolOrigin: 'revise_track' }));
  if (input.planOnly) {
    return { success: true, action, message: `Plan emitted: ${plan.id} (planOnly=true — not applied)`, changes: { mode: 'plan_only', plan } };
  }
  // As on the legacy path, planOnly returns before the target is resolved, and an apply validates the plan first (an
  // unknown track answers plan_invalid with the validator's track_not_found issue, the legacy code); the target is
  // then resolved through the resolver (one id for the job).
  const validation = await validatePlanPure(plan, validationState(doc, project.id), await registryMetadata(metadata));
  if (!validation.valid) return invalidPlan(action, validation.errors);
  const gate = await findTrackBySelector(input.trackId, action);
  if (!gate.ok) return gate.errorResult;
  // A panel's track only: its sound and MIDI are changed through the owning panel (core-panel-route.ts).
  const place = findCoreTrack(doc.project, gate.trackId);
  if (place && !coreTrackOwner(place.track)) {
    return fail(action, `'${gate.trackName}' belongs to no panel, so its MIDI cannot be regenerated on projects made with the new engine.`, 'track_not_owned', {
      remediation: mkRemediation('unsupported_value', { fix: 'Revise a track a panel made (drums, synths, ...).', retryable: false }),
    });
  }
  const deps = dependsOnOf(params);
  if (deps === null) return fail(action, 'dependsOn must contain job IDs.', 'validation_failed');
  const resolved = new Map([[input.trackId, gate.trackId]]);
  return startCoreWorkflow(action, deps, (control) => runSteps({ action, plan, resolved, extra: { trackId: gate.trackId, trackName: gate.trackName, ...ignoredCheckpoint(input) } }, control));
};

// ---------------------------------------------------------------------------------------------------------------
// revise_scene
// ---------------------------------------------------------------------------------------------------------------

/** Why a document track is not revised (the legacy scene revise only read generator tracks). */
function skipReason(t: CoreTrack): string | null {
  if (isCoreAudioTrack(t)) return 'a sample or audio track (no MIDI to regenerate)';
  if (!coreTrackOwner(t)) return 'no panel owns it';
  return null;
}

const reviseScene: Handler = async (params, metadata) => {
  const action = 'revise_scene';
  const input: ReviseSceneInput = coerceSceneInput(params);
  if (!input.direction || input.direction.trim() === '') return fail(action, 'revise_scene requires a non-empty direction.', 'missing_input');
  const doc = docNow();
  const project = getCurrentCoreProject();
  if (!doc || !project) return fail(action, 'No project is bound — open or create one first.', 'missing_input');
  let sceneId: string | null;
  if (input.sceneId) {
    const gate = await findSceneBySelector(input.sceneId, action);
    if (!gate.ok) return gate.errorResult;
    sceneId = gate.sceneId;
  } else {
    sceneId = coreSceneFor(doc, undefined)?.id ?? null;
  }
  const scene = sceneId ? findCoreScene(doc.project, sceneId)?.scene ?? null : null;
  if (!sceneId || !scene) {
    return fail(action, 'No scene specified and no scene is active. Pass sceneId or activate a scene first.', 'no_active_scene');
  }
  const scope: ReviseSceneScope = input.scope ?? 'all';
  const intent = input.intent ?? `revise scene (${scope}): ${input.direction}`;
  const skipped: Array<{ trackId: string; name: string; reason: string }> = [];
  const candidates: SceneTrackForRevise[] = [];
  for (const t of scene.tracks) {
    const why = skipReason(t);
    if (why) skipped.push({ trackId: t.id, name: t.name, reason: why });
    else candidates.push({ id: t.id, engine_track_id: t.id, display_name: t.name, role: coreTrackRole(t) });
  }
  const filtered = filterTracksByScope(candidates, scope);
  if (filtered.length === 0) {
    return fail(action, scope === 'all' ? `Scene '${sceneId}' has no tracks to revise.` : `Scene '${sceneId}' has no '${scope}' tracks to revise.`, 'no_tracks_in_scope', skipped.length ? { changes: { skippedTracks: skipped } } : {});
  }
  const plan = forCore(buildScenePlanForTracks(sceneId, filtered, input, intent));
  const revisedRoles = filtered.map((t) => t.role ?? 'unclassified');
  if (input.planOnly) {
    return {
      success: true,
      action,
      message: `Plan emitted: ${plan.id} (${plan.steps.length} steps; planOnly=true — not applied)`,
      changes: { mode: 'plan_only', plan, revisedRoles, ...(skipped.length ? { skippedTracks: skipped } : {}) },
    };
  }
  const validation = await validatePlanPure(plan, validationState(doc, project.id), await registryMetadata(metadata));
  if (!validation.valid) return invalidPlan(action, validation.errors);
  const deps = dependsOnOf(params);
  if (deps === null) return fail(action, 'dependsOn must contain job IDs.', 'validation_failed');
  return startCoreWorkflow(action, deps, (control) =>
    runSteps({ action, plan, resolved: new Map(), extra: { sceneId, revisedRoles, ...(skipped.length ? { skippedTracks: skipped } : {}), ...ignoredCheckpoint(input) } }, control)
  );
};

export const CORE_REVISE_TOOL_HANDLERS: Readonly<Record<string, Handler>> = {
  revise_track: reviseTrack,
  revise_scene: reviseScene,
};
