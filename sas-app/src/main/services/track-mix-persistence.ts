/**
 * Persist a track's fader / pan to the project DB (S-390, design C "dsl_track_volume / pan write engine AND DB").
 *
 * Before S-390 the tools set only the engine; the DB row — what the next open re-applies — was written by the IPC
 * handler around them (the UI's path) and by the PluginHost (the panel's path), so an agent's change was lost on
 * reopen and a later reload could snap the fader back. The tools now call this after the engine accepts the value.
 *
 * Keyed by the ENGINE track id and ALWAYS scoped to the project (engine ids repeat across projects): `tracks` and
 * `sample_tracks` both carry `engine_track_id`.
 */
import type Database from 'better-sqlite3';

export type TrackMixField = 'volume' | 'pan';

export interface TrackMixPersistResult {
  /** Rows updated (0 = no row has this engine id in this project). */
  changed: number;
  table: 'tracks' | 'sample_tracks' | null;
}

export function persistTrackMix(
  db: Database.Database,
  projectId: string,
  engineTrackId: string,
  field: TrackMixField,
  value: number
): TrackMixPersistResult {
  // The column name comes from the closed union above, never from input.
  const column = field === 'volume' ? 'volume' : 'pan';
  const tracks = db
    .prepare(`UPDATE tracks SET ${column} = ?, updated_at = datetime('now') WHERE engine_track_id = ? AND project_id = ?`)
    .run(value, engineTrackId, projectId);
  if (tracks.changes > 0) return { changed: tracks.changes, table: 'tracks' };
  const samples = db
    .prepare(`UPDATE sample_tracks SET ${column} = ?, updated_at = datetime('now') WHERE engine_track_id = ? AND project_id = ?`)
    .run(value, engineTrackId, projectId);
  return samples.changes > 0 ? { changed: samples.changes, table: 'sample_tracks' } : { changed: 0, table: null };
}
