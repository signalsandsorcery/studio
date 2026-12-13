/**
 * Track Preset Repository
 *
 * Database access layer for track preset state.
 * Handles reading and writing TrackPresetState JSON to the database.
 */

import type { Database } from 'better-sqlite3';
import type { TrackPresetState } from '../../types/preset-selection';

export class TrackPresetRepository {
  constructor(private db: Database) {}

  /**
   * Get preset state for a track
   * Returns null if track doesn't exist or has no preset state
   */
  async getPresetState(trackId: string): Promise<TrackPresetState | null> {
    const row = this.db
      .prepare('SELECT preset_state FROM tracks WHERE id = ?')
      .get(trackId) as { preset_state: string | null } | undefined;

    if (!row || !row.preset_state) {
      return null;
    }

    try {
      return JSON.parse(row.preset_state) as TrackPresetState;
    } catch (error) {
      console.error('[TrackPresetRepository] Failed to parse preset_state JSON:', error);
      return null;
    }
  }

  /**
   * Save preset state for a track
   * Creates a new version and updates the track's updated_at timestamp
   */
  async savePresetState(trackId: string, state: TrackPresetState): Promise<void> {
    const stateJson = JSON.stringify(state);
    const now = Date.now();

    this.db
      .prepare(
        `UPDATE tracks
         SET preset_state = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(stateJson, now, trackId);

    console.log(`[TrackPresetRepository] Saved preset state for track ${trackId} (version ${state.version})`);
  }

  /**
   * Clear preset state for a track
   * Used when resetting to random selection or deleting preset data
   */
  async clearPresetState(trackId: string): Promise<void> {
    this.db
      .prepare(
        `UPDATE tracks
         SET preset_state = NULL
         WHERE id = ?`
      )
      .run(trackId);

    console.log(`[TrackPresetRepository] Cleared preset state for track ${trackId}`);
  }

  /**
   * Get all tracks with preset state for a project (debugging and analytics).
   * Project-scoped per the track-table query rule — pass the current project id.
   */
  async getAllTracksWithPresetState(
    projectId: string
  ): Promise<Array<{ track_id: string; preset_state: TrackPresetState }>> {
    const rows = this.db
      .prepare('SELECT id, preset_state FROM tracks WHERE preset_state IS NOT NULL AND project_id = ?')
      .all(projectId) as Array<{ id: string; preset_state: string }>;

    return rows
      .map(row => {
        try {
          return {
            track_id: row.id,
            preset_state: JSON.parse(row.preset_state) as TrackPresetState
          };
        } catch (error) {
          console.error(`[TrackPresetRepository] Failed to parse preset_state for track ${row.id}`);
          return null;
        }
      })
      .filter((item): item is { track_id: string; preset_state: TrackPresetState } => item !== null);
  }

  /**
   * Check if a track has preset state
   */
  async hasPresetState(trackId: string): Promise<boolean> {
    const row = this.db
      .prepare('SELECT preset_state FROM tracks WHERE id = ?')
      .get(trackId) as { preset_state: string | null } | undefined;

    return !!(row && row.preset_state);
  }
}
