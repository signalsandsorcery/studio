/**
 * Sample-track add service — single chokepoint for "put this library
 * sample into the active scene as a track".
 *
 * Why this exists: scenes can be 2, 4, 8, or 16 bars (Migration 061).
 * The shipped sample library is authored at 4 bars per loop. The deck
 * loops a legacy-engine clip across the scene's full bar length, but the
 * clip itself plays for exactly its file duration — there is no
 * clip-level loop wrap. So a 4-bar source dropped into an 8-bar scene
 * gives 4 bars of audio + 4 bars of silence per cycle, and into a 2-bar
 * scene gives the wrong musical chunk every cycle.
 *
 * `fitSampleToBars` already chops / loop-stitches a sample to a target
 * (bars, bpm) with deterministic-filename caching. This service composes
 * it with `library.createSampleTrack` so every "sample → scene track"
 * call site gets bar-correct audio without each one re-deriving the
 * scene's bars and tempo.
 */
import type { DbSample, DbSampleTrack } from '../../shared/types/sample-library.types';
import { ALLOWED_SCENE_BARS, type AllowedSceneBars } from '../../music-engine/services/transition-bars';

import type { FitToBarsResult } from './sample-bars-fit-service';

/**
 * Diagnostic — which path the helper took. Mirrors `FitToBarsResult.operation`
 * plus a `'no-bpm'` value for samples that lack tempo metadata (we add as-is
 * rather than refuse, matching the prior tool behavior).
 */
export type AddSampleTrackOperation =
  | NonNullable<FitToBarsResult['operation']>
  | 'no-bpm'
  | 'engine-bpm-unavailable';

export interface AddSampleTrackResult {
  track: DbSampleTrack;
  /**
   * The sample row actually attached to the track. May be the input
   * sample (passthrough) or a newly-created fit row produced by
   * `fitSampleToBars`. Callers loading the clip into the engine should
   * use `attachedSample.filePath`, not the original sample's path.
   */
  attachedSample: DbSample;
  operation: AddSampleTrackOperation;
}

export interface AddSampleTrackArgs {
  projectId: string;
  sceneId: string;        // DB UUID of loop_sections row
  sampleId: string;
  displayName?: string;
  color?: string;
}

/**
 * Add a library sample to a scene as a sample track, fitting it to the
 * scene's `(bars, bpm)` first when needed.
 *
 * Lookup order for tempo:
 *   1. Live engine BPM (`transportGetBPM`).
 *   2. Sample's own BPM (passthrough fallback when engine is unavailable).
 *
 * If neither produces a workable tempo, the sample is added unfitted
 * with `operation: 'no-bpm'` / `'engine-bpm-unavailable'`. We never
 * reject the add — UI/tool callers depend on best-effort behavior.
 */
export async function addSampleTrackWithAutoFit(
  args: AddSampleTrackArgs
): Promise<AddSampleTrackResult> {
  const { getSampleLibraryService } = await import('./sample-library-service');
  const library = getSampleLibraryService();

  const original = library.getSampleById(args.sampleId);
  if (!original) {
    throw new Error(`Sample not found: ${args.sampleId}`);
  }

  const sceneBars = await resolveSceneBars(args.sceneId);
  const targetBpm = await resolveTargetBpm(original.bpm);

  let attachedSample: DbSample = original;
  let operation: AddSampleTrackOperation;

  if (original.bpm == null) {
    console.warn(
      `[SampleTrackAdd] Sample ${original.id} (${original.filename}) has no BPM — adding unfitted`
    );
    operation = 'no-bpm';
  } else if (targetBpm == null) {
    console.warn(
      `[SampleTrackAdd] Engine BPM unavailable — adding sample ${original.id} unfitted`
    );
    operation = 'engine-bpm-unavailable';
  } else if (sceneBars == null) {
    console.warn(
      `[SampleTrackAdd] Scene ${args.sceneId} has unknown bar length — adding sample ${original.id} unfitted`
    );
    operation = 'passthrough';
  } else if (
    original.bpm === targetBpm &&
    original.durationBars === sceneBars
  ) {
    operation = 'passthrough';
  } else {
    const { fitSampleToBars } = await import('./sample-bars-fit-service');
    const fit = await fitSampleToBars(original, targetBpm, sceneBars);
    if (!fit.success || !fit.sample) {
      // Fit failed — fall back to attaching the original. The caller can
      // still play the track; the user may notice a length mismatch but
      // we don't want to block the add.
      console.warn(
        `[SampleTrackAdd] fitSampleToBars failed for ${original.id}: ${fit.error ?? 'unknown'} — attaching unfitted`
      );
      operation = 'passthrough';
    } else {
      attachedSample = fit.sample;
      operation = fit.operation ?? 'passthrough';
    }
  }

  const track = library.createSampleTrack({
    projectId: args.projectId,
    sceneId: args.sceneId,
    sampleId: attachedSample.id,
    displayName: args.displayName ?? deriveDisplayName(original.filename),
    color: args.color,
  });

  return { track, attachedSample, operation };
}

async function resolveSceneBars(dbSceneId: string): Promise<AllowedSceneBars | null> {
  try {
    const { getSceneBars } = await import('./scene-service');
    const result = getSceneBars(dbSceneId);
    if (!result.success || result.bars === undefined) return null;
    if (!ALLOWED_SCENE_BARS.includes(result.bars as AllowedSceneBars)) return null;
    return result.bars as AllowedSceneBars;
  } catch (err) {
    console.warn(`[SampleTrackAdd] Failed to read scene bars for ${dbSceneId}:`, err);
    return null;
  }
}

async function resolveTargetBpm(sampleBpm: number | null | undefined): Promise<number | null> {
  try {
    const { getSharedEngine } = await import('../../audio-engine/engine-client');
    const engine = await getSharedEngine();
    const bpmResult = await engine.transportGetBPM();
    if (bpmResult.ok && typeof bpmResult.data === 'number' && bpmResult.data > 0) {
      return bpmResult.data;
    }
  } catch (err) {
    console.warn('[SampleTrackAdd] Failed to read engine BPM:', err);
  }
  // Engine unreachable — fall back to the sample's own BPM so a fit can
  // still produce a passthrough (i.e. attach the original) without error.
  return sampleBpm != null && sampleBpm > 0 ? sampleBpm : null;
}

function deriveDisplayName(filename: string): string {
  return filename.replace(/\.[^/.]+$/, '');
}
