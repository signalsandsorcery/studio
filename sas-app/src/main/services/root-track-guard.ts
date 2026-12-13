/**
 * Root Track Guard
 *
 * Guards against tracks remaining at ROOT level (no parent scene).
 * ROOT-level tracks play for ALL scenes, causing audio bleed.
 */

import { getSharedEngine } from '../../audio-engine/engine-client';

/**
 * Verify a track has been assigned to a scene (has a parent folder track).
 * Logs a CRITICAL error if the track is at ROOT level.
 *
 * @param trackId - Engine track ID to check
 * @param context - Caller context for log messages (e.g., 'BulkAdd')
 * @returns true if track is in a scene, false if at ROOT
 */
export async function assertTrackInScene(trackId: string, context: string): Promise<boolean> {
  try {
    const engine = await getSharedEngine();
    const result = await engine.getTrackInfo(trackId);

    if (!result.ok || !result.data) {
      console.error(`[RootTrackGuard][${context}] CRITICAL: Could not get track info for ${trackId}`);
      return false;
    }

    const { parentId } = result.data;
    if (!parentId) {
      console.error(
        `[RootTrackGuard][${context}] CRITICAL: Track ${trackId} (${result.data.name}) ` +
        `is at ROOT level — it will play for ALL scenes! Must be assigned to a scene.`
      );
      return false;
    }

    return true;
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error(`[RootTrackGuard][${context}] Failed to check track ${trackId}: ${msg}`);
    return false;
  }
}

/**
 * Audit all tracks and return IDs of any that are at ROOT level.
 * Logs CRITICAL errors for each ROOT track found.
 *
 * @returns Array of track IDs that are at ROOT level
 */
export async function auditAllTracksForRoot(): Promise<string[]> {
  try {
    const engine = await getSharedEngine();
    const result = await engine.getTrackList();

    if (!result.ok || !result.data) {
      console.error('[RootTrackGuard] CRITICAL: Could not get track list for audit');
      return [];
    }

    const rootTracks = result.data.filter((track) => !track.parentId);

    for (const track of rootTracks) {
      console.error(
        `[RootTrackGuard] CRITICAL: Track ${track.id} (${track.name}) ` +
        `is at ROOT level — it will play for ALL scenes!`
      );
    }

    return rootTracks.map((track) => track.id);
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error(`[RootTrackGuard] Failed to audit tracks: ${msg}`);
    return [];
  }
}
