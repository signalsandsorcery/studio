/** S-639: completed headless generate_track on core. Failed composites retain resources: document CAS alone
 * cannot prove that nobody changed a created track's separate panel/plugin data, so deletion is not compensation. */
import type { OperationResult } from '../../../shared/types/tool-registry.types';
import { makeDomainEvent } from '../../../shared/types/domain-events';
import { activeCoreDocument } from '../../services/core-document-runtime';
import { findCoreScene } from '../../services/core-document';
import { coreSceneFor } from '../../services/core-musical-context';
import { getCurrentCoreProject } from '../../services/core-project-state';
import { captureCoreOperationGuard, composeCoreOperationGuards, currentCoreOperationGuard, runInCoreOperationGuard, CoreOperationCancelledError } from '../../services/core-operation-guard';
import { mkRemediation } from '../../services/next-steps-engine';
import { generateCoreMidiNow } from './core-generation-handlers';
import { coreCreateTrackInScene } from './core-instrument-tool-handlers';
import { setCoreMusicalContextForScene } from './core-app-data-handlers';
import { coreOwnedTrack, invokeOwnerHost } from './core-panel-route';

const action = 'generate_track';
type Params = Record<string, unknown>;
const words = (e: unknown): string => e instanceof Error ? e.message : String(e);

export async function generateCoreTrack(params: Params): Promise<OperationResult> {
  // Admission precedes the first await: focus changes do not retarget this operation, and reopening even the
  // same package invalidates its writes. The registry's execute/write contexts remain on this awaited chain.
  const project = getCurrentCoreProject();
  const doc = activeCoreDocument()?.doc;
  if (!project || !doc) return { success: false, action, message: 'The project document is not loaded yet.', error: 'project_not_loaded' };
  const check = composeCoreOperationGuards(currentCoreOperationGuard(), captureCoreOperationGuard('The project changed during generate_track; nothing more was written.'));
  const admittedSceneId = coreSceneFor(doc, undefined)?.id;
  const role = typeof params.role === 'string' ? params.role : '';
  const prompt = typeof params.prompt === 'string' ? params.prompt : '';
  const trackName = typeof params.name === 'string' ? params.name : role.charAt(0).toUpperCase() + role.slice(1);
  let sceneId = admittedSceneId;
  let sceneCreated = false;
  let trackId: string | undefined;
  let stage = 'validation';
  const uncertainOutcomes: string[] = [];
  const contextChanges: Params = {};
  const contextRefusals: string[] = [];
  let pendingMutation = false;
  const resultError = (r: OperationResult): Error => new Error(r.error ?? r.message);
  return runInCoreOperationGuard(check, async () => {
    try {
      check();
      if (!role || !prompt) return { success: false, action, message: 'generate_track requires role and prompt', error: 'missing required fields' };
      const bars = Number(params.bars ?? 4);
      if (!Number.isInteger(bars) || bars < 1 || bars > 32) return { success: false, action, message: 'bars must be an integer from 1 to 32.', error: 'unsupported_value', remediation: mkRemediation('unsupported_value', { fix: 'Choose an integer from 1 to 32.' }) };
      const checkCapacity = (): void => {
        check();
        if (!sceneId) return;
        const currentDoc = activeCoreDocument()?.doc;
        const scene = currentDoc && findCoreScene(currentDoc.project, sceneId)?.scene;
        if (!scene) throw new Error('The selected scene is no longer available.');
        if (bars > scene.lengthBars) throw new Error(`The requested ${bars} bars exceed the selected scene length (${scene.lengthBars} bars). Choose fewer bars or resize the scene separately.`);
      };
      checkCapacity();
      if (!sceneId) {
        const sceneName = params.sceneName ?? 'Scene 1';
        if (typeof sceneName !== 'string' || sceneName.trim() === '') return { success: false, action, message: 'name is required', error: 'validation_failed', remediation: mkRemediation('validation_failed', { fix: 'Pass a nonblank sceneName, or omit it for Scene 1.' }) };
        stage = 'scene_create';
        const { CORE_TOOL_HANDLERS } = await import('./core-tool-handlers');
        check();
        pendingMutation = true;
        const r = await CORE_TOOL_HANDLERS.scene_create({ name: sceneName, barLength: bars, timeSignature: `${doc.project.meter.num}/${doc.project.meter.den}` });
        if (r.success && typeof r.changes?.sceneId === 'string') { sceneId = r.changes.sceneId; sceneCreated = true; pendingMutation = false; }
        check();
        if (!r.success) {
          const code = r.changes?.coreErrorCode;
          if (typeof code === 'string' && !['UNCERTAIN', 'RPC_TIMEOUT', 'BATCH_OUTCOME_UNKNOWN', 'BATCH_CONFIRMING'].includes(code)) pendingMutation = false;
          throw resultError(r);
        }
        if (typeof r.changes?.sceneId !== 'string') throw new Error('Scene creation returned no scene id.');
        sceneId = r.changes.sceneId;
        sceneCreated = true;
        pendingMutation = false;
      }
      stage = 'track_create';
      checkCapacity();
      const created = await coreCreateTrackInScene({ name: trackName, role }, sceneId, () => { checkCapacity(); pendingMutation = true; });
      if (created.success && typeof created.changes?.trackId === 'string') { trackId = created.changes.trackId; pendingMutation = false; }
      check();
      if (!created.success) {
        throw resultError(created);
      }
      if (typeof created.changes?.trackId !== 'string') throw new Error('Track creation returned no track id.');
      trackId = created.changes.trackId;
      pendingMutation = false;
      stage = 'prompt';
      const owner = coreOwnedTrack(action, trackId);
      if (!owner.ok) throw resultError(owner.fail);
      pendingMutation = true;
      await invokeOwnerHost(owner.owner, 'setSceneData', [sceneId, `track:${trackId}:prompt`, prompt]);
      check();
      pendingMutation = false;
      // Legacy ordering is intentional: context is best-effort AFTER track creation, so contract locks remain.
      const key = typeof params.key === 'string' ? params.key : undefined;
      const mode = typeof params.mode === 'string' ? params.mode : undefined;
      const contextRequests: Params[] = [
        ...(params.bpm !== undefined ? [{ bpm: params.bpm }] : []),
        ...(key || mode ? [{ key: `${key ?? 'C'} ${mode ?? 'major'}` }] : []),
      ];
      for (const contextRequest of contextRequests) {
        stage = 'musical_context';
        try {
          pendingMutation = true;
          const r = await setCoreMusicalContextForScene(contextRequest, sceneId);
          if (r.success) Object.assign(contextChanges, r.changes);
          check();
          pendingMutation = false;
          if (!r.success) {
            contextRefusals.push(r.error ?? r.message);
            if (['UNCERTAIN', 'RPC_TIMEOUT', 'BATCH_OUTCOME_UNKNOWN', 'BATCH_CONFIRMING'].includes(String(r.changes?.coreErrorCode))) uncertainOutcomes.push(stage);
          }
        } catch (err) {
          check(); // best-effort must not swallow cancellation
          uncertainOutcomes.push(stage);
          contextRefusals.push(words(err));
          pendingMutation = false;
        }
      }
      stage = 'generation';
      pendingMutation = true;
      const midi = await generateCoreMidiNow({ role, description: prompt, style: prompt, bars: params.bars, key: params.key, mode: params.mode }, trackId, check);
      check();
      if (!midi.success) throw resultError(midi);
      pendingMutation = false;
      let audio: unknown;
      stage = 'preview';
      try {
        const { coreGetOrRenderPreview } = await import('../../services/core-scene-export');
        check();
        audio = await coreGetOrRenderPreview({ sceneId });
        check();
      } catch {
        check(); // render failure is nonfatal; original-session cancellation is not
      }
      return {
        success: true, action, message: `Generated ${role} track '${trackName}' with MIDI`,
        changes: { sceneId, sceneCreated, trackId, trackName, role, notesGenerated: midi.changes?.notes_generated ?? null, ...(midi.changes?.quality ? { quality: midi.changes.quality } : {}), ...(audio ? { audio } : {}), ...(contextRequests.length ? { contextChanges, contextRefusals, uncertainOutcomes, ...(contextRefusals.length || uncertainOutcomes.length ? { warnings: ['MIDI completed, but requested musical context was not fully confirmed. Inspect contextChanges, contextRefusals and uncertainOutcomes before retrying.'] } : {}) } : {}) },
        events: [makeDomainEvent('track:created', { sceneId, trackId, engineTrackId: trackId, role, displayName: trackName, kind: 'synth' }), makeDomainEvent('workflow:completed', { workflow: action, success: true, childEventCount: 1, summary: `Generated ${role} track '${trackName}'` })],
      };
    } catch (err) {
      if (pendingMutation && !uncertainOutcomes.includes(stage)) uncertainOutcomes.push(stage);
      const partial = sceneCreated || trackId !== undefined || uncertainOutcomes.length > 0 || Object.keys(contextChanges).length > 0;
      const message = words(err);
      return {
        success: false, action, message: partial ? 'generate_track stopped; created resources were retained.' : 'generate_track failed',
        error: partial ? 'generate_track_partial_failure' : err instanceof CoreOperationCancelledError ? 'operation_cancelled' : message,
        ...(partial ? { changes: { projectId: project.id, openedAt: project.openedAt, openEpoch: project.openEpoch, ...(sceneId ? { sceneId } : {}), sceneCreated, ...(trackId ? { trackId } : {}), trackName, role, failedStage: stage, cause: message, cancelled: err instanceof CoreOperationCancelledError, contextChanges, contextRefusals, uncertainOutcomes, resourcesRetained: true }, remediation: mkRemediation('clarification_needed', { reason: message, fix: 'Inspect the reported project and resource IDs before retrying. Context changes and uncertain operations were not rolled back.', retryable: false }) } : {}),
        suggestion: partial ? 'Inspect the retained resources before deciding whether to retry; do not repeat an uncertain creation.' : 'Try again with a simpler prompt, or use dsl_track_create + dsl_generate_midi separately to iterate.',
        events: [makeDomainEvent('workflow:completed', { workflow: action, success: false, childEventCount: 0, summary: message })],
      };
    }
  });
}
