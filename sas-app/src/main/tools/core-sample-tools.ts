/**
 * S-577 (Steve, D-475: "EVERY UI feature should be able to be controlled via an API"): placing an audio file on a
 * panel's track, which the stems, recorder and voice panels do with a button (their host's writeAudioClip) and no tool
 * did. CORE-ONLY (tool-core-classification.ts `CORE_ONLY_TOOLS`): hidden and refused with no core project open, so the
 * legacy surface is unchanged; on a core project the registry routes it to core/core-sample-handlers.ts.
 */

import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import { unsupportedInCoreResult } from './lib/core-tool-result';

export const track_place_audio_clip: ToolDefinition = {
  name: 'track_place_audio_clip',
  deferLoading: true,
  cli: {
    command: 'track place-audio',
    examples: [
      'sas run track_place_audio_clip -p trackId=<trackId> -p filePath=/abs/take.wav',
      'sas run track_place_audio_clip -p trackId="Vox" -p filePath=~/audio/line.wav -p position=2',
    ],
  },
  description: `Put an audio file on a panel's track as its audio clip, the way the stems, recorder and voice panels place audio: the file is copied into the project and replaces the track's audio (projects made with the new engine only).

WHEN TO USE: "put this take on the vocal track", "use break.wav as that track's audio". The track must belong to a panel (panel_create_track, add_sample_track).
WHEN NOT TO USE: To add a library loop as a new track, use add_sample_track. To audition a file without adding it, use sample_preview.
INPUTS: trackId (required): the track (id or name). filePath (required): wav, aiff, flac, mp3 or ogg (~ expands). position (optional): where the clip starts, in seconds from the scene's start (default 0).
OUTPUTS: success → { changes: { trackId, filePath, position, clips: [{ id, source, startFrames, lengthFrames, rate }] } }. One undo step reverts it (the old audio comes back).`,
  inputSchema: {
    type: 'object',
    properties: {
      trackId: { type: 'string', description: 'The track (id or name); it must belong to a panel.' },
      filePath: { type: 'string', description: 'The audio file (absolute, or ~/...).' },
      position: { type: 'number', description: 'The clip start in seconds from the scene start (default 0).' },
    },
    required: ['trackId', 'filePath'],
  },
  async handler(): Promise<OperationResult> {
    return unsupportedInCoreResult('track_place_audio_clip', 'it runs on projects made with the new engine only');
  },
};

/**
 * D-688 (Steve: "A 'remove sample' command (Recommended)"): an explicit remove of a sample imported into the project
 * (import_samples, the loops panel's Add from disk). CORE-ONLY: project samples exist on new-engine projects only.
 */
export const remove_project_sample: ToolDefinition = {
  name: 'remove_project_sample',
  deferLoading: true,
  cli: {
    command: 'sample remove-from-project',
    examples: ['sas run remove_project_sample -p sampleId=core-sample:<sha256>'],
  },
  description: `Remove a sample that was imported into this project (import_samples) from the project's samples (projects made with the new engine only). Refused while any track or clip still uses it: the reply names them; delete those tracks first (sample_track_delete). Nothing is ever removed on its own.

WHEN TO USE: "remove kick.wav from this project", "drop the samples I imported and no longer use".
WHEN NOT TO USE: To delete a track that plays a sample, use sample_track_delete. Samples in the sample library are not project samples.
INPUTS: sampleId (required): the project sample's id (core-sample:<sha256>, as import_samples answered it).
OUTPUTS: success → { changes: { sampleId, filename } }. Refused with error 'sample_in_use' and changes.uses: [{ sceneId, sceneName, trackId, trackName, clipId? }] while it is used; 'sample_not_found' when the project holds no such sample. The file inside the project is then cleaned up by the engine once no undo step can reach it: a sample that was never placed goes after the engine's grace period, while one that was ever placed is kept as long as an undo step still uses it (so undoing a track delete still sounds). Importing the file again brings it back to the project's samples. Not an undo step.`,
  inputSchema: {
    type: 'object',
    properties: {
      sampleId: { type: 'string', description: 'The project sample id (core-sample:<sha256>), as import_samples answered it.' },
    },
    required: ['sampleId'],
  },
  async handler(): Promise<OperationResult> {
    return unsupportedInCoreResult('remove_project_sample', 'project samples exist on projects made with the new engine only');
  },
};

export const coreSampleTools: ToolDefinition[] = [track_place_audio_clip, remove_project_sample];
