/**
 * Sanitize DB rows where `tracks.engine_track_id` collides with a scene
 * FolderTrack itemID (`loop_sections.engine_item_id`) for the same project.
 *
 * Why: the legacy engine's `itemID` is supposed to be unique across an Edit, but the
 * `dup-test.sas` repro exposed a scenario where a corrupt project file persists
 * duplicate itemIDs (e.g. a TRACK and a FOLDERTRACK sharing `id="1046"`). On
 * load, the engine can reuse the FolderTrack's itemID for a newly created
 * AudioTrack. If that stale id is persisted into `tracks.engine_track_id`,
 * subsequent loader passes will call `scene.addTrackToScene(id, id)`, which is
 * self-parenting and corrupts the scene hierarchy. This sweep removes the
 * stale value so the next loader pass can acquire a fresh id.
 *
 * Project-scoped per CLAUDE.md Database Query Scoping Rule — we NEVER update
 * rows across project boundaries.
 */
import type Database from 'better-sqlite3';

export interface CollidingRow {
  trackId: string;
  displayName: string;
  engineTrackId: string;
}

export interface SanitizeResult {
  found: CollidingRow[];
  rowsNulled: number;
}

export function sanitizeCollidingEngineTrackIds(
  db: Database.Database,
  projectId: string
): SanitizeResult {
  const colliding = db.prepare(
    `SELECT t.id AS track_id, t.display_name, t.engine_track_id
     FROM tracks t
     WHERE t.project_id = ?
       AND t.engine_track_id IS NOT NULL
       AND t.engine_track_id IN (
         SELECT ls.engine_item_id FROM loop_sections ls
         WHERE ls.project_id = ? AND ls.engine_item_id IS NOT NULL
       )`
  ).all(projectId, projectId) as Array<{
    track_id: string;
    display_name: string;
    engine_track_id: string;
  }>;

  if (colliding.length === 0) {
    return { found: [], rowsNulled: 0 };
  }

  const result = db.prepare(
    `UPDATE tracks
     SET engine_track_id = NULL, engine_item_id = NULL, updated_at = datetime('now')
     WHERE project_id = ?
       AND engine_track_id IS NOT NULL
       AND engine_track_id IN (
         SELECT ls.engine_item_id FROM loop_sections ls
         WHERE ls.project_id = ? AND ls.engine_item_id IS NOT NULL
       )`
  ).run(projectId, projectId);

  return {
    found: colliding.map((r) => ({
      trackId: r.track_id,
      displayName: r.display_name,
      engineTrackId: r.engine_track_id,
    })),
    rowsNulled: result.changes,
  };
}
