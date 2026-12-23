/**
 * S-639 B6 (D-499 headless parity): `dsl_track_set_role` and `dsl_sample_add` on a project of the engine core.
 *
 *   - `dsl_track_set_role`: the legacy tool UPDATEs `tracks.role` + `layer_family` in the music DB. On core it is the
 *     owning panel's own `setTrackRole` (core-plugin-hosting.ts: ONE `meta.patch` of `app.role` + `app.layerFamily`, the
 *     family by the same `familyFromProvenanceAndRole` rule; a frozen track's freeze is lifted after the write), through
 *     the panel's routed host path. No music-DB row (D-488). The reply is the legacy one; `layerFamily` is read back from
 *     the document. Sample and audio tracks are refused in the legacy words (they have no role to change), and so is a
 *     track no panel owns.
 *   - `dsl_sample_add`: the legacy tool resolves the description against the sample library, then inserts a
 *     `sample_tracks` row. On core the resolution is the same (`findSampleBySelector`, a read of the machine's library),
 *     then the add is the loops panel's own add, exactly as the core `add_sample_track` does it (core-sample-handlers.ts:
 *     the panel's fit to the scene, then its createSampleTrack). `sampleId` stays the library sample the description
 *     resolved to; `placedSampleId` names what was placed (a fitted scratch copy, when the fit ran).
 */

import type { OperationResult } from '../../../shared/types/tool-registry.types';
import { makeDomainEvent } from '../../../shared/types/domain-events';
import { LLM_PROMPT_ROLES } from '../../../music-engine/constants/instrument-classification';
import { mkRemediation, remediationToSuggestion } from '../../services/next-steps-engine';
import { activeCoreDocument } from '../../services/core-document-runtime';
import { findCoreTrack } from '../../services/core-document';
import { coreTrackRole, META_REGISTRY } from '../../services/core-meta';
import { projectSampleCandidates } from '../../services/core-project-samples';
import { isCoreAudioTrack } from '../../services/core-sample-tracks';
import { findSampleBySelector, findTrackBySelector } from '../lib/prerequisites';
import { coreOwnedTrack, hostErrorText, invokeOwnerHost } from './core-panel-route';

type Params = Record<string, unknown>;
type Handler = (params: Params) => Promise<OperationResult>;

// ---------------------------------------------------------------------------------------------------------------
// dsl_track_set_role
// ---------------------------------------------------------------------------------------------------------------

function notAGenerator(action: string, trackName: string): OperationResult {
  const remediation = mkRemediation('track_not_found', {
    reason: `"${trackName}" is not a generator track — roles apply to synth/drum/instrument tracks, not sample/audio (loop/stem) tracks.`,
    fix: 'Pick a generator track (see dsl_list_tracks), or re-create the part via dsl_track_create with the desired role.',
  });
  return { success: false, action, message: `"${trackName}" has no role to change`, error: 'not a generator track', suggestion: remediationToSuggestion(remediation), remediation };
}

const setTrackRole: Handler = async (params) => {
  const action = 'dsl_track_set_role';
  const selector = String(params.track ?? '');
  const role = String(params.role ?? '');
  if (!LLM_PROMPT_ROLES.includes(role as (typeof LLM_PROMPT_ROLES)[number])) {
    const remediation = mkRemediation('unsupported_value', { reason: `"${role}" is not a canonical role.`, fix: `Pass one of: ${LLM_PROMPT_ROLES.join(', ')}.` });
    return { success: false, action, message: `Unknown role "${role}"`, error: `unsupported role: ${role}`, suggestion: remediationToSuggestion(remediation), remediation };
  }
  const gate = await findTrackBySelector(selector, action);
  if (!gate.ok) return gate.errorResult;
  const { trackId, trackName } = gate;
  const doc = activeCoreDocument()?.doc;
  const place = doc ? findCoreTrack(doc.project, trackId) : undefined;
  if (!place || isCoreAudioTrack(place.track)) return notAGenerator(action, trackName);
  const owned = coreOwnedTrack(action, trackId);
  if (!owned.ok) return owned.fail;
  const previousRole = coreTrackRole(place.track);
  try {
    // sceneId undefined: the panels' active scene stays where it is (a role change moves no focus)
    await invokeOwnerHost<void>(owned.owner, 'setTrackRole', [trackId, role]);
  } catch (err: unknown) {
    const msg = hostErrorText(err);
    return { success: false, action, message: `Failed to set the role of "${trackName}"`, error: msg, suggestion: 'Read the message (a read-only project, a closed project, ...), then retry.' };
  }
  const now = activeCoreDocument()?.doc;
  const after = now ? findCoreTrack(now.project, trackId)?.track : undefined;
  const family = after?.meta[META_REGISTRY.track.layerFamily];
  const layerFamily = typeof family === 'string' && family !== '' ? family : null;
  return {
    success: true,
    action,
    message: `Set "${trackName}" role to ${role}`,
    changes: { track: trackName, trackId, role, previousRole, layerFamily },
    events: [makeDomainEvent('track:role-changed', { trackId, role, layerFamily })],
    nextSteps: [
      {
        description: `Shuffle a ${role} preset onto "${trackName}" (the new role re-keyed its preset categories)`,
        cli: `sas run dsl_shuffle_preset -p track="${trackName}"`,
        mcp: { tool: 'dsl_shuffle_preset', args: { track: trackName } },
        priority: 'primary',
      },
      {
        description: `Regenerate MIDI so the part plays like a ${role} line`,
        cli: `sas run dsl_generate_midi -p track="${trackName}" -p prompt="${role} part"`,
        mcp: { tool: 'dsl_generate_midi', args: { track: trackName, prompt: `${role} part` } },
        priority: 'secondary',
      },
    ],
  };
};

// ---------------------------------------------------------------------------------------------------------------
// dsl_sample_add
// ---------------------------------------------------------------------------------------------------------------

const sampleAdd: Handler = async (params) => {
  const action = 'dsl_sample_add';
  const selector = String(params.selector ?? '').trim();
  const targetBpm = typeof params.targetBpm === 'number' && Number.isFinite(params.targetBpm) ? params.targetBpm : undefined;
  const targetKey = typeof params.targetKey === 'string' && params.targetKey.trim().length > 0 ? params.targetKey.trim() : undefined;
  if (!selector) {
    return { success: false, action, message: '`selector` is required', error: 'Invalid input', remediation: mkRemediation('validation_failed', { reason: '`selector` is required (e.g. "disco kick").' }) };
  }
  const sampleGate = await findSampleBySelector(selector, action, { targetBpm, targetKey }, await projectSampleCandidates());
  if (!sampleGate.ok) return sampleGate.errorResult;
  const { CORE_TOOL_HANDLERS } = await import('./core-tool-handlers');
  const added = await CORE_TOOL_HANDLERS.add_sample_track({ sampleId: sampleGate.sampleId });
  if (!added.success) return { ...added, action };
  const c = added.changes ?? {};
  return {
    success: true,
    action,
    message: `Added '${sampleGate.sampleFilename}' to active scene${c.operation === 'fit' ? ' (fitted to the scene)' : c.operation === 'unfitted' ? ' (placed as it is: the fit failed)' : ''}`,
    changes: {
      ...c,
      trackId: c.trackId,
      trackName: c.trackName,
      sampleId: sampleGate.sampleId,
      sampleName: sampleGate.sampleFilename,
      placedSampleId: c.sampleId,
    },
    ...(added.events ? { events: added.events } : {}),
  };
};

export const CORE_ROLE_SAMPLE_TOOL_HANDLERS: Readonly<Record<string, Handler>> = {
  dsl_track_set_role: setTrackRole,
  dsl_sample_add: sampleAdd,
};
