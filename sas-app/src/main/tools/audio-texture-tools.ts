/**
 * Audio-texture tools (Phase 5) — agent twin of the `audio-texture:generate`
 * IPC handler (src/main/ipc-handlers/audio-texture.ts) and the PluginHost
 * `generateAudioTexture` method: Lyria cloud generation via sas-gateway,
 * saved into the project's raw_audio/ + processed_audio/ (downbeat-detected,
 * bar-trimmed) through `generateAndSaveAudioTexture()`.
 *
 * Cloud generation takes tens of seconds, so the tool follows the async-job
 * contract (render_ensure / ableton_export_* precedent): the call returns a
 * jobId immediately; the result and the `audio-texture:generated` domain
 * event arrive at job completion.
 *
 * Musical-context defaulting mirrors the host mixin (plugin-host-mixins/
 * samples.ts `generateAudioTexture`), so the agent never has to restate
 * what the scene already knows:
 *   - bpm       ← engine transport BPM (fallback 120)
 *   - key       ← scene chord-progression key ("F minor"), fallback "C major"
 *   - bar_count ← scene length_bars, fallback 4
 *   - chords    ← [] unless explicitly passed — the production panel path
 *     deliberately omits chords because Lyria's language filter rejects
 *     structured chord notation; defaulting them from the DB would regress
 *     agent generations relative to the UI.
 *
 * No consent gate: music-domain output inside the project folder, and the
 * gateway is auth-gated per-account (401 → "please log in" envelope).
 */

import type {
  OperationResult,
  ToolDefinition,
} from '../../shared/types/tool-registry.types';
import { makeDomainEvent } from '../../shared/types/domain-events';
import { projectBindingService } from '../../music-engine/services/project-binding-service';
import { startAsyncJob, type WorkflowOutcome } from '../services/async-job-helper';
import { mkRemediation } from '../services/next-steps-engine';
import { requireProjectAsync } from './lib/prerequisites';

/** True when the gateway failure smells like a login/auth problem. */
function isAuthError(message: string): boolean {
  return /log in|authentication|auth token|401|unauthorized/i.test(message);
}

export const audio_texture_generate: ToolDefinition = {
  name: 'audio_texture_generate',
  scope: 'scene',
  deferLoading: true,
  // Async job — the event is emitted onto the bus at completion (the registry
  // exempts the immediate { jobId } envelope from the event-contract check).
  emits: ['audio-texture:generated'],
  cli: {
    command: 'texture generate',
    examples: [
      'sas run audio_texture_generate -p description="warm vinyl crackle pad"',
      'sas run audio_texture_generate -p description="airy choir swell" -p bar_count=8',
    ],
  },
  description: `Generate an audio texture with Lyria (cloud AI audio) and save it as two WAV files: the raw take in raw_audio/ and the downbeat-detected, bar-trimmed take in processed_audio/. On a Tracktion (legacy) project the files go into the project folder. On a project made with the new engine they go into the app's machine-level audio folder and are NOT part of the song yet: bring one in with import_samples, then add_sample_track (the completion's next steps name the file). BPM, key, and length default from the ACTIVE scene's musical context — only describe the SOUND you want.

ASYNC: returns a jobId immediately (cloud generation + trim typically 15-90s). Poll get_job_status or block on wait_for_job.
WHEN TO USE: "make me a vinyl-crackle texture", "generate an airy pad bed", "I need a riser sound" — free-form audio material that samples/synths don't cover.
WHEN NOT TO USE: For MIDI parts use dsl_generate_midi / compose tools; for existing library sounds use search_samples. Requires the user to be logged in (gateway is auth-gated).
INPUTS: description (required — the sound, e.g. "dusty tape hiss with soft piano ghosts"). bar_count (optional — defaults to the scene's bar length). negative_prompt (optional — what to avoid). bpm / key (optional — default from the active scene; key like "F minor"). chords (optional string array — omitted by default; Lyria's language filter rejects structured chord notation). sceneId (optional — defaults to the active scene; used for musical context + file naming).
OUTPUTS: immediate → { changes: { jobId, status } }; completion (via wait_for_job) → { changes: { rawFilePath, processedFilePath, fileName, bpm, key, barCount, usage } }, emitting audio-texture:generated. A processing (trim) failure still saves the raw file and reports a warning.
NEXT: add the processed file to the scene with add_sample_track, or list existing sample tracks with sample_track_list.`,
  inputSchema: {
    type: 'object',
    properties: {
      description: {
        type: 'string',
        description: 'What the texture should sound like (free text).',
      },
      bar_count: {
        type: 'number',
        description: "Length in bars. Optional — defaults to the active scene's bar length.",
      },
      negative_prompt: {
        type: 'string',
        description: 'What the generation should avoid. Optional.',
      },
      bpm: {
        type: 'number',
        description: 'Tempo hint. Optional — defaults from the engine transport / scene.',
      },
      key: {
        type: 'string',
        description: 'Key hint like "F minor". Optional — defaults from the active scene.',
      },
      chords: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Chord hints. Optional and omitted by default (the gateway rejects structured chord notation).',
      },
      sceneId: {
        type: 'string',
        description: 'Scene for musical context + file naming. Optional — defaults to the active scene.',
      },
    },
    required: ['description'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'audio_texture_generate';
    const projectCheck = await requireProjectAsync(action);
    if (!projectCheck.ok) return projectCheck.errorResult;
    const projectId = projectCheck.project.id;

    const description = typeof params.description === 'string' ? params.description.trim() : '';
    if (!description) {
      const remediation = mkRemediation('validation_failed', {
        reason: 'audio_texture_generate needs a non-empty description of the sound.',
        fix: 'Pass description="<what the texture should sound like>".',
        cli: 'sas run audio_texture_generate -p description="warm vinyl crackle pad"',
        mcp: { tool: 'audio_texture_generate', args: { description: '<sound>' } },
      });
      return {
        success: false,
        action,
        message: 'description is required',
        error: 'validation_failed',
        remediation,
      };
    }

    // Scene for musical context + filename slug: explicit param wins (the
    // chat surface auto-binds it to the active scene), else the bound
    // project's active scene, else unscoped ("global" slug — same as the IPC
    // handler when the renderer omits sceneId).
    const sceneId =
      typeof params.sceneId === 'string' && params.sceneId.trim()
        ? params.sceneId.trim()
        : projectCheck.project.activeSceneId ?? undefined;

    // ── Musical-context defaulting (host-mixin parity) ──────────────────
    let bpm =
      typeof params.bpm === 'number' && Number.isFinite(params.bpm) && params.bpm > 0
        ? params.bpm
        : undefined;
    if (bpm === undefined) {
      try {
        const { getSharedEngine } = await import('../../audio-engine/engine-client');
        const engine = await getSharedEngine();
        const bpmResult = await engine.transportGetBPM();
        bpm = bpmResult.ok && typeof bpmResult.data === 'number' ? bpmResult.data : 120;
      } catch {
        bpm = 120; // Engine outage must not block a cloud generation.
      }
    }

    let key = typeof params.key === 'string' && params.key.trim() ? params.key.trim() : undefined;
    let barCount =
      typeof params.bar_count === 'number' && Number.isFinite(params.bar_count) && params.bar_count > 0
        ? Math.floor(params.bar_count)
        : undefined;

    // The Lyria request's time_sig comes from the SCENE's stored meter
    // (Migration 078) — the host-mixin twin (samples.ts generateAudioTexture)
    // already sends context.timeSignature; this tool used to hardcode '4/4'.
    const timeSig = '4/4';

    // The scene's key, length and time signature came from the retired music DB (D-672): its read threw, so they fall
    // to the defaults.
    key = key ?? 'C major';
    barCount = barCount ?? 4;

    const chords = Array.isArray(params.chords)
      ? (params.chords as unknown[]).filter((c): c is string => typeof c === 'string')
      : [];

    const request = {
      bpm,
      key,
      chords,
      description,
      bar_count: barCount,
      time_sig: timeSig,
      ...(typeof params.negative_prompt === 'string' && params.negative_prompt.trim()
        ? { negative_prompt: params.negative_prompt.trim() }
        : {}),
    };

    const resolvedBpm = bpm;
    const resolvedKey = key;
    const resolvedBars = barCount;

    return startAsyncJob(
      {
        toolName: 'audio_texture_generate',
        metadata: { projectId, ...(sceneId ? { sceneId } : {}), bpm: resolvedBpm, key: resolvedKey },
        etaSeconds: { min: 15, max: 90 },
        blockingDownstream: [],
        resultLabel: 'Lyria audio texture',
        postCompletionNextSteps: (facts) => [
          {
            description: 'Add the processed texture to the scene as a sample track',
            cli: `sas run add_sample_track -p filePath=${String(facts.processedFilePath ?? facts.rawFilePath ?? '<path>')}`,
            mcp: {
              tool: 'add_sample_track',
              args: { filePath: facts.processedFilePath ?? facts.rawFilePath ?? '<path>' },
            },
            priority: 'primary',
          },
          {
            description: 'See the sample tracks already in the scene',
            cli: 'sas run sample_track_list',
            mcp: { tool: 'sample_track_list', args: {} },
            priority: 'secondary',
          },
        ],
      },
      async (reportProgress): Promise<WorkflowOutcome<Record<string, unknown>>> => {
        reportProgress(5, 'Requesting Lyria generation…');
        const { generateAndSaveAudioTexture } = await import('../services/audio-texture-service');

        const currentProject = projectBindingService.getCurrentProject();
        const projectPath = currentProject?.projectPath || null;

        const result = await generateAndSaveAudioTexture(request, projectPath, projectId, sceneId);
        if (!result.success) {
          const errMsg = result.error ?? 'Audio texture generation failed';
          if (isAuthError(errMsg)) {
            return {
              ok: false,
              error: errMsg,
              remediation: mkRemediation('unknown', {
                reason: `The Lyria gateway rejected the request: ${errMsg}`,
                fix: 'Ask the user to log in (Settings → Account) and retry. Generation is account-gated.',
              }),
            };
          }
          return { ok: false, error: errMsg };
        }

        reportProgress(90, 'Texture saved');
        try {
          const { DomainEventBus } = await import('../services/domain-event-bus');
          DomainEventBus.getInstance().emitAll([
            makeDomainEvent('audio-texture:generated', {
              ...(sceneId ? { sceneId } : {}),
              ...(result.rawFilePath ? { rawFilePath: result.rawFilePath } : {}),
              ...(result.processedFilePath ? { processedFilePath: result.processedFilePath } : {}),
            }),
          ]);
        } catch {
          // Event relay is best-effort; the job result still carries the paths.
        }

        return {
          ok: true,
          data: {
            rawFilePath: result.rawFilePath,
            processedFilePath: result.processedFilePath ?? null,
            fileName: result.fileName ?? null,
            bpm: resolvedBpm,
            key: resolvedKey,
            barCount: resolvedBars,
            usage: result.audio_usage_info ?? null,
            // success + error string = raw saved but trim/processing failed.
            ...(result.error ? { warning: result.error } : {}),
          },
        };
      },
    );
  },
};

export const audioTextureTools: ToolDefinition[] = [audio_texture_generate];
