import { coreBpmLockStatus } from '../../services/core-scene-ipc';
import { submitCoreIntents } from '../../services/core-write-context';
/** Headless core compositions. Every acknowledged resource is retained on failure: no speculative cleanup. */
import type { OperationResult } from '../../../shared/types/tool-registry.types';
import { makeDomainEvent, type DomainEvent } from '../../../shared/types/domain-events';
import { ALLOWED_TIME_SIGNATURES } from '../../../shared/utils/time-signature';
import { LLM_PROMPT_ROLES } from '../../../music-engine/constants/instrument-classification';
import { activeCoreDocument, peekCoreDocumentStore } from '../../services/core-document-runtime';
import { findCoreScene } from '../../services/core-document';
import { coreSceneFor } from '../../services/core-musical-context';
import { startCoreWorkflow, type CoreWorkflowControl } from '../../services/core-workflow-job';
import { coreSceneContractValue } from '../../services/core-scene-contract-data';
import { writeCoreSceneContract } from '../../services/core-scene-contract-service';
import { saveCoreProject } from '../../services/core-project-session';
import { buildSceneCreatePlan, type SceneCreateInput } from '../../services/plan-builder';
import type { Plan } from '../../../shared/types/agent-plan';
import { generateAndApplyCoreContract } from './core-ui-parity-handlers';
import { coreCreateTrackInScene } from './core-instrument-tool-handlers';
import { generateCoreMidiNow } from './core-generation-handlers';
import { coreOwnedTrack, invokeOwnerHost } from './core-panel-route';
import { mkRemediation } from '../../services/next-steps-engine';
import { isTempoInRange, tempoRangeMessage } from '../../../shared/constants/tempo-range';
type Params = Record<string, unknown>;
type Track = { name: string; role: string; prompt: string; bars?: number; key?: string; mode?: string };
interface CoreCompositionInput { action: string; name: string; description: string; bars: number; meter: string; tracks: Track[]; bpm?: number; plan?: Plan }
const words = (e: unknown): string => e instanceof Error ? e.message : String(e);
const nonblank = (v: unknown): v is string => typeof v === 'string' && !!v.trim();
function failure(action: string, message: string): OperationResult { return { success: false, action, message, error: 'validation_failed', remediation: mkRemediation('validation_failed', { reason: message, fix: 'Correct the composition inputs before retrying.' }) }; }
function keyParts(key: unknown, mode: unknown): { key?: string; mode?: string } {
  if (key === undefined && mode === undefined) return {};
  const parts = String(key ?? 'C').trim().split(/\s+/);
  const tonic = parts.shift()!; const m = String(mode ?? (parts.join('_') || 'major')).replace(/\s+/g, '_');
  if (!/^[A-G](#|b)?$/.test(tonic) || !['major', 'minor', 'dorian', 'phrygian', 'lydian', 'mixolydian', 'aeolian', 'locrian', 'harmonic_minor', 'melodic_minor', 'blues', 'pentatonic_major', 'pentatonic_minor'].includes(m)) throw new Error('Unsupported track key or mode.');
  return { key: tonic, mode: m };
}
function admit(action: string, params: Params): CoreCompositionInput | OperationResult {
  const doc = activeCoreDocument()?.doc;
  if (!doc) return failure(action, 'The core project document is not loaded.');
  let p = params; let plan: Plan | undefined;
  if (action === 'make_beat') {
    const input: SceneCreateInput = {
      intent: typeof p.intent === 'string' ? p.intent : typeof p.vibe === 'string' ? `make a ${p.vibe} beat` : 'make a beat',
      ...(typeof p.vibe === 'string' ? { vibe: p.vibe } : {}), ...(typeof p.sceneName === 'string' ? { sceneName: p.sceneName } : {}),
      ...(typeof p.bars === 'number' ? { bars: p.bars } : {}), ...(typeof p.bpm === 'number' ? { bpm: p.bpm } : {}), ...(typeof p.key === 'string' ? { key: p.key } : {}),
      ...(Array.isArray(p.roles) ? { roles: p.roles as string[] } : {}), ...(p.prompts && typeof p.prompts === 'object' ? { prompts: p.prompts as Record<string, string> } : {}),
    };
    plan = buildSceneCreatePlan(input, { createdBy: p.source === 'cli' || p.source === 'mcp' ? p.source : 'workflow', toolOrigin: 'make_beat' });
    if (p.planOnly === true) return { success: true, action, message: `Plan emitted: ${plan.id} (${plan.steps.length} steps; planOnly=true — not applied)`, changes: { mode: 'plan_only', plan } };
    const tracks = plan.steps.filter(s => s.type === 'dsl_track_create').map(s => {
      const midi = plan!.steps.find(m => m.type === 'dsl_generate_midi' && String(m.inputs.trackGuid).includes(s.id));
      return { name: s.inputs.name, role: s.inputs.role, prompt: midi?.inputs.description, bars: midi?.inputs.bars, key: p.key };
    });
    p = { ...p, name: plan.steps[0]?.inputs.name, description: p.vibe ?? p.intent ?? input.intent, barLength: plan.steps[0]?.inputs.barLength, tracks };
  }
  const name = action === 'compose_scene' ? p.sceneName : p.name;
  if (!nonblank(name) || !nonblank(p.description)) return failure(action, 'A nonblank scene name and description are required.');
  if (!coreSceneContractValue({ version: 1, prompt: p.description })) return failure(action, 'Contract description exceeds the 1 MiB data limit.');
  const bars = Number(p.barLength ?? 4);
  if (![2, 4, 8, 16].includes(bars)) return failure(action, 'Scene barLength must be 2, 4, 8, or 16.');
  const focus = coreSceneFor(doc, undefined);
  const meter = String(p.timeSignature ?? (focus ? `${focus.meter.num}/${focus.meter.den}` : '4/4'));
  if (!(ALLOWED_TIME_SIGNATURES as readonly string[]).includes(meter)) return failure(action, 'Unsupported scene time signature.');
  if (p.bpm !== undefined && !isTempoInRange(p.bpm)) return failure(action, tempoRangeMessage(p.bpm));
  const tracks: Track[] = [];
  if (action !== 'compose_contract') {
    if (!Array.isArray(p.tracks) || p.tracks.length === 0) return failure(action, 'Composition requires a non-empty tracks array.');
    const names = new Set<string>();
    for (const raw of p.tracks) {
      if (!raw || typeof raw !== 'object') return failure(action, 'Invalid track specification.');
      const t = raw as Params;
      if (!nonblank(t.name) || !nonblank(t.role) || !nonblank(t.prompt) || !(LLM_PROMPT_ROLES as readonly string[]).includes(t.role)) return failure(action, 'Every track requires a name, canonical role and nonblank prompt.');
      if (names.has(`${t.role}:${t.name}`)) return failure(action, 'Duplicate track names within a role are not allowed.');
      names.add(`${t.role}:${t.name}`);
      const length = t.bars === undefined ? undefined : Number(t.bars);
      if (length !== undefined && (!Number.isInteger(length) || length < 1 || length > bars)) return failure(action, 'Track bars must fit the requested scene.');
      tracks.push({ name: t.name, role: t.role, prompt: t.prompt, ...(length === undefined ? {} : { bars: length }), ...keyParts(t.key, t.mode) });
    }
  }
  if (!peekCoreDocumentStore()?.basePoint()) return failure(action, 'This core does not provide the retry epoch required for composition.');
  return { action, name, description: p.description, bars, meter, tracks, ...(typeof p.bpm === 'number' ? { bpm: p.bpm } : {}), ...(plan ? { plan } : {}) };
}
export async function runCoreComposition(input: CoreCompositionInput, control: CoreWorkflowControl): Promise<OperationResult> {
  const { check } = control; const events: DomainEvent[] = [];
  const changes: Params = { sceneName: input.name, barLength: input.bars, timeSignature: input.meter, createdTrackIds: [], requestedTrackNames: input.tracks.map(t => t.name), trackNames: input.tracks.map(t => t.name), midiSucceeded: [], midiFailed: [], durable: false, resourcesRetained: false };
  const fail = (message: string, stage: string): OperationResult => ({ success: false, action: input.action, message, error: control.hasAcknowledgedMutation() || control.hasUnknownMutation() ? 'composition_partial_failure' : 'composition_failed', changes: { ...changes, failedStage: stage, retentionPolicy: 'retain_acknowledged_resources' }, remediation: mkRemediation('clarification_needed', { reason: message, fix: 'Inspect retained IDs and mutation evidence before retrying. Nothing was deleted or rolled back.', retryable: false }) });
  let stage = 'scene_create';
  const retain = (): void => control.retain(fail('Composition has not completed.', stage));
  try {
    check(); retain();
    const { CORE_TOOL_HANDLERS } = await import('./core-tool-handlers'); check();
    const created = await CORE_TOOL_HANDLERS.scene_create({ name: input.name, barLength: input.bars, timeSignature: input.meter }); check();
    if (!created.success || typeof created.changes?.sceneId !== 'string') return fail(created.message, stage);
    const id = created.changes.sceneId; changes.sceneId = id; changes.dbSceneId = id; changes.resourcesRetained = true;
    events.push(...(created.events ?? [])); retain();
    stage = 'contract'; control.progress(10, 'Generating scene contract');
    const contract = await generateAndApplyCoreContract(id, input.description, { check, requestedBpm: input.bpm }); check();
    if (control.hasUnknownMutation()) return fail('Contract write outcome is unknown; inspect mutation evidence.', stage);
    if (!contract.success && contract.error !== 'generation_failed') return fail(contract.message, stage);
    changes.partial = !contract.success;
    if (contract.success) { Object.assign(changes, contract.changes); events.push(...(contract.events ?? [])); }
    else {
      changes.contractWarning = contract.message;
      const now = activeCoreDocument()!.doc; const lock = coreBpmLockStatus(now);
      Object.assign(changes, { chords: [], genre: null, requestedBpm: input.bpm ?? null, suggestedBpm: null, bpmLocked: lock?.isLocked === true, bpm: now.project.tempo });
      if (input.bpm !== undefined && input.bpm !== now.project.tempo) {
        if (lock?.isLocked) changes.bpmWarning = `Requested ${input.bpm} BPM; project tempo remains locked at ${now.project.tempo}.`;
        else {
          check();
          const tempo = await submitCoreIntents([{ command: 'project.setTempo', params: { bpm: input.bpm } }], { baseSeq: now.seq, baseEpoch: now.openEpoch }); check();
          if (!tempo.ok) return fail(`Requested tempo was not confirmed: ${tempo.error}`, 'requested_bpm');
          events.push(makeDomainEvent('bpm:changed', { bpm: input.bpm })); changes.bpm = input.bpm;
        }
      }
    }
    const scene = activeCoreDocument()?.doc.project; const effective = scene && findCoreScene(scene, id)?.scene;
    if (!effective) return fail('Created scene disappeared.', stage);
    Object.assign(changes, { barLength: effective.lengthBars, timeSignature: `${effective.meter.num}/${effective.meter.den}`, key: effective.key?.tonic ?? null, mode: effective.key?.mode ?? null, bpm: activeCoreDocument()?.doc.project.tempo });
    if (input.tracks.some(t => (t.bars ?? effective.lengthBars) > effective.lengthBars)) return fail('Prompt-selected scene length is shorter than a requested track. No tracks were created.', 'effective_capacity');
    stage = 'contract_prompt'; retain();
    const stored = await writeCoreSceneContract(id, input.description); check();
    if (!stored.success) return fail(stored.error ?? 'Contract prompt was not acknowledged.', stage);
    changes.promptStored = true; retain();
    const succeeded = changes.midiSucceeded as string[]; const failed = changes.midiFailed as Array<{ track: string; error: string; trackId?: string }>;
    for (const [index, track] of input.tracks.entries()) {
      check(); stage = 'track_create'; control.progress(20 + index / input.tracks.length * 65, `Creating ${track.name}`);
      const made = await coreCreateTrackInScene({ name: track.name, role: track.role }, id, check); check();
      if (!made.success || typeof made.changes?.trackId !== 'string') return fail(made.message, stage);
      const trackId = made.changes.trackId; (changes.createdTrackIds as string[]).push(trackId); events.push(...(made.events ?? [])); retain();
      stage = 'track_prompt';
      const owned = coreOwnedTrack(input.action, trackId); if (!owned.ok) return fail(owned.fail.message, stage);
      await invokeOwnerHost(owned.owner, 'setSceneData', [id, `track:${trackId}:prompt`, track.prompt]); check();
      stage = 'midi';
      try {
        const midi = await generateCoreMidiNow({ role: track.role, description: track.prompt, bars: track.bars ?? effective.lengthBars, timeSignature: `${effective.meter.num}/${effective.meter.den}`, ...keyParts(track.key ?? effective.key?.tonic, track.mode ?? effective.key?.mode) }, trackId, check); check();
        if (control.hasUnknownMutation()) return fail('MIDI/preset write outcome is unknown; inspect mutation evidence.', stage);
        if (midi.success) { succeeded.push(track.name); events.push(...(midi.events ?? [])); }
        else failed.push({ track: track.name, trackId, error: midi.error ?? midi.message });
      } catch (err) { check(); if (control.hasUnknownMutation()) return fail(words(err), stage); failed.push({ track: track.name, trackId, error: words(err) }); }
      retain();
    }
    if (input.tracks.length && !succeeded.length) return fail('MIDI generation failed for every track; created resources were retained.', 'midi');
    stage = 'save'; retain(); check();
    const saved = await saveCoreProject(); check();
    if (!saved.success) return fail(saved.error ?? 'Project save was not acknowledged.', stage);
    changes.durable = true;
    if (failed.length) changes.partial = true;
    events.push(makeDomainEvent('workflow:completed', { workflow: input.action, success: true, childEventCount: events.length, summary: `Composed '${input.name}'` }));
    const result: OperationResult = { success: true, action: input.action, message: `Composed '${input.name}'${changes.partial ? ' with partial results; inspect warnings and failed tracks' : ''}`, changes, events };
    if (input.plan) {
      const applied = { mode: 'applied', plan: input.plan, appliedSteps: 1 + (changes.createdTrackIds as string[]).length + succeeded.length, totalSteps: input.plan.steps.length, perStepChanges: { __compose_scene: { ...changes } } };
      result.changes = { ...changes, ...applied };
      Object.assign(result, applied); // preserve legacy make_beat terminal fields
    }
    return result;
  } catch (err) { return fail(words(err), stage); }
}
function handler(action: string): (params: Params) => Promise<OperationResult> {
  return async params => {
    try {
      const input = admit(action, params);
      if ('success' in input) return input;
      const dependencies = params.dependsOn;
      if (dependencies !== undefined && (!Array.isArray(dependencies) || !dependencies.every(d => nonblank(d)))) return failure(action, 'dependsOn must contain job IDs.');
      return startCoreWorkflow(action, dependencies as string[] | undefined, control => runCoreComposition(input, control));
    } catch (err) { return failure(action, words(err)); }
  };
}
export const CORE_COMPOSITION_HANDLERS = { compose_contract: handler('compose_contract'), compose_scene: handler('compose_scene'), make_beat: handler('make_beat') };
