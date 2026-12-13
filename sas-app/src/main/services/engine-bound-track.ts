/**
 * Engine-bound track predicate — the ONE definition of "this `tracks` /
 * `sample_tracks` row has a live engine track and can therefore be
 * rendered, frozen, or pushed to the cloud arranger".
 *
 * Why a shared module: the arranger freshness snapshot and the per-layer
 * renderer used to apply this rule independently. The snapshot shipped EVERY
 * row while the renderer (correctly) skipped rows with no `engine_track_id`,
 * so a zombie row — a DB track whose engine track is gone, still flagged
 * `bound` — was counted by the cloud diff as a layer "added since the last
 * push" that no push could ever render. Result: a permanent
 * "N layer(s) out of sync" (yapyap, 2026-08-29). Every consumer that decides
 * "which layers exist for the engine" imports this fragment, so the sets
 * cannot drift apart again.
 *
 * NOTE: rows failing this predicate are user data (they may carry plugin
 * data / prompts). Consumers EXCLUDE them from engine-facing sets; they
 * never delete them.
 */

/** SQL fragment for an unaliased `tracks` / `sample_tracks` query. */
export const ENGINE_BOUND_TRACK_SQL = "engine_track_id IS NOT NULL AND engine_track_id != ''";

/** Same predicate against a table alias (`t.engine_track_id …`). */
export function engineBoundTrackSql(alias: string): string {
  return `${alias}.engine_track_id IS NOT NULL AND ${alias}.engine_track_id != ''`;
}

/** In-memory twin of the SQL fragment, for rows already loaded. */
export function isEngineBoundTrack(engineTrackId: string | null | undefined): boolean {
  return typeof engineTrackId === 'string' && engineTrackId !== '';
}

/**
 * Does this database have the `audio_tracks` table? Always in the app
 * (migration 009); hand-built test schemas may leave it out, and a missing
 * table means "no audio layers", never a failed read (S-063b).
 */
export function hasAudioTracksTable(db: { prepare(sql: string): { get(...args: unknown[]): unknown } }): boolean {
  return !!db.prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'audio_tracks'`).get();
}
