
/**
 * Engine track-ID resolution + the (deprecated, Migration-030-era) in-memory
 * engine-trackId ↔ db-UUID cache, plus the transition engine-cache clearer and
 * transition engine-track teardown. Extracted verbatim from ipc.ts (god-file
 * split W8) so the per-namespace ipc-handlers/* modules and ipc.ts itself can
 * share resolveTrackIdToEngineId and the cache without circular imports. ipc.ts
 * re-exports the public functions so external consumers (index.ts, engine-load,
 * engine-state-manager, …) keep importing them from './ipc' unchanged.
 * Relative import/require paths bumped one level for the new ipc-handlers/ depth.
 */
// ============================================================================
// DEPRECATED: In-memory ID mappings
// ============================================================================
// These maps are DEPRECATED and will be removed in a future release.
// They were needed before Migration 030 (engine_item_id column) was introduced.
//
// The new approach stores engine_item_id directly in the database:
// - tracks.engine_item_id
// - audio_tracks.engine_item_id
// - loop_sections.engine_item_id (scenes)
// - sample_tracks.engine_track_id
//
// After running the migration service (migrateEngineItemIds), use database
// lookups instead of these maps. See: src/main/services/engine-id-migration-service.ts
//
// Migration path:
// 1. Run migrateEngineItemIds() on project load to populate engine_item_id columns
// 2. Use getEngineItemId() / getTrackByEngineItemId() for lookups
// 3. Eventually remove these deprecated maps entirely
// ============================================================================

/**
 * Verbose per-call / per-registration logging for this module. The translation
 * path (`getDbUuidForEngineTrackId`) is hit once per track per engine event, so
 * on a large project a bulk-mute burst emitted hundreds of thousands of `[IPC]`
 * lines (a 137MB output.log was observed). Off by default; set
 * `DEBUG_TRACK_ID=1` to restore the chatter when debugging id resolution.
 */
const DEBUG_TRACK_ID = process.env.DEBUG_TRACK_ID === '1' || process.env.DEBUG_TRACK_ID === 'true';

/**
 * @deprecated Use database engine_item_id column instead (Migration 030)
 * Mapping from engine track itemID to database UUID.
 * Separate maps for synth and sample tracks to avoid cross-clearing issues.
 */
const synthTrackIdToDbUuid = new Map<string, string>();
const sampleTrackIdToDbUuid = new Map<string, string>();

/**
 * @deprecated Use updateTrackEngineItemId() from engine-id-migration-service.ts
 * Register a mapping from engine trackId to database UUID for synth tracks.
 * Called when we match a database track to an engine track.
 */
export function registerTrackIdMapping(engineTrackId: string, dbUuid: string): void {
  synthTrackIdToDbUuid.set(engineTrackId, dbUuid);
  // A real mapping now exists — drop any stale "no row" negative-cache entry so
  // this id resolves on the next translation pass.
  if (DEBUG_TRACK_ID) console.log(`[IPC] Registered synth track mapping: engine "${engineTrackId}" → db "${dbUuid}"`);
}

/**
 * @deprecated Use updateTrackEngineItemId() with 'sample_tracks' table
 * Register a mapping from engine trackId to database UUID for sample tracks.
 * Called when sample tracks are loaded to the engine.
 */
export function registerSampleTrackIdMapping(engineTrackId: string, dbUuid: string): void {
  sampleTrackIdToDbUuid.set(engineTrackId, dbUuid);
  if (DEBUG_TRACK_ID) console.log(`[IPC] Registered sample track mapping: engine "${engineTrackId}" → db "${dbUuid}"`);
}

/**
 * @deprecated Will be removed once database engine_item_id migration is complete
 * Clear synth track ID mappings only.
 * Called when synth tracks are cleared or project changes.
 * Sample track mappings are preserved.
 */
export function clearTrackIdMappings(): void {
  synthTrackIdToDbUuid.clear();
  // Synth topology changed — drop negatives so re-queries are not suppressed.
  console.log('[IPC] Cleared synth track ID mappings');
}

/**
 * @deprecated Will be removed once database engine_item_id migration is complete
 * Clear sample track ID mappings only.
 * Called when sample tracks are explicitly cleared.
 */
export function clearSampleTrackIdMappings(): void {
  sampleTrackIdToDbUuid.clear();
  console.log('[IPC] Cleared sample track ID mappings');
}

/**
 * @deprecated Will be removed once database engine_item_id migration is complete
 * Clear all track ID mappings (both synth and sample).
 * Called when project changes completely.
 */
export function clearAllTrackIdMappings(): void {
  synthTrackIdToDbUuid.clear();
  sampleTrackIdToDbUuid.clear();
  // Project switch — the previous project's "no row" proofs no longer hold.
  console.log('[IPC] Cleared all track ID mappings (synth + sample)');
}

/**
 * @deprecated Will be removed once database engine_item_id migration is complete
 * Remove a single synth track entry from the in-memory ID map.
 * Called after deleting a track from the engine.
 */
export function clearSingleTrackIdMapping(engineTrackId: string): void {
  synthTrackIdToDbUuid.delete(engineTrackId);
  console.log(`[IPC] Cleared single synth track mapping: engine "${engineTrackId}"`);
}

/**
 * Remove a single sample track entry from the in-memory ID map.
 * Called after deleting a sample track from the engine.
 */
export function clearSingleSampleTrackIdMapping(engineTrackId: string): void {
  sampleTrackIdToDbUuid.delete(engineTrackId);
  console.log(`[IPC] Cleared single sample track mapping: engine "${engineTrackId}"`);
}

/**
 * @deprecated Use getTrackByEngineItemId() from engine-id-migration-service.ts
 * Get the database UUID for an engine trackId.
 * Checks both synth and sample track mappings.
 */
export function getDbUuidForEngineTrackId(engineTrackId: string): string | undefined {
  const synthResult = synthTrackIdToDbUuid.get(engineTrackId);
  const sampleResult = sampleTrackIdToDbUuid.get(engineTrackId);
  // S-591C (D-879): the music-DB fallback (a `tracks` row of the bound legacy project) is gone: getDatabase() threw
  // once the DB was retired (D-672) and the throw was caught, so the in-memory maps always decided.
  const result = synthResult ?? sampleResult;

  // Debug logging for track ID translation (gated — this fires once per track
  // per engine event and dominated the main-process log on large projects).
  if (DEBUG_TRACK_ID) {
    console.log(`[IPC] getDbUuidForEngineTrackId("${engineTrackId}") → ${result ? `"${result}"` : 'undefined'} (synth: ${synthResult ?? 'none'}, sample: ${sampleResult ?? 'none'})`);
  }

  return result;
}

/**
 * @deprecated Use getEngineItemId() from engine-id-migration-service.ts
 * Check if a mapping already exists in either synth or sample track maps.
 */
export function hasTrackIdMapping(engineTrackId: string): boolean {
  return synthTrackIdToDbUuid.has(engineTrackId) || sampleTrackIdToDbUuid.has(engineTrackId);
}

/**
 * @deprecated Use updateTrackEngineItemId() from engine-id-migration-service.ts
 * Register a synth track mapping only if no mapping exists yet.
 * This prevents overwriting sample track mappings with synth track mappings.
 */
export function registerTrackIdMappingIfNeeded(engineTrackId: string, dbUuid: string): void {
  const existing = synthTrackIdToDbUuid.get(engineTrackId);
  if (existing && existing !== dbUuid) {
    console.log(`[IPC] registerTrackIdMappingIfNeeded: UPDATING stale mapping for "${engineTrackId}": "${existing}" → "${dbUuid}"`);
  }
  registerTrackIdMapping(engineTrackId, dbUuid);
}

/**
 * @deprecated Debug function for deprecated maps
 * Debug: dump current track ID mappings
 */
export function dumpTrackIdMappings(): void {
  console.log('[IPC] === Track ID Mappings (DEPRECATED) ===');
  console.log(`[IPC] Synth tracks (${synthTrackIdToDbUuid.size}):`);
  synthTrackIdToDbUuid.forEach((dbUuid, engineId) => {
    console.log(`[IPC]   ${engineId} → ${dbUuid}`);
  });
  console.log(`[IPC] Sample tracks (${sampleTrackIdToDbUuid.size}):`);
  sampleTrackIdToDbUuid.forEach((dbUuid, engineId) => {
    console.log(`[IPC]   ${engineId} → ${dbUuid}`);
  });
  console.log('[IPC] === End Mappings ===');
}

/**
 * Resolve a track identifier to an engine track ID.
 *
 * PRINCIPLE: Track names are for display only. All engine operations use engine_track_id.
 *
 * S-591C (D-879): this looked the id up in the music DB (`tracks` / `audio_tracks` / `sample_tracks`, then a self-heal
 * against the live engine list). getDatabase() threw once the DB was retired (D-672) and the throw was caught, so it
 * always answered the id it was given; it still does, with no DB read.
 *
 * @param trackId - An already-resolved engine track ID (or any id, passed through)
 * @returns The id to use with engine.setTrackMute/setSolo/etc.
 */
export async function resolveTrackIdToEngineId(trackId: string): Promise<string> {
  return trackId;
}
