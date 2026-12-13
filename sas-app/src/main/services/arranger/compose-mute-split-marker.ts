/**
 * S-210 (D-090): the switch-over's marker — one plugin_data row per arrangement (host namespace
 * `sas:arranger`, scope 'arrangement', key 'compose-mute-split'). Its own module so the arrangement
 * store can mark a new arrangement at birth without importing the switch-over itself.
 */
import { randomUUID } from 'crypto';
import type Database from 'better-sqlite3';

// S-550 A2: the marker's names are pure (compose-mute-split-keys.ts), for the copy converter's remap.
import { MUTE_SPLIT_KEY, MUTE_SPLIT_PLUGIN_ID } from './compose-mute-split-keys';
export { MUTE_SPLIT_KEY, MUTE_SPLIT_PLUGIN_ID } from './compose-mute-split-keys';

/** Whether this arrangement has had the switch-over (or was born after it). */
export function hasMuteSplit(db: Database.Database, projectId: string, arrangementId: string): boolean {
  try {
    return !!db
      .prepare(`SELECT 1 FROM plugin_data WHERE plugin_id = ? AND project_id = ? AND scope = 'arrangement' AND scope_id = ? AND key = ?`)
      .get(MUTE_SPLIT_PLUGIN_ID, projectId, arrangementId, MUTE_SPLIT_KEY);
  } catch {
    return true; // plugin_data absent (a minimal DB): nothing to switch over
  }
}

/** Record the marker (never overwrites one: the first record wins). */
export function markMuteSplit(db: Database.Database, projectId: string, arrangementId: string, mutedTrackIds: readonly string[], why: 'switch-over' | 'created'): void {
  try {
    db.prepare(
      `INSERT OR IGNORE INTO plugin_data (id, plugin_id, project_id, scope, scope_id, key, value) VALUES (?, ?, ?, 'arrangement', ?, ?, ?)`
    ).run(randomUUID(), MUTE_SPLIT_PLUGIN_ID, projectId, arrangementId, MUTE_SPLIT_KEY, JSON.stringify({ at: new Date().toISOString(), why, mutedTrackIds }));
  } catch {
    /* plugin_data absent (a minimal DB) */
  }
}
