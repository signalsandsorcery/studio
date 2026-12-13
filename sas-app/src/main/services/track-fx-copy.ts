
import type { TrackFxCopyResult } from '../../shared/types/plugin-sdk.types';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';

export type { TrackFxCopyResult };

/**
 * Copy the source track's external FX chain onto the dest track.
 * Throws only when the DEST row can't be resolved (engine id + project scope);
 * a vanished source or an unloadable plugin degrades to a partial result.
 */
export async function copyTrackFxFromSource(_opts: {
  projectId: string;
  sourceTrackDbId: string;
  destEngineTrackId: string;
}): Promise<TrackFxCopyResult> {
  // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
  throw new LegacyDatabaseRetiredError('track-fx-copy: the music DB rows');
}
