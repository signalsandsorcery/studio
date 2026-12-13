/**
 * Engine ID Migration Service
 *
 * This service handles one-time migration of existing database records to populate
 * the engine_item_id column. When the engine is connected, it matches database
 * records to engine tracks/scenes by name, then stores the stable engine itemID
 * for future use.
 *
 * After migration, all engine communication uses the stable itemID instead of
 * name-based lookups, which eliminates the fragility caused by track/scene renames.
 *
 * ## Migration Strategy
 *
 * 1. On project load (after engine connection):
 *    - Get all tracks/scenes from engine (which returns their itemIDs)
 *    - For each DB record without engine_item_id:
 *      a. Match by name or engine_track_id (one-time)
 *      b. Store the engine's itemID in engine_item_id column
 *
 * 2. After migration, all operations use engine_item_id directly:
 *    - No more name-based lookups
 *    - No more in-memory maps
 *    - References survive app restarts
 */

import type { EngineClient } from '../../audio-engine/engine-client';
import type { EngineItemId } from '../../audio-engine/bridge-interface';
import type Database from 'better-sqlite3';
import { isDeckCloneName } from './deck-clone-name';

/**
 * Result of the migration process
 */
interface MigrationResult {
  tracksMatched: number;
  tracksUnmatched: number;
  scenesMatched: number;
  scenesUnmatched: number;
  audioTracksMatched: number;
  audioTracksUnmatched: number;
  errors: string[];
}

/**
 * Migrate engine item IDs for all tracks and scenes in the current project.
 *
 * This function should be called once when a project is loaded and the engine
 * is connected. It matches existing database records to engine tracks/scenes
 * by name, then stores the stable itemID for future reference.
 *
 * @param engine - Connected EngineClient instance
 * @param db - Database connection
 * @param projectId - ID of the current project
 * @returns Migration result with counts and errors
 */
export async function migrateEngineItemIds(
  engine: EngineClient,
  db: Database.Database,
  projectId: string
): Promise<MigrationResult> {
  console.log(`[EngineIdMigration] Starting migration for project ${projectId}...`);

  const result: MigrationResult = {
    tracksMatched: 0,
    tracksUnmatched: 0,
    scenesMatched: 0,
    scenesUnmatched: 0,
    audioTracksMatched: 0,
    audioTracksUnmatched: 0,
    errors: [],
  };

  try {
    // 1. Migrate scenes (FolderTracks)
    await migrateScenes(engine, db, projectId, result);

    // 2. Migrate synth tracks (AudioTracks)
    await migrateTracks(engine, db, projectId, result);

    // 3. Migrate audio tracks
    await migrateAudioTracks(engine, db, projectId, result);

    console.log(`[EngineIdMigration] Migration complete:`, {
      tracksMatched: result.tracksMatched,
      tracksUnmatched: result.tracksUnmatched,
      scenesMatched: result.scenesMatched,
      scenesUnmatched: result.scenesUnmatched,
      audioTracksMatched: result.audioTracksMatched,
      audioTracksUnmatched: result.audioTracksUnmatched,
      errors: result.errors.length,
    });

  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    result.errors.push(`Migration error: ${errorMessage}`);
    console.error(`[EngineIdMigration] Migration failed:`, error);
  }

  return result;
}

/**
 * Migrate scenes (loop_sections) to use engine item IDs
 */
async function migrateScenes(
  engine: EngineClient,
  db: Database.Database,
  projectId: string,
  result: MigrationResult
): Promise<void> {
  // Get all scenes from engine
  const engineScenesResult = await engine.getSceneList();
  if (!engineScenesResult.ok || !engineScenesResult.data) {
    result.errors.push('Failed to get scene list from engine');
    return;
  }

  const engineScenes = engineScenesResult.data;
  console.log(`[EngineIdMigration] Found ${engineScenes.length} scenes in engine`);

  // Create lookup map by name
  const scenesByName = new Map<string, { id: EngineItemId; name: string }>();
  for (const scene of engineScenes) {
    scenesByName.set(scene.name, { id: scene.id, name: scene.name });
  }

  // Get all DB scenes without engine_item_id
  const dbScenes = db.prepare(`
    SELECT id, name, engine_folder_id, engine_item_id
    FROM loop_sections
    WHERE project_id = ? AND (engine_item_id IS NULL OR engine_item_id = '')
  `).all(projectId) as Array<{
    id: string;
    name: string;
    engine_folder_id: string | null;
    engine_item_id: string | null;
  }>;

  console.log(`[EngineIdMigration] Found ${dbScenes.length} scenes needing migration`);

  const updateStmt = db.prepare(`
    UPDATE loop_sections
    SET engine_item_id = ?
    WHERE id = ?
  `);

  for (const dbScene of dbScenes) {
    // Try matching by name (scene names in engine match DB name or DB id)
    let engineMatch = scenesByName.get(dbScene.name) || scenesByName.get(dbScene.id);

    // If not found by name, try by engine_folder_id (which might be an old itemID)
    if (!engineMatch && dbScene.engine_folder_id) {
      engineMatch = engineScenes.find(s => s.id === dbScene.engine_folder_id);
    }

    if (engineMatch) {
      updateStmt.run(engineMatch.id, dbScene.id);
      console.log(`[EngineIdMigration] Scene matched: "${dbScene.name}" -> engine_item_id="${engineMatch.id}"`);
      result.scenesMatched++;
    } else {
      console.log(`[EngineIdMigration] Scene unmatched: "${dbScene.name}" (id: ${dbScene.id})`);
      result.scenesUnmatched++;
    }
  }
}

/**
 * Migrate synth tracks to use engine item IDs
 */
async function migrateTracks(
  engine: EngineClient,
  db: Database.Database,
  projectId: string,
  result: MigrationResult
): Promise<void> {
  // Get all tracks from engine
  const engineTracksResult = await engine.getTrackList();
  if (!engineTracksResult.ok || !engineTracksResult.data) {
    result.errors.push('Failed to get track list from engine');
    return;
  }

  const engineTracks = engineTracksResult.data;
  console.log(`[EngineIdMigration] Found ${engineTracks.length} tracks in engine`);

  // Create lookup map by name
  const tracksByName = new Map<string, { id: EngineItemId; name: string }>();
  for (const track of engineTracks) {
    tracksByName.set(track.name, { id: track.id, name: track.name });
  }

  // Get all DB tracks without engine_item_id
  const dbTracks = db.prepare(`
    SELECT id, display_name, engine_track_id, engine_item_id
    FROM tracks
    WHERE project_id = ? AND (engine_item_id IS NULL OR engine_item_id = '')
  `).all(projectId) as Array<{
    id: string;
    display_name: string;
    engine_track_id: string | null;
    engine_item_id: string | null;
  }>;

  console.log(`[EngineIdMigration] Found ${dbTracks.length} tracks needing migration`);

  const updateStmt = db.prepare(`
    UPDATE tracks
    SET engine_item_id = ?
    WHERE id = ?
  `);

  for (const dbTrack of dbTracks) {
    // Track names in engine follow pattern: "sas_<uuid>-<timestamp>" or display_name
    // Try matching by display_name first, then by engine_track_id (which should be the track name)
    let engineMatch = tracksByName.get(dbTrack.display_name);

    // If not found, try by engine_track_id (which stores the track name for synth tracks)
    if (!engineMatch && dbTrack.engine_track_id) {
      engineMatch = tracksByName.get(dbTrack.engine_track_id);

      // Also check if engine_track_id is already an itemID (numeric)
      if (!engineMatch && /^\d+$/.test(dbTrack.engine_track_id)) {
        engineMatch = engineTracks.find(t => t.id === dbTrack.engine_track_id);
      }
    }

    // Try matching by DB id as track name (some tracks use UUID as name)
    if (!engineMatch) {
      engineMatch = tracksByName.get(dbTrack.id);
    }

    if (engineMatch) {
      updateStmt.run(engineMatch.id, dbTrack.id);
      console.log(`[EngineIdMigration] Track matched: "${dbTrack.display_name}" -> engine_item_id="${engineMatch.id}"`);
      result.tracksMatched++;
    } else {
      console.log(`[EngineIdMigration] Track unmatched: "${dbTrack.display_name}" (id: ${dbTrack.id})`);
      result.tracksUnmatched++;
    }
  }
}

/**
 * Migrate audio tracks to use engine item IDs
 */
async function migrateAudioTracks(
  engine: EngineClient,
  db: Database.Database,
  projectId: string,
  result: MigrationResult
): Promise<void> {
  // Get all tracks from engine (audio tracks are also AudioTracks in the legacy engine)
  const engineTracksResult = await engine.getTrackList();
  if (!engineTracksResult.ok || !engineTracksResult.data) {
    result.errors.push('Failed to get track list from engine for audio tracks');
    return;
  }

  const engineTracks = engineTracksResult.data;

  // Create lookup map by name
  const tracksByName = new Map<string, { id: EngineItemId; name: string }>();
  for (const track of engineTracks) {
    tracksByName.set(track.name, { id: track.id, name: track.name });
  }

  // Get all DB audio tracks without engine_item_id
  const dbAudioTracks = db.prepare(`
    SELECT id, display_name, engine_track_id, engine_item_id
    FROM audio_tracks
    WHERE project_id = ? AND (engine_item_id IS NULL OR engine_item_id = '')
  `).all(projectId) as Array<{
    id: string;
    display_name: string;
    engine_track_id: string | null;
    engine_item_id: string | null;
  }>;

  console.log(`[EngineIdMigration] Found ${dbAudioTracks.length} audio tracks needing migration`);

  const updateStmt = db.prepare(`
    UPDATE audio_tracks
    SET engine_item_id = ?
    WHERE id = ?
  `);

  for (const dbTrack of dbAudioTracks) {
    // Try matching by display_name, then engine_track_id
    let engineMatch = tracksByName.get(dbTrack.display_name);

    if (!engineMatch && dbTrack.engine_track_id) {
      engineMatch = tracksByName.get(dbTrack.engine_track_id);

      // Check if engine_track_id is already an itemID
      if (!engineMatch && /^\d+$/.test(dbTrack.engine_track_id)) {
        engineMatch = engineTracks.find(t => t.id === dbTrack.engine_track_id);
      }
    }

    if (engineMatch) {
      updateStmt.run(engineMatch.id, dbTrack.id);
      console.log(`[EngineIdMigration] Audio track matched: "${dbTrack.display_name}" -> engine_item_id="${engineMatch.id}"`);
      result.audioTracksMatched++;
    } else {
      console.log(`[EngineIdMigration] Audio track unmatched: "${dbTrack.display_name}" (id: ${dbTrack.id})`);
      result.audioTracksUnmatched++;
    }
  }
}

/**
 * Update a single track's engine_item_id after creation.
 * Called immediately after creating a track in the engine.
 *
 * @param db - Database connection
 * @param dbTrackId - Database track ID (UUID)
 * @param engineItemId - the legacy engine's stable itemID
 * @param tableName - Which table to update ('tracks', 'audio_tracks', 'sample_tracks')
 */
export function updateTrackEngineItemId(
  db: Database.Database,
  dbTrackId: string,
  engineItemId: EngineItemId,
  tableName: 'tracks' | 'audio_tracks' | 'sample_tracks' = 'tracks'
): void {
  const column = tableName === 'sample_tracks' ? 'engine_track_id' : 'engine_item_id';

  db.prepare(`
    UPDATE ${tableName}
    SET ${column} = ?
    WHERE id = ?
  `).run(engineItemId, dbTrackId);

  console.log(`[EngineIdMigration] Updated ${tableName}.${column}: db="${dbTrackId}" -> engine="${engineItemId}"`);
}

/**
 * Update a scene's engine_item_id after creation.
 * Called immediately after creating a scene in the engine.
 *
 * @param db - Database connection
 * @param dbSceneId - Database scene ID (UUID)
 * @param engineItemId - the legacy engine's stable itemID
 */
export function updateSceneEngineItemId(
  db: Database.Database,
  dbSceneId: string,
  engineItemId: EngineItemId
): void {
  db.prepare(`
    UPDATE loop_sections
    SET engine_item_id = ?
    WHERE id = ?
  `).run(engineItemId, dbSceneId);

  console.log(`[EngineIdMigration] Updated loop_sections.engine_item_id: db="${dbSceneId}" -> engine="${engineItemId}"`);
}

/**
 * Update a transition's engine_item_id after creation.
 * Called immediately after creating a transition folder track in the engine.
 *
 * @param db - Database connection
 * @param dbTransitionId - Database transition ID (UUID)
 * @param engineItemId - the legacy engine's stable itemID
 */
export function updateTransitionEngineItemId(
  db: Database.Database,
  dbTransitionId: string,
  engineItemId: EngineItemId
): void {
  db.prepare(`
    UPDATE transitions
    SET engine_item_id = ?
    WHERE id = ?
  `).run(engineItemId, dbTransitionId);

  console.log(`[EngineIdMigration] Updated transitions.engine_item_id: db="${dbTransitionId}" -> engine="${engineItemId}"`);
}

/**
 * Get a track by its engine_item_id.
 * Use this instead of name-based lookups for reliable track identification.
 *
 * @param db - Database connection
 * @param engineItemId - the legacy engine's stable itemID
 * @param tableName - Which table to search
 * @returns The track row or null if not found
 */
export function getTrackByEngineItemId<T>(
  db: Database.Database,
  engineItemId: EngineItemId,
  tableName: 'tracks' | 'audio_tracks' | 'sample_tracks' = 'tracks'
): T | null {
  const column = tableName === 'sample_tracks' ? 'engine_track_id' : 'engine_item_id';

  const result = db.prepare(`
    SELECT * FROM ${tableName}
    WHERE ${column} = ?
  `).get(engineItemId) as T | undefined;

  return result ?? null;
}

/**
 * Get a scene by its engine_item_id.
 * Use this instead of name-based lookups for reliable scene identification.
 *
 * @param db - Database connection
 * @param engineItemId - the legacy engine's stable itemID
 * @returns The scene row or null if not found
 */
export function getSceneByEngineItemId<T>(
  db: Database.Database,
  engineItemId: EngineItemId
): T | null {
  const result = db.prepare(`
    SELECT * FROM loop_sections
    WHERE engine_item_id = ?
  `).get(engineItemId) as T | undefined;

  return result ?? null;
}

/**
 * Get the engine_item_id for a database record.
 * Returns null if not yet migrated.
 *
 * @param db - Database connection
 * @param dbId - Database record ID
 * @param tableName - Which table to check
 */
export function getEngineItemId(
  db: Database.Database,
  dbId: string,
  tableName: 'tracks' | 'audio_tracks' | 'sample_tracks' | 'loop_sections' | 'transitions'
): EngineItemId | null {
  const column = tableName === 'sample_tracks' ? 'engine_track_id' : 'engine_item_id';

  const result = db.prepare(`
    SELECT ${column} FROM ${tableName}
    WHERE id = ?
  `).get(dbId) as { [key: string]: string | null } | undefined;

  return result?.[column] ?? null;
}

// ---------------------------------------------------------------------------
// Live-engine-id resolver (cache + name fallback)
// ---------------------------------------------------------------------------

/**
 * Resolve a `contentId` (numeric engine id or DB UUID) to the LIVE engine scene/transition id: a numeric id is taken as
 * it is; a UUID is matched against `engine.name` (createSceneWithEngine names the engine FolderTrack after the DB UUID,
 * so `engine.name === loop_sections.id` and that does not drift). Null when the engine is unreachable or nothing
 * matches.
 *
 * S-591C (D-879): the cached `engine_item_id` lookup (Path 1, a read of `tableName` in the music DB) is gone. It threw
 * once the DB was retired (D-672) and was caught, so it never answered: the cache was always empty and the name match
 * decided. `_tableName` stays in the signature for the callers.
 *
 * Caller supplies an `enginePromise` so the engine list is fetched only
 * once across multiple resolutions at the same site.
 */
export async function resolveLiveEngineId(
  contentId: string,
  _tableName: 'loop_sections' | 'transitions',
  enginePromise: Promise<{ ok: boolean; data?: ReadonlyArray<{ id: string; name: string }> }>
): Promise<string | null> {
  if (/^\d+$/.test(contentId)) return contentId;
  const listResult = await enginePromise;
  if (!listResult.ok || !listResult.data) return null; // best-effort when the engine is unreachable
  const byName = listResult.data.find((s) => s.name === contentId);
  return byName?.id ?? null;
}

// ---------------------------------------------------------------------------
// Live scene-id resolver for render / bounce call sites (validate + heal)
// ---------------------------------------------------------------------------

/** Structural slice of EngineClient needed to list scenes (keeps tests light). */
export interface SceneListSource {
  getSceneList(): Promise<{ ok: boolean; data?: ReadonlyArray<{ id: string; name: string }> }>;
}

/**
 * Resolve a DB scene UUID to its LIVE engine FolderTrack itemID, healing a
 * stale `loop_sections.engine_item_id` on the way.
 *
 * Why (2026-08-28 — "FREEZE ALL: 0 ok · 33 failed … No tracks found for
 * scene: 1035"): the cached id is written when a scene is created or
 * re-mapped at project load. The legacy engine reassigns FolderTrack itemIDs on
 * every reload, and when `project.load` times out on the RPC (plugin-heavy
 * loads) the TS side throws BEFORE the post-load id refresh — the DB is left
 * pointing at folders that no longer exist (1035 cached, 3156 live). Playback
 * survives that because it goes through `resolveLiveEngineId` (validate the
 * cache, fall back to the UUID name); render call sites that passed
 * `engine_item_id` raw did not. This is the render-side equivalent, plus a
 * cache heal so the next call is a plain cache hit.
 *
 * Contract:
 *   - cached id present in the live scene list → returned as-is (no write);
 *   - otherwise the engine folder whose NAME is the DB UUID wins (load renames
 *     every scene folder to its DB UUID), and the cache is rewritten to it;
 *   - scene list unavailable (engine unreachable, stub without one) →
 *     best-effort: the cached id, or null when there is none;
 *   - nothing resolves → null; the caller raises its own no_scene error.
 */
export async function resolveLiveSceneEngineId(
  db: Database.Database,
  dbSceneId: string,
  engine: SceneListSource,
  context: string
): Promise<string | null> {
  const cached = getEngineItemId(db, dbSceneId, 'loop_sections');

  let scenes: ReadonlyArray<{ id: string; name: string }> | null = null;
  try {
    const list = await engine.getSceneList();
    if (list.ok && list.data) scenes = list.data;
  } catch (err) {
    console.warn(`[${context}] getSceneList failed while resolving scene ${dbSceneId}; using cached id`, err);
  }
  if (!scenes) return cached;

  // S-346: a cached id that now names a deck clone (`perf_…`, which scene.list
  // lists too) is stale, not live — an id from an earlier Edit can be reused.
  if (cached && scenes.some((s) => s.id === cached && !isDeckCloneName(s.name))) return cached;

  const live = scenes.find((s) => s.name === dbSceneId);
  if (!live) {
    console.warn(
      `[${context}] Scene ${dbSceneId} is not in the engine (cached engine_item_id=${cached ?? 'null'})`
    );
    return null;
  }
  console.warn(
    `[${context}] loop_sections.engine_item_id for ${dbSceneId} was stale (${cached ?? 'null'} → live ${live.id}); healing`
  );
  updateSceneEngineItemId(db, dbSceneId, live.id);
  return live.id;
}
