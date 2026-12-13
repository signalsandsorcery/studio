/**
 * Create a sample (loop) track in an EXPLICIT scene — DB row + engine track +
 * audio clip + default volume + id mapping.
 *
 * Extracted from the PluginHost `createSampleTrack` mixin (plugin-host-mixins/
 * samples.ts) so BOTH the host (loops panel "add loop") and the Transition
 * Designer agent tools place loops through ONE implementation — same pattern
 * as `track-sound-read.ts`. The extraction takes the scene id as a parameter
 * (the mixin passes its active scene; the transition tools pass the transition
 * scene) and deliberately EXCLUDES plugin-ownership registration — that is
 * host bookkeeping the mixin layers on top.
 */

import { sliderToDb } from '../../shared/utils/volume-conversion';
import { PluginError } from '../../shared/types/plugin-sdk.types';

export interface CreateSampleTrackInSceneOptions {
  projectId: string;
  /** Destination scene DB UUID (the engine resolves/creates its FolderTrack by this name). */
  sceneId: string;
  sampleId: string;
  /** Track display name; defaults to the sample's filename. */
  name?: string;
  /**
   * Clip start within the scene, in seconds (default 0 — loops fill from the
   * top). One-shot placement (risers ending AT the drop) passes the computed
   * offset instead.
   */
  clipPositionSeconds?: number;
  /**
   * Fit the sample to the destination scene's `(bars, bpm)` before attaching
   * it (chop / loop-stitch via `addSampleTrackWithAutoFit`). OPT-IN, and
   * deliberately so — the three callers want different things:
   *
   *  - loops panel / host `createSampleTrack` → TRUE. A loop is meant to fill
   *    the scene, and a 4-bar source in an 8-bar scene otherwise plays 4 bars
   *    of audio + 4 bars of silence per cycle (there is no clip-level loop
   *    wrap; the deck loops the scene, not the clip).
   *  - riser / one-shot placement (`clipPositionSeconds`) → FALSE. A one-shot
   *    is positioned to land on the drop; stretching it to scene length would
   *    destroy the timing the caller just computed.
   *  - Transition Designer → FALSE. It already calls `fitSampleToBars` itself
   *    against the TRANSITION scene's bars/bpm before getting here.
   */
  autoFit?: boolean;
}

export interface CreatedSampleTrack {
  /** sample_tracks row id (DB UUID). */
  dbId: string;
  engineTrackId: string;
  displayName: string;
  /** Absolute path of the placed WAV. */
  filePath: string;
}

/**
 * Create the DB row first, then the engine track (stamping the DB UUID as the
 * stable sasTrackId), place the audio clip, apply the default volume, persist
 * the engine id, and register the id mapping used by track controls.
 *
 * Throws `PluginError` on failure (FILE_NOT_FOUND / ENGINE_ERROR) — identical
 * error surface to the pre-extraction mixin so plugin callers see no change.
 */
export async function createSampleTrackInScene(
  options: CreateSampleTrackInSceneOptions,
): Promise<CreatedSampleTrack> {
  const { getSampleLibraryService } = await import('./sample-library-service');
  const svc = getSampleLibraryService();

  const sample = svc.getSampleById(options.sampleId);
  if (!sample) {
    throw new PluginError('FILE_NOT_FOUND', `Sample not found: ${options.sampleId}`);
  }

  const trackName = options.name ?? sample.filename;

  // 1. Create DB record. With autoFit, the add-service composes the bar-fit
  //    with the row write, so `attachedSample` below is already the right
  //    length for this scene and is what we hand the engine in step 2.
  let sampleTrack;
  let attachedSample = sample;
  if (options.autoFit) {
    const { addSampleTrackWithAutoFit } = await import('./sample-track-add-service');
    const addResult = await addSampleTrackWithAutoFit({
      projectId: options.projectId,
      sceneId: options.sceneId,
      sampleId: options.sampleId,
      displayName: trackName,
    });
    sampleTrack = addResult.track;
    attachedSample = addResult.attachedSample;
  } else {
    sampleTrack = svc.createSampleTrack({
      projectId: options.projectId,
      sceneId: options.sceneId,
      sampleId: options.sampleId,
      displayName: trackName,
    });
  }

  // 2. Load to engine so the sample is immediately audible on playback
  const { getSharedEngine } = await import('../../audio-engine/engine-client');
  const engine = await getSharedEngine();

  // Resolve or create engine scene (engine scene name === DB scene UUID)
  const sceneResult = await engine.getOrCreateScene(options.sceneId);
  const engineSceneId = sceneResult.ok ? sceneResult.data?.sceneId : undefined;

  // Create engine track in scene. Stamp the DB UUID as the stable app id so
  // the track re-links by id (not display name) after a reopen.
  const createResult = await engine.createTrack(trackName, -1, engineSceneId, sampleTrack.id);
  if (!createResult.ok || !createResult.data) {
    // S-472: no engine track, so no loop: drop the row step 1 wrote (it used to stay as an orphan).
    dropRow(svc, sampleTrack.id);
    throw new PluginError(
      'ENGINE_ERROR',
      `Failed to create engine track: ${createResult.error ?? 'Unknown error'}`,
    );
  }
  const engineTrackId = createResult.data;

  // Load audio clip onto the track — use the ATTACHED (possibly fitted)
  // sample's path so a 4-bar source dropped into an 8-bar scene plays as
  // 8 bars, not 4 bars + 4 bars of silence.
  const clipResult = await engine.addAudioClip(
    engineTrackId,
    attachedSample.filePath,
    Math.max(0, options.clipPositionSeconds ?? 0),
  );
  if (!clipResult.ok) {
    // S-472 (doc 12 §3.2 R13): a loop track without its clip is not a loop. It used to be returned as created:
    // a silent track the caller reported as placed, stamped with the row's sasTrackId so every later open
    // linked the empty track as the "restored" loop. Undo both halves and fail the create.
    const removed = await engine.deleteTrack(engineTrackId);
    if (!removed.ok) {
      console.error(`[SampleTrackCreate] clip add failed and the empty engine track ${engineTrackId} could not be deleted:`, removed.error);
    }
    dropRow(svc, sampleTrack.id);
    throw new PluginError(
      'ENGINE_ERROR',
      `Failed to add the audio clip for "${trackName}": ${clipResult.error ?? 'Unknown error'} (nothing was created)`,
      {
        ...(clipResult.errorCode !== undefined ? { reason: clipResult.errorCode } : {}),
        ...(clipResult.retryable !== undefined ? { retryable: clipResult.retryable } : {}),
      },
    );
  }

  // Apply default volume (DB stores slider 0-1, engine expects dB)
  const volumeDb = sliderToDb(sampleTrack.volume ?? 0.75);
  await engine.setTrackVolume(engineTrackId, volumeDb);

  // 3. Update DB with engine track ID
  svc.updateSampleTrack(sampleTrack.id, { engineTrackId });

  // 4. Register mapping for track controls
  const { registerSampleTrackIdMapping } = await import('../ipc');
  registerSampleTrackIdMapping(engineTrackId, sampleTrack.id);

  // 5. Join the scene's engaged loops bus now (S-027 H2): the engine created
  //    the track directly under the scene folder. Covers every caller — the
  //    panel's adds/fits/crossfade/fade/effect tracks, the riser tool and the
  //    Transition Designer. Best-effort: never engages, never fails the create.
  const { routeSampleTrackToLoopsBus } = await import('./panel-bus-route');
  await routeSampleTrackToLoopsBus(engine, {
    projectId: options.projectId,
    sceneId: options.sceneId,
    engineTrackId,
  });

  return {
    dbId: sampleTrack.id,
    engineTrackId,
    displayName: sampleTrack.displayName,
    filePath: attachedSample.filePath,
  };
}

/** S-472: delete the sample_tracks row of a create that failed (by its UUID primary key). Logged, never fatal. */
function dropRow(svc: { deleteSampleTrack(id: string): boolean }, rowId: string): void {
  try {
    svc.deleteSampleTrack(rowId);
  } catch (err) {
    console.error(`[SampleTrackCreate] could not delete the row ${rowId} of a failed create:`, err);
  }
}
