/**
 * D-499 / D-475 (headless parity): the panels' "Copy" button (sas-plugin-sdk TrackRow `sdk-copy-button` →
 * useGeneratorPanelCore `handleCopy` → `host.duplicateTrack`) as a tool, on BOTH engines. It runs the owning
 * panel's own host method, so the copy is the button's: the track's MIDI and role on a new track right after it,
 * named "<name>-copy", with a different preset when the source plays the default Surge XT (D-403: v1's behaviour).
 *
 *   - a legacy-engine project (this handler): the owner is the track row's `plugin_id` (as `assertOwned` recovers it);
 *   - a new-engine project (core/core-panel-duplicate-handler.ts): the owner is the track's `meta['app.owner']`.
 * A track no panel owns is refused in words (a panel copies only its own tracks).
 */

import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import type { PluginTrackHandle } from '../../shared/types/plugin-sdk.types';
import { makeDomainEvent } from '../../shared/types/domain-events';
import { mkRemediation, remediationToSuggestion } from '../services/next-steps-engine';
import { findTrackBySelector, requireProjectAsync } from './lib/prerequisites';

export const PANEL_DUPLICATE_ACTION = 'panel_duplicate_track';

/** The tool's reply for a copy the panel made (shared by both engines' handlers). */
export function panelDuplicateReply(sourceTrackId: string, sourceName: string, panel: string, sceneId: string, copy: PluginTrackHandle & { warnings?: string[] }): OperationResult {
  const warnings = Array.isArray(copy.warnings) ? copy.warnings : [];
  return {
    success: true,
    action: PANEL_DUPLICATE_ACTION,
    message: `Copied "${sourceName}" → "${copy.name}"`,
    changes: {
      trackId: copy.id,
      name: copy.name,
      sourceTrackId,
      panel,
      role: copy.role ?? null,
      instrumentPluginId: copy.instrumentPluginId ?? null,
      instrumentName: copy.instrumentName ?? null,
      sceneId,
      ...(warnings.length > 0 ? { warnings } : {}),
    },
    events: [makeDomainEvent('track:created', { sceneId, trackId: copy.id, displayName: copy.name, kind: 'synth', ...(copy.role ? { role: copy.role } : {}) })],
    nextSteps: [
      { description: 'Try another sound on the copy', cli: `sas run dsl_shuffle_preset -p track=${copy.id}`, mcp: { tool: 'dsl_shuffle_preset', args: { track: copy.id } }, priority: 'primary' },
    ],
  };
}

/** The refusal of a track no panel owns, or the panel's own refusal, in words. */
export function panelDuplicateRefusal(message: string, error: string, fix: string): OperationResult {
  const remediation = mkRemediation('unsupported_value', { reason: message, fix, retryable: false });
  return { success: false, action: PANEL_DUPLICATE_ACTION, message, error, remediation, suggestion: remediationToSuggestion(remediation) };
}

export const panel_duplicate_track: ToolDefinition = {
  name: 'panel_duplicate_track',
  deferLoading: true,
  emits: ['track:created'],
  cli: {
    command: 'panel duplicate-track',
    examples: ['sas run panel_duplicate_track -p track="Lead"', 'sas run panel_duplicate_track -p track=<trackId>'],
  },
  description: `Copy a panel's track exactly as the track row's "Copy" button does: the panel that owns the track makes the copy right after it, named "<name>-copy", with the same MIDI and role. A track playing the default Surge XT synth gets a DIFFERENT preset (a new sound); any other instrument or a sampler keeps its sound.

WHEN TO USE: "copy the lead", "duplicate this bass track". Then shuffle or set its sound (dsl_shuffle_preset, dsl_set_preset) or edit its notes.
WHEN NOT TO USE: To copy a whole scene, use scene_duplicate. To copy only the effects from one track onto another, use the panel's FX copy.
INPUTS: track (required): the track (name or id). It must belong to a panel (drums, synths, bass, pads, ...).
OUTPUTS: success → { changes: { trackId, name, sourceTrackId, panel, role, instrumentPluginId, instrumentName } } and emits track:created. One undo step reverts the copy.`,
  inputSchema: {
    type: 'object',
    properties: {
      track: { type: 'string', aliases: ['trackId', 'trackGuid'], description: 'The track to copy (name or id).' },
    },
    required: ['track'],
  },
  async handler(params): Promise<OperationResult> {
    const action = PANEL_DUPLICATE_ACTION;
    const gate = await requireProjectAsync(action);
    if (!gate.ok) return gate.errorResult;
    const t = await findTrackBySelector(String(params.track ?? ''), action);
    if (!t.ok) return t.errorResult;
    // A core project takes the core route (tool-core-classification). The track's owning panel was its retired
    // music-DB row (D-672), whose read threw and left no owner: the legacy route answers that refusal.
    return panelDuplicateRefusal(`"${t.trackName}" belongs to no panel, so no panel can copy it.`, 'track_not_owned', 'Copy a track a panel made (drums, synths, bass, pads, ...).');
  },
};

export const panelDuplicateTools: ToolDefinition[] = [panel_duplicate_track];
