/**
 * Shared Track Service
 *
 * Extracted from tool handlers so both IPC (UI) and tools (CLI/MCP) share
 * the same DB + engine persistence path for track creation and MIDI storage.
 */

import { getSharedEngine } from '../../audio-engine/engine-client';
import { projectBindingService } from '../../music-engine/services/project-binding-service';
import { atomicBirthEnabled, birthTrack } from './atomic-track-birth';
import { getTrackPoolService } from './track-pool-service';
import type { OperationResult } from '../../shared/types/tool-registry.types';
import { v4 as uuidv4 } from 'uuid';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';

/**
 * Build a display name suffix that's collision-resistant across the project.
 *
 * History: we used to derive the suffix from the first 4 hex chars of
 * the legacy engine's `itemID` (`trackId.substring(0,4)`), which is only 65k possible
 * values AND biased toward sequential integers, so copy/create flows were
 * producing `sas-1046`, `sas-1057`, `sas-1067` — and with engine id reuse
 * after a corrupt-file load, two tracks could end up with identical display
 * names. Combined with the old dedup-by-name in saveTrackToDatabase that
 * silently corrupted the DB. Now we derive the suffix from a fresh UUID.
 */
function makeSasTrackNameSuffix(): string {
  return uuidv4().replace(/-/g, '').substring(0, 8);
}

export interface CreateTrackParams {
  name: string;
  role?: string;
  sceneId?: string;        // DB scene UUID
  engineSceneId?: string;  // Engine scene ID (will look up DB UUID if sceneId not provided)
  suppressScannerNotify?: boolean; // Skip scanner:complete emission (used during bulk-add)
  contentType?: string;    // Track content type (e.g. 'midi', 'audio')
  pluginId?: string;       // Plugin that owns this track
  prompt?: string;         // Generation prompt (e.g. from bulk-add compose)
  trackIndex?: number;     // Explicit display-order slot. When omitted, MAX(track_index)+1 within the scene.
}

export interface CreateTrackResult {
  trackId: string;
  engineTrackId: string;
  trackName: string;
  fromPool: boolean;
}

/**
 * Create a track in the engine AND persist to DB.
 *
 * Handles pool track claiming, auto-naming, scene assignment, and DB persistence.
 * DB failure does NOT fail the operation — engine track is still usable.
 */
export async function createTrackWithEngine(
  params: CreateTrackParams
): Promise<CreateTrackResult> {
  const engine = await getSharedEngine();
  const { role } = params;
  let finalName = params.name.trim();
  let isGeneric = !finalName || /^(New Track|Track|Untitled)(\s+\d+)?$/i.test(finalName);

  // Resolve engine sceneId for engine operations
  let engineSceneId = params.engineSceneId || undefined;

  // If no engineSceneId provided, resolve from the active scene in the
  // current project. Use resolveLiveEngineId so a stale cached
  // engine_item_id (the legacy engine reassigns numeric ids on each reload) falls
  // back to the name-match join (engine.name = DB UUID).
  if (!engineSceneId) {
    try {
      const project = projectBindingService.getCurrentProject();
      if (project?.activeSceneId) {
        const { resolveLiveEngineId } = await import('./engine-id-migration-service');
        const resolved = await resolveLiveEngineId(
          project.activeSceneId,
          'loop_sections',
          engine.getSceneList(),
        );
        if (resolved) {
          engineSceneId = resolved;
          console.log(`[TrackService] Resolved active scene: DB=${project.activeSceneId} → engine=${engineSceneId}`);
        }
      }
    } catch (e) {
      console.warn('[TrackService] Failed to resolve active scene engineSceneId:', e);
    }
  }

  // Resolve DB sceneId: if only engineSceneId provided, look up the DB UUID.
  // engine_item_id is a sequential ID in the legacy engine and is reused across projects,
  // so the lookup MUST be project-scoped — otherwise an old project's scene
  // with the same engine_item_id wins (rowid-order tie-break in SQLite) and
  // tracks get persisted against the wrong scene. dbSceneIdFromAnyId enforces
  // the scoping.
  let dbSceneId = params.sceneId || undefined;
  if (!dbSceneId && engineSceneId) {
    try {
      const projectId = projectBindingService.getCurrentProject()?.id;
      if (projectId) {
        const { dbSceneIdFromAnyId } = await import('./scene-service');
        dbSceneId = dbSceneIdFromAnyId(engineSceneId, projectId) ?? undefined;
        if (!dbSceneId) {
          // S-107: the cached engine_item_id is stale / NULL — join on the LIVE engine scene
          // (its name is the scene's DB UUID), still scoped to this project.
          const scenes = await engine.getSceneList();
          const live = scenes.ok ? scenes.data?.find((s: { id: string; name: string }): boolean => s.id === engineSceneId) : undefined;
          if (live) dbSceneId = dbSceneIdFromAnyId(live.name, projectId) ?? undefined;
        }
      }
    } catch (e) {
      console.warn('[TrackService] Failed to resolve DB sceneId from engineSceneId:', e);
    }
  }

  // Acquire step shared by both orderings: claim a pool track (stamping it
  // with the DB UUID) or create a fresh engine track (stamped at birth via
  // the appTrackId param). Sets `fromPool` / may update `finalName`.
  let fromPool = false;
  const acquireEngineTrack = async (dbTrackId: string | null): Promise<string> => {
    // Try claiming a pre-allocated track from the pool when a role is provided
    if (role) {
      const poolService = getTrackPoolService();
      const poolTrack = await poolService.claimTrack();
      if (poolTrack) {
        const claimedId = poolTrack.engineTrackId;
        fromPool = true;
        if (isGeneric) {
          finalName = `sas-${makeSasTrackNameSuffix()}`;
        }
        // Stamp identity FIRST: a claimed pool track has no sasTrackId, and
        // every later step can fail — the stamp is what keeps a half-claimed
        // track identifiable (docs/atomic-track-birth.md).
        if (dbTrackId) {
          const stamp = await engine.setTrackAppId(claimedId, dbTrackId);
          if (!stamp.ok) {
            console.warn(`[TrackService] Failed to stamp sasTrackId on pool track ${claimedId}: ${stamp.error}`);
          }
        }
        await engine.setTrackName(claimedId, finalName);
        await engine.setTrackMute(claimedId, false);

        if (engineSceneId) {
          const addResult = await engine.addTrackToScene(claimedId, engineSceneId);
          if (!addResult.ok) {
            console.error(`[TrackService] CRITICAL: Failed to move pool track ${claimedId} into scene ${engineSceneId}: ${addResult.error}`);
            await engine.deleteTrack(claimedId);
            throw new Error(`Pool track could not be assigned to scene: ${addResult.error || 'addTrackToScene failed'}`);
          }
          console.log(`[TrackService] Claimed pool track ${claimedId} as "${finalName}" and moved to scene ${engineSceneId}`);
        } else {
          console.log(`[TrackService] Claimed pool track ${claimedId} as "${finalName}" (no sceneId — stays at ROOT)`);
        }
        return claimedId;
      }
    }

    // Fall through: create track normally (pool empty or no role)
    if (!engineSceneId) {
      throw new Error('Failed to create track: engineSceneId is required — every track must belong to a scene');
    }
    const createResult = dbTrackId
      ? await engine.createTrack(isGeneric ? '' : finalName, undefined, engineSceneId, dbTrackId)
      : await engine.createTrack(isGeneric ? '' : finalName, undefined, engineSceneId);
    if (!createResult.ok) {
      throw new Error(`Failed to create track: ${createResult.error || 'unknown'}`);
    }
    const createdId = createResult.data as string;

    if (isGeneric && createdId) {
      finalName = `sas-${makeSasTrackNameSuffix()}`;
      await engine.setTrackName(createdId, finalName);
    } else if (!finalName && createdId) {
      finalName = `Track-${makeSasTrackNameSuffix()}`;
      await engine.setTrackName(createdId, finalName);
    }
    return createdId;
  };

  /** Post-persist wiring shared by both orderings (mapping + renderer notify). */
  const registerMappingAndNotify = async (
    engineTrackId: string,
    dbTrackId: string | null
  ): Promise<void> => {
    if (dbTrackId) {
      try {
        const { registerTrackIdMapping } = await import('../ipc');
        registerTrackIdMapping(engineTrackId, dbTrackId);
        console.log(`[TrackService] Registered engine→DB mapping: ${engineTrackId} → ${dbTrackId}`);
      } catch (mappingErr) {
        console.warn('[TrackService] Failed to register track ID mapping:', mappingErr);
      }
    }
    if (!params.suppressScannerNotify) {
      try {
        const { BrowserWindow } = await import('electron');
        for (const win of BrowserWindow.getAllWindows()) {
          if (!win.isDestroyed()) {
            win.webContents.send('scanner:complete', { orphanedTracks: [] });
          }
        }
        console.log('[TrackService] Sent scanner:complete to renderer for track reload');
      } catch (notifyErr) {
        console.warn('[TrackService] Failed to notify renderer:', notifyErr);
      }
    }
  };

  if (atomicBirthEnabled()) {
    // DB-first birth saga (docs/atomic-track-birth.md). NOTE the intentional
    // behavior change vs legacy: with no bound project, creation now REFUSES
    // loudly instead of minting an unidentifiable engine-only (ghost) track.
    const projectId = projectBindingService.getCurrentProject()?.id ?? '';
    // Pre-resolve auto-generated names so the DB row and the engine track get
    // the SAME name (acquire must not re-generate — clear the generic flag).
    if (isGeneric) {
      finalName = `sas-${makeSasTrackNameSuffix()}`;
      isGeneric = false;
    } else if (!finalName) {
      finalName = `Track-${makeSasTrackNameSuffix()}`;
    }
    const nameForRow = finalName;
    const birth = await birthTrack({
      projectId,
      name: nameForRow,
      dbSceneId: dbSceneId ?? null,
      role: role || null,
      prompt: params.prompt || undefined,
      contentType: params.contentType || null,
      pluginId: params.pluginId || null,
      trackIndex: params.trackIndex,
      acquireEngineTrack: async (dbTrackId: string): Promise<string> => acquireEngineTrack(dbTrackId),
    });
    await registerMappingAndNotify(birth.engineTrackId, birth.dbTrackId);
    return {
      trackId: birth.engineTrackId,
      engineTrackId: birth.engineTrackId,
      trackName: finalName,
      fromPool,
    };
  }

  // ------------------------------------------------------------------
  // Legacy engine-first ordering (SAS_ATOMIC_TRACK_CREATE=0 kill switch).
  // KNOWN FLAW: the DB persist below is non-fatal, so a persist failure
  // leaves an audible engine track with no row — a ghost.
  // ------------------------------------------------------------------
  const trackId = await acquireEngineTrack(null);

  // Resolve track_index for stable display order. Callers (bulk-add, compose)
  // can pass an explicit slot; otherwise we append after the scene's current
  // max. Without this, ordering falls back to SQLite rowid (insert-completion
  // order), which shuffles under parallel generation.
  const resolvedTrackIndex = params.trackIndex;
  if (resolvedTrackIndex === undefined) {
    try {
      // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
      throw new LegacyDatabaseRetiredError('track-service: the music DB rows');
    } catch (e) {
      console.warn('[TrackService] Failed to compute next track_index, leaving unset:', e);
    }
  }

  // Persist to DB (non-fatal)
  try {
    // The row went to the retired music DB (D-672) through the binding service, which binds no project and saved
    // nothing; the read-back below refuses.
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('track-service: the music DB rows');
  } catch (e) {
    console.warn(`[TrackService] DB persistence failed for track "${finalName}":`, e);
  }

  return {
    trackId,
    engineTrackId: trackId,
    trackName: finalName,
    fromPool,
  };
}

/**
 * Reserve a track_index slot immediately after `sourceEngineTrackId` within
 * its scene, shifting any subsequent rows up by one. Returns the reserved
 * index (and scene ids for the caller). The caller is expected to create a
 * new track with that `trackIndex`.
 *
 * Returns null if the source row cannot be resolved (stale engine id, no
 * current project, etc.) — the caller falls back to append-at-end via the
 * default MAX+1 path.
 */
export function reserveTrackIndexAfter(
  _sourceEngineTrackId: string
): { trackIndex: number; sceneId: string | null } | null {
  try {
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('track-service: the music DB rows');
  } catch (e) {
    // Defensive: any DB failure (stale mock, schema mismatch, etc.) falls
    // back to null and lets the caller use append-at-end behavior rather
    // than aborting the whole clone operation.
    console.warn('[TrackService] reserveTrackIndexAfter failed, falling back to append:', e);
    return null;
  }
}

/**
 * Persist MIDI generation results to the DB for a given engine track.
 * Looks up the DB track by engine_track_id, then delegates to persistMidiAndPreset.
 *
 * DB failure is non-fatal — logged but does not throw.
 */
export async function saveTrackMidiToDb(
  engineTrackId: string,
  _midiResult: OperationResult,
  _role: string
): Promise<void> {
  try {
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('track-service: the music DB rows');
  } catch (e) {
    console.warn(`[TrackService] Failed to persist MIDI to DB for track ${engineTrackId}:`, e);
  }
}
