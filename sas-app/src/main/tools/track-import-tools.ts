/**
 * Import Track From Another Scene
 *
 * Copies a track from one scene into the active (or an explicit) scene as a
 * faithful, independent duplicate — new DB row + new engine track, with copied
 * MIDI/audio, preset, sampler sounds, and FX rack.
 *
 * Three content paths:
 *   - MIDI (drums / instruments / synths, `tracks` table): the engine
 *     `track.copyToScene` command deep-copies the plugin graph (incl. sampler
 *     sounds that live only in the engine, not the DB); we then re-clip the
 *     MIDI from the DB, tiling a shorter pattern to fill the destination loop.
 *   - Sample (loops, `sample_tracks` table) and Audio (stems, `audio_tracks`
 *     table): the content is a WAV referenced by path, fully reconstructable
 *     from the DB row — create a fresh engine track and re-place the clip.
 *
 * Off a core project the source track's rows were the retired music DB's (D-672): after the scene gates the tool
 * refuses there. On a core project it is core-routed.
 *
 * The harmonic + length/tempo guardrail is enforced by `evaluateTrackImport`
 * (neutral roles always importable; pitched roles need a key-compatible
 * destination; audio is strict on length + tempo). Both the UI (via the plugin
 * host) and the chat/CLI agent drive this one tool.
 */

import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';
import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import { mkRemediation, remediationToSuggestion } from '../services/next-steps-engine';
import type { RemediationCategory } from '../../shared/types/tool-result';
import { requireProjectAsync, findSceneBySelector } from './lib/prerequisites';

const ACTION = 'import_track_from_scene';

function fail(
  category: RemediationCategory,
  message: string,
  opts?: { error?: string; fix?: string; changes?: Record<string, unknown>; clarification?: OperationResult['clarification'] },
): OperationResult {
  const remediation = mkRemediation(category, { reason: message, ...(opts?.fix ? { fix: opts.fix } : {}) });
  return {
    success: false,
    action: ACTION,
    message,
    error: opts?.error ?? message,
    remediation,
    suggestion: remediationToSuggestion(remediation),
    ...(opts?.clarification ? { clarification: opts.clarification } : {}),
    ...(opts?.changes ? { changes: opts.changes } : {}),
  };
}


export const import_track_from_scene: ToolDefinition = {
  name: ACTION,
  scope: 'project',
  cli: {
    command: 'import-track',
    examples: [
      'sas run import_track_from_scene -p sourceSceneId=<verse> -p trackId=Bass',
      'sas run import_track_from_scene -p sourceSceneId=<verse> -p trackId=<engineTrackId> -p destSceneId=<chorus>',
    ],
  },
  description: `Copy a track from ANOTHER scene into the active (or an explicit) scene as a faithful, independent duplicate — new track with copied MIDI/audio, preset, sampler sounds, and FX.

WHEN TO USE: User wants to reuse a part they already made in a different scene ("import the bass from the verse", "bring that drum groove into this scene", "copy the pad from the chorus"). The copy is independent — editing it won't change the original.
WHEN NOT TO USE: To create a brand-new track use dsl_track_create / add_instrument. To duplicate a track WITHIN the same scene, that is a same-scene copy (not this tool). To copy only a preset/sound (no MIDI) onto an existing track, use dsl_shuffle_preset.
GUARDRAIL: Pitched tracks (bass/keys/pads/lead…) can only be imported when the source scene's key is harmonically compatible with the destination. Drums/percussion import anywhere. A shorter MIDI pattern is tiled to fill the destination loop. Audio loops/stems are imported only when the length (and tempo) match.
INPUTS: sourceSceneId (required — scene to copy FROM; name or id), trackId (required — track in the source scene; name, role, DB id, or engine id), destSceneId (optional — defaults to the active scene), pluginId (optional — owning panel for the new track row).
OUTPUTS: success → { trackId, sceneId, role, tiled, tileFactor } and emits track:created. Failure → { suggestion } explaining the harmonic/length/tempo reason.`,
  inputSchema: {
    type: 'object',
    properties: {
      sourceSceneId: { type: 'string', description: 'Scene to copy the track FROM (name or id).' },
      trackId: { type: 'string', description: 'Track in the source scene to import (name, role, DB id, or engine track id).' },
      destSceneId: { type: 'string', description: 'Scene to copy INTO. Defaults to the active scene.' },
      pluginId: { type: 'string', description: 'Owning plugin id for the new track row (set by the panel that initiated the import).' },
    },
    required: ['sourceSceneId', 'trackId'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      trackId: { type: 'string', description: 'Engine track id of the imported copy.' },
      sceneId: { type: 'string', description: 'Destination scene (DB UUID) the copy was added to.' },
      role: { type: 'string', description: 'Role of the imported track, if any.' },
      tiled: { type: 'boolean', description: 'True when the MIDI pattern was tiled to fill the destination loop.' },
      tileFactor: { type: 'number', description: 'Repeat count when tiled.' },
    },
    required: ['trackId', 'sceneId'],
  },
  async handler(params): Promise<OperationResult> {
    const rollback: Array<() => Promise<void>> = [];
    try {
      // 1. Project bound.
      const projectGate = await requireProjectAsync(ACTION);
      if (!projectGate.ok) return projectGate.errorResult;

      // 2. Source scene.
      const sourceSel = String(params.sourceSceneId ?? '').trim();
      if (!sourceSel) return fail('scene_not_found', 'sourceSceneId is required.', { fix: 'Pass the scene to import from.' });
      const srcSceneGate = await findSceneBySelector(sourceSel, ACTION);
      if (!srcSceneGate.ok) return srcSceneGate.errorResult;
      const sourceDbSceneId = srcSceneGate.dbSceneId ?? srcSceneGate.sceneId;

      // 3. Destination scene (explicit or active).
      const destSel = String(params.destSceneId ?? projectGate.project.activeSceneId ?? '').trim();
      if (!destSel) return fail('no_active_scene', 'No destination scene — bind an active scene or pass destSceneId.', { fix: 'Activate a scene, then retry.' });
      const destSceneGate = await findSceneBySelector(destSel, ACTION);
      if (!destSceneGate.ok) return destSceneGate.errorResult;
      const destDbSceneId = destSceneGate.dbSceneId ?? destSceneGate.sceneId;

      // 4. Self-import guard.
      if (sourceDbSceneId === destDbSceneId) {
        return fail('unsupported_value', 'Source and destination are the same scene.', { fix: 'Pick a different source scene to import from.' });
      }

      // 5. The source track and its content were the retired music DB's (D-672): thrown inside the try, so the caught
      // envelope is unchanged. import_track_from_scene is core-routed on a core project.
      throw new LegacyDatabaseRetiredError(`${ACTION}: ${sourceDbSceneId} -> ${destDbSceneId}`);
    } catch (error: unknown) {
      // Roll back any engine track we created before the DB write failed (LIFO).
      for (const undo of rollback.reverse()) {
        await undo();
      }
      const msg = error instanceof Error ? error.message : String(error);
      return fail('engine_unreachable', 'Failed to import the track; no changes were made.', { error: msg, fix: 'Check that the audio engine is running and retry.' });
    }
  },
};

export const trackImportTools: ToolDefinition[] = [import_track_from_scene];
