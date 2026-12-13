/**
 * Content Hash Service
 *
 * Computes SHA256 hashes of scene/transition content to detect when
 * pre-rendered audio needs to be regenerated.
 *
 * Design: the hash describes the *content* that drives the render, not the
 * *identity* of the source. All volatile identifiers (engine track IDs, DB
 * UUIDs that get remapped on .sasproj import) are excluded. Only values that
 * round-trip identically through export/import are hashed — this is what lets
 * a render stay "fresh" across save/close/reopen and .sasproj import.
 *
 * Hash inputs (per source):
 * - BPM and length (bars) — project-level
 * - Time signature — ONLY when supplied and ≠ '4/4'. A 4/4 (or unstated)
 *   scene hashes BYTE-IDENTICALLY to the pre-meter schema, so no existing
 *   render is invalidated by the meter feature (deliberately NO
 *   HASH_SCHEMA_VERSION bump; a 3/4→4/4 change re-converges to the old hash).
 * - Per engine track: role, plugin type, volume, pan (DB-authoritative),
 *   preset_state hash, instrument id + name, MIDI content (`midi_data` —
 *   `midi_hash` is a DEAD column that nothing writes), and the panel-persisted
 *   sound digest (drum sample / sampler zones — track-sound-recipe.ts)
 * - Per sample track: samples.md5_hash (file content), volume, pan, sound digest
 * - Per audio track: file_name (stable across import), volume, sound digest
 *   (recorder/loops trim: cue points, trim window, offset)
 *
 * Tracks are sorted by a content-derived key (not by ID) so that reordering
 * at the engine level does not invalidate renders.
 */

import * as crypto from 'crypto';
import { getSharedEngine } from '../../audio-engine/engine-client';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';
import { projectBindingService } from '../../music-engine/services/project-binding-service';

// The record shapes below came from the retired music DB's type module (#591); only this file names them.
/**
 * Render source type
 * Migration 029: Render caching for performance deck
 */
export type RenderSourceType = 'scene' | 'transition';

// Bump this when the hash schema changes. The version is also prefixed onto
// the returned hash string (e.g. "v2:abcd…") so the staleness check can tell
// a version mismatch apart from a genuine content change and migrate silently
// instead of marking every render stale after an upgrade.
const HASH_SCHEMA_VERSION = 2;
export const CURRENT_HASH_PREFIX = `v${HASH_SCHEMA_VERSION}:`;

/**
 * Returns true if `storedHash` was produced by the current hash schema.
 * Pre-v2 hashes have no prefix; callers use this to distinguish a
 * post-upgrade version mismatch from a real content change.
 */
export function isCurrentSchemaHash(storedHash: string | null | undefined): boolean {
  return !!storedHash && storedHash.startsWith(CURRENT_HASH_PREFIX);
}

/**
 * Engine (MIDI / synth) track data for hashing.
 *
 * No `id` field: legacy engine track IDs are regenerated on every
 * `.sasproj` import, and DB `tracks.id` UUIDs are also remapped. Instead we
 * sort tracks by a composite content key so reordering doesn't change the
 * hash. Pulled from the `tracks` table, which is the source of truth for
 * everything that survives export/import.
 */
interface EngineTrackHashData {
  role: string | null;
  pluginType: string | null;
  volume: number | null;
  pan: number | null;
  presetStateHash?: string;
  midiHash?: string;
  /**
   * Alt-group membership as `<groupId>:<order>:<userMuted>` — present ONLY
   * for grouped tracks (Migration 080), so an ungrouped scene hashes exactly
   * as it did before the feature (JSON.stringify omits undefined) and every
   * existing cached render stays valid.
   *
   * It MUST participate for grouped tracks: a scene render bakes only one
   * member per group (see alt-track-render-filter), so regrouping, reordering
   * members, or user-muting the member that was baked all change the audio
   * while leaving every other hash input untouched.
   */
  altGroup?: string;
  /**
   * Instrument identity + panel-persisted sound — the inputs that live
   * OUTSIDE the `tracks` row (see track-sound-recipe.ts). Without these a
   * drum-sample swap changed nothing hashable (`plugin_type`, `preset_state`
   * and `midi_hash` all stay put) and the scene replayed its old render.
   *
   * Conditional-append, like `altGroup`: a track with no instrument id, no
   * instrument name and no per-track panel data hashes byte-identically to
   * the pre-fix schema, so no existing render is invalidated by their
   * arrival. Sampler tracks DO re-hash once — those are exactly the renders
   * that could be wrong.
   */
  instrument?: string;
  instrumentName?: string;
  soundHash?: string;
  /**
   * Digest of `tracks.midi_data` - the actual notes. `midiHash` above reads
   * `tracks.midi_hash`, which NOTHING in the app writes (NULL on every real
   * track), so before this field a MIDI edit did not invalidate the scene
   * render at all. Conditional-append: a track with no notes is unaffected.
   */
  midiDataHash?: string;
}

/**
 * Sample track data for hashing. Keyed on the sample's md5 (stable across
 * import, since dedup happens on md5). DB UUIDs for sample tracks and
 * referenced sample rows are NOT used — they are remapped on import.
 */
interface SampleTrackHashData {
  md5Hash: string;
  volume: number | null;
  pan: number | null;
  /** Panel-persisted per-track sound (conditional-append — see above). */
  soundHash?: string;
}

/**
 * Audio track data for hashing. Keyed on `file_name` (stable across import;
 * raw/processed paths are rewritten when files are copied into the new
 * project folder).
 */
interface AudioTrackHashData {
  fileName: string | null;
  volume: number | null;
  /**
   * Panel-persisted per-track sound (conditional-append). For audio tracks
   * this carries the recorder/loops trim: `cue_points`, `trim_window`,
   * `offset_samples` — all of which change what the render contains while
   * `file_name` stays put.
   */
  soundHash?: string;
}

/**
 * Content data used for hashing.
 *
 * `sceneId`/`transitionId` are intentionally NOT hashed — the `renders` row
 * is already keyed by source_id, so including identity here would only
 * couple the hash to volatile UUIDs without adding content information.
 */
interface SceneHashData {
  bpm: number;
  bars: number;
  /**
   * Present ONLY when the scene's meter is stated and ≠ '4/4'. Never set for
   * 4/4 — its absence is what keeps 4/4 hashes byte-identical to the
   * pre-meter schema (see module header).
   */
  timeSignature?: string;
  normalizationVersion: number;
  engineTracks: EngineTrackHashData[];
  sampleTracks: SampleTrackHashData[];
  audioTracks: AudioTrackHashData[];
}

interface TransitionHashData {
  bpm: number;
  bars: number;
  /** Same non-4/4-only rule as SceneHashData.timeSignature. */
  timeSignature?: string;
  normalizationVersion: number;
  engineTracks: EngineTrackHashData[];
  sampleTracks: SampleTrackHashData[];
  audioTracks: AudioTrackHashData[];
}

/**
 * Result of a content hash computation
 */
export interface ContentHashResult {
  success: boolean;
  hash?: string;
  error?: string;
  data?: SceneHashData | TransitionHashData;
}

/**
 * Compute the content hash for a scene.
 *
 * See the module header for the full list of hashed fields and the
 * stability rationale (survives `.sasproj` import).
 *
 * @param sceneId - Engine scene ID (legacy engine folder ID)
 * @param bpm - Current project BPM
 * @param bars - Scene length in bars
 * @param timeSignature - Scene meter ("N/D"). Omitted or '4/4' → contributes
 *                        NOTHING to the hash (byte-identical to pre-meter).
 */
export async function computeSceneContentHash(
  sceneId: string,
  _bpm: number,
  _bars: number,
  _timeSignature?: string
): Promise<ContentHashResult> {
  try {
    const engine = await getSharedEngine();

    const projectId = projectBindingService.getCurrentProject()?.id;
    if (!projectId) {
      return { success: false, error: 'No project bound — cannot compute hash' };
    }

    // Resolve the engine scene ID → DB scene UUID so we can query the DB
    // scoped by scene. The caller passes the engine scene ID because that is
    // what other engine APIs (render, play) require — but the hash reads from
    // DB tables keyed by DB UUID.
    const sceneResult = await engine.getSceneInfo(sceneId);
    if (!sceneResult.ok || !sceneResult.data) {
      return {
        success: false,
        error: `Failed to get scene info: ${sceneResult.error || 'Scene not found'}`,
      };
    }

    // Resolve engine folder ID → DB scene UUID. `sample_tracks.scene_id` and
    // `audio_tracks.scene_id` reference the DB UUID (loop_sections.id); the
    // engine folder ID is a separate value.
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('scene hash: the scene row');
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Compute the content hash for a transition.
 *
 * @param transitionSceneId - Engine scene ID (format: `transition-{uuid}`)
 * @param bpm - Current project BPM
 * @param bars - Transition length in bars
 * @param timeSignature - Transition meter ("N/D" — the TARGET scene's).
 *                        Omitted or '4/4' → contributes nothing to the hash.
 */
export async function computeTransitionContentHash(
  transitionSceneId: string,
  bpm: number,
  bars: number,
  timeSignature?: string
): Promise<ContentHashResult> {
  try {
    const engine = await getSharedEngine();

    const projectId = projectBindingService.getCurrentProject()?.id;
    if (!projectId) {
      return { success: false, error: 'No project bound — cannot compute hash' };
    }

    const sceneResult = await engine.getSceneInfo(transitionSceneId);
    if (!sceneResult.ok || !sceneResult.data) {
      return {
        success: false,
        error: `Failed to get transition scene info: ${sceneResult.error || 'Scene not found'}`,
      };
    }
    const engineTrackIds = sceneResult.data.trackIds;

    // Engine format: "transition-{uuid}" -> DB format: "{uuid}"
    const dbTransitionId = transitionSceneId.startsWith('transition-')
      ? transitionSceneId.slice('transition-'.length)
      : transitionSceneId;

    const hashData = await buildHashDataFromEngineTracks({
      projectId,
      engineTrackIds,
      transitionFilter: { dbTransitionId },
      bpm,
      bars,
      timeSignature,
    });

    const hash = CURRENT_HASH_PREFIX + hashObject(hashData);

    console.log(
      `[ContentHashService] Computed hash for transition ${transitionSceneId}: ` +
        `${hashData.engineTracks.length} engine tracks, ` +
        `${hashData.sampleTracks.length} sample tracks, ` +
        `${hashData.audioTracks.length} audio tracks`
    );

    return { success: true, hash, data: hashData };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Shared hash builder used by both scene and transition entrypoints.
 *
 * Reads all hash inputs from the DB (authoritative for export/import)
 * rather than from the engine, so values round-trip identically through
 * save/close/reopen.
 */
async function buildHashDataFromEngineTracks(_args: {
  projectId: string;
  engineTrackIds: string[];
  sceneFilter?: { dbSceneId: string };
  transitionFilter?: { dbTransitionId: string };
  bpm: number;
  bars: number;
  timeSignature?: string;
}): Promise<SceneHashData | TransitionHashData> {
  // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
  throw new LegacyDatabaseRetiredError('hash data: the track rows');
}

/**
 * Compute content hash for a source (scene or transition)
 *
 * Convenience function that dispatches to the appropriate hash function
 * based on source type.
 *
 * @param sourceId - Scene or transition ID
 * @param sourceType - 'scene' or 'transition'
 * @param bpm - Current project BPM
 * @param bars - Length in bars
 * @param timeSignature - Meter ("N/D"); omitted or '4/4' → hash unchanged
 * @returns Hash result
 */
export async function computeContentHash(
  sourceId: string,
  sourceType: RenderSourceType,
  bpm: number,
  bars: number,
  timeSignature?: string
): Promise<ContentHashResult> {
  if (sourceType === 'scene') {
    return computeSceneContentHash(sourceId, bpm, bars, timeSignature);
  } else {
    return computeTransitionContentHash(sourceId, bpm, bars, timeSignature);
  }
}

/**
 * Check if a source's content has changed compared to a stored hash
 *
 * @param sourceId - Scene or transition ID
 * @param sourceType - 'scene' or 'transition'
 * @param storedHash - Previously computed hash to compare against
 * @param bpm - Current project BPM
 * @param bars - Length in bars
 * @param timeSignature - Meter ("N/D"); omitted or '4/4' → hash unchanged
 * @returns true if content has changed (hash is different)
 */
export async function hasContentChanged(
  sourceId: string,
  sourceType: RenderSourceType,
  storedHash: string,
  bpm: number,
  bars: number,
  timeSignature?: string
): Promise<boolean> {
  const result = await computeContentHash(sourceId, sourceType, bpm, bars, timeSignature);

  if (!result.success || !result.hash) {
    // If we can't compute the hash, assume content has changed
    console.warn(
      `[ContentHashService] Could not compute hash for ${sourceType} ${sourceId}: ${result.error}`
    );
    return true;
  }

  return result.hash !== storedHash;
}

/**
 * Hash a string using SHA256
 */
function hashString(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

/**
 * Hash an object by serializing to JSON and hashing
 *
 * Uses deterministic JSON serialization (sorted keys at all levels) to ensure
 * consistent hashing regardless of property order.
 */
function hashObject(obj: unknown): string {
  // Use a replacer function that sorts keys at each level of the object
  const json = JSON.stringify(obj, (key: string, value: unknown) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      // For objects, return a new object with sorted keys
      const sortedObj: Record<string, unknown> = {};
      const sortedKeys = Object.keys(value as Record<string, unknown>).sort();
      for (const k of sortedKeys) {
        sortedObj[k] = (value as Record<string, unknown>)[k];
      }
      return sortedObj;
    }
    return value;
  });
  return hashString(json);
}

/**
 * ContentHashService class for dependency injection and testing
 */
export class ContentHashService {
  /**
   * Compute hash for a scene
   */
  async computeSceneHash(
    sceneId: string,
    bpm: number,
    bars: number,
    timeSignature?: string
  ): Promise<ContentHashResult> {
    return computeSceneContentHash(sceneId, bpm, bars, timeSignature);
  }

  /**
   * Compute hash for a transition
   */
  async computeTransitionHash(
    transitionSceneId: string,
    bpm: number,
    bars: number,
    timeSignature?: string
  ): Promise<ContentHashResult> {
    return computeTransitionContentHash(transitionSceneId, bpm, bars, timeSignature);
  }

  /**
   * Compute hash for any source type
   */
  async computeHash(
    sourceId: string,
    sourceType: RenderSourceType,
    bpm: number,
    bars: number,
    timeSignature?: string
  ): Promise<ContentHashResult> {
    return computeContentHash(sourceId, sourceType, bpm, bars, timeSignature);
  }

  /**
   * Check if content has changed
   */
  async hasChanged(
    sourceId: string,
    sourceType: RenderSourceType,
    storedHash: string,
    bpm: number,
    bars: number,
    timeSignature?: string
  ): Promise<boolean> {
    return hasContentChanged(sourceId, sourceType, storedHash, bpm, bars, timeSignature);
  }
}

// Singleton instance
let contentHashService: ContentHashService | null = null;

/**
 * Get the singleton ContentHashService instance
 */
export function getContentHashService(): ContentHashService {
  if (!contentHashService) {
    contentHashService = new ContentHashService();
  }
  return contentHashService;
}

/**
 * Reset the singleton (for testing)
 */
export function resetContentHashService(): void {
  contentHashService = null;
}

export default ContentHashService;
