/**
 * J7 (S-871, D-499 headless parity): `audio_texture_generate` on a project of the engine core, with the legacy reply
 * (tools/audio-texture-tools.ts): an async job that asks the gateway's Lyria for a texture and saves it.
 *
 * What differs from the legacy body: the musical context (tempo, key, the scene's bars and meter) is the DOCUMENT's
 * (core-musical-context.ts), never the music DB or the legacy engine, and the files are saved where the legacy body saves
 * them with no project bound, the machine-level `<userData>/audio/raw_audio` and `processed_audio` (core-stems.ts
 * `coreGenerateTextureFiles`): the package is the core's. The texture enters the song through the P3a import
 * (`import_samples`, then `add_sample_track`), which the completion's next steps name.
 */
import type { OperationResult } from '../../../shared/types/tool-registry.types';
import type { AudioTextureRequest } from '../../../shared/types/audio-texture.types';
import { makeDomainEvent } from '../../../shared/types/domain-events';
import { startAsyncJob, type WorkflowOutcome } from '../../services/async-job-helper';
import { mkRemediation } from '../../services/next-steps-engine';
import { coreMusicalContextFor } from '../../services/core-musical-context';
import { coreGenerateTextureFiles } from '../../services/core-stems';
import { coreDocOr } from './core-panel-route';

type Handler = (params: Record<string, unknown>) => Promise<OperationResult>;

function isAuthError(message: string): boolean {
  return /log in|authentication|auth token|401|unauthorized/i.test(message);
}

const audioTextureGenerate: Handler = async (params) => {
  const action = 'audio_texture_generate';
  const d = coreDocOr(action);
  if (!d.ok) return d.fail;
  const description = typeof params.description === 'string' ? params.description.trim() : '';
  if (!description) {
    return {
      success: false,
      action,
      message: 'description is required',
      error: 'validation_failed',
      remediation: mkRemediation('validation_failed', {
        reason: 'audio_texture_generate needs a non-empty description of the sound.',
        fix: 'Pass description="<what the texture should sound like>".',
        cli: 'sas run audio_texture_generate -p description="warm vinyl crackle pad"',
        mcp: { tool: 'audio_texture_generate', args: { description: '<sound>' } },
      }),
    };
  }
  const sceneId = typeof params.sceneId === 'string' && params.sceneId.trim() ? params.sceneId.trim() : undefined;
  // The scene named, else loop-a's (coreMusicalContextFor's rule); none: the project's tempo and the legacy defaults.
  const ctx = coreMusicalContextFor(sceneId);
  const scene = sceneId ?? d.doc.session.decks['loop-a']?.activeSceneId ?? undefined;
  const bpm = typeof params.bpm === 'number' && Number.isFinite(params.bpm) && params.bpm > 0 ? params.bpm : ctx?.bpm ?? d.doc.project.tempo ?? 120;
  const key = typeof params.key === 'string' && params.key.trim() ? params.key.trim() : ctx?.key ? `${ctx.key} ${ctx.mode || 'major'}` : 'C major';
  const barCount = typeof params.bar_count === 'number' && Number.isFinite(params.bar_count) && params.bar_count > 0 ? Math.floor(params.bar_count) : ctx?.bars && ctx.bars > 0 ? ctx.bars : 4;
  const timeSig = ctx?.timeSignature ?? '4/4';
  const chords = Array.isArray(params.chords) ? (params.chords as unknown[]).filter((c): c is string => typeof c === 'string') : [];
  const request: AudioTextureRequest = {
    bpm,
    key,
    chords,
    description,
    bar_count: barCount,
    time_sig: timeSig,
    ...(typeof params.negative_prompt === 'string' && params.negative_prompt.trim() ? { negative_prompt: params.negative_prompt.trim() } : {}),
  };
  return startAsyncJob(
    {
      toolName: action,
      metadata: { projectId: d.doc.project.id, ...(scene ? { sceneId: scene } : {}), bpm, key },
      etaSeconds: { min: 15, max: 90 },
      blockingDownstream: [],
      resultLabel: 'Lyria audio texture',
      postCompletionNextSteps: (facts) => {
        const file = String(facts.processedFilePath ?? facts.rawFilePath ?? '<path>');
        return [
          {
            description: 'Bring the texture into the project (then add_sample_track with the sampleId it answers)',
            cli: `sas run import_samples -p paths=${file}`,
            mcp: { tool: 'import_samples', args: { paths: [file] } },
            priority: 'primary',
          },
          { description: 'See the sample tracks already in the scene', cli: 'sas run sample_track_list', mcp: { tool: 'sample_track_list', args: {} }, priority: 'secondary' },
        ];
      },
    },
    async (reportProgress): Promise<WorkflowOutcome<Record<string, unknown>>> => {
      reportProgress(5, 'Requesting Lyria generation…');
      const result = await coreGenerateTextureFiles(request, scene);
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
        const { DomainEventBus } = await import('../../services/domain-event-bus');
        DomainEventBus.getInstance().emitAll([
          makeDomainEvent('audio-texture:generated', {
            ...(scene ? { sceneId: scene } : {}),
            ...(result.rawFilePath ? { rawFilePath: result.rawFilePath } : {}),
            ...(result.processedFilePath ? { processedFilePath: result.processedFilePath } : {}),
          }),
        ]);
      } catch {
        // best effort, as the legacy body
      }
      return {
        ok: true,
        data: {
          rawFilePath: result.rawFilePath,
          processedFilePath: result.processedFilePath ?? null,
          fileName: result.fileName ?? null,
          bpm,
          key,
          barCount,
          usage: result.audio_usage_info ?? null,
          ...(result.error ? { warning: result.error } : {}),
        },
      };
    }
  );
};

/** Spread into CORE_TOOL_HANDLERS. */
export const CORE_TEXTURE_TOOL_HANDLERS: Readonly<Record<string, Handler>> = {
  audio_texture_generate: audioTextureGenerate,
};
