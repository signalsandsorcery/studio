/**
 * Shared Scene Service
 *
 * Extracted from IPC handlers so both IPC (UI) and tools (CLI/MCP) share
 * the same DB + engine persistence path.
 */

import { projectBindingService } from '../../music-engine/services/project-binding-service';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';
import {
  ALLOWED_TIME_SIGNATURES,
  isAllowedTimeSignature,
} from '../../shared/utils/time-signature';
import { getPlaybackRuleEngine } from './playback-rule-engine';
import type { DeckId } from '../../shared/types/deck.types';

// The record shapes below came from the retired music DB's type module (#591); only this file names them.
/**
 * Scene type discriminator (Migration 073).
 * 'scene' = an ordinary scene; 'transition' = a transition/bridge scene that
 * bridges transition_from_scene_id → transition_to_scene_id.
 */
export type SceneType = 'scene' | 'transition';

/**
 * Helper type for scene (loop section) with parsed fields
 * Migration 005: Multi-scene support
 * Migration 024: Generation status tracking
 * Migration 030: Engine item ID for stable references
 * Migration 037: Genre field
 * Migration 038: Extraction audit columns
 */
export interface DbScene {
  id: string;
  projectId: string;
  name: string;
  displayName: string | null; // Migration 017: User-editable display name
  position: number;
  startBar: number;
  lengthBars: number;
  chordProgressionId: string | null;
  color: string;
  engineFolderId: string | null; // Migration 033: renamed from reaperFolderGuid
  collapsed: boolean;
  // Migration 024: Generation status tracking
  generationStatus: 'success' | 'failed' | 'in_progress' | null;
  generationError: string | null;
  generationAttemptedAt: string | null;
  generationCompletedAt: string | null;
  // Migration 030: Engine item ID for stable references
  engineItemId: string | null; // The legacy engine's stable itemID
  // Migration 037: Genre field
  genre: string | null; // Genre extracted from contract prompt
  // Migration 038: Extraction audit columns
  extractedKey: string | null; // Raw LLM key response (e.g., "G major")
  extractedProgression: string | null; // Raw LLM progression response (e.g., "I7-IV7-V7-I7")
  extractedBpm: string | null; // Raw LLM BPM response (e.g., "72")
  // Migration 043: Contract prompt
  contractPrompt: string | null; // Original user prompt text (e.g., "slow dark jazz")
  // Migration 073: Transition-as-scene
  sceneType: SceneType; // 'scene' | 'transition'
  transitionFromSceneId: string | null; // transition source scene (DB UUID)
  transitionToSceneId: string | null; // transition target scene (DB UUID)
  // Migration 078: Per-scene time signature ("N/D", e.g. '4/4', '3/4', '6/8')
  timeSignature: string;
  createdAt: string;
}

export interface CreateSceneResult {
  dbScene: DbScene;
  engineSceneId: string;
}

export interface DeleteSceneResult {
  success: boolean;
  newActiveSceneId: string | null;
}

/**
 * Create a scene in both DB and engine, link via engine_item_id,
 * and assign to loop-a deck.
 *
 * DB failure does NOT fail the operation — engine scene is still usable.
 *
 * `opts.timeSignature` (Migration 078): optional "N/D" meter for the new
 * scene. When omitted, createScene INHERITS the active scene's meter
 * (empty project → '4/4'). When provided and it DIFFERS from the inherited
 * value, it is applied after creation via setSceneTimeSignature — the same
 * apply-after-create shape scene_create uses for barLength. The scene is
 * still track-free at that point, so the has_tracks gate never trips;
 * failures are non-fatal (warn + keep the inherited meter).
 */
export async function createSceneWithEngine(
  _name: string,
  _color?: string,
  _opts?: { timeSignature?: string }
): Promise<CreateSceneResult> {
  // The scene row was the retired music DB's (D-672): the binding service binds no project, so its createScene
  // answered null and this refused before touching the engine (a core project creates scenes through the core).
  throw new Error('Failed to create scene in database (no project bound?)');
}

export async function deleteSceneWithEngine(
  sceneId: string
): Promise<DeleteSceneResult> {
  // 1. Stop any deck that has this scene as active content
  const ruleEngine = getPlaybackRuleEngine();
  for (const deckId of ['loop-a', 'loop-b'] as DeckId[]) {
    const activeContent = ruleEngine.getActiveContent(deckId);
    if (activeContent?.contentId === sceneId) {
      console.log(`[SceneService] Scene ${sceneId} is active on ${deckId}, stopping deck`);
      await ruleEngine.stopDeck(deckId);
      ruleEngine.clearActiveContent(deckId);
    }
  }

  // 2. Snapshot for undo, then delete from DB. withUndo captures the scene
  //    subtree BEFORE deleting and only records an undo entry if the delete
  //    actually happened — deleteScene returns false on the last-scene guard,
  //    which aborts the snapshot so the stack isn't polluted.
  // 2. The scene row was the retired music DB's (D-672): the binding service binds no project, so its deleteScene
  //    answered false (withUndo recorded nothing) and no new active scene was read.
  return { success: false, newActiveSceneId: null };
}

export interface DuplicateSceneResult {
  dbScene: {
    id: string;
    name: string;
    displayName: string | null;
    position: number;
  };
  engineSceneId: string | null;
  tracksCopied: number;
  sampleTracksCopied: number;
  audioTracksCopied: number;
}

/**
 * Duplicate a scene: clone it in the engine, then create independent DB records
 * (new scene, chord progression, tracks, sample tracks, audio tracks) that mirror
 * the source but with fresh UUIDs and mapped engine IDs.
 *
 * Non-fatal steps (deck assignment, active scene switch) don't fail the operation.
 */
/**
 * Rewrite a panel-bus marker (`bus:<pluginId>:<sceneId>`) to point at a new
 * scene. The pluginId segment can contain anything except a trailing
 * `:<sceneId>` — we cut at the LAST colon rather than splitting. Returns null
 * for strings that aren't panel-bus markers.
 */
export function restampedPanelBusId(panelBusId: string, newSceneId: string): string | null {
  if (!panelBusId.startsWith('bus:')) return null;
  const lastColon = panelBusId.lastIndexOf(':');
  if (lastColon <= 'bus:'.length - 1) return null;
  const pluginId = panelBusId.slice('bus:'.length, lastColon);
  if (!pluginId) return null;
  return `bus:${pluginId}:${newSceneId}`;
}

export async function duplicateSceneWithEngine(
  sourceSceneId: string
): Promise<DuplicateSceneResult> {
  // The rows were the retired music DB's (D-672): its read refused here.
  throw new LegacyDatabaseRetiredError(`duplicate scene: ${sourceSceneId}`);
}

// ============================================================================
// Per-scene bar length helpers (Phase 5+)
//
// Shared by the IPC handlers (scene:getBars, scene:setBars) and the tools
// (scene_get_bars, scene_set_bars). Single source of truth for the rules:
//   - bars must be in {2, 4, 8} (matches Migration 059 trigger)
//   - cannot change bars on a scene that already has tracks (chord grid
//     would mismatch)
//   - drop the cached chord_progressions row when bar count actually
//     changes, so the next contract regen reshapes correctly
// ============================================================================

export interface GetSceneBarsResult {
  success: boolean;
  bars?: number;
  error?: string;
}

export interface SetSceneBarsResult {
  success: boolean;
  bars?: number;
  chordProgressionCleared?: boolean;
  error?: string;
  /**
   * Structured failure category so callers branch on the cause without
   * string-matching `error` (brittle, and forbidden by convention).
   */
  reason?: 'no_project' | 'unsupported_bars' | 'has_tracks' | 'not_found';
}

const ALLOWED_BARS: ReadonlySet<number> = new Set([2, 4, 8, 16]);

/** Allowed bar lengths for a scene. Mirrors Migration 061's CHECK trigger. */
export const ALLOWED_SCENE_BARS: readonly number[] = [2, 4, 8, 16];

/**
 * Count a scene's content rows across ALL THREE track tables: tracks,
 * audio_tracks, AND sample_tracks. This is the shared "is the contract
 * locked?" predicate for setSceneBars / setSceneTimeSignature / the
 * set_musical_context lock gate.
 *
 * sample_tracks is a DELIBERATE extension over the original setSceneBars
 * check (which only counted tracks + audio_tracks): the loops panel persists
 * sample fits sized to the scene's bar grid, so a sample-only scene is just
 * as locked as a synth-only one.
 *
 * Every query is project-scoped (`AND project_id = ?`) — scene ids are reused
 * across projects (CRITICAL repo rule).
 */
export function countSceneContent(
  db: import('better-sqlite3').Database,
  dbSceneId: string,
  projectId: string
): number {
  const trackCount = db
    .prepare('SELECT COUNT(*) as n FROM tracks WHERE scene_id = ? AND project_id = ?')
    .get(dbSceneId, projectId) as { n: number };
  const audioCount = db
    .prepare('SELECT COUNT(*) as n FROM audio_tracks WHERE scene_id = ? AND project_id = ?')
    .get(dbSceneId, projectId) as { n: number };
  const sampleCount = db
    .prepare('SELECT COUNT(*) as n FROM sample_tracks WHERE scene_id = ? AND project_id = ?')
    .get(dbSceneId, projectId) as { n: number };
  return (trackCount?.n ?? 0) + (audioCount?.n ?? 0) + (sampleCount?.n ?? 0);
}

/**
 * Resolve a scene selector (engine sceneId OR DB UUID) to the DB UUID
 * (loop_sections.id). Used by tools to translate the engine-facing IDs
 * returned by findSceneBySelector into the DB-facing IDs that get/setSceneBars
 * expect.
 */
export function dbSceneIdFromAnyId(anyId: string, projectId: string): string | null {
  // The rows were the retired music DB's (D-672): its read refused here.
  throw new LegacyDatabaseRetiredError(`scene id: ${anyId} in ${projectId}`);
}

/**
 * Read the current bar length of a scene. Operates on DB UUID (loop_sections.id).
 * Use dbSceneIdFromAnyId() to resolve from an engine sceneId first.
 */
export function getSceneBars(dbSceneId: string): GetSceneBarsResult {
  const currentProject = projectBindingService.getCurrentProject();
  const currentProjectId = currentProject?.id;
  if (!currentProjectId) return { success: false, error: 'No active project' };

  // The rows were the retired music DB's (D-672): its read refused here.
  throw new LegacyDatabaseRetiredError(`scene bars: ${dbSceneId}`);
}

export interface GetSceneTimeSignatureResult {
  success: boolean;
  timeSignature?: string;
  error?: string;
}

/**
 * Read a scene's time signature ("N/D", Migration 078). Operates on DB UUID
 * (loop_sections.id) — use dbSceneIdFromAnyId() to resolve from an engine
 * sceneId first. Mirrors getSceneBars; '4/4' fallback covers a NULL column
 * (defensive — the migration backfilled + defaulted it NOT NULL).
 */
export function getSceneTimeSignature(dbSceneId: string): GetSceneTimeSignatureResult {
  const currentProject = projectBindingService.getCurrentProject();
  const currentProjectId = currentProject?.id;
  if (!currentProjectId) return { success: false, error: 'No active project' };

  // The rows were the retired music DB's (D-672): its read refused here.
  throw new LegacyDatabaseRetiredError(`scene meter: ${dbSceneId}`);
}

/**
 * Update the bar length of a scene. Atomic: clears the cached chord
 * progression in the same transaction when bars actually change, so a
 * partial failure can't leave length_bars updated but chord_progression_id
 * pointing at a mis-sized progression.
 *
 * Operates on DB UUID (loop_sections.id). Use dbSceneIdFromAnyId() to
 * resolve from an engine sceneId first.
 */
export function setSceneBars(dbSceneId: string, bars: number): SetSceneBarsResult {
  const currentProject = projectBindingService.getCurrentProject();
  const currentProjectId = currentProject?.id;
  if (!currentProjectId) return { success: false, error: 'No active project', reason: 'no_project' };

  if (!ALLOWED_BARS.has(bars)) {
    return { success: false, error: 'bars must be 2, 4, 8, or 16', reason: 'unsupported_bars' };
  }

  // The rows were the retired music DB's (D-672): its read refused here.
  throw new LegacyDatabaseRetiredError(`set scene bars: ${dbSceneId} -> ${bars}`);
}

export interface SetSceneTimeSignatureResult {
  success: boolean;
  timeSignature?: string;
  chordProgressionCleared?: boolean;
  error?: string;
  /**
   * Structured failure category so callers branch on the cause without
   * string-matching `error` (brittle, and forbidden by convention).
   */
  reason?: 'no_project' | 'unsupported_time_signature' | 'has_tracks' | 'not_found';
}

/**
 * Update the time signature of a scene (Migration 078). Mirrors setSceneBars
 * line-for-line: same lock (scene must be content-free — the chord grid is
 * slot-per-denominator-beat, so a meter change reshapes it), same atomic
 * chord-progression clear when the value actually changes, same typed
 * reasons. A same-value set is a no-op success that PRESERVES the
 * progression.
 *
 * Policy gate: isAllowedTimeSignature (the curated ALLOWED_TIME_SIGNATURES
 * list). The Migration 078 DB trigger validates SHAPE only and acts as the
 * structural backstop — widening the curated list needs no migration.
 *
 * Operates on DB UUID (loop_sections.id). Use dbSceneIdFromAnyId() to
 * resolve from an engine sceneId first.
 */
export function setSceneTimeSignature(
  dbSceneId: string,
  timeSignature: string
): SetSceneTimeSignatureResult {
  const currentProject = projectBindingService.getCurrentProject();
  const currentProjectId = currentProject?.id;
  if (!currentProjectId) return { success: false, error: 'No active project', reason: 'no_project' };

  if (!isAllowedTimeSignature(timeSignature)) {
    return {
      success: false,
      error: `timeSignature must be one of ${ALLOWED_TIME_SIGNATURES.join(', ')}`,
      reason: 'unsupported_time_signature',
    };
  }

  // The rows were the retired music DB's (D-672): its read refused here.
  throw new LegacyDatabaseRetiredError(`set scene meter: ${dbSceneId}`);
}

// ============================================================================
// Transition-as-scene (Migration 073)
// ============================================================================

export interface MarkSceneAsTransitionResult {
  success: boolean;
  error?: string;
}

/**
 * Flag a scene as a transition/bridge and record which scenes it bridges.
 * Operates on DB UUID (loop_sections.id) and is project-scoped (the from/to
 * ids are NOT globally unique, so the write is gated on project_id).
 *
 * Self-transitions (fromSceneId === toSceneId) are allowed — a turnaround/fill
 * back into the same scene is valid.
 */
export function markSceneAsTransition(
  dbSceneId: string,
  fromSceneId: string,
  toSceneId: string
): MarkSceneAsTransitionResult {
  const currentProject = projectBindingService.getCurrentProject();
  const currentProjectId = currentProject?.id;
  if (!currentProjectId) return { success: false, error: 'No active project' };

  // The rows were the retired music DB's (D-672): its read refused here.
  throw new LegacyDatabaseRetiredError(`mark transition: ${dbSceneId} (${fromSceneId} -> ${toSceneId})`);
}
