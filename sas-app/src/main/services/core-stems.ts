/**
 * J7 (S-871; Steve, D-684: port everything left to the core; D-499: "Signals & Sorcery must be able to operate 100% headless for 100% of functionality"): the stems
 * panel on a project of the engine core.
 *
 * The signal work is the same as on the legacy engine and never the engine's: a texture is the gateway's Lyria generation
 * (audio-texture-service.ts), a split is the bundled stem splitter (stem-split-service.ts). Only where the results go
 * differs:
 *   - a texture is saved where the legacy body saves it with no project bound (`<userData>/audio/raw_audio` and
 *     `processed_audio`, machine-level: no music-DB `projects` row is read, D-488, and the package is the core's), and
 *     enters the song when the panel (or the generate_texture skill) places it with `writeAudioClip` (routed: the core
 *     imports it into the package, the P3a path); the musical context is the document's;
 *   - a split reads the track's own audio from the package (the blob its first clip plays), runs the splitter into a
 *     temp folder, and places each stem as a new panel track through the routed host methods (createTrack,
 *     writeAudioClip: the core's import, the parent's cue points, the panel's `stem_type` / `stem_parent` records),
 *     muted at the panels' default fader, then mutes the source; the whole split is ONE undo step (one write context,
 *     the mix as intents in it); the temp folder is removed after the imports.
 * The agent twins: `audio_texture_generate`'s core body is core-texture-handlers.ts (the same generation); the
 * `audio-texture:generate` IPC forks here (coreGenerateTextureFiles); `sas_split_stems` is a machine tool (a file in,
 * stems in a temp folder, no project touched).
 */
import * as path from 'path';

import {
  PluginError,
  type PluginAudioTextureResult,
  type PluginCuePoints,
  type PluginStemSplitResult,
  type PluginStemTrackInfo,
  type PluginTrackHandle,
} from '../../shared/types/plugin-sdk.types';
import type { AudioTextureRequest, AudioTextureResult } from '../../shared/types/audio-texture.types';
import type { StemSplitResult } from './stem-split-service';
import { barsToSeconds } from '../../shared/utils/time-signature';
import { AiServiceError, panelErrorOf } from './ai-refusal';
import { activeCoreDocument } from './core-document-runtime';
import { coreMusicalContextFor } from './core-musical-context';
import { coreHostingKit as kit, type CoreHostingCall, type CoreHostingHandler } from './core-plugin-hosting';
import { submitCoreIntents } from './core-write-context';
import { sliderToDb } from '../../shared/utils/volume-conversion';

/** The signal work (tests replace it): the gateway's generation and the bundled splitter. */
export interface CoreStemsDeps {
  generate: (request: AudioTextureRequest, sceneId: string | undefined, targetBars: number | undefined) => Promise<AudioTextureResult>;
  split: (inputPath: string) => Promise<StemSplitResult>;
  cleanup: (tempDir: string) => Promise<void>;
}

const DEFAULT_DEPS: CoreStemsDeps = {
  generate: async (request, sceneId, targetBars) => {
    const { generateAndSaveAudioTexture } = await import('./audio-texture-service');
    // projectPath null: the machine-level folder (never the package, never a `projects` row); the document's project
    // id only names the files
    return generateAndSaveAudioTexture(request, null, activeCoreDocument()?.doc.project.id, sceneId, targetBars);
  },
  split: async (inputPath) => {
    const { splitStems } = await import('./stem-split-service');
    return splitStems(inputPath);
  },
  cleanup: async (tempDir) => {
    const { cleanupStemTempDir } = await import('./stem-split-service');
    await cleanupStemTempDir(tempDir);
  },
};
let deps: CoreStemsDeps = DEFAULT_DEPS;

/** Test seam (null restores the production parts). */
export function _setCoreStemsDepsForTests(next: Partial<CoreStemsDeps> | null): void {
  deps = next ? { ...DEFAULT_DEPS, ...next } : DEFAULT_DEPS;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The `audio-texture:generate` IPC (and the tool's job) on a core project: the same generation and save as the legacy
 * handler with no project bound (the machine-level folders), the document's project id naming the files.
 */
export async function coreGenerateTextureFiles(request: AudioTextureRequest, sceneId: string | undefined, targetBars?: number): Promise<AudioTextureResult> {
  return deps.generate(request, sceneId, targetBars);
}

// ---------------------------------------------------------------------------------------------------------------
// generateAudioTexture (the host method)
// ---------------------------------------------------------------------------------------------------------------

/** The legacy generateAudioTexture (plugin-host-mixins/samples.ts) with the document's musical context. */
const generateAudioTexture: CoreHostingHandler = async (call, [raw]): Promise<PluginAudioTextureResult> => {
  if (!isRecord(raw) || typeof raw.prompt !== 'string' || raw.prompt.trim().length === 0) {
    throw new PluginError('VALIDATION_ERROR', 'generateAudioTexture: request.prompt must be a non-empty string', { reason: 'BAD_REQUEST' });
  }
  const ctx = coreMusicalContextFor(call.activeSceneId);
  if (!ctx) throw new PluginError('NO_PROJECT', 'The project document is not loaded yet.', { reason: 'NOT_LOADED' });
  const bpm = typeof raw.bpm === 'number' && raw.bpm > 0 ? raw.bpm : ctx.bpm;
  const targetBars = typeof raw.barCount === 'number' && raw.barCount >= 1 ? Math.min(256, Math.round(raw.barCount)) : ctx.bars;
  const isSong = raw.generation === 'song';
  try {
    const { computeLyriaChunkBars } = await import('./audio-texture-service');
    const { formatLyriaChordSymbol } = await import('../../shared/audio/lyria-chord-timeline');
    // Lyria 3 clips cap at ~30 s and splice chunks; Lyria 4 songs support up to 256 bars natively.
    const barCount = isSong ? targetBars : computeLyriaChunkBars(targetBars, bpm, ctx.timeSignature).chunkBars;
    const rawChordTimeline = Array.isArray(raw.chordTimeline) ? raw.chordTimeline : undefined;
    const chordTimeline = isSong
      ? (rawChordTimeline ?? (ctx.chordProgression ?? []).map((c) => ({
          symbol: formatLyriaChordSymbol(c.symbol),
          start_qn: c.startQn,
          end_qn: c.endQn,
        })).filter((c) => c.symbol && c.end_qn > c.start_qn))
      : undefined;
    const request: AudioTextureRequest = {
      bpm,
      key: `${ctx.key} ${ctx.mode}`,
      chords: [], // Lyria's language filter rejects raw structured chord notation in clip mode
      description: raw.prompt,
      bar_count: barCount,
      time_sig: ctx.timeSignature,
      ...(typeof raw.negativePrompt === 'string' && raw.negativePrompt.trim() ? { negative_prompt: raw.negativePrompt.trim() } : {}),
      ...(isSong
        ? {
            generation: 'song' as const,
            instrumental: raw.instrumental !== false,
            ...(chordTimeline && chordTimeline.length > 0 ? { chord_timeline: chordTimeline } : {}),
            ...(Array.isArray(raw.sections) && raw.sections.length > 0 ? { sections: raw.sections } : {}),
          }
        : {}),
    };
    const result = await deps.generate(request, call.activeSceneId ?? undefined, targetBars);
    if (result.refused) throw panelErrorOf(new AiServiceError(result.refused, result.error ?? 'Audio generation was refused'), 'Audio generation failed');
    if (!result.success) throw new PluginError('ENGINE_ERROR', `Audio generation failed: ${result.error ?? 'Unknown error'}`);
    const filePath = result.processedFilePath ?? result.rawFilePath ?? '';
    const durationSeconds =
      typeof raw.durationSeconds === 'number'
        ? raw.durationSeconds
        : result.durationSeconds ?? barsToSeconds(targetBars, bpm, ctx.timeSignature);
    const rawFilePath = result.rawFilePath ?? null;
    console.log(`[CoreStems:${call.pluginId}] generateAudioTexture → ${filePath} (${isSong ? 'Lyria 4 song' : `${targetBars} bars @ ${bpm}`}; machine-level, placed by writeAudioClip)`);
    return {
      filePath,
      durationSeconds,
      cuePoints: result.processedFilePath && result.cuePoints ? result.cuePoints : null,
      rawFilePath,
      rawCuePoints: rawFilePath && result.rawCuePoints ? result.rawCuePoints : null,
      inputStartSample: result.inputStartSample ?? null,
      generation: result.generation ?? (isSong ? 'song' : 'clip'),
      model: result.model ?? null,
      songPlan: result.songPlan ?? null,
      promptUsed: result.promptUsed ?? null,
      audioUsageInfo: result.audio_usage_info
        ? {
            dailyUsed: result.audio_usage_info.daily_used,
            dailyLimit: result.audio_usage_info.daily_limit,
            dailyRemaining: result.audio_usage_info.daily_remaining,
            monthlyUsed: result.audio_usage_info.monthly_used,
            monthlyLimit: result.audio_usage_info.monthly_limit,
            monthlyRemaining: result.audio_usage_info.monthly_remaining,
            dailySongsUsed: result.audio_usage_info.daily_songs_used ?? null,
            dailySongLimit: result.audio_usage_info.daily_song_limit ?? null,
          }
        : null,
    };
  } catch (err: unknown) {
    if (err instanceof PluginError) throw err;
    throw new PluginError('ENGINE_ERROR', `Failed to generate audio texture: ${errText(err)}`);
  }
};

// ---------------------------------------------------------------------------------------------------------------
// splitStems (the host method)
// ---------------------------------------------------------------------------------------------------------------

type Handler = (c: CoreHostingCall, a: readonly unknown[]) => Promise<unknown>;

async function hostHandler(name: string): Promise<Handler> {
  const { CORE_HOST_HANDLERS } = await import('./core-host-methods');
  const h = CORE_HOST_HANDLERS[name];
  if (!h) throw new PluginError('NOT_IMPLEMENTED', `splitStems: the core ${name} is missing`);
  return h;
}

/** The track's own audio in the package (the blob its first clip plays), or null. */
async function trackAudioFile(trackId: string): Promise<string | null> {
  const doc = activeCoreDocument()?.doc;
  const { findCoreTrack } = await import('./core-document');
  const place = doc ? findCoreTrack(doc.project, trackId) : null;
  const clip = place?.track.audioClips[0];
  if (!clip) return null;
  const { corePackageBlobPath } = await import('./core-audio-clip-edit');
  return corePackageBlobPath(clip.source);
}

/** The fader / mute / solo of a track as one batch in the current write (only what differs from the document). */
async function mixIntents(trackId: string, want: { muted?: boolean; soloed?: boolean; levelDb?: number }): Promise<void> {
  const { findCoreTrack } = await import('./core-document');
  const now = findCoreTrack(kit.docOrThrow().project, trackId)?.track;
  if (!now) throw new Error(`track ${trackId} is not in the document`);
  const intents: Array<{ command: string; params: Record<string, unknown> }> = [
    ...(want.muted !== undefined && now.muted !== want.muted ? [{ command: 'mix.setMute', params: { strip: trackId, muted: want.muted } }] : []),
    ...(want.soloed !== undefined && now.soloed !== want.soloed ? [{ command: 'mix.setSolo', params: { strip: trackId, soloed: want.soloed } }] : []),
    ...(want.levelDb !== undefined && Math.abs(now.levelDb - want.levelDb) > 1e-6 ? [{ command: 'mix.setLevel', params: { strip: trackId, levelDb: want.levelDb } }] : []),
  ];
  if (intents.length === 0) return;
  const r = await submitCoreIntents(intents);
  if (!r.ok) {
    if (kit.maybeApplied(r)) await kit.resyncStore();
    throw kit.coreFailure('the mix could not be set', r);
  }
  if (!r.data.caughtUp) await kit.resyncStore();
}

/**
 * The legacy splitStems on a core project: the panel's own track split by the bundled splitter, each stem a new muted
 * panel track (its audio the core's import), the parent's cue points inherited, the source muted; ONE undo step.
 */
const splitStems: CoreHostingHandler = async (call, args): Promise<PluginStemSplitResult> => {
  const [trackId] = args;
  const { track } = kit.ownedTrack(call, trackId);
  if (!call.activeSceneId) throw new PluginError('NO_ACTIVE_SCENE', 'No active scene selected.', { pluginId: call.pluginId, method: 'splitStems' });
  await call.assertSceneMeter?.(call.activeSceneId);
  const source = await trackAudioFile(track.id);
  const fs = await import('fs');
  if (!source || !fs.existsSync(source)) throw new PluginError('ENGINE_ERROR', 'Track has no audio file to split. Generate audio first.');
  console.log(`[CoreStems:${call.pluginId}] splitStems: track=${track.id}, audio=${source}`);
  const result = await deps.split(source);
  if (!result.success || result.stems.length === 0) {
    // #579: a known requirement (DISK_SPACE) keeps its stable code in details
    throw new PluginError('ENGINE_ERROR', `Stem splitting failed: ${result.error ?? 'No stems produced'}`, result.errorCode ? { reason: result.errorCode } : undefined);
  }
  const tempDir = path.dirname(result.stems[0]!.filePath);
  try {
    const [createTrack, writeAudioClip, getCuePoints, setCuePoints, setSceneData] = await Promise.all(
      ['createTrack', 'writeAudioClip', 'getCuePoints', 'setCuePoints', 'setSceneData'].map(hostHandler)
    );
    return await kit.hostingWrite(call, 'splitStems', args, async (): Promise<PluginStemSplitResult> => {
      const sceneId = call.activeSceneId!;
      let parentCues: PluginCuePoints | null = null;
      try {
        parentCues = (await getCuePoints!(call, [track.id])) as PluginCuePoints | null;
      } catch (err: unknown) {
        console.warn(`[CoreStems:${call.pluginId}] splitStems: the parent's cue points could not be read: ${errText(err)}`);
      }
      const parentName = track.name || 'audio';
      const stems: PluginStemTrackInfo[] = [];
      for (const stem of result.stems) {
        try {
          const handle = (await createTrack!(call, [{ name: `${parentName} (${stem.stemType})` }])) as PluginTrackHandle;
          await writeAudioClip!(call, [handle.id, stem.filePath]);
          // Muted, unsoloed, at the panels' default fader (legacy); in the split's own write (its undo step), not
          // through the registry's mute / volume tools, which would each be a step of their own
          await mixIntents(handle.id, { muted: true, levelDb: sliderToDb(0.75) });
          if (parentCues) {
            try {
              await setCuePoints!(call, [handle.id, parentCues]);
            } catch (err: unknown) {
              console.warn(`[CoreStems:${call.pluginId}] splitStems: setCuePoints on the stem failed: ${errText(err)}`);
            }
          }
          await setSceneData!(call, [sceneId, `track:${handle.dbId}:stem_type`, stem.stemType]);
          await setSceneData!(call, [sceneId, `track:${handle.dbId}:stem_parent`, track.id]);
          stems.push({ stemType: stem.stemType, track: handle });
        } catch (err: unknown) {
          // Legacy: one stem failing does not fail the others.
          console.error(`[CoreStems:${call.pluginId}] the ${stem.stemType} stem track could not be made: ${errText(err)}`);
        }
      }
      try {
        await mixIntents(track.id, { muted: true, soloed: false });
      } catch (err: unknown) {
        console.warn(`[CoreStems:${call.pluginId}] the source track could not be muted: ${errText(err)}`);
      }
      console.log(`[CoreStems:${call.pluginId}] splitStems: ${stems.length} stem tracks (one undo step)`);
      return { stems };
    });
  } finally {
    // The core imported every stem into the package (or the split failed): the temp folder goes either way.
    await deps.cleanup(tempDir).catch((err: unknown) => console.warn(`[CoreStems] the stem temp folder could not be removed: ${errText(err)}`));
  }
};

/** Spread into CORE_HOST_HANDLERS. */
export const CORE_STEMS_HOST_HANDLERS: Readonly<Record<string, CoreHostingHandler>> = {
  generateAudioTexture,
  splitStems,
};
