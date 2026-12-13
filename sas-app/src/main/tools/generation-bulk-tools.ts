/**
 * Bulk generation tools — Phase 6 of the CLI/PI-Agent coverage plan.
 *
 * Wraps the per-track generation surface with scene-level orchestration
 * so the agent can say "generate MIDI for everything in the verse" in
 * one call instead of looping with N separate dsl_generate_midi calls.
 *
 * Surfaces:
 *   generate_scene_midi_bulk — generate MIDI for every track in a scene
 *
 * Heavy delegation: this tool calls the registered `dsl_generate_midi`
 * tool through the ToolRegistry rather than re-implementing the
 * generation pipeline. The single-track tool already owns the LLM
 * round-trip, the post-processing, the dedup window, and the prereq
 * chain.
 */

import { getSharedEngine } from '../../audio-engine/engine-client';
import { ToolRegistry } from '../services/tool-registry';
import type {
  OperationResult,
  ToolDefinition,
} from '../../shared/types/tool-registry.types';
import { requireActiveSceneAsync } from './lib/prerequisites';
import { startAsyncJob, type WorkflowOutcome } from '../services/async-job-helper';
import { JobManager } from '../services/job-manager';
import { projectBindingService } from '../../music-engine/services/project-binding-service';

// ---------------------------------------------------------------------------
// generate_scene_midi_bulk
// ---------------------------------------------------------------------------

export const generate_scene_midi_bulk: ToolDefinition = {
  name: 'generate_scene_midi_bulk',
  deferLoading: true,
  cli: {
    command: 'generate scene-midi',
    examples: [
      'sas generate_scene_midi_bulk --prompt "moody indie rock"',
      'sas generate_scene_midi_bulk --scene-id <id> --only-empty',
    ],
  },
  description: `Generate MIDI for every (or every empty) track in a scene in one call. Sequenced — tracks are generated in order so each new track sees the prior context.

WHEN TO USE: User asks for a fresh pass on the whole scene ("regenerate everything", "give me a new arrangement"). Also useful right after compose_scene to populate empty tracks.
WHEN NOT TO USE: To target a specific track, use dsl_generate_midi. To create a scene from scratch with tracks + MIDI in one call, use compose_scene (it's a bigger orchestration).
INPUTS: sceneId="<id>" (optional, defaults to active scene); prompt="<style>" (optional, used for every track); onlyEmpty=true|false (default true — skip tracks that already have MIDI).
OUTPUTS: success → { changes: { sceneId, generated: [{trackId, success, ...}] } }. Partial successes are reported as success=true with per-track results.
PREREQUISITES: project_bound, scene_active, scene_exists.`,
  scope: 'scene',
  inputSchema: {
    type: 'object',
    properties: {
      sceneId: { type: 'string', description: 'Scene id (default: active)' },
      prompt: {
        type: 'string',
        description: 'Optional prompt applied to every track',
      },
      onlyEmpty: {
        type: 'boolean',
        description: 'Skip tracks that already have MIDI (default true)',
      },
      dependsOn: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional jobIds this bulk-generate depends on. The job queues until every dependency completes; on any failure the job cascade-fails.',
      },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'generate_scene_midi_bulk';

    // (1) Sync gates — fail fast.
    const sceneGate = await requireActiveSceneAsync(action);
    if (!sceneGate.ok) return sceneGate.errorResult;

    const sceneId =
      typeof params.sceneId === 'string' && params.sceneId.length > 0
        ? params.sceneId
        : sceneGate.sceneId;
    const prompt = typeof params.prompt === 'string' ? params.prompt : '';
    const onlyEmpty = params.onlyEmpty !== false; // default true

    // (2) Queue the async work. The child dsl_generate_midi calls are also
    // wrapped — we wait_for_job on each so the agent only sees ONE outer
    // jobId for the whole bulk operation.
    const project = projectBindingService.getCurrentProject();
    const depsRaw = params.dependsOn;
    const dependsOn = Array.isArray(depsRaw) && depsRaw.every((d) => typeof d === 'string')
      ? (depsRaw as string[])
      : undefined;

    return startAsyncJob(
      {
        toolName: action,
        metadata: { projectId: project?.id, sceneId, onlyEmpty },
        etaSeconds: { min: 10, max: 300 },
        blockingDownstream: ['play_scene'],
        resultLabel: 'bulk MIDI generation',
        dependsOn,
      },
      async (reportProgress): Promise<WorkflowOutcome<OperationResult>> => {
        reportProgress(5, 'Enumerating tracks…');
        let trackIds: string[] = [];
        try {
          const engine = await getSharedEngine();
          const info = await engine.getSceneInfo(sceneId);
          if (!info.ok || !info.data) {
            return { ok: false, error: `Failed to query scene tracks: ${info.error || 'Unknown engine error'}` };
          }
          trackIds = info.data.trackIds ?? [];
          if (onlyEmpty) {
            type WithMidi = {
              getTrackInfo?: (id: string) => Promise<{
                ok: boolean;
                data?: { midiClips?: ReadonlyArray<unknown> };
              }>;
            };
            const getInfo = (engine as unknown as WithMidi).getTrackInfo;
            if (typeof getInfo === 'function') {
              const filtered: string[] = [];
              for (const id of trackIds) {
                const ti = await getInfo.call(engine, id);
                const clips = ti.data?.midiClips ?? [];
                if (clips.length === 0) filtered.push(id);
              }
              trackIds = filtered;
            }
          }
        } catch (err) {
          return { ok: false, error: `Failed to enumerate tracks: ${err instanceof Error ? err.message : String(err)}` };
        }

        if (trackIds.length === 0) {
          return {
            ok: true,
            data: {
              success: true,
              action,
              message: onlyEmpty ? 'No empty tracks to generate' : 'Scene has no tracks',
              changes: { sceneId, generated: [] },
            },
          };
        }

        const registry = ToolRegistry.getInstance();
        const jobMgr = JobManager.getInstance();
        const generated: Array<{
          trackId: string;
          success: boolean;
          message?: string;
          error?: string;
        }> = [];

        // Sequenced — single-track tool dedupes calls within 5s, and
        // downstream tracks want to see each other in the generation
        // context. Running serially keeps the dependency graph consistent.
        // Since dsl_generate_midi is async-job-wrapped, we collect the
        // child jobId and block until it terminates before moving on.
        const totalSteps = trackIds.length;
        for (let i = 0; i < trackIds.length; i++) {
          const trackId = trackIds[i];
          reportProgress(
            Math.round(10 + ((i + 1) / totalSteps) * 80),
            `Generating MIDI for track ${i + 1}/${totalSteps}…`,
          );

          const subEnvelope = await registry.execute('dsl_generate_midi', { trackId, prompt });
          // Sync gate failures still come back with `success: false` and no
          // jobId — record those as-is.
          const subJobId =
            (subEnvelope.changes as Record<string, unknown> | undefined)?.jobId as
              | string
              | undefined;
          if (!subJobId) {
            generated.push({
              trackId,
              success: subEnvelope.success,
              message: subEnvelope.message,
              error: subEnvelope.error,
            });
            continue;
          }

          // Wait for the child job to terminate.
          try {
            const terminal = await jobMgr.waitForCompletion(subJobId, 300_000);
            generated.push({
              trackId,
              success: terminal.status === 'completed',
              message: terminal.error ? undefined : `Track ${trackId} generated`,
              error: terminal.status === 'completed' ? undefined : terminal.error,
            });
          } catch (err) {
            generated.push({
              trackId,
              success: false,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }

        const successCount = generated.filter((r) => r.success).length;
        return {
          ok: true,
          data: {
            success: true,
            action,
            message: `Generated MIDI for ${successCount}/${generated.length} track(s) in scene`,
            changes: { sceneId, generated },
          },
        };
      },
    );
  },
};

export const generationBulkTools: ToolDefinition[] = [generate_scene_midi_bulk];
