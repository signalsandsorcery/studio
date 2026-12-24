/**
 * Preview tools — agent-facing audio rendering.
 *
 * `sas_render_preview(sceneId | trackId, refresh?)` returns an
 * AudioPreview the agent can pass to a media player or describe back
 * to the user. Closes the open-loop "agent can't hear" problem.
 *
 * Internally just routes to `audio-preview-service.getOrRender`. Kept
 * as a separate ToolDefinition so it has its own MCP-facing schema
 * and registry entry; the underlying service is what most callers
 * actually want.
 */

import type {
  ToolDefinition,
  OperationResult,
} from '../../shared/types/tool-registry.types';
import { getOrRender } from '../services/audio-preview-service';
import { requireProjectAsync, findSceneBySelector } from './lib/prerequisites';

export const sas_render_preview: ToolDefinition = {
  name: 'sas_render_preview',
  cli: {
    command: 'preview',
    examples: [
      'sas preview --scene-id <sceneId>',
      'sas preview --track-id t-abc',
      'sas preview --scene-id <sceneId> --refresh',
    ],
  },
  description: `Render an audio preview of a scene or single track. Returns
file:// URL + duration + 1-line summary. Uses render-cache when fresh;
re-renders on miss / stale / refresh.

WHEN TO USE: After applying a plan to verify the result, OR when the user
asks "what does this sound like?" Cheap on cache hits (no engine RPC);
slow (5–30s) on miss.
INPUTS: sceneId (string, optional) OR trackId (string, optional). One required.
        refresh (bool, optional) — force re-render even on fresh cache.
        bpm/bars (number, optional) — override scene defaults.
OUTPUTS: { changes: { audio: AudioPreview, sceneId?, trackId? } } where
AudioPreview = { url, durationSeconds, sampleRate, contentHash, summary,
cacheHit, staleness }.`,
  inputSchema: {
    type: 'object',
    properties: {
      sceneId: { type: 'string', description: 'Scene to preview (engine id or name)' },
      trackId: { type: 'string', description: 'Track to bounce in isolation (uses C++ trackIds filter)' },
      refresh: { type: 'boolean', description: 'Force re-render even if cache is fresh' },
      bpm: { type: 'number' },
      bars: { type: 'number' },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('sas_render_preview');
    if (!projectCheck.ok) return projectCheck.errorResult;

    // S-346: a scene selector resolves to one of this project's scenes (by
    // name or id) — never straight to scene.renderOnly, which also renders a
    // deck clone (`perf_…`) or a whole "Deck: …" folder by its id or name.
    let sceneId: string | undefined;
    if (typeof params.sceneId === 'string' && params.sceneId.trim() !== '') {
      const sceneCheck = await findSceneBySelector(params.sceneId, 'sas_render_preview');
      if (!sceneCheck.ok) return sceneCheck.errorResult;
      sceneId = sceneCheck.dbSceneId ?? sceneCheck.sceneName;
    }

    const result = await getOrRender({
      sceneId,
      trackId: params.trackId as string | undefined,
      refresh: params.refresh as boolean | undefined,
      bpm: params.bpm as number | undefined,
      bars: params.bars as number | undefined,
    });

    if (!result.ok) {
      return {
        success: false,
        action: 'sas_render_preview',
        message: result.error,
        error: result.error,
        suggestion:
          result.code === 'no_scene'
            ? 'Pass either sceneId or trackId.'
            : result.code === 'engine_unreachable'
              ? 'Check `sas engine status` and ensure the audio engine is running.'
              : undefined,
      };
    }

    const sceneOrTrack = params.sceneId
      ? `scene '${params.sceneId}'`
      : `track '${params.trackId ?? 'unknown'}'`;
    return {
      success: true,
      action: 'sas_render_preview',
      message: `Previewed ${sceneOrTrack}: ${result.preview.summary}`,
      changes: {
        audio: result.preview,
        ...(params.sceneId ? { sceneId: params.sceneId } : {}),
        ...(params.trackId ? { trackId: params.trackId } : {}),
      },
    };
  },
};

export const previewTools: ToolDefinition[] = [sas_render_preview];
